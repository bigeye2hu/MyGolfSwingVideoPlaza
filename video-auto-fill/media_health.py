#!/usr/bin/env python3
"""Weekly full-media checks and guarded repairs. Run only on the trusted server.

Every current cloud object is read and decoded completely. Only a definite bad
object may be repaired or quarantined; transport/tool uncertainty is deferred.
Cloud targets, leases and repair transactions provide the authoritative fences.
"""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import signal
import tempfile
import threading
import time
import uuid
from zoneinfo import ZoneInfo

from workbench_worker import (DEFAULT_API, MEDIA_CHECK_VERSION, ImportFailure, Lease,
                              LeaseLost, Pipeline, WorkbenchClient, iso_time,
                              require_media_proof)

log = logging.getLogger("media-health")
LEASE_SECONDS = 900
LEASE_ERRORS = {"HEALTH_LEASE_LOST", "MEDIA_HEALTH_LEASE_EXPIRED", "MEDIA_HEALTH_LEASE_LOST", "MEDIA_TARGET_CHANGED"}


def weekly_key(now=None):
    local = (now or datetime.now(timezone.utc)).astimezone(ZoneInfo("Asia/Shanghai"))
    year, week, _ = local.isocalendar()
    return f"{year}-W{week:02d}"


def run_component(run_id):
    value = str(run_id)
    return value if re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value) else hashlib.sha256(value.encode()).hexdigest()


def safe_error(error):
    code = error.code if isinstance(error, ImportFailure) else "MEDIA_HEALTH_CHECK_FAILED"
    messages = {
        "MEDIA_INTEGRITY_FAILED": "素材不完整或没有有效画面",
        "MEDIA_INTEGRITY_REVIEW_REQUIRED": "素材时长或音画需要人工核对",
        "MEDIA_CHECK_UNAVAILABLE": "素材检查工具暂时不可用",
        "MEDIA_DOWNLOAD_FAILED": "素材暂时无法完整读取",
        "SOURCE_UNAVAILABLE": "暂时无法读取原作",
        "SOURCE_NOT_VIDEO": "来源作品没有可用视频画面",
        "SOURCE_IDENTITY_MISMATCH": "来源作品身份不一致，已停止恢复",
        "SOURCE_ID_REQUIRED": "缺少可信原作编号，无法自动恢复",
        "MEDIA_TARGET_CHANGED": "视频素材已变化，本次结果不再应用",
        "MEDIA_IDENTITY_CONFLICT": "视频素材已变化，本次结果不再应用",
        "MEDIA_PROOF_MISMATCH": "素材检查凭据与当前目标不一致",
        "UPLOAD_FAILED": "完整原片尚未保存到云端",
    }
    return {"code": code, "message": messages.get(code, "本次检查或恢复尚未完成，请稍后重试"),
            "retryable": getattr(error, "retryable", True)}


class HealthClient(WorkbenchClient):
    def call(self, action, **params):
        try:
            return super().call(action, **params)
        except ImportFailure as error:
            if error.code in LEASE_ERRORS:
                raise LeaseLost() from None
            raise

    def health(self, action, **params):
        return self.call("contentWorkbench" + action, **params)


class TargetLease:
    def __init__(self, client, run_id, target, interval=30):
        self.client, self.target = client, target
        self.params = {"runId": run_id, "targetId": target["targetId"], "leaseToken": target["leaseToken"]}
        self.interval, self.stop, self.lost = interval, threading.Event(), threading.Event()
        self.thread = None

    def __enter__(self):
        self.thread = threading.Thread(target=self._heartbeat, daemon=True)
        self.thread.start()
        return self

    def _heartbeat(self):
        while not self.stop.wait(self.interval):
            try:
                self.call("RenewMediaHealthTarget", leaseSeconds=LEASE_SECONDS)
            except Exception:
                self.lost.set()
                return

    def call(self, action, **params):
        if self.lost.is_set():
            raise LeaseLost()
        result = self.client.health(action, **self.params, **params)
        if self.lost.is_set():
            raise LeaseLost()
        return result

    def checkpoint(self, value):
        return self.call("RenewMediaHealthTarget", leaseSeconds=LEASE_SECONDS, checkpoint=value)

    def __exit__(self, *_):
        self.stop.set()
        if self.thread:
            self.thread.join(timeout=45)


class Journal:
    """Private restart receipts, always bound to a single server target identity."""
    def __init__(self, root):
        self.root = Path(root)
        if self.root.is_symlink():
            raise ImportFailure("MEDIA_CHECK_UNAVAILABLE", "检查记录目录异常，请联系负责人", False)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

    @staticmethod
    def binding(run_id, target):
        asset = target.get("asset") or {}
        return {"runId": run_id, "targetId": target["targetId"], "videoId": target["videoId"],
                "vodFileId": asset.get("vodFileId", ""),
                "urlSha256": hashlib.sha256(asset.get("vodURL", "").encode()).hexdigest(),
                "fingerprint": target.get("fingerprint", ""), "mediaRevision": target.get("mediaRevision", 0)}

    def path(self, run_id, target):
        key = json.dumps(self.binding(run_id, target), sort_keys=True)
        return self.root / run_component(run_id) / "targets" / (hashlib.sha256(key.encode()).hexdigest() + ".json")

    def read(self, run_id, target):
        path = self.path(run_id, target)
        if any(parent.is_symlink() for parent in [path.parent, path.parent.parent]):
            raise ImportFailure("MEDIA_CHECK_UNAVAILABLE", "检查记录目录异常，请联系负责人", False)
        if path.is_symlink():
            return {}
        try:
            data = json.loads(path.read_text())
            return data if data.get("binding") == self.binding(run_id, target) else {}
        except (OSError, ValueError, TypeError):
            return {}

    def write(self, run_id, target, data):
        path = self.path(run_id, target)
        saved = {**data, "binding": self.binding(run_id, target), "updatedAt": iso_time(datetime.now(timezone.utc).timestamp())}
        self._store(path, saved)
        return saved

    def summary(self, run_id, data):
        self._store(self.root / run_component(run_id) / "summary.json",
                    {**data, "updatedAt": iso_time(datetime.now(timezone.utc).timestamp())})

    def _store(self, path, data):
        if any(parent.is_symlink() for parent in [path.parent, path.parent.parent]):
            raise ImportFailure("MEDIA_CHECK_UNAVAILABLE", "检查记录目录异常，请联系负责人", False)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if path.is_symlink():
            raise ImportFailure("MEDIA_CHECK_UNAVAILABLE", "检查记录文件异常，请联系负责人", False)
        temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
        with temporary.open("x", encoding="utf-8") as handle:
            os.chmod(temporary, 0o600)
            json.dump(data, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.replace(path)


class HealthPipeline(Pipeline):
    def check_current(self, asset, source_id, duration, target_id):
        from utils.media_integrity import validate_vod_asset, MediaIntegrityError
        directory = self.receipt_dir / "health_checks"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        private = Path(tempfile.mkdtemp(prefix=hashlib.sha256(target_id.encode()).hexdigest()[:16] + "-", dir=directory))
        try:
            proof = validate_vod_asset(asset, source_id, duration, cache_dir=private, force=True)
            return require_media_proof(proof, "vod", source_id, duration, asset)
        except MediaIntegrityError as error:
            failure = self._integrity_error(error)
            if error.code == "MEDIA_INTEGRITY_FAILED":
                failure.failure_evidence = self.bad_evidence(private, asset, source_id, duration)
            raise failure from None

    @staticmethod
    def bad_evidence(directory, asset, source_id, expected_duration):
        """Recover the verifier's complete-transfer evidence, never infer it from exit alone."""
        clouds = list(Path(directory).rglob("cloud-verification.json"))
        checks = list(Path(directory).rglob("verification.json"))
        if len(clouds) != 1 or len(checks) != 1:
            return None
        try:
            cloud, check = json.loads(clouds[0].read_text()), json.loads(checks[0].read_text())
            transport = cloud["transport"]
            if not transport.get("complete") or transport.get("http_status") not in (200, 206):
                return None
            if not re.fullmatch(r"[a-f0-9]{64}", str(transport.get("sha256", ""))) or int(transport.get("bytes", 0)) <= 0:
                return None
            if check.get("error_code") != "MEDIA_INTEGRITY_FAILED" or not check.get("reasons"):
                return None
            reasons = check["reasons"]
            hard = {"truncated_mp4_structure", "corrupt_media_data", "no_decodable_video_frames",
                    "decoded_frame_errors", "no_video_stream", "unreadable_media_container"}
            if not hard.intersection(reasons) or {"decoder_or_tool_unavailable", "local_evidence_incomplete"}.intersection(reasons):
                return None
            if int(asset.get("fileBytes") or 0) <= 0 or int(asset["fileBytes"]) != int(transport["bytes"]):
                return None
            evidence = {"schemaVersion": 1, "checkVersion": MEDIA_CHECK_VERSION, "scope": "vod", "status": "confirmed_bad",
                        "sourceId": str(source_id or ""), "vodFileId": asset["vodFileId"],
                        "urlSha256": hashlib.sha256(asset["vodURL"].encode()).hexdigest(),
                        "sha256": transport["sha256"], "fileBytes": int(transport["bytes"]),
                        "transportComplete": True, "fullScanCompleted": True, "reasonCodes": check["reasons"],
                        "expectedDuration": float(expected_duration or 0),
                        "containerDuration": float(check.get("probe", {}).get("format", {}).get("duration") or 0),
                        "decodedDuration": float(check.get("playable_video_seconds") or 0),
                        "videoFrames": sum(int(row.get("decoded_frames") or 0) for row in check.get("video_coverage", [])),
                        "checkedAt": check.get("finished_at_utc"),
                        "evidenceSha256": hashlib.sha256(checks[0].read_bytes()).hexdigest()}
            return evidence
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def recover_uploaded_candidate(self, source_id, state, old_file_id):
        """Recover a received upload receipt if the process stopped before target checkpointing."""
        intent = state.get("uploadIntent") or {}
        path = self.receipt_dir / (self._source_key(source_id) + ".json")
        try:
            if path.is_symlink() or path.stat().st_mtime < float(intent["startedAt"]):
                return None
            receipt = json.loads(path.read_text())
            if (receipt.get("receiptState") != "uploaded_unverified" or str(receipt.get("sourceId")) != source_id
                    or not receipt.get("vodFileId") or receipt["vodFileId"] == old_file_id):
                return None
            return {"newVodFileId": receipt["vodFileId"], "localProof": state["localProof"]}
        except (OSError, ValueError, TypeError, KeyError):
            return None


class MediaHealthRunner:
    def __init__(self, client, pipeline, journal, stop=None):
        self.client, self.pipeline, self.journal = client, pipeline, journal
        self.stop = stop or threading.Event()

    def run(self, run_key=None):
        config = self.client.config()
        if config.get("mediaIntegrityCheckVersion") != MEDIA_CHECK_VERSION:
            raise ImportFailure("MEDIA_PROTOCOL_NOT_READY", "内容服务的素材校验协议尚未就绪，请稍后重试")
        started = self.client.health("StartMediaHealthRun", runKey=run_key or weekly_key())
        run_id = started.get("runId")
        if not run_id:
            raise ImportFailure("INVALID_HEALTH_RUN", "巡检服务未返回有效批次，请稍后重试")
        counts = {"verified": 0, "repaired": 0, "quarantined": 0, "unverified": 0, "lease_lost": 0}
        self._summary(run_id, counts, False, started.get("run"))
        while not self.stop.is_set():
            response = self.client.health("ClaimMediaHealthBatch", runId=run_id, limit=1, leaseSeconds=LEASE_SECONDS)
            targets = response.get("targets")
            if not isinstance(targets, list) or len(targets) > 1:
                raise ImportFailure("INVALID_HEALTH_TARGET", "巡检服务未返回有效目标，请稍后重试")
            if not targets:
                if response.get("done"):
                    return self._summary(run_id, counts, True, response.get("run"))
                raise ImportFailure("MEDIA_HEALTH_BUSY", "巡检目标正在由其他进程处理，将稍后继续")
            target = targets[0]
            if not all(target.get(key) for key in ("targetId", "videoId", "leaseToken")) or not (isinstance(target.get("asset"), dict) or target.get("mediaError")):
                raise ImportFailure("INVALID_HEALTH_TARGET", "巡检目标资料不完整，请稍后重试")
            with TargetLease(self.client, run_id, target) as lease:
                try:
                    result = self.process(run_id, target, lease)
                    counts[result] += 1
                    log.info("巡检目标已处理 video=%s result=%s", target["videoId"], result)
                except LeaseLost:
                    counts["lease_lost"] += 1
                    log.warning("巡检租约已失效，等待当前处理者继续 video=%s", target["videoId"])
            self._summary(run_id, counts, False, response.get("run"))
        return self._summary(run_id, counts, False)

    def _summary(self, run_id, counts, complete, run=None):
        result = {"runId": run_id, "complete": complete, "processedThisInvocation": counts, "run": run}
        try:
            self.journal.summary(run_id, result)
        except (OSError, ImportFailure):
            log.warning("巡检本地汇总暂未写入，云端进度仍可查询 run=%s", run_id)
        return result

    def _inspect_current(self, run_id, target, lease, state):
        source_id = str(target.get("sourceId") or "")
        duration = float(target.get("expectedDuration") or 0)
        try:
            if not isinstance(target.get("asset"), dict):
                raise ImportFailure("MEDIA_CHECK_UNAVAILABLE", "暂时无法读取权威素材资料")
            proof = self.pipeline.check_current(target["asset"], source_id, duration, target["targetId"])
            require_media_proof(proof, "vod", source_id, duration, target["asset"])
            acknowledged = lease.call("ReportMediaHealthTarget", result="verified", proof=proof)
            result = "unverified" if acknowledged.get("target", {}).get("outcome") == "unverified" else "verified"
            self._record_terminal(run_id, target, {**state, "result": result, "proof": proof})
            return result, state
        except LeaseLost:
            raise
        except Exception as error:
            evidence = getattr(error, "failure_evidence", None)
            if not isinstance(error, ImportFailure) or error.code != "MEDIA_INTEGRITY_FAILED" or not evidence:
                lease.call("ReportMediaHealthTarget", result="unverified", error=safe_error(error))
                self._record_terminal(run_id, target, {**state, "result": "unverified", "error": safe_error(error)})
                return "unverified", state
            acknowledged = lease.call("ReportMediaHealthTarget", result="confirmed_bad", failureEvidence=evidence, error=safe_error(error))
            if acknowledged.get("target", {}).get("outcome") == "unverified":
                self._record_terminal(run_id, target, {**state, "result": "unverified", "error": safe_error(ImportFailure("MEDIA_TARGET_CHANGED", "素材已变化", False))})
                return "unverified", state
            state = {**state, "failureEvidence": evidence, "result": "confirmed_bad"}
            try:
                state = self.journal.write(run_id, target, state)
            except (OSError, ImportFailure):
                log.warning("损坏证据已保存到云端，本地记录暂未写入，继续安全处理 video=%s", target["videoId"])
            return None, state

    def _record_terminal(self, run_id, target, state):
        try:
            self.journal.write(run_id, target, state)
        except (OSError, ImportFailure):
            log.warning("云端结果已确认，本地报告暂未写入 video=%s", target["videoId"])

    def process(self, run_id, target, lease):
        state = self.journal.read(run_id, target)
        source_id = str(target.get("sourceId") or "")
        # A reclaimed target's server evidence is already fenced to this exact old asset.
        if target.get("outcome") != "confirmed_bad":
            terminal, state = self._inspect_current(run_id, target, lease, state)
            if terminal:
                return terminal
        try:
            if target.get("sourceTrusted") is not True or not re.fullmatch(r"\d{5,40}", source_id):
                raise ImportFailure("SOURCE_ID_REQUIRED", "缺少可信原作编号，无法自动恢复", False)
            source = self.pipeline.video(f"https://www.douyin.com/video/{source_id}")
            if str(source.get("aweme_id")) != source_id:
                raise ImportFailure("SOURCE_IDENTITY_MISMATCH", "来源身份不一致", False)
            expected = float(source.get("duration") or 0)
            if not math.isfinite(expected) or expected <= 0:
                raise ImportFailure("SOURCE_NOT_VIDEO", "原作没有有效视频时长", False)
            source_evidence = {"platform": "douyin", "requestedSourceId": source_id, "actualSourceId": source_id,
                               "expectedDuration": expected, "checkedAt": iso_time(datetime.now(timezone.utc).timestamp())}
            checkpoint = target.get("checkpoint") or {}
            candidate = state.get("candidate") or checkpoint.get("candidate")
            old_source = state.get("sourceEvidence") or checkpoint.get("sourceEvidence") or {}
            if old_source.get("actualSourceId") != source_id or old_source.get("expectedDuration") != expected:
                candidate = None
                state.pop("uploadIntent", None)
                state.pop("localProof", None)
            with self.pipeline.media_lock(source_id):
                if not candidate and state.get("uploadIntent") and state.get("localProof"):
                    candidate = self.pipeline.recover_uploaded_candidate(source_id, state, (target.get("asset") or {}).get("vodFileId"))
                if not candidate:
                    path = self.pipeline.download(source)
                    local_proof = self.pipeline.validate_local_media(path, source_id, expected)
                    local_proof = require_media_proof(local_proof, "local", source_id, expected)
                    state = self.journal.write(run_id, target, {**state, "localProof": local_proof,
                                              "sourceEvidence": source_evidence, "uploadIntent": {"startedAt": time.time()}})
                    # Upload occurs only after the complete source has been independently admitted.
                    asset = self.pipeline.upload(path, source_id)
                    candidate = {"newVodFileId": asset["vodFileId"], "localProof": local_proof}
                    state = self.journal.write(run_id, target, {**state, "candidate": candidate, "sourceEvidence": source_evidence})
                else:
                    require_media_proof(candidate.get("localProof"), "local", source_id, expected)
                lease.checkpoint({"candidate": candidate, "sourceEvidence": source_evidence})
                prepared = lease.call("PrepareHealthRepair", newVodFileId=candidate["newVodFileId"],
                                      localProof=candidate["localProof"], sourceEvidence=source_evidence)
                repair_task = prepared.get("task") or {}
                repair_id = prepared.get("taskId") or repair_task.get("taskId")
                repair_token = prepared.get("leaseToken") or repair_task.get("leaseToken")
                if not repair_id or not repair_token:
                    raise ImportFailure("INVALID_REPAIR_TASK", "恢复服务未返回有效的处理凭据")
                with Lease(self.client, repair_id, repair_token, LEASE_SECONDS) as repair:
                    try:
                        resolved = repair.resolve_media()
                        asset = resolved.get("asset") or {}
                        if asset.get("vodFileId") != candidate["newVodFileId"] or str(asset.get("sourceId")) != source_id:
                            raise ImportFailure("MEDIA_PROOF_MISMATCH", "恢复素材与原视频不一致", False)
                        new_proof = self.pipeline.validate_vod_asset(asset, source_id, expected)
                        new_proof = require_media_proof(new_proof, "vod", source_id, expected, asset)
                        if any(new_proof.get(key) != candidate["localProof"].get(key) for key in ("sha256", "fileBytes")):
                            raise ImportFailure("MEDIA_PROOF_MISMATCH", "云端原片与已验证的来源文件不一致", False)
                        lease.checkpoint({"candidate": candidate, "sourceEvidence": source_evidence})
                        confirmed = repair.update(status="completed", stage="media_verified",
                                                  checkpoint={"mediaIntegrity": new_proof, "verifiedAsset": asset})
                    except LeaseLost:
                        raise
                    except Exception as error:
                        try:
                            repair.update(status="failed", stage="failed", error=safe_error(error))
                        except ImportFailure:
                            pass
                        raise
                    registered = confirmed.get("video") or {}
                    if not (confirmed.get("success") and confirmed.get("task", {}).get("status") == "completed"
                            and registered.get("videoId") == target["videoId"] and registered.get("vodFileId") == asset["vodFileId"]
                            and registered.get("vodURL") == asset.get("vodURL")):
                        raise ImportFailure("MEDIA_REPAIR_UNCONFIRMED", "恢复结果尚未确认，已保留原片等待检查")
                try:
                    self.pipeline.cleanup_uploaded_video(source_id, local_proof=candidate["localProof"], vod_proof=new_proof,
                                                         source=source, task_id=repair_id)
                except Exception:
                    log.warning("恢复已保存到云端，原片归档暂未完成，保留本地文件 video=%s", target["videoId"])
                self._record_terminal(run_id, target, {**state, "result": "repaired", "repairTaskId": repair_id, "proof": new_proof})
                return "repaired"
        except LeaseLost:
            raise
        except Exception as error:
            safe = safe_error(error)
            # The current object was proven bad before recovery began. A source outage
            # cannot erase that evidence or keep a broken public object on display.
            lease.call("QuarantineMediaHealthTarget", reason=safe["code"] + ": " + safe["message"] + "；旧素材已确认损坏，等待重试恢复")
            self._record_terminal(run_id, target, {**state, "result": "quarantined", "error": safe})
            return "quarantined"


def main(argv=None):
    parser = argparse.ArgumentParser(description="挥呗每周媒体完整性巡检与安全恢复")
    parser.add_argument("--run-key", help="批次周编号；默认使用北京时间所在ISO周")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    if args.run_key and not re.fullmatch(r"\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])", args.run_key):
        parser.error("批次编号应为 YYYY-Www")
    import config
    directory = Path(config.DATA_DIR) / "media_health"
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock_path = directory / "weekly.lock"
    if directory.is_symlink() or lock_path.is_symlink():
        log.error("巡检记录路径异常，请联系负责人")
        return 1
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.info("已有媒体巡检正在运行，本次无需重复启动")
            return 0
        stop = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        signal.signal(signal.SIGINT, lambda *_: stop.set())
        try:
            pipeline = HealthPipeline()
            client = HealthClient(os.environ.get("CONTENT_WORKBENCH_API_URL", DEFAULT_API),
                                  os.environ.get("CONTENT_WORKBENCH_WORKER_KEY", ""))
            result = MediaHealthRunner(client, pipeline, Journal(directory / "runs"), stop).run(args.run_key)
            latest = directory / ("last-run." + uuid.uuid4().hex + ".tmp")
            latest.write_text(json.dumps(result, ensure_ascii=False, indent=2)); latest.chmod(0o600)
            latest.replace(directory / "last-run.json")
            log.info("媒体巡检本轮结束 run=%s complete=%s counts=%s", result["runId"], result["complete"], result["processedThisInvocation"])
            return 0 if result["complete"] else 1
        except Exception as error:
            failure = safe_error(error)
            log.error("媒体巡检暂未完成 code=%s message=%s", failure["code"], failure["message"])
            return 1


if __name__ == "__main__":
    raise SystemExit(main())
