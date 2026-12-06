from __future__ import annotations

import argparse
import tempfile
import urllib.parse
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .asset_service import (
    export_skin_osk,
    get_or_create_thumbnail,
    guess_mime,
    resolve_hash_path,
)
from .config import FRONTEND_DIR, THUMBS_DIR, detect_osu_paths, load_config, save_config
from .discover_service import DownloadQueueManager, search_beatmaps
from .realm_service import RealmService
from .sync_service import (
    compute_sync_diff,
    fetch_remote_history,
    fetch_remote_manifest,
    ping_sync_server,
    push_remote_manifest,
    rollback_remote_history,
    upload_backup_file,
    upload_skin_archive,
)

_cfg = load_config()
_realm = RealmService(data_path=_cfg["dataPath"], realm_dll_dir=detect_osu_paths()["realmDllDir"])
_queue = DownloadQueueManager(get_exe_path_fn=lambda: load_config().get("exePath", ""))


@asynccontextmanager
async def _lifespan(_: FastAPI):
    _realm.warm_cache_async()
    yield


app = FastAPI(title="osu!Manager Backend", version="1.0.0", lifespan=_lifespan)


class IdsPayload(BaseModel):
    ids: list[str] = Field(default_factory=list)
    reason: str = ""


class CreateCollectionPayload(BaseModel):
    name: str
    desc: str = ""


class RenameCollectionPayload(BaseModel):
    name: str


class CollectionMapsPayload(BaseModel):
    collectionName: str
    setIds: list[str] = Field(default_factory=list)


class CollectionRemovePayload(BaseModel):
    collectionName: str
    setId: str


class BackupPayload(BaseModel):
    note: str = "用户手动创建的快照备份"


class SkinTogglePayload(BaseModel):
    deleted: bool


class DiscoverInstallPayload(BaseModel):
    id: int
    artist: str = "Unknown"
    title: str = "Unknown"
    creator: str = "Unknown"
    sr: float = 0.0
    lnPct: float = 0.0


class SyncPingPayload(BaseModel):
    syncUrl: str | None = None
    syncUser: str | None = None
    syncPass: str | None = None


class SyncPushPayload(BaseModel):
    mode: str = "merge"
    baseVersion: int | None = None


class SyncDownloadMissingPayload(BaseModel):
    onlineIds: list[int] = Field(default_factory=list)
    noVideo: bool | None = None


class SyncRollbackPayload(BaseModel):
    historyId: str


class SyncUploadBackupPayload(BaseModel):
    backupId: str
    note: str | None = None


class SyncUploadSkinPayload(BaseModel):
    skinId: str


class OpenExternalPayload(BaseModel):
    url: str


def _sanitize_external_url(url: str) -> str:
    if not isinstance(url, str) or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        raise ValueError("外部链接包含非法控制字符")
    cleaned = url.strip()
    if not cleaned or len(cleaned) > 4096 or not cleaned.lower().startswith(("http://", "https://")):
        raise ValueError("仅允许打开以 http:// 或 https:// 开头的外部链接")
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("外部链接格式无效")
    return cleaned


def _handle_realm_error(exc: Exception) -> HTTPException:
    if isinstance(exc, PermissionError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail=str(exc).strip("'\""))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, RuntimeError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, FileNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


@app.get("/api/health")
def api_health():
    return {"ok": True}


@app.get("/api/bootstrap")
def api_bootstrap():
    try:
        cfg = load_config()
        _realm.set_paths(cfg["dataPath"], cfg.get("exePath"))
        snap = _realm.get_snapshot()
        snap["settings"] = cfg
        snap["queue"] = _queue.get_queue()
        return snap
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/library/soft-delete")
def api_soft_delete(payload: IdsPayload):
    try:
        res = _realm.soft_delete_sets(payload.ids, reason=payload.reason or "用户手动软删除")
        return res
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/trash/restore")
def api_trash_restore(payload: IdsPayload):
    try:
        return _realm.restore_sets(payload.ids)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/collections")
def api_create_collection(payload: CreateCollectionPayload):
    try:
        return _realm.create_collection(payload.name, payload.desc)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.put("/api/collections/{col_id}")
def api_rename_collection(col_id: str, payload: RenameCollectionPayload):
    try:
        return _realm.rename_collection(col_id, payload.name)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.delete("/api/collections/{col_id}")
def api_delete_collection(col_id: str):
    try:
        return _realm.delete_collection(col_id)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/collections/add-maps")
def api_add_maps_to_collection(payload: CollectionMapsPayload):
    try:
        return _realm.add_sets_to_collection(payload.collectionName, payload.setIds)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/collections/remove-map")
def api_remove_map_from_collection(payload: CollectionRemovePayload):
    try:
        return _realm.remove_set_from_collection(payload.collectionName, payload.setId)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/collections/remove-maps")
def api_remove_maps_from_collection(payload: CollectionMapsPayload):
    try:
        return _realm.remove_sets_from_collection(payload.collectionName, payload.setIds)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/backups")
def api_create_backup(payload: BackupPayload):
    try:
        return _realm.create_backup(note=payload.note)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/backups/{backup_id}/restore")
def api_restore_backup(backup_id: str):
    try:
        return _realm.restore_backup(backup_id)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/skins/{skin_id}/toggle-delete")
def api_toggle_skin_delete(skin_id: str, payload: SkinTogglePayload):
    try:
        return _realm.toggle_skin_delete(skin_id, payload.deleted)
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.post("/api/skins/{skin_id}/export")
def api_export_skin(skin_id: str):
    try:
        cfg = load_config()
        info = _realm.get_skin_export_info(skin_id)
        return export_skin_osk(cfg["dataPath"], info["name"], info["files"], cfg["exportDir"])
    except Exception as exc:
        raise _handle_realm_error(exc) from exc


@app.get("/api/discover/search")
def api_discover_search(
    q: str = Query(default=""),
    mode: str = Query(default="mania-4k"),
    sr_min: float = Query(default=3.0),
    sr_max: float = Query(default=4.0),
    max_ln: float = Query(default=10.0),
    hide_installed: bool = Query(default=True),
):
    try:
        installed_ids: set[int] = set()
        if hide_installed:
            installed_ids = _realm.get_installed_online_ids()
        items = search_beatmaps(
            query=q,
            mode=mode,
            sr_min=sr_min,
            sr_max=sr_max,
            max_ln=max_ln,
            hide_installed=hide_installed,
            installed_online_ids=installed_ids,
        )
        return {"items": items}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"在线找谱请求失败：{exc}") from exc


@app.post("/api/discover/install")
def api_discover_install(payload: DiscoverInstallPayload):
    task = _queue.enqueue(payload.model_dump())
    return {"task": task, "queue": _queue.get_queue()}


@app.get("/api/discover/queue")
def api_discover_queue():
    return {"queue": _queue.get_queue()}


@app.post("/api/discover/queue/clear-done")
def api_discover_queue_clear():
    return {"queue": _queue.clear_done()}


@app.get("/api/settings")
def api_get_settings():
    return load_config()


@app.put("/api/settings")
def api_save_settings(payload: dict[str, Any]):
    cfg = save_config(payload)
    _realm.set_paths(cfg["dataPath"], cfg.get("exePath"))
    return cfg


@app.post("/api/settings/detect")
def api_detect_settings():
    detected = detect_osu_paths()
    return detected


def _handle_sync_error(exc: Exception) -> HTTPException:
    if isinstance(exc, PermissionError):
        return HTTPException(status_code=401, detail=str(exc))
    if isinstance(exc, (FileNotFoundError, KeyError)):
        return HTTPException(status_code=404, detail=str(exc).strip("'\""))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, RuntimeError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, ConnectionError):
        return HTTPException(status_code=502, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


@app.post("/api/sync/ping")
def api_sync_ping(payload: SyncPingPayload):
    try:
        cfg = load_config()
        url = payload.syncUrl if payload.syncUrl is not None else cfg.get("syncUrl", "")
        user = payload.syncUser if payload.syncUser is not None else cfg.get("syncUser", "")
        pw = payload.syncPass if payload.syncPass is not None else cfg.get("syncPass", "")
        return ping_sync_server(url, user, pw)
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.get("/api/sync/status")
def api_sync_status():
    try:
        cfg = load_config()
        remote = fetch_remote_manifest(cfg.get("syncUrl", ""), cfg.get("syncUser", ""), cfg.get("syncPass", ""))
        local_m = _realm.export_sync_manifest_data()
        return compute_sync_diff(local_m, remote)
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/push")
def api_sync_push(payload: SyncPushPayload):
    try:
        cfg = load_config()
        local_m = _realm.export_sync_manifest_data()
        mode = payload.mode if payload.mode in ("merge", "overwrite") else "merge"
        remote_new = push_remote_manifest(
            cfg.get("syncUrl", ""),
            cfg.get("syncUser", ""),
            cfg.get("syncPass", ""),
            local_m,
            device_name=cfg.get("syncDeviceName") or "osu-manager",
            mode=mode,
            base_version=payload.baseVersion,
        )
        diff = compute_sync_diff(local_m, remote_new)
        diff["pushedVersion"] = remote_new.get("version")
        return diff
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/download-missing")
def api_sync_download_missing(payload: SyncDownloadMissingPayload):
    try:
        cfg = load_config()
        no_video = cfg.get("syncNoVideo", True) if payload.noVideo is None else bool(payload.noVideo)
        remote = fetch_remote_manifest(cfg.get("syncUrl", ""), cfg.get("syncUser", ""), cfg.get("syncPass", ""))
        remote_by_oid = {
            int(s["onlineId"]): s for s in (remote.get("sets") or []) if int(s.get("onlineId") or 0) > 0
        }
        installed = _realm.get_installed_online_ids()

        if payload.onlineIds:
            wanted_oids = [int(x) for x in payload.onlineIds if int(x) > 0]
        else:
            wanted_oids = [oid for oid in remote_by_oid if oid not in installed]

        items = [
            {
                "id": oid,
                "artist": remote_by_oid.get(oid, {}).get("artist") or "Unknown",
                "title": remote_by_oid.get(oid, {}).get("title") or f"BeatmapSet #{oid}",
            }
            for oid in wanted_oids
            if oid not in installed
        ]
        added, queue = _queue.enqueue_batch(items, no_video=no_video)
        return {"enqueued": added, "totalRequested": len(items), "queue": queue}
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/apply-collections")
def api_sync_apply_collections():
    try:
        cfg = load_config()
        remote = fetch_remote_manifest(cfg.get("syncUrl", ""), cfg.get("syncUser", ""), cfg.get("syncPass", ""))
        res = _realm.apply_sync_collections(remote.get("collections") or [])
        return res
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.get("/api/sync/history")
def api_sync_history():
    try:
        cfg = load_config()
        return fetch_remote_history(cfg.get("syncUrl", ""), cfg.get("syncUser", ""), cfg.get("syncPass", ""))
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/rollback")
def api_sync_rollback(payload: SyncRollbackPayload):
    try:
        cfg = load_config()
        remote_new = rollback_remote_history(
            cfg.get("syncUrl", ""),
            cfg.get("syncUser", ""),
            cfg.get("syncPass", ""),
            payload.historyId,
        )
        local_m = _realm.export_sync_manifest_data()
        return compute_sync_diff(local_m, remote_new)
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/upload-backup")
def api_sync_upload_backup(payload: SyncUploadBackupPayload):
    try:
        cfg = load_config()
        bak_path, default_note = _realm.resolve_backup_file(payload.backupId)
        note = (payload.note if payload.note is not None else "").strip() or default_note
        return upload_backup_file(
            cfg.get("syncUrl", ""),
            cfg.get("syncUser", ""),
            cfg.get("syncPass", ""),
            bak_path,
            device_name=cfg.get("syncDeviceName") or "osu-manager",
            note=note,
        )
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/sync/upload-skin")
def api_sync_upload_skin(payload: SyncUploadSkinPayload):
    try:
        cfg = load_config()
        info = _realm.get_skin_export_info(payload.skinId)
        if info.get("protectedSkin"):
            raise ValueError("系统默认皮肤受保护，无需打包上传")
        raw_files = info.get("files") or []
        with tempfile.TemporaryDirectory(prefix="osumgr_skin_") as tmp_dir:
            pack_res = export_skin_osk(
                cfg["dataPath"],
                info.get("name") or "skin",
                raw_files,
                tmp_dir,
            )
            files_packed = int(pack_res.get("filesPacked") or 0)
            if files_packed <= 0:
                raise ValueError("该皮肤暂无可打包的本地实体文件")
            osk_path = Path(pack_res["oskPath"])
            skin_meta = {
                "id": info.get("id") or payload.skinId,
                "name": info.get("name") or osk_path.stem,
                "creator": info.get("creator") or "osu! / Unknown",
                "filesCount": int(info.get("filesCount") if info.get("filesCount") is not None else len(raw_files)) or files_packed,
            }
            return upload_skin_archive(
                cfg.get("syncUrl", ""),
                cfg.get("syncUser", ""),
                cfg.get("syncPass", ""),
                osk_path,
                skin_meta,
                device_name=cfg.get("syncDeviceName") or "osu-manager",
            )
    except Exception as exc:
        raise _handle_sync_error(exc) from exc


@app.post("/api/open-external")
def api_open_external(payload: OpenExternalPayload):
    try:
        target = _sanitize_external_url(payload.url)
        opened = bool(webbrowser.open(target))
        return {"ok": opened, "url": target}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/file/{file_hash}")
def api_get_file(
    file_hash: str,
    ext: str = Query(default=""),
    w: int = Query(default=0, ge=0, le=1600),
):
    cfg = load_config()
    if w > 0:
        path, media_type = get_or_create_thumbnail(cfg["dataPath"], file_hash, ext, w, THUMBS_DIR)
    else:
        path = resolve_hash_path(cfg["dataPath"], file_hash)
        media_type = guess_mime(ext)
    if path is None:
        raise HTTPException(status_code=404, detail="资源文件不存在")
    return FileResponse(
        path=path,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


def _asset_version(rel_path: str) -> str:
    try:
        return str((FRONTEND_DIR / rel_path).stat().st_mtime_ns)
    except OSError:
        return "0"


@app.middleware("http")
async def no_cache_frontend_assets(request: Request, call_next):
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


def _render_versioned_index() -> HTMLResponse:
    index_path = FRONTEND_DIR / "index.html"
    if not index_path.is_file():
        raise HTTPException(status_code=404, detail="前端页面不存在")
    html = index_path.read_text(encoding="utf-8")
    html = html.replace('href="styles.css"', f'href="styles.css?v={_asset_version("styles.css")}"')
    html = html.replace('src="data/mockData.js"', f'src="data/mockData.js?v={_asset_version("data/mockData.js")}"')
    html = html.replace('src="app.js"', f'src="app.js?v={_asset_version("app.js")}"')
    return HTMLResponse(
        content=html,
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.get("/", include_in_schema=False)
def frontend_index():
    return _render_versioned_index()


@app.get("/index.html", include_in_schema=False)
def frontend_index_html():
    return _render_versioned_index()


if FRONTEND_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")


def main():
    parser = argparse.ArgumentParser(description="osu!Manager Backend Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
