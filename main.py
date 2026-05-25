# main.py – Pantry Pal executable entry point
import sys
import os
import threading
import webbrowser

# ── Resolve base path (handles PyInstaller's sys._MEIPASS) ──────────────────
if getattr(sys, "frozen", False):
    _BASE_DIR = sys._MEIPASS
    _DB_DIR = os.path.join(os.path.expanduser("~"), ".pantry-pal")
else:
    _BASE_DIR = os.path.dirname(os.path.abspath(__file__))
    _DB_DIR = _BASE_DIR

# Expose to app.py before it is imported
os.environ["PANTRY_BASE_DIR"] = _BASE_DIR
os.environ["PANTRY_DB_DIR"] = _DB_DIR

os.makedirs(_DB_DIR, exist_ok=True)

import app as _app  # noqa: E402 — must import after env vars are set


def _open_browser():
    import time
    time.sleep(1.2)
    webbrowser.open("http://localhost:5000")


if __name__ == "__main__":
    _app.init_db()
    threading.Thread(target=_open_browser, daemon=True).start()
    _app.app.run(debug=False, host="127.0.0.1", port=5000)
