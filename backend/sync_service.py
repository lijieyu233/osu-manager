from __future__ import annotations

import base64
import ipaddress
import json
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _normalize_base_url(sync_url: str) -> str:
    url = (sync_url or "").strip().rstrip("/")
    if not url:
        raise ValueError("请先在偏好设置中填写同步服务器地址")
    if not url.startswith(("http://", "https://")):
        raise ValueError("同步服务器地址必须以 http:// 或 https:// 开头")
    return url


def _should_bypass_proxy(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").strip().lower()
    if not host or host == "localhost" or host.endswith(".local"):
        return True
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _build_headers(user: str, password: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    headers: dict[str, str] = {"User-Agent": "osu-manager-sync/1.0"}
    if (user or "").strip():
        token = base64.b64encode(f"{user.strip()}:{password or ''}".encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {token}"
    if extra:
        for k, v in extra.items():
            headers[k] = str(v).replace("\r", "").replace("\n", "")
    return headers


def _build_opener(target: str):
    return (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if _should_bypass_proxy(target)
        else urllib.request.build_opener()
    )


def _open_and_parse_json(opener, req: urllib.request.Request, timeout: int) -> dict[str, Any]:
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        body_txt = ""
        try:
            body_txt = exc.read().decode("utf-8", errors="ignore")
        except Exception:
            pass
        detail = body_txt
        try:
            parsed = json.loads(body_txt)
            if isinstance(parsed, dict) and parsed.get("detail"):
                detail = str(parsed["detail"])
        except Exception:
            pass
        if exc.code in (401, 403):
            raise PermissionError("云同步认证失败：请检查账号与密码是否正确") from exc
        if exc.code == 409:
            raise RuntimeError(detail or "云端存在更新版本冲突，请刷新后再试") from exc
        if exc.code == 413:
            raise ValueError(
                f"上传文件过大，超出同步服务器大小限制：{detail}" if detail else "上传文件过大，超出同步服务器大小限制 (HTTP 413)"
            ) from exc
        raise RuntimeError(f"同步服务器返回 HTTP {exc.code}：{detail or exc.reason}") from exc
    except urllib.error.URLError as exc:
        raise ConnectionError(f"无法连接同步服务器：{exc.reason}") from exc
    except TimeoutError as exc:
        raise ConnectionError("连接同步服务器超时，请检查网络或服务器状态") from exc
    except OSError as exc:
        raise ConnectionError(f"与同步服务器通信失败：{exc}") from exc


def _request_json(
    sync_url: str,
    api_path: str,
    user: str,
    password: str,
    method: str = "GET",
    payload: dict | None = None,
    timeout: int = 20,
) -> dict[str, Any]:
    base = _normalize_base_url(sync_url)
    target = f"{base}{api_path}"
    extra: dict[str, str] = {}
    data_bytes = None
    if payload is not None:
        data_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        extra["Content-Type"] = "application/json"

    headers = _build_headers(user, password, extra)
    opener = _build_opener(target)
    req = urllib.request.Request(target, data=data_bytes, headers=headers, method=method)
    return _open_and_parse_json(opener, req, timeout=timeout)


def _request_raw_upload(
    sync_url: str,
    api_path: str,
    user: str,
    password: str,
    file_path: Path,
    extra_headers: dict[str, str] | None = None,
    timeout: int = 180,
) -> dict[str, Any]:
    """Stream a binary file via HTTP POST with Content-Length and proxy-bypass support."""
    path = Path(file_path)
    if not path.is_file():
        raise FileNotFoundError(f"待上传文件不存在：{path}")

    base = _normalize_base_url(sync_url)
    target = f"{base}{api_path}"
    file_size = path.stat().st_size
    merged_extra: dict[str, str] = {
        "Content-Type": "application/octet-stream",
        "Content-Length": str(file_size),
    }
    if extra_headers:
        merged_extra.update(extra_headers)
    headers = _build_headers(user, password, merged_extra)
    opener = _build_opener(target)

    with path.open("rb") as fh:
        req = urllib.request.Request(target, data=fh, headers=headers, method="POST")
        return _open_and_parse_json(opener, req, timeout=timeout)


def ping_sync_server(sync_url: str, user: str, password: str) -> dict[str, Any]:
    return _request_json(sync_url, "/api/ping", user, password, method="GET", timeout=12)


def fetch_remote_manifest(sync_url: str, user: str, password: str) -> dict[str, Any]:
    return _request_json(sync_url, "/api/manifest", user, password, method="GET", timeout=20)


def push_remote_manifest(
    sync_url: str,
    user: str,
    password: str,
    local_manifest: dict[str, Any],
    device_name: str,
    mode: str = "merge",
    base_version: int | None = None,
) -> dict[str, Any]:
    return _request_json(
        sync_url,
        "/api/manifest",
        user,
        password,
        method="PUT",
        payload={
            "mode": mode,
            "baseVersion": base_version,
            "deviceName": device_name or "osu-manager",
            "manifest": local_manifest,
        },
        timeout=30,
    )


def fetch_remote_history(sync_url: str, user: str, password: str) -> dict[str, Any]:
    return _request_json(sync_url, "/api/history", user, password, method="GET", timeout=15)


def rollback_remote_history(sync_url: str, user: str, password: str, history_id: str) -> dict[str, Any]:
    return _request_json(
        sync_url,
        "/api/rollback",
        user,
        password,
        method="POST",
        payload={"historyId": history_id},
        timeout=20,
    )


def upload_backup_file(
    sync_url: str,
    user: str,
    password: str,
    file_path: Path,
    device_name: str,
    note: str = "",
) -> dict[str, Any]:
    """Upload a local client.realm .bak snapshot file to the osu-sync server."""
    path = Path(file_path)
    clean_device = (device_name or "osu-manager").strip() or "osu-manager"
    extra_headers = {
        "X-Backup-Filename": urllib.parse.quote(path.name, safe=""),
        "X-Backup-Kind": "realm",
        "X-Device-Name": urllib.parse.quote(clean_device, safe=""),
        "X-Backup-Note": urllib.parse.quote(str(note or ""), safe=""),
    }
    return _request_raw_upload(
        sync_url,
        "/api/backups/upload",
        user,
        password,
        path,
        extra_headers=extra_headers,
        timeout=180,
    )


def upload_skin_archive(
    sync_url: str,
    user: str,
    password: str,
    osk_path: Path,
    skin_meta: dict[str, Any],
    device_name: str,
) -> dict[str, Any]:
    """Upload a packaged .osk skin archive to the osu-sync server."""
    path = Path(osk_path)
    meta = skin_meta or {}
    clean_device = (device_name or "osu-manager").strip() or "osu-manager"
    raw_filename = str(meta.get("filename") or path.name or "skin.osk").strip() or "skin.osk"
    if not raw_filename.lower().endswith(".osk"):
        raw_filename = f"{raw_filename}.osk"
    skin_name = str(meta.get("name") or path.stem or "skin")
    skin_creator = str(meta.get("creator") or "")
    skin_id = str(meta.get("id") or "").strip()
    files_count = int(meta.get("filesCount") or meta.get("files_count") or 0)

    extra_headers = {
        "X-Skin-Filename": urllib.parse.quote(raw_filename, safe=""),
        "X-Skin-Name": urllib.parse.quote(skin_name, safe=""),
        "X-Skin-Creator": urllib.parse.quote(skin_creator, safe=""),
        "X-Skin-Id": skin_id,
        "X-Skin-Files-Count": str(files_count),
        "X-Device-Name": urllib.parse.quote(clean_device, safe=""),
    }
    return _request_raw_upload(
        sync_url,
        "/api/skins/upload",
        user,
        password,
        path,
        extra_headers=extra_headers,
        timeout=180,
    )


def compute_sync_diff(local_manifest: dict[str, Any], remote_manifest: dict[str, Any]) -> dict[str, Any]:
    local_sets = local_manifest.get("sets") or []
    remote_sets = remote_manifest.get("sets") or []
    local_cols = local_manifest.get("collections") or []
    remote_cols = remote_manifest.get("collections") or []

    local_by_oid = {int(s["onlineId"]): s for s in local_sets if int(s.get("onlineId") or 0) > 0}
    remote_by_oid = {int(s["onlineId"]): s for s in remote_sets if int(s.get("onlineId") or 0) > 0}

    missing_locally = [s for oid, s in remote_by_oid.items() if oid not in local_by_oid]
    only_locally = [s for oid, s in local_by_oid.items() if oid not in remote_by_oid]
    missing_locally.sort(key=lambda x: (str(x.get("title") or "").lower(), int(x.get("onlineId") or 0)))

    local_col_map = {str(c.get("name") or ""): c for c in local_cols if c.get("name")}
    new_cols_count = 0
    pending_cols_merge = 0
    for rc in remote_cols:
        cname = str(rc.get("name") or "").strip()
        if not cname:
            continue
        r_oids = {int(o) for o in (rc.get("onlineIds") or []) if int(o or 0) > 0}
        r_md5s = {str(h) for h in (rc.get("md5Hashes") or []) if h}
        lc = local_col_map.get(cname)
        if lc is None:
            new_cols_count += 1
            if any(oid in local_by_oid for oid in r_oids):
                pending_cols_merge += 1
            continue
        l_oids = {int(o) for o in (lc.get("onlineIds") or []) if int(o or 0) > 0}
        l_md5s = {str(h) for h in (lc.get("md5Hashes") or []) if h}
        has_local_addition = any((oid in local_by_oid and oid not in l_oids) for oid in r_oids) or bool(
            r_md5s - l_md5s
        )
        if has_local_addition:
            pending_cols_merge += 1

    return {
        "remoteVersion": int(remote_manifest.get("version") or 0),
        "remoteUpdatedAt": remote_manifest.get("updatedAt") or "",
        "remoteUpdatedBy": remote_manifest.get("updatedBy") or "",
        "localSetsCount": len(local_by_oid),
        "remoteSetsCount": len(remote_by_oid),
        "localCollectionsCount": len(local_col_map),
        "remoteCollectionsCount": len([c for c in remote_cols if c.get("name")]),
        "localOnlyCount": len(local_manifest.get("localOnly") or []),
        "remoteLocalOnlyCount": len(remote_manifest.get("localOnly") or []),
        "missingLocally": missing_locally,
        "onlyLocallyCount": len(only_locally),
        "newCollectionsCount": new_cols_count,
        "pendingCollectionsMergeCount": pending_cols_merge,
    }
