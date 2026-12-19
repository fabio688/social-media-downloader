import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as app_module  # noqa: E402


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def test_pause_cutter_page_loads_browser_only_tool(client):
    response = client.get("/taglia-pause")
    html = response.get_data(as_text=True)
    assert response.status_code == 200
    for hook in ('id="videoFile"', 'id="pauses"', 'id="margin"', 'id="preview"', 'id="timeline"',
                 'id="skipPauses"', 'id="exportBtn"', 'id="statCompacted"', 'id="wordsOnly"',
                 'id="statWordless"', 'id="shareBtn"'):
        assert hook in html
    assert "taglia-pause/app.js" in html
    assert 'type="module"' in html
    assert 'aria-current="page">Taglia pause' in html


@pytest.mark.parametrize("path", [
    "/static/taglia-pause/app.js",
    "/static/taglia-pause/silence.js",
    "/static/taglia-pause/render.js",
    "/static/taglia-pause/timeline.js",
    "/static/taglia-pause/fillers.js",
    "/static/taglia-pause/speech.js",
    "/static/taglia-pause/recheck.js",
    "/static/taglia-pause/crash-guard.js",
    "/static/shared/device.js",
    "/static/shared/speech-windows.js",
    "/static/shared/transcript.js",
    "/static/shared/transcriber.js",
    "/static/shared/transcribe-worker.js",
    "/static/sottotitoli/cues.js",
    "/static/shared/media.js",
    "/static/shared/aac-extract.js",
    "/static/css/workbench.css",
    "/static/css/taglia-pause.css",
])
def test_pause_cutter_assets_are_served(client, path):
    response = client.get(path)
    assert response.status_code == 200
    response.close()


@pytest.mark.parametrize("route", ["/", "/downloader", "/sottotitoli", "/taglia-pause"])
def test_every_page_links_every_tool(client, route):
    html = client.get(route).get_data(as_text=True)
    for href in ('href="/downloader"', 'href="/sottotitoli"', 'href="/taglia-pause"'):
        assert href in html
    # Exactly one page is marked as current, and only on tool pages.
    assert html.count('aria-current="page"') == 1
