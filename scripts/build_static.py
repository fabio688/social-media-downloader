"""Builds the static site served by Cloudflare Pages.

The pages are rendered by the Flask app itself (test client), so the static copy is byte for
byte what Render would serve. Only /api/* and /healthz stay on Render, reached through the
Pages Functions in functions/ (see cloudflare/proxy.js).

Usage: python scripts/build_static.py [output_dir]   (default: dist)
"""
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# Route served by Flask -> file in the output. Pages serves "downloader.html" at /downloader.
PAGES = {
    "/": "index.html",
    "/downloader": "downloader.html",
    "/sottotitoli": "sottotitoli.html",
    "/taglia-pause": "taglia-pause.html",
}


def build(output_dir: Path) -> Path:
    from flask import render_template

    import app as app_module

    output = Path(output_dir)
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)
    client = app_module.app.test_client()
    for route, filename in PAGES.items():
        response = client.get(route)
        if response.status_code != 200:
            raise RuntimeError(f"{route} returned {response.status_code}")
        (output / filename).write_text(response.get_data(as_text=True), encoding="utf-8")
    with app_module.app.test_request_context("/404"):
        (output / "404.html").write_text(render_template("404.html"), encoding="utf-8")
    shutil.copytree(ROOT / "static", output / "static")
    return output


if __name__ == "__main__":
    target = build(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "dist")
    print(f"Static site written to {target}")
