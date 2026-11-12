"""Start the new Lianxin backend and Tauri UI. Used by the autostart registry entry."""

import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def main() -> None:
    subprocess.Popen(
        [sys.executable, str(ROOT / "api_server.py")],
        cwd=str(ROOT),
        creationflags=CREATE_NO_WINDOW,
    )
    # Give the backend a moment to bind 127.0.0.1:8766; the UI also supports offline start.
    time.sleep(2)
    release = ROOT / "frontend" / "src-tauri" / "target" / "release" / "lianxin-ui.exe"
    if release.is_file():
        subprocess.Popen([str(release)], cwd=str(release.parent))
        return
    subprocess.Popen(
        ["cmd.exe", "/c", "npm run tauri dev"],
        cwd=str(ROOT / "frontend"),
        creationflags=CREATE_NO_WINDOW,
    )


if __name__ == "__main__":
    main()
