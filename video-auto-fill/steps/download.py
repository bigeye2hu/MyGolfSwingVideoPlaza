"""Download whole source objects and admit only fully verified video files."""
from pathlib import Path
import re
import shutil
import time
from urllib.parse import urljoin
import uuid

import requests

from config import VIDEOS_DIR
from utils.media_integrity import (MediaIntegrityError, complete_http_object,
                                   safe_media_url, validate_local_media)

_session = requests.Session()
_session.trust_env = False
_session.headers.update({
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
    "Referer": "https://www.douyin.com/", "Accept": "*/*", "Accept-Encoding": "identity",
})


def _response(url):
    for _ in range(6):
        safe_media_url(url, source=True)
        response = _session.get(url, stream=True, timeout=(15, 90), allow_redirects=False)
        if response.status_code in {301, 302, 303, 307, 308}:
            location = response.headers.get("Location")
            response.close()
            if not location:
                break
            url = urljoin(url, location)
            continue
        try:
            response.raise_for_status()
        except requests.RequestException:
            response.close()
            raise
        return response
    raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源素材地址尚未就绪，请刷新后重试")


def _quarantine(path, tag="invalid"):
    quarantine = path.parent / "quarantine"
    quarantine.mkdir(exist_ok=True, mode=0o700)
    path.replace(quarantine / (path.name + "." + uuid.uuid4().hex + "." + tag))


def download_video(video_info: dict, max_retries: int = 3) -> str | None:
    source_id = str(video_info.get("aweme_id") or "")
    if not re.fullmatch(r"\d{5,40}", source_id):
        raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "来源视频编号无效，请重新获取来源资料", False)
    expected = video_info.get("duration", 0)
    candidates = video_info.get("download_urls") or []
    if not isinstance(candidates, list):
        candidates = []
    urls = list(dict.fromkeys(url for url in [*candidates, video_info.get("download_url")]
                              if isinstance(url, str) and url))
    if not urls:
        raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源尚未提供可用视频地址，请稍后重试")
    save_dir = Path(VIDEOS_DIR) / source_id
    save_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if save_dir.is_symlink():
        raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材缓存路径异常，请联系负责人", False)
    save_path = save_dir / (source_id + ".mp4")
    cache_dir = save_dir / "checks"
    if save_path.exists() or save_path.is_symlink():
        try:
            validate_local_media(save_path, source_id, expected, cache_dir)
            return str(save_path)
        except MediaIntegrityError as error:
            if error.code not in {"MEDIA_INTEGRITY_FAILED", "MEDIA_INTEGRITY_REVIEW_REQUIRED"}:
                raise
            _quarantine(save_path, "needs-review" if error.code.endswith("REVIEW_REQUIRED") else "invalid")
    last = None
    for attempt in range(max(1, max_retries)):
        url = urls[attempt % len(urls)]
        partial = save_dir / (source_id + "." + uuid.uuid4().hex + ".mp4.part")
        response = None
        try:
            response = _response(url)
            headers = response.headers
            length = headers.get("Content-Length")
            if length and str(length).isdigit() and int(length) > shutil.disk_usage(save_dir).free - 512 * 1024**2:
                raise MediaIntegrityError("MEDIA_CHECK_UNAVAILABLE", "素材存储空间不足，请联系负责人处理")
            if "text/html" in headers.get("Content-Type", "").lower():
                raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源暂未返回视频文件，请刷新后重试")
            received, started = 0, time.monotonic()
            with partial.open("xb") as output:
                for chunk in response.iter_content(chunk_size=65536):
                    if chunk:
                        output.write(chunk)
                        received += len(chunk)
                    if time.monotonic() - started > 1800:
                        raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源视频下载超时，请稍后重试")
            partial.chmod(0o600)
            if not complete_http_object(response.status_code, headers, received):
                raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源视频尚未完整下载，请稍后重试")
            with partial.open("rb") as first:
                prefix = first.read(64).lstrip().lower()
            if prefix.startswith((b"<!doctype html", b"<html")):
                raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源暂未返回视频文件，请刷新后重试")
            validate_local_media(partial, source_id, expected, cache_dir)
            partial.replace(save_path)
            return str(save_path)
        except MediaIntegrityError as error:
            last = error
            if error.code == "MEDIA_CHECK_UNAVAILABLE":
                raise
        except (requests.RequestException, OSError):
            last = MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源视频下载未完成，请稍后重试")
        finally:
            if response is not None:
                response.close()
            if partial.exists():
                partial.unlink()
        if attempt + 1 < max(1, max_retries):
            time.sleep(min(5, 2 ** attempt))
    raise last or MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "来源视频下载失败，请稍后重试")
