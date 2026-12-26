'use strict';

const crypto = require('crypto');
const { normalizeContentMetadata } = require('./contentMetadata');
const { isPublicVideo } = require('./publicSource');
const { isEligible } = require('./recommendationPolicy');
const {createClassificationLearning,COLLECTIONS:LEARNING_COLLECTIONS,fingerprint,taxonomyVersion}=require('./classificationLearning');
const {VERSION:REPAIR_VERSION,ENTRIES:REPAIR_ALLOWLIST}=require('./mediaRepairAllowlist');
const {createMediaHealthService,COLLECTIONS:HEALTH_COLLECTIONS}=require('./mediaHealth');
const {createContentQuestions,COLLECTIONS:QUESTION_COLLECTIONS}=require('./contentQuestions');
const {createYouTubeChannels,YOUTUBE_ACTIONS,YOUTUBE_COLLECTIONS,prepareYouTubeEnrollment,writeYouTubeEnrollment}=require('./youtubeChannels');
const {createDailyPlan,dateAt,closeAt,isManualRun}=require('./dailyPlan');

const COLLECTIONS = {
    TASKS: 'plaza_content_tasks', STATE: 'plaza_content_state', AUDIT: 'plaza_content_changes',
    IDENTITIES: 'plaza_content_identities',
    ...HEALTH_COLLECTIONS,
    ...QUESTION_COLLECTIONS,
    ...LEARNING_COLLECTIONS,
};
const TABLE = { videos: 'plaza_videos', coaches: 'plaza_coaches', categories: 'plaza_categories', candidates: 'plaza_quality_candidates' };
const TAXONOMY = {
    topics: [['swing','挥杆'],['short_game','短杆'],['putting','推杆'],['course_strategy','球场策略'],['rules','规则'],['equipment','装备'],['tour','赛事'],['lifestyle','高尔夫生活'],['fitness','体能']],
    problems: [['slice','右曲球'],['hook','左曲球'],['fat_shot','打厚'],['thin_shot','打薄'],['distance','击球距离'],['putting_distance','推杆距离'],['putting_direction','推杆方向'],['bunker_escape','沙坑脱困'],['rhythm','节奏']],
    formats: [['explanation','讲解'],['demonstration','示范'],['drill','练习方法'],['analysis','动作分析'],['highlights','集锦'],['review','测评']],
    skillLevels: [['beginner','初学'],['intermediate','进阶'],['advanced','高阶'],['all','通用']],
};
const fail = (code, message) => Object.assign(new Error(message), { code });
const clean = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const first = result => Array.isArray(result?.data) ? result.data[0] : result?.data;
const plain = row => { if (!row) return row; const { _id, ...data } = row; return data; };
const safeEqual = (a,b) => !!a && !!b && crypto.timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));
const timestamp = value => value == null ? 0 : new Date(value).getTime() || 0;
const list = value => Array.isArray(value) ? [...new Set(value.filter(x => typeof x === 'string').map(x => clean(x,60)))].slice(0,20) : [];
const MEDIA_CHECK_VERSION='media-integrity-v1';
const REVIEW_BLOCKS=new Set(['hidden','rejected','blocked','removed']);
const manualQuality=review=>['manual','manual_review'].includes(review?.source);
const qualityValue=review=>{const value=review?.qualityScore;return (typeof value==='number'||typeof value==='string'&&!!value.trim())&&Number.isFinite(Number(value))?Number(value):null;};

function createContentWorkbench(db, staff, { now = Date.now, workerKey = '', uploadSignature, mediaInfo, uploadRecovery, requestYoutubeCover, youtubeOrgId = '',sendShortfall,requireManagedYouTube=false,uploadAvatar,linuxDiscoveryKey='',automaticCatalogDiscovery=false,independentImmediateRun=false } = {}) {
    youtubeOrgId=typeof youtubeOrgId==='string' && youtubeOrgId.length<=160 ? youtubeOrgId.trim() : '';
    const learning=createClassificationLearning(db,{now,audit});
    const daily=createDailyPlan({db,now,optional,sendShortfall,requireManagedYouTube,linuxDiscovery:!!linuxDiscoveryKey,youtubePublicationTarget:automaticCatalogDiscovery,searchScopes:tx=>youtubeChannels.searchScopes(tx),
        revokedSources:(tx,ids,configs)=>youtubeChannels.revokedSources(tx,ids,configs)});
    const youtubeChannels=createYouTubeChannels(db,{orgId:youtubeOrgId,now,authorizedTransaction,uploadAvatar,discoverLinkedChannels:requireManagedYouTube,
        catalogDemand:daily.catalogDemand,existingSource:existingYoutubeSource,linuxDiscovery:!!linuxDiscoveryKey,automaticCatalogDiscovery});
    const questions=createContentQuestions(db,{now,audit,authorizedTransaction,videoView,mutation:learning.mutation,saveMutation:learning.saveMutation});
    const mediaHealth=createMediaHealthService(db,{now,mediaInfo,validateProof:assertProof,prepareRepairIn:prepareHealthRepairIn,applyVerifiedIn:applyHealthVerifiedIn,audit});
    let initialization;
    async function ensureCollections() {
        if (!initialization) initialization = (async () => {
            if (staff.ensureCollections) await staff.ensureCollections();
            if (!db.createCollection) return;
            const names=Object.values(COLLECTIONS);
            if (youtubeOrgId) names.push(...Object.values(YOUTUBE_COLLECTIONS));
            for (const name of names) {
                try { await db.createCollection(name); }
                catch (e) { if (!/exist/i.test(e.code || e.message || '')) throw e; }
            }
        })().catch(e => { initialization = null; throw e; });
        return initialization;
    }
    async function optional(ref) {
        try { return first(await ref.get()); }
        catch (e) { if (['DATABASE_DOCUMENT_NOT_EXIST','DOCUMENT_NOT_FOUND'].includes(e.code)) return null; throw e; }
    }
    async function all(name, filter = {}) {
        const result = []; let after = '';
        for (;;) {
            const q = { ...filter, ...(after ? { _id: db.command.gt(after) } : {}) };
            const response = await db.collection(name).where(q).orderBy('_id','asc').limit(100).get();
            if (!Array.isArray(response.data)) throw fail('READ_FAILED','读取失败，请重试');
            result.push(...response.data);
            if (response.data.length < 100) return result;
            const next = response.data.at(-1)._id;
            if (!next || next === after) throw fail('READ_FAILED','分页读取失败，请重试');
            after = next;
        }
    }
    async function byId(table, id, key = 'id', storage = db) {
        return first(await storage.collection(table).where({ [key]: id }).limit(1).get());
    }
    async function authorizedTransaction(actor, capability, callback) {
        return db.runTransaction(async tx => {
            const current = staff.authenticateIn ? await staff.authenticateIn({ token:actor._token, transaction:tx, writeFence:true })
                : await staff.authenticate({ token:actor._token });
            if (!current.capabilities.includes(capability)) throw fail('STAFF_FORBIDDEN','当前账号没有此操作权限');
            return callback(tx,current);
        });
    }
    function page(items, params, key) {
        const pageSize = Math.max(1,Math.min(100,Math.floor(Number(params.pageSize)||20)));
        const pageNumber = Math.max(1,Math.floor(Number(params.page)||1));
        return { success:true,[key]:items.slice((pageNumber-1)*pageSize,pageNumber*pageSize),total:items.length,page:pageNumber,pageSize };
    }
    function workflow(v) {
        return v.workflowStatus || (v.deleted ? 'offline' : ['offline','rejected','draft','pending_review'].includes(v.status)
            ? v.status : isPublicVideo(v) ? 'published' : 'pending_review');
    }
    function httpURL(value) {
        if(typeof value!=='string'||!value.trim())return false;
        try {const url=new URL(value.trim());return ['http:','https:'].includes(url.protocol)&&!!url.hostname;}
        catch(_) {return false;}
    }
    const mediaSource=v=>String(v.sourceAwemeId||v.sourceVideoId||'');
    const mediaFingerprint=v=>hash(JSON.stringify([v.videoId,mediaSource(v),String(v.vodFileId||''),hash(clean(v.vodURL,3000)),Number(v.mediaRevision)||0]));
    function validIntegrity(v) {
        const proof=v.mediaIntegrity;
        return !!proof&&proof.schemaVersion===1&&proof.checkVersion===MEDIA_CHECK_VERSION&&proof.status==='verified'&&proof.scope==='vod'&&
            proof.videoId===v.videoId&&proof.vodFileId===v.vodFileId&&proof.sourceId===mediaSource(v)&&
            proof.urlSha256===hash(clean(v.vodURL,3000))&&proof.mediaRevision===(Number(v.mediaRevision)||0)&&proof.mediaFingerprint===mediaFingerprint(v);
    }
    function verificationView(v) {
        const status=validIntegrity(v)?'verified':v.mediaIntegrityRequired?(['pending','processing','failed'].includes(v.mediaIntegrityStatus)?v.mediaIntegrityStatus:'pending'):'legacy';
        return {status,taskId:v.mediaVerificationTaskId||'',safeMessage:status==='failed'?(v.mediaIntegrityMessage||'素材检查未通过，请重新上传或重试'):
            ['pending','processing'].includes(status)?'素材正在完整性检查，通过后才能发布':'',checkedAt:validIntegrity(v)?v.mediaIntegrity.verifiedAt:null};
    }
    function trustedMediaURL(raw) {
        const value=clean(raw,3000);let url;
        try {url=new URL(value);}catch(_){throw fail('MEDIA_UNCONFIRMED','云端没有可验证的视频地址');}
        if(url.protocol!=='https:'||url.username||url.password||url.port||
            !['.vod-qcloud.com','.vod2.myqcloud.com'].some(suffix=>url.hostname.endsWith(suffix))) {
            throw fail('MEDIA_UNCONFIRMED','素材地址不属于受支持的云点播服务');
        }
        return value;
    }
    async function authoritativeMedia(fileId) {
        if(!fileId||typeof mediaInfo!=='function')throw fail('MEDIA_UNCONFIRMED','请先提供有效的云点播素材编号');
        let response;try {response=await mediaInfo({fileId});}catch(_){throw fail('MEDIA_UNCONFIRMED','暂时无法读取云端素材，请稍后重试');}
        if(!response||response.success===false)throw fail('MEDIA_UNCONFIRMED','暂时无法确认云端素材，请稍后重试');
        const data=response.mediaInfo||response.info||response;
        return {vodFileId:clean(String(fileId)),vodURL:trustedMediaURL(data.originalVodURL||data.vodURL||data.mediaUrl||data.url),
            coverURL:clean(data.coverURL||data.coverUrl,3000),duration:Math.max(0,Number(data.duration)||0),resolution:clean(data.resolution,50),
            fileBytes:Number.isSafeInteger(Number(data.size))&&Number(data.size)>0?Number(data.size):0,
            ...(data.sourceContext ? {sourceContext:clean(data.sourceContext,250)} : {})};
    }
    function assertLease(current,params) {
        if(!current||current.status!=='processing'||!safeEqual(params.leaseToken,current.leaseToken)||Number(current.leaseExpiresAt)<=now())throw fail('LEASE_EXPIRED','任务已由其他工作进程接管');
    }
    function assertProof(proof,target) {
        if(!target||!proof||proof.schemaVersion!==1||proof.checkVersion!==MEDIA_CHECK_VERSION||proof.status!=='verified'||proof.scope!=='vod'||
            proof.sourceId!==target.sourceId||proof.vodFileId!==target.vodFileId||proof.urlSha256!==target.urlSha256||
            !/^[a-f0-9]{64}$/.test(proof.sha256||'')||!/^[a-f0-9]{64}$/.test(proof.evidenceSha256||'')||
            !Number.isSafeInteger(proof.fileBytes)||proof.fileBytes<=0||!Number.isSafeInteger(proof.videoFrames)||proof.videoFrames<=0||
            !Number.isFinite(proof.expectedDuration)||proof.expectedDuration<0||Math.abs(proof.expectedDuration-target.expectedDuration)>0.001||
            !Number.isFinite(proof.decodedDuration)||proof.decodedDuration<=0||!Number.isFinite(proof.containerDuration)||proof.containerDuration<=0||
            !(Number.isSafeInteger(proof.width)&&proof.width>0&&Number.isSafeInteger(proof.height)&&proof.height>0)||!clean(proof.videoCodec)||
            typeof proof.audioCodec!=='string'||!Number.isFinite(timestamp(proof.verifiedAt))||!timestamp(proof.verifiedAt)) {
            throw fail('MEDIA_INTEGRITY_REQUIRED','素材尚未通过完整性检查，请等待检查完成');
        }
        if(target.expectedDuration>0&&Math.abs(proof.containerDuration-target.expectedDuration)>Math.max(2,target.expectedDuration*.02)||
            proof.containerDuration-proof.decodedDuration>Math.max(1,Math.min(2,proof.containerDuration*.01)))throw fail('MEDIA_INTEGRITY_FAILED','素材时长不完整，请重新获取或上传');
        if(target.expectedFileBytes>0&&proof.fileBytes!==target.expectedFileBytes)throw fail('MEDIA_INTEGRITY_FAILED','检查到的文件大小与云端素材不一致，请重新检查');
        if(target.expectedSha256&&proof.sha256!==target.expectedSha256)throw fail('MEDIA_INTEGRITY_FAILED','检查到的素材与已核验完整原片不一致，请联系负责人');
        return Object.fromEntries(['schemaVersion','checkVersion','status','scope','sourceId','vodFileId','urlSha256','sha256','fileBytes','expectedDuration','decodedDuration','containerDuration','videoFrames','width','height','videoCodec','audioCodec','verifiedAt','evidenceSha256'].map(key=>[key,proof[key]??'']));
    }
    function verifiedMedia(video,proof,target,taskId) {
        const accepted=assertProof(proof,target);
        if(video.videoId!==target.videoId||video.vodFileId!==target.vodFileId||hash(clean(video.vodURL,3000))!==target.urlSha256||
            mediaSource(video)!==target.sourceId||(Number(video.mediaRevision)||0)!==target.mediaRevision||mediaFingerprint(video)!==target.fingerprint) {
            throw fail('MEDIA_TARGET_CHANGED','素材已被其他人更换，请重新检查当前素材');
        }
        return {...video,mediaExpectedDuration:target.expectedDuration,mediaExpectedFileBytes:target.expectedFileBytes||0,mediaIntegrityRequired:true,mediaIntegrityStatus:'verified',mediaIntegrityMessage:'',
            mediaIntegrity:{...accepted,videoId:video.videoId,mediaRevision:Number(video.mediaRevision)||0,mediaFingerprint:mediaFingerprint(video),taskId,acceptedAt:now()}};
    }
    async function enqueueVerification(tx,video,actor,{retry=false,captureTask,youtubeClassification}={}) {
        const fingerprint=mediaFingerprint(video),taskId=`verify_${hash(`${video.videoId}:${fingerprint}`).slice(0,40)}`;
        const ref=tx.collection(COLLECTIONS.TASKS).doc(taskId),existing=await optional(ref);
        let task=existing;
        if(!existing||existing.status==='completed'&&!validIntegrity(video)||retry&&existing.status==='failed') {
            task={taskId,kind:'verify_media',videoId:video.videoId,resultVideoId:video.videoId,videoDocumentId:video._id||video.videoId,
                sourceVideoId:mediaSource(video),expectedDuration:Number(video.mediaExpectedDuration??video.duration)||0,
                vodFileId:video.vodFileId,mediaRevision:Number(video.mediaRevision)||0,mediaFingerprint:fingerprint,
                asset:{vodFileId:video.vodFileId,vodURL:video.vodURL,videoId:video.videoId,sourceId:mediaSource(video)},
                status:'queued',stage:'media_pending',progress:0,attempts:existing?.attempts||0,checkpoint:{},source:'media_verification',
                createdAt:existing?.createdAt||now(),updatedAt:now(),createdBy:actor?.accountId||actor?.id||'content_worker'};
            if(video.youtubeClassificationStatus==='pending' && (youtubeClassification||existing?.youtubeClassification))
                task.youtubeClassification=youtubeClassification||existing.youtubeClassification;
            await ref.set(task);
        }
        if(captureTask)captureTask(task);
        return {...plain(video),mediaIntegrityRequired:true,mediaIntegrityStatus:existing?.status==='processing'?'processing':existing?.status==='failed'&&!retry?'failed':'pending',
            mediaIntegrityMessage:existing?.status==='failed'&&!retry?video.mediaIntegrityMessage||'素材检查未通过，请重试或重新上传':'',mediaVerificationTaskId:taskId};
    }
    async function checkMedia(params,actor) {
        if(!params.videoId)throw fail('VIDEO_REQUIRED','请先选择要检查的视频');
        const found=await findVideo(params.videoId);
        if(!found)throw fail('VIDEO_NOT_FOUND','视频不存在');
        if(!found.vodFileId)throw fail('MEDIA_FILE_ID_REQUIRED','这条内容还没有云点播素材，请先上传或重新获取');
        return authorizedTransaction(actor,'content.edit',async(tx,actor)=>{
            const ref=tx.collection(TABLE.videos).doc(found._id),current=await optional(ref);
            if(!current)throw fail('VIDEO_NOT_FOUND','视频不存在');
            if(!current.vodFileId)throw fail('MEDIA_FILE_ID_REQUIRED','这条内容还没有云点播素材，请先上传或重新获取');
            if(params.expectedVodFileId!==undefined&&String(params.expectedVodFileId)!==String(current.vodFileId)||
                params.expectedMediaRevision!==undefined&&(!Number.isSafeInteger(Number(params.expectedMediaRevision))||Number(params.expectedMediaRevision)!==(Number(current.mediaRevision)||0))) {
                throw fail('MEDIA_TARGET_CHANGED','视频素材已变化，请重新打开当前内容后再检查');
            }
            const taskId=`verify_${hash(`${current.videoId}:${mediaFingerprint(current)}`).slice(0,40)}`;
            const existing=await optional(tx.collection(COLLECTIONS.TASKS).doc(taskId));
            const duplicate=!!existing&&['queued','processing'].includes(existing.status);
            let task;
            const saved=await enqueueVerification(tx,{...current,mediaIntegrity:null},actor,{retry:true,captureTask:value=>{task=value;}});
            await ref.set(saved);
            if(!duplicate||current.mediaIntegrity||!current.mediaIntegrityRequired)await audit(tx,actor,'video.checkMedia',current.videoId,current,saved);
            return {success:true,video:videoView(saved,actor),task:taskView(task,actor),duplicate};
        });
    }
    function repairEntry(videoId) {
        const entry=REPAIR_ALLOWLIST[videoId];
        if(!entry)throw fail('MEDIA_REPAIR_NOT_ALLOWED','这条视频不在本次已确认的原片修复名单中');
        return entry;
    }
    function repairSpec(task) {
        if(!task.repair?.healthTargetId)return repairEntry(task.videoId);
        const spec=task.repair.spec;
        if(task.repair.version!=='media-health-v1'||!task.repair.healthRunId||!spec||spec.videoId!==task.videoId||
            !/^\d{5,40}$/.test(spec.sourceId)||!spec.oldVodFileId||!spec.oldVodURL||!Number.isFinite(spec.expectedDuration)||spec.expectedDuration<=0||
            !/^[a-f0-9]{64}$/.test(spec.sha256||'')||!Number.isSafeInteger(spec.fileBytes)||spec.fileBytes<=0)throw fail('MEDIA_REPAIR_NOT_ALLOWED','健康修复目标缺少可信来源或完整素材证据');
        return spec;
    }
    function assertRepairCurrent(video,task) {
        const entry=repairSpec(task),guard=task.repair;
        if(!video||!guard||(!guard.healthTargetId&&guard.version!==REPAIR_VERSION)||mediaSource(video)!==entry.sourceId||video.videoId!==entry.videoId||
            video.vodFileId!==entry.oldVodFileId||clean(video.vodURL,3000)!==entry.oldVodURL||
            (Number(video.revision)||0)!==guard.expectedRevision||(Number(video.mediaRevision)||0)!==guard.expectedMediaRevision||
            mediaFingerprint(video)!==guard.oldFingerprint)throw fail('MEDIA_TARGET_CHANGED','原视频已被更新，本次修复未替换任何素材；请重新确认后再修复');
        return entry;
    }
    async function prepareMediaRepair(params,actor) {
        if(actor.role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可以执行本次历史素材修复');
        const entry=repairEntry(params.videoId);
        if(!Number.isSafeInteger(params.expectedRevision)||params.expectedRevision<0||
            !Number.isSafeInteger(params.expectedMediaRevision)||params.expectedMediaRevision<0||
            params.expectedOldVodFileId!==entry.oldVodFileId||params.expectedOldVodURL!==entry.oldVodURL||
            typeof params.newVodFileId!=='string'||!params.newVodFileId||params.newVodFileId===entry.oldVodFileId) {
            throw fail('MEDIA_REPAIR_GUARD_REQUIRED','请先确认原视频版本、旧素材编号和地址，再选择不同的完整原片');
        }
        const found=await findVideo(entry.videoId);
        if(!found)throw fail('VIDEO_NOT_FOUND','原视频不存在');
        const asset=await authoritativeMedia(params.newVodFileId);
        if(asset.fileBytes!==entry.fileBytes||Math.abs(asset.duration-entry.expectedDuration)>Math.max(2,entry.expectedDuration*.02)) {
            throw fail('MEDIA_INTEGRITY_FAILED','新素材的大小或时长与已核验完整原片不一致');
        }
        return authorizedTransaction(actor,'content.advanced',async(tx,actor)=>{
            if(actor.role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可以执行本次历史素材修复');
            const video=await optional(tx.collection(TABLE.videos).doc(found._id));
            const repair={version:REPAIR_VERSION,expectedRevision:params.expectedRevision,expectedMediaRevision:params.expectedMediaRevision,
                oldFingerprint:video?mediaFingerprint(video):'',preparedBy:actorSummary(actor),preparedAt:now()};
            const taskId=`repair_${hash(JSON.stringify([entry.videoId,params.expectedRevision,params.expectedMediaRevision,asset.vodFileId])).slice(0,40)}`;
            const base={taskId,kind:'repair_media',videoId:entry.videoId,resultVideoId:entry.videoId,videoDocumentId:found._id,
                sourceVideoId:entry.sourceId,vodFileId:asset.vodFileId,asset,expectedDuration:entry.expectedDuration,
                expectedSha256:entry.sha256,expectedFileBytes:entry.fileBytes,repair};
            assertRepairCurrent(video,base);
            const sourceLock=await optional(tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`douyin:${entry.sourceId}`)));
            if(sourceLock&&(sourceLock.documentId!==found._id||sourceLock.videoId!==entry.videoId))throw fail('MEDIA_IDENTITY_CONFLICT','原视频的来源关联已变化，请联系负责人');
            const identity=await optional(tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`vod:${asset.vodFileId}`)));
            if(identity&&(identity.documentId!==found._id||identity.videoId!==entry.videoId))throw fail('MEDIA_IDENTITY_CONFLICT','新素材已关联其他视频，不能用于本次修复');
            const referenced=first(await tx.collection(TABLE.videos).where({vodFileId:asset.vodFileId}).limit(1).get());
            if(referenced)throw fail('MEDIA_IDENTITY_CONFLICT','新素材已被视频使用，请勿重复替换');
            const ref=tx.collection(COLLECTIONS.TASKS).doc(taskId),existing=await optional(ref);
            if(existing)return {success:true,task:taskView(existing,actor),video:videoView(video,actor),duplicate:true};
            const task={...base,status:'queued',stage:'repair_pending',progress:0,attempts:0,checkpoint:{},source:'historical_media_repair',
                createdAt:now(),updatedAt:now(),createdBy:actor.accountId||actor.id};
            await ref.set(task);
            await tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`vod:${asset.vodFileId}`)).set({identity:`vod:${asset.vodFileId}`,documentId:found._id,videoId:entry.videoId,repairTaskId:taskId,reservedForRepair:true});
            await audit(tx,actor,'video.prepareMediaRepair',entry.videoId,null,task);
            return {success:true,task:taskView(task,actor),video:videoView(video,actor),duplicate:false};
        });
    }
    async function prepareHealthRepairIn(tx,{target,video,asset,sourceEvidence,localProof,healthLeaseHash}) {
        const sourceId=target.sourceId;
        const sourceLock=await optional(tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`douyin:${sourceId}`)));
        if(sourceLock&&(sourceLock.documentId!==target.videoDocumentId||sourceLock.videoId!==target.videoId))throw fail('MEDIA_IDENTITY_CONFLICT','原视频来源关联已变化');
        if(first(await tx.collection(TABLE.videos).where({vodFileId:asset.vodFileId}).limit(1).get()))throw fail('MEDIA_IDENTITY_CONFLICT','新原片已经关联视频，请勿重复使用');
        const identityRef=tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`vod:${asset.vodFileId}`)),identity=await optional(identityRef);
        if(identity&&(identity.documentId!==target.videoDocumentId||identity.videoId!==target.videoId))throw fail('MEDIA_IDENTITY_CONFLICT','新原片已经被其他视频占用');
        const spec={videoId:target.videoId,sourceId,oldVodFileId:target.vodFileId,oldVodURL:target.originalVodURL,
            expectedDuration:sourceEvidence.expectedDuration,sha256:localProof.sha256,fileBytes:localProof.fileBytes};
        const taskId=`health_repair_${hash(`${target.targetId}:${asset.vodFileId}:${localProof.sha256}`).slice(0,40)}`;
        const ref=tx.collection(COLLECTIONS.TASKS).doc(taskId),existing=await optional(ref);
        const token=crypto.randomBytes(24).toString('hex'),leaseSeconds=900;
        const repair={version:'media-health-v1',healthRunId:target.runId,healthTargetId:target.targetId,healthLeaseHash,spec,
            expectedRevision:target.revision,expectedMediaRevision:target.mediaRevision,oldFingerprint:target.fingerprint,
            preparedBy:{id:target.workerId||'media_health_worker',displayName:'每周素材检查',role:'worker'},preparedAt:now()};
        const task={taskId,kind:'repair_media',videoId:target.videoId,resultVideoId:target.videoId,videoDocumentId:target.videoDocumentId,
            sourceVideoId:sourceId,vodFileId:asset.vodFileId,asset,expectedDuration:spec.expectedDuration,expectedSha256:spec.sha256,
            expectedFileBytes:spec.fileBytes,repair,status:'processing',stage:'repair_pending',progress:0,attempts:(existing?.attempts||0)+1,
            checkpoint:{},source:'media_health',createdAt:existing?.createdAt||now(),updatedAt:now(),createdBy:target.workerId||'media_health_worker',
            workerId:target.workerId||'media_health_worker',leaseToken:token,leaseSeconds,leaseExpiresAt:now()+leaseSeconds*1000};
        assertRepairCurrent(video,task);
        await ref.set(task);
        await identityRef.set({identity:`vod:${asset.vodFileId}`,documentId:target.videoDocumentId,videoId:target.videoId,repairTaskId:taskId,reservedForRepair:true});
        await audit(tx,repair.preparedBy,'video.prepareHealthRepair',target.videoId,null,{taskId,runId:target.runId,targetId:target.targetId,spec});
        return {success:true,taskId,leaseToken:token,leaseExpiresAt:task.leaseExpiresAt,task};
    }
    async function applyHealthVerifiedIn(tx,{video,target,proof}) {
        const mediaTarget={videoId:video.videoId,sourceId:target.sourceId,vodFileId:target.vodFileId,urlSha256:hash(target.asset.vodURL),
            expectedDuration:target.expectedDuration,expectedFileBytes:target.asset.fileBytes,mediaRevision:target.mediaRevision,fingerprint:target.fingerprint};
        const saved=verifiedMedia(plain(video),proof,mediaTarget,'');
        delete saved.mediaIntegrity.taskId;
        Object.assign(saved.mediaIntegrity,{verificationSource:'media_health',healthRunId:target.runId,healthTargetId:target.targetId,
            ...(target.durationProvenance?{durationProvenance:target.durationProvenance}:{})});
        saved.mediaVerificationTaskId=video.mediaVerificationTaskId||'';saved.mediaIntegrityUpdatedAt=now();
        await tx.collection(TABLE.videos).doc(target.videoDocumentId).set(saved);
        await audit(tx,{id:target.workerId||'media_health_worker',displayName:'每周素材检查',role:'worker'},'video.mediaHealthVerified',video.videoId,video,saved);
    }
    async function completeMediaRepair(tx,task,proof,target) {
        const ref=tx.collection(TABLE.videos).doc(task.videoDocumentId),before=await optional(ref);
        const entry=assertRepairCurrent(before,task);
        if(task.repair.healthTargetId)await mediaHealth.assertRepairIn(tx,task);
        if(target?.expectedSha256!==entry.sha256||target.expectedFileBytes!==entry.fileBytes||
            target.expectedDuration!==entry.expectedDuration||target.vodFileId!==task.vodFileId||target.vodURL!==task.asset.vodURL||
            target.sourceId!==entry.sourceId||target.mediaRevision!==task.repair.expectedMediaRevision+1) {
            throw fail('MEDIA_IDENTITY_MISMATCH','修复检查结果与本次已确认原片不一致');
        }
        const sourceRef=tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`douyin:${entry.sourceId}`)),sourceLock=await optional(sourceRef);
        if(sourceLock&&(sourceLock.documentId!==task.videoDocumentId||sourceLock.videoId!==entry.videoId))throw fail('MEDIA_IDENTITY_CONFLICT','原视频的来源关联已变化');
        const identityRef=tx.collection(COLLECTIONS.IDENTITIES).doc(hash(`vod:${task.vodFileId}`)),identity=await optional(identityRef);
        if(!identity||identity.documentId!==task.videoDocumentId||identity.videoId!==entry.videoId||identity.repairTaskId!==task.taskId)throw fail('MEDIA_IDENTITY_CONFLICT','新原片的关联已变化，本次未替换素材');
        const references=await tx.collection(TABLE.videos).where({vodFileId:task.vodFileId}).limit(1).get();
        if(first(references))throw fail('MEDIA_IDENTITY_CONFLICT','新原片已被其他视频使用，本次未替换素材');
        const previousAsset=Object.fromEntries(['vodFileId','vodURL','duration','resolution','mediaRevision','mediaIntegrity','mediaIntegrityRequired','mediaIntegrityStatus','mediaVerificationTaskId']
            .filter(key=>before[key]!==undefined).map(key=>[key,before[key]]));
        let video={...plain(before),vodFileId:task.vodFileId,vodURL:target.vodURL,duration:proof.containerDuration,
            ...(task.asset.resolution?{resolution:task.asset.resolution}:{}),mediaRevision:task.repair.expectedMediaRevision+1,
            revision:task.repair.expectedRevision+1,updatedAt:now(),updatedBy:task.repair.preparedBy.id,
            contentMetadata:{...(before.contentMetadata||{}),reviewStatus:['hidden','rejected','blocked','removed'].includes(before.contentMetadata?.reviewStatus)?before.contentMetadata.reviewStatus:'unreviewed',reviewedBy:'',reviewedAt:null},
            qualityReview:{source:'unspecified',reviewedBy:'',reviewedAt:null,evidence:'same_source_repair_not_human_reviewed',
                ...(['hidden','rejected','blocked','removed'].includes(before.qualityReview?.status)?{status:before.qualityReview.status}:{})},
            mediaVerificationTaskId:task.taskId,mediaIntegrityUpdatedAt:now(),
            mediaRepair:{version:task.repair.version,taskId:task.taskId,sourceId:entry.sourceId,repairedAt:now(),preparedBy:task.repair.preparedBy,
                ...(task.repair.healthRunId?{healthRunId:task.repair.healthRunId,healthTargetId:task.repair.healthTargetId}:{}),
                humanReview:'not_performed',previousAsset,
                previousReview:{vodFileId:before.vodFileId,mediaRevision:Number(before.mediaRevision)||0,
                    contentMetadata:before.contentMetadata||null,qualityReview:before.qualityReview||null,aiQualityReview:before.aiQualityReview||null,qualityStatus:before.qualityStatus||null}},aiQualityReview:null};
        let visibilityReference=before;
        const quarantine=before.mediaHealthQuarantine;
        if(task.repair.healthTargetId&&quarantine&&!quarantine.restoredAt&&quarantine.quarantinedRevision===(Number(before.revision)||0)&&
            quarantine.mediaFingerprint===mediaFingerprint(before)&&before.workflowStatus==='offline'&&before.status==='offline'&&before.isAuthorized===false) {
            const previous=quarantine.previousVisibility;
            if(previous&&typeof previous.isAuthorized==='boolean') {
                const restored={...before};
                for(const key of ['workflowStatus','status','deleted']) {
                    if(previous[key]===null)delete restored[key];else restored[key]=previous[key];
                    if(previous[key]===null)delete video[key];else video[key]=previous[key];
                }
                video.isAuthorized=previous.isAuthorized;restored.isAuthorized=previous.isAuthorized;
                visibilityReference=restored;
                video.mediaHealthQuarantine={...quarantine,restoredAt:now(),restoredByTaskId:task.taskId};
                video.mediaRepair.restoredAutomaticVisibility=true;
            }
        }
        video=verifiedMedia(video,proof,target,task.taskId);
        if(isPublicVideo(video)!==isPublicVideo(visibilityReference)||isEligible(video)!==isEligible(visibilityReference))throw fail('MEDIA_REPAIR_POLICY_CONFLICT','原视频还涉及推荐或屏蔽复核，本次未替换；请负责人单独确认');
        await ref.set(video);
        await identityRef.set({...plain(identity),reservedForRepair:false,completedAt:now()});
        await learning.invalidate(tx,entry.videoId,'原始同源素材已修复，旧素材上的分类样例需重新确认');
        await audit(tx,{id:task.workerId||'content_worker',displayName:'原片完整性修复',role:'worker'},'video.mediaRepaired',entry.videoId,before,video);
        if(task.repair.healthTargetId)await mediaHealth.repairCommittedIn(tx,task);
        return video;
    }
    async function resolveTaskMedia(params) {
        const initial=await optional(db.collection(COLLECTIONS.TASKS).doc(params.taskId));assertLease(initial,params);
        if(!['video','verify_media','repair_media'].includes(initial.kind))throw fail('INVALID_TASK','这类任务不需要验证视频素材');
        const isRepair=initial.kind==='repair_media',isVerify=initial.kind==='verify_media'||isRepair;
        const fileId=isVerify?initial.vodFileId:clean(params.vodFileId);
        const sourceId=isVerify?String(initial.sourceVideoId||''):clean(String(params.sourceId||initial.sourceVideoId||initial.checkpoint?.videoInfo?.aweme_id||''));
        if(!isVerify&&(!/^\d{5,40}$/.test(sourceId)||initial.sourceVideoId&&sourceId!==String(initial.sourceVideoId)))throw fail('MEDIA_IDENTITY_MISMATCH','视频来源编号与采集任务不一致');
        const asset=await authoritativeMedia(fileId);
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TASKS).doc(params.taskId),current=await optional(ref);assertLease(current,params);
            let video;
            if(isVerify) {
                video=await optional(tx.collection(TABLE.videos).doc(current.videoDocumentId));
                if(isRepair) {
                    const entry=assertRepairCurrent(video,current);
                    if(current.repair.healthTargetId)await mediaHealth.assertRepairIn(tx,current);
                    if(asset.vodURL!==current.asset.vodURL||asset.fileBytes!==entry.fileBytes)throw fail('MEDIA_TARGET_CHANGED','新原片素材已变化，请重新确认');
                } else if(!video||mediaFingerprint(video)!==current.mediaFingerprint||video.vodFileId!==fileId||clean(video.vodURL,3000)!==asset.vodURL)throw fail('MEDIA_TARGET_CHANGED','素材已变化，请重新检查当前素材');
            } else {
                video=first(await tx.collection(TABLE.videos).where({sourceAwemeId:db.command.in([sourceId,...(Number.isSafeInteger(Number(sourceId))?[Number(sourceId)]:[])])}).limit(1).get());
                if(video?.vodFileId&&video.vodFileId!==fileId)throw fail('MEDIA_IDENTITY_CONFLICT','该来源已关联其他素材，请在原视频中人工更换素材');
            }
            const expected=isVerify?Number(current.expectedDuration)||asset.duration||0:
                Number(params.expectedDuration??current.checkpoint?.videoInfo?.duration)||0;
            const targetVideo={...plain(video),videoId:video?.videoId||`content_${hash(`douyin:${sourceId}`).slice(0,32)}`,
                sourceAwemeId:sourceId,vodFileId:fileId,vodURL:asset.vodURL,mediaRevision:isRepair?(Number(video.mediaRevision)||0)+1:video?.vodURL&&video?.vodFileId?Number(video.mediaRevision)||0:(Number(video?.mediaRevision)||0)+1};
            const target={videoId:targetVideo.videoId,sourceId,vodFileId:fileId,vodURL:asset.vodURL,urlSha256:hash(asset.vodURL),expectedDuration:Math.max(0,expected),expectedFileBytes:asset.fileBytes,
                mediaRevision:targetVideo.mediaRevision,fingerprint:mediaFingerprint(targetVideo),leaseBinding:hash(current.leaseToken),resolvedAt:now()};
            const origin=video?.youtubeImport;
            if (isVerify && !isRepair && origin && origin.vodFileId === fileId) {
                if (asset.fileBytes && asset.fileBytes !== origin.bytes) throw fail('MEDIA_INTEGRITY_FAILED','云端原片大小与已登记样片不一致');
                Object.assign(target,{expectedSha256:origin.sha256,expectedFileBytes:origin.bytes});
            }
            if(isRepair)Object.assign(target,{expectedSha256:repairSpec(current).sha256,expectedFileBytes:repairSpec(current).fileBytes});
            await ref.set({...plain(current),checkpoint:{...(current.checkpoint||{}),mediaTarget:target},updatedAt:now()});
            const {leaseBinding,...publicTarget}=target;
            return {success:true,asset:{...asset,videoId:target.videoId,sourceId,expectedDuration:target.expectedDuration},mediaTarget:publicTarget};
        });
    }
    function missingFields(v) {
        return [!v.sourceURL&&'原始出处',!v.sourcePublishTime&&'原作时间',
            (!v.rightsStatus||v.rightsStatus==='unknown')&&'授权资料',
            (!v.categoryId||String(v.categoryId).startsWith('pending_'))&&'具体分类'].filter(Boolean);
    }
    function reviewClassification(v) {
        const score=v.qualityReview?.qualityScore;
        const numericScore=typeof score==='number'||typeof score==='string'&&!!score.trim();
        const qualityReview=v.qualityStatus==='hidden'||numericScore&&Number.isFinite(Number(score))&&Number(score)<40;
        const reasons=[![v.vodURL,v.videoURL,v.playURL].some(httpURL)&&'no_media',!httpURL(v.coverURL)&&'no_cover',
            qualityReview&&'quality_review',v.legacyCandidate&&'legacy_candidate'].filter(Boolean);
        const state=workflow(v);
        const verification=verificationView(v);
        const bucket=['published','offline','rejected'].includes(state)?state:verification.status==='failed'?'media_failed':
            ['pending','processing'].includes(verification.status)?'media_pending':reasons.length?'candidate_review':state==='draft'?'draft':'pending_review';
        return {reviewBucket:bucket,reviewReasons:reasons};
    }
    function needsAttention(v) {
        return reviewClassification(v).reviewBucket==='published'&&missingFields(v).length>0;
    }
    function videoView(v, actor) {
        const result = { ...v, workflowStatus:workflow(v), revision:Number(v.revision)||0,mediaRevision:Number(v.mediaRevision)||0,
            recommendationEligible:isEligible(v),...reviewClassification(v),missingFields:missingFields(v),mediaVerification:verificationView(v) };
        if (actor.role === 'editor') {
            for (const key of ['_id','searchText','baseWeight','rankingBreakdown','classificationHit','addedBy','sourceAuthorId']) delete result[key];
        }
        return result;
    }
    function actorSummary(actor) {
        return { id:actor.accountId||actor.id, username:actor.username||'owner',displayName:actor.displayName||'管理员',role:actor.role,
            appUserId:actor.appUserId||'',loginMethod:actor.loginMethod||actor.kind||'' };
    }
    function mutationView(response,actor){return response?.video?{...response,video:videoView(response.video,actor)}:response;}
    function taskView(task,actor) {
        const {leaseToken,workerId,youtubeClassification,...row}=plain(task);
        if(actor.role==='editor')delete row.checkpoint;
        return row;
    }
    async function dailyStatus(execution,includeItems) {
        const result=await daily.status(execution,includeItems===true);
        result.independentRunSupported=true;
        if(automaticCatalogDiscovery)result.automaticCatalogDiscovery=true;
        if(includeItems!==true)return result;
        const runs=[result.day,result.manualRun].filter(Boolean);
        const refs=runs.flatMap(run=>run.itemRefs||[]);
        try {
            const youtube=new Map((await youtubeChannels.runTasks([...new Set(refs.filter(r=>r.platform==='youtube').map(r=>r.source))])).map(t=>[t.source,t]));
            for(const run of runs){
                const rows=new Map((run.itemRefs||[]).map(r=>[r.platform+':'+r.source,r]));
                const douyin=new Map();
                if(run.startedAt&&(run.goal?.douyin>0||[...rows.values()].some(r=>r.platform==='douyin'))){
                    const query=()=>db.collection(COLLECTIONS.TASKS).where({kind:'video',dailyDate:run.runId||run.date}).orderBy('_id','asc');
                    for(let offset=0;offset<200;offset+=100){
                        const {data}=await query().skip(offset).limit(100).get();
                        for(const t of data){
                            if(!t.sourceVideoId)continue;
                            douyin.set(t.sourceVideoId,t);
                            const key='douyin:'+t.sourceVideoId;
                            if(!rows.has(key))rows.set(key,{platform:'douyin',source:t.sourceVideoId,phase:'released'});
                        }
                        if(data.length<100)break;
                        if(offset===100)run.itemsLimited=true;
                    }
                }
                run.items=[...rows.values()].map(row=>{
                    const t=row.platform==='youtube'?youtube.get(row.source):douyin.get(row.source);
                    const title=clean(t?.title||t?.checkpoint?.videoInfo?.desc||t?.checkpoint?.videoInfo?.title,500);
                    const {platform,source,phase}=row;
                    const item={platform,source,title,phase,taskState:t?.state||t?.status||'',
                        videoId:row.videoId||t?.videoId||t?.resultVideoId||'',updatedAt:Math.max(t?.updatedAt||0,t?.deliveryReceipt?.seenAt||0,row.updatedAt||0,row.reservedAt||0)||null,
                        publishedAtDelivery:typeof row.published==='boolean'?row.published:null,
                        ...(t?.deliveryReceipt?{deliveryReceipt:t.deliveryReceipt}:{}),
                        ...(row.downloadIssue?{downloadIssue:row.downloadIssue}:{}),
                        ...(row.checkStalled?{checkStalled:true}:{}),
                        ...(platform==='youtube'&&phase==='reserved'?{reservedAt:row.reservedAt||null,
                            downloadReceiptOverdue:Number.isFinite(row.reservedAt)&&now()-row.reservedAt>=60*60000&&!(t?.deliveryReceipt?.seenAt>=row.reservedAt)}:{}),
                        ...(phase==='uploading'?{uploadRequestedAt:row.uploadRequestedAt||null,uploadStalled:row.uploadStalled===true}:{})};
                    if(platform==='douyin'){
                        item.taskStage=clean(t?.stage,80);
                        if(t?.publicationIssue)item.publicationIssue=clean(t.publicationIssue,200);
                    }
                    return item;
                });
                const videoIds=[...new Set(run.items.map(i=>i.videoId).filter(Boolean))];
                const videos=new Map();
                for(let offset=0;offset<videoIds.length;offset+=20){
                    const {data}=await db.collection(TABLE.videos).where({videoId:db.command.in(videoIds.slice(offset,offset+20))}).limit(20).get();
                    for(const video of data)videos.set(video.videoId,video);
                }
                for(const item of run.items){
                    const video=videos.get(item.videoId);
                    if(video){
                        item.title=item.title||clean(video.title,500);item.mediaState=verificationView(video).status;
                        const score=qualityValue(video.qualityReview);
                        if(score!==null&&score>=0&&score<=100)item.qualityScore=score;
                        if(video.publicationIssue)item.publicationIssue=clean(video.publicationIssue,200);
                    }
                }
            }
            result.itemsStatus='available';
        }catch{result.itemsStatus='unavailable';}
        finally{for(const run of runs)delete run.itemRefs;}
        return result;
    }
    function candidateVideo(candidate) {
        return { ...candidate,videoId:`candidate_${candidate._id}`,candidateId:candidate._id,
            sourceAwemeId:String(candidate.awemeId||''),sourcePlatform:'douyin',sourceVideoId:String(candidate.awemeId||''),
            sourceURL:candidate.sourceURL||(/^\d+$/.test(String(candidate.awemeId||''))?`https://www.douyin.com/video/${candidate.awemeId}`:''),
            workflowStatus:candidate.workbenchStatus||'pending_review',status:'unpublished',isAuthorized:false,
            revision:Number(candidate.revision)||0,vodURL:'',vodFileId:'',categoryId:'',parentCategoryId:'',
            rightsStatus:candidate.rightsStatus||'unknown',contentMetadata:candidate.contentMetadata||{reviewStatus:'unreviewed'},
            qualityStatus:'hidden',legacyCandidate:true };
    }
    async function inventory() {
        const [videos,candidates]=await Promise.all([all(TABLE.videos),all(TABLE.candidates)]);
        const identities=new Set(videos.filter(v=>v.sourceAwemeId||(!v.sourcePlatform||v.sourcePlatform==='douyin')&&v.sourceVideoId)
            .map(v=>String(v.sourceAwemeId||v.sourceVideoId)));
        const rows=[...videos];
        candidates.sort((a,b)=>timestamp(b.updatedAt)-timestamp(a.updatedAt)||String(a._id).localeCompare(String(b._id)));
        for(const candidate of candidates) {
            const sourceId=String(candidate.awemeId||'');
            if(sourceId&&identities.has(sourceId))continue;
            if(sourceId)identities.add(sourceId);
            rows.push(candidateVideo(candidate));
        }
        return rows;
    }
    function overview(rows) {
        const result={total:rows.length,pending_review:0,candidate_review:0,media_pending:0,media_failed:0,draft:0,published:0,offline:0,rejected:0,needs_attention:0};
        for(const row of rows) {
            const bucket=reviewClassification(row).reviewBucket;
            if(!['media_pending','media_failed'].includes(bucket))result[bucket]++;
            const status=verificationView(row).status;
            if(status==='failed')result.media_failed++;
            else if(['pending','processing'].includes(status))result.media_pending++;
            if(needsAttention(row))result.needs_attention++;
        }
        return result;
    }
    function filteredInventory(rows,params={}) {
        const q=clean(params.query).toLowerCase();
        return rows.filter(v=>(!q||[v.title,v.description,v.contentSummary,v.sourceAuthorName,...(v.tags||[])].filter(Boolean).join(' ').toLowerCase().includes(q))&&
            (!params.status||params.status==='all'||(params.status==='needs_attention'?needsAttention(v):
                params.status==='media_failed'?verificationView(v).status==='failed':params.status==='media_pending'?['pending','processing'].includes(verificationView(v).status):reviewClassification(v).reviewBucket===params.status))&&
            (!params.categoryId||v.categoryId===params.categoryId||v.parentCategoryId===params.categoryId)&&(!params.coachId||v.coachId===params.coachId))
            .sort((a,b)=>timestamp(b.updatedAt||b.addedAt||b.publishTime)-timestamp(a.updatedAt||a.addedAt||a.publishTime));
    }
    async function findVideo(videoId) {
        const saved=await byId(TABLE.videos,videoId,'videoId');
        if(saved)return saved;
        if(typeof videoId==='string'&&videoId.startsWith('candidate_')) {
            const candidate=await optional(db.collection(TABLE.candidates).doc(videoId.slice(10)));
            if(candidate)return candidateVideo(candidate);
        }
        return null;
    }
    function auditSafe(value,depth=0) {
        if(depth>8)return '[省略]';
        if(value instanceof Date)return value;
        if(Array.isArray(value))return value.slice(0,100).map(item=>auditSafe(item,depth+1));
        if(!value||typeof value!=='object')return value;
        return Object.fromEntries(Object.entries(value).filter(([key])=>!/password|passwd|secret|token|admin.?key|credential/i.test(key))
            .map(([key,item])=>[key,auditSafe(item,depth+1)]));
    }
    async function audit(tx, actor, action, targetId, before, after) {
        if(action.startsWith('video.')&&action!=='video.questions'&&after?.videoId&&
            (JSON.stringify(before?.questions||[])!==JSON.stringify(after.questions||[])||before?.coachId!==after.coachId||isPublicVideo(before)!==isPublicVideo(after))) {
            await questions.syncVideoIn(tx,after);
        }
        const entry = { id:crypto.randomUUID(),actor:actorSummary(actor),action,targetId,
            before:before ? auditSafe(plain(before)) : null,after:after ? auditSafe(plain(after)) : null,createdAt:now() };
        await tx.collection(COLLECTIONS.AUDIT).doc(entry.id).set(entry);
    }
    function checkRevision(current, params) {
        const supplied = params.expectedRevision ?? params.video?.revision;
        if (supplied === undefined && params.expectedUpdatedAt === undefined) throw fail('EDIT_CONFLICT','请重新打开内容后再保存');
        if (supplied !== undefined && Number(supplied)!==(Number(current.revision)||0)) throw fail('EDIT_CONFLICT','其他人已更新这条内容，请重新打开后再保存');
        if (params.expectedUpdatedAt !== undefined && timestamp(params.expectedUpdatedAt)!==timestamp(current.updatedAt)) throw fail('EDIT_CONFLICT','内容已更新，请重新打开后再保存');
    }
    async function options() {
        const [categories,coaches] = await Promise.all([all(TABLE.categories),all(TABLE.coaches)]);
        const taxonomy = Object.fromEntries(Object.entries(TAXONOMY).map(([key,values]) => [key,values.map(([id,name])=>({id,name,label:name}))]));
        return {success:true,categories:categories.sort((a,b)=>(a.sortOrder||99)-(b.sortOrder||99)),coaches,
            ...taxonomy,taxonomy,
            qualityStatuses:[{id:'standard',name:'普通'},{id:'premium',name:'优质'},{id:'hidden',name:'待复核'}],
            rightsStatuses:[{id:'unknown',name:'资料待补'},{id:'authorized',name:'已获授权'},{id:'owned',name:'自有内容'},{id:'restricted',name:'限制使用'},{id:'expired',name:'授权过期'}] };
    }
    async function normalizeVideo(input, current, actor, { worker=false, storage=db }={}) {
        const allowed = ['title','description','categoryId','coachId','tags','coverURL','duration','resolution',
            'sourceURL','sourcePublishTime','rightsStatus','rightsEvidence','contentMetadata','qualityReview','qualityStatus','contentSummary'];
        if (worker || actor?.role !== 'editor') allowed.push('vodURL','vodFileId','sourceAwemeId','sourcePlatform','sourceVideoId','sourceAuthorId','sourceAuthorName','priorityTier','featuredUntil','proposedCoach');
        const patch = {};
        for (const key of allowed) if (input[key]!==undefined) patch[key]=input[key];
        for (const key of ['title','description','rightsEvidence','contentSummary']) if (patch[key]!==undefined) patch[key]=clean(patch[key],key==='title'?500:key==='contentSummary'?2000:4000);
        for (const key of ['sourceURL','coverURL','vodURL']) if (patch[key]!==undefined) {
            patch[key]=clean(patch[key],3000);
            if (patch[key] && !/^https?:\/\//i.test(patch[key])) throw fail('INVALID_URL','请使用有效的网页或素材链接');
        }
        if (patch.duration!==undefined) patch.duration=Math.max(0,Math.min(86400,Number(patch.duration)||0));
        if (patch.tags!==undefined) patch.tags=list(patch.tags).filter(t=>!['官方','官方合作','精选','精选教练','官方合作教练'].includes(t));
        if (patch.categoryId!==undefined) {
            patch.categoryId=clean(patch.categoryId);
            const category=patch.categoryId ? await byId(TABLE.categories,patch.categoryId,'id',storage) : null;
            if (patch.categoryId && (!category || !category.parentId)) throw fail('CATEGORY_REQUIRED','请选择一个已有的二级分类');
            patch.parentCategoryId=category?.parentId||'';
        }
        const merged={...current,...patch};
        if (merged.coachId) {
            const coach=await byId(TABLE.coaches,merged.coachId,'id',storage);
            if (!coach) throw fail('COACH_REQUIRED','所选作者不存在，请重新选择');
            merged.coachName=coach.name;
            patch.sourceType=coach.tier==='official_partner'?'official':coach.tier==='pending'?'discovered':'curated';
            patch.baseWeight=Math.max({official:100,curated:50,discovered:10}[patch.sourceType],
                {editor_high:85,editor_featured:110}[merged.priorityTier]||0);
        }
        const sourceMeta={...(current.contentMetadata||{}),...(patch.contentMetadata||{})};
        if (patch.contentMetadata && !worker) {
            sourceMeta.reviewedBy=sourceMeta.reviewStatus==='reviewed' ? (actor.accountId||actor.id) : '';
            sourceMeta.reviewedAt=sourceMeta.reviewStatus==='reviewed' ? new Date(now()).toISOString() : null;
        }
        const quality={...(current.qualityReview||{}),...(patch.qualityReview||{})};
        const manualScore=!worker&&patch.qualityReview;
        if(manualScore) {
            const supplied=Object.prototype.hasOwnProperty.call(patch.qualityReview,'qualityScore');
            const score=qualityValue(supplied?patch.qualityReview:current.qualityReview);
            if(score===null||score<0||score>100)throw fail('INVALID_QUALITY_SCORE','评分需要是 0—100 之间的数值');
            quality.qualityScore=score;quality.source='manual_review';
            if(patch.qualityReview.reason===undefined&&!manualQuality(current.qualityReview))quality.reason='';
            quality.reviewedBy=actor.accountId||actor.id;quality.reviewedAt=new Date(now()).toISOString();
            // Keep the original automated assessment as server-owned evidence.
            // Clients cannot supply or replace this baseline through SaveVideo.
            if(!current.aiQualityReview&&qualityValue(current.qualityReview)!==null&&!manualQuality(current.qualityReview)) {
                patch.aiQualityReview={...current.qualityReview};
            }
            merged.qualityStatus=score<40?'hidden':score>=75?'premium':'standard';
        }
        const metadata=normalizeContentMetadata({...merged,contentMetadata:sourceMeta,qualityReview:quality},new Date(now()));
        for (const key of ['contentId','sourcePlatform','sourceVideoId','sourcePublishTime','qualityReview','qualityStatus','contentMetadata','rightsStatus','rightsEvidence']) patch[key]=metadata[key];
        patch.contentMetadata.reviewedAt=sourceMeta.reviewedAt||null;
        // Ordinary metadata normalization must not release existing moderation blocks.
        if(REVIEW_BLOCKS.has(current.contentMetadata?.reviewStatus))patch.contentMetadata={...current.contentMetadata};
        if(REVIEW_BLOCKS.has(current.qualityReview?.status))patch.qualityReview.status=current.qualityReview.status;
        if(['rejected','blocked','removed'].includes(current.qualityStatus))patch.qualityStatus=current.qualityStatus;
        // Original availability is immutable, even when an old record is repaired.
        patch.firstAvailableAt=current.firstAvailableAt||current.publishTime||null;
        const questionFields=await questions.prepareVideoIn(storage,{...merged,...patch},{previousVideo:current,
            ...(!worker&&Object.prototype.hasOwnProperty.call(input,'questionIds')?{questionIds:input.questionIds}:{})});
        if(Object.prototype.hasOwnProperty.call(questionFields,'questions'))patch.questions=questionFields.questions;
        patch.searchText=questionFields.searchText;
        return patch;
    }
    async function saveVideo(params,actor,trustedUpload=null) {
        if (!params.videoId) throw fail('VIDEO_REQUIRED','请先选择要编辑的视频');
        const found=await byId(TABLE.videos,params.videoId,'videoId');
        if (!found) throw fail('VIDEO_NOT_FOUND','视频不存在');
        let confirmed=trustedUpload;
        if(!confirmed&&actor.role!=='editor'&&['vodFileId','vodURL'].some(key=>params.video?.[key]!==undefined&&String(params.video[key]||'')!==String(found[key]||''))) {
            confirmed=await authoritativeMedia(params.video?.vodFileId||found.vodFileId);
        }
        return authorizedTransaction(actor,'content.edit',async (tx,actor)=>{
            const mutation=await learning.mutation(tx,actor,'video.save',params.clientMutationId,{videoId:params.videoId,video:params.video});
            if(mutation?.response)return mutationView(mutation.response,actor);
            const current=await optional(tx.collection(TABLE.videos).doc(found._id));
            if (!current) throw fail('VIDEO_NOT_FOUND','视频不存在');
            checkRevision(current,params);
            const patch=await normalizeVideo({...params.video,...(confirmed||{})},current,actor,{storage:tx});
            if(confirmed) {
                Object.assign(patch,confirmed);
                patch.contentId=normalizeContentMetadata({...current,...patch},new Date(now())).contentId;
            }
            if(workflow(current)==='published' && (params.video?.categoryId===''||params.video?.coachId==='')) {
                throw fail('LIVE_CONTENT_REQUIRED','已发布视频需保留作者和分类；如需重新整理，请先下架');
            }
            let saved={...plain(current),...patch,revision:(Number(current.revision)||0)+1,updatedAt:now(),updatedBy:actor.accountId||actor.id};
            if(current.youtubeImport?.autoPublishCatalog && current.youtubeClassificationStatus==='pending' &&
                (current.revision===1 || current.catalogTextEditRevision===current.revision) && !confirmed &&
                Object.keys(params.video||{}).every(k=>['title','description','tags'].includes(k)))
                saved.catalogTextEditRevision=saved.revision;
            if(current.youtubeClassificationStatus && (patch.categoryId!==undefined && patch.categoryId!==current.categoryId ||
                params.video?.contentMetadata?.reviewStatus==='reviewed'))saved.youtubeClassificationStatus='manual';
            const mediaChanged=['vodFileId','vodURL'].some(key=>patch[key]!==undefined&&String(patch[key]||'')!==String(current[key]||''));
            if(mediaChanged) {
                saved.workflowStatus='pending_review';saved.status='unpublished';saved.isAuthorized=false;
                saved.contentMetadata={...saved.contentMetadata,reviewStatus:'unreviewed',reviewedBy:'',reviewedAt:null,evidence:'title_description'};
                saved.contentMetadata.reviewStatus=REVIEW_BLOCKS.has(current.contentMetadata?.reviewStatus)?current.contentMetadata.reviewStatus:'unreviewed';
                saved.qualityReview={source:'unspecified',reviewedBy:'',reviewedAt:null,evidence:'title_description',
                    ...(REVIEW_BLOCKS.has(current.qualityReview?.status)?{status:current.qualityReview.status}:{})};
                saved.qualityStatus=['rejected','blocked','removed'].includes(current.qualityStatus)?current.qualityStatus:'standard';
                saved.aiQualityReview=null;
            } else if(workflow(current)==='published'&&!isPublicVideo(saved)) {
                saved.workflowStatus='offline';saved.status='offline';saved.isAuthorized=false;
                saved.offlineReason='质量结论或使用权状态需要复核';
            }
            if(mediaChanged||mediaSource(saved)!==mediaSource(current)) {
                saved.mediaRevision=(Number(current.mediaRevision)||0)+1;saved.mediaIntegrity=null;
                if(saved.youtubeClassificationStatus==='pending')saved.youtubeClassificationStatus='needs_review';
                saved.mediaExpectedDuration=confirmed?.duration??current.mediaExpectedDuration??saved.duration??0;
                saved=await enqueueVerification(tx,{...saved,_id:found._id},actor);
            }
            await tx.collection(TABLE.videos).doc(found._id).set(saved);
            if(mediaChanged||fingerprint(current)!==fingerprint(saved))await learning.invalidate(tx,saved.videoId,'素材、分类或内容摘要已变化');
            const feedback=mediaChanged?null:await learning.feedback(tx,actor,current,saved);
            await audit(tx,actor,'video.save',params.videoId,current,saved);
            const response={success:true,video:videoView(saved,actor),feedback};await learning.saveMutation(mutation,response);return response;
        });
    }
    async function refreshMediaInfo(params,actor) {
        if(!params.videoId)throw fail('VIDEO_REQUIRED','请先选择要修复的视频');
        const found=await findVideo(params.videoId);
        if(!found)throw fail('VIDEO_NOT_FOUND','视频不存在');
        if(!found.vodFileId)throw fail('MEDIA_FILE_ID_REQUIRED','这条视频缺少素材编号，请重新上传或从原链接重新获取素材');
        checkRevision(found,params);
        if(typeof mediaInfo!=='function')throw fail('MEDIA_UNCONFIRMED','视频资料读取服务暂不可用，请联系负责人');
        let info;
        try { info=await mediaInfo({fileId:found.vodFileId}); }
        catch(_) { throw fail('MEDIA_UNCONFIRMED','视频资料暂时读取失败，请稍后重试'); }
        if(!info||info.success===false)throw fail('MEDIA_NOT_FOUND','云端未找到可用的视频素材，请重新上传或从原链接重新获取素材');
        const data=info.mediaInfo||info.info||info;
        const url=clean(data.vodURL||data.mediaUrl||data.url,3000);
        if(!/^https?:\/\//i.test(url))throw fail('MEDIA_NOT_FOUND','这份素材还没有可播放地址，请稍后重试或重新获取素材');
        trustedMediaURL(url);
        const patch={vodURL:url},cover=clean(data.coverURL||data.coverUrl,3000),duration=Number(data.duration);
        if(/^https?:\/\//i.test(cover))patch.coverURL=cover;
        if(Number.isFinite(duration)&&duration>0&&duration<=86400)patch.duration=duration;
        if(clean(data.resolution,50))patch.resolution=clean(data.resolution,50);
        return authorizedTransaction(actor,'content.edit',async(tx,actor)=>{
            const ref=tx.collection(TABLE.videos).doc(found._id),current=await optional(ref);
            if(!current)throw fail('VIDEO_NOT_FOUND','视频不存在');
            checkRevision(current,params);
            if(current.vodFileId!==found.vodFileId)throw fail('EDIT_CONFLICT','视频素材已由其他人更换，请重新打开后再修复');
            let saved={...plain(current),...patch,revision:(Number(current.revision)||0)+1,updatedAt:now(),updatedBy:actor.accountId||actor.id};
            if(url!==current.vodURL) {
                saved.mediaRevision=(Number(current.mediaRevision)||0)+1;saved.mediaIntegrity=null;
                saved.mediaExpectedDuration=current.mediaExpectedDuration??saved.duration??0;
                saved=await enqueueVerification(tx,{...saved,_id:found._id},actor);
            }
            await ref.set(saved);await audit(tx,actor,'video.refreshMediaInfo',params.videoId,current,saved);
            return {success:true,video:videoView(saved,actor)};
        });
    }
    async function scheduledCategory(tx,input,suggestion) {
        const title=clean(input.title,500),subject=title.split('#')[0].trim()||title;
        const topic=subject+' '+clean(input.contentSummary,2000);
        const candidates=[[clean(suggestion),'id']];
        for(const [pattern,name] of [[/沙坑/,'沙坑'],[/推杆/,'推杆'],[/一号木/,'一号木'],[/重心转移/,'重心转移'],[/握杆/,'握杆技巧'],[/短切/,'短切技术'],[/挥杆|高尔夫教学|上杆|下杆|击球|铁杆|练球/,'综合教学']]){
            if(pattern.test(topic))candidates.push([name,'name']);
        }
        for(const [value,key] of candidates){
            if(!value)continue;
            const category=await byId(TABLE.categories,value,key,tx);
            if(category?.parentId&&!category.id.startsWith('pending_')&&!category.parentId.startsWith('pending_'))return category.id;
        }
        return '';
    }
    async function importPublishIssue(tx,v) {
        if (v.youtubeImport?.privateReviewOnly) return '合作授权仅供私有审看';
        if(workflow(v)!=='pending_review'||v.deleted||v.blocked||v.isBlocked||
            ['hidden','removed','deleted','offline','rejected','blocked'].includes(v.status)||
            REVIEW_BLOCKS.has(v.moderationStatus)||REVIEW_BLOCKS.has(v.contentMetadata?.reviewStatus))return '内容已下架或受限';
        if(['expired','restricted'].includes(v.rightsStatus))return '使用权受限';
        if(REVIEW_BLOCKS.has(v.qualityStatus)||REVIEW_BLOCKS.has(v.qualityReview?.status)||qualityValue(v.qualityReview)===null||qualityValue(v.qualityReview)<40)return '质量初筛未通过';
        if(!validIntegrity(v)||!/^https:\/\//i.test(v.vodURL||''))return '素材未通过完整性检查';
        if(!clean(v.title)||['待补充标题','待整理视频'].includes(v.title)||!httpURL(v.coverURL))return '缺标题或封面';
        if(!v.coachId||!await byId(TABLE.coaches,v.coachId,'id',tx))return '作者未关联';
        const category=v.categoryId&&await byId(TABLE.categories,v.categoryId,'id',tx);
        if(!category?.parentId||category.id.startsWith('pending_')||category.parentId.startsWith('pending_'))return '缺有效二级分类';
        return '';
    }
    async function publishImportIn(tx,documentId,current,actor,source) {
        const stamp=now(),who=actor.accountId||actor.id;
        const saved={...plain(current),workflowStatus:'published',status:'published',isAuthorized:true,
            publishTime:current.publishTime||new Date(stamp).toISOString(),firstAvailableAt:current.firstAvailableAt||current.publishTime||new Date(stamp).toISOString(),
            publishedAt:stamp,publishedBy:who,publicationSource:source,updatedAt:stamp,updatedBy:who,revision:(Number(current.revision)||0)+1};
        await tx.collection(TABLE.videos).doc(documentId).set(saved);
        await audit(tx,actor,'video.publishImport',saved.videoId,current,saved);
        return saved;
    }
    async function automaticPublicationIssue(tx,video,runId,platform,sourceId) {
        const issue=await importPublishIssue(tx,video);
        if(issue)return issue;
        // The matching publication receipt is written in this same transaction.
        // A late upload can keep its cloud asset even when a replacement won the last seat.
        if(!await daily.canPublish(tx,runId,platform,sourceId,video.videoId))return '本批没有可用的公开名额，已保留成片';
        return '';
    }
    async function finishCatalogPublication(tx,task,existing,video,review) {
        const origin=existing.youtubeImport;
        if (!origin?.autoPublishCatalog || !origin.privateReviewOnly ||
            workflow(existing)!=='pending_review' || existing.deleted) return video;
        const hold=reason=>({...video,publicationIssue:reason});
        if (!Number.isInteger(existing.revision) || (existing.revision!==1 && existing.catalogTextEditRevision!==existing.revision) || existing.youtubeClassificationStatus!=='pending')
            return hold('资料已由运营编辑，等待人工复核');
        if (!task.youtubeClassification?.screenForPublication || origin.vodFileId!==video.vodFileId ||
            origin.sourceVideoId!==video.sourceVideoId || video.rightsStatus!=='authorized' ||
            !await youtubeChannels.canAutoPublishCatalog(tx,origin))
            return hold('当前频道或作品许可未涵盖 App 自动发布');
        const score=review?.qualityScore;
        if (!Number.isFinite(score) || score<0 || score>100 || !['llm','heuristic'].includes(review.source) ||
            !['hidden','standard','premium'].includes(review.qualityStatus))
            return hold('质量初筛尚无有效评分');
        video={...video,qualityStatus:review.qualityStatus,qualityReview:{qualityScore:score,
            qualityStatus:review.qualityStatus,source:review.source,reason:clean(review.reason,200),evidence:'title_description'}};
        if (!await youtubeChannels.usableCategory(tx,video.categoryId)) return hold('缺有效二级分类');
        const cleared={...video,youtubeImport:{...origin,privateReviewOnly:false}};
        const issue=await automaticPublicationIssue(tx,cleared,origin.dailyDate,'youtube',origin.sourceVideoId);
        if (issue)return hold(issue);
        return publishImportIn(tx,task.videoDocumentId,cleared,
            {id:'content_worker',displayName:'YouTube 自动采集',role:'worker'},'youtube_catalog');
    }
    async function publishReadyImport(params,actor) {
        const found=await findVideo(params.videoId);
        if(!found||found.legacyCandidate)throw fail('VIDEO_NOT_FOUND','没有这条已采集视频');
        return authorizedTransaction(actor,'content.publish',async(tx,actor)=>{
            const current=await optional(tx.collection(TABLE.videos).doc(found._id));
            if(!current||!current.taskId||current.taskId!==params.taskId||!params.sourceId||mediaSource(current)!==params.sourceId)
                throw fail('IMPORT_MISMATCH','采集任务或来源不匹配');
            const task=await optional(tx.collection(COLLECTIONS.TASKS).doc(current.taskId));
            if(task?.kind!=='video'||task.status!=='completed'||task.resultVideoId!==current.videoId)throw fail('IMPORT_MISMATCH','采集没有完成');
            if(isPublicVideo(current)&&workflow(current)==='published')return {success:true,video:videoView(current,actor),duplicate:true};
            checkRevision(current,params);
            const issue=await importPublishIssue(tx,current);
            if(issue)throw fail('IMPORT_NOT_READY',issue);
            const saved=await publishImportIn(tx,found._id,current,actor,'operator_import');
            return {success:true,video:videoView(saved,actor)};
        });
    }
    async function setVisibility(params,actor,mode) {
        const found=await findVideo(params.videoId);
        if (!found) throw fail('VIDEO_NOT_FOUND','视频不存在');
        if(found.legacyCandidate) {
            if(!['rejected','pending_review'].includes(mode))throw fail('MEDIA_REQUIRED','请先获取视频素材，再完成审看与发布');
            return authorizedTransaction(actor,'content.review',async(tx,actor)=>{
                const ref=tx.collection(TABLE.candidates).doc(found.candidateId),current=await optional(ref);
                if(!current)throw fail('VIDEO_NOT_FOUND','候选内容不存在');
                checkRevision(current,params);
                const saved={...plain(current),workbenchStatus:mode,revision:(Number(current.revision)||0)+1,
                    rejectionReason:mode==='rejected'?clean(params.reason,1000):'',updatedAt:now(),updatedBy:actor.accountId||actor.id};
                await ref.set(saved);await audit(tx,actor,mode==='rejected'?'video.reject':'video.restore',params.videoId,current,saved);
                return {success:true,video:videoView(candidateVideo({...saved,_id:found.candidateId}),actor)};
            });
        }
        const result=await authorizedTransaction(actor,mode==='rejected'?'content.review':'content.publish',async (tx,actor)=>{
            const current=await optional(tx.collection(TABLE.videos).doc(found._id));
            if (!current) throw fail('VIDEO_NOT_FOUND','视频不存在');
            checkRevision(current,params);
            const patch=await normalizeVideo({},current,actor,{storage:tx});
            if (mode==='published') {
                if (current.youtubeImport?.privateReviewOnly) throw fail('PRIVATE_REVIEW_ONLY','该授权仅供私有审看');
                if (current.youtubeImport?.autoPublishCatalog && !await youtubeChannels.canAutoPublishCatalog(tx,current.youtubeImport))
                    throw fail('RIGHTS_RESTRICTED','当前频道或作品许可未涵盖 App 发布');
                if (!clean(current.title)||!/^https:\/\//i.test(current.vodURL||'')) throw fail('MEDIA_REQUIRED','请补齐标题和可播放的视频');
                const category=await byId(TABLE.categories,current.categoryId,'id',tx);
                if (!category?.parentId || /^pending_/.test(category.id)||/^pending_/.test(category.parentId)) throw fail('CATEGORY_REQUIRED','请先选择具体的二级分类');
                if (!current.coachId) throw fail('COACH_REQUIRED','请先关联作者档案');
                if(REVIEW_BLOCKS.has(current.contentMetadata?.reviewStatus))throw fail('CONTENT_REVIEW_RESTRICTED','这条内容已被屏蔽或不采用，请负责人先核对处理');
                if (['restricted','expired'].includes(current.rightsStatus)) throw fail('RIGHTS_RESTRICTED','当前授权状态不允许发布');
                const score=current.qualityReview?.qualityScore;
                if (REVIEW_BLOCKS.has(current.qualityStatus)||REVIEW_BLOCKS.has(current.qualityReview?.status)||score!=null&&score!==''&&Number.isFinite(Number(score))&&Number(score)<40) throw fail('QUALITY_REVIEW_REQUIRED','请先完成人工质量复核，确认是否适合发布');
                if((current.mediaIntegrityRequired||workflow(current)!=='published')&&!validIntegrity(current)) {
                    const queued=await enqueueVerification(tx,current,actor);
                    await tx.collection(TABLE.videos).doc(found._id).set(queued);
                    await audit(tx,actor,'video.verifyMediaQueued',params.videoId,current,queued);
                    return {integrityPending:true,failed:queued.mediaIntegrityStatus==='failed'};
                }
            }
            const saved={...plain(current),...patch,workflowStatus:mode,
                status:mode==='published'?'published':mode==='pending_review'?'unpublished':mode,
                isAuthorized:mode==='published',deleted:false,revision:(Number(current.revision)||0)+1,
                updatedAt:now(),updatedBy:actor.accountId||actor.id};
            if(mode==='rejected')saved.rejectionReason=clean(params.reason,1000)||'不适合收录';
            if(mode==='published') {
                saved.contentMetadata={...saved.contentMetadata,reviewStatus:'reviewed',reviewedBy:actor.accountId||actor.id,reviewedAt:new Date(now()).toISOString(),evidence:'manual_review'};
                saved.firstAvailableAt=current.firstAvailableAt||current.publishTime||new Date(now()).toISOString();
                saved.publishTime=current.publishTime||new Date(now()).toISOString();
                saved.publishedBy=actor.accountId||actor.id;saved.publishedAt=now();
            }
            await tx.collection(TABLE.videos).doc(found._id).set(saved);
            await audit(tx,actor,({published:'video.publish',offline:'video.offline',pending_review:'video.restore',rejected:'video.reject'})[mode],params.videoId,current,saved);
            return {success:true,video:videoView(saved,actor)};
        });
        if(result.integrityPending)throw fail(result.failed?'MEDIA_INTEGRITY_FAILED':'MEDIA_CHECK_PENDING',result.failed?'素材检查未通过，请重试或重新上传':'素材正在完整性检查，通过后才能发布');
        return result;
    }
    async function storeDraft(tx,input,{actor,taskId,mediaProof,mediaTarget,youtubeImport,youtubeClassification}={}) {
        input={...input};
        if(actor?.role==='editor')for(const key of ['sourceAwemeId','sourceVideoId','sourcePlatform','sourceAuthorId','sourceAuthorName','priorityTier','featuredUntil','proposedCoach'])delete input[key];
        if(input.sourceAwemeId)input.sourcePlatform='douyin';
        else if(input.sourcePlatform)input.sourcePlatform=clean(input.sourcePlatform,40).toLowerCase();
        const source=input.sourceAwemeId||input.sourceVideoId;
        const identity=youtubeImport ? JSON.stringify([youtubeImport.orgId,'youtube',source])
            : source ? `${input.sourcePlatform||'douyin'}:${source}` : input.vodFileId ? `vod:${input.vodFileId}` : null;
        const stableId=identity ? hash(identity) : crypto.randomUUID();
        const ref=tx.collection(COLLECTIONS.IDENTITIES).doc(stableId);
        const acting=actor||{id:'content_worker',username:'content_worker',displayName:'采集任务',role:'worker'};
        async function existingResult(existing) {
            if (youtubeImport || existing.youtubeImport) {
                const previous=existing.youtubeImport;
                if (!youtubeImport || !previous || existing.sourceVideoId !== source ||
                    existing.sourcePlatform !== 'youtube' || existing.vodFileId !== input.vodFileId ||
                    previous.orgId !== youtubeImport.orgId || previous.channelId !== youtubeImport.channelId ||
                    previous.vodFileId !== input.vodFileId || previous.sha256 !== youtubeImport.sha256 ||
                    previous.bytes !== youtubeImport.bytes || previous.seconds !== youtubeImport.seconds)
                    throw fail('MEDIA_IDENTITY_CONFLICT','该素材或来源已有其他导入记录');
                return {video:existing,duplicate:true};
            }
            if(input.vodFileId&&existing.vodFileId&&input.vodFileId!==existing.vodFileId||
                mediaProof&&existing.vodURL&&input.vodURL&&input.vodURL!==existing.vodURL)throw fail('MEDIA_IDENTITY_CONFLICT','该来源已关联其他素材，请在原视频中人工更换素材');
            // A previous checkpoint may have registered the source before media was ready.
            // Fill missing media only; retries never change publication or human review.
            const media={};
            for(const key of ['vodURL','vodFileId','coverURL','duration']) {
                if(!existing[key]&&input[key])media[key]=input[key];
            }
            if(!Object.keys(media).length) {
                if(!mediaProof)return {video:existing,duplicate:true};
                const checked=verifiedMedia(plain(existing),mediaProof,mediaTarget,taskId);
                await tx.collection(TABLE.videos).doc(existing._id||existing.videoId).set(checked);
                await audit(tx,acting,'video.mediaVerified',existing.videoId,existing,checked);
                return {video:checked,duplicate:true};
            }
            if(media.vodURL&&!/^https:\/\//i.test(media.vodURL))throw fail('MEDIA_REQUIRED','请使用可播放的视频地址');
            const mediaChanged=['vodURL','vodFileId'].some(key=>media[key]!==undefined&&String(media[key]||'')!==String(existing[key]||''));
            let saved={...plain(existing),...media,revision:(Number(existing.revision)||0)+1,updatedAt:now()};
            if(mediaChanged)Object.assign(saved,{mediaRevision:(Number(existing.mediaRevision)||0)+1,
                mediaExpectedDuration:(mediaTarget?.expectedDuration??Number(input.duration))||0,mediaIntegrity:null,mediaIntegrityRequired:true});
            if(!actor&&(saved.vodURL||saved.vodFileId))saved=verifiedMedia(saved,mediaProof,mediaTarget,taskId);
            else if(mediaChanged&&saved.vodURL&&saved.vodFileId)saved=await enqueueVerification(tx,{...saved,_id:existing._id||existing.videoId},acting);
            await tx.collection(TABLE.videos).doc(existing._id||existing.videoId).set(saved);
            await audit(tx,acting,'video.completeMedia',existing.videoId,existing,saved);
            return {video:saved,duplicate:true};
        }
        // All new source-based drafts also reserve the VOD identity, so two
        // concurrent imports cannot associate one asset with different sources.
        const vodIdentity=input.vodFileId ? 'vod:'+input.vodFileId : '';
        const vodRef=source && vodIdentity ? tx.collection(COLLECTIONS.IDENTITIES).doc(hash(vodIdentity)) : null;
        const vodLock=vodRef && await optional(vodRef);
        if (vodLock) {
            const associated=await optional(tx.collection(TABLE.videos).doc(vodLock.documentId));
            if (associated && (youtubeImport || associated.youtubeImport)) return existingResult(associated);
        }
        const lock=await optional(ref);
        if(lock) {
            const existing=await optional(tx.collection(TABLE.videos).doc(lock.documentId));
            if(existing) return existingResult(existing);
        }
        // Legacy videos predate the identity registry. Query by source before claiming a new key.
        if(identity) {
            const sourceIds=[String(input.sourceAwemeId||'')];
            if(input.sourceAwemeId&&Number.isSafeInteger(Number(input.sourceAwemeId)))sourceIds.push(Number(input.sourceAwemeId));
            const filters=input.sourceAwemeId ? [{sourceAwemeId:db.command.in(sourceIds)}] : source ? [{sourcePlatform:input.sourcePlatform||'douyin',sourceVideoId:String(source)}] : [];
            if(input.vodFileId)filters.push({vodFileId:input.vodFileId});
            for(const filter of filters) {
                const existing=first(await tx.collection(TABLE.videos).where(filter).limit(1).get());
                    if(existing) {
                        const result=await existingResult(existing);
                        await ref.set({identity,documentId:existing._id,videoId:existing.videoId});
                        return result;
                    }
            }
        }
        const videoId=`content_${stableId.slice(0,32)}`, documentId=videoId;
        const metadata=await normalizeVideo(input,{vodURL:input.vodURL,vodFileId:input.vodFileId},actor||{}, {worker:!actor,storage:tx});
        metadata.contentMetadata={...metadata.contentMetadata,reviewStatus:'unreviewed',reviewedBy:'',reviewedAt:null,evidence:'title_description'};
        metadata.qualityReview={...metadata.qualityReview,
            source:actor?'unspecified':['manual','manual_review'].includes(metadata.qualityReview.source)?'automation':metadata.qualityReview.source,
            reviewedBy:'',reviewedAt:null,evidence:'title_description'};
        let saved={videoId,...metadata,title:clean(input.title,500)||'待整理视频',description:clean(input.description,4000),
            vodURL:clean(input.vodURL,3000),vodFileId:clean(input.vodFileId),sourceAwemeId:clean(String(input.sourceAwemeId||'')),
            tags:metadata.tags||[],duration:Number(input.duration)||0,coverURL:clean(input.coverURL,3000),
            workflowStatus:'pending_review',status:'unpublished',isAuthorized:false,revision:1,deleted:false,
            mediaRevision:1,mediaExpectedDuration:(mediaTarget?.expectedDuration??Number(input.duration))||0,mediaIntegrityRequired:true,mediaIntegrityStatus:'pending',
            sourceType:metadata.sourceType||'discovered',baseWeight:metadata.baseWeight||10,
            addedBy:actor?.accountId||actor?.id||'content_worker',addedAt:now(),updatedAt:now(),taskId:taskId||'',
            stats:{views:0,likes:0,favorites:0,comments:0,score:0}};
        if (youtubeImport) {
            delete saved.sourceAwemeId;
            Object.assign(saved,{youtubeImport,youtubeClassificationStatus:'pending',sourcePlatformStatus:'confirmed',orgId:youtubeImport.orgId,
                addedBy:'script-自动化',mediaExpectedDuration:youtubeImport.seconds});
        }
        if(!actor&&(saved.vodURL||saved.vodFileId))saved=verifiedMedia(saved,mediaProof,mediaTarget,taskId);
        else if(saved.vodURL&&saved.vodFileId)saved=await enqueueVerification(tx,saved,acting,{youtubeClassification});
        await tx.collection(TABLE.videos).doc(documentId).set(saved);
        await ref.set({identity:identity||`manual:${videoId}`,documentId,videoId});
        if (vodRef && !vodLock) await vodRef.set({identity:vodIdentity,documentId,videoId});
        await audit(tx,acting,'video.create',videoId,null,saved);
        return {video:saved,duplicate:false};
    }
    async function youtubePredictionCategory(tx,video,task,predictionId) {
        const input=task.youtubeClassification;
        if(!input || input.channelId!==video.youtubeImport.channelId || input.sourceVideoId!==video.sourceVideoId ||
            video.vodFileId!==video.youtubeImport.vodFileId)return null;
        const prediction=typeof predictionId==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(predictionId)
            ? await optional(tx.collection(COLLECTIONS.PREDICTIONS).doc(predictionId)) : null;
        const bound=prediction && prediction.taskId===task.taskId && prediction.videoId===video.videoId &&
            prediction.sourceIdentity==='youtube:'+video.sourceVideoId && prediction.assetIdentity===video.vodFileId;
        let category=bound ? await youtubeChannels.usableCategory(tx,prediction.categoryId) : null;
        if(category && category.parentId!==prediction.parentCategoryId)category=null;
        return category;
    }
    async function applyYouTubeClassification(tx,video,task,predictionId) {
        if(video.youtubeClassificationStatus!=='pending' || !video.youtubeImport?.privateReviewOnly ||
            video.deleted || workflow(video)!=='pending_review')return video;
        const input=task.youtubeClassification;
        if(!input || input.channelId!==video.youtubeImport.channelId || input.sourceVideoId!==video.sourceVideoId ||
            video.vodFileId!==video.youtubeImport.vodFileId)return video;
        let category=await youtubePredictionCategory(tx,video,task,predictionId);
        const aiMatched=!!category;
        if(!category)category=await youtubeChannels.usableCategory(tx,video.categoryId);
        return {...video,categoryId:category?.id||'',parentCategoryId:category?.parentId||'',
            youtubeClassificationStatus:aiMatched?'ai':category?'channel_default':'needs_review',
            revision:(Number(video.revision)||0)+1,updatedAt:now()};
    }
    function canRetryYoutubeClassification(video) {
        const origin=video?.youtubeImport;
        const needsClass=video?.youtubeClassificationStatus==='needs_review'&&(!video.categoryId||video.categoryId.startsWith('pending_'))&&
            ['缺有效二级分类','质量初筛尚无有效评分','AI 分类等待自动重试'].includes(video.publicationIssue);
        const needsCover=['ai','channel_default'].includes(video?.youtubeClassificationStatus)&&!httpURL(video.coverURL)&&
            ['缺标题或封面','等待自动生成封面'].includes(video.publicationIssue)&&qualityValue(video.qualityReview)>=40;
        return !!(automaticCatalogDiscovery && origin?.autoPublishCatalog && origin.privateReviewOnly &&
            origin.orgId===youtubeOrgId && video.sourcePlatform==='youtube' && origin.sourceVideoId===video.sourceVideoId &&
            origin.vodFileId===video.vodFileId &&
            workflow(video)==='pending_review' && !video.deleted && !video.blocked && !video.isBlocked &&
            video.rightsStatus==='authorized' && !REVIEW_BLOCKS.has(video.moderationStatus) &&
            !REVIEW_BLOCKS.has(video.contentMetadata?.reviewStatus) && validIntegrity(video) &&
            (video.revision===2 || video.catalogTextEditRevision===video.revision-1 || video.youtubeAutomaticRetryRevision===video.revision) &&
            (needsClass||needsCover));
    }
    async function queueYoutubeClassificationRetry(tx,video,documentId=video?._id||video?.videoId) {
        if(!canRetryYoutubeClassification(video))return false;
        const taskId='youtube_classify_'+hash(video.videoId+':'+mediaFingerprint(video)).slice(0,40);
        const ref=tx.collection(COLLECTIONS.TASKS).doc(taskId);
        if(await optional(ref))return false;
        await ref.set({taskId,kind:'youtube_classify',source:'youtube_classification_retry',videoId:video.videoId,
            videoDocumentId:documentId,resultVideoId:video.videoId,sourceVideoId:video.sourceVideoId,vodFileId:video.vodFileId,
            mediaFingerprint:mediaFingerprint(video),expectedRevision:video.revision,
            youtubeClassification:{sourceVideoId:video.sourceVideoId,channelId:video.youtubeImport.channelId,
                title:clean(video.title,500),videoDescription:clean(video.description,4000),contentSummary:clean(video.contentSummary,2000)},
            needsClassification:video.youtubeClassificationStatus==='needs_review',
            needsCover:!httpURL(video.coverURL)&&(qualityValue(video.qualityReview)===null||qualityValue(video.qualityReview)>=40),
            needsQualityReview:qualityValue(video.qualityReview)===null,
            asset:{vodFileId:video.vodFileId,sourceId:video.sourceVideoId},status:'queued',stage:'classification_retry',
            attempts:0,progress:0,nextAttemptAt:now(),createdAt:now(),updatedAt:now(),createdBy:'content_worker'});
        return true;
    }
    async function sweepYoutubeClassificationRetries() {
        if(!automaticCatalogDiscovery)return;
        const due=await db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.STATE).doc('youtube_classification_sweep'),row=await optional(ref);
            if(row?.nextAt>now())return false;
            await ref.set({nextAt:now()+60000});return true;
        });
        if(!due)return;
        const candidates=await all(TABLE.videos,{sourcePlatform:'youtube',youtubeClassificationStatus:'needs_review'});
        for(const candidate of candidates.filter(canRetryYoutubeClassification).slice(0,50))
            await db.runTransaction(async tx=>{
                const video=await optional(tx.collection(TABLE.videos).doc(candidate._id));
                await queueYoutubeClassificationRetry(tx,video,candidate._id);
            });
    }
    function retryTargetMatches(video,task) {
        return canRetryYoutubeClassification(video) && video.revision===task.expectedRevision &&
            mediaFingerprint(video)===task.mediaFingerprint && video.vodFileId===task.vodFileId &&
            video.sourceVideoId===task.sourceVideoId && video.youtubeImport.channelId===task.youtubeClassification?.channelId;
    }
    async function ensureYoutubeCover(params) {
        const task=await optional(db.collection(COLLECTIONS.TASKS).doc(params.taskId));
        assertLease(task,params);
        if(task.kind!=='youtube_classify'||!task.needsCover)throw fail('INVALID_TASK','此任务无需自动封面');
        const video=await optional(db.collection(TABLE.videos).doc(task.videoDocumentId));
        if(!retryTargetMatches(video,task))throw fail('MEDIA_TARGET_CHANGED','作品素材或状态已变化');
        const asset=await authoritativeMedia(task.vodFileId);
        if(asset.vodURL!==video.vodURL||asset.sourceContext!=='huibei-youtube-'+hash(JSON.stringify([youtubeOrgId,video.youtubeImport.channelId,video.sourceVideoId])))
            throw fail('MEDIA_IDENTITY_MISMATCH','点播封面所属作品不一致');
        if(!httpURL(asset.coverURL)){
            if(typeof requestYoutubeCover!=='function')throw fail('VOD_COVER_UNAVAILABLE','暂时无法生成点播封面');
            await requestYoutubeCover(task.vodFileId,task.attempts);
            return {success:true,ready:false};
        }
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TASKS).doc(task.taskId),current=await optional(ref);
            assertLease(current,params);
            const target=await optional(tx.collection(TABLE.videos).doc(task.videoDocumentId));
            if(!retryTargetMatches(target,current))throw fail('MEDIA_TARGET_CHANGED','作品素材或状态已变化');
            await ref.set({...plain(current),resolvedCoverURL:asset.coverURL});
            return {success:true,ready:true};
        });
    }
    async function updateYoutubeClassificationRetry(tx,ref,current,params) {
        if(params.draft||(params.enqueueVideos||[]).length||params.checkpoint||params.resultVideoId&&params.resultVideoId!==current.videoId)
            throw fail('INVALID_TASK','重新分类只能更新原作品的分类');
        const saved={...plain(current),stage:clean(params.stage||current.stage),updatedAt:now(),
            leaseExpiresAt:now()+(current.leaseSeconds||300)*1000};
        let video;
        if(params.status==='processing'){
            await ref.set(saved);return {success:true,task:saved,leaseExpiresAt:saved.leaseExpiresAt};
        }
        if(!['completed','failed'].includes(params.status))throw fail('INVALID_TASK','重新分类状态无效');
        const videoRef=tx.collection(TABLE.videos).doc(current.videoDocumentId),existing=await optional(videoRef);
        const currentTarget=retryTargetMatches(existing,current) && await youtubeChannels.canAutoPublishCatalog(tx,existing.youtubeImport);
        const category=currentTarget&&params.status==='completed'?
            (current.needsClassification===false?await youtubeChannels.usableCategory(tx,existing.categoryId):
                await youtubePredictionCategory(tx,existing,current,params.youtubePredictionId)):null;
        if(category){
            video={...plain(existing),categoryId:category.id,parentCategoryId:category.parentId,youtubeClassificationStatus:'ai',
                revision:existing.revision+1,updatedAt:now(),publicationIssue:''};
            if(current.needsClassification===false)video.youtubeClassificationStatus=existing.youtubeClassificationStatus;
            if(!httpURL(video.coverURL)&&httpURL(current.resolvedCoverURL))video.coverURL=current.resolvedCoverURL;
            // Keep the earlier quality decision; never rescore a low-quality
            // work upward just because classification had to be retried.
            const review=params.youtubeQualityReview;
            if(qualityValue(video.qualityReview)===null && Number.isFinite(review?.qualityScore)&&review.qualityScore>=0&&review.qualityScore<=100&&
                ['llm','heuristic'].includes(review.source)&&['hidden','standard','premium'].includes(review.qualityStatus)){
                video.qualityStatus=review.qualityStatus;video.qualityReview={...video.qualityReview,qualityScore:review.qualityScore,
                    qualityStatus:review.qualityStatus,source:review.source,reason:clean(review.reason,200),evidence:'title_description'};
            }
            const cleared={...video,youtubeImport:{...video.youtubeImport,privateReviewOnly:false}};
            const issue=await automaticPublicationIssue(tx,cleared,existing.youtubeImport.dailyDate,'youtube',existing.sourceVideoId);
            const waitCover=issue==='缺标题或封面'&&!httpURL(video.coverURL)&&current.attempts<5;
            if(waitCover){
                video.publicationIssue='等待自动生成封面';video.youtubeAutomaticRetryRevision=video.revision;
            }else if(issue)video.publicationIssue=issue;
            else video=await publishImportIn(tx,current.videoDocumentId,cleared,
                {id:'content_worker',displayName:'YouTube 自动分类重试',role:'worker'},'youtube_catalog');
            await videoRef.set(video);
            await audit(tx,{id:current.workerId||'content_worker',displayName:'自动重新分类',role:'worker'},'video.youtubeReclassify',video.videoId,existing,video);
            await daily.progress(tx,existing.youtubeImport.dailyDate,'youtube',existing.sourceVideoId,'verified',video.videoId,
                workflow(video)==='published'&&isPublicVideo(video));
            if(waitCover){
                Object.assign(saved,{status:'queued',stage:'cover_retry_wait',publicationIssue:video.publicationIssue,
                    needsClassification:false,needsCover:true,needsQualityReview:false,expectedRevision:video.revision,
                    nextAttemptAt:now()+Math.min(15,Math.max(1,current.attempts))*60000,
                    error:{code:'VOD_COVER_PENDING',retryable:true,message:'等待点播生成封面'}});
            }else Object.assign(saved,{status:'completed',stage:workflow(video)==='published'?'published':'classified',progress:100,
                publicationIssue:video.publicationIssue||'',error:null,completedAt:now(),nextAttemptAt:0});
        }else{
            const code=!currentTarget?'CLASSIFICATION_TARGET_CHANGED':params.status==='completed'?'CLASSIFICATION_UNMATCHED':clean(params.error?.code,80)||'CLASSIFICATION_FAILED';
            const retry=currentTarget&&(current.attempts||0)<3&&params.error?.retryable!==false;
            Object.assign(saved,{status:retry?'queued':'failed',stage:retry?'classification_retry_wait':'classification_retry_failed',
                error:{code,retryable:retry,message:retry?'等待自动重新分类':'自动分类未完成'},nextAttemptAt:retry?now()+[5,15,60][Math.max(0,(current.attempts||1)-1)]*60000:0});
            if(currentTarget){
                video={...plain(existing),publicationIssue:retry?'AI 分类等待自动重试':'AI 分类多次重试未匹配'};
                await videoRef.set(video);
                saved.publicationIssue=video.publicationIssue;
            }
            if(!retry)saved.completedAt=now();
        }
        saved.leaseToken='';saved.leaseExpiresAt=0;
        await ref.set(saved);
        await tx.collection(COLLECTIONS.STATE).doc('worker').set({workerId:current.workerId||'',lastSeenAt:now(),taskId:current.taskId,status:saved.status,stage:saved.stage});
        return {success:true,task:saved,video,leaseExpiresAt:0};
    }
    async function youtubeDraft(name,params,actor) {
        if (!youtubeOrgId) throw fail('YOUTUBE_DISABLED','当前部署未启用隔离的 YouTube 私有导入');
        const {channelId,sourceVideoId}=params;
        if (!/^UC[\w-]{22}$/.test(channelId||'') || !/^[\w-]{11}$/.test(sourceVideoId||'') ||
            (params.orgId !== undefined && params.orgId !== youtubeOrgId))
            throw fail('YOUTUBE_SOURCE_INVALID','来源标识或组织不匹配');
        const commit=name==='CommitYouTubeDraft';
        const recover=name==='RecoverYouTubeUpload';
        const {vodFileId,sha256,bytes,seconds}=params;
        if ((commit||recover) && (commit&&(typeof vodFileId!=='string' || !/^[\w-]{1,160}$/.test(vodFileId) || !clean(params.title,500)) ||
            typeof sha256!=='string' || !/^[0-9a-f]{64}$/.test(sha256) ||
            !Number.isSafeInteger(bytes) || bytes<=0 || !Number.isFinite(seconds) || seconds<=0))
            throw fail('YOUTUBE_INPUT_INVALID','请提供已校验的来源成片和标题');
        const draftId='content_'+hash(JSON.stringify([youtubeOrgId,'youtube',sourceVideoId])).slice(0,32);
        async function check(tx) {
            const grant=await youtubeChannels.authorizedVideo(tx,{channelId,sourceVideoId});
            const video=await optional(tx.collection(TABLE.videos).doc(draftId));
            if (grant.state==='draft_created' && (!video || grant.resultVideoId!==video.videoId))
                throw fail('MEDIA_IDENTITY_CONFLICT','登记回执与私有作品不一致，请在工作台核对');
            if (video) {
                const origin=video.youtubeImport;
                if (!origin || origin.orgId!==youtubeOrgId || origin.channelId!==channelId || video.sourceVideoId!==sourceVideoId ||
                    video.sourcePlatform!=='youtube' || video.coachId!==grant.coachId || origin.vodFileId!==video.vodFileId ||
                    (commit && (origin.sha256!==sha256 || origin.bytes!==bytes || origin.seconds!==seconds || origin.vodFileId!==vodFileId)))
                    throw fail('MEDIA_IDENTITY_CONFLICT','来源作品已登记为其他素材或教练');
                const catalogPublished=origin.autoPublishCatalog===true && origin.privateReviewOnly===false &&
                    video.publicationSource==='youtube_catalog' && workflow(video)==='published' && isPublicVideo(video);
                if (!catalogPublished && (isPublicVideo(video) || video.deleted || workflow(video)!=='pending_review'))
                    throw fail('YOUTUBE_DRAFT_STATE_CHANGED','已登记的草稿状态发生变化，请在工作台核对');
            }
            return {grant,video};
        }
        const read=await authorizedTransaction(actor,'youtube.import',check);
        const context='huibei-youtube-'+hash(JSON.stringify([youtubeOrgId,channelId,sourceVideoId]));
        const summary={orgId:youtubeOrgId,authorized:true,channelId,sourceVideoId,coachId:read.grant.coachId,
            categoryId:read.grant.categoryId,kind:read.grant.kind,sourceContext:context,
            ...(typeof uploadRecovery==='function'?{uploadRecoverySupported:true}:{})};
        const present=(video,duplicate)=>({success:true,...summary,video:video ? {
            videoId:video.videoId,orgId:youtubeOrgId,coachId:video.coachId,categoryId:video.categoryId,
            sourcePlatform:'youtube',sourceVideoId,channelId,workflowStatus:workflow(video),isAuthorized:video.isAuthorized,
            ...(video.publicationSource==='youtube_catalog'&&video.youtubeImport.autoPublishCatalog?{publicationSource:'youtube_catalog'}:{}),
            title:video.title,vodFileId:video.vodFileId,vodURL:video.vodURL,
            sha256:video.youtubeImport.sha256,bytes:video.youtubeImport.bytes,seconds:video.youtubeImport.seconds,
            mediaVerification:verificationView(video)
        } : null,duplicate});
        if (read.video || name==='GetYouTubeDraft') return present(read.video,!!read.video);
        if (recover) {
            if(typeof uploadRecovery!=='function')throw fail('VOD_RECOVERY_UNAVAILABLE','点播回执恢复尚未启用');
            const receipt=await authorizedTransaction(actor,'youtube.import',async tx=>{
                await check(tx);
                return daily.uploadReceipt(tx,sourceVideoId);
            });
            if(!receipt)throw fail('DAILY_SLOT_REQUIRED','此作品尚未取得上传名额');
            const recovery=await uploadRecovery({sourceContext:context,bytes,seconds,
                firstRequestedAt:receipt.firstRequestedAt,lastRequestedAt:receipt.lastRequestedAt});
            // Do not expose a file from a revoked grant or allow a retry based
            // on a search that raced with a fresh upload permit.
            return authorizedTransaction(actor,'youtube.import',async tx=>{
                const checked=await check(tx);
                if(checked.video)return present(checked.video,true);
                const latest=await daily.uploadReceipt(tx,sourceVideoId);
                if(!latest||latest.lastRequestedAt!==receipt.lastRequestedAt)
                    return {success:true,...summary,recovery:{status:'pending'}};
                return {success:true,...summary,recovery};
            });
        }
        if (name==='GetYouTubeUploadSignature') {
            await authorizedTransaction(actor,'youtube.import',async tx=>{
                await check(tx);
                if(await existingYoutubeSource(tx,sourceVideoId)) throw fail('EXISTING_SOURCE','工作台已登记此来源，请核对已有作品');
                await daily.uploadPermit(tx,sourceVideoId,false);
            });
            return {...summary,...await uploadSignature({sourceContext:context})};
        }
        const asset=await authoritativeMedia(vodFileId);
        if (!asset.sourceContext || !asset.fileBytes || !asset.duration)
            throw fail('MEDIA_UNCONFIRMED','等待云点播回传原片的上传标记、大小与时长');
        if (asset.sourceContext!==context || asset.fileBytes!==bytes || Math.abs(asset.duration-seconds)>Math.max(2,seconds*.02))
            throw fail('MEDIA_IDENTITY_MISMATCH','云端上传标记、原片大小或时长与本机成品不符');
        return authorizedTransaction(actor,'youtube.import',async(tx,current)=>{
            const {grant,video}=await check(tx);
            if (video) return present(video,true);
            if(await existingYoutubeSource(tx,sourceVideoId))throw fail('EXISTING_SOURCE','工作台已登记此来源，请核对已有作品');
            const dailyDate=await daily.uploadPermit(tx,sourceVideoId,true);
            if(params.categoryId!==undefined && params.categoryId!==grant.categoryId)
                throw fail('CATEGORY_REQUIRED','频道备用分类已变化，请重新同步');
            const category=await youtubeChannels.usableCategory(tx,grant.categoryId);
            const title=grant.title||clean(params.title,500);
            const youtubeClassification={sourceVideoId,channelId,title,
                ...(grant.autoPublishCatalog===true?{screenForPublication:true}:{}),
                videoDescription:clean(params.classificationMetadata?.videoDescription,4000),
                channelDescription:clean(params.classificationMetadata?.channelDescription,1000)};
            const input={...asset,title,description:youtubeClassification.videoDescription,sourcePlatform:'youtube',sourceVideoId,
                sourceAuthorId:channelId,sourceURL:'https://www.youtube.com/watch?v='+sourceVideoId,
                categoryId:category?.id||'',coachId:grant.coachId,rightsStatus:'authorized',duration:asset.duration||seconds};
            const result=await storeDraft(tx,input,{actor:current,youtubeClassification,youtubeImport:{privateReviewOnly:true,orgId:youtubeOrgId,
                channelId,kind:grant.kind,sourceVideoId,vodFileId,sha256,bytes,seconds,
                ...(grant.autoPublishCatalog===true?{autoPublishCatalog:true}:{}),...(dailyDate?{dailyDate}:{})}});
            await youtubeChannels.markDraft(tx,grant,result.video.videoId);
            await daily.progress(tx,dailyDate,'youtube',sourceVideoId,'checking',result.video.videoId,undefined,result.video.mediaVerificationTaskId);
            return present(result.video,result.duplicate);
        });
    }
    async function existingYoutubeSource(tx,id) {
        const urls=['https://www.youtube.com/watch?v='+id,'https://www.youtube.com/shorts/'+id,'https://youtu.be/'+id];
        if(first(await tx.collection(TABLE.videos).where({sourceURL:db.command.in(urls)}).limit(1).get()) ||
            first(await tx.collection(TABLE.videos).where({sourcePlatform:'youtube',sourceVideoId:id}).limit(1).get()))return true;
        for(const identity of [JSON.stringify([youtubeOrgId,'youtube',id]),'youtube:'+id]){
            if(await optional(tx.collection(COLLECTIONS.IDENTITIES).doc(hash(identity))))return true;
        }
        return false;
    }
    function sourceURL(raw) {
        const match=String(raw||'').match(/https?:\/\/[^\s<>"'，。]+/i);
        if(!match) throw fail('SOURCE_REQUIRED','请粘贴抖音视频分享链接或作者主页链接');
        const url=new URL(match[0]);
        if(!['www.douyin.com','douyin.com','v.douyin.com','www.iesdouyin.com','iesdouyin.com'].includes(url.hostname)||url.username||url.password||url.port) throw fail('SOURCE_UNSUPPORTED','目前支持抖音视频或作者主页链接');
        return url.toString();
    }
    async function enqueue(tx,{url,kind,coachId='',sourceVideoId='',videoInfo=null,parentTaskId='',source='manual',maxVideos=100,maxPages=20,dailyCandidate=false,discoveryRunId},actor) {
        const key=sourceVideoId ? `video:douyin:${sourceVideoId}` : `${kind}:${url}`;
        const taskId=`task_${hash(key).slice(0,40)}`,ref=tx.collection(COLLECTIONS.TASKS).doc(taskId);
        const existing=await optional(ref);
        if(existing) return {task:existing,created:false};
        const task={taskId,kind,url,coachId,sourceVideoId,parentTaskId,source,maxVideos,maxPages,
            ...(dailyCandidate?{dailyCandidate:true}:{}),
            ...(isManualRun(discoveryRunId)?{discoveryRunId}:{}),
            status:'queued',stage:'queued',progress:0,attempts:0,checkpoint:videoInfo?{videoInfo}:{},
            createdAt:now(),updatedAt:now(),createdBy:actor?.accountId||actor?.id||'schedule'};
        await ref.set(task);return {task,created:true};
    }
    async function createImport(params,actor) {
        const url=sourceURL(params.url);
        const kind=params.kind==='author'||/\/user\//.test(url)?'author':'video';
        if(params.coachId && !await byId(TABLE.coaches,params.coachId)) throw fail('COACH_REQUIRED','所选作者不存在');
        const sourceVideoId=kind==='video'?(new URL(url).pathname.match(/\/video\/(\d{5,40})/)||[])[1]||'':'';
        return authorizedTransaction(actor,'content.edit',async (tx,actor)=>{
            const result=await enqueue(tx,{url,kind,sourceVideoId,coachId:clean(params.coachId),maxVideos:100},actor);
            if(result.created)await audit(tx,actor,'import.create',result.task.taskId,null,result.task);
            return {success:true,task:taskView(result.task,actor),duplicate:!result.created};
        });
    }
    async function dispatchDaily(trigger,execution) {
        const eligible=(await all(TABLE.coaches)).filter(c=>!c.deleted&&c.autoFillEnabled!==false&&
            (c.externalLinks||[]).some(l=>l.platform==='douyin'&&/^https?:/.test(l.url||'')));
        const dispatch=tx=>async({settings,day})=>{
            if(!settings.enabled||day.state!=='running')return;
            const snapshot=daily.view(day,now());
            const remaining=day.allocated.douyin-snapshot.targetCompleted.douyin-snapshot.inFlight.douyin;
            if(remaining<=0)return;
            if(!await daily.allowsDouyin(tx,day)){day.douyinExhausted=true;return;}
            const coaches=eligible;
            const queueCount=await tx.collection(COLLECTIONS.TASKS).where({dailyCandidate:true,status:'queued'}).limit(1).get();
            if(queueCount.data.length){day.douyinExhausted=false;return;}
            // The worker completes one discovery page-chain at a time. It
            // stores unprocessed sources as candidates, separate from slots.
            const rotation=await daily.read(tx,'schedule')||{};
            const sorted=[...coaches].sort((a,b)=>(rotation.authorLastRun?.[a.id]||0)-(rotation.authorLastRun?.[b.id]||0));
            for(const c of sorted) {
                const url=c.externalLinks.find(l=>l.platform==='douyin').url;
                const taskId='task_'+hash('author:'+url).slice(0,40);
                const ref=tx.collection(COLLECTIONS.TASKS).doc(taskId),old=await optional(ref);
                if(old&&['queued','processing'].includes(old.status)){day.douyinExhausted=false;return;}
                const id=hash(c.id).slice(0,32);
                if(day.scannedCoaches[id])continue;
                const checkpoint={...(old?.checkpoint||rotation.authorCheckpoints?.[c.id]||{})};
                for(const field of ['taskEnqueued','taskPages','latestCheckedThisTask','latestPendingVideos'])delete checkpoint[field];
                await ref.set({taskId,kind:'author',url,coachId:c.id,source:'schedule',dailyDate:day.runId||day.date,
                    maxVideos:remaining,maxPages:20,checkpoint,status:'queued',stage:'queued',progress:0,attempts:0,
                    createdAt:old?.createdAt||now(),updatedAt:now(),createdBy:'daily_plan'});
                await tx.collection(COLLECTIONS.STATE).doc('schedule').set({...rotation,authorLastRun:{...rotation.authorLastRun,[c.id]:now()}});
                day.scannedCoaches[id]=true;day.douyinExhausted=false;return 1;
            }
            day.douyinExhausted=true;
        };
        let enqueuedCount=0;
        if(!execution || (execution.kind==='daily' && execution.runId===dateAt(now()) && now()<closeAt(execution.runId))) {
            const result=await db.runTransaction(tx=>daily.change(tx,{trigger,date:execution?.runId,mutate:dispatch(tx)}));
            enqueuedCount+=result.result||0;
        }
        if(!execution || execution.kind==='manual') {
            enqueuedCount+=await db.runTransaction(async tx=>{
                const run=await daily.latestManual(tx);
                if(run?.state!=='running' || (execution && execution.runId!==run.runId))return 0;
                const result=await daily.changeManual(tx,run.runId,dispatch(tx),trigger==='schedule');
                return result.result||0;
            });
        }
        return {enqueuedCount,managed:true};
    }
    async function dailyTick() {
        await ensureCollections();
        if(!await daily.read(db,'daily_settings'))return {managed:false};
        // Also settle missed runs on the next successful tick after an outage.
        for(const state of ['waiting','running']){
            const unsettled=await all(COLLECTIONS.STATE,{recordType:'daily_plan',state});
            for(const item of unsettled)if(now()>=closeAt(item.date))
                await db.runTransaction(tx=>daily.change(tx,{date:item.date}));
        }
        await dispatchDaily('schedule');
        for(const state of ['pending','failed','sending']){
            const pending=await all(COLLECTIONS.STATE,{state:'settled',notice:state});
            for(const item of pending)if(item.date)await daily.notify(item.date);
        }
        return {managed:true};
    }
    async function schedule() {
        if(await daily.read(db,'daily_settings'))return dispatchDaily('schedule');
        const [coaches,config]=await Promise.all([all(TABLE.coaches),optional(db.collection('plaza_auto_fill').doc('config'))]);
        if(config?.enabled===false)return {enqueuedCount:0,automationEnabled:false};
        const eligible=coaches.filter(c=>c.autoFillEnabled!==false && (c.externalLinks||[]).some(l=>l.platform==='douyin'&&/^https?:/.test(l.url||'')));
        if(!eligible.length)return {enqueuedCount:0,automationEnabled:true};
        return db.runTransaction(async tx=>{
            if(await daily.read(tx,'daily_settings'))return {enqueuedCount:0,managed:true};
            const ref=tx.collection(COLLECTIONS.STATE).doc('schedule'),state=await optional(ref)||{};
            const latestConfig=await optional(tx.collection('plaza_auto_fill').doc('config'));
            if(latestConfig?.enabled===false)return {enqueuedCount:0,automationEnabled:false};
            if(Number(state.nextAutoFillAt)>now())return {enqueuedCount:0,automationEnabled:true};
            const sorted=[...eligible].sort((a,b)=>Number(state.authorLastRun?.[a.id]||0)-Number(state.authorLastRun?.[b.id]||0));
            const count=Math.max(1,Math.min(20,Number(config?.videosPerRound)||1));
            const updated={...plain(state),authorLastRun:{...(state.authorLastRun||{})}};
            let enqueuedCount=0;
            for(const coach of sorted.slice(0,count)) {
                const url=coach.externalLinks.find(l=>l.platform==='douyin').url;
                const checkpoint=state.authorCheckpoints?.[coach.id]||{};
                // One durable task per author; revive its checkpoint only after terminal completion.
                const key=`author:${url}`,taskId=`task_${hash(key).slice(0,40)}`;
                const task=await optional(tx.collection(COLLECTIONS.TASKS).doc(taskId));
                if(task && !['completed','failed'].includes(task.status))continue;
                const resumed={...(task?.checkpoint||checkpoint)};
                for(const field of ['taskEnqueued','taskPages','latestCheckedThisTask','latestPendingVideos'])delete resumed[field];
                const next={taskId,kind:'author',url,coachId:coach.id,source:'schedule',maxVideos:1,maxPages:20,
                    checkpoint:resumed,status:'queued',stage:'queued',progress:0,attempts:0,
                    createdAt:task?.createdAt||now(),updatedAt:now(),createdBy:'schedule'};
                await tx.collection(COLLECTIONS.TASKS).doc(taskId).set(next);updated.authorLastRun[coach.id]=now();
                enqueuedCount++;
            }
            updated.nextAutoFillAt=now()+Math.max(1,Math.min(168,Number(config?.publishIntervalHours)||4))*3600000;
            await ref.set(updated);
            return {enqueuedCount,automationEnabled:true};
        });
    }
    function automationConfig(config={}) {
        return {enabled:config.enabled!==false,publishIntervalHours:Math.max(1,Math.min(168,Number(config.publishIntervalHours)||4)),
            videosPerRound:Math.max(1,Math.min(20,Number(config.videosPerRound)||1))};
    }
    async function getAutomation() {
        const [config,state,heartbeat]=await Promise.all([
            optional(db.collection('plaza_auto_fill').doc('config')),optional(db.collection(COLLECTIONS.STATE).doc('schedule')),
            optional(db.collection(COLLECTIONS.STATE).doc('worker'))]);
        const normalized=automationConfig(config||{});
        return {success:true,config:normalized,autoFillConfig:normalized,automationEnabled:normalized.enabled,
            nextAutoFillAt:Number(state?.nextAutoFillAt)||null,workerHeartbeat:heartbeat?plain(heartbeat):null};
    }
    async function setAutomation(params,actor) {
        await authorizedTransaction(actor,'ingestion.manage',async(tx,actor)=>{
            const ref=tx.collection('plaza_auto_fill').doc('config'),current=await optional(ref)||{},patch={};
            if(params.enabled!==undefined) {
                if(typeof params.enabled!=='boolean')throw fail('INVALID_AUTOMATION','请选择是否启用自动补充');
                patch.enabled=params.enabled;
            }
            for(const [field,max] of [['publishIntervalHours',168],['videosPerRound',20]])if(params[field]!==undefined) {
                const value=Number(params[field]);if(!Number.isFinite(value)||value<1||value>max||!Number.isInteger(value))throw fail('INVALID_AUTOMATION','补充频率或数量超出允许范围');
                patch[field]=value;
            }
            const saved={...plain(current),...automationConfig({...current,...patch}),updatedAt:now(),updatedBy:actor.accountId||actor.id};
            await ref.set(saved);
            if(patch.enabled===true&&current.enabled===false) {
                const stateRef=tx.collection(COLLECTIONS.STATE).doc('schedule'),state=await optional(stateRef)||{};
                await stateRef.set({...plain(state),nextAutoFillAt:0});
            }
            await audit(tx,actor,'automation.save','automation',current,saved);
        });
        return getAutomation();
    }
    async function claimTask(params) {
        await db.collection(COLLECTIONS.STATE).doc('worker').set({workerId:clean(params.workerId),lastSeenAt:now()});
        await schedule();
        const canRepair=Array.isArray(params.workerCapabilities)&&params.workerCapabilities.includes('repair_media_v1');
        const canClassifyRetry=Array.isArray(params.workerCapabilities)&&params.workerCapabilities.includes('youtube_classify_retry_v1');
        if(canClassifyRetry)await sweepYoutubeClassificationRetries();
        const candidates=await all(COLLECTIONS.TASKS);
        const eligible=candidates.filter(t=>t.source!=='media_health'&&(t.kind!=='repair_media'||canRepair)&&
            (t.kind!=='youtube_classify'||canClassifyRetry&&!(t.nextAttemptAt>now()))&&
            (t.status==='queued'||t.status==='processing'&&Number(t.leaseExpiresAt)<=now()))
            .sort((a,b)=>(a.source==='schedule')-(b.source==='schedule')||Number(a.createdAt)-Number(b.createdAt));
        let dailyFull=false;
        for(const candidate of eligible) {
            if(dailyFull&&candidate.dailyCandidate&&!candidate.dailyDate)continue;
            const claimed=await db.runTransaction(async tx=>{
                const ref=tx.collection(COLLECTIONS.TASKS).doc(candidate.taskId),current=await optional(ref);
                if(!current || !(current.status==='queued'||current.status==='processing'&&Number(current.leaseExpiresAt)<=now()))return null;
                if(current.source==='media_health'||current.kind==='repair_media'&&!canRepair)return null;
                if(current.kind==='youtube_classify'){
                    if(!canClassifyRetry||current.nextAttemptAt>now())return null;
                    const video=await optional(tx.collection(TABLE.videos).doc(current.videoDocumentId));
                    if(!retryTargetMatches(video,current)||!await youtubeChannels.canAutoPublishCatalog(tx,video.youtubeImport)){
                        await ref.set({...plain(current),status:'failed',stage:'classification_retry_failed',
                            error:{code:'CLASSIFICATION_TARGET_CHANGED',message:'作品状态或来源范围已变化',retryable:false},
                            leaseToken:'',leaseExpiresAt:0,completedAt:now()});
                        return null;
                    }
                }
                let dailyDate=current.dailyDate,dailyCandidate=current.dailyCandidate;
                if(current.source==='schedule' && current.kind==='author') {
                    const run=await daily.discoveryRun(tx,dailyDate);
                    if(run.managed && !run.id)return null;
                    if(run.id)dailyDate=run.id;
                }
                if(!dailyDate && (dailyCandidate || current.kind==='video' && current.source==='schedule')) {
                    const granted=await daily.reserve(tx,'douyin',current.sourceVideoId,current.discoveryRunId);
                    if(!granted.permitted){
                        // A single released source can be ineligible while the batch still has room.
                        dailyFull=!(await daily.discoveryRun(tx,current.discoveryRunId)).id;
                        return null;
                    }
                    if(granted.dailyManaged){dailyDate=granted.day;dailyCandidate=true;}
                }
                const leaseToken=crypto.randomBytes(24).toString('hex'),leaseSeconds=Math.max(60,Math.min(900,Number(params.leaseSeconds)||300));
                const saved={...plain(current),...(dailyDate?{dailyDate}:{}),...(dailyCandidate?{dailyCandidate:true}:{}),status:'processing',workerId:clean(params.workerId),leaseToken,
                    leaseExpiresAt:now()+leaseSeconds*1000,leaseSeconds,attempts:(Number(current.attempts)||0)+1,updatedAt:now()};
                if(current.kind==='verify_media') {
                    const videoRef=tx.collection(TABLE.videos).doc(current.videoDocumentId),video=await optional(videoRef);
                    if(saved.youtubeClassification) {
                        if(video?.youtubeClassificationStatus==='pending' && !video.deleted && workflow(video)==='pending_review' &&
                            video.vodFileId===current.vodFileId && video.sourceVideoId===saved.youtubeClassification.sourceVideoId &&
                            video.youtubeImport?.channelId===saved.youtubeClassification.channelId) {
                            saved.youtubeClassification={...saved.youtubeClassification,title:clean(video.title,500),
                                videoDescription:clean(video.description,4000),contentSummary:clean(video.contentSummary,2000)};
                            if(!saved.youtubeClassification.contentSummary)delete saved.youtubeClassification.contentSummary;
                        }else delete saved.youtubeClassification;
                    }
                    if(video&&mediaFingerprint(video)===current.mediaFingerprint)await videoRef.set({...plain(video),mediaIntegrityStatus:'processing'});
                }
                await ref.set(saved);return {success:true,task:saved,leaseToken,leaseExpiresAt:saved.leaseExpiresAt};
            });
            if(claimed)return claimed;
        }
        return {success:true,task:null};
    }
    async function updateTask(params) {
        return db.runTransaction(async tx=>{
            const ref=tx.collection(COLLECTIONS.TASKS).doc(params.taskId),current=await optional(ref);
            assertLease(current,params);
            if(current.kind==='youtube_classify')return updateYoutubeClassificationRetry(tx,ref,current,params);
            if(current.kind==='verify_media' && (params.draft || (params.enqueueVideos||[]).length))
                throw fail('INVALID_TASK','素材复核任务不能产生采集作品');
            if(current.kind==='repair_media'&&(params.draft||(params.enqueueVideos||[]).length||params.status==='needs_review'))throw fail('INVALID_TASK','原片修复任务只能验证指定素材，不能新增或自动发布视频');
            const saved={...plain(current),stage:clean(params.stage||current.stage),updatedAt:now(),
                leaseExpiresAt:now()+(current.leaseSeconds||300)*1000};
            let enqueuedCount=0;
            for(const child of (Array.isArray(params.enqueueVideos)?params.enqueueVideos:[]).slice(0,100)) {
                const url=sourceURL(child.url||`https://www.douyin.com/video/${child.sourceVideoId}`);
                if(!/^\d{5,40}$/.test(String(child.sourceVideoId||'')))throw fail('INVALID_SOURCE_ID','来源视频编号无效');
                const result=await enqueue(tx,{url,kind:'video',sourceVideoId:String(child.sourceVideoId),coachId:child.coachId||current.coachId,
                    videoInfo:child.videoInfo,parentTaskId:current.taskId,source:current.source,dailyCandidate:!!current.dailyDate,discoveryRunId:current.dailyDate},null);
                if(result.created)enqueuedCount++;
            }
            if(params.checkpoint && typeof params.checkpoint==='object') {
                const checkpoint={...params.checkpoint};delete checkpoint.mediaTarget;
                saved.checkpoint={...(current.checkpoint||{}),...checkpoint};
            }
            if(params.progress!==undefined)saved.progress=Math.max(0,Math.min(100,Number(params.progress)||0));
            let video;
            const target=current.checkpoint?.mediaTarget,proof=params.checkpoint?.mediaIntegrity;
            if(proof||params.draft||['verify_media','repair_media'].includes(current.kind)&&['completed','needs_review'].includes(params.status)) {
                if(!target||target.leaseBinding!==hash(current.leaseToken))throw fail('MEDIA_INTEGRITY_REQUIRED','请先解析云端素材并完成完整性检查');
                assertProof(proof,target);
                const asset=params.checkpoint?.verifiedAsset;
                if(asset&&(asset.vodFileId!==target.vodFileId||hash(clean(asset.vodURL,3000))!==target.urlSha256))throw fail('MEDIA_IDENTITY_MISMATCH','检查结果对应的素材与任务不一致');
            }
            if(current.kind==='repair_media'&&params.status==='completed')video=await completeMediaRepair(tx,current,proof,target);
            if(current.kind==='verify_media') {
                if(params.draft||(params.enqueueVideos||[]).length)throw fail('INVALID_TASK','素材检查任务不能新增视频');
                const videoRef=tx.collection(TABLE.videos).doc(current.videoDocumentId),existing=await optional(videoRef);
                if(['completed','needs_review'].includes(params.status)) {
                    if(!existing)throw fail('MEDIA_TARGET_CHANGED','视频已不存在');
                    video=verifiedMedia(plain(existing),proof,target,current.taskId);
                    video=await applyYouTubeClassification(tx,video,current,params.youtubePredictionId);
                    if(params.status==='completed')video=await finishCatalogPublication(tx,current,existing,video,params.youtubeQualityReview);
                    else if(existing.youtubeImport?.autoPublishCatalog)video.publicationIssue='素材检查服务要求人工复核';
                    if(video.publicationIssue)saved.publicationIssue=video.publicationIssue;
                    if(video.publicationSource==='youtube_catalog' && workflow(video)==='published')saved.stage='published';
                    delete saved.youtubeClassification;
                    video.mediaIntegrityUpdatedAt=now();
                    await daily.progress(tx,existing.youtubeImport?.dailyDate,'youtube',existing.sourceVideoId,'verified',existing.videoId,
                        workflow(video)==='published' && isPublicVideo(video));
                    await videoRef.set(video);await audit(tx,{id:current.workerId||'content_worker',displayName:'素材检查',role:'worker'},'video.mediaVerified',video.videoId,existing,video);
                    await queueYoutubeClassificationRetry(tx,video,current.videoDocumentId);
                } else if(params.status==='failed'&&existing&&mediaFingerprint(existing)===current.mediaFingerprint) {
                    await daily.progress(tx,existing.youtubeImport?.dailyDate,'youtube',existing.sourceVideoId,'released');
                    const code=params.error?.code;
                    const message=code==='MEDIA_INTEGRITY_FAILED'?'素材不完整或没有可用画面，请重新上传或重新获取':code==='MEDIA_DOWNLOAD_FAILED'?'暂时无法读取素材，请稍后重试':'素材检查服务暂时不可用，请稍后重试';
                    video={...plain(existing),mediaIntegrityStatus:'failed',mediaIntegrityMessage:message,mediaIntegrity:null,mediaIntegrityUpdatedAt:now()};
                    await videoRef.set(video);await audit(tx,{id:current.workerId||'content_worker',displayName:'素材检查',role:'worker'},'video.mediaFailed',video.videoId,existing,video);
                }
            }
            if(params.draft) {
                if(params.draft.vodFileId!==target.vodFileId||params.draft.vodURL&&hash(clean(params.draft.vodURL,3000))!==target.urlSha256||
                    mediaSource(params.draft)&&mediaSource(params.draft)!==target.sourceId)throw fail('MEDIA_IDENTITY_MISMATCH','检查凭证对应的来源或素材不一致');
                const scheduled=current.kind==='video'&&current.source==='schedule'&&params.status==='completed';
                const input={...params.draft,vodURL:target.vodURL,sourceAwemeId:target.sourceId,coachId:params.draft.coachId||current.coachId||''};
                if(scheduled&&!input.coverURL&&/^https:\/\//i.test(saved.checkpoint?.videoInfo?.cover_url||''))input.coverURL=saved.checkpoint.videoInfo.cover_url;
                if(scheduled&&!input.categoryId)input.categoryId=await scheduledCategory(tx,input,saved.checkpoint?.qualityReview?.suggestedCategoryId);
                const draft=await storeDraft(tx,input,
                    {taskId:current.taskId,mediaProof:proof,mediaTarget:target});
                video=draft.video;saved.resultVideoId=video.videoId;saved.duplicate=draft.duplicate;
                const manual=scheduled&&isManualRun(current.dailyDate)?await daily.read(tx,current.dailyDate):null;
                if(scheduled&&isManualRun(current.dailyDate)&&manual?.runMode!=='extra'){
                    saved.stage=draft.duplicate?'existing_content':'pending_review';
                }else if(scheduled&&!draft.duplicate){
                    const parent=current.parentTaskId&&await optional(tx.collection(COLLECTIONS.TASKS).doc(current.parentTaskId));
                    const coach=current.coachId&&await byId(TABLE.coaches,current.coachId,'id',tx);
                    const issue=!await daily.allowsDouyin(tx,manual)?'自动采集已关闭':!coach||coach.autoFillEnabled===false?'作者未启用自动采集':
                        parent?.source!=='schedule'||parent.kind!=='author'||parent.coachId!==video.coachId||current.coachId!==video.coachId||
                        !video.sourceAuthorId||parent.checkpoint?.secUid!==video.sourceAuthorId?'来源作者不匹配':
                        REVIEW_BLOCKS.has(input.qualityReview?.status)||REVIEW_BLOCKS.has(input.qualityStatus)||REVIEW_BLOCKS.has(input.contentMetadata?.reviewStatus)?'内容初筛受限':
                        await automaticPublicationIssue(tx,video,current.dailyDate,'douyin',current.sourceVideoId);
                    if(issue){saved.stage='publish_exception';saved.publicationIssue=issue;}
                    else {
                        video=await publishImportIn(tx,video.videoId,video,{id:'content_worker',username:'content_worker',displayName:'定时采集',role:'worker'},'schedule');
                        saved.stage='published';
                    }
                }else if(scheduled){saved.stage=draft.video.workflowStatus==='published'?'published':'existing_content';}
            }
            if(params.resultVideoId) {
                if(['verify_media','repair_media'].includes(current.kind)&&params.resultVideoId!==current.videoId)throw fail('MEDIA_IDENTITY_MISMATCH','素材检查不能关联到其他视频');
                saved.resultVideoId=clean(params.resultVideoId);
            }
            if(['completed','needs_review','failed'].includes(params.status)) {
                if(current.dailyCandidate)await daily.progress(tx,current.dailyDate,'douyin',current.sourceVideoId,
                    video&&!saved.duplicate&&validIntegrity(video)&&httpURL(video.vodURL)&&video.vodFileId?'verified':'released',video?.videoId,
                    !!video && workflow(video)==='published' && isPublicVideo(video));
                saved.status=params.status==='needs_review'?'completed':params.status;
                saved.error=params.error ? (typeof params.error==='object'?{code:clean(params.error.code),message:clean(params.error.message,1000),retryable:params.error.retryable!==false}:{message:clean(params.error,1000),retryable:true}) : null;
                saved.completedAt=now();saved.leaseToken='';saved.leaseExpiresAt=0;
                if(saved.status==='completed')saved.progress=100;
            }
            await ref.set(saved);
            await tx.collection(COLLECTIONS.STATE).doc('worker').set({workerId:current.workerId||'',lastSeenAt:now(),
                taskId:current.taskId,status:saved.status,stage:saved.stage});
            return {success:true,task:saved,video,enqueuedCount,leaseExpiresAt:saved.leaseExpiresAt};
        });
    }
    async function saveCoach(params,actor) {
        const input=params.coach||{};const id=clean(input.id)||`coach_${crypto.randomUUID().replace(/-/g,'').slice(0,20)}`;
        const current=await byId(TABLE.coaches,id);
        if(!clean(input.name||current?.name))throw fail('NAME_REQUIRED','请填写作者名称');
        const fields=['name','avatarURL','bannerURL','certification','bio','region','douyinId','externalLinks'];
        if(actor.role!=='editor')fields.push('tier','badges','autoFillEnabled');
        const patch={};for(const key of fields)if(input[key]!==undefined)patch[key]=input[key];
        for(const key of ['name','certification','region','douyinId','bio'])if(patch[key]!==undefined)patch[key]=clean(patch[key],key==='bio'?4000:200);
        if(patch.externalLinks)patch.externalLinks=(Array.isArray(patch.externalLinks)?patch.externalLinks:[]).slice(0,10).map(l=>{
            const displayId=clean(l.displayId||l.displayName,100),label=clean(l.label||l.displayName||l.displayId,100);
            return {platform:clean(l.platform,30),url:clean(l.url,3000),displayId,displayName:displayId,label};
        });
        if(patch.tier&&!['official_partner','curated','pending'].includes(patch.tier))throw fail('INVALID_TIER','请选择有效的作者等级');
        return authorizedTransaction(actor,'coach.edit',async (tx,actor)=>{
            const ref=tx.collection(TABLE.coaches).doc(current?._id||id),latest=await optional(ref);
            if(latest&&params.expectedRevision!==undefined)checkRevision(latest,params);
            if(input.youtubeEnrollment!==undefined){
                if(latest)throw fail('EDIT_CONFLICT','既有频道请在频道采集设置中调整');
                const enrollment=prepareYouTubeEnrollment(input.youtubeEnrollment,patch.externalLinks,{role:actor.role,accountId:actor.accountId||actor.id,now});
                await writeYouTubeEnrollment(tx,youtubeOrgId,id,id,enrollment);
            }
            const saved={...(plain(latest)||{id,tier:'curated',badges:[],autoFillEnabled:false}),...patch,id,
                revision:(Number(latest?.revision)||0)+1,updatedAt:now(),updatedBy:actor.accountId||actor.id};
            await ref.set(saved);await audit(tx,actor,'coach.save',id,latest,saved);
            return {success:true,coach:saved};
        });
    }
    async function saveCategory(params,actor) {
        const input=params.category||{},id=clean(input.id)||`category_${crypto.randomUUID().replace(/-/g,'').slice(0,16)}`;
        if(!clean(input.name))throw fail('NAME_REQUIRED','请填写分类名称');
        const current=await byId(TABLE.categories,id),parentId=clean(input.parentId);
        if(parentId===id)throw fail('INVALID_PARENT','分类不能属于自己');
        if(parentId) { const parent=await byId(TABLE.categories,parentId);if(!parent||parent.parentId)throw fail('INVALID_PARENT','请选择一级分类作为上级'); }
        if(current && (current.parentId||'')!==parentId)throw fail('CATEGORY_MOVE_REQUIRED','现有分类层级不能直接更改，请先完成关联内容迁移');
        const saved={...(plain(current)||{}),id,name:clean(input.name),parentId,description:clean(input.description,1000),icon:clean(input.icon)||'figure.golf',sortOrder:Math.max(0,Math.min(999,Number(input.sortOrder)||99)),updatedAt:now()};
        return authorizedTransaction(actor,'category.manage',async(tx,actor)=>{
            const ref=tx.collection(TABLE.categories).doc(current?._id||id),latest=await optional(ref);
            if(latest&&params.expectedRevision!==undefined)checkRevision(latest,params);
            if(latest&&(latest.parentId||'')!==parentId)throw fail('CATEGORY_MOVE_REQUIRED','现有分类层级不能直接更改，请先完成关联内容迁移');
            const result={...saved,revision:(Number(latest?.revision)||0)+1};
            await ref.set(result);await audit(tx,actor,'category.save',id,latest,result);
            return {success:true,category:result};
        });
    }
    async function handleInternal(name,params,token) {
        await ensureCollections();
        if(['LinuxDiscoveryPlan','LinuxDiscoveryItem','LinuxDiscoveryReport','LinuxDiscoveryHandles','LinuxDiscoveryResolveHandle','LinuxClaimAvatar','LinuxFillAvatar','LinuxAvatarFailure','LinuxAvatarThumbnail'].includes(name)){
            if(!linuxDiscoveryKey || typeof params.discoveryKey!=='string' || !safeEqual(linuxDiscoveryKey,params.discoveryKey) ||
                !youtubeOrgId || params.orgId!==youtubeOrgId)throw fail('DISCOVERY_DISABLED','目录服务身份或组织不匹配');
            if(name==='LinuxFillAvatar')return youtubeChannels.fillLinuxAvatar(params);
            return db.runTransaction(async tx=>{
                if(name==='LinuxDiscoveryReport')return daily.discoveryReport(tx,params);
                return youtubeChannels.linuxAction(tx,name,params);
            });
        }
        const authActions={Login:'login',Logout:'logout',Me:'getSession',ChangePassword:'changePassword',ListStaff:'listAccounts',CreateStaff:'createAccount',UpdateStaff:'updateAccount',ResetStaffPassword:'resetPassword',SetStaffStatus:'setAccountStatus',
            SearchAppUsers:'searchAppUsers',GrantAppAccess:'grantAppAccess',BindAppAccount:'bindAppAccount',UnbindAppAccount:'unbindAppAccount',EnableStaffPasswordLogin:'enableStaffPasswordLogin'};
        if(authActions[name]) {
            const result=await staff[authActions[name]]({...params,token});
            if(name==='Login'||name==='Me') {
                const actor=await staff.authenticate({token:result.token||token});
                return {...result,staff:{...actorSummary(actor),capabilities:actor.capabilities},capabilities:actor.capabilities};
            }
            return result;
        }
        if(['GetWorkerConfig','ClaimTask','ResolveTaskMedia','UpdateTask','EnsureYouTubeCover','GetClassificationContext','RecordClassificationPrediction','ClaimClassificationEvaluation','UpdateClassificationEvaluation',...mediaHealth.workerActions].includes(name)) {
            if(!safeEqual(workerKey,params.workerKey))throw fail('WORKER_UNAUTHORIZED','工作进程身份无效');
            if(mediaHealth.workerActions.includes(name))return mediaHealth.handleWorker(name,params);
            if(name==='ClaimTask')return claimTask(params);
            if(name==='ResolveTaskMedia')return resolveTaskMedia(params);
            if(name==='EnsureYouTubeCover')return ensureYoutubeCover(params);
            if(name==='UpdateTask')return updateTask(params);
            if(name==='GetClassificationContext')return learning.context(params);
            if(name==='RecordClassificationPrediction')return learning.prediction(params);
            if(name==='ClaimClassificationEvaluation')return learning.claimEvaluation(params);
            if(name==='UpdateClassificationEvaluation')return learning.updateEvaluation(params);
            const settings=await options(),config=await optional(db.collection('plaza_auto_fill').doc('config'));
            return {success:true,enabled:true,pollSeconds:10,leaseSeconds:300,mediaIntegrityCheckVersion:MEDIA_CHECK_VERSION,categories:settings.categories,coaches:settings.coaches,
                taxonomyVersion:taxonomyVersion(settings.categories),autoFillConfig:automationConfig(config||{})};
        }
        const capability={GetOptions:'content.read',GetOverview:'content.read',ListVideos:'content.read',VideoDetail:'content.read',SaveVideo:'content.edit',GetReviewQueue:'content.read',GetReviewQueueItems:'content.read',
            ...YOUTUBE_ACTIONS,
            GetDailyPlan:'ingestion.manage',SaveDailyPlan:'ingestion.manage',RunDailyPlan:'ingestion.manage',
            ClaimYouTubeDailySlot:'youtube.import',HeartbeatYouTubeCollector:'youtube.import',
            GetYouTubeUploadSignature:'youtube.import',GetYouTubeDraft:'youtube.import',CommitYouTubeDraft:'youtube.import',
            RecoverYouTubeUpload:'youtube.import',ReportYouTubeDelivery:'youtube.import',
            ListClassificationFeedback:'content.read',ConfirmClassification:'content.edit',ApproveClassificationExample:'classification.examples.approve',RevokeClassificationExample:'classification.examples.approve',WithdrawClassificationExample:'classification.examples.approve',GetClassificationMetrics:'content.read',CreateClassificationEvaluation:'classification.examples.approve',GetClassificationEvaluation:'content.read',
            PublishVideo:'content.publish',PublishReadyImport:'content.publish',OfflineVideo:'content.publish',RestoreVideo:'content.publish',RejectVideo:'content.review',
            ListTasks:'content.read',CreateImport:'content.edit',RetryTask:'content.edit',
            ListCoaches:'coach.read',SaveCoach:'coach.edit',ListCategories:'content.read',SaveCategory:'category.manage',
            ListAudit:'audit.read',GetUploadSignature:'content.edit',CommitUpload:'content.edit',RefreshMediaInfo:'content.edit',CheckMedia:'content.edit',PrepareMediaRepair:'content.advanced',
            GetMediaHealthOverview:'content.read',GetMediaHealthRun:'content.read',
            ListQuestions:'content.read',QuestionDetail:'content.read',GetQuestionVideos:'content.read',SaveQuestion:'question.manage',SetQuestionStatus:'question.manage',
            SetVideoQuestions:'content.edit',PatchVideoQuestions:'content.edit',
            GetFeedback:'content.advanced',ResolveFeedback:'content.advanced',GetAutomation:'ingestion.manage',
            SetAutomation:'ingestion.manage',TriggerSchedule:'ingestion.manage'}[name];
        if(!capability)throw fail('UNKNOWN_ACTION','没有这个操作');
        const actor=await staff.requireCapability({token,capability});
        Object.defineProperty(actor,'_token',{value:token});
        if (Object.hasOwn(YOUTUBE_ACTIONS,name)) return youtubeChannels.handle(name,params,actor);
        switch(name) {
        case 'GetDailyPlan':return dailyStatus(null,params.includeItems);
        case 'SaveDailyPlan':
            await authorizedTransaction(actor,'ingestion.manage',tx=>daily.save(tx,params));
            return dailyStatus(null,params.includeItems);
        case 'RunDailyPlan': {
            const mode=params.mode===undefined&&independentImmediateRun?'independent':params.mode;
            const execution=await authorizedTransaction(actor,'ingestion.manage',tx=>daily.start(tx,params.requestId,{mode,douyinCount:params.douyinCount,youtubeCount:params.youtubeCount}));
            await dispatchDaily('manual',execution);
            return dailyStatus(execution,params.includeItems);
        }
        case 'HeartbeatYouTubeCollector':case 'ClaimYouTubeDailySlot': {
            if(!youtubeOrgId||params.orgId!==youtubeOrgId)throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
            return authorizedTransaction(actor,'youtube.import',async tx=>{
                if(name==='HeartbeatYouTubeCollector')return {success:true,orgId:youtubeOrgId,...await daily.heartbeat(tx,params)};
                const grant=await youtubeChannels.authorizedVideo(tx,params);
                if(grant.resultVideoId||await existingYoutubeSource(tx,params.sourceVideoId))return {success:true,orgId:youtubeOrgId,dailyManaged:requireManagedYouTube||!!(await daily.read(tx,'daily_settings')),day:dateAt(now()),permitted:false,reason:'EXISTING_SOURCE'};
                const result=await daily.reserve(tx,'youtube',params.sourceVideoId,grant.catalogRunId);
                return {success:true,orgId:youtubeOrgId,...result,reason:result.permitted?'':'QUOTA_UNAVAILABLE'};
            });
        }
        case 'GetYouTubeUploadSignature':case 'CommitYouTubeDraft':case 'GetYouTubeDraft':case 'RecoverYouTubeUpload':return youtubeDraft(name,params,actor);
        case 'ReportYouTubeDelivery': {
            if(!youtubeOrgId||params.orgId!==youtubeOrgId)throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
            return authorizedTransaction(actor,'youtube.import',async tx=>{
                await youtubeChannels.reportDelivery(tx,params,daily.reportDownload);
                return {success:true,orgId:youtubeOrgId};
            });
        }
        case 'ListQuestions':return questions.listQuestions(params);
        case 'QuestionDetail':case 'GetQuestionVideos':return questions.getQuestionVideos(params,actor);
        case 'SaveQuestion':return questions.saveQuestion(params,actor);
        case 'SetQuestionStatus':return questions.saveQuestion({...params,question:{enabled:params.enabled}},actor);
        case 'SetVideoQuestions':return questions.setVideoQuestions(params,actor);
        case 'PatchVideoQuestions':return questions.patchVideoQuestions(params,actor);
        case 'ListClassificationFeedback':return learning.listFeedback(params,actor);
        case 'GetClassificationMetrics':return learning.metrics(actor);
        case 'GetClassificationEvaluation':return learning.getEvaluation(params);
        case 'CreateClassificationEvaluation':return authorizedTransaction(actor,'classification.examples.approve',async(tx,actor)=>{
            const mutation=await learning.mutation(tx,actor,'classification.evaluate',params.clientMutationId,{});if(mutation?.response)return mutation.response;
            const response={success:true,evaluation:await learning.createEvaluation(tx,actor,params)};await learning.saveMutation(mutation,response);return response;
        });
        case 'ApproveClassificationExample':case 'RevokeClassificationExample':case 'WithdrawClassificationExample':
            return authorizedTransaction(actor,'classification.examples.approve',async(tx,actor)=>({success:true,feedback:await learning.approve(tx,actor,params,name!=='ApproveClassificationExample')}));
        case 'ConfirmClassification':return authorizedTransaction(actor,'content.edit',async(tx,actor)=>{
            const mutation=await learning.mutation(tx,actor,'classification.confirm',params.clientMutationId,{videoId:params.videoId,contentSummary:params.contentSummary});if(mutation?.response)return mutationView(mutation.response,actor);
            const current=await byId(TABLE.videos,params.videoId,'videoId',tx);if(!current)throw fail('VIDEO_NOT_FOUND','请先获取可审看的视频素材');checkRevision(current,params);
            if(!httpURL(current.vodURL))throw fail('MEDIA_REQUIRED','请先获取视频素材并完成审看');
            const saved={...plain(current),...(params.contentSummary!==undefined?{contentSummary:clean(params.contentSummary,2000)}:{}),revision:(Number(current.revision)||0)+1,updatedAt:now(),updatedBy:actor.accountId||actor.id};
            if(current.youtubeClassificationStatus)saved.youtubeClassificationStatus='manual';
            if(fingerprint(current)!==fingerprint(saved))await learning.invalidate(tx,saved.videoId,'内容摘要已变化');
            const feedback=await learning.feedback(tx,actor,current,saved,{explicit:true});await tx.collection(TABLE.videos).doc(current._id).set(saved);
            const response={success:true,video:videoView(saved,actor),feedback};await learning.saveMutation(mutation,response);return response;
        });
        case 'GetReviewQueue':{const rows=await inventory();return {success:true,queueIds:filteredInventory(rows,{...params,status:params.status||'needs_attention'}).map(v=>v.videoId),overview:overview(rows)};}
        case 'GetReviewQueueItems':{if(!Array.isArray(params.videoIds)||params.videoIds.length>20||params.videoIds.some(id=>typeof id!=='string'))throw fail('INVALID_QUEUE','每次最多读取20条队列内容');
            const videos=[];for(const id of [...new Set(params.videoIds)]){const v=await findVideo(id);if(v)videos.push(videoView(v,actor));}return {success:true,videos};}
        case 'GetAutomation':return getAutomation();
        case 'SetAutomation':return setAutomation(params,actor);
        case 'TriggerSchedule': {
            if(await daily.read(db,'daily_settings'))throw fail('DAILY_PLAN_MANAGED','请使用每日计划里的立即执行');
            await authorizedTransaction(actor,'ingestion.manage',async(tx,actor)=>{
                const ref=tx.collection(COLLECTIONS.STATE).doc('schedule'),current=await optional(ref)||{};
                const saved={...plain(current),nextAutoFillAt:0};await ref.set(saved);
                await audit(tx,actor,'automation.trigger','automation',current,saved);
            });
            return {success:true,...await schedule(),...await getAutomation()};
        }
        case 'GetOptions':return {...await options(),permissions:actor.capabilities};
        case 'GetOverview':return {success:true,overview:overview(await inventory())};
        case 'ListVideos': {
            const rows=filteredInventory(await inventory(),params);
            return page(rows.map(v=>videoView(v,actor)),params,'videos');
        }
        case 'VideoDetail': {
            const video=await findVideo(params.videoId);if(!video)throw fail('VIDEO_NOT_FOUND','视频不存在');
            const sourceId=String(video.sourceAwemeId||video.sourceVideoId||'');
            const tasks=(await all(COLLECTIONS.TASKS)).filter(task=>task.resultVideoId===video.videoId||sourceId&&String(task.sourceVideoId||'')===sourceId).slice(0,10);
            return {success:true,video:videoView(video,actor),tasks:tasks.map(task=>taskView(task,actor)),...await learning.detail(video.videoId,actor)};
        }
        case 'SaveVideo':return saveVideo(params,actor);
        case 'RefreshMediaInfo':return refreshMediaInfo(params,actor);
        case 'CheckMedia':return checkMedia(params,actor);
        case 'PrepareMediaRepair':return prepareMediaRepair(params,actor);
        case 'GetMediaHealthOverview':return mediaHealth.overview();
        case 'GetMediaHealthRun':return mediaHealth.getRun(params);
        case 'PublishVideo':return setVisibility(params,actor,'published');
        case 'PublishReadyImport':return publishReadyImport(params,actor);
        case 'RestoreVideo':return setVisibility(params,actor,'pending_review');
        case 'RejectVideo':return setVisibility(params,actor,'rejected');
        case 'OfflineVideo':return setVisibility(params,actor,'offline');
        case 'ListTasks': {
            const taskId=clean(params.taskId);
            const exact=taskId?await optional(db.collection(COLLECTIONS.TASKS).doc(taskId)):null;
            const tasks=(taskId?(exact?[exact]:[]):await all(COLLECTIONS.TASKS)).filter(t=>!params.status||params.status==='all'||t.status===params.status).sort((a,b)=>b.updatedAt-a.updatedAt);
            const safe=tasks.map(t=>taskView(t,actor));
            return page(safe,params,'tasks');
        }
        case 'CreateImport':return createImport(params,actor);
        case 'RetryTask':return authorizedTransaction(actor,'content.edit',async(tx,actor)=>{
            const ref=tx.collection(COLLECTIONS.TASKS).doc(params.taskId),current=await optional(ref);
            if(!current)throw fail('TASK_NOT_FOUND','任务不存在');
            if(current.source==='media_health')throw fail('MEDIA_HEALTH_MANAGED','这条修复任务由每周健康检查自动管理，请查看健康报告');
            if(current.kind==='repair_media'&&actor.role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可以重试本次历史素材修复');
            if(current.status==='processing'&&current.leaseExpiresAt>now())throw fail('TASK_BUSY','任务正在处理，请稍后查看');
            const saved={...plain(current),status:'queued',error:null,stage:'queued',leaseToken:'',leaseExpiresAt:0,updatedAt:now()};
            if(saved.dailyCandidate)delete saved.dailyDate;
            if(current.kind==='verify_media') {
                const videoRef=tx.collection(TABLE.videos).doc(current.videoDocumentId),video=await optional(videoRef);
                if(!video||mediaFingerprint(video)!==current.mediaFingerprint)throw fail('MEDIA_TARGET_CHANGED','该任务的素材已变化，请检查当前视频');
                saved.checkpoint={};
                await videoRef.set({...plain(video),mediaIntegrityStatus:'pending',mediaIntegrityMessage:''});
            }
            if(current.kind==='repair_media') {
                assertRepairCurrent(await optional(tx.collection(TABLE.videos).doc(current.videoDocumentId)),current);
                saved.checkpoint={};
            }
            await ref.set(saved);await audit(tx,actor,'import.retry',params.taskId,current,saved);return {success:true,task:taskView(saved,actor)};
        });
        case 'ListCoaches': {const q=clean(params.query).toLowerCase();return page((await all(TABLE.coaches)).filter(c=>!q||String(c.name).toLowerCase().includes(q)),params,'coaches');}
        case 'SaveCoach':return saveCoach(params,actor);
        case 'ListCategories':return {success:true,categories:(await options()).categories};
        case 'SaveCategory':return saveCategory(params,actor);
        case 'ListAudit': {
            const entries=(await all(COLLECTIONS.AUDIT,params.videoId?{targetId:params.videoId}:{})).sort((a,b)=>b.createdAt-a.createdAt);
            if(actor.role!=='owner')for(const entry of entries)if(entry.action==='feedback.resolve') {
                for(const field of ['before','after'])if(entry[field])entry[field]=Object.fromEntries(
                    ['status','videoId','reason','reasonText','resolution','resolvedAt'].filter(key=>entry[field][key]!==undefined).map(key=>[key,entry[field][key]]));
            }
            return page(entries,params,'entries');
        }
        case 'GetUploadSignature':return uploadSignature();
        case 'CommitUpload': {
            const input={...(params.video||params),vodFileId:params.video?.vodFileId||params.vodFileId||params.fileId};
            if(!input.vodFileId)throw fail('MEDIA_REQUIRED','上传结果缺少视频编号，请重新上传');
            const confirmed=await authoritativeMedia(input.vodFileId);Object.assign(input,confirmed);
            const existingVideoId=params.videoId||params.video?.videoId;
            if(existingVideoId)return saveVideo({...params,videoId:existingVideoId,video:params.video||{}},actor,confirmed);
            const result=await authorizedTransaction(actor,'content.edit',(tx,actor)=>storeDraft(tx,input,{actor}));
            return {success:true,video:videoView(result.video,actor),duplicate:result.duplicate};
        }
        case 'GetFeedback': {
            const [reports,claims,errors]=await Promise.all(['plaza_reports','plaza_claims','plaza_client_errors'].map(name=>all(name)));
            if(actor.role==='owner')return {success:true,reports,claims,errors};
            const pick=(row,keys)=>Object.fromEntries(keys.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
            return {success:true,
                reports:reports.map(row=>pick(row,['_id','id','videoId','reason','reasonText','priority','status','createdAt'])),
                claims:claims.map(row=>pick(row,['_id','id','videoId','claimType','status','createdAt'])),
                errors:errors.map(row=>pick(row,['_id','id','videoId','type','code','platform','status','createdAt']))};
        }
        case 'ResolveFeedback': {
            const table={report:'plaza_reports',claim:'plaza_claims',error:'plaza_client_errors'}[params.kind];
            if(!table)throw fail('INVALID_FEEDBACK','请选择有效的反馈类型');
            return authorizedTransaction(actor,'content.advanced',async(tx,actor)=>{const ref=tx.collection(table).doc(params.id),current=await optional(ref);if(!current)throw fail('FEEDBACK_NOT_FOUND','反馈不存在');const saved={...plain(current),status:'resolved',resolution:clean(params.resolution,1000),resolvedBy:actor.accountId||actor.id,resolvedAt:now()};await ref.set(saved);await audit(tx,actor,'feedback.resolve',params.id,current,saved);return {success:true};});
        }
        }
    }
    async function handle(name,params,token) {
        const response=await handleInternal(name,params,token);
        const reads=['ListVideos','VideoDetail','QuestionDetail','GetQuestionVideos'];
        const writes=['SaveVideo','RefreshMediaInfo','CheckMedia','PublishVideo','RestoreVideo','RejectVideo','OfflineVideo','CommitUpload','SetVideoQuestions','PatchVideoQuestions'];
        if(!reads.includes(name)&&!writes.includes(name))return response;
        try{return await questions.hydrateWorkbenchResponse(response);}
        catch(error){if(reads.includes(name))throw error;return {...response,questionRefreshRequired:true};}
    }
    return {handle,ensureCollections,COLLECTIONS,questions,dailyTick};
}
module.exports={createContentWorkbench,COLLECTIONS,TAXONOMY};
