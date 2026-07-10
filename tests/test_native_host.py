from __future__ import annotations

import io
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from native_host.web_ai_agent_native_host import handle_message, safe_extract_zip


def test_ping() -> None:
    response = handle_message({"id": "test-1", "type": "ping"})
    assert response == {"id": "test-1", "ok": True, "host": "com.web_ai_agent.host"}


def test_safe_extract_zip_rejects_parent_paths() -> None:
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w") as archive:
        archive.writestr("../outside.txt", "bad")
    payload.seek(0)

    with tempfile.TemporaryDirectory() as directory:
        with zipfile.ZipFile(payload) as archive:
            try:
                safe_extract_zip(archive, Path(directory))
            except RuntimeError as exc:
                assert "Unsafe zip entry" in str(exc)
            else:
                raise AssertionError("Unsafe zip entry was not rejected")


if __name__ == "__main__":
    test_ping()
    test_safe_extract_zip_rejects_parent_paths()
    print("native_host tests passed")
