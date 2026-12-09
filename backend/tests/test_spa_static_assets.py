"""Static-asset serving regressions.

The SPA catch-all serves index.html for unknown extensionless client routes,
but build assets are hashed files: a missing one is a genuine 404. In
particular a source map (including a stale .js.map left on disk in a running
deployment) must never be served — neither as the map itself nor as an HTML
200 fallback — and unknown /assets/ files must 404 rather than render the
homepage.
"""
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND_ROOT = os.path.dirname(os.path.dirname(__file__))
REPO_ROOT = os.path.dirname(BACKEND_ROOT)
for path in (REPO_ROOT, BACKEND_ROOT):
    if path not in sys.path:
        sys.path.insert(0, path)

os.environ.setdefault("TESTING", "1")

from starlette.testclient import TestClient
import backend.main as main
from routers import spa

app = main.app


@pytest.fixture
def dist_dir():
    """Tiny dist tree: a real hashed asset pair, an index.html, and (planted on
    demand) a stale source map that must never be reachable over HTTP."""
    tmp = Path(tempfile.mkdtemp(prefix="spa-dist-"))
    assets = tmp / "assets"
    assets.mkdir()
    (assets / "index-abc123.js").write_text(
        "console.log('entry');\n//# debugId=00000000-0000-0000-0000-000000000000\n",
        encoding="utf-8",
    )
    (assets / "index-abc123.css").write_text("body{color:#000}\n", encoding="utf-8")
    (tmp / "favicon.svg").write_text("<svg></svg>\n", encoding="utf-8")
    (tmp / "index.html").write_text(
        "<!doctype html><html><head>"
        '<link rel="canonical" href="https://datathink.co/" />'
        "</head><body><div id=root></div>"
        '<script type="module" src="/assets/index-abc123.js"></script>'
        "</body></html>",
        encoding="utf-8",
    )

    orig_dir, orig_cache = spa.FRONTEND_DIST_DIR, spa._INDEX_HTML_CACHE
    spa.FRONTEND_DIST_DIR = tmp
    spa._INDEX_HTML_CACHE = None
    try:
        yield tmp
    finally:
        spa.FRONTEND_DIST_DIR = orig_dir
        spa._INDEX_HTML_CACHE = orig_cache
        shutil.rmtree(tmp, ignore_errors=True)


@pytest.fixture
def client(dist_dir):
    with TestClient(app, raise_server_exceptions=True) as c:
        yield c


def test_referenced_entry_script_and_stylesheet_are_served(client):
    js = client.get("/assets/index-abc123.js")
    assert js.status_code == 200
    assert "javascript" in js.headers["content-type"]
    assert b"console.log" in js.content

    css = client.get("/assets/index-abc123.css")
    assert css.status_code == 200
    assert "css" in css.headers["content-type"]

    favicon = client.get("/favicon.svg")
    assert favicon.status_code == 200
    assert b"<svg>" in favicon.content


def test_stale_js_map_on_disk_returns_404_not_map_or_html(client, dist_dir):
    # Simulate an old bundle's source map surviving in the static directory.
    stale_map = dist_dir / "assets" / "index-oldhash.js.map"
    stale_map.write_text(
        '{"version":3,"sources":["../../src/index.js"],"mappings":""}',
        encoding="utf-8",
    )

    resp = client.get("/assets/index-oldhash.js.map")
    assert resp.status_code == 404
    body = resp.content.decode("utf-8")
    assert '"version":3' not in body, "source map content must not be served"
    assert "<!doctype html" not in body.lower(), "must not fall back to index HTML"


def test_unknown_asset_returns_404_not_spa_html(client):
    resp = client.get("/assets/does-not-exist-xyz.js")
    assert resp.status_code == 404
    assert "<!doctype html" not in resp.text.lower()

    # Any other file-like path behaves the same (no extensionless-route fallback).
    resp_css = client.get("/assets/nope.css")
    assert resp_css.status_code == 404
    assert "<!doctype html" not in resp_css.text.lower()

    # Nested /assets/ paths are build output too, never client routes.
    resp_nested = client.get("/assets/nested/deep/file.js")
    assert resp_nested.status_code == 404
    assert "<!doctype html" not in resp_nested.text.lower()


def test_extensionless_client_route_still_serves_spa(client):
    # The SPA fallback must survive for real client routes.
    resp = client.get("/practice/sql")
    assert resp.status_code == 200
    assert "<!doctype html" in resp.text.lower()
    # This page keeps its own canonical, not the homepage one.
    canonicals = re.findall(r'<link rel="canonical" href="([^"]*)"', resp.text)
    assert canonicals == ["https://datathink.co/practice/sql"]


def test_practice_sql_referenced_assets_resolve_from_index(client):
    # The HTML the /practice/sql route serves must point at assets that 200.
    page = client.get("/practice/sql").text
    src = re.search(r'src="(/assets/[^"]+\.js)"', page).group(1)
    assert client.get(src).status_code == 200
