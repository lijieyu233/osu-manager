from __future__ import annotations

import atexit
import ctypes
import os
import socket
import subprocess
import sys
import time
import traceback
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

import webview

PROJECT_ROOT = Path(__file__).resolve().parent
PREFERRED_PORT = 18765


def _sanitize_external_url(url: str) -> str | None:
    if not isinstance(url, str):
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        return None
    cleaned = url.strip()
    if not cleaned or len(cleaned) > 4096:
        return None
    if not cleaned.lower().startswith(("http://", "https://")):
        return None
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    return cleaned


class WindowApi:
    """JS-to-WinForms bridge for frameless drag, resize, and window controls."""

    _RESIZE_HT = {
        "w": 10,
        "e": 11,
        "n": 12,
        "nw": 13,
        "ne": 14,
        "s": 15,
        "sw": 16,
        "se": 17,
    }

    def __init__(self) -> None:
        self._window = None

    def bind(self, window) -> None:
        self._window = window

    def _get_form(self):
        if self._window is None:
            return None
        return getattr(self._window, "native", None)

    @staticmethod
    def _sync_maximized_bounds(form) -> None:
        try:
            from System.Drawing import Rectangle
            from System.Windows.Forms import Screen

            scr = Screen.FromHandle(form.Handle)
            wa = scr.WorkingArea
            b = scr.Bounds
            form.MaximizedBounds = Rectangle(wa.X - b.X, wa.Y - b.Y, wa.Width, wa.Height)
        except Exception:
            pass

    def _run_nc_action(self, ht_code: int) -> None:
        form = self._get_form()
        if form is None:
            return
        try:
            from System import Action

            def _do() -> None:
                try:
                    self._sync_maximized_bounds(form)
                    hwnd = form.Handle.ToInt64()
                    u32 = ctypes.windll.user32
                    u32.ReleaseCapture()
                    u32.SendMessageW(ctypes.c_void_p(hwnd), 0x00A1, ht_code, 0)
                except Exception:
                    pass

            form.BeginInvoke(Action(_do))
        except Exception:
            pass

    def apply_shown_chrome(self) -> None:
        form = self._get_form()
        if form is None:
            return
        try:
            from System import Action

            def _init() -> None:
                try:
                    hwnd = form.Handle.ToInt64()
                    self._sync_maximized_bounds(form)
                    # DWMWA_WINDOW_CORNER_PREFERENCE (33) = DWMWCP_ROUND (2) on Windows 11
                    ctypes.windll.dwmapi.DwmSetWindowAttribute(
                        ctypes.c_void_p(hwnd),
                        33,
                        ctypes.byref(ctypes.c_int(2)),
                        4,
                    )
                except Exception:
                    pass

            form.BeginInvoke(Action(_init))
        except Exception:
            pass

    def start_drag(self) -> None:
        self._run_nc_action(2)  # HTCAPTION

    def start_resize(self, edge: str) -> None:
        ht = self._RESIZE_HT.get(str(edge or "").lower())
        if ht is not None:
            self._run_nc_action(ht)

    def minimize(self) -> None:
        if self._window is not None:
            self._window.minimize()

    def is_maximized(self) -> bool:
        form = self._get_form()
        if form is None:
            return False
        try:
            hwnd = form.Handle.ToInt64()
            return bool(ctypes.windll.user32.IsZoomed(ctypes.c_void_p(hwnd)))
        except Exception:
            return False

    def toggle_maximize(self) -> bool:
        if self._window is None:
            return False
        if self.is_maximized():
            self._window.restore()
            return False
        form = self._get_form()
        if form is not None:
            try:
                from System import Action
                from System.Windows.Forms import FormWindowState

                def _do_max() -> None:
                    try:
                        self._sync_maximized_bounds(form)
                        form.WindowState = FormWindowState.Maximized
                    except Exception:
                        pass

                form.BeginInvoke(Action(_do_max))
                return True
            except Exception:
                pass
        self._window.maximize()
        return True

    def close(self) -> None:
        if self._window is not None:
            self._window.destroy()

    def open_external(self, url: str) -> bool:
        """Open a validated http/https URL in the system default browser."""
        target = _sanitize_external_url(url)
        if not target:
            return False
        try:
            return bool(webbrowser.open(target))
        except Exception:
            return False


def focus_existing_window() -> bool:
    try:
        u32 = ctypes.windll.user32
        hwnd = u32.FindWindowW(None, "osu!Manager")
        if hwnd:
            u32.ShowWindow(hwnd, 9)  # SW_RESTORE
            u32.SetForegroundWindow(hwnd)
            return True
    except Exception:
        pass
    return False


def frontend_asset_version() -> str:
    try:
        frontend_dir = PROJECT_ROOT / "frontend"
        mtimes = [
            (frontend_dir / rel).stat().st_mtime_ns
            for rel in ("index.html", "styles.css", "app.js")
        ]
        return str(max(mtimes))
    except OSError:
        return str(int(time.time()))


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def pick_port(preferred: int = PREFERRED_PORT) -> int:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", preferred))
            return preferred
    except OSError:
        return find_free_port()


def resolve_backend_cmd(port: int) -> list[str]:
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        venv_py = Path(local_app) / "osu-manager" / "venv-backend" / "Scripts" / "python.exe"
        if venv_py.is_file():
            return [
                str(venv_py),
                "-m",
                "backend.server",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
            ]
    return [
        "uv",
        "run",
        "--no-project",
        "--python",
        "3.12",
        "--with",
        "fastapi",
        "--with",
        "uvicorn",
        "--with",
        "pythonnet",
        "--with",
        "pillow",
        "python",
        "-m",
        "backend.server",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
    ]


def show_error(title: str, msg: str) -> None:
    try:
        ctypes.windll.user32.MessageBoxW(0, msg, title, 0x10)
    except Exception:
        print(f"[{title}] {msg}", file=sys.stderr)


def wait_for_health(
    port: int,
    proc: subprocess.Popen,
    stderr_log: Path,
    timeout_sec: float = 25.0,
) -> tuple[bool, str]:
    deadline = time.monotonic() + timeout_sec
    url = f"http://127.0.0.1:{port}/api/health"
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            err = ""
            try:
                if stderr_log.is_file():
                    err = stderr_log.read_text(encoding="utf-8", errors="ignore").strip()
            except Exception:
                pass
            return False, f"后端进程意外退出 (exit={proc.returncode})：\n{err[-800:]}"
        try:
            with urllib.request.urlopen(url, timeout=0.6) as resp:
                if resp.status == 200:
                    return True, ""
        except Exception:
            time.sleep(0.03)
    return False, "等待后端服务响应超时（25秒）。"


def main() -> None:
    if focus_existing_window():
        return

    port = pick_port()
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    cmd = resolve_backend_cmd(port)
    stderr_log = PROJECT_ROOT / "cache" / "backend_stderr.log"
    stderr_log.parent.mkdir(parents=True, exist_ok=True)
    with open(stderr_log, "wb") as stderr_fh:
        backend_proc = subprocess.Popen(
            cmd,
            cwd=str(PROJECT_ROOT),
            stdout=subprocess.DEVNULL,
            stderr=stderr_fh,
            creationflags=creation_flags,
        )

    def stop_backend() -> None:
        if backend_proc.poll() is None:
            try:
                backend_proc.terminate()
                backend_proc.wait(timeout=3)
            except Exception:
                try:
                    backend_proc.kill()
                except Exception:
                    pass

    atexit.register(stop_backend)

    ok, err_msg = wait_for_health(port, backend_proc, stderr_log)
    if not ok:
        stop_backend()
        show_error("osu!Manager 启动失败", err_msg)
        sys.exit(1)

    local_app = os.environ.get("LOCALAPPDATA", "")
    webview_cache = (
        Path(local_app) / "osu-manager" / "webview2_cache"
        if local_app
        else PROJECT_ROOT / ".webview2_cache"
    )
    use_persistent_cache = port == PREFERRED_PORT
    start_kwargs: dict = {"gui": "edgechromium"}
    if use_persistent_cache:
        try:
            webview_cache.mkdir(parents=True, exist_ok=True)
            start_kwargs["private_mode"] = False
            start_kwargs["storage_path"] = str(webview_cache)
        except OSError:
            start_kwargs["private_mode"] = True
    else:
        start_kwargs["private_mode"] = True

    win_api = WindowApi()
    window = webview.create_window(
        "osu!Manager",
        f"http://127.0.0.1:{port}/?desktop=1&v={frontend_asset_version()}",
        width=1360,
        height=860,
        min_size=(1100, 700),
        background_color="#120f1a",
        frameless=True,
        easy_drag=False,
        shadow=True,
        resizable=True,
        js_api=win_api,
    )
    win_api.bind(window)

    def _on_maximized() -> None:
        try:
            window.evaluate_js("window.__setWinMaximized && window.__setWinMaximized(true)")
        except Exception:
            pass

    def _on_restored() -> None:
        try:
            window.evaluate_js("window.__setWinMaximized && window.__setWinMaximized(false)")
        except Exception:
            pass

    window.events.shown += win_api.apply_shown_chrome
    window.events.maximized += _on_maximized
    window.events.restored += _on_restored
    window.events.closed += stop_backend
    webview.start(**start_kwargs)
    stop_backend()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        err_trace = traceback.format_exc()
        err_log = PROJECT_ROOT / "cache" / "desktop_error.log"
        try:
            err_log.parent.mkdir(parents=True, exist_ok=True)
            err_log.write_text(err_trace, encoding="utf-8")
        except OSError:
            pass
        show_error("osu!Manager 启动失败", err_trace[-1200:])
        sys.exit(1)
