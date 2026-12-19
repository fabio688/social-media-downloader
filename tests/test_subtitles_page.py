import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as app_module  # noqa: E402


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def test_subtitles_page_loads_browser_only_tool(client):
    response = client.get("/sottotitoli")
    html = response.get_data(as_text=True)
    assert response.status_code == 200
    assert 'id="videoFile"' in html
    assert "sottotitoli/app.js" in html
    assert 'type="module"' in html
    assert 'aria-current="page">Sottotitoli' in html


@pytest.mark.parametrize("path", [
    "/static/sottotitoli/app.js",
    "/static/shared/transcribe-worker.js",
    "/static/sottotitoli/cues.js",
    "/static/sottotitoli/burn.js",
    "/static/shared/aac-extract.js",
    "/static/shared/media.js",
    "/static/sottotitoli/caption-style.js",
    "/static/sottotitoli/preview-overlay.js",
    "/static/sottotitoli/style-panel.js",
    "/static/css/tools.css",
    "/static/css/sottotitoli.css",
])
def test_subtitle_assets_are_served(client, path):
    response = client.get(path)
    assert response.status_code == 200
    response.close()


def test_subtitles_page_offers_caption_fonts_and_colours(client):
    html = client.get("/sottotitoli").get_data(as_text=True)
    assert 'id="stylePanel"' in html
    for hook in ('data-choices="font"', 'data-choices="textColor"', 'data-choices="effectColor"',
                 'data-field="effect"', 'data-field="size"', 'data-field="uppercase"',
                 'data-field="highlight"', 'data-choices="highlightColor"'):
        assert hook in html
    # Every font offered by caption-style.js must be requested from Google Fonts.
    for family in ("Anton", "Bebas+Neue", "Montserrat", "Permanent+Marker", "Poppins", "DM+Sans"):
        assert f"family={family}" in html


def test_downloader_links_to_subtitles(client):
    html = client.get("/downloader").get_data(as_text=True)
    assert 'href="/sottotitoli"' in html
    assert "css/tools.css" in html


def test_home_lists_every_tool(client):
    response = client.get("/")
    html = response.get_data(as_text=True)
    assert response.status_code == 200
    assert 'href="/downloader"' in html
    assert 'href="/sottotitoli"' in html
    assert 'href="/taglia-pause"' in html
    assert "css/home.css" in html


def test_downloader_has_its_own_page(client):
    html = client.get("/downloader").get_data(as_text=True)
    assert 'id="postUrl"' in html
    assert 'aria-current="page">Downloader' in html
