import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as app_module  # noqa: E402


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def test_healthz_answers_ok_without_rendering_a_page(client):
    response = client.get("/healthz")
    assert response.status_code == 200
    assert response.get_data(as_text=True) == "ok"
    assert response.mimetype == "text/plain"


def test_healthz_is_never_cached(client):
    # The keep-alive ping must reach the Render instance, not a cached copy at Cloudflare.
    response = client.get("/healthz")
    assert "no-store" in response.headers.get("Cache-Control", "")
