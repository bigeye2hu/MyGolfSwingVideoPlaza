#!/usr/bin/env python3
"""Read-only, resumable full-object media audit. Never writes to the content service.

Downloads each inventory asset, checks HTTP completeness and MP4 boundaries, then
reads every packet and decodes every frame. Exit code zero alone is not evidence
of media integrity. Results and retained problem media are private local files.
"""
import argparse
import concurrent.futures
import datetime
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "full-media-audit-1"
CLASSIFICATION_VERSION = "v2"
HARD_MP4_REASONS = {"box_beyond_eof", "incomplete_extended_box_header", "invalid_box_size"}
REFERER = "https://www.mygolfai.com.cn/"
HARD_ERRORS = re.compile(r"partial file|invalid nal unit|error splitting|corrupt input packet|packet corrupt|invalid data found|error (?:while )?decoding|decoding error|input buffer exhausted|concealing .*errors|moov atom not found|invalid atom size|invalid.*(?:sample|chunk).*size", re.I)
TOOL_ERRORS = re.compile(r"decoder .*not found|could not find (?:a )?decoder|unsupported codec|unknown decoder|cannot allocate memory|out of memory|no space left|resource temporarily unavailable|permission denied|operation not permitted|input/output error|no such file or directory|error while loading shared libraries|library not loaded", re.I)


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def atomic_json(path, data):
    path = Path(path)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    temp.chmod(0o600)
    temp.replace(path)


def number(value):
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def public_media_url(url):
    """Only the VOD public domains in this inventory are allowed, including redirects."""
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ""
    if parsed.scheme not in {"https", "http"} or parsed.username or parsed.password:
        raise ValueError("invalid_playback_url")
    if not (host.endswith(".vod-qcloud.com") or host.endswith(".vod2.myqcloud.com")):
        raise ValueError("unsafe_or_non_vod_playback_url")
    addresses = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(row[4][0]).is_global for row in addresses):
        raise ValueError("non_public_playback_address")
    return url


class SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        public_media_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, path):
    public_media_url(url)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), SafeRedirect())
    request = urllib.request.Request(url, headers={"Referer": REFERER, "User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"})
    started = time.monotonic()
    with opener.open(request, timeout=75) as response:
        headers = {k.lower(): v for k, v in response.headers.items()}
        length = int(headers["content-length"]) if headers.get("content-length", "").isdigit() else None
        free = shutil.disk_usage(path.parent).free
        if length and length > free - 3 * 1024**3:
            raise OSError("insufficient_audit_disk_space")
        digest, md5 = hashlib.sha256(), hashlib.md5()
        size = 0
        with path.open("wb") as output:
            for chunk in iter(lambda: response.read(1024 * 1024), b""):
                output.write(chunk)
                digest.update(chunk)
                md5.update(chunk)
                size += len(chunk)
                if time.monotonic() - started > 900:
                    raise TimeoutError("full_download_deadline")
        path.chmod(0o600)
        complete = size > 0 and (length is None or size == length)
        content_range = headers.get("content-range", "")
        if response.status == 206:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range)
            complete = complete and bool(match and int(match[1]) == 0 and int(match[2]) + 1 == int(match[3]) == size)
        etag = headers.get("etag", "").strip('"')
        md5_matches = md5.hexdigest().lower() == etag.lower() if re.fullmatch(r"[0-9a-fA-F]{32}", etag) else None
        return {"http_status": response.status, "bytes": size, "content_length": length, "content_range": content_range,
                "complete": complete, "sha256": digest.hexdigest(), "md5": md5.hexdigest(), "etag": etag,
                "etag_md5_matches": md5_matches, "content_type": headers.get("content-type", ""),
                "last_modified": headers.get("last-modified", ""), "seconds": round(time.monotonic() - started, 3)}


def mp4_boxes(path):
    size, offset, boxes = path.stat().st_size, 0, []
    with path.open("rb") as handle:
        while offset + 8 <= size:
            handle.seek(offset)
            header = handle.read(8)
            declared, kind = struct.unpack(">I4s", header)
            header_size = 8
            if declared == 1:
                extension = handle.read(8)
                if len(extension) != 8:
                    return {"ok": False, "reason": "incomplete_extended_box_header", "offset": offset, "boxes": boxes}
                declared, header_size = struct.unpack(">Q", extension)[0], 16
            elif declared == 0:
                declared = size - offset
            box = {"type": kind.decode("ascii", "replace"), "offset": offset, "declared_size": declared}
            boxes.append(box)
            if declared < header_size:
                return {"ok": False, "reason": "invalid_box_size", "bad_box": box, "boxes": boxes}
            if offset + declared > size:
                return {"ok": False, "reason": "box_beyond_eof", "bad_box": box, "missing_bytes": offset + declared - size, "boxes": boxes}
            offset += declared
    return {"ok": offset == size, "reason": "" if offset == size else "trailing_incomplete_box_header", "boxes": boxes, "trailing_bytes": size - offset}


def probe(path, directory):
    command = ["ffprobe", "-v", "warning", "-protocol_whitelist", "file,pipe", "-show_entries",
               "stream=index,codec_type,codec_name,width,height,time_base,start_time,duration,nb_frames,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:format=format_name,start_time,duration,size,bit_rate", "-of", "json", str(path)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=120)
    (directory / "probe.log").write_text(result.stderr)
    data = json.loads(result.stdout) if result.stdout.strip().startswith("{") else {}
    return result.returncode, data


def read_media_records(path, directory, frames=False):
    name = "frames" if frames else "packets"
    command = ["ffprobe", "-threads", "2", "-v", "warning", "-protocol_whitelist", "file,pipe"]
    if frames:
        # FFprobe 4.x's compact writer can concatenate trailing frame fields
        # directly with SEI side data ("1.000000side_data_type=..."). Exclude
        # that nested section so a valid one-frame hold retains its duration.
        command += ["-show_frames", "-show_entries", "frame=media_type,stream_index,best_effort_timestamp_time,pts_time,duration_time,pkt_duration_time,nb_samples,sample_rate,decode_error_flags:side_data="]
    else:
        command += ["-show_packets", "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time,size,pos"]
    command += ["-of", "compact=p=0:nk=0", str(path)]
    summaries, timed_out = {}, threading.Event()
    with (directory / (name + ".log")).open("w") as errors:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors, text=True)
        def abort():
            timed_out.set()
            process.kill()
        timer = threading.Timer(900, abort)
        timer.start()
        try:
            for line in process.stdout:
                values = dict(item.split("=", 1) for item in line.strip().split("|") if "=" in item)
                if not values.get("stream_index", "").isdigit():
                    continue
                index = values["stream_index"]
                summary = summaries.setdefault(index, {"count": 0, "first_time": None, "last_time": None, "end_time": None,
                                                       "last_duration": None, "max_uncovered_gap": 0.0, "decode_error_frames": 0})
                summary["count"] += 1
                timestamp = number(values.get("best_effort_timestamp_time"))
                if timestamp is None:
                    timestamp = number(values.get("pts_time"))
                duration = number(values.get("duration_time"))
                if duration is None:
                    duration = number(values.get("pkt_duration_time"))
                if duration is None and number(values.get("nb_samples")) and number(values.get("sample_rate")):
                    duration = float(values["nb_samples"]) / float(values["sample_rate"])
                if number(values.get("decode_error_flags")):
                    summary["decode_error_frames"] += 1
                if timestamp is not None:
                    if summary["first_time"] is None or timestamp < summary["first_time"]:
                        summary["first_time"] = timestamp
                    previous_end = summary["end_time"]
                    if frames and previous_end is not None:
                        summary["max_uncovered_gap"] = max(summary["max_uncovered_gap"], timestamp - previous_end)
                    if summary["last_time"] is None or timestamp >= summary["last_time"]:
                        summary["last_time"], summary["last_duration"] = timestamp, duration
                    end = timestamp + max(duration or 0, 0)
                    summary["end_time"] = max(summary["end_time"] if summary["end_time"] is not None else end, end)
            code = process.wait()
        finally:
            timer.cancel()
            process.stdout.close()
            if process.poll() is None:
                process.kill()
                process.wait()
    return {"exit_code": code, "timed_out": timed_out.is_set(), "streams": summaries}


def decode_recheck(path, directory):
    command = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "warning", "-threads", "2", "-protocol_whitelist", "file,pipe",
               "-i", str(path), "-map", "0:V", "-map", "0:a?", "-threads", "2", "-max_error_rate", "0",
               "-abort_on", "empty_output+empty_output_stream", "-progress", "pipe:1", "-nostats", "-f", "null", "-"]
    with (directory / "recheck.log").open("w") as errors:
        try:
            result = subprocess.run(command, stdout=subprocess.PIPE, stderr=errors, text=True, timeout=900)
            last = {}
            for line in result.stdout.splitlines():
                if "=" in line:
                    key, value = line.split("=", 1)
                    last[key] = value
            return {"exit_code": result.returncode, "progress": last, "timed_out": False}
        except subprocess.TimeoutExpired:
            return {"timed_out": True}


def local_logs(directory, names=("probe.log", "packets.log", "frames.log")):
    return "\n".join((directory / name).read_text(errors="replace") for name in names if (directory / name).is_file())


def hard_mp4_damage(data):
    return (data.get("download", {}).get("complete") is not False and
            data.get("mp4", {}).get("ok") is False and
            data["mp4"].get("reason") in HARD_MP4_REASONS)


def inspect_mp4(path, info=None):
    """Recognize an MP4 from its header even when ffprobe cannot open its container."""
    with path.open("rb") as source:
        prefix = source.read(16)
    format_name = (info or {}).get("format", {}).get("format_name", "")
    if prefix[4:8] == b"ftyp" or any(kind in format_name.split(",") for kind in ("mov", "mp4")):
        return mp4_boxes(path)
    return None


def finish_classification(data, directory, status, reasons):
    """A secondary tool failure cannot erase damage already proven by primary evidence."""
    recheck = data.get("decode_recheck", {})
    if not recheck:
        return status, list(dict.fromkeys(reasons))
    recheck_code = number(recheck.get("exit_code"))
    tool_failure = recheck_code is not None and recheck_code < 0 or TOOL_ERRORS.search(local_logs(directory, ("recheck.log",)))
    reason = "recheck_timeout" if recheck.get("timed_out") else "recheck_tool_unavailable" if tool_failure else None
    if reason:
        reasons = [*reasons, reason]
        if status != "confirmed_bad":
            status = "unverified"
    return status, list(dict.fromkeys(reasons))


def classify(data, directory):
    reasons, info = [], data.get("probe", {})
    streams = info.get("streams", [])
    videos = [s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")]
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    logs = local_logs(directory)
    data["error_excerpt"] = "\n".join(line for line in logs.splitlines() if HARD_ERRORS.search(line) or TOOL_ERRORS.search(line))[:6000]
    packets_result, frames_result = data.get("packets", {}), data.get("frames", {})
    codes = [number(data.get("probe_exit_code")), number(packets_result.get("exit_code")), number(frames_result.get("exit_code"))]
    tool_failure = (data.get("probe_timed_out") or frames_result.get("timed_out") or packets_result.get("timed_out") or
                    any(code is not None and code < 0 for code in codes) or TOOL_ERRORS.search(logs))
    structural_damage = hard_mp4_damage(data)
    if structural_damage:
        reasons.append("truncated_mp4_structure")
    if tool_failure:
        reasons.append("decoder_or_tool_unavailable")
        return finish_classification(data, directory, "confirmed_bad" if structural_damage else "unverified", reasons)
    if not info.get("format"):
        if not info and data.get("probe_exit_code") is None:
            return finish_classification(data, directory, "confirmed_bad" if structural_damage else "unverified", [*reasons, "local_evidence_incomplete"])
        return finish_classification(data, directory, "confirmed_bad", [*reasons, "unreadable_media_container"])
    if not videos:
        return finish_classification(data, directory, "confirmed_bad", [*reasons, "no_video_stream"])
    if not packets_result or not frames_result:
        return finish_classification(data, directory, "confirmed_bad" if structural_damage else "unverified", [*reasons, "local_evidence_incomplete"])
    if data.get("mp4", {}).get("ok") is False and data["mp4"].get("reason") == "trailing_incomplete_box_header":
        reasons.append("trailing_incomplete_box_header")
    if HARD_ERRORS.search(logs):
        reasons.append("corrupt_media_data")
    coverage, video_ends = [], []
    for stream in videos:
        index = str(stream["index"])
        packets = packets_result.get("streams", {}).get(index, {})
        frames = frames_result.get("streams", {}).get(index, {})
        declared = number(stream.get("duration"))
        start = number(stream.get("start_time"))
        frame_start, end = number(frames.get("first_time")), number(frames.get("end_time"))
        if start is None:
            start = frame_start
        actual = max(0, end - start) if end is not None and start is not None else None
        if end is not None:
            video_ends.append(end)
        missing = declared - actual if declared is not None and actual is not None else None
        declared_frames = number(stream.get("nb_frames"))
        row = {"stream_index": int(index), "declared_duration": declared, "decoded_duration": actual,
               "decoded_end": end, "missing_seconds": missing, "declared_frames": declared_frames,
               "packets": packets.get("count", 0), "decoded_frames": frames.get("count", 0),
               "max_uncovered_gap": frames.get("max_uncovered_gap", 0)}
        coverage.append(row)
        if frames.get("count", 0) == 0:
            reasons.append("no_decodable_video_frames")
        elif frame_start is None or end is None or actual is None or actual <= 0 or number(frames.get("last_duration")) is None:
            reasons.append("insufficient_video_timing")
        if missing is not None and missing > max(1, min(2, (declared or 0) * .01)):
            reasons.append("video_duration_shortfall")
        if declared_frames and declared_frames - frames.get("count", 0) > max(3, declared_frames * .01):
            reasons.append("video_frame_count_shortfall")
        if frames.get("decode_error_frames", 0):
            reasons.append("decoded_frame_errors")
        if frames.get("max_uncovered_gap", 0) > 2:
            reasons.append("video_timestamp_gap")
    data["video_coverage"] = coverage
    data["playable_video_seconds"] = max((c["decoded_duration"] for c in coverage if c["decoded_duration"] is not None), default=None)
    audio_ends = [frames_result.get("streams", {}).get(str(s["index"]), {}).get("end_time") for s in audio]
    audio_ends = [number(x) for x in audio_ends if number(x) is not None]
    data["audio_end_seconds"] = max(audio_ends) if audio_ends else None
    if video_ends and audio_ends and abs(max(video_ends) - max(audio_ends)) > max(2, max(max(video_ends), max(audio_ends)) * .02):
        reasons.append("audio_video_tail_mismatch")
    declared_format = number(info.get("format", {}).get("duration"))
    expected = [number(x) for x in data.get("expected_durations", [])]
    if declared_format is not None and any(x is not None and x > 0 and abs(x - declared_format) > max(2, x * .02) for x in expected):
        reasons.append("catalog_duration_mismatch")
    if any(code is not None and code != 0 for code in codes):
        reasons.append("media_tool_reported_failure")
    hard = {"truncated_mp4_structure", "corrupt_media_data", "no_decodable_video_frames", "decoded_frame_errors"}
    status = "confirmed_bad" if hard.intersection(reasons) else "needs_review" if reasons else "verified_ok"
    return finish_classification(data, directory, status, reasons)


def audit_asset(asset, output, keep_problems=True, force=False):
    asset_id = asset["asset_id"]
    if not re.fullmatch(r"[a-f0-9]{24}", asset_id):
        raise ValueError("invalid_asset_id")
    directory = output / "assets" / asset_id
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    result_path = output / "results" / (asset_id + ".json")
    if result_path.exists() and not force:
        old = json.loads(result_path.read_text())
        if old.get("audit_version") == VERSION and old.get("status") not in {"unverified", "in_progress"}:
            return old
    result = {**asset, "audit_version": VERSION, "classification_version": CLASSIFICATION_VERSION, "started_at_utc": stamp(), "status": "in_progress", "reasons": []}
    atomic_json(result_path, result)
    path = directory / "media.mp4"
    try:
        try:
            public_media_url(asset.get("url", ""))
        except ValueError as e:
            result.update(status="invalid_url", reasons=[str(e)])
            return result
        failure = None
        for attempt in range(2):
            try:
                result["download"] = download(asset["url"], path)
                if not result["download"]["complete"]:
                    raise OSError("incomplete_http_object")
                failure = None
                break
            except (OSError, TimeoutError, urllib.error.URLError) as e:
                failure = str(e)
                if attempt == 0:
                    time.sleep(1)
        if failure:
            result.update(status="unverified", reasons=["download_not_verified"], error=failure)
            return result
        with path.open("rb") as first_bytes:
            prefix = first_bytes.read(64).lstrip().lower()
        if "text/html" in result["download"]["content_type"].lower() or prefix.startswith((b"<!doctype html", b"<html")):
            result.update(status="unverified", reasons=["unexpected_html_response"])
            return result
        structure = inspect_mp4(path)
        if structure is not None:
            result["mp4"] = structure
        code, info = probe(path, directory)
        result["probe"], result["probe_exit_code"] = info, code
        if "mp4" not in result:
            structure = inspect_mp4(path, info)
            if structure is not None:
                result["mp4"] = structure
        if not info.get("format"):
            status, reasons = classify(result, directory)
            result.update(status=status, reasons=reasons)
            return result
        result["packets"] = read_media_records(path, directory, frames=False)
        result["frames"] = read_media_records(path, directory, frames=True)
        status, reasons = classify(result, directory)
        result.update(status=status, reasons=reasons)
        if status in {"confirmed_bad", "needs_review"}:
            result["decode_recheck"] = decode_recheck(path, directory)
            status, reasons = classify(result, directory)
            result.update(status=status, reasons=reasons)
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError) as e:
        if isinstance(e, subprocess.TimeoutExpired):
            result["probe_timed_out"] = "probe" not in result
        reasons = ["audit_tool_or_io_failure"]
        if hard_mp4_damage(result):
            result.update(status="confirmed_bad", reasons=["truncated_mp4_structure", *reasons], error=str(e)[:600])
        else:
            result.update(status="unverified", reasons=reasons, error=str(e)[:600])
    finally:
        result["finished_at_utc"] = stamp()
        result["retained_media"] = str(path) if path.exists() and keep_problems and result["status"] in {"confirmed_bad", "needs_review"} else None
        atomic_json(result_path, result)
        if path.exists() and not result["retained_media"]:
            path.unlink()
    return result


def reclassify_results(output, asset_ids=None):
    """Reinterpret stored evidence only. Never invokes DNS, download, ffprobe or ffmpeg."""
    output = Path(output)
    results_directory = output / "results"
    if not results_directory.is_dir():
        raise ValueError("local_results_directory_required")
    paths = sorted(results_directory.glob("*.json"))
    stored = [(path, json.loads(path.read_text())) for path in paths]
    if any(result.get("status") == "in_progress" for _, result in stored):
        raise ValueError("scan_in_progress_reclassification_refused")
    progress_path = output / "progress.json"
    if progress_path.is_file():
        progress = json.loads(progress_path.read_text())
        if number(progress.get("completed")) is not None and number(progress.get("total")) is not None and float(progress["completed"]) < float(progress["total"]):
            raise ValueError("scan_not_finished_reclassification_refused")
    selected = set(asset_ids or [])
    if any(not re.fullmatch(r"[a-f0-9]{24}", value) for value in selected):
        raise ValueError("invalid_asset_id")
    if selected - {path.stem for path, _ in stored}:
        raise ValueError("selected_local_result_not_found")
    counts, changes, versions = {}, [], set()
    fields = ("status", "reasons", "error", "error_excerpt", "video_coverage", "playable_video_seconds", "audio_end_seconds", "finished_at_utc")
    for path, old in stored:
        if selected and path.stem not in selected:
            continue
        if not re.fullmatch(r"[a-f0-9]{24}", path.stem):
            raise ValueError("invalid_local_result_filename")
        data = json.loads(json.dumps(old))
        original = {key: old[key] for key in fields if key in old}
        original["audit_version"] = old.get("audit_version")
        original["classification_version"] = old.get("classification_version", "v1")
        data.setdefault("original_classification", original)
        directory = output / "assets" / path.stem
        media = directory / "media.mp4"
        if media.is_file() and "mp4" not in data:
            structure = inspect_mp4(media, data.get("probe"))
            if structure is not None:
                data["mp4"] = structure
        # A failed/partial fetch cannot turn a local partial file into a source defect.
        if data.get("download", {}).get("complete") is False:
            status, reasons = "unverified", list(dict.fromkeys([*old.get("reasons", []), "download_not_verified"]))
        elif old.get("status") == "invalid_url":
            status, reasons = "invalid_url", old.get("reasons", [])
        elif old.get("reasons") == ["unexpected_html_response"]:
            status, reasons = "unverified", ["unexpected_html_response"]
        elif data.get("probe") is not None or hard_mp4_damage(data):
            required_logs = ("probe.log", "packets.log", "frames.log") if data.get("probe", {}).get("format") else ("probe.log",)
            if not hard_mp4_damage(data) and any(not (directory / name).is_file() for name in required_logs):
                status, reasons = "unverified", ["local_evidence_incomplete"]
            else:
                for field in ("video_coverage", "playable_video_seconds", "audio_end_seconds", "error_excerpt"):
                    data.pop(field, None)
                status, reasons = classify(data, directory)
        else:
            status, reasons = "unverified", list(dict.fromkeys([*old.get("reasons", []), "local_evidence_incomplete"]))
        data.update(status=status, reasons=reasons, classification_version=CLASSIFICATION_VERSION, reclassified_at_utc=stamp())
        atomic_json(path, data)
        counts[status] = counts.get(status, 0) + 1
        versions.add(str(old.get("audit_version", "unknown")))
        if old.get("status") != status or old.get("reasons", []) != reasons:
            changes.append({"asset_id": path.stem, "before_status": old.get("status"), "after_status": status,
                            "before_reasons": old.get("reasons", []), "after_reasons": reasons})
    summary = {"classification_version": CLASSIFICATION_VERSION, "scan_versions": sorted(versions),
               "reclassified_at_utc": stamp(), "completed": sum(counts.values()), "counts": counts, "changes": changes,
               "network_requests": 0, "media_tools_invoked": 0}
    atomic_json(output / "reclassification-summary.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", type=Path, help="Required for a new scan; unused by --reclassify")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--asset-id", action="append")
    parser.add_argument("--reclassify", action="store_true", help="Only reinterpret completed local results and saved evidence; no network or media tools")
    args = parser.parse_args()
    os.umask(0o077)
    if args.reclassify:
        if args.force:
            parser.error("--force is only for scanning, not local reclassification")
        try:
            print(json.dumps(reclassify_results(args.output, args.asset_id), ensure_ascii=False), flush=True)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            parser.error(str(error))
        return
    if args.inventory is None:
        parser.error("--inventory is required unless --reclassify is selected")
    inventory = json.loads(args.inventory.read_text())
    args.output.mkdir(parents=True, exist_ok=True, mode=0o700)
    (args.output / "results").mkdir(exist_ok=True, mode=0o700)
    assets = [a for a in inventory["assets"] if not args.asset_id or a["asset_id"] in args.asset_id]
    started = stamp()
    counts, completed = {}, 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(4, args.workers))) as executor:
        jobs = [executor.submit(audit_asset, a, args.output, True, args.force) for a in assets]
        for job in concurrent.futures.as_completed(jobs):
            result = job.result()
            completed += 1
            counts[result["status"]] = counts.get(result["status"], 0) + 1
            progress = {"audit_version": VERSION, "started_at_utc": started, "updated_at_utc": stamp(),
                        "completed": completed, "total": len(assets), "counts": counts, "last_asset_id": result["asset_id"]}
            atomic_json(args.output / "progress.json", progress)
            print(json.dumps(progress), flush=True)
    print(json.dumps({"finished": True, "completed": completed, "counts": counts}), flush=True)


if __name__ == "__main__":
    main()
