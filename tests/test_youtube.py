import io
import json
import os
import shutil
import subprocess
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


def test_download_requires_rights_confirmation(client):
    assert client.get("/api/social-download", query_string={"url": YT}).status_code == 400
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "0"})
    assert response.status_code == 400


def test_download_with_rights_returns_file_and_cleans_up(client, monkeypatch, tmp_path):
    download_dir = tmp_path / "download"
    download_dir.mkdir()
    media_path = download_dir / "media.mp4"
    media_path.write_bytes(b"video")
    monkeypatch.setattr(
        app_module,
        "prepare_social_media_download",
        lambda source_url: (str(download_dir), str(media_path)),
    )
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"})
    assert response.status_code == 200
    assert response.data == b"video"
    assert "attachment" in response.headers["Content-Disposition"]
    assert not download_dir.exists()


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
    queued_ids = []
    try:
        assert started.wait(timeout=1)
        assert client.get(f"/api/download-jobs/{job_id}").get_json()["status"] == "running"
        for _ in range(app_module.MAX_QUEUED_DOWNLOADS):
            queued_response = client.post("/api/download-jobs", json={"url": IG})
            assert queued_response.status_code == 202
            queued_id = queued_response.get_json()["job_id"]
            queued_ids.append(queued_id)
            assert client.get(f"/api/download-jobs/{queued_id}").get_json()["status"] == "queued"
        busy_response = client.post("/api/download-jobs", json={"url": IG})
        assert busy_response.status_code == 429
    finally:
        for queued_id in queued_ids:
            app_module.cleanup_download_job(queued_id)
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


def test_async_download_timeout_fails_job_and_releases_slot(client, monkeypatch):
    def timeout_download(source_url):
        raise app_module.DownloadTimeoutError(app_module.DOWNLOAD_TIMEOUT_MESSAGE)

    monkeypatch.setattr(app_module, "prepare_social_media_download", timeout_download)
    job_ids = []
    try:
        for _ in range(2):
            response = client.post("/api/download-jobs", json={"url": IG})
            assert response.status_code == 202
            job_id = response.get_json()["job_id"]
            job_ids.append(job_id)
            job = wait_for_job_status(client, job_id, "failed")
            assert job["error"] == app_module.DOWNLOAD_TIMEOUT_MESSAGE
    finally:
        for job_id in job_ids:
            app_module.cleanup_download_job(job_id)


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


def test_instagram_vp9_download_is_converted_to_compatible_mp4(fake_ydl, monkeypatch):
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
    temp_dir, media_path = app_module._prepare_social_media_download(IG)

    with open(media_path, "rb") as handle:
        assert handle.read() == b"converted video"
    assert conversions and conversions[0][1] == "ffmpeg"
    shutil.rmtree(temp_dir)


@pytest.mark.parametrize("codec,needs_conversion", [
    ("vp09.00.31.08", True),
    ("avc1.64001f", False),
])
def test_instagram_codec_compatibility(codec, needs_conversion):
    assert app_module.instagram_needs_h264_conversion({"vcodec": codec}) is needs_conversion


def test_download_block_returns_clear_error(client, monkeypatch):
    def fail_download(source_url):
        raise DownloadError("Sign in to confirm you're not a bot")

    monkeypatch.setattr(app_module, "prepare_social_media_download", fail_download)
    response = client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"})
    assert response.status_code == 502
    assert response.get_data(as_text=True) == app_module.YOUTUBE_BLOCK_MESSAGE


def test_prepare_download_uses_worker_result(monkeypatch, tmp_path):
    download_dir = tmp_path / "download"
    download_dir.mkdir()
    media_path = download_dir / "media.mp4"
    media_path.write_bytes(b"video")

    class FinishedWorker:
        pid = 123
        returncode = 0

        def communicate(self, timeout=None):
            result = {"media_path": str(media_path)}
            return app_module.DOWNLOAD_WORKER_RESULT_PREFIX + json.dumps(result), ""

        def poll(self):
            return self.returncode

    worker = FinishedWorker()
    monkeypatch.setattr(app_module.tempfile, "mkdtemp", lambda prefix: str(download_dir))
    monkeypatch.setattr(app_module.subprocess, "Popen", lambda *args, **kwargs: worker)

    assert app_module.prepare_social_media_download(IG) == (str(download_dir), str(media_path))


def test_prepare_download_timeout_kills_worker_and_cleans_up(monkeypatch):
    class HangingWorker:
        pid = 123
        returncode = None
        temp_dir = None

        def communicate(self, timeout=None):
            if timeout is not None:
                raise subprocess.TimeoutExpired("download worker", timeout)
            return "", ""

        def poll(self):
            return self.returncode

    worker = HangingWorker()
    terminated = []
    def start_worker(command, **kwargs):
        worker.temp_dir = command[-1]
        return worker

    monkeypatch.setattr(app_module.subprocess, "Popen", start_worker)
    monkeypatch.setattr(
        app_module,
        "_terminate_download_worker",
        lambda current_worker: terminated.append(current_worker),
    )
    monkeypatch.setattr(app_module, "DOWNLOAD_WORKER_TIMEOUT_SECONDS", 0.01)

    with pytest.raises(app_module.DownloadTimeoutError, match="15 minuti"):
        app_module.prepare_social_media_download(IG)

    assert terminated == [worker]
    assert not os.path.exists(worker.temp_dir)


@pytest.mark.skipif(os.name != "posix", reason="Requires POSIX process groups")
def test_terminate_download_worker_kills_process_group():
    worker = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )

    app_module._terminate_download_worker(worker)

    assert worker.poll() is not None


def test_extract_youtube_ok_has_video_and_no_thumbnail(client, fake_ydl):
    response = client.post("/api/extract", json={"url": YT})
    assert response.status_code == 200
    data = response.get_json()
    assert data["videos"] and data["images"] == []
    assert data["download_source"] == YT


@pytest.mark.parametrize(
    "video_codec,audio_codec,extension,protocol,video_host,streams_directly,streams_remux",
    [
        ("avc1.64001f", "mp4a.40.2", "mp4", "https", "scontent.cdninstagram.com", True, False),
        ("vp09.00.31.08", "opus", "mp4", "https", "scontent.cdninstagram.com", False, True),
        ("avc1.64001f", "mp4a.40.2", "mp4", "m3u8_native", "scontent.cdninstagram.com", False, False),
        ("avc1.64001f", "mp4a.40.2", "webm", "https", "scontent.cdninstagram.com", False, False),
        ("avc1.64001f", "mp4a.40.2", "mp4", "https", "untrusted.example", False, False),
    ],
)
def test_extract_instagram_streams_only_compatible_video_directly(
    client,
    fake_ydl,
    monkeypatch,
    video_codec,
    audio_codec,
    extension,
    protocol,
    video_host,
    streams_directly,
    streams_remux,
):
    class PageResponse:
        text = "<html><title>Instagram video</title></html>"

        def raise_for_status(self):
            pass

    video_url = f"https://{video_host}/video.mp4?token=example"
    monkeypatch.setattr(app_module.requests, "get", lambda *args, **kwargs: PageResponse())
    monkeypatch.setattr(
        fake_ydl,
        "info",
        {
            "title": "Instagram video",
            "formats": [{
                "url": video_url,
                "vcodec": video_codec,
                "acodec": audio_codec,
                "ext": extension,
                "protocol": protocol,
                "height": 720,
                "tbr": 500,
            }],
        },
    )

    response = client.post("/api/extract", json={"url": IG})

    assert response.status_code == 200
    data = response.get_json()
    assert data["videos"] == [video_url]
    assert data["direct_video"] is streams_directly
    assert data["stream_remux"] is streams_remux
    assert data["stream_container"] == ("mp4" if streams_remux else None)
    assert data["download_source"] == IG


@pytest.mark.parametrize(
    "audio_host,streams_remux",
    [
        ("scontent.cdninstagram.com", True),
        ("untrusted.example", False),
    ],
)
def test_extract_instagram_remux_includes_only_allowed_audio(
    client, fake_ydl, monkeypatch, audio_host, streams_remux
):
    class PageResponse:
        text = "<html><title>Instagram video</title></html>"

        def raise_for_status(self):
            pass

    video_url = "https://scontent.cdninstagram.com/video.mp4?token=example"
    audio_url = f"https://{audio_host}/audio.m4a?token=example"
    monkeypatch.setattr(app_module.requests, "get", lambda *args, **kwargs: PageResponse())
    monkeypatch.setattr(
        fake_ydl,
        "info",
        {
            "title": "Instagram video",
            "formats": [
                {
                    "url": video_url,
                    "vcodec": "vp09.00.31.08",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "height": 720,
                    "tbr": 500,
                },
                {
                    "url": audio_url,
                    "vcodec": "none",
                    "acodec": "mp4a.40.5",
                    "ext": "m4a",
                    "protocol": "https",
                    "abr": 128,
                },
            ],
        },
    )

    response = client.post("/api/extract", json={"url": IG})

    assert response.status_code == 200
    data = response.get_json()
    assert data["stream_remux"] is streams_remux
    assert data["stream_container"] == ("mp4" if streams_remux else None)
    assert data.get("audio_url") == (audio_url if streams_remux else None)


@pytest.mark.parametrize(
    "progressive_acodec,uses_progressive",
    [
        (None, True),     # codec sconosciuto: il file progressivo include l'audio
        ("none", False),  # Instagram dichiara il video muto: resta il percorso DASH
    ],
)
def test_extract_instagram_prefers_progressive_mp4_with_audio(
    client, fake_ydl, monkeypatch, progressive_acodec, uses_progressive
):
    class PageResponse:
        text = "<html><title>Instagram video</title></html>"

        def raise_for_status(self):
            pass

    progressive_url = "https://scontent.cdninstagram.com/progressive.mp4?token=p"
    dash_url = "https://scontent.cdninstagram.com/dash-video.mp4?token=d"
    monkeypatch.setattr(app_module.requests, "get", lambda *args, **kwargs: PageResponse())
    monkeypatch.setattr(
        fake_ydl,
        "info",
        {
            "title": "Instagram video",
            "formats": [
                {
                    "format_id": "1",
                    "url": progressive_url,
                    "ext": "mp4",
                    "protocol": "https",
                    "acodec": progressive_acodec,
                },
                {
                    "format_id": "dash-123v",
                    "url": dash_url,
                    "vcodec": "avc1.64001F",
                    "acodec": "none",
                    "ext": "mp4",
                    "protocol": "https",
                    "height": 1280,
                    "tbr": 1800,
                },
            ],
        },
    )

    data = client.post("/api/extract", json={"url": IG}).get_json()

    if uses_progressive:
        assert data["videos"] == [progressive_url]
        assert data["direct_video"] is True
        assert data["stream_remux"] is False
    else:
        assert data["videos"] == [dash_url]
        assert data["direct_video"] is False


def test_download_jobs_wait_in_queue_and_run_in_order(client, monkeypatch, tmp_path):
    release_first = threading.Event()
    calls = []

    def prepare_download(source_url):
        calls.append(source_url)
        if len(calls) == 1 and not release_first.wait(timeout=2):
            raise RuntimeError("test download was not released")
        directory = tmp_path / f"job-{len(calls)}"
        directory.mkdir()
        media = directory / "media.mp4"
        media.write_bytes(b"video")
        return str(directory), str(media)

    monkeypatch.setattr(app_module, "prepare_social_media_download", prepare_download)
    first = client.post("/api/download-jobs", json={"url": IG}).get_json()["job_id"]
    wait_for_job_status(client, first, "running")
    second = client.post("/api/download-jobs", json={"url": IG + "?2"}).get_json()["job_id"]
    try:
        time.sleep(0.05)
        assert client.get(f"/api/download-jobs/{second}").get_json()["status"] == "queued"
        assert len(calls) == 1
    finally:
        release_first.set()

    wait_for_job_status(client, first, "ready")
    wait_for_job_status(client, second, "ready")
    assert len(calls) == 2
    app_module.cleanup_download_job(first)
    app_module.cleanup_download_job(second)


def test_instagram_stream_rejects_urls_outside_cdn(client, monkeypatch):
    monkeypatch.setattr(app_module, "find_ffmpeg", lambda: "ffmpeg")

    response = client.get(
        "/api/instagram-stream-download",
        query_string={"url": "https://example.com/video.mp4"},
    )

    assert response.status_code == 400


def test_instagram_stream_remuxes_without_reencoding(client, monkeypatch, caplog):
    class StreamingResponse:
        status_code = 200
        headers = {}

        def __init__(self, chunks):
            self.chunks = chunks
            self.closed = False

        def iter_content(self, chunk_size):
            assert chunk_size == 64 * 1024
            yield from self.chunks

        def close(self):
            self.closed = True

    class WritablePipe:
        def __init__(self):
            self.data = bytearray()
            self.closed = False

        def write(self, chunk):
            self.data.extend(chunk)
            return len(chunk)

        def close(self):
            self.closed = True

    class FakeProcess:
        def __init__(self):
            self.stdin = WritablePipe()
            self.stdout = io.BytesIO(b"fragmented-mp4")
            self.stderr = io.BytesIO()
            self.returncode = None

        def poll(self):
            return self.returncode

        def wait(self, timeout=None):
            self.returncode = 0
            return self.returncode

        def terminate(self):
            self.returncode = -15

        def kill(self):
            self.returncode = -9

    responses = {
        "audio.m4a": StreamingResponse([b"audio"]),
        "video.mp4": StreamingResponse([b"video"]),
    }
    process = FakeProcess()
    command = []
    monkeypatch.setattr(
        app_module.requests,
        "get",
        lambda url, **kwargs: responses[url.rsplit("/", 1)[-1].split("?")[0]],
    )
    monkeypatch.setattr(app_module, "find_ffmpeg", lambda: "ffmpeg")
    monkeypatch.setattr(
        app_module.subprocess,
        "Popen",
        lambda args, **kwargs: command.extend(args) or process,
    )
    caplog.set_level("INFO", logger=app_module.app.logger.name)

    response = client.get(
        "/api/instagram-stream-download",
        query_string={
            "url": "https://scontent.cdninstagram.com/video.mp4?token=video",
            "audio_url": "https://scontent.cdninstagram.com/audio.m4a?token=audio",
            "filename": "social-video-1.mkv",
        },
        buffered=False,
    )

    assert response.status_code == 200
    assert response.mimetype == "video/mp4"
    assert "social-video-1.mp4" in response.headers["Content-Disposition"]
    assert b"".join(response.response) == b"fragmented-mp4"
    response.close()
    assert bytes(process.stdin.data) == b"video"
    assert command[command.index("-c:v") + 1] == "copy"
    assert command[command.index("-c:a") + 1] == "copy"
    assert "+frag_keyframe+empty_moov+default_base_moof" in command
    assert command[command.index("-f") + 1] == "mp4"
    assert "libx264" not in command
    assert responses["audio.m4a"].closed
    assert responses["video.mp4"].closed
    assert "Instagram stream audio metrics: bytes=5" in caplog.text
    assert "Instagram stream metrics: outcome=complete" in caplog.text
    assert "video_bytes=5" in caplog.text
    assert "video_read_seconds=" in caplog.text
    assert "video_pipe_write_seconds=" in caplog.text
    assert "ffmpeg_output_wait_seconds=" in caplog.text
    assert "client_send_wait_seconds=" in caplog.text
    assert "token=video" not in caplog.text
    assert "token=audio" not in caplog.text


def test_proxy_download_streams_upstream_and_closes_response(client, monkeypatch):
    class StreamingResponse:
        headers = {"Content-Type": "video/mp4", "Content-Length": "5"}

        def __init__(self):
            self.closed = False

        def raise_for_status(self):
            pass

        def iter_content(self, chunk_size):
            assert chunk_size == app_module.PROXY_CHUNK_SIZE
            yield b"video"

        def close(self):
            self.closed = True

    upstream = StreamingResponse()
    monkeypatch.setattr(app_module.requests, "get", lambda *args, **kwargs: upstream)

    response = client.get(
        "/api/proxy-download",
        query_string={
            "url": "https://scontent.cdninstagram.com/video.mp4?token=example",
            "filename": "social-video-1.mp4",
        },
        buffered=False,
    )

    assert response.status_code == 200
    assert response.mimetype == "video/mp4"
    assert response.headers["Content-Length"] == "5"
    assert "social-video-1.mp4" in response.headers["Content-Disposition"]
    assert next(response.response) == b"video"
    response.close()
    assert upstream.closed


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
    assert "data.direct_video===true" in html
    assert "/api/instagram-stream-download" in html
    assert "data.stream_remux===true" in html
    assert "data-stream-remux" in html
    assert "extension=kind==='immagine'?'jpg':'mp4'" in html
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
    monkeypatch.setattr(
        app_module,
        "prepare_social_media_download",
        app_module._prepare_social_media_download,
    )
    assert client.get("/api/social-download", query_string={"url": YT, "rights_confirmed": "1"}).status_code == 200
    assert dirs and not any(os.path.exists(d) for d in dirs)


def test_unexpected_error_returns_text_500(client, fake_ydl, monkeypatch):
    fake_ydl.error = RuntimeError("boom")
    monkeypatch.setattr(
        app_module,
        "prepare_social_media_download",
        app_module._prepare_social_media_download,
    )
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
