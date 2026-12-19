import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from scripts.build_static import PAGES, build  # noqa: E402


def test_build_writes_every_page_identical_to_flask(tmp_path):
    import app as app_module

    build(tmp_path)
    client = app_module.app.test_client()
    for route, filename in PAGES.items():
        written = (tmp_path / filename).read_text(encoding="utf-8")
        assert written == client.get(route).get_data(as_text=True)


def test_build_copies_static_assets(tmp_path):
    build(tmp_path)
    for asset in ("static/css/tools.css", "static/sottotitoli/app.js", "static/shared/transcribe-worker.js", "static/favicon.svg"):
        assert (tmp_path / asset).is_file(), asset


def test_build_adds_a_real_404_page(tmp_path):
    # Without 404.html, Cloudflare Pages would answer unknown paths with the home page (status 200).
    build(tmp_path)
    assert (tmp_path / "404.html").is_file()


def test_build_replaces_a_previous_output(tmp_path):
    (tmp_path / "stale.txt").write_text("old")
    build(tmp_path)
    assert not (tmp_path / "stale.txt").exists()
