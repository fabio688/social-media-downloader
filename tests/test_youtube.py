import os
import sys
import threading
import time

import pytest
from yt_dlp.utils import DownloadError

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as app_module  # noqa: E402

YT = "https://www.youtube.com/watch?v=abc123"
IG = "https://www.instagram.com/reel/abc123/"


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


class FakeYDL:
    info = {"title": "T", "thumbnail": "https://i.ytimg.com/x.jpg",
            "formats": [{"url": "https://rr.googlevideo.com/v", "vcodec": "avc1", "height": 720}]}
    error = None

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=False):
        if self.error:
            raise self.error
        if download:
            with open(self.options["outtmpl"] % {"ext": "mp4"}, "wb") as handle:
                handle.write(b"video")
        return self.info


@pytest.fixture
def fake_ydl(monkeypatch):
    FakeYDL.error = None
    monkeypatch.setattr(app_module, "YoutubeDL", FakeYDL)
    return FakeYDL


def wait_for_job_status(client, job_id, expected_status):
    for _ in range(100):
        response = client.get(f"/api/download-jobs/{job_id}")
        if response.status_code == 200 and response.get_json()["status"] == expected_status:
            return response.get_json()
        time.sleep(0.01)
    pytest.fail(f"Download job did not reach status {expected_status!r}")


def test_youtube_platform_detection():
    assert app_module.get_platform("https://youtu.be/abc") == "YouTube"
    assert app_module.get_platform("https://m.youtube.com/watch?v=1") == "YouTube"
    assert app_module.get_platform("https://evilyoutube.com/x") is None


def test_download_requires_rights_confirmation(client, fake_ydl):
    assert client.get("/api/social-download", query_string={"url": YT}).status_code == 400
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "0"})
    assert response.status_code == 400


def test_download_with_rights_returns_file_and_cleans_up(client, fake_ydl):
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"})
    assert response.status_code == 200
    assert response.data == b"video"
    assert "attachment" in response.headers["Content-Disposition"]


def test_async_download_job_polls_and_returns_file(client, monkeypatch, tmp_path):
    download_dir = tmp_path / "async-download"
    download_dir.mkdir()
    media_path = download_dir / "media.mp4"
    media_path.write_bytes(b"async video")
    started = threading.Event()
    release = threading.Event()

    def prepare_download(source_url):
        started.set()
        if not release.wait(timeout=2):
            raise RuntimeError("test download was not released")
        return str(download_dir), str(media_path)

    monkeypatch.setattr(app_module, "prepare_social_media_download", prepare_download)
    response = client.post(
        "/api/download-jobs",
        json={"url": YT, "rights_confirmed": "1", "filename": "../../youtube video.mp4"},
    )

    assert response.status_code == 202
    job_id = response.get_json()["job_id"]
    try:
        assert started.wait(timeout=1)
        assert client.get(f"/api/download-jobs/{job_id}").get_json()["status"] == "running"
        busy_response = client.post("/api/download-jobs", json={"url": IG})
        assert busy_response.status_code == 429
    finally:
        release.set()

    wait_for_job_status(client, job_id, "ready")
    file_response = client.get(f"/api/download-jobs/{job_id}/file")
    assert file_response.status_code == 200
    assert file_response.data == b"async video"
    assert "youtube_video.mp4" in file_response.headers["Content-Disposition"]
    assert not download_dir.exists()


def test_async_youtube_download_requires_rights_confirmation(client):
    response = client.post("/api/download-jobs", json={"url": YT})
    assert response.status_code == 400
    assert "diritto" in response.get_json()["error"]


def test_async_download_job_reports_youtube_failure(client, monkeypatch):
    def fail_download(source_url):
        raise DownloadError("Sign in to confirm you're not a bot")

    monkeypatch.setattr(app_module, "prepare_social_media_download", fail_download)
    response = client.post(
        "/api/download-jobs",
        json={"url": YT, "rights_confirmed": "1"},
    )

    assert response.status_code == 202
    job_id = response.get_json()["job_id"]
    job = wait_for_job_status(client, job_id, "failed")
    assert job["error"] == app_module.YOUTUBE_BLOCK_MESSAGE
    app_module.cleanup_download_job(job_id)


def test_instagram_vp9_download_is_converted_to_compatible_mp4(client, fake_ydl, monkeypatch):
    monkeypatch.setattr(fake_ydl, "info", {"vcodec": "vp09.00.31.08"})
    monkeypatch.setattr(app_module, "find_ffmpeg", lambda: "ffmpeg")
    conversions = []

    def convert(media_path, temp_dir, ffmpeg_path):
        conversions.append((media_path, ffmpeg_path))
        converted_path = os.path.join(temp_dir, "media-compatible.mp4")
        with open(converted_path, "wb") as handle:
            handle.write(b"converted video")
        return converted_path

    monkeypatch.setattr(app_module, "convert_instagram_video_to_h264", convert)
    response = client.get("/api/social-download", query_string={"url": IG})

    assert response.status_code == 200
    assert response.data == b"converted video"
    assert conversions and conversions[0][1] == "ffmpeg"


@pytest.mark.parametrize("codec,needs_conversion", [
    ("vp09.00.31.08", True),
    ("avc1.64001f", False),
])
def test_instagram_codec_compatibility(codec, needs_conversion):
    assert app_module.instagram_needs_h264_conversion({"vcodec": codec}) is needs_conversion


def test_download_block_returns_clear_error(client, fake_ydl):
    fake_ydl.error = DownloadError("Sign in to confirm you're not a bot")
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"})
    assert response.status_code == 502
    assert response.get_data(as_text=True) == app_module.YOUTUBE_BLOCK_MESSAGE


def test_extract_youtube_ok_has_video_and_no_thumbnail(client, fake_ydl):
    response = client.post("/api/extract", json={"url": YT})
    assert response.status_code == 200
    data = response.get_json()
    assert data["videos"] and data["images"] == []
    assert data["download_source"] == YT


def test_extract_youtube_block_returns_clear_error(client, fake_ydl):
    fake_ydl.error = DownloadError("HTTP Error 429")
    response = client.post("/api/extract", json={"url": YT})
    assert response.status_code == 502
    assert response.get_json()["error"] == app_module.YOUTUBE_BLOCK_MESSAGE


def test_frontend_has_no_turboscribe_redirect(client):
    html = client.get("/").get_data(as_text=True)
    assert "turboscribe" not in html.lower()
    assert "rightsConfirm" in html
    assert "data-social-download" in html
    assert "/api/download-jobs" in html


@pytest.mark.parametrize("message,expected", [
    ("Sign in to confirm your age", "età"),
    ("Private video. Sign in if you've been granted access", "privato"),
    ("video is live", "dirette"),
    ("video is too long", "troppo"),
    ("Sign in to confirm you're not a bot", app_module.YOUTUBE_BLOCK_MESSAGE),
])
def test_error_messages_are_distinct(message, expected):
    assert expected in app_module.youtube_error_message(DownloadError(message))


def test_match_filter_rejects_live_and_long():
    with pytest.raises(DownloadError):
        app_module.youtube_match_filter({"is_live": True})
    with pytest.raises(DownloadError):
        app_module.youtube_match_filter({"duration": 99999})
    assert app_module.youtube_match_filter({"duration": 60}) is None


def test_temp_dir_removed_with_cookies(client, fake_ydl, monkeypatch, tmp_path):
    monkeypatch.setenv("YOUTUBE_COOKIES", "# Netscape\n.youtube.com\tTRUE\t/\tTRUE\t0\tA\tB")
    dirs = []
    real = app_module.tempfile.mkdtemp
    monkeypatch.setattr(app_module.tempfile, "mkdtemp", lambda **kw: dirs.append(real(dir=tmp_path, **kw)) or dirs[-1])
    assert client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"}).status_code == 200
    assert dirs and not any(os.path.exists(d) for d in dirs)


def test_unexpected_error_returns_text_500(client, fake_ydl):
    fake_ydl.error = RuntimeError("boom")
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"})
    assert response.status_code == 500
    assert "<html" not in response.get_data(as_text=True).lower()


def test_deploy_config_has_threads_and_timeout():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for name in ("Procfile", "render.yaml"):
        text = open(os.path.join(root, name)).read()
        assert "--timeout 300" in text and "gthread" in text
    assert "turboscribe" not in open(os.path.join(root, "README.md")).read().lower()


def test_extract_unexpected_error_is_json(client, fake_ydl):
    fake_ydl.error = RuntimeError("boom")
    response = client.post("/api/extract", json={"url": YT})
    assert response.status_code == 502
    assert response.get_json()["error"] == app_module.YOUTUBE_BLOCK_MESSAGE
