import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {fetchClassificationMetadata} from './youtube-classification-metadata.mjs'

const filename = 'workbench-deliveries.sqlite'
const leaseMs = 3 * 60 * 1000
const recoveryInterval = 5 * 60 * 1000
const knownPhases = ['ready','uploading','committing','vod_received','awaiting_cloud_check','cloud_check_failed','verified']
const keyOf = (config,task) => [config.origin,config.orgId,task.channelId,task.sourceVideoId]

export function deliveryDb(home) {
  fs.mkdirSync(home,{recursive:true})
  const db = new DatabaseSync(path.join(home,filename))
  try {
    db.exec(`PRAGMA busy_timeout=12000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS deliveries(
      origin TEXT NOT NULL, org TEXT NOT NULL, channel TEXT NOT NULL, source TEXT NOT NULL,
      sha TEXT NOT NULL, phase TEXT NOT NULL, vod TEXT, draft TEXT, owner TEXT, leaseEnd INTEGER,
      updated INTEGER NOT NULL DEFAULT 0, problem TEXT, operatorVod INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(origin,org,channel,source))`)
    const columns=db.prepare('PRAGMA table_info(deliveries)').all().map(column=>column.name)
    if (!columns.includes('operatorVod'))
      db.exec('ALTER TABLE deliveries ADD COLUMN operatorVod INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('classificationMetadata'))
      db.exec('ALTER TABLE deliveries ADD COLUMN classificationMetadata TEXT')
    if (!columns.includes('workflowStatus'))
      db.exec('ALTER TABLE deliveries ADD COLUMN workflowStatus TEXT')
    if (!columns.includes('failureCount'))
      db.exec('ALTER TABLE deliveries ADD COLUMN failureCount INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('nextAttemptAt'))
      db.exec('ALTER TABLE deliveries ADD COLUMN nextAttemptAt INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('firstAbsentAt'))
      db.exec('ALTER TABLE deliveries ADD COLUMN firstAbsentAt INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('problemCode'))
      db.exec('ALTER TABLE deliveries ADD COLUMN problemCode TEXT')
    db.exec('COMMIT')
  } catch (error) { db.close();throw error }
  return db
}

export function deliveryStatus(home,config) {
  if (!config || !fs.existsSync(path.join(home,filename))) return []
  const db = new DatabaseSync(path.join(home,filename),{readOnly:true})
  try {
    const columns=db.prepare('PRAGMA table_info(deliveries)').all().map(column=>column.name)
    const extra=['workflowStatus','failureCount','nextAttemptAt','problemCode'].map(name=>columns.includes(name)?name:'NULL AS '+name).join(',')
    return db.prepare(`SELECT source,channel,phase,vod,draft,updated,problem,${extra} FROM deliveries WHERE origin=? AND org=? ORDER BY updated`)
      .all(config.origin,config.orgId)
  } finally { db.close() }
}

// Record the turn before opening the file: a missing MP4 has no delivery row yet.
export function takeDeliveryTurn(home,config,tasks,now=Date.now) {
  if(!tasks.length)return null
  const db=deliveryDb(home)
  try {
    db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS delivery_turns(origin TEXT,org TEXT,channel TEXT,source TEXT,at INTEGER,PRIMARY KEY(origin,org,channel,source))')
    const at=now()
    db.prepare('DELETE FROM delivery_turns WHERE at<?').run(at-7*86400000)
    const times=new Map(db.prepare('SELECT channel,source,at FROM delivery_turns WHERE origin=? AND org=?')
      .all(config.origin,config.orgId).map(r=>[r.channel+':'+r.source,r.at]))
    const last=t=>times.get(t.channelId+':'+t.sourceVideoId)||0
    const next=tasks.reduce((best,t)=>last(t)<last(best)?t:best)
    db.prepare('INSERT OR REPLACE INTO delivery_turns VALUES(?,?,?,?,?)').run(...keyOf(config,next),at)
    db.exec('COMMIT')
    return next
  } finally {db.close()}
}

// Only a checked receipt from this production workbench can suppress the same
// source. Never convert a historical manual receipt into today's delivery.
export function manualReceipts(directory,config) {
  const receipts=new Map()
  if (config.environment!=='production' || !fs.existsSync(directory)) return receipts
  for (const file of fs.readdirSync(directory,{withFileTypes:true})) {
    if (!file.isFile() || !file.name.endsWith('-handoff.json')) continue
    const item=JSON.parse(fs.readFileSync(path.join(directory,file.name),'utf8').replace(/^\uFEFF/,''))
    const proof=item.productionReceipt
    if (!proof || proof.workbench!==config.origin+'/plaza/content-workbench.html') continue
    if (item.sourcePlatform!=='youtube' || !/^UC[\w-]{22}$/.test(item.channelId) || !/^[\w-]{11}$/.test(item.videoId) ||
        item.sourceUrl!=='https://www.youtube.com/watch?v='+item.videoId || !/^[a-f0-9]{64}$/.test(item.sha256) ||
        !/^\d+$/.test(proof.vodFileId) || !proof.title || proof.method!=='manual_upload' ||
        proof.librarySearchMatches!==1 || proof.videoManagementFileIdVerified!==true ||
        proof.published!==false || proof.mediaIntegrityPassed!==true || !(proof.previewSecondsPlayed>0)) throw Error('本地手工回执不完整，请核对后再同步')
    const old=receipts.get(item.videoId)
    if (old && (old.channel!==item.channelId || old.vod!==proof.vodFileId)) throw Error('同一作品的手工回执冲突')
    receipts.set(item.videoId,{source:item.videoId,channel:item.channelId,vod:proof.vodFileId,title:proof.title})
  }
  return receipts
}

export function reconcileFileId(home,config,id,fileId) {
  if (!/^[\w-]{11}$/.test(id) || !/^[\w-]{1,160}$/.test(fileId)) throw Error('请提供作品 ID 和点播完成回执上的文件 ID')
  const db=deliveryDb(home)
  try {
    const result=db.prepare(`UPDATE deliveries SET vod=?,phase='vod_received',operatorVod=1,problem=NULL,problemCode=NULL,
      failureCount=0,nextAttemptAt=0,firstAbsentAt=0,updated=?
      WHERE origin=? AND org=? AND source=? AND draft IS NULL AND (owner IS NULL OR leaseEnd<?)
      AND ((phase='committing' AND vod IS NULL) OR (phase='vod_received' AND operatorVod=1))`)
      .run(fileId,Date.now(),config.origin,config.orgId,id,Date.now())
    if (result.changes!==1) throw Error('当前没有等待人工核对的这条上传记录')
  } finally {db.close()}
}

function assertGrant(remote,config,task) {
  if (remote?.success!==true || remote.authorized!==true || remote.orgId!==config.orgId ||
      remote.sourceVideoId!==task.sourceVideoId || remote.channelId!==task.channelId ||
      remote.coachId!==task.coachId || remote.kind!==task.kind) throw Error('工作台返回的授权归属与本机任务不一致')
}

function confirmedVideo(remote,config,task,media,storedVod,aiClassificationEnabled) {
  assertGrant(remote,config,task)
  const v=remote.video
  const privateDraft=v?.workflowStatus==='pending_review' && v.isAuthorized===false
  const published=v?.workflowStatus==='published' && v.isAuthorized===true &&
    v.publicationSource==='youtube_catalog' && task.selection==='catalog' && v.mediaVerification?.status==='verified'
  if (!v || !v.videoId || v.orgId!==config.orgId || v.channelId!==task.channelId || v.coachId!==task.coachId ||
      v.sourcePlatform!=='youtube' || v.sourceVideoId!==media.videoId || (!aiClassificationEnabled && !v.categoryId) ||
      (!privateDraft && !published) || !v.vodFileId ||
      (storedVod && v.vodFileId!==storedVod) || v.sha256!==media.sha256 || v.bytes!==media.bytes ||
      v.seconds!==media.seconds) throw Error('云端草稿的隐私状态、素材或来源回执不匹配')
  const state=v.mediaVerification?.status
  return {phase:state==='verified'?'verified':state==='failed'?'cloud_check_failed':'awaiting_cloud_check',
    draft:v.videoId,vod:v.vodFileId,workflowStatus:v.workflowStatus}
}

async function checkLocalFile(media) {
  const stat=fs.statSync(media.localPath)
  if (!stat.isFile() || stat.size!==media.bytes) throw Error('本地持久副本大小不一致')
  const hash=createHash('sha256')
  for await (const part of fs.createReadStream(media.localPath)) hash.update(part)
  if (hash.digest('hex')!==media.sha256) throw Error('本地持久副本校验失败')
}

export async function deliverOne({home,config,task,media,call,upload,now=Date.now,isPaused=()=>false,
    aiClassificationEnabled=false,fetchMetadata=fetchClassificationMetadata,retryEnabled=config.environment==='production'}) {
  if (!['authorized','draft_created'].includes(task.state) || media.sourcePlatform!=='youtube' ||
      media.channelId!==task.channelId || media.kind!==task.kind || media.videoId!==task.sourceVideoId ||
      !/^[a-f0-9]{64}$/.test(media.sha256)) throw Error('本地成片和任务归属不匹配')
  const db=deliveryDb(home), k=keyOf(config,task), owner=randomUUID()
  const where='origin=? AND org=? AND channel=? AND source=?'
  let heartbeat
  try {
    db.prepare(`INSERT OR IGNORE INTO deliveries(origin,org,channel,source,sha,phase) VALUES(?,?,?,?,?,'ready')`).run(...k,media.sha256)
    const get=()=>db.prepare('SELECT * FROM deliveries WHERE '+where).get(...k)
    let row=get()
    if (row.sha!==media.sha256) throw Error('同一来源的本地文件发生变化，需要核对')
    if (row.phase==='verified') return {phase:'verified',draft:row.draft,workflowStatus:row.workflowStatus}
    if (isPaused()) return {phase:'paused'}
    if (retryEnabled && row.nextAttemptAt>now()) return {phase:'retry_wait',retryAt:row.nextAttemptAt}
    const claimed=db.prepare('UPDATE deliveries SET owner=?,leaseEnd=? WHERE '+where+' AND (owner IS NULL OR leaseEnd<?)')
      .run(owner,now()+leaseMs,...k,now())
    if (!claimed.changes) return {phase:'busy'}
    const save=(phase,vod=null,draft=null,problem=null,workflowStatus=null)=>{
      if (!knownPhases.includes(phase)) throw Error('未知的交付状态')
      const changed=db.prepare(`UPDATE deliveries SET phase=?,vod=COALESCE(?,vod),draft=COALESCE(?,draft),
        updated=?,problem=?,workflowStatus=COALESCE(?,workflowStatus) WHERE `+where+' AND owner=?')
        .run(phase,vod,draft,now(),problem,workflowStatus,...k,owner)
      if (changed.changes!==1) throw Error('该次上传已由另一轮任务接手')
      if(['vod_received','awaiting_cloud_check','verified'].includes(phase))
        db.prepare('UPDATE deliveries SET failureCount=0,nextAttemptAt=0,firstAbsentAt=0,problemCode=NULL WHERE '+where+' AND owner=?').run(...k,owner)
    }
    const recoveryWait=(code,firstAbsentAt=0)=>{
      db.prepare('UPDATE deliveries SET problem=?,problemCode=?,updated=?,nextAttemptAt=?,firstAbsentAt=? WHERE '+where+' AND owner=?')
        .run(code,code,now(),now()+recoveryInterval,firstAbsentAt,...k,owner)
      return {phase:'committing',retryAt:now()+recoveryInterval}
    }
    heartbeat=setInterval(()=>{
      try { db.prepare('UPDATE deliveries SET leaseEnd=? WHERE '+where+' AND owner=?').run(now()+leaseMs,...k,owner) } catch {}
    },30000)
    heartbeat.unref()
    const identity={channelId:media.channelId,sourceVideoId:media.videoId}
    const accept=remote=>{
      const result=confirmedVideo(remote,config,task,media,get().vod,aiClassificationEnabled)
      save(result.phase,result.vod,result.draft,null,result.workflowStatus)
      return result
    }
    const current=await call('GetYouTubeDraft',identity)
    assertGrant(current,config,task)
    if (current.video) return accept(current)
    row=get()
    if (task.state==='draft_created' || row.draft) throw Error('已登记的草稿在服务器上缺失，请核对')
    if (row.phase==='committing' && !row.vod) {
      if(!current.uploadRecoverySupported){
        save('committing',null,null,'点播最终回执缺失，请核对文件 ID')
        return {phase:'committing'}
      }
      await checkLocalFile(media)
      const result=await call('RecoverYouTubeUpload',{...identity,sha256:media.sha256,bytes:media.bytes,seconds:media.seconds})
      assertGrant(result,config,task)
      if(result.video)return accept(result)
      const recovery=result.recovery
      if(recovery?.status==='found'&&typeof recovery.fileId==='string'&&/^[\w-]{1,160}$/.test(recovery.fileId)){
        save('vod_received',recovery.fileId)
      } else if(recovery?.status==='absent'){
        // Two independent complete VOD searches, separated by a poll, protect
        // against a delayed commit or a temporarily incomplete media index.
        if(!row.firstAbsentAt||now()-row.firstAbsentAt<recoveryInterval)
          return recoveryWait('VOD_RECOVERY_RECHECK',row.firstAbsentAt||now())
        save('ready')
        db.prepare('UPDATE deliveries SET firstAbsentAt=0,nextAttemptAt=0,problemCode=NULL WHERE '+where+' AND owner=?').run(...k,owner)
      }else{
        return recoveryWait(recovery?.status==='conflict'?'VOD_RECOVERY_CONFLICT':'VOD_RECOVERY_PENDING')
      }
      row=get()
    }
    if (current.categoryId!==task.categoryId) throw Error('频道分类设置已变更，请重新同步')
    if (!aiClassificationEnabled && !current.categoryId) throw Error('请先在教练页选择有效二级分类')
    if (!row.vod) {
      if (isPaused()) return {phase:'paused'}
      await checkLocalFile(media)
      const signed=await call('GetYouTubeUploadSignature',identity)
      assertGrant(signed,config,task)
      if (signed.video) return accept(signed)
      if (!signed.signature || !current.sourceContext || signed.sourceContext!==current.sourceContext)
        throw Error('签名缺少已核对的来源标记')
      const browserChannel=/^VOD_(BROWSER_LAUNCH|SETUP)/.test(row.problemCode||'')&&row.failureCount%2===1?'chrome':'msedge'
      save('uploading')
      await upload({config,home,media,signature:signed.signature,browserChannel,
        beforeCommit:()=>save('committing'),
        onReceipt:vod=>{if(typeof vod!=='string'||!/^[\w-]{1,160}$/.test(vod))throw Error('点播回执无效');save('vod_received',vod)}})
      row=get()
      if (!row.vod) throw Error('点播没有返回可验证的文件 ID')
    }
    if (isPaused()) return {phase:'vod_received'}
    let classificationMetadata
    if (aiClassificationEnabled) {
      classificationMetadata=row.classificationMetadata
        ? JSON.parse(row.classificationMetadata) : await fetchMetadata(identity)
      if (!row.classificationMetadata && Object.keys(classificationMetadata).length)
        db.prepare('UPDATE deliveries SET classificationMetadata=? WHERE '+where+' AND owner=?')
          .run(JSON.stringify(classificationMetadata),...k,owner)
      if (isPaused()) return {phase:'vod_received'}
    }
    return accept(await call('CommitYouTubeDraft',{...identity,vodFileId:row.vod,sha256:media.sha256,
      bytes:media.bytes,seconds:media.seconds,title:media.title,categoryId:current.categoryId,classificationMetadata}))
  } catch (error) {
    // Keep response bodies, signed URLs and vendor diagnostics out of durable logs.
    const code=typeof error.code==='string' && /^[A-Z][A-Z_0-9]{1,64}$/.test(error.code)?error.code:'DELIVERY_RETRY'
    const safeMessage=/^[\u3400-\u9fff ，。、]+$/.test(error.message||'')?error.message:code
    const count=Math.min(100000,(getSafeFailureCount(db,where,k)||0)+1)
    const nextAttemptAt=retryEnabled?now()+Math.min(60*60000,recoveryInterval*2**Math.min(4,count-1)):0
    db.prepare('UPDATE deliveries SET updated=?,problem=?,problemCode=?,failureCount=?,nextAttemptAt=?,firstAbsentAt=0 WHERE '+where+' AND owner=?')
      .run(now(),safeMessage,code,count,nextAttemptAt,...k,owner)
    throw Object.assign(new Error(safeMessage),{code})
  } finally {
    clearInterval(heartbeat)
    try {db.prepare('UPDATE deliveries SET owner=NULL,leaseEnd=NULL WHERE '+where+' AND owner=?').run(...k,owner)}
    finally {db.close()}
  }
}

function getSafeFailureCount(db,where,key) {
  return db.prepare('SELECT failureCount FROM deliveries WHERE '+where).get(...key)?.failureCount
}
