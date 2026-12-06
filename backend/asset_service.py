from __future__ import annotations

import os
import re
import shutil
import tempfile
import zipfile
from pathlib import Path

AUDIO_EXTS = {".mp3", ".ogg", ".wav", ".flac", ".m4a", ".aac"}
VIDEO_EXTS = {".mp4", ".avi", ".flv", ".mkv", ".webm", ".wmv", ".mov"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".osb"}
THUMB_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"}

MIME_MAP = {
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
}

_HEX_RE = re.compile(r"^[0-9a-fA-F]{4,128}$")
_INVALID_FS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def sanitize_filename(name: str, fallback: str = "untitled") -> str:
    cleaned = _INVALID_FS_RE.sub("_", (name or "").strip()).strip(". ")
    return cleaned[:100] or fallback


def guess_mime(ext: str | None) -> str:
    if not ext:
        return "application/octet-stream"
    ext_l = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
    return MIME_MAP.get(ext_l, "application/octet-stream")


def resolve_hash_path(data_path: str | Path, file_hash: str | None) -> Path | None:
    if not file_hash:
        return None
    h = file_hash.strip().lower()
    if not _HEX_RE.match(h):
        return None
    p = Path(data_path) / "files" / h[0] / h[:2] / h
    if p.is_file():
        return p
    return None


def scan_disk_file_sizes(data_path: str | Path) -> dict[str, int]:
    """Walk <data_path>/files once using os.scandir and return {hash: size_bytes}."""
    files_root = Path(data_path) / "files"
    sizes: dict[str, int] = {}
    if not files_root.is_dir():
        return sizes
    stack = [str(files_root)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        elif entry.is_file(follow_symlinks=False):
                            sizes[entry.name.lower()] = entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return sizes


def get_or_create_thumbnail(
    data_path: str | Path,
    file_hash: str,
    ext: str | None,
    width: int,
    cache_dir: Path,
) -> tuple[Path | None, str]:
    """Return a cached resized thumbnail (or fallback to original path) and its MIME type."""
    orig_path = resolve_hash_path(data_path, file_hash)
    orig_mime = guess_mime(ext)
    if orig_path is None:
        return None, orig_mime

    ext_l = (ext or "").strip().lower()
    if ext_l and not ext_l.startswith("."):
        ext_l = f".{ext_l}"
    if width <= 0 or ext_l not in THUMB_IMAGE_EXTS:
        return orig_path, orig_mime

    try:
        from PIL import Image, ImageOps, features
    except ImportError:
        return orig_path, orig_mime

    if width <= 160:
        bucket = 120
    elif width <= 480:
        bucket = 380
    else:
        bucket = 800

    if features.check("webp"):
        out_ext = ".webp"
        out_mime = "image/webp"
        out_format = "WEBP"
    else:
        out_ext = ".jpg"
        out_mime = "image/jpeg"
        out_format = "JPEG"

    h = file_hash.strip().lower()
    cache_dir_p = Path(cache_dir)
    thumb_path = cache_dir_p / f"{h}_{bucket}{out_ext}"
    try:
        if thumb_path.is_file() and thumb_path.stat().st_size > 0:
            return thumb_path, out_mime
    except OSError:
        pass

    tmp_path: Path | None = None
    try:
        cache_dir_p.mkdir(parents=True, exist_ok=True)
        with Image.open(orig_path) as raw_im:
            im = ImageOps.exif_transpose(raw_im)
            if im.mode in ("P", "PA", "LA", "RGBA") or "transparency" in im.info:
                rgba = im.convert("RGBA")
                bg = Image.new("RGB", rgba.size, (18, 15, 26))
                bg.paste(rgba, mask=rgba.getchannel("A"))
                im = bg
            elif im.mode != "RGB":
                im = im.convert("RGB")
            if im.width > bucket:
                new_h = max(1, int(round(im.height * (bucket / im.width))))
                im = im.resize((bucket, new_h), Image.Resampling.LANCZOS)
            fd, tmp_name = tempfile.mkstemp(prefix=f".{h}_{bucket}_", suffix=out_ext, dir=str(cache_dir_p))
            os.close(fd)
            tmp_path = Path(tmp_name)
            im.save(tmp_path, format=out_format, quality=82)
        os.replace(tmp_path, thumb_path)
        tmp_path = None
        return thumb_path, out_mime
    except Exception:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
        return orig_path, orig_mime


def analyze_storage(
    disk_sizes: dict[str, int],
    active_file_entries: list[tuple[str, str]],
    trash_hashes: set[str],
    skin_file_entries: list[tuple[str, str]],
) -> dict:
    """Categorize real disk bytes across audio, video, images, skins, and trash/unreferenced."""
    bytes_audio = 0
    bytes_video = 0
    bytes_image = 0
    bytes_skin = 0
    bytes_reclaim = 0

    classified: set[str] = set()

    # 1. Active beatmap assets
    for h, fname in active_file_entries:
        hl = h.lower()
        if hl in classified:
            continue
        sz = disk_sizes.get(hl, 0)
        ext = os.path.splitext(fname)[1].lower()
        if ext in AUDIO_EXTS:
            bytes_audio += sz
            classified.add(hl)
        elif ext in VIDEO_EXTS:
            bytes_video += sz
            classified.add(hl)
        elif ext in IMAGE_EXTS:
            bytes_image += sz
            classified.add(hl)

    # 2. Active skin assets
    for h, _ in skin_file_entries:
        hl = h.lower()
        if hl in classified:
            continue
        sz = disk_sizes.get(hl, 0)
        bytes_skin += sz
        classified.add(hl)

    # 3. Remaining files (trash BeatmapSets, .osu text maps, unreferenced/orphan files)
    for hl, sz in disk_sizes.items():
        if hl not in classified:
            bytes_reclaim += sz

    gb = 1024.0 ** 3
    segments = [
        {"label": "音频文件", "gb": round(bytes_audio / gb, 2), "color": "#ff66aa"},
        {"label": "背景视频", "gb": round(bytes_video / gb, 2), "color": "#f59e0b"},
        {"label": "背景图与故事板", "gb": round(bytes_image / gb, 2), "color": "#38bdf8"},
        {"label": "皮肤资源", "gb": round(bytes_skin / gb, 2), "color": "#a78bfa"},
        {"label": "待清理 / 谱面文本", "gb": round(bytes_reclaim / gb, 2), "color": "#64748b"},
    ]
    total_bytes = sum(disk_sizes.values())
    total_gb = round(total_bytes / gb, 2)
    return {"totalGB": total_gb, "segments": segments}


def extract_beatmap_assets(data_path: str | Path, targets: list[dict], export_dir: str) -> dict:
    """Copy audio and background image files for selected beatmap sets into export_dir."""
    out_root = Path(export_dir)
    out_root.mkdir(parents=True, exist_ok=True)
    exported_sets = 0
    exported_files = 0

    for item in targets:
        folder_name = sanitize_filename(f"{item.get('artist', '')} - {item.get('title', '')}", item["id"][:8])
        dest_dir = out_root / folder_name
        dest_dir.mkdir(parents=True, exist_ok=True)
        copied_any = False

        for hash_key, name_key, default_name in [
            ("audioHash", "audioFilename", "audio.mp3"),
            ("bgHash", "bgFilename", "background.jpg"),
        ]:
            fh = item.get(hash_key)
            src = resolve_hash_path(data_path, fh)
            if not src:
                continue
            raw_name = Path(item.get(name_key) or default_name).name
            safe_name = sanitize_filename(raw_name, default_name)
            shutil.copy2(src, dest_dir / safe_name)
            exported_files += 1
            copied_any = True

        if copied_any:
            exported_sets += 1

    return {"exportedSets": exported_sets, "exportedFiles": exported_files, "exportDir": str(out_root)}


def export_skin_osk(data_path: str | Path, skin_name: str, skin_files: list[tuple[str, str]], export_dir: str) -> dict:
    """Package a skin's RealmNamedFileUsage files into a .osk archive."""
    out_root = Path(export_dir)
    out_root.mkdir(parents=True, exist_ok=True)
    safe_skin = sanitize_filename(skin_name, "skin")
    osk_path = out_root / f"{safe_skin}.osk"

    packed = 0
    with zipfile.ZipFile(osk_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        used_names: set[str] = set()
        for filename, file_hash in skin_files:
            src = resolve_hash_path(data_path, file_hash)
            if not src:
                continue
            arcname = filename.replace("\\", "/").lstrip("/")
            if not arcname or arcname in used_names:
                continue
            used_names.add(arcname)
            zf.write(src, arcname=arcname)
            packed += 1

    return {"oskPath": str(osk_path), "filesPacked": packed, "exportDir": str(out_root)}
