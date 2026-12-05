"""Process-wide singletons: configuration, the store and the internal token."""

from __future__ import annotations

import logging
import os
import secrets
from pathlib import Path

from .store import Store

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s"
)

DATA_DIR = Path(os.environ.get("OPENTICKER_DATA_DIR", "/data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
if not os.access(DATA_DIR, os.W_OK | os.X_OK):
    st = DATA_DIR.stat()
    raise SystemExit(
        f"OpenTicker can't write to {DATA_DIR} (owned by uid {st.st_uid}, running as uid {os.getuid()}). "
        f"On the host, run: sudo chown -R {os.getuid()}:{os.getgid()} <the folder OPENTICKER_DATA_PATH points to>"
    )
store = Store(DATA_DIR / "openticker.db")


def _internal_token() -> str:
    """Shared secret for the alert engine. From the environment, else generated once and
    kept in the data volume, which the engine mounts read-only."""
    env = os.environ.get("OPENTICKER_INTERNAL_TOKEN", "").strip()
    if env:
        return env
    path = DATA_DIR / "internal.token"
    if path.exists():
        return path.read_text().strip()
    tok = secrets.token_urlsafe(32)
    path.write_text(tok)
    os.chmod(path, 0o640)
    return tok


INTERNAL_TOKEN = _internal_token()
