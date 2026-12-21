"""Fail-closed media admission for imports, cached assets and manual uploads.

The full-file auditor is one source: scripts/audit-video-media.py locally. A
deployment copies that exact file to utils/media_audit.py alongside this module.
Only small credential-free attestations leave this process; diagnostics stay in
private local directories. A URL, a header duration or a successful exit alone
never constitutes an integrity attestation.
"""
import hashlib
import importlib.util
import ipaddress
import json
import math
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
from urllib.parse import urlsplit


CHECK_VERSION = "media-integrity-v1"
SOURCE_DOMAINS = ("zjcdn.com", "douyinvod.com", "douyin.com", "iesdouyin.com",
                  "amemv.com", "bytecdn.cn", "snssdk.com", "byteoversea.com")
VOD_DOMAINS = ("vod-qcloud.com", "vod2.myqcloud.com")
DEFAULT_CACHE = Path(__file__).resolve().parents[1] / "data" / "media_integrity"
_AUDITOR = None
_LOG_ERRORS = re.compile(r"\berror\b|\bfailed\b|invalid nal|partial file|corrupt|missing picture|no frame!", re.I)


class MediaIntegrityError(Exception):
    def __init__(self, code, message, retryable=True):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


def _auditor():
    global _AUDITOR
    if _AUDITOR is None:
        bundled = Path(__file__).with_name("media_audit.py")
        source = bundled if bundled.is_file() else Path(__file__).resolve().parents[2] / "audit-video-media.py"
        try:
            spec = importlib.util.spec_from_file_location("huibei_full_media_auditor", source)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            if getattr(module, "CLASSIFICATION_VERSION", None) != "v2":
                raise ValueError("unsupported_auditor")
            _AUDITOR = module
        except (OSError, ValueError, ImportError, AttributeError):
            raise MediaIntegrityError("MEDIA_CHECK_UNAVAILABLE", "素材检查工具尚未就绪，请稍后重试") from None
    return _AUDITOR


def check_dependencies():
    if not shutil.which("ffprobe") or not shutil.which("ffmpeg"):
        raise MediaIntegrityError("MEDIA_CHECK_UNAVAILABLE", "素材检查工具尚未就绪，请联系负责人处理")
    _auditor()


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def safe_media_url(url, *, source=False):
    """Validate the initial address and every redirect before making a request."""
    try:
        parsed = urlsplit(str(url))
        host = (parsed.hostname or "").lower()
        domains = SOURCE_DOMAINS if source else VOD_DOMAINS
        if (parsed.scheme not in {"https", "http"} or parsed.username or parsed.password or parsed.fragment
                or parsed.port not in {None, 80, 443}
                or not any(host == domain or host.endswith("." + domain) for domain in domains)):
            raise ValueError("unacceptable_media_url")
        addresses = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
        if not addresses or any(not ipaddress.ip_address(row[4][0]).is_global for row in addresses):
            raise ValueError("non_public_media_address")
    except (ValueError, TypeError, OSError):
        raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "素材地址暂时不可用，请刷新来源后重试") from None
    return str(url)


def complete_http_object(status, headers, received):
    """A complete range is acceptable; an arbitrary successful 206 is not."""
    normalized = {str(k).lower(): str(v) for k, v in headers.items()}
    if status not in {200, 206} or received <= 0:
        return False
    length = normalized.get("content-length")
    if length is not None and (not length.isdigit() or int(length) != received):
        return False
    content_range = normalized.get("content-range", "")
    if status == 206 or content_range:
        match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range.strip())
        if not match or int(match[1]) != 0 or int(match[2]) + 1 != int(match[3]) or int(match[3]) != received:
            return False
    return True


def _duration(value):
    try:
        result = float(value or 0)
        if not math.isfinite(result) or result < 0:
            raise ValueError("invalid_duration")
        return result
    except (TypeError, ValueError):
        raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材预期时长无效，请重新获取来源资料") from None


def _private_directory(cache_dir, key):
    parent = Path(cache_dir) if cache_dir is not None else DEFAULT_CACHE
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Callers choose the job/source cache, but no identity is ever used as a path.
    digest = hashlib.sha256(str(key).encode()).hexdigest()[:20]
    directory = Path(tempfile.mkdtemp(prefix=digest + "-", dir=parent))
    directory.chmod(0o700)
    return directory


def validate_local_media(path, source_id, expected_duration, cache_dir=None, force=False):
    """Read every packet and decode every frame, including for pre-existing files."""
    del force  # Deliberately never bypass the full check with a cached success flag.
    check_dependencies()
    auditor = _auditor()
    path = Path(path)
    expected = _duration(expected_duration)
    directory = _private_directory(cache_dir, str(source_id) + ":" + str(path))
    data = {"check_version": CHECK_VERSION, "source_id": str(source_id or ""),
            "expected_durations": [expected] if expected else [], "started_at_utc": auditor.stamp()}
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size == 0:
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材文件不完整，请重新获取完整原片")
        before = path.stat()
        file_hash = sha256_file(path)
        data["sha256"], data["file_bytes"] = file_hash, before.st_size
        structure = auditor.inspect_mp4(path)
        if structure is not None:
            data["mp4"] = structure
        code, info = auditor.probe(path, directory)
        data["probe"], data["probe_exit_code"] = info, code
        if "mp4" not in data:
            structure = auditor.inspect_mp4(path, info)
            if structure is not None:
                data["mp4"] = structure
        if info.get("format"):
            data["packets"] = auditor.read_media_records(path, directory)
            data["frames"] = auditor.read_media_records(path, directory, frames=True)
        status, reasons = auditor.classify(data, directory)
        data["status"], data["reasons"] = status, reasons
        if status == "unverified":
            raise MediaIntegrityError("MEDIA_CHECK_UNAVAILABLE", "素材检查未能完成，请稍后重试")
        if status == "confirmed_bad":
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材不完整或没有有效视频画面，请重新获取完整原片")
        if status != "verified_ok":
            raise MediaIntegrityError("MEDIA_INTEGRITY_REVIEW_REQUIRED", "素材的时长或音画存在异常，请核对完整原片")
        # The product admits actual MP4 video, not a renamed audio file or playlist.
        if not data.get("mp4", {}).get("ok"):
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材格式或文件结构异常，请重新获取完整原片")
        videos = [stream for stream in info.get("streams", []) if stream.get("codec_type") == "video"
                  and not stream.get("disposition", {}).get("attached_pic")]
        actual = auditor.number(data.get("playable_video_seconds"))
        if not videos or actual is None or actual <= 0:
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "素材没有完整可播放的视频画面")
        if expected and abs(actual - expected) > max(.5, min(2, expected * .01)):
            data["reasons"].append("source_duration_mismatch")
            raise MediaIntegrityError("MEDIA_INTEGRITY_REVIEW_REQUIRED", "实际视频时长与来源不一致，请重新获取完整原片")
        if _LOG_ERRORS.search(auditor.local_logs(directory)):
            raise MediaIntegrityError("MEDIA_INTEGRITY_REVIEW_REQUIRED", "素材解码存在异常，请核对完整原片")
        after = path.stat()
        if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "检查期间素材发生变化，请重新检查")
        video = videos[0]
        audio = next((stream for stream in info.get("streams", []) if stream.get("codec_type") == "audio"), {})
        data.setdefault("finished_at_utc", auditor.stamp())
        evidence = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        proof = {"schemaVersion": 1, "checkVersion": CHECK_VERSION, "status": "verified", "scope": "local",
                 "sourceId": str(source_id or ""), "vodFileId": "", "urlSha256": "", "sha256": file_hash,
                 "fileBytes": before.st_size, "expectedDuration": expected, "decodedDuration": actual,
                 "containerDuration": auditor.number(info.get("format", {}).get("duration")) or actual,
                 "videoFrames": sum(row["decoded_frames"] for row in data["video_coverage"]),
                 "width": int(video.get("width") or 0), "height": int(video.get("height") or 0),
                 "videoCodec": video.get("codec_name", ""), "audioCodec": audio.get("codec_name", ""),
                 "verifiedAt": data["finished_at_utc"], "evidenceSha256": hashlib.sha256(evidence.encode()).hexdigest()}
        data["proof"] = proof
        return proof
    except MediaIntegrityError as error:
        data.update(status="failed", error_code=error.code, safe_message=str(error))
        raise
    except (OSError, ValueError, subprocess.SubprocessError, json.JSONDecodeError):
        data.update(status="unverified", error_code="MEDIA_CHECK_UNAVAILABLE")
        raise MediaIntegrityError("MEDIA_CHECK_UNAVAILABLE", "素材检查未能完成，请稍后重试") from None
    finally:
        data.setdefault("finished_at_utc", auditor.stamp())
        auditor.atomic_json(directory / "verification.json", data)
        for log in directory.glob("*.log"):
            log.chmod(0o600)


def validate_vod_asset(asset, source_id, expected_duration, cache_dir=None, force=False):
    """Re-read the authoritative VOD playback object before admitting any asset."""
    check_dependencies()
    auditor = _auditor()
    file_id, url = str(asset.get("vodFileId") or ""), str(asset.get("vodURL") or "")
    if not file_id or len(file_id) > 128:
        raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "云端素材编号无效，请重新获取素材")
    safe_media_url(url)
    directory = _private_directory(cache_dir, file_id + ":" + url)
    partial = directory / "cloud.mp4.part"
    data = {"vodFileId": file_id, "urlSha256": hashlib.sha256(url.encode()).hexdigest(),
            "sourceId": str(source_id or ""), "checkVersion": CHECK_VERSION}
    try:
        try:
            transport = auditor.download(url, partial)
        except (OSError, ValueError, TimeoutError):
            raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "暂时无法完整读取云端素材，请稍后重试") from None
        data["transport"] = transport
        if "text/html" in str(transport.get("content_type", "")).lower():
            raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "云端暂未返回视频文件，请稍后重试")
        headers = {"Content-Length": str(transport["content_length"])} if transport.get("content_length") is not None else {}
        if transport.get("content_range"):
            headers["Content-Range"] = transport["content_range"]
        if not transport.get("complete") or not complete_http_object(transport["http_status"], headers, transport["bytes"]):
            raise MediaIntegrityError("MEDIA_DOWNLOAD_FAILED", "云端素材尚未完整读取，请稍后重试")
        proof = validate_local_media(partial, source_id, expected_duration, cache_dir=directory, force=force)
        if proof["sha256"] != transport["sha256"] or proof["fileBytes"] != transport["bytes"]:
            raise MediaIntegrityError("MEDIA_INTEGRITY_FAILED", "云端素材读取前后不一致，请重新检查")
        proof = {**proof, "scope": "vod", "vodFileId": file_id, "urlSha256": data["urlSha256"]}
        data["proof"] = proof
        return proof
    except MediaIntegrityError as error:
        data.update(error_code=error.code, safe_message=str(error))
        raise
    finally:
        auditor.atomic_json(directory / "cloud-verification.json", data)
        # Original source backups are managed by the worker. This extra cloud
        # round-trip must not accumulate a second full copy for every retry.
        if partial.exists():
            partial.unlink()
