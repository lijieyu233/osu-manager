from __future__ import annotations

import json
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib
from pathlib import Path

from .config import DOWNLOADS_DIR

ACCENT_PALETTE = [
    ["#ff66aa", "#a855f7"],
    ["#38bdf8", "#6366f1"],
    ["#f43f5e", "#fb923c"],
    ["#8b5cf6", "#ec4899"],
    ["#06b6d4", "#3b82f6"],
    ["#22c55e", "#06b6d4"],
]

STATUS_LABELS = {
    -2: "Graveyard",
    -1: "WIP",
    0: "Pending",
    1: "Ranked",
    2: "Approved",
    3: "Qualified",
    4: "Loved",
}

MODE_CODE_MAP = {
    "osu": 0,
    "taiko": 1,
    "catch": 2,
    "mania-4k": 3,
    "mania-7k": 3,
    "mania": 3,
}


def _pick_accent(sid: int) -> list[str]:
    idx = zlib.crc32(str(sid).encode()) % len(ACCENT_PALETTE)
    return ACCENT_PALETTE[idx]


def search_beatmaps(
    query: str = "",
    mode: str = "mania-4k",
    sr_min: float = 3.0,
    sr_max: float = 4.0,
    max_ln: float = 10.0,
    hide_installed: bool = True,
    installed_online_ids: set[int] | None = None,
) -> list[dict]:
    """Query catboy.best v2 search API and compute exact LN% per matching difficulty."""
    installed = installed_online_ids or set()
    mode_int = MODE_CODE_MAP.get(mode, 3)

    params: list[tuple[str, str | int]] = [
        ("mode", mode_int),
        ("limit", 100),
    ]
    if query.strip():
        params.append(("query", query.strip()))
    else:
        params.extend([("status", 1), ("status", 2), ("status", 4)])

    url = "https://catboy.best/api/v2/search?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "osu-manager/1.0"})
    with urllib.request.urlopen(req, timeout=14) as resp:
        sets_data = json.loads(resp.read().decode("utf-8"))

    target_cs = None
    if mode == "mania-4k":
        target_cs = 4
    elif mode == "mania-7k":
        target_cs = 7

    results: list[dict] = []
    for s in sets_data:
        sid = int(s.get("id") or 0)
        if sid <= 0:
            continue
        if hide_installed and sid in installed:
            continue

        bms = s.get("beatmaps") or []
        matching = []
        for bm in bms:
            if int(bm.get("mode_int", -1)) != mode_int:
                continue
            if bm.get("convert"):
                continue
            cs_val = float(bm.get("cs") or 0)
            if target_cs is not None and int(round(cs_val)) != target_cs:
                continue
            sr = float(bm.get("difficulty_rating") or 0)
            if sr < sr_min or sr > sr_max:
                continue
            rice = int(bm.get("count_circles") or 0)
            ln_cnt = int(bm.get("count_sliders") or 0)
            total = rice + ln_cnt
            ln_pct = round((ln_cnt / total) * 100.0, 1) if total > 0 else 0.0
            if ln_pct > max_ln:
                continue
            matching.append((ln_pct, abs(sr - (sr_min + sr_max) / 2), bm, sr))

        if not matching:
            continue

        matching.sort(key=lambda t: (t[0], t[1]))
        best_ln, _, best_bm, best_sr = matching[0]
        covers = s.get("covers") or {}
        cover_url = covers.get("card") or covers.get("cover") or f"https://assets.ppy.sh/beatmaps/{sid}/covers/card.jpg"
        preview_url = s.get("preview_url") or f"//b.ppy.sh/preview/{sid}.mp3"
        if preview_url.startswith("//"):
            preview_url = "https:" + preview_url

        results.append(
            {
                "id": sid,
                "artist": s.get("artist_unicode") or s.get("artist") or "Unknown",
                "title": s.get("title_unicode") or s.get("title") or "Unknown",
                "creator": s.get("creator") or "Unknown",
                "bestDiff": best_bm.get("version") or "Normal",
                "sr": round(best_sr, 2),
                "lnPct": best_ln,
                "bpm": int(round(float(best_bm.get("bpm") or s.get("bpm") or 0))),
                "lengthSec": int(best_bm.get("total_length") or best_bm.get("hit_length") or 120),
                "sizeMB": round(max(1.5, float(best_bm.get("total_length") or 120) * 0.035), 1),
                "favCount": int(s.get("favourite_count") or 0),
                "status": STATUS_LABELS.get(int(s.get("ranked") if s.get("ranked") is not None else 1), "Ranked"),
                "coverUrl": cover_url,
                "previewUrl": preview_url,
                "mirrors": ["Sayobot", "osu.direct", "Beatconnect"],
                "accent": _pick_accent(sid),
            }
        )

    results.sort(key=lambda x: (x["lnPct"], -x["favCount"]))
    return results


class DownloadQueueManager:
    """Sequential downloader (Sayobot -> osu.direct -> Beatconnect) + osu!.exe importer."""

    def __init__(self, get_exe_path_fn):
        self._get_exe_path = get_exe_path_fn
        self._lock = threading.Lock()
        self._tasks: list[dict] = []
        self._pending_items: list[tuple[int, bool]] = []
        self._worker_running = False

    def get_queue(self) -> list[dict]:
        with self._lock:
            return [dict(t) for t in self._tasks]

    def clear_done(self) -> list[dict]:
        with self._lock:
            self._tasks = [t for t in self._tasks if not t.get("done")]
            return [dict(t) for t in self._tasks]

    def _enqueue_locked(self, item: dict, no_video: bool = True) -> dict:
        sid = int(item["id"])
        for existing in self._tasks:
            if existing["id"] == sid and not existing["done"]:
                return dict(existing)
        task = {
            "id": sid,
            "artist": item.get("artist") or "Unknown",
            "title": item.get("title") or "Unknown",
            "progress": 5,
            "done": False,
            "error": False,
            "stageText": "已加入队列，等待下载...",
        }
        self._tasks.insert(0, task)
        self._pending_items.append((sid, bool(no_video)))
        if not self._worker_running:
            self._worker_running = True
            t = threading.Thread(target=self._worker_loop, daemon=True)
            t.start()
        return dict(task)

    def enqueue(self, item: dict, no_video: bool = True) -> dict:
        with self._lock:
            return self._enqueue_locked(item, no_video=no_video)

    def enqueue_batch(self, items: list[dict], no_video: bool = True) -> tuple[int, list[dict]]:
        with self._lock:
            before_ids = {t["id"] for t in self._tasks if not t.get("done")}
            added = 0
            for item in items:
                sid = int(item["id"])
                if sid not in before_ids:
                    before_ids.add(sid)
                    added += 1
                self._enqueue_locked(item, no_video=no_video)
            return added, [dict(t) for t in self._tasks]

    def _update_task(self, sid: int, **kwargs) -> None:
        with self._lock:
            for t in self._tasks:
                if t["id"] == sid:
                    t.update(kwargs)
                    break

    def _worker_loop(self) -> None:
        while True:
            with self._lock:
                if not self._pending_items:
                    self._worker_running = False
                    return
                sid, no_video = self._pending_items.pop(0)
            self._process_one(sid, no_video=no_video)
            # Small gap between osu!.exe IPC invocations to prevent dropped imports
            time.sleep(1.5)

    def _process_one(self, sid: int, no_video: bool = True) -> None:
        DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
        osz_path = DOWNLOADS_DIR / f"{sid}.osz"

        cached_ok = False
        if osz_path.is_file() and osz_path.stat().st_size > 0:
            try:
                with zipfile.ZipFile(osz_path, "r") as zf:
                    if any(n.lower().endswith(".osu") for n in zf.namelist()):
                        cached_ok = True
            except Exception:
                cached_ok = False

        if cached_ok:
            self._update_task(sid, progress=85, stageText="命中本地下载缓存，准备交付导入...")
        else:
            mirrors = (
                [
                    ("Sayobot", f"https://dl.sayobot.cn/beatmaps/download/novideo/{sid}"),
                    ("osu.direct", f"https://osu.direct/api/d/{sid}?noVideo=1"),
                    ("Beatconnect", f"https://beatconnect.io/b/{sid}"),
                ]
                if no_video
                else [
                    ("Sayobot", f"https://dl.sayobot.cn/beatmaps/download/full/{sid}"),
                    ("osu.direct", f"https://osu.direct/api/d/{sid}"),
                    ("Beatconnect", f"https://beatconnect.io/b/{sid}"),
                ]
            )

            downloaded = False
            last_err = ""
            for m_name, url in mirrors:
                self._update_task(sid, progress=15, stageText=f"正在从 {m_name} 下载...")
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "osu-manager/1.0"})
                    with urllib.request.urlopen(req, timeout=45) as resp:
                        total_len = int(resp.headers.get("Content-Length") or 0)
                        received = 0
                        tmp_part = osz_path.with_suffix(".osz.part")
                        with open(tmp_part, "wb") as f:
                            while True:
                                chunk = resp.read(65536)
                                if not chunk:
                                    break
                                f.write(chunk)
                                received += len(chunk)
                                if total_len > 0:
                                    pct = min(75, 15 + int((received / total_len) * 60))
                                    self._update_task(
                                        sid,
                                        progress=pct,
                                        stageText=f"从 {m_name} 下载中 ({received / 1048576:.1f} MB)...",
                                    )
                        tmp_part.replace(osz_path)

                    # Verify valid zip containing at least one .osu file
                    self._update_task(sid, progress=82, stageText="校验 .osz 压缩包与 .osu 谱面完整性...")
                    with zipfile.ZipFile(osz_path, "r") as zf:
                        osu_files = [n for n in zf.namelist() if n.lower().endswith(".osu")]
                        if not osu_files:
                            raise ValueError("压缩包中不含 .osu 谱面文件")
                    downloaded = True
                    break
                except Exception as exc:
                    last_err = f"{m_name}: {exc}"
                    try:
                        if osz_path.exists():
                            osz_path.unlink()
                    except OSError:
                        pass

            if not downloaded:
                self._update_task(
                    sid,
                    progress=100,
                    done=True,
                    error=True,
                    stageText=f"所有镜像下载失败（{last_err[:80]}）",
                )
                return

        exe_path = self._get_exe_path()
        if not exe_path or not Path(exe_path).is_file():
            self._update_task(
                sid,
                progress=100,
                done=True,
                error=False,
                stageText=f"已下载到 downloads/{sid}.osz（未找到 osu!.exe，请手动双击导入）",
            )
            return

        self._update_task(sid, progress=92, stageText="触发 osu!(lazer) 自动导入...")
        try:
            subprocess.Popen([str(exe_path), str(osz_path)])
            time.sleep(1.0)
            self._update_task(
                sid,
                progress=100,
                done=True,
                error=False,
                stageText=f"已交付 osu!(lazer) 导入（文件保留于 downloads/{sid}.osz）",
            )
        except Exception as exc:
            self._update_task(
                sid,
                progress=100,
                done=True,
                error=True,
                stageText=f"触发 osu!.exe 导入失败：{exc}",
            )
