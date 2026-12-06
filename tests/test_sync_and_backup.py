from __future__ import annotations

import base64
import http.server
import io
import json
import sys
import tempfile
import threading
import types
import unittest
import urllib.parse
import zipfile
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

# Ensure desktop.py can be imported in headless backend-only Python environments without GUI windows.
if "webview" not in sys.modules:
    sys.modules["webview"] = types.ModuleType("webview")

import desktop
from backend import realm_service as realm_mod
from backend import server as server_mod
from backend import sync_service


class _MockSyncRecorder:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.next_status: int = 200
        self.next_body: dict = {"ok": True}
        self.next_raw_text: str | None = None


def _start_mock_sync_server(recorder: _MockSyncRecorder):
    class Handler(http.server.BaseHTTPRequestHandler):
        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length > 0 else b""
            recorder.requests.append(
                {
                    "method": method,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
            )
            status = recorder.next_status
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.end_headers()
            if recorder.next_raw_text is not None:
                self.wfile.write(recorder.next_raw_text.encode("utf-8"))
            else:
                self.wfile.write(json.dumps(recorder.next_body, ensure_ascii=False).encode("utf-8"))

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

        def do_PUT(self) -> None:
            self._handle("PUT")

        def log_message(self, format: str, *args) -> None:
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{srv.server_port}/osu-sync"


class TestSyncService(unittest.TestCase):
    def setUp(self) -> None:
        self.recorder = _MockSyncRecorder()
        self.srv, self.base_url = _start_mock_sync_server(self.recorder)

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()

    def test_proxy_bypass_detection(self) -> None:
        self.assertTrue(sync_service._should_bypass_proxy("http://127.0.0.1:8000/osu-sync"))
        self.assertTrue(sync_service._should_bypass_proxy("http://134.175.67.86/osu-sync"))
        self.assertTrue(sync_service._should_bypass_proxy("http://localhost:8080/osu-sync"))
        self.assertFalse(sync_service._should_bypass_proxy("https://sync.example.com/osu-sync"))

    def test_push_remote_manifest_includes_skins(self) -> None:
        self.recorder.next_body = {"version": 3, "sets": [], "collections": [], "skins": [{"id": "s1"}]}
        local_manifest = {
            "sets": [{"onlineId": 123, "title": "Song"}],
            "collections": [{"name": "4K", "onlineIds": [123], "md5Hashes": ["abc"]}],
            "localOnly": [],
            "skins": [
                {
                    "id": "skin-1",
                    "name": "MySkin",
                    "creator": "Player",
                    "filesCount": 12,
                    "sizeMB": 4.2,
                    "protectedSkin": False,
                    "deleted": False,
                }
            ],
        }
        res = sync_service.push_remote_manifest(
            self.base_url,
            "alice",
            "secret",
            local_manifest,
            device_name="Home-PC",
            mode="merge",
            base_version=2,
        )
        self.assertEqual(res["version"], 3)
        req = self.recorder.requests[-1]
        self.assertEqual(req["method"], "PUT")
        self.assertEqual(req["path"], "/osu-sync/api/manifest")
        expected_auth = "Basic " + base64.b64encode(b"alice:secret").decode("ascii")
        self.assertEqual(req["headers"].get("authorization"), expected_auth)
        sent = json.loads(req["body"].decode("utf-8"))
        self.assertEqual(sent["deviceName"], "Home-PC")
        self.assertEqual(sent["mode"], "merge")
        self.assertEqual(sent["baseVersion"], 2)
        self.assertEqual(len(sent["manifest"]["skins"]), 1)
        self.assertEqual(sent["manifest"]["skins"][0]["name"], "MySkin")

    def test_upload_backup_file_streams_binary_and_encoded_headers(self) -> None:
        self.recorder.next_body = {"ok": True, "filename": "client.realm.test.bak"}
        payload = b"REALM_BINARY_\x00\x01\x02" * 512
        with tempfile.TemporaryDirectory() as td:
            bak_path = Path(td) / "client.realm.20261206_120000.bak"
            bak_path.write_bytes(payload)

            res = sync_service.upload_backup_file(
                self.base_url,
                "bob",
                "pw123",
                bak_path,
                device_name="测试主机 PC",
                note="整理前手动备份 (v1)",
            )

        self.assertTrue(res["ok"])
        req = self.recorder.requests[-1]
        self.assertEqual(req["method"], "POST")
        self.assertEqual(req["path"], "/osu-sync/api/backups/upload")
        self.assertEqual(req["body"], payload)
        h = req["headers"]
        expected_auth = "Basic " + base64.b64encode(b"bob:pw123").decode("ascii")
        self.assertEqual(h.get("authorization"), expected_auth)
        self.assertEqual(h.get("content-type"), "application/octet-stream")
        self.assertEqual(h.get("content-length"), str(len(payload)))
        self.assertEqual(urllib.parse.unquote(h.get("x-backup-filename", "")), bak_path.name)
        self.assertEqual(h.get("x-backup-kind"), "realm")
        self.assertEqual(urllib.parse.unquote(h.get("x-device-name", "")), "测试主机 PC")
        self.assertEqual(urllib.parse.unquote(h.get("x-backup-note", "")), "整理前手动备份 (v1)")

    def test_upload_skin_archive_headers_and_body(self) -> None:
        self.recorder.next_body = {"ok": True, "filename": "NeonSkin.osk"}
        with tempfile.TemporaryDirectory() as td:
            osk_path = Path(td) / "NeonSkin.osk"
            osk_bytes = b"PK\x03\x04fake-osk-content"
            osk_path.write_bytes(osk_bytes)

            res = sync_service.upload_skin_archive(
                self.base_url,
                "",
                "",
                osk_path,
                {
                    "id": "guid-skin-01",
                    "name": "Neon 霓虹皮肤",
                    "creator": "作者A",
                    "filesCount": 42,
                },
                device_name="Laptop-01",
            )

        self.assertTrue(res["ok"])
        req = self.recorder.requests[-1]
        self.assertEqual(req["method"], "POST")
        self.assertEqual(req["path"], "/osu-sync/api/skins/upload")
        self.assertEqual(req["body"], osk_bytes)
        h = req["headers"]
        self.assertNotIn("authorization", h)
        self.assertEqual(h.get("content-type"), "application/octet-stream")
        self.assertEqual(urllib.parse.unquote(h.get("x-skin-filename", "")), "NeonSkin.osk")
        self.assertEqual(urllib.parse.unquote(h.get("x-skin-name", "")), "Neon 霓虹皮肤")
        self.assertEqual(urllib.parse.unquote(h.get("x-skin-creator", "")), "作者A")
        self.assertEqual(h.get("x-skin-id"), "guid-skin-01")
        self.assertEqual(h.get("x-skin-files-count"), "42")
        self.assertEqual(urllib.parse.unquote(h.get("x-device-name", "")), "Laptop-01")

    def test_upload_error_translations(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bak_path = Path(td) / "a.bak"
            bak_path.write_bytes(b"abc")

            for code in (401, 403):
                self.recorder.next_status = code
                self.recorder.next_body = {"detail": "unauthorized"}
                with self.assertRaises(PermissionError):
                    sync_service.upload_backup_file(self.base_url, "u", "p", bak_path, "PC", "n")

            self.recorder.next_status = 413
            self.recorder.next_body = {"detail": "file too large"}
            with self.assertRaises(ValueError) as ctx:
                sync_service.upload_backup_file(self.base_url, "u", "p", bak_path, "PC", "n")
            self.assertIn("过大", str(ctx.exception))

            missing = Path(td) / "missing.bak"
            with self.assertRaises(FileNotFoundError):
                sync_service.upload_backup_file(self.base_url, "u", "p", missing, "PC", "n")


class TestRealmServiceExtensions(unittest.TestCase):
    def test_export_sync_manifest_data_includes_active_skins(self) -> None:
        svc = realm_mod.RealmService(data_path=Path(tempfile.gettempdir()))
        fake_snap = {
            "library": [
                {
                    "onlineId": 1001,
                    "artist": "Artist",
                    "title": "Track",
                    "creator": "Mapper",
                    "modes": ["mania-4k"],
                    "starMin": 3.2,
                    "starMax": 4.1,
                    "bpm": 180,
                    "lengthSec": 120,
                    "status": "Ranked",
                    "md5Hashes": ["deadbeef"],
                    "collections": ["Fav"],
                }
            ],
            "collections": [{"name": "Fav", "desc": "Favorite maps"}],
            "skins": [
                {
                    "id": "sk-1",
                    "name": "Argon",
                    "creator": "ppy",
                    "filesCount": 0,
                    "sizeMB": 0.0,
                    "protectedSkin": True,
                    "deleted": False,
                },
                {
                    "id": "sk-2",
                    "name": "Mania 4K Pro",
                    "creator": "Skinner",
                    "filesCount": 88,
                    "sizeMB": 12.5,
                    "protectedSkin": False,
                    "deleted": False,
                },
                {
                    "id": "sk-3",
                    "name": "Pending Delete Skin",
                    "creator": "Old",
                    "filesCount": 10,
                    "sizeMB": 1.2,
                    "protectedSkin": False,
                    "deleted": True,
                },
            ],
        }
        with mock.patch.object(svc, "get_snapshot", return_value=fake_snap):
            manifest = svc.export_sync_manifest_data()

        self.assertEqual(len(manifest["sets"]), 1)
        self.assertEqual(len(manifest["collections"]), 1)
        skins = manifest["skins"]
        self.assertEqual([s["id"] for s in skins], ["sk-1", "sk-2"])
        self.assertEqual(skins[1]["filesCount"], 88)
        self.assertEqual(skins[1]["sizeMB"], 12.5)
        self.assertFalse(skins[1]["deleted"])

    def test_resolve_backup_file(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            baks_dir = td_p / "backups"
            baks_dir.mkdir()
            bak_file = baks_dir / "client.realm.2026.bak"
            bak_file.write_bytes(b"realm-snapshot")
            meta_file = baks_dir / "backups_meta.json"
            meta_file.write_text(
                json.dumps({"client.realm.2026.bak": {"note": "迁移前快照"}}, ensure_ascii=False),
                encoding="utf-8",
            )

            hist_dir = td_p / "osu_realm_backup"
            hist_dir.mkdir()
            hist_file = hist_dir / "initial.bak"
            hist_file.write_bytes(b"hist-snapshot")

            svc = realm_mod.RealmService(data_path=td_p)
            with (
                mock.patch.object(realm_mod, "BACKUPS_DIR", baks_dir),
                mock.patch.object(realm_mod, "BACKUPS_META_PATH", meta_file),
                mock.patch("backend.realm_service.tempfile.gettempdir", return_value=str(td_p)),
            ):
                p1, note1 = svc.resolve_backup_file("proj:client.realm.2026.bak")
                self.assertEqual(p1, bak_file)
                self.assertEqual(note1, "迁移前快照")

                p2, note2 = svc.resolve_backup_file("hist:initial.bak")
                self.assertEqual(p2, hist_file)
                self.assertEqual(note2, "历史会话初始备份 (Temp)")

                with self.assertRaises(FileNotFoundError):
                    svc.resolve_backup_file("proj:../evil.bak")
                with self.assertRaises(FileNotFoundError):
                    svc.resolve_backup_file("proj:not-found.bak")


class TestServerRoutesAndDesktopWindowApi(unittest.TestCase):
    def setUp(self) -> None:
        self.recorder = _MockSyncRecorder()
        self.srv, self.base_url = _start_mock_sync_server(self.recorder)

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()

    def test_new_routes_registered_on_app(self) -> None:
        paths = {getattr(r, "path", None) for r in server_mod.app.routes}
        self.assertIn("/api/sync/upload-backup", paths)
        self.assertIn("/api/sync/upload-skin", paths)
        self.assertIn("/api/open-external", paths)

    def test_api_sync_upload_backup_route(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bak_path = Path(td) / "client.realm.demo.bak"
            bak_path.write_bytes(b"bak-bytes-999")
            cfg = {
                "syncUrl": self.base_url,
                "syncUser": "u1",
                "syncPass": "p1",
                "syncDeviceName": "Desk-01",
            }
            self.recorder.next_body = {"ok": True, "filename": bak_path.name}

            with (
                mock.patch.object(server_mod, "load_config", return_value=cfg),
                mock.patch.object(server_mod._realm, "resolve_backup_file", return_value=(bak_path, "默认备注")),
            ):
                res = server_mod.api_sync_upload_backup(
                    server_mod.SyncUploadBackupPayload(backupId="proj:client.realm.demo.bak")
                )
            self.assertTrue(res["ok"])
            req = self.recorder.requests[-1]
            self.assertEqual(req["path"], "/osu-sync/api/backups/upload")
            self.assertEqual(req["body"], b"bak-bytes-999")
            self.assertEqual(urllib.parse.unquote(req["headers"]["x-backup-note"]), "默认备注")

            with (
                mock.patch.object(server_mod, "load_config", return_value=cfg),
                mock.patch.object(
                    server_mod._realm,
                    "resolve_backup_file",
                    side_effect=FileNotFoundError("指定的备份文件不存在"),
                ),
            ):
                with self.assertRaises(HTTPException) as exc_ctx:
                    server_mod.api_sync_upload_backup(
                        server_mod.SyncUploadBackupPayload(backupId="proj:missing.bak")
                    )
                self.assertEqual(exc_ctx.exception.status_code, 404)

    def test_api_sync_upload_skin_packs_and_cleans_tempdir(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            data_path = Path(td) / "osu-data"
            file_hash = "ab12cd34ef56"
            hashed_file = data_path / "files" / file_hash[0] / file_hash[:2] / file_hash
            hashed_file.parent.mkdir(parents=True)
            hashed_file.write_bytes(b"[General]\nName: TestSkin\n")

            cfg = {
                "dataPath": str(data_path),
                "syncUrl": self.base_url,
                "syncUser": "u1",
                "syncPass": "p1",
                "syncDeviceName": "Desk-02",
            }
            skin_info = {
                "id": "skin-guid-9",
                "name": "Clean Mania",
                "creator": "Artist",
                "protectedSkin": False,
                "filesCount": 1,
                "files": [("skin.ini", file_hash)],
            }
            self.recorder.next_body = {"ok": True, "filename": "Clean Mania.osk"}

            created_temp_dirs: list[Path] = []
            orig_tempdir = tempfile.TemporaryDirectory

            class SpyTempDir(orig_tempdir):
                def __init__(self, *args, **kwargs):
                    super().__init__(*args, **kwargs)
                    created_temp_dirs.append(Path(self.name))

            with (
                mock.patch.object(server_mod, "load_config", return_value=cfg),
                mock.patch.object(server_mod._realm, "get_skin_export_info", return_value=skin_info),
                mock.patch.object(server_mod.tempfile, "TemporaryDirectory", SpyTempDir),
            ):
                res = server_mod.api_sync_upload_skin(server_mod.SyncUploadSkinPayload(skinId="skin-guid-9"))

            self.assertTrue(res["ok"])
            self.assertEqual(len(created_temp_dirs), 1)
            self.assertFalse(created_temp_dirs[0].exists())

            req = self.recorder.requests[-1]
            self.assertEqual(req["path"], "/osu-sync/api/skins/upload")
            self.assertEqual(req["headers"]["x-skin-id"], "skin-guid-9")
            self.assertEqual(req["headers"]["x-skin-files-count"], "1")
            with zipfile.ZipFile(io.BytesIO(req["body"]), "r") as zf:
                self.assertEqual(zf.namelist(), ["skin.ini"])
                self.assertEqual(zf.read("skin.ini"), b"[General]\nName: TestSkin\n")

            protected_info = {**skin_info, "protectedSkin": True}
            with (
                mock.patch.object(server_mod, "load_config", return_value=cfg),
                mock.patch.object(server_mod._realm, "get_skin_export_info", return_value=protected_info),
            ):
                with self.assertRaises(HTTPException) as exc_ctx:
                    server_mod.api_sync_upload_skin(server_mod.SyncUploadSkinPayload(skinId="skin-default"))
                self.assertEqual(exc_ctx.exception.status_code, 400)

    def test_api_open_external_validation(self) -> None:
        with mock.patch("backend.server.webbrowser.open", return_value=True) as mock_open:
            res = server_mod.api_open_external(server_mod.OpenExternalPayload(url="https://134.175.67.86/osu-sync/"))
            self.assertTrue(res["ok"])
            mock_open.assert_called_once_with("https://134.175.67.86/osu-sync/")

            for bad_url in (
                "javascript:alert(1)",
                "file:///C:/Windows/win.ini",
                "data:text/html,<script>1</script>",
                "http://example.com/\nInjected",
                "https://example.com/\r\nBad",
                "",
                "ftp://example.com/file",
            ):
                with self.assertRaises(HTTPException) as ctx:
                    server_mod.api_open_external(server_mod.OpenExternalPayload(url=bad_url))
                self.assertEqual(ctx.exception.status_code, 400)
            mock_open.assert_called_once()

    def test_window_api_open_external_validation(self) -> None:
        win_api = desktop.WindowApi()
        with mock.patch("desktop.webbrowser.open", return_value=True) as mock_open:
            self.assertTrue(win_api.open_external("http://134.175.67.86/osu-sync/"))
            self.assertTrue(win_api.open_external("https://osu.ppy.sh/beatmapsets/123"))
            self.assertEqual(mock_open.call_count, 2)

            for bad_url in (
                "javascript:alert(1)",
                "file:///etc/passwd",
                "vbscript:msgbox(1)",
                "http://",
                "https://osu.ppy.sh/\nbad",
                "https://osu.ppy.sh/\x00bad",
                "",
                None,
            ):
                self.assertFalse(win_api.open_external(bad_url))  # type: ignore[arg-type]
            self.assertEqual(mock_open.call_count, 2)


if __name__ == "__main__":
    unittest.main()
