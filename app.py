import re
import io
import logging
import time
import json
import os
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
from urllib.parse import urlparse

from flask import Flask, render_template, request, jsonify, Response, send_file, after_this_request
import requests
from bs4 import BeautifulSoup
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError

app = Flask(__name__)
app.logger.setLevel(logging.INFO)

DOWNLOAD_JOB_TTL_SECONDS = 1800
# Un solo download pesante alla volta (RAM/CPU limitate su Render); gli altri attendono in coda
# invece di ricevere subito un errore "download già in corso".
MAX_ACTIVE_DOWNLOADS = 1
MAX_QUEUED_DOWNLOADS = 3
PROXY_CHUNK_SIZE = 256 * 1024
DOWNLOAD_WORKER_TIMEOUT_SECONDS = 900
DOWNLOAD_WORKER_RESULT_PREFIX = "SOCIAL_DOWNLOAD_RESULT:"
DOWNLOAD_TIMEOUT_MESSAGE = (
    "La preparazione del video non è terminata entro 15 minuti. "
    "Il job è stato interrotto; riprova più tardi."
)
MAX_INSTAGRAM_AUDIO_BYTES = 25 * 1024 * 1024
_download_jobs = {}
_download_jobs_lock = threading.Lock()
_download_slots = threading.BoundedSemaphore(MAX_ACTIVE_DOWNLOADS)


class DownloadTimeoutError(DownloadError):
    pass


class MediaTooLargeError(Exception):
    pass


HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "it-IT,it;q=0.9,en;q=0.8",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
}

VIDEO_URL_PATTERN = re.compile(r'https:\\?/\\?/[^"\'\\]+?\.(?:mp4|m3u8)[^"\'\\]*')


def clean_url(raw_url: str) -> str:
    """Rimuove escape residui (es. \\/ ) che a volte compaiono nel JSON incorporato."""
    return raw_url.replace("\\/", "/").replace("\\u0026", "&")


def is_quicktime_format(video_format: dict) -> bool:
    video_codec = video_format.get("vcodec") or ""
    audio_codec = video_format.get("acodec") or ""
    return video_codec.startswith("avc1") and audio_codec.startswith("mp4a")


def is_linkedin_url(url: str) -> bool:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower().rstrip(".")
    return parsed.scheme in {"http", "https"} and (
        hostname == "linkedin.com"
        or hostname.endswith(".linkedin.com")
        or hostname == "lnkd.in"
    )


def get_platform(url: str) -> str | None:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme not in {"http", "https"}:
        return None
    if hostname == "linkedin.com" or hostname.endswith(".linkedin.com") or hostname == "lnkd.in":
        return "LinkedIn"
    if hostname == "instagram.com" or hostname.endswith(".instagram.com"):
        return "Instagram"
    if (
        hostname == "tiktok.com"
        or hostname.endswith(".tiktok.com")
        or hostname in {"vm.tiktok.com", "vt.tiktok.com"}
    ):
        return "TikTok"
    if (
        hostname == "youtube.com"
        or hostname.endswith(".youtube.com")
        or hostname == "youtube-nocookie.com"
        or hostname.endswith(".youtube-nocookie.com")
        or hostname == "youtu.be"
    ):
        return "YouTube"
    return None


def is_allowed_media_url(url: str) -> bool:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower().rstrip(".")
    return parsed.scheme == "https" and (
        hostname == "licdn.com"
        or hostname.endswith(".licdn.com")
        or hostname == "instagram.com"
        or hostname.endswith(".instagram.com")
        or hostname.endswith(".cdninstagram.com")
        or hostname == "fbcdn.net"
        or hostname.endswith(".fbcdn.net")
        or hostname == "tiktokcdn.com"
        or hostname.endswith(".tiktokcdn.com")
        or hostname == "tiktok.com"
        or hostname.endswith(".tiktok.com")
        or hostname == "tiktokcdn-us.com"
        or hostname.endswith(".tiktokcdn-us.com")
        or hostname == "tiktokcdn-eu.com"
        or hostname.endswith(".tiktokcdn-eu.com")
        or hostname == "tiktokv.com"
        or hostname.endswith(".tiktokv.com")
        or hostname == "ibytedtos.com"
        or hostname.endswith(".ibytedtos.com")
        or hostname == "byteoversea.com"
        or hostname.endswith(".byteoversea.com")
        or hostname == "muscdn.com"
        or hostname.endswith(".muscdn.com")
    )


def is_allowed_instagram_media_url(url: str) -> bool:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower().rstrip(".")
    return parsed.scheme == "https" and hostname.endswith(".cdninstagram.com")


def is_directly_streamable_instagram_format(video_format: dict) -> bool:
    return (
        is_quicktime_format(video_format)
        and video_format.get("ext") == "mp4"
        and video_format.get("protocol") == "https"
        and is_allowed_instagram_media_url(video_format.get("url") or "")
    )


def is_streamable_instagram_video_format(video_format: dict) -> bool:
    return (
        video_format.get("ext") == "mp4"
        and video_format.get("protocol") == "https"
        and video_format.get("vcodec") not in {None, "none"}
        and is_allowed_instagram_media_url(video_format.get("url") or "")
    )


def is_streamable_instagram_audio_format(audio_format: dict) -> bool:
    return (
        audio_format.get("ext") in {"m4a", "mp4", "webm"}
        and audio_format.get("protocol") == "https"
        and audio_format.get("acodec") not in {None, "none"}
        and is_allowed_instagram_media_url(audio_format.get("url") or "")
    )


def select_instagram_progressive_format(formats: list[dict]) -> dict | None:
    """MP4 progressivo di Instagram (le "video_versions" dell'API): un unico file con video
    e audio già uniti, scaricabile direttamente senza FFmpeg. yt-dlp non ne conosce i codec
    (vcodec assente) e imposta acodec="none" solo quando Instagram dichiara il video muto."""
    for video_format in reversed(formats):
        if (
            not str(video_format.get("format_id") or "").startswith("dash")
            and video_format.get("vcodec") is None
            and video_format.get("acodec") != "none"
            and video_format.get("ext") == "mp4"
            and video_format.get("protocol") == "https"
            and is_allowed_media_url(video_format.get("url") or "")
        ):
            return video_format
    return None


def instagram_stream_options(video_format: dict, formats: list[dict]) -> dict:
    if is_directly_streamable_instagram_format(video_format):
        return {"direct_video": True}
    if not is_streamable_instagram_video_format(video_format):
        return {}

    audio_formats = [
        item for item in formats
        if item.get("vcodec") in {None, "none"}
        and item.get("acodec") not in {None, "none"}
    ]
    audio_formats.sort(
        key=lambda item: (item.get("abr") or 0, item.get("tbr") or 0),
        reverse=True,
    )
    if video_format.get("acodec") in {None, "none"} and audio_formats:
        selected_audio = audio_formats[0]
        if not is_streamable_instagram_audio_format(selected_audio):
            return {}
        return {
            "stream_remux": True,
            "stream_container": "mp4",
            "audio_url": selected_audio["url"],
        }
    return {"stream_remux": True, "stream_container": "mp4"}


def extract_media(post_url: str) -> dict:
    # requests segue i redirect di lnkd.in e resp.text e' il contenuto dell'URL finale.
    resp = requests.get(post_url, headers=HEADERS, timeout=15, allow_redirects=True)
    resp.raise_for_status()
    html = resp.text
    soup = BeautifulSoup(html, "html.parser")

    result = {"title": None, "images": [], "videos": []}

    title_tag = soup.find("meta", property="og:title")
    if title_tag and title_tag.get("content"):
        result["title"] = title_tag["content"]

    # Immagini: i meta tag Open Graph sono quasi sempre presenti anche senza login,
    # perché servono per le anteprime social (WhatsApp, Facebook, ecc.)
    for tag in soup.find_all("meta", property="og:image"):
        content = tag.get("content")
        if content and content not in result["images"]:
            result["images"].append(clean_url(content))

    # Video: prima i meta tag standard...
    for prop in ("og:video", "og:video:secure_url", "og:video:url"):
        for tag in soup.find_all("meta", property=prop):
            content = tag.get("content")
            if content and content not in result["videos"]:
                result["videos"].append(clean_url(content))

    # LinkedIn inserisce spesso le sorgenti in data-sources o in VideoObject JSON-LD.
    video_sources = []
    for tag in soup.select("[data-sources]"):
        raw_sources = tag.get("data-sources")
        if not raw_sources:
            continue
        try:
            sources = json.loads(raw_sources)
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(sources, list):
            video_sources.extend(
                source for source in sources
                if isinstance(source, dict) and source.get("src")
            )

    for tag in soup.find_all("script", type="application/ld+json"):
        try:
            structured_data = json.loads(tag.string or tag.get_text())
        except (TypeError, json.JSONDecodeError):
            continue
        structured_items = structured_data if isinstance(structured_data, list) else [structured_data]
        for item in structured_items:
            if isinstance(item, dict) and item.get("contentUrl"):
                video_sources.append({"src": item["contentUrl"], "data-bitrate": 0})

    for source in sorted(video_sources, key=lambda item: item.get("data-bitrate", 0), reverse=True):
        video_url = clean_url(source["src"])
        if video_url not in result["videos"]:
            result["videos"].append(video_url)

    # Fallback: cerca URL video nel sorgente per eventuali varianti non strutturate.
    if not result["videos"]:
        for match in VIDEO_URL_PATTERN.findall(html):
            cleaned = clean_url(match)
            if cleaned not in result["videos"]:
                result["videos"].append(cleaned)

    return result


def extract_social_media(post_url: str) -> dict:
    result = {
        "title": None,
        "images": [],
        "videos": [],
        "direct_video": False,
        "stream_remux": False,
        "stream_container": None,
    }

    if get_platform(post_url) != "YouTube":
        response = requests.get(post_url, headers=HEADERS, timeout=15, allow_redirects=True)
        response.raise_for_status()
        soup = BeautifulSoup(response.text, "html.parser")

        title_tag = soup.find("meta", property="og:title")
        if title_tag and title_tag.get("content"):
            result["title"] = title_tag["content"]
        for tag in soup.find_all("meta", property="og:image"):
            content = tag.get("content")
            if content:
                result["images"].append(clean_url(content))
        for prop in ("og:video", "og:video:secure_url", "og:video:url"):
            for tag in soup.find_all("meta", property=prop):
                content = tag.get("content")
                if content:
                    result["videos"].append(clean_url(content))

    if result["videos"]:
        return result

    options = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "http_headers": HEADERS,
        "socket_timeout": 15,
        "retries": 1,
        "extractor_retries": 1,
        "format": (
            "best[ext=mp4][vcodec^=avc1][acodec^=mp4a]/"
            "best[vcodec^=avc1][acodec^=mp4a]/best[ext=mp4]/bestvideo*/best"
        ),
        # Per YouTube serve l'errore vero (es. blocco "not a bot") per log e messaggio.
        "ignore_no_formats_error": get_platform(post_url) != "YouTube",
    }
    try:
        import curl_cffi  # noqa: F401
        from yt_dlp.networking.impersonate import ImpersonateTarget
        options["impersonate"] = ImpersonateTarget("chrome", "123", "macos", "14")
    except ImportError:
        pass
    probe_dir = tempfile.mkdtemp(prefix="social-probe-")
    apply_youtube_options(options, post_url, probe_dir)
    try:
        with YoutubeDL(options) as downloader:
            info = downloader.extract_info(post_url, download=False)
    finally:
        shutil.rmtree(probe_dir, ignore_errors=True)

    result["title"] = result["title"] or info.get("title")
    thumbnail = info.get("thumbnail")
    if thumbnail and thumbnail not in result["images"] and get_platform(post_url) != "YouTube":
        result["images"].append(thumbnail)

    formats = info.get("formats") or []
    if get_platform(post_url) == "Instagram":
        progressive = select_instagram_progressive_format(formats)
        if progressive:
            # Percorso più rapido: il browser riceve subito il file originale (video + audio)
            # tramite il proxy, senza job, senza FFmpeg e senza tracce audio perse.
            result["videos"].append(progressive["url"])
            result["direct_video"] = True
            return result

    video_formats = [
        item for item in formats
        if item.get("url") and item.get("vcodec") not in {None, "none"}
    ]
    video_formats.sort(
        key=lambda item: (
            is_quicktime_format(item),
            item.get("height") or 0,
            item.get("tbr") or 0,
        ),
        reverse=True,
    )
    if video_formats:
        selected_video = video_formats[0]
        result["videos"].append(selected_video["url"])
        if get_platform(post_url) == "Instagram":
            result.update(instagram_stream_options(selected_video, formats))
    elif info.get("url") and info.get("vcodec") not in {None, "none"}:
        result["videos"].append(info["url"])
        if get_platform(post_url) == "Instagram":
            result.update(instagram_stream_options(info, formats or [info]))
    return result


def apply_youtube_options(options: dict, url: str, temp_dir: str):
    """Proxy (YOUTUBE_PROXY), cookie (YOUTUBE_COOKIES) e client di riserva per aggirare il blocco IP."""
    if get_platform(url) != "YouTube":
        return
    proxy = os.environ.get("YOUTUBE_PROXY", "").strip()
    if proxy:
        options["proxy"] = proxy
    cookies_path = write_youtube_cookies(temp_dir)
    if cookies_path:
        options["cookiefile"] = cookies_path
    options["extractor_args"] = {"youtube": {"player_client": ["tv", "web_safari", "mweb", "default"]}}
    # Runtime JS (deno) disattivato salvo YOUTUBE_JS_RUNTIME=deno: sull'istanza Render
    # rendeva l'analisi lentissima e ha esaurito le risorse del servizio.
    runtime = os.environ.get("YOUTUBE_JS_RUNTIME", "").strip().lower()
    options["js_runtimes"] = {runtime: {}} if runtime else {}


YOUTUBE_MAX_FILESIZE = 500 * 1024 * 1024
YOUTUBE_MAX_DURATION = 60 * 60


def youtube_match_filter(info, *, incomplete=False):
    """Esclude dirette e video troppo lunghi (disco/RAM limitati su Render)."""
    if info.get("is_live"):
        raise DownloadError("video is live")
    if (info.get("duration") or 0) > YOUTUBE_MAX_DURATION:
        raise DownloadError("video is too long")
    return None


YOUTUBE_BLOCK_MESSAGE = (
    "YouTube ha bloccato la richiesta dal server (succede spesso con i server cloud) "
    "o il video non è pubblico. Riprova più tardi: non tutti i video YouTube sono scaricabili."
)


def youtube_error_message(error: Exception) -> str:
    """Traduce i fallimenti di yt-dlp su YouTube in un messaggio chiaro, senza promettere nulla."""
    text = str(error).lower()
    if "confirm your age" in text or "age-restricted" in text or "inappropriate for some" in text:
        return "Questo video richiede l'accesso per verificare l'età: non è scaricabile."
    if "private video" in text or "members-only" in text or "members only" in text:
        return "Il video è privato o riservato ai membri: si possono scaricare solo video pubblici."
    if "is live" in text or "live event" in text or "livestream" in text:
        return "Le dirette YouTube non sono scaricabili."
    if "larger than max-filesize" in text or "max-filesize" in text or "too long" in text:
        return "Il video è troppo grande o troppo lungo per essere scaricato da questo servizio."
    return YOUTUBE_BLOCK_MESSAGE


def find_ffmpeg():
    """ffmpeg di sistema, oppure il binario statico incluso in imageio-ffmpeg."""
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def instagram_needs_h264_conversion(info: dict) -> bool:
    selected_formats = info.get("requested_formats") or [info]
    video_codecs = [
        item.get("vcodec")
        for item in selected_formats
        if item.get("vcodec") not in {None, "none"}
    ]
    return any(not codec.startswith(("avc1", "h264")) for codec in video_codecs)


def convert_instagram_video_to_h264(media_path: str, temp_dir: str, ffmpeg_path: str) -> str:
    converted_path = os.path.join(temp_dir, "media-compatible.mp4")
    try:
        subprocess.run(
            [
                ffmpeg_path,
                "-y",
                "-i", media_path,
                "-map", "0:v:0",
                "-map", "0:a?",
                "-c:v", "libx264",
                "-preset", "veryfast",
                "-crf", "23",
                "-pix_fmt", "yuv420p",
                "-c:a", "aac",
                "-b:a", "128k",
                "-movflags", "+faststart",
                converted_path,
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise DownloadError(
            "FFmpeg non è riuscito a convertire il video Instagram in un MP4 compatibile."
        ) from error
    return converted_path


def write_youtube_cookies(temp_dir: str):
    """Cookie opzionali (formato Netscape) dalla variabile d'ambiente YOUTUBE_COOKIES:
    servono quando YouTube blocca gli IP dei datacenter con 'Sign in to confirm you're not a bot'."""
    cookies = os.environ.get("YOUTUBE_COOKIES", "").strip()
    secret_file = "/etc/secrets/youtube_cookies.txt"  # Secret File di Render
    if not cookies and os.path.isfile(secret_file):
        with open(secret_file) as handle:
            cookies = handle.read().strip()
    if not cookies:
        return None
    path = os.path.join(temp_dir, "cookies.txt")
    with open(path, "w") as handle:
        handle.write(cookies + "\n")
    return path


def _prepare_social_media_download(post_url: str, temp_dir: str | None = None):
    temp_dir = temp_dir or tempfile.mkdtemp(prefix="social-download-")
    output_template = os.path.join(temp_dir, "media.%(ext)s")
    options = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "noprogress": True,
        "outtmpl": output_template,
        "format": (
            "bestvideo[ext=mp4][vcodec^=avc1][height<=1080]+bestaudio[ext=m4a]/"
            "bestvideo[height<=1080]+bestaudio/best[ext=mp4]/best"
        ),
        "merge_output_format": "mp4",
        "http_headers": HEADERS,
        "socket_timeout": 30,
        "retries": 2,
        "extractor_retries": 2,
        # Scarica in parallelo i frammenti dei formati HLS/DASH frammentati.
        "concurrent_fragment_downloads": 4,
    }
    ffmpeg_path = find_ffmpeg()
    if ffmpeg_path:
        options["ffmpeg_location"] = ffmpeg_path
    apply_youtube_options(options, post_url, temp_dir)
    if get_platform(post_url) == "YouTube":
        options["max_filesize"] = YOUTUBE_MAX_FILESIZE
        options["match_filter"] = youtube_match_filter

    try:
        import curl_cffi  # noqa: F401
        from yt_dlp.networking.impersonate import ImpersonateTarget
        options["impersonate"] = ImpersonateTarget("chrome", "123", "macos", "14")
    except ImportError:
        pass

    try:
        with YoutubeDL(options) as downloader:
            info = downloader.extract_info(post_url, download=True)
        files = [
            os.path.join(temp_dir, entry)
            for entry in os.listdir(temp_dir)
            if os.path.isfile(os.path.join(temp_dir, entry))
            and entry.startswith("media.") and not entry.endswith((".part", ".ytdl"))
        ]
        if not files:
            raise DownloadError("Il downloader non ha prodotto alcun file.")
        media_path = files[0]
        if get_platform(post_url) == "Instagram" and instagram_needs_h264_conversion(info):
            if not ffmpeg_path:
                raise DownloadError(
                    "FFmpeg è necessario per convertire il video Instagram in un MP4 compatibile."
                )
            media_path = convert_instagram_video_to_h264(media_path, temp_dir, ffmpeg_path)
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise

    return temp_dir, media_path


def _terminate_download_worker(worker):
    if os.name == "posix":
        try:
            os.killpg(worker.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        worker.kill()
    worker.communicate()


def _download_worker_entrypoint(post_url: str, temp_dir: str) -> int:
    try:
        _, media_path = _prepare_social_media_download(post_url, temp_dir)
    except DownloadError as error:
        result = {"error_type": "download", "error": str(error)}
        exit_code = 1
    except Exception as error:
        result = {"error_type": "unexpected", "error": str(error)}
        exit_code = 1
    else:
        result = {"media_path": media_path}
        exit_code = 0

    print(
        DOWNLOAD_WORKER_RESULT_PREFIX + json.dumps(result),
        flush=True,
    )
    return exit_code


def _parse_download_worker_result(output: str) -> dict:
    for line in reversed(output.splitlines()):
        if line.startswith(DOWNLOAD_WORKER_RESULT_PREFIX):
            return json.loads(line[len(DOWNLOAD_WORKER_RESULT_PREFIX):])
    raise RuntimeError("Il processo di download non ha restituito un risultato.")


def prepare_social_media_download(post_url: str):
    temp_dir = tempfile.mkdtemp(prefix="social-download-")
    command = [
        sys.executable,
        os.path.abspath(__file__),
        "--download-worker",
        post_url,
        temp_dir,
    ]
    worker = None
    try:
        worker = subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=os.name == "posix",
        )
        stdout, _ = worker.communicate(timeout=DOWNLOAD_WORKER_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as error:
        try:
            _terminate_download_worker(worker)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
        raise DownloadTimeoutError(DOWNLOAD_TIMEOUT_MESSAGE) from error
    except Exception:
        if worker is not None and worker.poll() is None:
            _terminate_download_worker(worker)
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise

    try:
        result = _parse_download_worker_result(stdout)
        if worker.returncode != 0:
            error = result.get("error") or "Il processo di download è terminato con un errore."
            if result.get("error_type") == "download":
                raise DownloadError(error)
            raise RuntimeError(error)

        media_path = result.get("media_path")
        if (
            not isinstance(media_path, str)
            or os.path.dirname(os.path.abspath(media_path)) != os.path.abspath(temp_dir)
            or not os.path.isfile(media_path)
        ):
            raise DownloadError("Il processo di download non ha prodotto un file valido.")
        return temp_dir, media_path
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise


def download_social_media(post_url: str, filename: str):
    temp_dir, media_path = prepare_social_media_download(post_url)

    @after_this_request
    def remove_temporary_file(response):
        shutil.rmtree(temp_dir, ignore_errors=True)
        return response

    response = send_file(media_path, as_attachment=True, download_name=filename, mimetype="video/mp4")
    response.headers["Cache-Control"] = "no-store"
    return response


def cleanup_expired_download_jobs():
    now = time.time()
    expired_jobs = []
    with _download_jobs_lock:
        for job_id, job in list(_download_jobs.items()):
            if (
                job["status"] in {"ready", "failed"}
                and now - job["updated_at"] >= DOWNLOAD_JOB_TTL_SECONDS
            ):
                expired_jobs.append(_download_jobs.pop(job_id))

    for job in expired_jobs:
        if job.get("temp_dir"):
            shutil.rmtree(job["temp_dir"], ignore_errors=True)


def cleanup_download_job(job_id):
    with _download_jobs_lock:
        job = _download_jobs.pop(job_id, None)
    if job and job.get("temp_dir"):
        shutil.rmtree(job["temp_dir"], ignore_errors=True)


def run_download_job(job_id: str, source_url: str, platform: str):
    # Resta "queued" finché non si libera uno slot di download.
    _download_slots.acquire()
    try:
        _run_download_job(job_id, source_url, platform)
    finally:
        _download_slots.release()


def _run_download_job(job_id: str, source_url: str, platform: str):
    with _download_jobs_lock:
        job = _download_jobs.get(job_id)
        if not job:
            return
        job.update(status="running", updated_at=time.time())

    try:
        temp_dir, media_path = prepare_social_media_download(source_url)
    except DownloadError as error:
        app.logger.error("Download fallito per %s: %s", source_url, error)
        if isinstance(error, DownloadTimeoutError):
            message = str(error)
        elif platform == "YouTube":
            message = youtube_error_message(error)
        else:
            message = "Il video non è disponibile pubblicamente o la piattaforma ha bloccato la richiesta."
        with _download_jobs_lock:
            job = _download_jobs.get(job_id)
            if job:
                job.update(status="failed", error=message, updated_at=time.time())
    except Exception:
        app.logger.exception("Errore inatteso nel job di download per %s", source_url)
        with _download_jobs_lock:
            job = _download_jobs.get(job_id)
            if job:
                job.update(
                    status="failed",
                    error="Errore inatteso durante il download. Riprova più tardi.",
                    updated_at=time.time(),
                )
    else:
        with _download_jobs_lock:
            job = _download_jobs.get(job_id)
            if job:
                job.update(
                    status="ready",
                    temp_dir=temp_dir,
                    media_path=media_path,
                    updated_at=time.time(),
                )
                temp_dir = None
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


@app.route("/", methods=["GET"])
def index():
    return render_template("index.html")


@app.route("/api/extract", methods=["POST"])
def api_extract():
    data = request.get_json(force=True, silent=True) or {}
    url = data.get("url", "").strip()

    platform = get_platform(url)
    if not platform:
        return jsonify({
            "error": "Inserisci un link pubblico di LinkedIn, Instagram, TikTok o YouTube."
        }), 400

    try:
        media = extract_media(url) if platform == "LinkedIn" else extract_social_media(url)
        if platform != "LinkedIn":
            media["download_source"] = url
    except requests.RequestException:
        return jsonify({"error": "La piattaforma non ha risposto. Riprova tra poco."}), 502
    except DownloadError as error:
        app.logger.error("Analisi fallita per %s: %s", url, error)
        if platform == "YouTube":
            return jsonify({"error": youtube_error_message(error)}), 502
        return jsonify({
            "error": (
                "Questo contenuto non è accessibile pubblicamente senza login "
                "oppure la piattaforma ha limitato la richiesta."
            )
        }), 502
    except Exception:
        app.logger.exception("Errore inatteso nell'analisi di %s", url)
        if platform == "YouTube":
            return jsonify({"error": YOUTUBE_BLOCK_MESSAGE}), 502
        return jsonify({"error": "Errore inatteso durante l'analisi. Riprova più tardi."}), 500

    if platform == "YouTube" and not media["videos"]:
        app.logger.error("Analisi YouTube senza formati video per %s", url)
        return jsonify({"error": YOUTUBE_BLOCK_MESSAGE}), 502

    if not media["images"] and not media["videos"]:
        return jsonify({
            "error": (
                "Nessun media trovato. Il contenuto potrebbe essere privato, richiedere il login "
                "oppure la piattaforma potrebbe aver cambiato la propria struttura."
            )
        }), 404

    return jsonify(media)


@app.route("/api/download-jobs", methods=["POST"])
def start_download_job():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Richiesta di download non valida."}), 400

    source_url = data.get("url")
    if not isinstance(source_url, str):
        return jsonify({"error": "Inserisci un link video valido."}), 400
    source_url = source_url.strip()

    platform = get_platform(source_url)
    if platform not in {"Instagram", "TikTok", "YouTube"}:
        return jsonify({"error": "URL Instagram, TikTok o YouTube non valida."}), 400
    if platform == "YouTube" and data.get("rights_confirmed") != "1":
        return jsonify({"error": "Conferma di avere il diritto di scaricare questo video."}), 400

    requested_filename = str(
        data.get("filename") or f"social-{platform.lower()}-{int(time.time())}.mp4"
    )
    filename = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(requested_filename))
    if not filename or filename == ".mp4":
        filename = f"social-{platform.lower()}-{int(time.time())}.mp4"
    if not filename.lower().endswith(".mp4"):
        filename += ".mp4"

    cleanup_expired_download_jobs()
    with _download_jobs_lock:
        pending_jobs = sum(
            job["status"] in {"queued", "running"}
            for job in _download_jobs.values()
        )
        if pending_jobs >= MAX_ACTIVE_DOWNLOADS + MAX_QUEUED_DOWNLOADS:
            return jsonify({"error": "Troppi download in corso. Riprova tra poco."}), 429

        job_id = uuid.uuid4().hex
        now = time.time()
        _download_jobs[job_id] = {
            "status": "queued",
            "filename": filename,
            "created_at": now,
            "updated_at": now,
            "temp_dir": None,
            "media_path": None,
        }
        worker = threading.Thread(
            target=run_download_job,
            args=(job_id, source_url, platform),
            daemon=True,
        )
        try:
            worker.start()
        except RuntimeError:
            _download_jobs.pop(job_id, None)
            app.logger.exception("Impossibile avviare il job di download")
            return jsonify({"error": "Impossibile avviare il download. Riprova tra poco."}), 503

    return jsonify({"job_id": job_id}), 202


@app.route("/api/download-jobs/<job_id>")
def download_job_status(job_id):
    cleanup_expired_download_jobs()
    with _download_jobs_lock:
        job = _download_jobs.get(job_id)
        if not job:
            return jsonify({"error": "Download non trovato o scaduto."}), 404
        status = job["status"]
        response = {"status": status}
        if status == "failed":
            response["error"] = job["error"]
    response = jsonify(response)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/download-jobs/<job_id>/file")
def download_job_file(job_id):
    cleanup_expired_download_jobs()
    with _download_jobs_lock:
        job = _download_jobs.get(job_id)
        if not job:
            return jsonify({"error": "Download non trovato o scaduto."}), 404
        if job["status"] != "ready":
            return jsonify({"error": "Il download non è ancora pronto."}), 409
        job.update(status="sending", updated_at=time.time())
        media_path = job["media_path"]
        filename = job["filename"]

    if not os.path.isfile(media_path):
        cleanup_download_job(job_id)
        return jsonify({"error": "Il file preparato non è più disponibile."}), 410

    try:
        response = send_file(
            media_path,
            as_attachment=True,
            download_name=filename,
            mimetype="video/mp4",
        )
    except Exception:
        cleanup_download_job(job_id)
        app.logger.exception("Invio del file del job %s non riuscito", job_id)
        return jsonify({"error": "Impossibile inviare il file. Riprova il download."}), 500

    response.headers["Cache-Control"] = "no-store"

    @after_this_request
    def remove_download_job(response):
        cleanup_download_job(job_id)
        return response

    return response


@app.route("/api/social-download")
def social_download():
    source_url = request.args.get("url", "").strip()
    platform = get_platform(source_url)
    if platform not in {"Instagram", "TikTok", "YouTube"}:
        return "URL Instagram, TikTok o YouTube non valida.", 400
    if platform == "YouTube" and request.args.get("rights_confirmed") != "1":
        return "Conferma di avere il diritto di scaricare questo video.", 400

    try:
        return download_social_media(source_url, f"social-{platform.lower()}-{int(time.time())}.mp4")
    except DownloadError as error:
        app.logger.error("Download fallito per %s: %s", source_url, error)
        if platform == "YouTube":
            return youtube_error_message(error), 502
        return "Il video non è disponibile pubblicamente o la piattaforma ha bloccato la richiesta.", 502
    except Exception:
        app.logger.exception("Errore inatteso nel download di %s", source_url)
        return "Errore inatteso durante il download. Riprova più tardi.", 500


def open_instagram_media_stream(media_url: str):
    response = requests.get(
        media_url,
        headers={**HEADERS, "Accept": "*/*"},
        stream=True,
        timeout=(10, 15),
        allow_redirects=False,
    )
    if response.status_code != 200:
        status_code = response.status_code
        response.close()
        raise requests.HTTPError(f"Instagram CDN ha risposto con HTTP {status_code}.")
    return response


def download_instagram_audio(audio_url: str, temp_dir: str) -> str:
    extension = os.path.splitext(urlparse(audio_url).path)[1].lower()
    if extension not in {".m4a", ".mp4", ".webm"}:
        extension = ".audio"
    audio_path = os.path.join(temp_dir, f"audio{extension}")
    started_at = time.monotonic()
    response = None
    total_bytes = 0
    try:
        response = open_instagram_media_stream(audio_url)
        content_length = response.headers.get("Content-Length")
        if content_length and content_length.isdigit():
            if int(content_length) > MAX_INSTAGRAM_AUDIO_BYTES:
                raise MediaTooLargeError("La traccia audio supera il limite consentito.")
        with open(audio_path, "wb") as audio_file:
            for chunk in response.iter_content(chunk_size=64 * 1024):
                if not chunk:
                    continue
                total_bytes += len(chunk)
                if total_bytes > MAX_INSTAGRAM_AUDIO_BYTES:
                    raise MediaTooLargeError("La traccia audio supera il limite consentito.")
                audio_file.write(chunk)
    finally:
        if response:
            response.close()
        app.logger.info(
            "Instagram stream audio metrics: bytes=%d elapsed_seconds=%.2f",
            total_bytes,
            time.monotonic() - started_at,
        )
    return audio_path


@app.route("/api/instagram-stream-download")
def instagram_stream_download():
    video_url = request.args.get("url", "").strip()
    audio_url = request.args.get("audio_url", "").strip() or None
    filename = re.sub(
        r"[^A-Za-z0-9._-]",
        "_",
        os.path.basename(request.args.get("filename") or "instagram-video.mp4"),
    )
    if not filename or filename in {".mp4", ".mkv"}:
        filename = "instagram-video.mp4"
    filename = os.path.splitext(filename)[0] + ".mp4"

    if not is_allowed_instagram_media_url(video_url):
        return "URL video Instagram non consentito.", 400
    if audio_url and not is_allowed_instagram_media_url(audio_url):
        return "URL audio Instagram non consentito.", 400

    ffmpeg_path = find_ffmpeg()
    if not ffmpeg_path:
        return "FFmpeg non è disponibile per unire le tracce video.", 503

    if not _download_slots.acquire(blocking=False):
        return "È già in corso un altro download. Riprova tra poco.", 429

    capacity_released = False
    capacity_lock = threading.Lock()

    def release_capacity():
        nonlocal capacity_released
        with capacity_lock:
            if capacity_released:
                return
            capacity_released = True
        _download_slots.release()

    temp_dir = None
    video_response = None
    process = None
    producer_thread = None
    stderr_thread = None
    stderr_output = bytearray()
    producer_errors = []
    cleanup_lock = threading.Lock()
    cleaned = False
    stream_started_at = time.monotonic()
    stream_metrics = {
        "video_open_seconds": 0.0,
        "video_bytes": 0,
        "video_read_seconds": 0.0,
        "video_pipe_write_seconds": 0.0,
        "video_first_byte_seconds": None,
        "video_feed_seconds": None,
        "ffmpeg_output_wait_seconds": 0.0,
        "client_send_wait_seconds": 0.0,
        "first_output_seconds": None,
        "output_bytes": 0,
    }

    def cleanup():
        nonlocal cleaned
        with cleanup_lock:
            if cleaned:
                return
            cleaned = True
        try:
            if video_response:
                video_response.close()
            if process and process.poll() is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if producer_thread and producer_thread.is_alive():
                producer_thread.join(timeout=2)
            if stderr_thread and stderr_thread.is_alive():
                stderr_thread.join(timeout=2)
            if process:
                for stream in (process.stdin, process.stdout, process.stderr):
                    if stream:
                        try:
                            stream.close()
                        except (OSError, ValueError):
                            pass
            if temp_dir:
                shutil.rmtree(temp_dir, ignore_errors=True)
        finally:
            release_capacity()

    try:
        temp_dir = tempfile.mkdtemp(prefix="instagram-stream-")
        audio_path = download_instagram_audio(audio_url, temp_dir) if audio_url else None
        video_open_started_at = time.monotonic()
        video_response = open_instagram_media_stream(video_url)
        stream_metrics["video_open_seconds"] = time.monotonic() - video_open_started_at

        command = [
            ffmpeg_path,
            "-hide_banner",
            "-loglevel", "error",
            "-i", "pipe:0",
        ]
        if audio_path:
            command.extend(["-i", audio_path])
        command.extend([
            "-map", "0:v:0",
            "-map", "1:a:0" if audio_path else "0:a?",
            "-c:v", "copy",
            "-c:a", "copy",
            "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
            "-flush_packets", "1",
            "-f", "mp4",
            "pipe:1",
        ])
        process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        def feed_video():
            try:
                chunks = iter(video_response.iter_content(chunk_size=64 * 1024))
                while True:
                    read_started_at = time.monotonic()
                    try:
                        chunk = next(chunks)
                    except StopIteration:
                        break
                    stream_metrics["video_read_seconds"] += (
                        time.monotonic() - read_started_at
                    )
                    if chunk:
                        if stream_metrics["video_first_byte_seconds"] is None:
                            stream_metrics["video_first_byte_seconds"] = (
                                time.monotonic() - stream_started_at
                            )
                        stream_metrics["video_bytes"] += len(chunk)
                        write_started_at = time.monotonic()
                        process.stdin.write(chunk)
                        stream_metrics["video_pipe_write_seconds"] += (
                            time.monotonic() - write_started_at
                        )
            except (OSError, requests.RequestException) as error:
                producer_errors.append(type(error).__name__)
            finally:
                stream_metrics["video_feed_seconds"] = (
                    time.monotonic() - stream_started_at
                )
                try:
                    process.stdin.close()
                except (OSError, ValueError):
                    pass

        def capture_stderr():
            while True:
                chunk = process.stderr.read(4096)
                if not chunk:
                    break
                if len(stderr_output) < 16 * 1024:
                    stderr_output.extend(chunk[:16 * 1024 - len(stderr_output)])

        producer_thread = threading.Thread(target=feed_video, daemon=True)
        stderr_thread = threading.Thread(target=capture_stderr, daemon=True)
        producer_thread.start()
        stderr_thread.start()
        try:
            first_chunk = process.stdout.read1(64 * 1024)
        except (OSError, ValueError):
            first_chunk = b""
        if not first_chunk:
            process.wait(timeout=5)
            stderr_thread.join(timeout=2)
            message = re.sub(
                r"https?://\S+",
                "[URL media]",
                stderr_output.decode("utf-8", errors="replace"),
            ).strip()
            app.logger.error(
                "FFmpeg non ha avviato lo stream Instagram (exit=%s): %s",
                process.returncode,
                message or "nessun dettaglio fornito",
            )
            cleanup()
            return "Impossibile unire le tracce video. Riprova più tardi.", 502
        stream_metrics["first_output_seconds"] = time.monotonic() - stream_started_at
        stream_metrics["output_bytes"] = len(first_chunk)
    except MediaTooLargeError as error:
        cleanup()
        return str(error), 413
    except requests.RequestException as error:
        app.logger.warning("Richiesta a Instagram CDN fallita: %s", type(error).__name__)
        cleanup()
        return "Instagram non ha consentito lo streaming del media. Riprova più tardi.", 502
    except OSError:
        app.logger.exception("Impossibile avviare lo stream FFmpeg per Instagram")
        cleanup()
        return "Impossibile avviare l'unione delle tracce video. Riprova più tardi.", 503
    except subprocess.TimeoutExpired:
        app.logger.error("Timeout durante l'avvio dello stream FFmpeg per Instagram")
        cleanup()
        return "Instagram sta impiegando troppo tempo per avviare il video.", 504
    except RuntimeError:
        app.logger.exception("Impossibile avviare i thread dello stream Instagram")
        cleanup()
        return "Impossibile avviare il download. Riprova più tardi.", 503

    def generate():
        outcome = "failed"
        try:
            yield_started_at = time.monotonic()
            yield first_chunk
            stream_metrics["client_send_wait_seconds"] += (
                time.monotonic() - yield_started_at
            )
            while True:
                output_read_started_at = time.monotonic()
                chunk = process.stdout.read1(64 * 1024)
                stream_metrics["ffmpeg_output_wait_seconds"] += (
                    time.monotonic() - output_read_started_at
                )
                if not chunk:
                    break
                stream_metrics["output_bytes"] += len(chunk)
                yield_started_at = time.monotonic()
                yield chunk
                stream_metrics["client_send_wait_seconds"] += (
                    time.monotonic() - yield_started_at
                )
            producer_thread.join()
            return_code = process.wait()
            stderr_thread.join()
            outcome = (
                "complete"
                if return_code == 0 and not producer_errors
                else "failed"
            )
            if return_code != 0 or producer_errors:
                message = re.sub(
                    r"https?://\S+",
                    "[URL media]",
                    stderr_output.decode("utf-8", errors="replace"),
                ).strip()
                app.logger.error(
                    "Stream Instagram terminato con exit=%s; errori sorgente=%s: %s",
                    return_code,
                    producer_errors,
                    message or "nessun dettaglio fornito",
                )
        except GeneratorExit:
            outcome = "client_disconnected"
            raise
        finally:
            app.logger.info(
                "Instagram stream metrics: outcome=%s total_seconds=%.2f "
                "video_open_seconds=%.2f video_first_byte_seconds=%s "
                "video_bytes=%d video_read_seconds=%.2f "
                "video_pipe_write_seconds=%.2f video_feed_seconds=%s "
                "ffmpeg_output_wait_seconds=%.2f client_send_wait_seconds=%.2f "
                "first_output_seconds=%.2f output_bytes=%d",
                outcome,
                time.monotonic() - stream_started_at,
                stream_metrics["video_open_seconds"],
                (
                    f'{stream_metrics["video_first_byte_seconds"]:.2f}'
                    if stream_metrics["video_first_byte_seconds"] is not None
                    else "n/a"
                ),
                stream_metrics["video_bytes"],
                stream_metrics["video_read_seconds"],
                stream_metrics["video_pipe_write_seconds"],
                (
                    f'{stream_metrics["video_feed_seconds"]:.2f}'
                    if stream_metrics["video_feed_seconds"] is not None
                    else "n/a"
                ),
                stream_metrics["ffmpeg_output_wait_seconds"],
                stream_metrics["client_send_wait_seconds"],
                stream_metrics["first_output_seconds"],
                stream_metrics["output_bytes"],
            )
            cleanup()

    response = Response(
        generate(),
        mimetype="video/mp4",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )
    response.call_on_close(cleanup)
    return response


@app.route("/api/proxy-download")
def proxy_download():
    """Scarica il file media lato server e lo inoltra al browser, evitando problemi di CORS
    e permettendo di impostare un nome file corretto."""
    media_url = request.args.get("url")
    filename = re.sub(r'[^A-Za-z0-9._-]', "_", request.args.get("filename") or "") or f"linkedin-media-{int(time.time())}"

    if not media_url:
        return "Parametro 'url' mancante.", 400
    if not is_allowed_media_url(media_url):
        return "URL media non consentito.", 400

    try:
        upstream = requests.get(
            media_url,
            headers=HEADERS,
            stream=True,
            timeout=30,
            allow_redirects=False,
        )
        upstream.raise_for_status()
    except requests.RequestException as exc:
        return f"Errore durante il download del file: {exc}", 502

    content_type = upstream.headers.get("Content-Type", "application/octet-stream")
    response_headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
    }
    content_length = upstream.headers.get("Content-Length")
    if content_length and content_length.isdigit():
        response_headers["Content-Length"] = content_length

    def generate():
        try:
            for chunk in upstream.iter_content(chunk_size=PROXY_CHUNK_SIZE):
                if chunk:
                    yield chunk
        finally:
            upstream.close()

    return Response(
        generate(),
        content_type=content_type,
        headers=response_headers,
    )


# --- DIAGNOSTICA TEMPORANEA (da rimuovere): confronto pytubefix / yt-dlp dagli IP di Render ---
@app.route("/api/_diag/yt-probe/05a403df48e590a188411e8a")
def _diag_yt_probe():
    url = request.args.get("url", "")
    if get_platform(url) != "YouTube":
        return jsonify({"error": "url YouTube richiesto"}), 400
    results = []
    try:
        from pytubefix import YouTube as PtYouTube
    except Exception as exc:  # pragma: no cover
        PtYouTube = None
        results.append({"lib": "pytubefix", "err": repr(exc)})
    for client in (["ANDROID_VR", "WEB", "IOS"] if PtYouTube else []):
        started = time.time()
        row = {"lib": "pytubefix", "client": client}
        try:
            yt = PtYouTube(url, client=client)
            streams = yt.streams
            vids = [s for s in streams.filter(adaptive=True, only_video=True, file_extension="mp4")
                    if s.resolution and int(s.resolution[:-1]) <= 720]
            vids.sort(key=lambda s: int(s.resolution[:-1]), reverse=True)
            prog = streams.filter(progressive=True, file_extension="mp4").order_by("resolution").desc().first()
            row.update(ok=True, streams=len(streams), best=vids[0].resolution if vids else None,
                       progressive=prog.resolution if prog else None)
            target = vids[0] if vids else prog
            if target:
                got = requests.get(target.url, headers={"Range": "bytes=0-1048575"}, timeout=20)
                row.update(fetch=got.status_code, bytes=len(got.content))
        except Exception as exc:
            row.update(ok=False, err=f"{type(exc).__name__}: {str(exc)[:200]}")
        row["seconds"] = round(time.time() - started, 1)
        results.append(row)
    for clients in (["tv", "web_safari", "mweb", "default"], ["android_vr"]):
        started = time.time()
        row = {"lib": "yt-dlp", "client": ",".join(clients)}
        try:
            with YoutubeDL({"quiet": True, "no_warnings": True, "skip_download": True, "js_runtimes": {},
                            "extractor_args": {"youtube": {"player_client": clients}},
                            "format": "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"}) as ydl:
                info = ydl.extract_info(url, download=False)
            fmts = info.get("requested_formats") or [info]
            row.update(ok=True, formats=[f"{f.get('format_id')}/{f.get('height') or f.get('abr')}" for f in fmts])
            got = requests.get(fmts[0]["url"], headers={"Range": "bytes=0-1048575", **(fmts[0].get("http_headers") or {})}, timeout=20)
            row.update(fetch=got.status_code, bytes=len(got.content))
        except Exception as exc:
            row.update(ok=False, err=f"{type(exc).__name__}: {str(exc)[:200]}")
        row["seconds"] = round(time.time() - started, 1)
        results.append(row)
    return jsonify(results)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--download-worker":
        if len(sys.argv) != 4:
            raise SystemExit("Uso: app.py --download-worker URL DIRECTORY")
        raise SystemExit(_download_worker_entrypoint(sys.argv[2], sys.argv[3]))
    app.run(debug=True, port=5000)
