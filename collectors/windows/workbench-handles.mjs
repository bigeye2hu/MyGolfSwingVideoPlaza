import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {channelUrl,publicPageData,verifiedChannelIdentity} from './channel-preview.mjs'
import {publicRequest,windowsProxy} from './discover.mjs'

const site='https://www.youtube.com'
const retryDelay=15*60000
const pageSize=20
const sameHandle=(left,right)=>left.normalize('NFC').toLowerCase()===right.normalize('NFC').toLowerCase()
function handleRoot(handle){
  if(typeof handle!=='string'||!handle.startsWith('@'))throw Error('工作台提供的频道账号无效')
  const root=channelUrl(site+'/'+handle)
  if(decodeURIComponent(new URL(root).pathname)!=='/'+handle)throw Error('工作台提供的频道账号无效')
  return root
}

export function resolveYouTubeHandle(handle,{request=publicRequest,proxyFor=windowsProxy}={}){
  const root=handleRoot(handle),proxy=proxyFor(root)
  const read=url=>publicPageData(request(url+'/videos?hl=en',proxy,undefined,12)).metadata?.channelMetadataRenderer
  const first=verifiedChannelIdentity(read(root),root)
  const stable=verifiedChannelIdentity(read(first.channelUrl),root)
  if(first.channelId!==stable.channelId)throw Error('账号主页和固定频道主页的编号不一致')
  return stable
}

function validJob(job){
  if(typeof job?.coachId!=='string'||!job.coachId.length||job.coachId.length>160||
      !/^[a-f0-9]{32}$/.test(job.jobKey||''))return false
  try{
    handleRoot(job.handle)
    const source=decodeURIComponent(new URL(channelUrl(job.sourceUrl)).pathname).slice(1)
    return sameHandle(source,job.handle)
  }catch{return false}
}

export async function syncYouTubeHandles({home,config,call,isPaused,resolve=resolveYouTubeHandle,now=Date.now}){
  if(isPaused())return {paused:true}
  const file=path.join(home,'youtube-handle-progress.json')
  let prior
  try{prior=JSON.parse(fs.readFileSync(file,'utf8'))}
  catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error}
  const validCursor=value=>typeof value==='string'&&value.length<=256&&!/[\u0000-\u001f\u007f]/u.test(value)
  const state=prior && prior.bindingId===config.bindingId && validCursor(prior.after)
    ?prior:{bindingId:config.bindingId,after:'',retries:{}}
  const retries=new Map(Object.entries(state.retries||{}).filter(([,at])=>Number.isFinite(at)&&at>now()))
  const persist=()=>{
    fs.mkdirSync(home,{recursive:true})
    const tmp=file+'.'+randomUUID()+'.tmp'
    try{
      fs.writeFileSync(tmp,JSON.stringify({...state,retries:Object.fromEntries(retries)}),{flag:'wx',flush:true})
      fs.renameSync(tmp,file)
    }finally{fs.rmSync(tmp,{force:true})}
  }
  const orgId=config.orgId
  for(let page=0;page<3&&!isPaused();page++){
    const after=state.after||''
    let list
    try{list=await call('ListYouTubeHandleJobs',{orgId,after,limit:pageSize})}
    catch(error){if(['YOUTUBE_HANDLE_UNSUPPORTED','UNKNOWN_ACTION'].includes(error.code))return {supported:false};throw error}
    if(list.success!==true||list.orgId!==orgId||!Array.isArray(list.jobs)||list.jobs.length>pageSize||
        !validCursor(list.nextAfter)||(after&&list.nextAfter===after))
      throw Error('工作台返回的待解析频道列表无效')
    if(isPaused())return {paused:true}
    const remaining=Array.isArray(state.remaining)&&state.remaining.length?new Set(state.remaining):null
    const eligible=list.jobs.filter(job=>validJob(job)&&(!remaining||remaining.has(job.jobKey))&&!retries.has(job.jobKey))
    const job=eligible[0]
    state.remaining=eligible.slice(1).map(item=>item.jobKey)
    state.after=state.remaining.length?after:list.nextAfter
    if(!job){
      if(after!==state.after||remaining)persist()
      if(!state.after)return {resolved:false}
      continue
    }
    // Even a lost reply or a broken handle leaves the next coach a turn.
    retries.set(job.jobKey,now()+retryDelay)
    persist()
    const identity=await resolve(job.handle)
    if(isPaused())return {paused:true}
    const {coachId,handle,sourceUrl,jobKey}=job
    const result=await call('ResolveYouTubeHandle',{orgId,coachId,handle,sourceUrl,jobKey,...identity})
    if(result.success!==true||result.orgId!==orgId||result.coachId!==coachId||
        result.channelId!==identity.channelId||typeof result.resolved!=='boolean')throw Error('工作台没有确认对应的教练和固定频道')
    return {coachId,channelId:identity.channelId,resolved:result.resolved}
  }
  return isPaused()?{paused:true}:{resolved:false}
}
