'use strict';

const crypto=require('crypto');
const COLLECTIONS={RUNS:'plaza_media_health_runs',TARGETS:'plaza_media_health_targets'};
const CHECK_VERSION='media-integrity-v1';
const DURATION_POLICY_VERSION='legacy-integer-floor-v1';
const TERMINAL=new Set(['verified','repaired','quarantined','unverified']);
const HARD_FAILURES=new Set(['truncated_mp4_structure','corrupt_media_data','no_decodable_video_frames','decoded_frame_errors','no_video_stream','unreadable_media_container']);
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const clean=(value,max=200)=>typeof value==='string'?value.trim().slice(0,max):'';
const first=result=>Array.isArray(result?.data)?result.data[0]:result?.data;
const plain=row=>{const {_id,...data}=row;return data;};
const fail=(code,message)=>Object.assign(new Error(message),{code});
const source=video=>String(video.sourceAwemeId||video.sourceVideoId||'');
function recoverySource(video) {
    const platform=clean(video.sourcePlatform,40).toLowerCase(),numeric=/^\d{5,40}$/.test(source(video));
    const trusted=numeric&&(!platform||platform==='douyin')&&!!video.sourceAwemeId||numeric&&platform==='douyin';
    return {sourcePlatform:platform||((video.sourceAwemeId&&numeric)?'douyin':''),sourceTrusted:!!trusted};
}
const fingerprint=video=>hash(JSON.stringify([video.videoId,source(video),String(video.vodFileId||''),hash(clean(video.vodURL,3000)),Number(video.mediaRevision)||0]));
const hex=value=>/^[a-f0-9]{64}$/.test(value||'');
const finite=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));

function durationExpectation(video,asset) {
    const precise=Number(video.mediaExpectedDuration),catalog=Number(video.duration),authoritative=Number(asset?.duration);
    if(Number.isFinite(precise)&&precise>0)return {expectedDuration:precise,durationProvenance:{kind:'media_expected_duration'}};
    if(Number.isFinite(catalog)&&catalog>0) {
        if(Number.isInteger(catalog)&&Number.isFinite(authoritative)&&authoritative>=catalog&&authoritative<catalog+1)
            return {expectedDuration:authoritative,durationProvenance:{kind:'legacy_integer_floor',policyVersion:DURATION_POLICY_VERSION,catalogDuration:catalog,authoritativeDuration:authoritative}};
        return {expectedDuration:catalog,durationProvenance:{kind:'legacy_catalog_duration'}};
    }
    return {expectedDuration:Number.isFinite(authoritative)&&authoritative>0?authoritative:0,durationProvenance:{kind:'vod_duration_fallback'}};
}

function weekKey(at) {
    const date=new Date(at+8*3600000);date.setUTCHours(0,0,0,0);
    date.setUTCDate(date.getUTCDate()+4-(date.getUTCDay()||7));
    const start=new Date(Date.UTC(date.getUTCFullYear(),0,1));
    return `${date.getUTCFullYear()}-W${String(Math.ceil((((date-start)/86400000)+1)/7)).padStart(2,'0')}`;
}
function nextScheduledAt(at) {
    // Every Monday 03:00 Asia/Shanghai == Sunday 19:00 UTC.
    const date=new Date(at);date.setUTCHours(19,0,0,0);
    date.setUTCDate(date.getUTCDate()+((7-date.getUTCDay())%7));
    if(+date<=at)date.setUTCDate(date.getUTCDate()+7);
    return date.toISOString();
}

function createMediaHealthService(db,{now=Date.now,mediaInfo,validateProof,prepareRepairIn,applyVerifiedIn,audit}={}) {
    let initialization;
    async function ensureCollections() {
        if(!initialization)initialization=(async()=>{
            if(db.createCollection)for(const name of Object.values(COLLECTIONS))try{await db.createCollection(name);}catch(error){if(!/exist/i.test(error.code||error.message||''))throw error;}
        })().catch(error=>{initialization=null;throw error;});
        return initialization;
    }
    async function optional(ref){try{return first(await ref.get());}catch(error){if(['DATABASE_DOCUMENT_NOT_EXIST','DOCUMENT_NOT_FOUND'].includes(error.code))return null;throw error;}}
    async function scan(table,filter={},storage=db) {
        const rows=[];let cursor='';
        for(;;){
            const result=await storage.collection(table).where({...filter,...(cursor?{_id:db.command.gt(cursor)}:{})}).orderBy('_id','asc').limit(100).get();
            if(!Array.isArray(result.data))throw fail('READ_FAILED','健康检查记录暂时无法读取');
            rows.push(...result.data);if(result.data.length<100)return rows;
            const next=result.data.at(-1)._id;if(!next||next===cursor)throw fail('READ_FAILED','健康检查分页读取失败');cursor=next;
        }
    }
    function lease(target,params) {
        if(!target||target.runId!==params.runId||target.status!=='processing'||!params.leaseToken||
            target.leaseHash!==hash(params.leaseToken)||Number(target.leaseExpiresAt)<=now())throw fail('LEASE_EXPIRED','健康检查任务已由其他进程接手');
    }
    function sameMedia(video,target,{revision=false}={}) {
        return !!video&&video.videoId===target.videoId&&fingerprint(video)===target.fingerprint&&
            video.vodFileId===target.vodFileId&&clean(video.vodURL,3000)===target.originalVodURL&&
            (!revision||(Number(video.revision)||0)===target.revision);
    }
    function safeTarget(target) {
        return {targetId:target.targetId,videoId:target.videoId,title:target.title||'',sourceId:target.sourceId,sourcePlatform:target.sourcePlatform||'',
            status:target.status,outcome:target.outcome||'pending',safeMessage:target.safeMessage||'',checkedAt:target.checkedAt||null,
            repairedAt:target.repairedAt||null,quarantinedAt:target.quarantinedAt||null};
    }
    function totals(targets) {
        const count={discovered:targets.length,verified:0,confirmedBad:0,repaired:0,quarantined:0,unverified:0,pending:0};
        for(const target of targets){if(target.badEvidence)count.confirmedBad++;if(['verified','repaired','quarantined','unverified'].includes(target.outcome))count[target.outcome]++;else count.pending++;}
        return count;
    }
    async function summary(run,storage=db) {
        return {runId:run.runId,runKey:run.runKey,status:run.status,startedAt:run.startedAt,completedAt:run.completedAt||null,
            scanComplete:!!run.scanExhausted,totals:totals(await scan(COLLECTIONS.TARGETS,{runId:run.runId},storage))};
    }
    async function finalizeRun(tx,runId) {
        const ref=tx.collection(COLLECTIONS.RUNS).doc(runId),run=await optional(ref);
        if(!run)return;
        const targets=await scan(COLLECTIONS.TARGETS,{runId},tx);
        if(run.scanExhausted&&targets.every(target=>TERMINAL.has(target.outcome)))await ref.set({...plain(run),status:'completed',completedAt:run.completedAt||now(),updatedAt:now()});
    }
    async function start(params) {
        const key=params.runKey===undefined?weekKey(now()):clean(params.runKey,20);
        if(!/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(key))throw fail('INVALID_RUN_KEY','每周检查编号无效');
        const runId=`health_${key}`;
        const run=await db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.RUNS).doc(runId),existing=await optional(ref);if(existing)return existing;
            const created={runId,runKey:key,status:'running',cursor:'',scanExhausted:false,startedAt:now(),updatedAt:now(),createdBy:clean(params.workerId)||'media_health_worker'};
            await ref.set(created);return created;
        });
        return {success:true,runId,run:await summary(run)};
    }
    async function authority(target) {
        if(!target.vodFileId||typeof mediaInfo!=='function')throw fail('MEDIA_CHECK_UNAVAILABLE','这条内容暂时缺少可检查的云点播素材');
        let result;try{result=await mediaInfo({fileId:target.vodFileId});}catch(_){throw fail('MEDIA_CHECK_UNAVAILABLE','暂时无法取得云端素材资料');}
        if(!result||result.success===false)throw fail('MEDIA_CHECK_UNAVAILABLE','暂时无法取得云端素材资料');
        const data=result.mediaInfo||result.info||result,url=clean(data.originalVodURL||data.vodURL||data.mediaUrl||data.url,3000);
        let parsed;try{parsed=new URL(url);}catch(_){throw fail('MEDIA_CHECK_UNAVAILABLE','云端素材地址暂不可用');}
        if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.port||!['.vod-qcloud.com','.vod2.myqcloud.com'].some(suffix=>parsed.hostname.endsWith(suffix)))throw fail('MEDIA_CHECK_UNAVAILABLE','云端素材地址不属于可检查的点播服务');
        return {vodFileId:target.vodFileId,vodURL:url,coverURL:clean(data.coverURL||data.coverUrl,3000),duration:Math.max(0,Number(data.duration)||0),
            fileBytes:Number.isSafeInteger(Number(data.size))&&Number(data.size)>0?Number(data.size):0,resolution:clean(data.resolution,50)};
    }
    async function claim(params) {
        const limit=Math.max(1,Math.min(5,Math.floor(Number(params.limit)||1))),result=[];
        for(let slot=0;slot<limit;slot++) {
            const claimed=await db.runTransaction(async tx=>{
                const ref=tx.collection(COLLECTIONS.RUNS).doc(params.runId),run=await optional(ref);
                if(!run)throw fail('MEDIA_HEALTH_RUN_NOT_FOUND','健康检查批次不存在');
                if(run.status==='completed')return null;
                let targets=await scan(COLLECTIONS.TARGETS,{runId:run.runId},tx);
                let next=targets.find(target=>target.status==='queued'||target.status==='processing'&&target.leaseExpiresAt<=now());
                if(!next&&!run.scanExhausted) {
                    const page=await tx.collection('plaza_videos').where(run.cursor?{_id:db.command.gt(run.cursor)}:{}).orderBy('_id','asc').limit(20).get();
                    if(!Array.isArray(page.data))throw fail('READ_FAILED','视频目标分页读取失败');
                    for(const video of page.data) {
                        const targetId=`health_target_${hash(`${run.runId}:${video._id}`).slice(0,40)}`;
                        const target={targetId,runId:run.runId,videoId:video.videoId,videoDocumentId:video._id,title:clean(video.title,500),sourceId:source(video),...recoverySource(video),
                            vodFileId:String(video.vodFileId||''),originalVodURL:clean(video.vodURL,3000),fingerprint:fingerprint(video),revision:Number(video.revision)||0,
                            mediaRevision:Number(video.mediaRevision)||0,expectedDuration:Math.max(0,Number(video.mediaExpectedDuration??video.duration)||0),
                            status:'queued',outcome:'pending',attempts:0,checkpoint:{},createdAt:now(),updatedAt:now()};
                        await tx.collection(COLLECTIONS.TARGETS).doc(targetId).set(target);targets.push(target);if(!next)next=target;
                    }
                    const updated={...plain(run),cursor:page.data.at(-1)?._id||run.cursor,scanExhausted:page.data.length<20,updatedAt:now()};
                    await ref.set(updated);
                }
                if(!next){await finalizeRun(tx,run.runId);return null;}
                const token=crypto.randomBytes(32).toString('hex'),seconds=Math.max(60,Math.min(900,Number(params.leaseSeconds)||900));
                const saved={...plain(next),status:'processing',leaseHash:hash(token),leaseExpiresAt:now()+seconds*1000,
                    workerId:clean(params.workerId)||'media_health_worker',attempts:(next.attempts||0)+1,updatedAt:now()};
                await tx.collection(COLLECTIONS.TARGETS).doc(next.targetId).set(saved);
                return {target:saved,leaseToken:token};
            });
            if(!claimed)break;
            let asset=null,mediaError=null;
            try {
                asset=await authority(claimed.target);
                if(asset.vodURL!==claimed.target.originalVodURL) {
                    asset=null;mediaError={code:'MEDIA_POINTER_MISMATCH',message:'播放资料不一致，需要负责人核对；本次未下架'};
                }
            }catch(error){mediaError={code:'MEDIA_CHECK_UNAVAILABLE',message:'暂时无法读取素材资料，本次不会自动下架'};}
            const target=await db.runTransaction(async tx=>{
                const ref=tx.collection(COLLECTIONS.TARGETS).doc(claimed.target.targetId),current=await optional(ref);lease(current,{...params,leaseToken:claimed.leaseToken});
                const video=await optional(tx.collection('plaza_videos').doc(current.videoDocumentId));
                if(!sameMedia(video,current)) {
                    await ref.set({...plain(current),status:'completed',outcome:'unverified',safeMessage:'素材已更新，留待下一轮检查',checkedAt:now(),leaseExpiresAt:0,updatedAt:now()});
                    await finalizeRun(tx,current.runId);return null;
                }
                // A new lease may retain definite bad evidence for the exact same
                // media, but must base future CAS writes on today's editorial row.
                const saved={...plain(current),revision:Number(video.revision)||0,title:clean(video.title,500),...recoverySource(video),asset,
                    ...durationExpectation(video,asset),mediaErrorCode:mediaError?.code||'',updatedAt:now()};
                await ref.set(saved);return saved;
            });
            if(target)result.push({targetId:target.targetId,videoId:target.videoId,sourceId:target.sourceId,sourcePlatform:target.sourcePlatform,sourceTrusted:target.sourceTrusted,expectedDuration:target.expectedDuration,
                revision:target.revision,mediaRevision:target.mediaRevision,fingerprint:target.fingerprint,asset,mediaError,durationProvenance:target.durationProvenance,
                checkpoint:target.checkpoint||{},outcome:target.outcome,leaseToken:claimed.leaseToken,leaseExpiresAt:target.leaseExpiresAt});
        }
        const run=await optional(db.collection(COLLECTIONS.RUNS).doc(params.runId));
        return {success:true,targets:result,done:run.status==='completed',run:await summary(run)};
    }
    function validateSourceEvidence(value,target) {
        if(target.sourceTrusted!==true||target.sourcePlatform!=='douyin'||!value||value.platform!=='douyin'||!/^\d{5,40}$/.test(target.sourceId)||value.requestedSourceId!==target.sourceId||value.actualSourceId!==target.sourceId||
            !finite(value.expectedDuration)||value.expectedDuration<=0||!iso(value.checkedAt))throw fail('MEDIA_IDENTITY_MISMATCH','重新获取的来源身份或时长不能确认');
        return {platform:'douyin',requestedSourceId:target.sourceId,actualSourceId:target.sourceId,expectedDuration:value.expectedDuration,checkedAt:value.checkedAt};
    }
    function candidateProof(proof,target,evidence) {
        if(!proof||proof.scope!=='local'||proof.sourceId!==target.sourceId||proof.vodFileId!==''||proof.urlSha256!==''||!hex(proof.sha256)||!hex(proof.evidenceSha256)||
            !Number.isSafeInteger(proof.fileBytes)||proof.fileBytes<=0||proof.expectedDuration!==evidence.expectedDuration)throw fail('MEDIA_INTEGRITY_REQUIRED','完整原片尚未通过上传前的全片检查');
        validateProof({...proof,scope:'vod',vodFileId:'candidate',urlSha256:hash('candidate')},{sourceId:target.sourceId,vodFileId:'candidate',urlSha256:hash('candidate'),expectedDuration:evidence.expectedDuration});
        return Object.fromEntries(['schemaVersion','checkVersion','status','scope','sourceId','vodFileId','urlSha256','sha256','fileBytes','expectedDuration','decodedDuration','containerDuration','videoFrames','width','height','videoCodec','audioCodec','verifiedAt','evidenceSha256'].map(key=>[key,proof[key]??'']));
    }
    function updateCheckpoint(current,value) {
        if(!value||typeof value!=='object')return current.checkpoint||{};
        const checkpoint={...(current.checkpoint||{})};
        if(value.sourceEvidence)checkpoint.sourceEvidence=validateSourceEvidence(value.sourceEvidence,current);
        if(value.candidate) {
            const evidence=checkpoint.sourceEvidence;
            if(!evidence)throw fail('MEDIA_IDENTITY_MISMATCH','请先确认完整原片来源');
            const fileId=clean(value.candidate.newVodFileId);
            if(!fileId||fileId===current.vodFileId)throw fail('MEDIA_IDENTITY_MISMATCH','修复需要不同的完整素材编号');
            checkpoint.candidate={newVodFileId:fileId,localProof:candidateProof(value.candidate.localProof,current,evidence)};
        }
        return checkpoint;
    }
    async function renew(params) {
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TARGETS).doc(params.targetId),current=await optional(ref);lease(current,params);
            const saved={...plain(current),checkpoint:updateCheckpoint(current,params.checkpoint),leaseExpiresAt:now()+Math.max(60,Math.min(900,Number(params.leaseSeconds)||900))*1000,updatedAt:now()};
            await ref.set(saved);return {success:true,leaseExpiresAt:saved.leaseExpiresAt,checkpoint:saved.checkpoint};
        });
    }
    function verified(proof,target) {
        if(!target.asset||typeof validateProof!=='function')throw fail('MEDIA_CHECK_UNAVAILABLE','尚未绑定可检查的权威素材');
        if(target.asset.vodURL!==target.originalVodURL)throw fail('MEDIA_POINTER_MISMATCH','播放资料不一致，需要负责人核对');
        return validateProof(proof,{sourceId:target.sourceId,vodFileId:target.asset.vodFileId,urlSha256:hash(target.asset.vodURL),expectedDuration:target.expectedDuration,expectedFileBytes:target.asset.fileBytes});
    }
    function badProof(value,target) {
        if(!target.asset||target.asset.vodURL!==target.originalVodURL||target.asset.fileBytes<=0||!value||value.schemaVersion!==1||value.checkVersion!==CHECK_VERSION||value.status!=='confirmed_bad'||value.scope!=='vod'||
            value.sourceId!==target.sourceId||value.vodFileId!==target.asset.vodFileId||value.urlSha256!==hash(target.asset.vodURL)||
            !hex(value.sha256)||!hex(value.evidenceSha256)||value.fileBytes!==target.asset.fileBytes||value.transportComplete!==true||value.fullScanCompleted!==true||
            value.expectedDuration!==target.expectedDuration||!finite(value.containerDuration)||!finite(value.decodedDuration)||!Number.isSafeInteger(value.videoFrames)||value.videoFrames<0||!iso(value.checkedAt)||
            !Array.isArray(value.reasonCodes)||!value.reasonCodes.some(reason=>HARD_FAILURES.has(reason))||
            value.reasonCodes.some(reason=>typeof reason!=='string'||!/^\w{1,80}$/.test(reason)||['decoder_or_tool_unavailable','local_evidence_incomplete'].includes(reason)))throw fail('MEDIA_BAD_EVIDENCE_REQUIRED','尚无完整下载和全片检查确认的损坏证据，本次不会下架');
        return Object.fromEntries(['schemaVersion','checkVersion','status','scope','sourceId','vodFileId','urlSha256','sha256','fileBytes','transportComplete','fullScanCompleted','expectedDuration','containerDuration','decodedDuration','videoFrames','evidenceSha256','reasonCodes','checkedAt'].map(key=>[key,value[key]]));
    }
    async function report(params) {
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TARGETS).doc(params.targetId),current=await optional(ref);
            if(current&&current.runId===params.runId&&current.status==='completed'&&current.leaseHash===hash(params.leaseToken||'')&&current.outcome===params.result)
                return {success:true,target:safeTarget(current),duplicate:true,leaseExpiresAt:0};
            lease(current,params);
            if(!['verified','confirmed_bad','unverified'].includes(params.result))throw fail('INVALID_HEALTH_RESULT','健康检查结论无效');
            if(current.badEvidence&&params.result==='unverified')throw fail('MEDIA_BAD_REQUIRES_RECOVERY','当前素材已确认损坏，请完成修复或先停止展示，不能改成未完成检查');
            const video=await optional(tx.collection('plaza_videos').doc(current.videoDocumentId));
            let saved={...plain(current),checkedAt:now(),updatedAt:now()};
            if(!sameMedia(video,current))saved={...saved,status:'completed',outcome:'unverified',safeMessage:'素材已更新，留待下一轮检查',leaseExpiresAt:0};
            else if(params.result==='verified') {
                const proof=verified(params.proof,current);
                if(typeof applyVerifiedIn!=='function')throw fail('MEDIA_CHECK_UNAVAILABLE','素材检查结果暂时无法保存');
                await applyVerifiedIn(tx,{video,target:current,proof});
                saved={...saved,status:'completed',outcome:'verified',proof,safeMessage:'素材完整性检查通过',leaseExpiresAt:0};
            }
            else if(params.result==='confirmed_bad')saved={...saved,outcome:'confirmed_bad',badEvidence:badProof(params.failureEvidence,current),safeMessage:'已确认素材异常，正在尝试恢复完整原片'};
            else saved={...saved,status:'completed',outcome:'unverified',safeMessage:current.mediaErrorCode==='MEDIA_POINTER_MISMATCH'?'播放资料不一致，需要负责人核对；本次未下架':
                '本次检查或恢复暂未完成，稍后重试；不会因临时故障下架',errorCode:current.mediaErrorCode||clean(params.error?.code)||'MEDIA_CHECK_UNAVAILABLE',leaseExpiresAt:0};
            await ref.set(saved);await finalizeRun(tx,current.runId);return {success:true,target:safeTarget(saved),leaseExpiresAt:saved.leaseExpiresAt};
        });
    }
    async function retryUnverified(params) {
        const limit=Math.max(1,Math.min(100,Math.floor(Number(params.limit)||100))),cursor=clean(params.cursor,100);
        const eligible=target=>target.status==='completed'&&target.outcome==='unverified'&&!target.badEvidence&&target.errorCode==='MEDIA_INTEGRITY_REVIEW_REQUIRED'&&
            target.precisionRetryVersion!==DURATION_POLICY_VERSION&&!(Number(target.leaseExpiresAt)>0)&&!!target.vodFileId;
        const initialRun=await optional(db.collection(COLLECTIONS.RUNS).doc(params.runId));
        if(!initialRun)throw fail('MEDIA_HEALTH_RUN_NOT_FOUND','健康检查批次不存在');
        if(initialRun.runKey!==weekKey(now()))throw fail('MEDIA_HEALTH_RETRY_NOT_ALLOWED','只能重试当前周的历史整数时长检查');
        const candidates=(await scan(COLLECTIONS.TARGETS,{runId:initialRun.runId})).filter(target=>eligible(target)&&(!cursor||target.targetId>cursor));
        const inspected=candidates.slice(0,limit),assets=new Map();
        // Earlier targets may themselves contain rounded SDK metadata. Read fresh
        // fractional authority before deciding this one-time migration applies.
        for(let offset=0;offset<inspected.length;offset+=5)await Promise.all(inspected.slice(offset,offset+5).map(async target=>{
            try{assets.set(target.targetId,await authority(target));}catch(_){/* Uncertainty never reopens a target. */}
        }));
        return db.runTransaction(async tx=>{
            const runRef=tx.collection(COLLECTIONS.RUNS).doc(params.runId),run=await optional(runRef);
            if(!run)throw fail('MEDIA_HEALTH_RUN_NOT_FOUND','健康检查批次不存在');
            if(run.runKey!==weekKey(now()))throw fail('MEDIA_HEALTH_RETRY_NOT_ALLOWED','只能重试当前周的历史整数时长检查');
            const requeued=[];
            for(const snapshot of inspected) {
                const target=await optional(tx.collection(COLLECTIONS.TARGETS).doc(snapshot.targetId)),asset=assets.get(snapshot.targetId);
                if(!target||!eligible(target)||target.runId!==run.runId||!asset||asset.vodFileId!==target.vodFileId||asset.vodURL!==target.originalVodURL)continue;
                const video=await optional(tx.collection('plaza_videos').doc(target.videoDocumentId));
                if(!sameMedia(video,target))continue;
                const normalized=durationExpectation(video,asset);
                if(normalized.durationProvenance.kind!=='legacy_integer_floor'||normalized.expectedDuration<=normalized.durationProvenance.catalogDuration)continue;
                const previous={outcome:target.outcome,errorCode:target.errorCode,checkedAt:target.checkedAt||null,expectedDuration:target.expectedDuration,
                    durationProvenance:target.durationProvenance||null,attempts:target.attempts||0};
                const saved={...plain(target),status:'queued',outcome:'pending',safeMessage:'历史整数时长已规范，等待重新完整检查',errorCode:'',proof:null,
                    checkedAt:null,leaseHash:'',leaseExpiresAt:0,precisionRetryVersion:DURATION_POLICY_VERSION,
                    retryHistory:[...(target.retryHistory||[]),{reason:DURATION_POLICY_VERSION,requeuedAt:now(),previous,authoritativeDuration:asset.duration}],updatedAt:now()};
                await tx.collection(COLLECTIONS.TARGETS).doc(target.targetId).set(saved);
                requeued.push({targetId:target.targetId,videoId:target.videoId,fromExpectedDuration:target.expectedDuration,toExpectedDuration:normalized.expectedDuration});
            }
            if(requeued.length) {
                await runRef.set({...plain(run),status:'running',completedAt:null,reopenedCount:(run.reopenedCount||0)+Number(run.status==='completed'),updatedAt:now()});
                await audit(tx,{id:clean(params.workerId)||'media_health_worker',displayName:'历史时长精度复核',role:'worker'},'mediaHealth.retryLegacyPrecision',run.runId,
                    {status:run.status,completedAt:run.completedAt||null},{policyVersion:DURATION_POLICY_VERSION,targets:requeued});
            }
            const hasMore=candidates.length>inspected.length;
            return {success:true,runId:run.runId,requeued:requeued.length,targets:requeued,inspected:inspected.length,hasMore,nextCursor:hasMore?inspected.at(-1).targetId:''};
        });
    }
    async function prepareRepair(params) {
        const initial=await optional(db.collection(COLLECTIONS.TARGETS).doc(params.targetId));lease(initial,params);
        if(!initial.badEvidence)throw fail('MEDIA_BAD_EVIDENCE_REQUIRED','只有已确认损坏的素材可以自动修复');
        const evidence=validateSourceEvidence(params.sourceEvidence||initial.checkpoint?.sourceEvidence,initial);
        const local=candidateProof(params.localProof||initial.checkpoint?.candidate?.localProof,initial,evidence);
        const fileId=clean(params.newVodFileId||initial.checkpoint?.candidate?.newVodFileId);
        if(!fileId||fileId===initial.vodFileId)throw fail('MEDIA_IDENTITY_MISMATCH','请提供新的完整原片素材编号');
        const asset=await authority({...initial,vodFileId:fileId});
        if(asset.fileBytes!==local.fileBytes||Math.abs(asset.duration-evidence.expectedDuration)>Math.max(2,evidence.expectedDuration*.02))throw fail('MEDIA_INTEGRITY_FAILED','云端新原片与已检查的完整素材不一致');
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TARGETS).doc(params.targetId),current=await optional(ref);lease(current,params);
            if(!current.badEvidence)throw fail('MEDIA_BAD_EVIDENCE_REQUIRED','损坏证据已变化');
            const video=await optional(tx.collection('plaza_videos').doc(current.videoDocumentId));
            if(!sameMedia(video,current,{revision:true}))throw fail('MEDIA_TARGET_CHANGED','视频已经更新，本次不会替换素材');
            if(!recoverySource(video).sourceTrusted||recoverySource(video).sourcePlatform!=='douyin')throw fail('MEDIA_TARGET_CHANGED','视频来源平台已变化，本次不会猜测或替换原作');
            const result=await prepareRepairIn(tx,{target:current,video,asset,sourceEvidence:evidence,localProof:local,healthLeaseHash:current.leaseHash});
            await ref.set({...plain(current),checkpoint:{...(current.checkpoint||{}),sourceEvidence:evidence,candidate:{newVodFileId:fileId,localProof:local}},repairTaskId:result.taskId,updatedAt:now()});
            return result;
        });
    }
    async function assertRepairIn(tx,task) {
        const target=await optional(tx.collection(COLLECTIONS.TARGETS).doc(task.repair.healthTargetId));
        if(!target||target.sourceTrusted!==true||target.sourcePlatform!=='douyin'||target.runId!==task.repair.healthRunId||target.outcome!=='confirmed_bad'||!target.badEvidence||target.status!=='processing'||
            target.leaseExpiresAt<=now()||target.leaseHash!==task.repair.healthLeaseHash||target.repairTaskId!==task.taskId||target.fingerprint!==task.repair.oldFingerprint||
            target.checkpoint?.candidate?.newVodFileId!==task.vodFileId||target.checkpoint?.candidate?.localProof?.sha256!==task.repair.spec?.sha256||
            target.checkpoint?.candidate?.localProof?.fileBytes!==task.repair.spec?.fileBytes||target.checkpoint?.sourceEvidence?.actualSourceId!==task.repair.spec?.sourceId||
            target.checkpoint?.sourceEvidence?.expectedDuration!==task.repair.spec?.expectedDuration||task.repair.spec.videoId!==target.videoId||task.repair.spec.sourceId!==target.sourceId||
            task.repair.spec.oldVodFileId!==target.vodFileId||task.repair.spec.oldVodURL!==target.originalVodURL||task.repair.expectedRevision!==target.revision||task.repair.expectedMediaRevision!==target.mediaRevision)
            throw fail('MEDIA_TARGET_CHANGED','健康修复授权或损坏证据已变化，本次不会替换素材');
        const video=await optional(tx.collection('plaza_videos').doc(target.videoDocumentId));
        if(!video||source(video)!==target.sourceId||!recoverySource(video).sourceTrusted||recoverySource(video).sourcePlatform!=='douyin')
            throw fail('MEDIA_TARGET_CHANGED','视频来源平台已变化，本次不会猜测或替换原作');
        return target;
    }
    async function repairCommittedIn(tx,task) {
        const target=await assertRepairIn(tx,task);
        await tx.collection(COLLECTIONS.TARGETS).doc(target.targetId).set({...plain(target),status:'completed',outcome:'repaired',safeMessage:'已恢复同源完整原片',repairedAt:now(),updatedAt:now(),leaseExpiresAt:0});
        await finalizeRun(tx,target.runId);
    }
    async function quarantine(params) {
        return db.runTransaction(async tx=>{
            const targetRef=tx.collection(COLLECTIONS.TARGETS).doc(params.targetId),target=await optional(targetRef);
            if(target&&target.runId===params.runId&&target.status==='completed'&&target.outcome==='quarantined'&&target.leaseHash===hash(params.leaseToken||''))
                return {success:true,target:safeTarget(target),videoId:target.videoId,duplicate:true};
            lease(target,params);
            if(!target.badEvidence||target.outcome!=='confirmed_bad')throw fail('MEDIA_BAD_EVIDENCE_REQUIRED','只有全片检查明确损坏的素材才可停止展示');
            const ref=tx.collection('plaza_videos').doc(target.videoDocumentId),video=await optional(ref);
            if(!sameMedia(video,target,{revision:true}))throw fail('MEDIA_TARGET_CHANGED','视频已更新，本次不会下架');
            const prior=video.mediaHealthQuarantine;
            const continueAutomatic=prior&&!prior.restoredAt&&prior.quarantinedRevision===(Number(video.revision)||0)&&
                prior.mediaFingerprint===target.fingerprint&&video.workflowStatus==='offline'&&video.status==='offline'&&video.isAuthorized===false;
            const previousVisibility=continueAutomatic?prior.previousVisibility:
                {workflowStatus:video.workflowStatus??null,status:video.status??null,isAuthorized:video.isAuthorized??false,deleted:video.deleted??null};
            const saved={...plain(video),workflowStatus:'offline',status:'offline',isAuthorized:false,revision:(Number(video.revision)||0)+1,
                mediaIntegrity:null,mediaIntegrityRequired:true,mediaIntegrityStatus:'failed',mediaIntegrityMessage:'素材已确认不完整或没有画面，已停止展示并保留恢复记录',
                mediaHealthQuarantine:{runId:target.runId,targetId:target.targetId,quarantinedAt:continueAutomatic?prior.quarantinedAt:now(),lastConfirmedAt:now(),reason:clean(params.reason,500)||'暂未取得可用完整原片',
                    quarantinedRevision:(Number(video.revision)||0)+1,mediaFingerprint:target.fingerprint,
                    previousVisibility,
                    badEvidence:target.badEvidence},updatedAt:now(),updatedBy:target.workerId||'media_health_worker'};
            await ref.set(saved);
            if(target.repairTaskId) {
                const taskRef=tx.collection('plaza_content_tasks').doc(target.repairTaskId),task=await optional(taskRef);
                if(task?.source==='media_health'&&task.repair?.healthTargetId===target.targetId&&task.status!=='completed')await taskRef.set({...plain(task),status:'failed',
                    stage:'quarantined',error:{code:'MEDIA_REPAIR_DEFERRED',message:'原片暂未恢复，已隔离损坏素材并保留后续恢复记录',retryable:true},leaseToken:'',leaseExpiresAt:0,updatedAt:now(),completedAt:now()});
            }
            await audit(tx,{id:target.workerId||'media_health_worker',displayName:'每周素材检查',role:'worker'},'video.mediaQuarantined',video.videoId,video,saved);
            const result={...plain(target),status:'completed',outcome:'quarantined',safeMessage:'已确认损坏且暂未恢复，已停止展示',quarantinedAt:now(),updatedAt:now(),leaseExpiresAt:0};
            await targetRef.set(result);await finalizeRun(tx,target.runId);return {success:true,target:safeTarget(result),videoId:video.videoId};
        });
    }
    async function overview() {
        const runs=(await scan(COLLECTIONS.RUNS)).sort((a,b)=>b.startedAt-a.startedAt).slice(0,12),summaries=[];
        for(const run of runs)summaries.push(await summary(run));
        const latest=summaries[0];
        return {success:true,overview:{latestRunId:latest?.runId||'',latestRunStatus:latest?.status||'',lastStartedAt:latest?.startedAt||null,
            lastCompletedAt:summaries.find(run=>run.completedAt)?.completedAt||null,nextScheduledAt:nextScheduledAt(now()),
            totals:latest?.totals||totals([])},runs:summaries};
    }
    async function getRun(params) {
        const run=await optional(db.collection(COLLECTIONS.RUNS).doc(params.runId));if(!run)throw fail('MEDIA_HEALTH_RUN_NOT_FOUND','健康检查批次不存在');
        const rows=await scan(COLLECTIONS.TARGETS,{runId:run.runId}),pageSize=Math.max(1,Math.min(100,Math.floor(Number(params.pageSize)||20))),page=Math.max(1,Math.floor(Number(params.page)||1));
        return {success:true,run:await summary(run),targets:rows.slice((page-1)*pageSize,page*pageSize).map(safeTarget),total:rows.length,page,pageSize};
    }
    const actions={StartMediaHealthRun:start,ClaimMediaHealthBatch:claim,RenewMediaHealthTarget:renew,ReportMediaHealthTarget:report,RetryUnverifiedMediaHealthTargets:retryUnverified,PrepareHealthRepair:prepareRepair,QuarantineMediaHealthTarget:quarantine};
    return {ensureCollections,workerActions:Object.keys(actions),handleWorker:(name,params)=>actions[name](params),overview,getRun,assertRepairIn,repairCommittedIn};
}

module.exports={createMediaHealthService,COLLECTIONS,weekKey,nextScheduledAt,durationExpectation};
