from __future__ import annotations

import json
import os
import socket
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = PROJECT_ROOT / "config.json"
BACKUPS_DIR = PROJECT_ROOT / "backups"
BACKUPS_META_PATH = BACKUPS_DIR / "backups_meta.json"
DOWNLOADS_DIR = PROJECT_ROOT / "downloads"
TRASH_REASONS_PATH = PROJECT_ROOT / "trash_reasons.json"
COL_META_PATH = PROJECT_ROOT / "collections_meta.json"
FRONTEND_DIR = PROJECT_ROOT / "frontend"
CACHE_DIR = PROJECT_ROOT / "cache"
THUMBS_DIR = CACHE_DIR / "thumbs"

_CONFIG_CACHE: dict | None = None


def detect_osu_paths() -> dict[str, str]:
    local_app = Path(os.environ.get("LOCALAPPDATA", r"C:\Users\Public\AppData\Local"))
    roaming_app = Path(os.environ.get("APPDATA", r"C:\Users\Public\AppData\Roaming"))

    exe_candidates = [
        local_app / "osulazer" / "current" / "osu!.exe",
        local_app / "osulazer" / "osu!.exe",
    ]
    exe_path = ""
    for cand in exe_candidates:
        if cand.exists():
            exe_path = str(cand)
            break
    if not exe_path:
        exe_path = str(exe_candidates[0])

    data_path = ""
    storage_ini = roaming_app / "osu" / "storage.ini"
    if storage_ini.exists():
        try:
            for line in storage_ini.read_text(encoding="utf-8", errors="ignore").splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    if k.strip().lower() == "fullpath" and v.strip():
                        data_path = v.strip()
                        break
        except OSError:
            pass
    if not data_path:
        fallback = roaming_app / "osu"
        data_path = str(fallback)

    realm_dll_dir = str(Path(exe_path).parent)
    return {
        "exePath": exe_path,
        "dataPath": data_path,
        "realmDllDir": realm_dll_dir,
    }


def _default_config() -> dict:
    detected = detect_osu_paths()
    return {
        "exePath": detected["exePath"],
        "dataPath": detected["dataPath"],
        "exportDir": r"D:\Exports\osu-assets",
        "defaultMode": "mania-4k",
        "defaultStarMin": 3.0,
        "defaultStarMax": 4.0,
        "defaultMaxLn": 10,
        "mirrorPriority": "Sayobot → osu.direct → Beatconnect",
        "syncUrl": "http://134.175.67.86/osu-sync",
        "syncUser": "",
        "syncPass": "",
        "syncDeviceName": socket.gethostname() or "My-PC",
        "syncNoVideo": True,
    }


def load_config() -> dict:
    global _CONFIG_CACHE
    if _CONFIG_CACHE is not None:
        return dict(_CONFIG_CACHE)
    cfg = _default_config()
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update({k: v for k, v in raw.items() if v is not None})
        except (OSError, json.JSONDecodeError):
            pass
    _CONFIG_CACHE = dict(cfg)
    return dict(cfg)


def save_config(updates: dict) -> dict:
    global _CONFIG_CACHE
    cfg = load_config()
    allowed_keys = set(_default_config().keys())
    for k, v in updates.items():
        if k in allowed_keys:
            cfg[k] = v
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    _CONFIG_CACHE = dict(cfg)
    return dict(cfg)
