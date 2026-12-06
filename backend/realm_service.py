from __future__ import annotations

import ctypes
import datetime
import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from ctypes import wintypes
from pathlib import Path
from typing import Any

from .asset_service import VIDEO_EXTS, analyze_storage, scan_disk_file_sizes
from .config import (
    BACKUPS_DIR,
    BACKUPS_META_PATH,
    CACHE_DIR,
    COL_META_PATH,
    TRASH_REASONS_PATH,
    detect_osu_paths,
)

SNAPSHOT_CACHE_VERSION = 2


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]

ACCENT_PALETTE = [
    ["#ff66aa", "#a855f7"],
    ["#38bdf8", "#6366f1"],
    ["#f43f5e", "#fb923c"],
    ["#8b5cf6", "#ec4899"],
    ["#06b6d4", "#3b82f6"],
    ["#22c55e", "#06b6d4"],
    ["#f59e0b", "#ef4444"],
    ["#a855f7", "#38bdf8"],
]

COL_COLORS = ["#22c55e", "#f59e0b", "#38bdf8", "#ef4444", "#ff66aa", "#a78bfa", "#34d399", "#60a5fa"]

STATUS_MAP = {
    -3: "None",
    -2: "Graveyard",
    -1: "WIP",
    0: "Pending",
    1: "Ranked",
    2: "Approved",
    3: "Qualified",
    4: "Loved",
}


def _pick_accent(seed_str: str) -> list[str]:
    idx = zlib.crc32(seed_str.encode("utf-8", errors="ignore")) % len(ACCENT_PALETTE)
    return ACCENT_PALETTE[idx]


def _pick_col_color(seed_str: str) -> str:
    idx = zlib.crc32(seed_str.encode("utf-8", errors="ignore")) % len(COL_COLORS)
    return COL_COLORS[idx]


def _read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _cleanup_realm_temp(tmp_realm: Path) -> None:
    for p in [
        tmp_realm,
        Path(str(tmp_realm) + ".lock"),
        Path(str(tmp_realm) + ".note"),
    ]:
        try:
            if p.exists():
                p.unlink()
        except OSError:
            pass
    mgmt = Path(str(tmp_realm) + ".management")
    if mgmt.exists():
        shutil.rmtree(mgmt, ignore_errors=True)


class RealmService:
    """Thread-confined wrapper over official Realm.dll via pythonnet CoreCLR."""

    _osu_running_cache: tuple[float, bool] = (0.0, False)
    _osu_running_lock = threading.Lock()

    def __init__(self, data_path: str | Path | None = None, realm_dll_dir: str | Path | None = None):
        detected = detect_osu_paths()
        self.data_path = Path(data_path or detected["dataPath"])
        self.realm_dll_dir = Path(realm_dll_dir or detected["realmDllDir"])
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="realm-worker")
        self._clr_ready = False
        self._disk_sizes_cache: tuple[str, float, dict[str, int]] | None = None
        self._snapshot_cache: tuple[tuple, dict[str, Any]] | None = None
        self._Realm = None
        self._RealmConfiguration = None
        self._RealmValue = None
        self._IRealmObjectBase = None
        self._IEmbeddedObject = None
        self._Guid = None
        self._String = None
        self._Boolean = None
        self._Int32 = None
        self._Double = None
        self._Single = None
        self._DateTimeOffset = None
        self._Nullable = None

    def _disk_cache_path(self) -> Path:
        key = hashlib.md5(str(self.data_path).lower().encode("utf-8")).hexdigest()[:10]
        return CACHE_DIR / f"snapshot_{key}.json"

    def invalidate_cache(self, clear_disk: bool = False) -> None:
        self._snapshot_cache = None
        try:
            self._disk_cache_path().unlink(missing_ok=True)
        except OSError:
            pass
        if clear_disk:
            self._disk_sizes_cache = None

    def warm_cache_async(self) -> None:
        def _warm() -> None:
            try:
                self.get_snapshot()
            except Exception:
                pass

        threading.Thread(target=_warm, name="realm-warm", daemon=True).start()

    def set_paths(self, data_path: str | Path, exe_path: str | Path | None = None) -> None:
        def _update():
            new_data_path = Path(data_path)
            if new_data_path != self.data_path:
                self.data_path = new_data_path
                self.invalidate_cache(clear_disk=True)
            if exe_path:
                cand_dir = Path(exe_path).parent
                if cand_dir.is_dir():
                    self.realm_dll_dir = cand_dir

        self._run(_update)

    def _run(self, fn, *args, **kwargs):
        return self._executor.submit(fn, *args, **kwargs).result()

    def _ensure_clr(self) -> None:
        if self._clr_ready:
            return
        dll_dir = str(self.realm_dll_dir)
        if os.path.isdir(dll_dir):
            if hasattr(os, "add_dll_directory"):
                os.add_dll_directory(dll_dir)
            if dll_dir not in os.environ.get("PATH", ""):
                os.environ["PATH"] = dll_dir + os.pathsep + os.environ.get("PATH", "")
            if dll_dir not in sys.path:
                sys.path.append(dll_dir)

        import pythonnet

        pythonnet.load("coreclr")
        import clr

        clr.AddReference("Realm")
        from Realms import (
            IEmbeddedObject,
            IRealmObjectBase,
            Realm,
            RealmConfiguration,
            RealmValue,
        )
        from System import (
            Boolean,
            DateTimeOffset,
            Double,
            Guid,
            Int32,
            Nullable,
            Single,
            String,
        )

        self._Realm = Realm
        self._RealmConfiguration = RealmConfiguration
        self._RealmValue = RealmValue
        self._IRealmObjectBase = IRealmObjectBase
        self._IEmbeddedObject = IEmbeddedObject
        self._Guid = Guid
        self._String = String
        self._Boolean = Boolean
        self._Int32 = Int32
        self._Double = Double
        self._Single = Single
        self._DateTimeOffset = DateTimeOffset
        self._Nullable = Nullable
        self._clr_ready = True

    def _realm_file(self) -> Path:
        return self.data_path / "client.realm"

    @classmethod
    def is_osu_running(cls) -> bool:
        now = time.monotonic()
        cached_at, cached_val = cls._osu_running_cache
        if cached_at > 0.0 and (now - cached_at) < 4.0:
            return cached_val
        with cls._osu_running_lock:
            now = time.monotonic()
            cached_at, cached_val = cls._osu_running_cache
            if cached_at > 0.0 and (now - cached_at) < 4.0:
                return cached_val
            running = False
            snap = -1
            k32 = None
            try:
                k32 = ctypes.windll.kernel32
                snap = k32.CreateToolhelp32Snapshot(0x00000002, 0)
                invalid = ctypes.c_void_p(-1).value
                if snap != invalid and snap != -1:
                    pe = _PROCESSENTRY32W()
                    pe.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
                    if k32.Process32FirstW(snap, ctypes.byref(pe)):
                        while True:
                            if pe.szExeFile.lower() == "osu!.exe":
                                running = True
                                break
                            if not k32.Process32NextW(snap, ctypes.byref(pe)):
                                break
            except Exception:
                running = False
            finally:
                if k32 is not None and snap not in (-1, None, ctypes.c_void_p(-1).value):
                    try:
                        k32.CloseHandle(snap)
                    except Exception:
                        pass
            cls._osu_running_cache = (time.monotonic(), running)
            return running

    def _get_disk_sizes(self) -> dict[str, int]:
        key = str(self.data_path)
        now = time.monotonic()
        if self._disk_sizes_cache is not None:
            cached_key, cached_at, cached_sizes = self._disk_sizes_cache
            if cached_key == key and (now - cached_at) < 180.0:
                return cached_sizes
        sizes = scan_disk_file_sizes(self.data_path)
        self._disk_sizes_cache = (key, time.monotonic(), sizes)
        return sizes

    @staticmethod
    def _path_mtime_ns(path: Path) -> int:
        try:
            return path.stat().st_mtime_ns
        except OSError:
            return -1

    def _snapshot_signature(self) -> tuple:
        realm_path = self._realm_file()
        try:
            st = realm_path.stat()
            realm_sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            realm_sig = (-1, -1)
        return (
            str(self.data_path),
            realm_sig,
            self._path_mtime_ns(TRASH_REASONS_PATH),
            self._path_mtime_ns(COL_META_PATH),
            self._path_mtime_ns(BACKUPS_DIR),
        )

    def _open_readonly_snapshot(self):
        self._ensure_clr()
        src = self._realm_file()
        if not src.is_file():
            raise FileNotFoundError(f"未找到 client.realm：{src}")
        fd, tmp_name = tempfile.mkstemp(prefix="osumgr_", suffix=".realm")
        os.close(fd)
        tmp_path = Path(tmp_name)
        shutil.copy2(src, tmp_path)
        cfg = self._RealmConfiguration(str(tmp_path))
        cfg.IsDynamic = True
        cfg.IsReadOnly = True
        realm = self._Realm.GetInstance(cfg)
        return realm, tmp_path

    def _open_readwrite(self):
        self._ensure_clr()
        src = self._realm_file()
        if not src.is_file():
            raise FileNotFoundError(f"未找到 client.realm：{src}")
        cfg = self._RealmConfiguration(str(src))
        cfg.IsDynamic = True
        cfg.IsReadOnly = False
        try:
            return self._Realm.GetInstance(cfg)
        except Exception as exc:
            raise RuntimeError(
                f"无法以写入模式打开 client.realm（如 osu!(lazer) 正在运行请先关闭客户端）：{exc}"
            ) from exc

    def _create_backup_internal(self, note: str = "自动安全备份") -> dict:
        src = self._realm_file()
        if not src.is_file():
            raise FileNotFoundError(f"未找到 client.realm：{src}")
        BACKUPS_DIR.mkdir(parents=True, exist_ok=True)
        now = datetime.datetime.now()
        stamp = now.strftime("%Y%m%d_%H%M%S_%f")[:19]
        filename = f"client.realm.{stamp}.bak"
        dest = BACKUPS_DIR / filename
        shutil.copy2(src, dest)

        meta = _read_json(BACKUPS_META_PATH)
        meta[filename] = {
            "note": note,
            "createdAt": now.strftime("%Y-%m-%d %H:%M:%S"),
        }
        baks = sorted(BACKUPS_DIR.glob("client.realm.*.bak"), key=lambda p: p.name)
        if len(baks) > 30:
            for old_p in baks[: len(baks) - 30]:
                try:
                    old_p.unlink()
                except OSError:
                    pass
                meta.pop(old_p.name, None)
        _write_json(BACKUPS_META_PATH, meta)
        self.invalidate_cache()
        return {
            "id": f"proj:{filename}",
            "filename": filename,
            "createdAt": meta[filename]["createdAt"],
            "sizeMB": round(dest.stat().st_size / (1024 * 1024), 2),
            "note": note,
        }

    # ==================== PUBLIC API (dispatched to single worker) ====================

    def get_snapshot(self) -> dict[str, Any]:
        return dict(self._run(self._get_snapshot_impl))

    def get_installed_online_ids(self) -> set[int]:
        snap = self.get_snapshot()
        return {
            int(m["onlineId"])
            for m in snap.get("library", [])
            if int(m.get("onlineId") or 0) > 0
        }

    def _get_snapshot_impl(self) -> dict[str, Any]:
        running = self.is_osu_running()
        sig = self._snapshot_signature()
        if self._snapshot_cache is not None and self._snapshot_cache[0] == sig:
            cached = self._snapshot_cache[1]
            cached["clientRunning"] = running
            return cached

        sig_list = [
            sig[0],
            sig[1][0],
            sig[1][1],
            sig[2],
            sig[3],
            sig[4],
        ]
        disk_cache_path = self._disk_cache_path()
        if disk_cache_path.is_file():
            try:
                disk_payload = json.loads(disk_cache_path.read_text(encoding="utf-8"))
                if (
                    isinstance(disk_payload, dict)
                    and disk_payload.get("version") == SNAPSHOT_CACHE_VERSION
                    and disk_payload.get("sig") == sig_list
                    and isinstance(disk_payload.get("data"), dict)
                ):
                    snap = disk_payload["data"]
                    snap["clientRunning"] = running
                    snap["backups"] = self._list_backups_impl()
                    self._snapshot_cache = (sig, snap)
                    return snap
            except (OSError, json.JSONDecodeError):
                pass

        realm, tmp_path = self._open_readonly_snapshot()
        disk_sizes = self._get_disk_sizes()
        trash_reasons = _read_json(TRASH_REASONS_PATH)
        col_meta = _read_json(COL_META_PATH)
        now_ts = datetime.datetime.now(datetime.timezone.utc).timestamp()

        try:
            # 1. Score counts by BeatmapHash
            play_counts_by_hash: dict[str, int] = {}
            for sc in realm.DynamicApi.All("Score"):
                bh = sc.DynamicApi.Get[self._String]("BeatmapHash")
                if bh:
                    play_counts_by_hash[bh] = play_counts_by_hash.get(bh, 0) + 1

            # 2. Collections map: md5 -> [collection names]
            collections_raw = []
            md5_to_cols: dict[str, list[str]] = {}
            for col in realm.DynamicApi.All("BeatmapCollection"):
                cid = str(col.DynamicApi.Get[self._Guid]("ID"))
                cname = col.DynamicApi.Get[self._String]("Name") or "未命名收藏夹"
                hashes_list = col.DynamicApi.GetList[self._String]("BeatmapMD5Hashes")
                md5_set: set[str] = set()
                for h in hashes_list:
                    if h:
                        md5_set.add(h)
                        md5_to_cols.setdefault(h, [])
                        if cname not in md5_to_cols[h]:
                            md5_to_cols[h].append(cname)
                collections_raw.append(
                    {
                        "id": cid,
                        "name": cname,
                        "desc": col_meta.get(cid, {}).get("desc", "") or "本地 osu!(lazer) BeatmapCollection",
                        "color": _pick_col_color(cname),
                        "hashCount": len(md5_set),
                    }
                )

            # 3. BeatmapSets -> library & trash + storage accounting
            library: list[dict] = []
            trash: list[dict] = []
            active_file_entries: list[tuple[str, str]] = []
            trash_hashes: set[str] = set()
            col_set_counts: dict[str, int] = {}

            for bs in realm.DynamicApi.All("BeatmapSet"):
                bs_id = str(bs.DynamicApi.Get[self._Guid]("ID"))
                online_id = int(bs.DynamicApi.Get[self._Int32]("OnlineID"))
                delete_pending = bool(bs.DynamicApi.Get[self._Boolean]("DeletePending"))
                status_int = int(bs.DynamicApi.Get[self._Int32]("Status"))
                date_added_dto = bs.DynamicApi.Get[self._DateTimeOffset]("DateAdded")
                added_ts = int(date_added_dto.ToUnixTimeSeconds())
                added_dt = datetime.datetime.fromtimestamp(added_ts, tz=datetime.timezone.utc)
                date_added_str = added_dt.astimezone().strftime("%Y-%m-%d")
                added_days = max(0, int((now_ts - added_ts) // 86400))

                # Collect named files
                file_map: dict[str, tuple[str, str]] = {}  # lower_name -> (orig_name, hash)
                total_bytes = 0
                has_video = False
                for nf in bs.DynamicApi.GetList[self._IRealmObjectBase]("Files"):
                    fname = nf.DynamicApi.Get[self._String]("Filename") or ""
                    fobj = nf.DynamicApi.Get[self._IRealmObjectBase]("File")
                    fhash = (fobj.DynamicApi.Get[self._String]("Hash") if fobj is not None else "") or ""
                    if not fhash:
                        continue
                    hl = fhash.lower()
                    total_bytes += disk_sizes.get(hl, 0)
                    ext = os.path.splitext(fname)[1].lower()
                    if ext in VIDEO_EXTS:
                        has_video = True
                    if fname:
                        file_map[fname.replace("\\", "/").lower()] = (fname, fhash)
                    if delete_pending:
                        trash_hashes.add(hl)
                    else:
                        active_file_entries.append((hl, fname))

                size_mb = round(total_bytes / (1024 * 1024), 2)

                # Beatmaps inside set
                diffs: list[dict] = []
                modes_seen: list[str] = []
                set_cols: list[str] = []
                play_count = 0
                latest_played_ts: int | None = None
                first_meta = None
                bpms: list[float] = []
                max_len_ms = 0.0

                for bm in bs.DynamicApi.GetList[self._IRealmObjectBase]("Beatmaps"):
                    diff_name = bm.DynamicApi.Get[self._String]("DifficultyName") or ""
                    sr = float(bm.DynamicApi.Get[self._Double]("StarRating"))
                    bpm = float(bm.DynamicApi.Get[self._Double]("BPM"))
                    length_ms = float(bm.DynamicApi.Get[self._Double]("Length"))
                    bm_hash = bm.DynamicApi.Get[self._String]("Hash") or ""
                    bm_md5 = bm.DynamicApi.Get[self._String]("MD5Hash") or ""
                    end_cnt = int(bm.DynamicApi.Get[self._Int32]("EndTimeObjectCount"))
                    total_cnt = int(bm.DynamicApi.Get[self._Int32]("TotalObjectCount"))

                    if bm_hash:
                        play_count += play_counts_by_hash.get(bm_hash, 0)
                    if bm_md5 and bm_md5 in md5_to_cols:
                        for cname in md5_to_cols[bm_md5]:
                            if cname not in set_cols:
                                set_cols.append(cname)

                    lp = bm.DynamicApi.Get[self._Nullable[self._DateTimeOffset]]("LastPlayed")
                    if lp is not None:
                        lp_ts = int(lp.ToUnixTimeSeconds())
                        if latest_played_ts is None or lp_ts > latest_played_ts:
                            latest_played_ts = lp_ts

                    if bpm > 0:
                        bpms.append(bpm)
                    if length_ms > max_len_ms:
                        max_len_ms = length_ms

                    ruleset = bm.DynamicApi.Get[self._IRealmObjectBase]("Ruleset")
                    short_name = (
                        (ruleset.DynamicApi.Get[self._String]("ShortName") if ruleset is not None else "osu")
                        or "osu"
                    ).lower()
                    diff_obj = bm.DynamicApi.Get[self._IEmbeddedObject]("Difficulty")
                    cs = float(diff_obj.DynamicApi.Get[self._Single]("CircleSize")) if diff_obj is not None else 4.0

                    if short_name == "mania":
                        keys = max(1, int(round(cs)))
                        mode_tag = f"mania-{keys}k"
                    elif short_name == "fruits":
                        mode_tag = "catch"
                    else:
                        mode_tag = short_name

                    if mode_tag not in modes_seen:
                        modes_seen.append(mode_tag)

                    if first_meta is None:
                        first_meta = bm.DynamicApi.Get[self._IRealmObjectBase]("Metadata")

                    diff_ln = round((end_cnt / total_cnt) * 100.0, 1) if total_cnt > 0 else 0.0
                    diffs.append(
                        {
                            "name": diff_name,
                            "mode": mode_tag,
                            "sr": round(sr, 2),
                            "lnPct": diff_ln,
                            "md5": bm_md5,
                        }
                    )

                if not modes_seen:
                    modes_seen = ["osu"]

                # Metadata strings & audio/bg lookup
                artist = "Unknown Artist"
                title = "Unknown Title"
                artist_ascii = ""
                title_ascii = ""
                creator = "Unknown"
                audio_file = ""
                bg_file = ""

                if first_meta is not None:
                    title_ascii = first_meta.DynamicApi.Get[self._String]("Title") or ""
                    title_uni = first_meta.DynamicApi.Get[self._String]("TitleUnicode") or ""
                    artist_ascii = first_meta.DynamicApi.Get[self._String]("Artist") or ""
                    artist_uni = first_meta.DynamicApi.Get[self._String]("ArtistUnicode") or ""
                    title = title_uni or title_ascii or "Unknown Title"
                    artist = artist_uni or artist_ascii or "Unknown Artist"
                    audio_file = first_meta.DynamicApi.Get[self._String]("AudioFile") or ""
                    bg_file = first_meta.DynamicApi.Get[self._String]("BackgroundFile") or ""
                    author = first_meta.DynamicApi.Get[self._IRealmObjectBase]("Author")
                    if author is not None:
                        creator = author.DynamicApi.Get[self._String]("Username") or "Unknown"

                def _match_asset(rel_name: str) -> tuple[str | None, str, str]:
                    if not rel_name:
                        return None, "", ""
                    key = rel_name.replace("\\", "/").strip().lower()
                    hit = file_map.get(key)
                    if not hit:
                        base = os.path.basename(key)
                        for k2, val in file_map.items():
                            if os.path.basename(k2) == base:
                                hit = val
                                break
                    if not hit:
                        return None, "", ""
                    orig_n, fh = hit
                    return fh, os.path.splitext(orig_n)[1].lower(), orig_n

                audio_hash, audio_ext, audio_filename = _match_asset(audio_file)
                bg_hash, bg_ext, bg_filename = _match_asset(bg_file)

                # Aggregate SR, LN%, keys
                pos_stars = [d["sr"] for d in diffs if d["sr"] > 0]
                if not pos_stars:
                    pos_stars = [d["sr"] for d in diffs] or [0.0]
                star_min = round(min(pos_stars), 2)
                star_max = round(max(pos_stars), 2)

                four_k_diffs = [d for d in diffs if d["mode"] == "mania-4k"]
                ln_pool = four_k_diffs if four_k_diffs else diffs
                ln_pct = round(sum(d["lnPct"] for d in ln_pool) / len(ln_pool), 1) if ln_pool else 0.0

                key_count = 4 if "mania-4k" in modes_seen else (
                    int(modes_seen[0].split("-")[1].rstrip("k"))
                    if modes_seen[0].startswith("mania-") and modes_seen[0].endswith("k")
                    else 0
                )

                last_played_days = (
                    max(0, int((now_ts - latest_played_ts) // 86400))
                    if latest_played_ts is not None
                    else None
                )
                bpm_val = int(round(bpms[0])) if bpms else 0
                len_sec = max(1, int(round(max_len_ms / 1000.0))) if max_len_ms > 0 else 0

                if delete_pending:
                    rec_meta = trash_reasons.get(bs_id, {})
                    trash.append(
                        {
                            "id": bs_id,
                            "onlineId": online_id,
                            "artist": artist,
                            "title": title,
                            "creator": creator,
                            "modes": modes_seen,
                            "diffsCount": max(1, len(diffs)),
                            "sizeMB": size_mb,
                            "reason": rec_meta.get("reason") or "已在 osu! 中标记删除",
                            "deletedAt": rec_meta.get("deletedAt") or date_added_str,
                        }
                    )
                else:
                    for cn in set_cols:
                        col_set_counts[cn] = col_set_counts.get(cn, 0) + 1
                    library.append(
                        {
                            "id": bs_id,
                            "onlineId": online_id,
                            "artist": artist,
                            "title": title,
                            "artistAscii": artist_ascii,
                            "titleAscii": title_ascii,
                            "creator": creator,
                            "modes": modes_seen,
                            "keyCount": key_count,
                            "starMin": star_min,
                            "starMax": star_max,
                            "lnPct": ln_pct,
                            "bpm": bpm_val,
                            "lengthSec": len_sec,
                            "playCount": play_count,
                            "lastPlayedDays": last_played_days,
                            "dateAdded": date_added_str,
                            "addedDaysAgo": added_days,
                            "sizeMB": size_mb,
                            "hasVideo": has_video,
                            "status": STATUS_MAP.get(status_int, "None"),
                            "collections": set_cols,
                            "audioHash": audio_hash,
                            "audioExt": audio_ext or ".mp3",
                            "audioFilename": audio_filename,
                            "bgHash": bg_hash,
                            "bgExt": bg_ext or ".jpg",
                            "bgFilename": bg_filename,
                            "accent": _pick_accent(bs_id),
                            "md5Hashes": sorted({d["md5"] for d in diffs if d.get("md5")}),
                            "diffs": diffs,
                        }
                    )

            for col in collections_raw:
                col["mapCount"] = col_set_counts.get(col["name"], 0)

            # 4. Skins
            skins: list[dict] = []
            skin_file_entries: list[tuple[str, str]] = []
            for sk in realm.DynamicApi.All("Skin"):
                sid = str(sk.DynamicApi.Get[self._Guid]("ID"))
                sname = sk.DynamicApi.Get[self._String]("Name") or "Unnamed Skin"
                screator = sk.DynamicApi.Get[self._String]("Creator") or "osu! / Unknown"
                protected = bool(sk.DynamicApi.Get[self._Boolean]("Protected"))
                deleted = bool(sk.DynamicApi.Get[self._Boolean]("DeletePending"))

                sk_files_count = 0
                sk_bytes = 0
                for nf in sk.DynamicApi.GetList[self._IRealmObjectBase]("Files"):
                    fname = nf.DynamicApi.Get[self._String]("Filename") or ""
                    fobj = nf.DynamicApi.Get[self._IRealmObjectBase]("File")
                    fhash = (fobj.DynamicApi.Get[self._String]("Hash") if fobj is not None else "") or ""
                    if not fhash:
                        continue
                    hl = fhash.lower()
                    sk_files_count += 1
                    sk_bytes += disk_sizes.get(hl, 0)
                    if not deleted:
                        skin_file_entries.append((hl, fname))

                skins.append(
                    {
                        "id": sid,
                        "name": sname,
                        "creator": screator,
                        "sizeMB": round(sk_bytes / (1024 * 1024), 2),
                        "filesCount": sk_files_count,
                        "protectedSkin": protected,
                        "deleted": deleted,
                        "tags": ["内置皮肤"] if protected else ["自定义皮肤"],
                        "accent": _pick_accent(sid),
                    }
                )

            storage = analyze_storage(disk_sizes, active_file_entries, trash_hashes, skin_file_entries)

            # Default sort: newest imported first
            library.sort(key=lambda x: (x["addedDaysAgo"], -x["onlineId"]))
            collections_raw.sort(key=lambda x: (-x["mapCount"], x["name"].lower()))

            snap = {
                "clientRunning": running,
                "library": library,
                "trash": trash,
                "collections": collections_raw,
                "skins": skins,
                "storageBreakdown": storage,
                "backups": self._list_backups_impl(),
            }
            self._snapshot_cache = (sig, snap)
            try:
                disk_cache_path.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_json = tempfile.mkstemp(prefix=".snap_", suffix=".json", dir=str(disk_cache_path.parent))
                os.close(fd)
                tmp_json_p = Path(tmp_json)
                tmp_json_p.write_text(
                    json.dumps(
                        {"version": SNAPSHOT_CACHE_VERSION, "sig": sig_list, "data": snap},
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
                os.replace(tmp_json_p, disk_cache_path)
            except OSError:
                pass
            return snap
        finally:
            try:
                realm.Dispose()
            finally:
                _cleanup_realm_temp(tmp_path)

    def _find_set_by_id(self, realm, set_id: str):
        try:
            g = self._Guid.Parse(set_id)
        except Exception:
            return None
        return realm.DynamicApi.Find("BeatmapSet", g)

    def _find_collection_by_id(self, realm, col_id: str):
        try:
            g = self._Guid.Parse(col_id)
            obj = realm.DynamicApi.Find("BeatmapCollection", g)
            if obj is not None:
                return obj
        except Exception:
            pass
        for col in realm.DynamicApi.All("BeatmapCollection"):
            if str(col.DynamicApi.Get[self._Guid]("ID")) == col_id:
                return col
        return None

    def soft_delete_sets(self, set_ids: list[str], reason: str = "用户手动软删除") -> dict:
        return self._run(self._set_delete_pending_impl, set_ids, True, reason)

    def restore_sets(self, set_ids: list[str]) -> dict:
        return self._run(self._set_delete_pending_impl, set_ids, False, "")

    def _set_delete_pending_impl(self, set_ids: list[str], pending: bool, reason: str) -> dict:
        if not set_ids:
            return {"updated": 0}
        action_note = f"{'软删除' if pending else '恢复'} {len(set_ids)} 套谱面前自动备份"
        self._create_backup_internal(action_note)
        realm = self._open_readwrite()
        reasons = _read_json(TRASH_REASONS_PATH)
        now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
        updated = 0
        try:
            tx = realm.BeginWrite()
            try:
                for sid in set_ids:
                    bs = self._find_set_by_id(realm, sid)
                    if bs is None:
                        continue
                    bs.DynamicApi.Set("DeletePending", self._RealmValue.op_Implicit(self._Boolean(pending)))
                    updated += 1
                    if pending:
                        reasons[sid] = {"reason": reason or "用户手动软删除", "deletedAt": now_str}
                    else:
                        reasons.pop(sid, None)
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        _write_json(TRASH_REASONS_PATH, reasons)
        self.invalidate_cache()
        return {"updated": updated}

    def create_collection(self, name: str, desc: str = "") -> dict:
        return self._run(self._create_collection_impl, name, desc)

    def _create_collection_impl(self, name: str, desc: str) -> dict:
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("收藏夹名称不能为空")
        self._create_backup_internal(f"新建收藏夹「{clean_name}」前自动备份")
        realm = self._open_readwrite()
        try:
            for c in realm.DynamicApi.All("BeatmapCollection"):
                if (c.DynamicApi.Get[self._String]("Name") or "") == clean_name:
                    raise ValueError(f"同名收藏夹「{clean_name}」已存在")
            tx = realm.BeginWrite()
            try:
                new_guid = self._Guid.NewGuid()
                col = realm.DynamicApi.CreateObject("BeatmapCollection", self._Nullable[self._Guid](new_guid))
                col.DynamicApi.Set("Name", self._RealmValue.op_Implicit(self._String(clean_name)))
                col.DynamicApi.Set("LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow))
                tx.Commit()
                cid = str(new_guid)
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()

        if desc.strip():
            meta = _read_json(COL_META_PATH)
            meta[cid] = {"desc": desc.strip()}
            _write_json(COL_META_PATH, meta)
        self.invalidate_cache()
        return {"id": cid, "name": clean_name}

    def rename_collection(self, col_id: str, new_name: str) -> dict:
        return self._run(self._rename_collection_impl, col_id, new_name)

    def _rename_collection_impl(self, col_id: str, new_name: str) -> dict:
        clean = new_name.strip()
        if not clean:
            raise ValueError("新名称不能为空")
        self._create_backup_internal(f"重命名收藏夹为「{clean}」前自动备份")
        realm = self._open_readwrite()
        try:
            col = self._find_collection_by_id(realm, col_id)
            if col is None:
                raise KeyError("未找到目标收藏夹")
            tx = realm.BeginWrite()
            try:
                col.DynamicApi.Set("Name", self._RealmValue.op_Implicit(self._String(clean)))
                col.DynamicApi.Set("LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow))
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        self.invalidate_cache()
        return {"id": col_id, "name": clean}

    def delete_collection(self, col_id: str) -> dict:
        return self._run(self._delete_collection_impl, col_id)

    def _delete_collection_impl(self, col_id: str) -> dict:
        self._create_backup_internal("删除收藏夹前自动备份")
        realm = self._open_readwrite()
        try:
            col = self._find_collection_by_id(realm, col_id)
            if col is None:
                raise KeyError("未找到目标收藏夹")
            tx = realm.BeginWrite()
            try:
                realm.Remove(col)
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        meta = _read_json(COL_META_PATH)
        if col_id in meta:
            meta.pop(col_id, None)
            _write_json(COL_META_PATH, meta)
        self.invalidate_cache()
        return {"deleted": True}

    def add_sets_to_collection(self, col_name: str, set_ids: list[str]) -> dict:
        return self._run(self._add_sets_to_collection_impl, col_name, set_ids)

    def _add_sets_to_collection_impl(self, col_name: str, set_ids: list[str]) -> dict:
        if not set_ids:
            return {"addedSets": 0, "addedDiffs": 0}
        self._create_backup_internal(f"向收藏夹「{col_name}」添加谱面前自动备份")
        realm = self._open_readwrite()
        added_sets = 0
        added_diffs = 0
        try:
            target_col = None
            for c in realm.DynamicApi.All("BeatmapCollection"):
                if (c.DynamicApi.Get[self._String]("Name") or "") == col_name:
                    target_col = c
                    break
            if target_col is None:
                raise KeyError(f"未找到收藏夹「{col_name}」")

            tx = realm.BeginWrite()
            try:
                md5_list = target_col.DynamicApi.GetList[self._String]("BeatmapMD5Hashes")
                existing = {str(h) for h in md5_list if h}
                for sid in set_ids:
                    bs = self._find_set_by_id(realm, sid)
                    if bs is None:
                        continue
                    set_hit = False
                    for bm in bs.DynamicApi.GetList[self._IRealmObjectBase]("Beatmaps"):
                        md5 = bm.DynamicApi.Get[self._String]("MD5Hash")
                        if md5 and md5 not in existing:
                            md5_list.Add(self._String(md5))
                            existing.add(md5)
                            added_diffs += 1
                            set_hit = True
                    if set_hit:
                        added_sets += 1
                target_col.DynamicApi.Set("LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow))
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        self.invalidate_cache()
        return {"addedSets": added_sets, "addedDiffs": added_diffs}

    def remove_set_from_collection(self, col_name: str, set_id: str) -> dict:
        return self._run(self._remove_set_from_collection_impl, col_name, set_id)

    def _remove_set_from_collection_impl(self, col_name: str, set_id: str) -> dict:
        self._create_backup_internal(f"从收藏夹「{col_name}」移出谱面前自动备份")
        realm = self._open_readwrite()
        removed = 0
        try:
            target_col = None
            for c in realm.DynamicApi.All("BeatmapCollection"):
                if (c.DynamicApi.Get[self._String]("Name") or "") == col_name:
                    target_col = c
                    break
            if target_col is None:
                raise KeyError(f"未找到收藏夹「{col_name}」")
            bs = self._find_set_by_id(realm, set_id)
            if bs is None:
                raise KeyError("未找到目标谱面套")

            target_md5s = set()
            for bm in bs.DynamicApi.GetList[self._IRealmObjectBase]("Beatmaps"):
                md5 = bm.DynamicApi.Get[self._String]("MD5Hash")
                if md5:
                    target_md5s.add(md5)

            tx = realm.BeginWrite()
            try:
                md5_list = target_col.DynamicApi.GetList[self._String]("BeatmapMD5Hashes")
                for idx in range(md5_list.Count - 1, -1, -1):
                    if str(md5_list[idx]) in target_md5s:
                        md5_list.RemoveAt(idx)
                        removed += 1
                target_col.DynamicApi.Set("LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow))
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        self.invalidate_cache()
        return {"removedDiffs": removed}

    def remove_sets_from_collection(self, col_name: str, set_ids: list[str]) -> dict:
        return self._run(self._remove_sets_from_collection_impl, col_name, set_ids)

    def _remove_sets_from_collection_impl(self, col_name: str, set_ids: list[str]) -> dict:
        if not set_ids:
            return {"removedSets": 0, "removedDiffs": 0}
        self._create_backup_internal(f"从收藏夹「{col_name}」批量移出 {len(set_ids)} 套谱面前自动备份")
        realm = self._open_readwrite()
        removed_sets = 0
        removed_diffs = 0
        try:
            target_col = None
            for c in realm.DynamicApi.All("BeatmapCollection"):
                if (c.DynamicApi.Get[self._String]("Name") or "") == col_name:
                    target_col = c
                    break
            if target_col is None:
                raise KeyError(f"未找到收藏夹「{col_name}」")

            tx = realm.BeginWrite()
            try:
                md5_list = target_col.DynamicApi.GetList[self._String]("BeatmapMD5Hashes")
                existing_md5s = {str(h) for h in md5_list if h}
                target_md5s: set[str] = set()
                for sid in dict.fromkeys(set_ids):
                    bs = self._find_set_by_id(realm, sid)
                    if bs is None:
                        continue
                    set_hit = False
                    for bm in bs.DynamicApi.GetList[self._IRealmObjectBase]("Beatmaps"):
                        md5 = bm.DynamicApi.Get[self._String]("MD5Hash")
                        if md5 and md5 in existing_md5s:
                            target_md5s.add(md5)
                            set_hit = True
                    if set_hit:
                        removed_sets += 1

                if target_md5s:
                    for idx in range(md5_list.Count - 1, -1, -1):
                        if str(md5_list[idx]) in target_md5s:
                            md5_list.RemoveAt(idx)
                            removed_diffs += 1
                target_col.DynamicApi.Set("LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow))
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        self.invalidate_cache()
        return {"removedSets": removed_sets, "removedDiffs": removed_diffs}

    def toggle_skin_delete(self, skin_id: str, delete_pending: bool) -> dict:
        return self._run(self._toggle_skin_delete_impl, skin_id, delete_pending)

    def _toggle_skin_delete_impl(self, skin_id: str, delete_pending: bool) -> dict:
        self._create_backup_internal("修改皮肤删除状态前自动备份")
        realm = self._open_readwrite()
        try:
            g = self._Guid.Parse(skin_id)
            sk = realm.DynamicApi.Find("Skin", g)
            if sk is None:
                raise KeyError("未找到目标皮肤")
            if bool(sk.DynamicApi.Get[self._Boolean]("Protected")):
                raise ValueError("内置受保护皮肤不可删除")
            tx = realm.BeginWrite()
            try:
                sk.DynamicApi.Set("DeletePending", self._RealmValue.op_Implicit(self._Boolean(delete_pending)))
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()
        self.invalidate_cache()
        return {"id": skin_id, "deleted": delete_pending}

    def get_skin_export_info(self, skin_id: str) -> dict:
        return self._run(self._get_skin_export_info_impl, skin_id)

    def _get_skin_export_info_impl(self, skin_id: str) -> dict:
        realm, tmp_path = self._open_readonly_snapshot()
        try:
            g = self._Guid.Parse(skin_id)
            sk = realm.DynamicApi.Find("Skin", g)
            if sk is None:
                raise KeyError("未找到目标皮肤")
            name = sk.DynamicApi.Get[self._String]("Name") or "skin"
            creator = sk.DynamicApi.Get[self._String]("Creator") or "osu! / Unknown"
            protected = bool(sk.DynamicApi.Get[self._Boolean]("Protected"))
            files: list[tuple[str, str]] = []
            for nf in sk.DynamicApi.GetList[self._IRealmObjectBase]("Files"):
                fname = nf.DynamicApi.Get[self._String]("Filename") or ""
                fobj = nf.DynamicApi.Get[self._IRealmObjectBase]("File")
                fhash = (fobj.DynamicApi.Get[self._String]("Hash") if fobj is not None else "") or ""
                if fname and fhash:
                    files.append((fname, fhash))
            return {
                "id": skin_id,
                "name": name,
                "creator": creator,
                "protectedSkin": protected,
                "filesCount": len(files),
                "files": files,
            }
        finally:
            try:
                realm.Dispose()
            finally:
                _cleanup_realm_temp(tmp_path)

    def get_sets_asset_records(self, set_ids: list[str]) -> list[dict]:
        return self._run(self._get_sets_asset_records_impl, set_ids)

    def _get_sets_asset_records_impl(self, set_ids: list[str]) -> list[dict]:
        snap = self._get_snapshot_impl()
        id_set = set(set_ids)
        return [m for m in snap["library"] if m["id"] in id_set]

    def export_sync_manifest_data(self) -> dict[str, Any]:
        snap = self.get_snapshot()
        sets: list[dict[str, Any]] = []
        local_only: list[dict[str, Any]] = []
        col_buckets: dict[str, dict[str, Any]] = {
            c["name"]: {
                "name": c["name"],
                "desc": c.get("desc") or "",
                "onlineIds": set(),
                "md5Hashes": set(),
            }
            for c in snap.get("collections", [])
        }

        for m in snap.get("library", []):
            oid = int(m.get("onlineId") or 0)
            md5s = sorted({str(h) for h in (m.get("md5Hashes") or []) if h})
            if not md5s and m.get("diffs"):
                md5s = sorted({str(d.get("md5")) for d in m["diffs"] if d.get("md5")})
            if oid > 0:
                sets.append(
                    {
                        "onlineId": oid,
                        "artist": m.get("artist") or "Unknown",
                        "title": m.get("title") or "Unknown",
                        "creator": m.get("creator") or "Unknown",
                        "modes": m.get("modes") or ["osu"],
                        "starMin": float(m.get("starMin") or 0.0),
                        "starMax": float(m.get("starMax") or 0.0),
                        "bpm": int(m.get("bpm") or 0),
                        "lengthSec": int(m.get("lengthSec") or 0),
                        "status": m.get("status") or "Ranked",
                        "md5Hashes": md5s,
                        "collections": list(m.get("collections") or []),
                    }
                )
            else:
                local_only.append(
                    {
                        "artist": m.get("artist") or "Unknown",
                        "title": m.get("title") or "Unknown",
                        "creator": m.get("creator") or "Unknown",
                        "modes": m.get("modes") or ["osu"],
                        "starMin": float(m.get("starMin") or 0.0),
                        "starMax": float(m.get("starMax") or 0.0),
                        "status": m.get("status") or "None",
                    }
                )

            for cname in m.get("collections") or []:
                bucket = col_buckets.setdefault(
                    cname,
                    {"name": cname, "desc": "", "onlineIds": set(), "md5Hashes": set()},
                )
                if oid > 0:
                    bucket["onlineIds"].add(oid)
                bucket["md5Hashes"].update(md5s)

        collections_out = [
            {
                "name": b["name"],
                "desc": b["desc"],
                "onlineIds": sorted(b["onlineIds"]),
                "md5Hashes": sorted(b["md5Hashes"]),
            }
            for b in col_buckets.values()
        ]
        skins_out = [
            {
                "id": str(s.get("id") or ""),
                "name": s.get("name") or "Unnamed Skin",
                "creator": s.get("creator") or "osu! / Unknown",
                "filesCount": int(s.get("filesCount") or 0),
                "sizeMB": float(s.get("sizeMB") or 0.0),
                "protectedSkin": bool(s.get("protectedSkin")),
                "deleted": False,
            }
            for s in snap.get("skins", [])
            if not s.get("deleted")
        ]
        return {
            "sets": sets,
            "collections": collections_out,
            "localOnly": local_only,
            "skins": skins_out,
        }

    def apply_sync_collections(self, collections_spec: list[dict]) -> dict[str, int]:
        return self._run(self._apply_sync_collections_impl, collections_spec)

    def _apply_sync_collections_impl(self, collections_spec: list[dict]) -> dict[str, int]:
        if not collections_spec:
            return {"createdCollections": 0, "updatedCollections": 0, "addedDiffs": 0, "matchedSets": 0}

        merged_specs: dict[str, dict] = {}
        for raw in collections_spec:
            cname = str(raw.get("name") or "").strip()
            if not cname:
                continue
            entry = merged_specs.setdefault(
                cname,
                {"name": cname, "desc": "", "onlineIds": set(), "md5Hashes": set()},
            )
            desc = str(raw.get("desc") or "").strip()
            if desc and not entry["desc"]:
                entry["desc"] = desc
            for oid in raw.get("onlineIds") or []:
                try:
                    val = int(oid)
                    if val > 0:
                        entry["onlineIds"].add(val)
                except (TypeError, ValueError):
                    pass
            for h in raw.get("md5Hashes") or []:
                hs = str(h or "").strip()
                if hs:
                    entry["md5Hashes"].add(hs)

        if not merged_specs:
            return {"createdCollections": 0, "updatedCollections": 0, "addedDiffs": 0, "matchedSets": 0}

        self._create_backup_internal(f"云同步合并 {len(merged_specs)} 个收藏夹前自动备份")
        realm = self._open_readwrite()
        created_cols = 0
        updated_cols = 0
        added_diffs = 0
        matched_sets: set[int] = set()
        new_descs: list[tuple[str, str]] = []

        try:
            col_by_name: dict[str, Any] = {}
            for c in realm.DynamicApi.All("BeatmapCollection"):
                cname = (c.DynamicApi.Get[self._String]("Name") or "").strip()
                if cname:
                    col_by_name[cname] = c

            online_to_md5s: dict[int, list[str]] = {}
            valid_local_md5s: set[str] = set()
            for bs in realm.DynamicApi.All("BeatmapSet"):
                if bool(bs.DynamicApi.Get[self._Boolean]("DeletePending")):
                    continue
                oid = int(bs.DynamicApi.Get[self._Int32]("OnlineID") or 0)
                for bm in bs.DynamicApi.GetList[self._IRealmObjectBase]("Beatmaps"):
                    md5 = bm.DynamicApi.Get[self._String]("MD5Hash") or ""
                    if md5:
                        valid_local_md5s.add(md5)
                        if oid > 0:
                            online_to_md5s.setdefault(oid, []).append(md5)

            tx = realm.BeginWrite()
            try:
                for cname, spec in merged_specs.items():
                    target_md5s: list[str] = []
                    seen_target: set[str] = set()
                    for h in spec["md5Hashes"]:
                        if h in valid_local_md5s and h not in seen_target:
                            seen_target.add(h)
                            target_md5s.append(h)
                    for oid in spec["onlineIds"]:
                        if oid in online_to_md5s:
                            matched_sets.add(oid)
                            for h in online_to_md5s[oid]:
                                if h not in seen_target:
                                    seen_target.add(h)
                                    target_md5s.append(h)

                    col_obj = col_by_name.get(cname)
                    is_new = False
                    if col_obj is None:
                        new_guid = self._Guid.NewGuid()
                        col_obj = realm.DynamicApi.CreateObject(
                            "BeatmapCollection", self._Nullable[self._Guid](new_guid)
                        )
                        col_obj.DynamicApi.Set("Name", self._RealmValue.op_Implicit(self._String(cname)))
                        col_by_name[cname] = col_obj
                        created_cols += 1
                        is_new = True
                        if spec["desc"]:
                            new_descs.append((str(new_guid), spec["desc"]))

                    md5_list = col_obj.DynamicApi.GetList[self._String]("BeatmapMD5Hashes")
                    existing_md5s = {str(h) for h in md5_list if h}
                    col_added = 0
                    for h in target_md5s:
                        if h not in existing_md5s:
                            md5_list.Add(self._String(h))
                            existing_md5s.add(h)
                            col_added += 1
                            added_diffs += 1
                    if is_new or col_added > 0:
                        col_obj.DynamicApi.Set(
                            "LastModified", self._RealmValue.op_Implicit(self._DateTimeOffset.UtcNow)
                        )
                        if not is_new and col_added > 0:
                            updated_cols += 1
                tx.Commit()
            except Exception:
                tx.Rollback()
                raise
        finally:
            realm.Dispose()

        if new_descs:
            meta = _read_json(COL_META_PATH)
            for cid, desc in new_descs:
                meta[cid] = {"desc": desc}
            _write_json(COL_META_PATH, meta)

        self.invalidate_cache()
        return {
            "createdCollections": created_cols,
            "updatedCollections": updated_cols,
            "addedDiffs": added_diffs,
            "matchedSets": len(matched_sets),
        }

    def list_backups(self) -> list[dict]:
        return self._run(self._list_backups_impl)

    def _list_backups_impl(self) -> list[dict]:
        items: list[dict] = []
        meta = _read_json(BACKUPS_META_PATH)
        if BACKUPS_DIR.is_dir():
            for p in BACKUPS_DIR.glob("*.bak"):
                st = p.stat()
                m = meta.get(p.name, {})
                created = m.get("createdAt") or datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S")
                items.append(
                    {
                        "id": f"proj:{p.name}",
                        "filename": p.name,
                        "createdAt": created,
                        "sizeMB": round(st.st_size / (1024 * 1024), 2),
                        "note": m.get("note") or "项目备份快照",
                        "_mtime": st.st_mtime,
                    }
                )

        hist_dir = Path(tempfile.gettempdir()) / "osu_realm_backup"
        if hist_dir.is_dir():
            for p in hist_dir.glob("*.bak"):
                st = p.stat()
                items.append(
                    {
                        "id": f"hist:{p.name}",
                        "filename": p.name,
                        "createdAt": datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                        "sizeMB": round(st.st_size / (1024 * 1024), 2),
                        "note": "历史会话初始备份 (Temp)",
                        "_mtime": st.st_mtime,
                    }
                )

        items.sort(key=lambda x: x["_mtime"], reverse=True)
        for it in items:
            it.pop("_mtime", None)
        return items

    def create_backup(self, note: str = "用户手动创建的快照备份") -> dict:
        return self._run(self._create_backup_internal, note)

    def restore_backup(self, backup_id: str) -> dict:
        return self._run(self._restore_backup_impl, backup_id)

    def resolve_backup_file(self, backup_id: str) -> tuple[Path, str]:
        """Thread-safely resolve a backup ID into its .bak Path and note."""
        return self._run(self._resolve_backup_file_impl, backup_id)

    def _resolve_backup_file_impl(self, backup_id: str) -> tuple[Path, str]:
        bak_path = self._resolve_backup_path(backup_id)
        if bak_path is None:
            raise FileNotFoundError("指定的备份文件不存在")
        scope = backup_id.split(":", 1)[0] if ":" in backup_id else ""
        if scope == "proj":
            meta = _read_json(BACKUPS_META_PATH)
            note = str((meta.get(bak_path.name) or {}).get("note") or "项目备份快照")
        elif scope == "hist":
            note = "历史会话初始备份 (Temp)"
        else:
            note = "项目备份快照"
        return bak_path, note

    def _resolve_backup_path(self, backup_id: str) -> Path | None:
        if ":" not in backup_id:
            return None
        scope, fname = backup_id.split(":", 1)
        if "/" in fname or "\\" in fname or ".." in fname:
            return None
        if scope == "proj":
            p = BACKUPS_DIR / fname
        elif scope == "hist":
            p = Path(tempfile.gettempdir()) / "osu_realm_backup" / fname
        else:
            return None
        return p if p.is_file() else None

    def _restore_backup_impl(self, backup_id: str) -> dict:
        if self.is_osu_running():
            raise PermissionError("osu!(lazer) 正在运行，请先关闭客户端后再回滚数据库！")
        bak_path = self._resolve_backup_path(backup_id)
        if bak_path is None:
            raise FileNotFoundError("指定的备份文件不存在")

        self._create_backup_internal(f"回滚至 {bak_path.name} 前自动备份")
        dest = self._realm_file()
        shutil.copy2(bak_path, dest)
        lock_file = Path(str(dest) + ".lock")
        if lock_file.exists():
            try:
                lock_file.unlink()
            except OSError:
                pass
        self.invalidate_cache()
        return {"restored": bak_path.name}
