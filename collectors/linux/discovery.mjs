// Catalog metadata only. No download, upload, staff session or VOD credentials.
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readWorkbenchManifest} from '../windows/workbench-channels.mjs'
import {syncYouTubeHandles,resolveYouTubeHandle} from '../windows/workbench-handles.mjs'
import {submitCatalogCandidates,readPublicItem,publicChecks} from '../windows/youtube-catalog-sample.mjs'
import {orderedEntries} from '../windows/youtube-channel-order.mjs'
import {channelById,cloudBindingKey,configurePartner,openTab,partners,scanPartners} from '../windows/partner-channels.mjs'
import {createTikHubCatalog,createTikHubRequest} from './tikhub-catalog.mjs'
import {readResumableBaseline} from './channel-baseline.mjs'
import {avatarThumbnail} from '../windows/workbench-avatars.mjs'
import {chooseAvatar,downloadLinuxAvatar,syncLinuxAvatar} from './avatars.mjs'

const actions={GetYouTubeCollectorManifest:'LinuxDiscoveryPlan',ConfirmYouTubeDiscovery:'LinuxDiscoveryItem',
  ListYouTubeHandleJobs:'LinuxDiscoveryHandles',ResolveYouTubeHandle:'LinuxDiscoveryResolveHandle',Report:'LinuxDiscoveryReport',
  ClaimAvatar:'LinuxClaimAvatar',FillAvatar:'LinuxFillAvatar',AvatarFailure:'LinuxAvatarFailure',AvatarThumbnail:'LinuxAvatarThumbnail'}
const noProxy=()=>''
function publicCatalogRequest(address,_proxy,body){
  const u=new URL(address)
  if(u.origin!=='https://www.youtube.com' || u.username || u.password ||
    !(body ? u.pathname==='/youtubei/v1/browse' :
      u.pathname==='/watch' || /^\/channel\/UC[\w-]{22}\/(videos|shorts)$/.test(u.pathname) ||
      /^\/@[\p{L}\p{M}\p{N}_.·-]{1,100}\/videos$/u.test(decodeURIComponent(u.pathname))))
    throw Error('非公开目录地址')
  const args=['-q','--proto','=https','--fail','--silent','--show-error','--compressed','--max-time','15']
  if(body)args.push('-H','Content-Type: application/json','--data-binary','@-')
  const res=spawnSync('curl',[...args,'--',u.href],{encoding:'utf8',input:body?JSON.stringify(body):undefined,
    timeout:17000,maxBuffer:12*1024*1024})
  if(res.error||res.status!==0)throw Error('公开目录读取失败，保留检查点')
  return res.stdout
}
const tab=(p,k)=>openTab({...p,url:'https://www.youtube.com/channel/'+p.id},k,publicCatalogRequest,noProxy)
const list=(p,k,stop)=>tab(p,k)(p.publicVideos && k==='videos'?'Public':'Latest',100,stop)
const openPublic=(p,k)=>{const read=tab(p,k);return resume=>read(p.publicVideos&&k==='videos'?'Public':'Latest',1,undefined,{resume,saveContinuation:true})}
const entries=(rotation,c,k,options)=>orderedEntries(rotation,c,k,{...options,
  open:(p,kind)=>{const read=tab(p,kind);return resume=>read('Latest',1,undefined,{resume,saveContinuation:true})}})

export async function scanOnce({home,config,call,manifest=readWorkbenchManifest,collect=submitCatalogCandidates,
    readEntries=entries,readMetadata=item=>readPublicItem(item,publicCatalogRequest,noProxy),readDirectory=list,
    readInitialDirectory=(dir,p,k)=>readResumableBaseline(dir,p,k,{open:openPublic})}){
  let runId=null
  try{
    const first=await manifest(call,config.orgId)
    if(first.discoveryOwner!=='linux')throw Error('云端尚未切换目录负责人')
    const demand=first.catalogDemand
    if(!demand?.remaining){await call('Report',{state:'idle'});return {state:'idle'}}
    runId=demand.runId
    await call('Report',{state:'scanning',runId})
    const report=await collect({home,config,call,initialDemand:demand,isPaused:()=>false,manifest,
      entriesFor:readEntries,historyFor:(_home,_cfg,snapshot)=>({ids:new Map([...snapshot.rows.keys()].map(id=>[id,new Set(['cloud'])])),warnings:[]}),
      checks:(dir,cfg)=>publicChecks(dir,cfg,readMetadata),
      prepareKind:(c,k)=>{
        if(!c.authorizedNew?.[k])return
        const binding=createHash('sha256').update(cloudBindingKey(config)).digest('hex').slice(0,24)
        const name=Object.keys(partners).find(n=>partners[n].id===c.channelId)||c.channelId
        const dir=path.join(home,'cloud-scan',binding,name+'-'+k+'-'+c.scopeEpoch[k])
        const p=channelById(c.channelId)
        const pending=Symbol('initial baseline pending')
        try{
          configurePartner(dir,p,k,false,(partner,kind)=>{
            const baseline=readInitialDirectory(dir,partner,kind)
            if(baseline.hasMore)throw pending
            return baseline
          })
        }catch(error){if(error===pending)return false;throw error}
        fs.rmSync(path.join(dir,'initial-baseline.json'),{force:true})
        if(scanPartners(dir,readDirectory,[p]).errors.length)throw Error('新增目录检查未完成')
        return true
      }})
    if(!report || report.busy)return {state:'busy'}
    const state=report.accepted?'selected':report.unverified?'failed':report.exhausted?'exhausted':'scanning'
    await call('Report',{state,runId,scopeKey:report.scopeKey})
    return {state,runId,accepted:report.accepted}
  }catch(error){
    try{await call('Report',{state:'failed',runId})}catch{}
    throw error
  }
}

async function main(){
  const provider=process.env.PLAZA_DISCOVERY_PROVIDER||'public'
  if(!['public','tikhub'].includes(provider))throw Error('目录服务提供方无效')
  const catalog=provider==='tikhub'?createTikHubCatalog({request:createTikHubRequest(process.env.PLAZA_TIKHUB_TOKEN)}):null
  if(process.argv[2]==='--probe'){
    const id=process.argv[3]
    if(!catalog||process.argv.length!==4||!/^UC[\w-]{22}$/.test(id||''))throw Error('只读验证：请设置 TikHub 提供方并指定频道 ID')
    for(const kind of ['videos','shorts']){
      const read=catalog.open({id},kind),head=read(null)
      const second=head.hasMore?read(head.continuation):null
      const sample=head.entries[0]
      const metadata=sample?catalog.readMetadata({id:sample.id,channelId:id,kind}):null
      console.log(JSON.stringify({kind,channelId:id,firstPage:head.entries.length,
        secondPage:second?.entries.length??null,hasMore:second?.hasMore??head.hasMore,
        uniqueIds:new Set([...head.entries,...(second?.entries||[])].map(e=>e.id)).size,
        sampleId:sample?.id??null,metadataConfirmed:!!metadata,publicationDateConfirmed:!!metadata?.sourcePublishedBy}))
    }
    return
  }
  const {PLAZA_DISCOVERY_ENDPOINT:endpoint,PLAZA_DISCOVERY_ORG:orgId,PLAZA_LINUX_DISCOVERY_KEY:key,
    STATE_DIRECTORY:home}=process.env
  const url=new URL(endpoint)
  if(!orgId || !key || !home || url.protocol!=='https:' || url.username || url.password || url.search || url.hash)
    throw Error('请配置服务专用 HTTPS 入口、组织、凭据和状态目录')
  const config={environment:'production',origin:url.origin,orgId,bindingId:'linux:'+url.href+':'+orgId+(catalog?':tikhub':'')}
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  const call=async(name,params)=>{
    if(!Object.hasOwn(actions,name))throw Error('不是目录服务操作')
    const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({...params,orgId,discoveryKey:key,action:'contentWorkbench'+actions[name]})})
    if(!response.ok)throw Error('工作台 HTTP '+response.status)
    const result=await response.json()
    if(result?.success!==true)throw Error('工作台未确认目录操作')
    return result
  }
  // An unresolved handle must not prevent scanning other, already bound channels.
  let handleError=false
  try{await syncYouTubeHandles({home,config,call,isPaused:()=>false,
    resolve:catalog?catalog.resolve:h=>resolveYouTubeHandle(h,{request:publicCatalogRequest,proxyFor:noProxy})})}
  catch{handleError=true}
  let avatarResult=null,avatarError=false
  try{avatarResult=await syncLinuxAvatar({call,orgId,load:async(id,record,cached)=>{
    if(cached)return downloadLinuxAvatar(cached)
    const choices=catalog?catalog.avatar(id):[avatarThumbnail(publicCatalogRequest('https://www.youtube.com/channel/'+id+'/videos?hl=en'),id)]
    const thumbnail=chooseAvatar(choices)
    await record(thumbnail)
    return downloadLinuxAvatar(thumbnail)
  }})}
  catch{avatarError=true}
  console.log(JSON.stringify({...await scanOnce({home,config,call,...(catalog?{
    readEntries:catalog.readEntries,readMetadata:catalog.readMetadata,readDirectory:catalog.list,
    readInitialDirectory:(dir,p,k)=>readResumableBaseline(dir,p,k,{open:catalog.open})}: {})}),handleError,avatarResult,avatarError}))
  if(handleError)process.exitCode=1
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{console.error(error.message);process.exitCode=1})
