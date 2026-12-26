import path from 'node:path'
export {manualReceipts} from './workbench-delivery.mjs'
import {fileURLToPath} from 'node:url'
import {execFile,spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {deliverOne,deliveryStatus,manualReceipts,reconcileFileId,takeDeliveryTurn} from './workbench-delivery.mjs'
import {uploadVod} from './vod-client/upload.mjs'
import {catalogCapabilities,readWorkbenchConfig,openWorkbenchApi} from './workbench-api.mjs'
import {sandboxAvailability,downloadSnapshot} from './sandbox-worker.mjs'
import {syncYouTubeHandles} from './workbench-handles.mjs'

const script=fileURLToPath(import.meta.url)
const root=path.dirname(script)
const home=path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(root,'.collector'))
const runFile=promisify(execFile)
function local(...args) {
  const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',path.join(root,'collector.mjs'),...args],
    {cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024})
  if (result.status!==0) throw Error('无法读取本机已校验的成片或来源记录')
  return JSON.parse(result.stdout)
}

export async function admitDailyTasks({call,orgId,eligible,issues,guestReady,sourceChannels,prior,manual,onCapacity,download}) {
  const isCached=t=>sourceChannels['youtube:'+t.sourceVideoId]===t.channelId
  const blocked=new Set()
  const candidates=eligible.filter(task=>{
    const proof=manual.get(task.sourceVideoId)
    const job=download?.jobs[task.sourceVideoId]
    const channel=sourceChannels['youtube:'+task.sourceVideoId]
    if (proof && proof.channel!==task.channelId || channel && channel!==task.channelId ||
        job?.channelId && job.channelId!==task.channelId ||
        !isCached(task) && job && (job.blocked || download.key && job.binding!==download.key)) {
      blocked.add(task.sourceVideoId)
      return false
    }
    return !proof && (guestReady||isCached(task))
  })
  let available=candidates.length,cached=candidates.filter(isCached).length
  const heartbeat=()=>call('HeartbeatYouTubeCollector',{orgId,...catalogCapabilities,ready:guestReady||cached>0,
    scanned:issues.length===0,available,...(download&&{supportsDownloadQueue:true})})
  const report=await heartbeat()
  if (report.success!==true || report.orgId!==orgId || typeof report.dailyManaged!=='boolean') throw Error('每日计划状态未确认')
  const grants=[]
  const reserved=new Set(report.reservedDownloads||[])
  const reportProgress=async(task,phase)=>{
    const receipt=task.deliveryReceipt
    if(receipt?.phase===phase && Date.now()-receipt.seenAt<15*60000)return
    try {
      await call('ReportYouTubeDelivery',{orgId,channelId:task.channelId,sourceVideoId:task.sourceVideoId,phase,attempts:0,retryAt:0})
    } catch(error) {
      issues.push({stage:'download_report',sourceVideoId:task.sourceVideoId,error:error.code||'DOWNLOAD_REPORT_UNAVAILABLE'})
    }
  }
  for(const task of eligible)if(blocked.has(task.sourceVideoId)&&reserved.has(task.sourceVideoId))
    await reportProgress(task,'needs_reconcile')
  let occupied=candidates.some(t=>reserved.has(t.sourceVideoId)&&!isCached(t))
  const priority=t=>isCached(t)?2:download?.jobs[t.sourceVideoId]?1:0
  // Receipted/uncertain commits are read back before any fresh download.
  for (const task of candidates.sort((a,b)=>priority(b)-priority(a))) {
    const row=prior.get(task.sourceVideoId)
    if (row?.vod || row?.phase==='committing') {grants.push(task);continue}
    if (!report.dailyManaged) continue
    if (download && occupied && !isCached(task) && !reserved.has(task.sourceVideoId))continue
    let claim
    try {
      claim=await call('ClaimYouTubeDailySlot',{orgId,channelId:task.channelId,sourceVideoId:task.sourceVideoId})
      if (claim.success!==true || claim.orgId!==orgId || typeof claim.permitted!=='boolean') throw Error('每日名额回执无效')
    } catch(error) {
      issues.push({stage:'claim',sourceVideoId:task.sourceVideoId,error:error.code||'CLAIM_UNAVAILABLE'})
      continue
    }
    if (claim.dailyManaged===true && claim.permitted) {
      grants.push(task)
      if(download && !isCached(task)){
        occupied=true
        const job=download.jobs[task.sourceVideoId]
        const active=download.last?.activeId===task.sourceVideoId && download.last.state==='downloading'
        if(report.reservedDownloads)await reportProgress(task,active?'downloading':job?'download_submitted':'download_queued')
      }
    }
    else if (claim.reason==='EXISTING_SOURCE') {
      available--
      if (isCached(task)) cached--
    }
  }
  if (available!==candidates.length) await heartbeat()
  onCapacity?.({available,cached,scanned:issues.length===0,guestReady})
  return grants
}

// One upload can outlive the task scheduler interval. Check the guest in a
// separate hidden process so that an idle guest cannot block the VOD SDK.
function renewDuringUpload(call,orgId,capacity) {
  if (!capacity) return ()=>{}
  let pending=false,stopped=false
  const timer=setInterval(async()=>{
    if (pending) return
    pending=true
    try {
      const {stdout}=await runFile(process.execPath,['--disable-warning=ExperimentalWarning',
        path.join(root,'sandbox-worker.mjs'),'health'],{windowsHide:true,timeout:90000})
      if (stopped) return
      const ready=JSON.parse(stdout).ready===true
      const paused=local('status').paused
      await call('HeartbeatYouTubeCollector',{orgId,...catalogCapabilities,ready:!paused&&(ready||capacity.cached>0),
        scanned:capacity.scanned && (!ready || capacity.guestReady),available:paused?0:ready?capacity.available:capacity.cached})
    } catch { /* The server expires an unreachable station and keeps in-flight uploads. */ }
    finally {pending=false}
  },3*60000)
  timer.unref()
  return ()=>{stopped=true;clearInterval(timer)}
}

async function dispatch([cmd='status',...args]) {
  const config=await readWorkbenchConfig(home)
  if (!config) {
    if (cmd!=='scan' && cmd!=='status') throw Error('尚未绑定工作台')
    return {configured:false}
  }
  if (cmd==='avatars' && args.length===0) {
    const {syncCoachAvatar}=await import('./workbench-avatars.mjs')
    return syncCoachAvatar({home,config,call:openWorkbenchApi(home,config),isPaused:()=>local('status').paused})
  }
  if (cmd==='check' && args.length===0) {
    const call=openWorkbenchApi(home,config)
    const manifest=await call('GetYouTubeCollectorManifest',{orgId:config.orgId,page:1,pageSize:1,...catalogCapabilities})
    if (manifest.orgId!==config.orgId || manifest.success!==true) throw Error('工作台没有确认该组织的采集权限')
    return {configured:true,authenticated:true,environment:config.environment||'staging',orgId:config.orgId,username:config.username}
  }
  const rows=deliveryStatus(home,config)
  const manual=manualReceipts(home,config)
  if (cmd==='status') return {configured:true,environment:config.environment||'staging',orgId:config.orgId,receipts:rows,manualReceipts:[...manual.values()]}
  if (cmd==='reconcile' && args.length===2) {
    reconcileFileId(home,config,args[0],args[1])
    return {state:'vod_received',sourceVideoId:args[0]}
  }
  if (cmd!=='scan' || args.length) throw Error('使用 backend status、check、scan 或 reconcile 视频ID 点播文件ID')
  const queue=local('status')
  if (queue.paused && config.environment!=='production') return {paused:true}
  const call=await openWorkbenchApi(home,config)
  if (queue.paused) {
    await call('HeartbeatYouTubeCollector',{orgId:config.orgId,...catalogCapabilities,ready:false,scanned:false,available:0})
    return {paused:true}
  }
  const {syncWorkbenchChannels}=await import('./workbench-channels.mjs')
  const previous=new Map(rows.map(r=>[r.source,r]))
  const verifiedChannels=Object.fromEntries(queue.source_ids.map(id=>[id,queue.source_channels[id]]))
  let admit,capacity,handles
  if (config.environment==='production') {
    const guestReady=sandboxAvailability()
    if (guestReady) await call('HeartbeatYouTubeCollector',{orgId:config.orgId,...catalogCapabilities,ready:true,scanned:false,available:0})
    try{handles=await syncYouTubeHandles({home,config,call,isPaused:()=>local('status').paused})}
    catch(error){handles={error:error.message}}
    if(local('status').paused){
      await call('HeartbeatYouTubeCollector',{orgId:config.orgId,...catalogCapabilities,ready:false,scanned:false,available:0})
      return {paused:true}
    }
    admit=(eligible,issues)=>admitDailyTasks({call,orgId:config.orgId,eligible,issues,guestReady,
      sourceChannels:verifiedChannels,prior:previous,manual,download:downloadSnapshot(),onCapacity:value=>{capacity=value}})
  }
  const snapshot=await syncWorkbenchChannels({home,orgId:config.orgId,call,admit})
  if (snapshot.orgId!==config.orgId || !Array.isArray(snapshot.tasks)) throw Error('云端任务清单归属不匹配')
  const candidates=[...snapshot.tasks,...(snapshot.completedTasks||[])].filter(t=>
    !manual.has(t.sourceVideoId) && verifiedChannels['youtube:'+t.sourceVideoId]===t.channelId && previous.get(t.sourceVideoId)?.phase!=='verified')
  candidates.sort((a,b)=>(previous.get(a.sourceVideoId)?.updated||0)-(previous.get(b.sourceVideoId)?.updated||0))
  const report={configured:true,orgId:config.orgId,waiting:candidates.length,errors:snapshot.errors||[]}
  if(handles?.resolved||handles?.error)report.handles=handles
  const due=candidates.filter(t=>!previous.get(t.sourceVideoId)?.nextAttemptAt || previous.get(t.sourceVideoId).nextAttemptAt<=Date.now())
  if (due.length) {
    const task=takeDeliveryTurn(home,config,due)
    const stopRenewal=renewDuringUpload(call,config.orgId,capacity)
    try {const media=local('handoff',task.sourceVideoId)
      report.delivery=await deliverOne({home,config,task,media,call,upload:uploadVod,
        aiClassificationEnabled:snapshot.aiClassificationEnabled,isPaused:()=>local('status').paused})
      report.delivery.sourceVideoId=task.sourceVideoId
    } catch(error){report.errors.push({stage:'delivery',sourceVideoId:task.sourceVideoId,error:error.message})}
    finally {
      stopRenewal()
      if(config.environment==='production'){
        try{
          const row=deliveryStatus(home,config).find(r=>r.source===task.sourceVideoId)
          await call('ReportYouTubeDelivery',{orgId:config.orgId,channelId:task.channelId,sourceVideoId:task.sourceVideoId,
            phase:row?.phase||'ready',code:row?row.problemCode||'':'LOCAL_MEDIA_UNAVAILABLE',
            attempts:row?.failureCount||0,retryAt:row?row.nextAttemptAt||0:Date.now()+5*60000})
        }catch(e){report.errors.push({stage:'delivery_report',sourceVideoId:task.sourceVideoId,error:e.code||'DELIVERY_REPORT_UNAVAILABLE'})}
      }
    }
  }
  if (config.environment==='production' && snapshot.catalogDemand?.remaining) {
    try {
      const {submitCatalogCandidates}=await import('./youtube-catalog-sample.mjs')
      report.catalog=await submitCatalogCandidates({home,config,call,initialDemand:snapshot.catalogDemand,scanIssues:snapshot.errors,isPaused:()=>local('status').paused})
      if(report.catalog?.exhausted && capacity?.scanned && !local('status').paused)
        await call('HeartbeatYouTubeCollector',{orgId:config.orgId,...catalogCapabilities,
          ready:capacity.guestReady||capacity.cached>0,scanned:true,available:capacity.available,catalogExhaustedRunId:report.catalog.runId,
          ...(report.catalog.scopeKey&&{catalogExhaustedScopeKey:report.catalog.scopeKey})})
    } catch(e) {report.errors.push({stage:'public_catalog',error:e.message})}
  }
  return report
}
if (process.argv[1] && path.resolve(process.argv[1])===script) {
  try { console.log(JSON.stringify(await dispatch(process.argv.slice(2)),null,2)) }
  catch(error) { console.error(error.message);process.exitCode=1 }
}
