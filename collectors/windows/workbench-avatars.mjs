import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {publicRequest,windowsProxy} from './discover.mjs'

const channelPattern=/^UC[A-Za-z0-9_-]{22}$/
const imageHosts=new Set(['yt3.googleusercontent.com','yt3.ggpht.com'])
const maxBytes=2*1024*1024
const retryDelay=60*60000

export function avatarThumbnail(html,channelId) {
  const script=html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)
  const info=script && JSON.parse(script[1]).metadata?.channelMetadataRenderer
  if (!channelPattern.test(channelId)||info?.externalId!==channelId) throw Error('头像来源与已绑定频道不一致')
  const choices=(info.avatar?.thumbnails||[]).filter(t=>{
    if (!Number.isInteger(t.width)||t.width!==t.height||t.width<1||t.width>2048) return false
    try {
      const u=new URL(t.url)
      return u.protocol==='https:' && !u.port && !u.username && !u.password && imageHosts.has(u.hostname)
    } catch {return false}
  }).sort((a,b)=>b.width-a.width)
  if (!choices.length) throw Error('频道未提供可核实的头像')
  return choices[0]
}

// Read the dimensions of the encoded raster before handing it to the workbench.
function dimensions(b) {
  if (b.length>=45 && b.subarray(0,8).toString('hex')==='89504e470d0a1a0a' &&
      b.readUInt32BE(8)===13 && b.toString('ascii',12,16)==='IHDR' &&
      b.toString('ascii',b.length-8,b.length-4)==='IEND') return [b.readUInt32BE(16),b.readUInt32BE(20)]
  if (b.length<12 || b.readUInt16BE(0)!==0xffd8 || b.readUInt16BE(b.length-2)!==0xffd9) return []
  let i=2
  while (i+4<=b.length && b[i]===0xff) {
    while (b[i]===0xff) i++
    const marker=b[i++]
    if (marker===0xda || i+2>b.length) break
    const length=b.readUInt16BE(i)
    if (length<2 || i+length>b.length) break
    if ([0xc0,0xc1,0xc2].includes(marker) && length>=8) return [b.readUInt16BE(i+5),b.readUInt16BE(i+3)]
    i+=length
  }
  return []
}

export function checkAvatar(bytes,thumbnail) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length>maxBytes) throw Error('频道头像超出大小限制')
  const [width,height]=dimensions(bytes)
  if (!width || width!==thumbnail.width || height!==thumbnail.height) throw Error('频道头像格式或尺寸与来源不一致')
}

export function fetchCoachAvatar(channelId) {
  if (!channelPattern.test(channelId)) throw Error('无效的 YouTube 频道编号')
  const page='https://www.youtube.com/channel/'+channelId+'/videos?hl=en'
  const proxy=windowsProxy(page)
  const thumbnail=avatarThumbnail(publicRequest(page,proxy),channelId)
  const request=spawnSync('curl.exe',['-q','--silent','--show-error','--fail','--proto','=https',
    '--connect-timeout','6','--max-time','12','--max-filesize',String(maxBytes),'--proxy',proxy,'--',thumbnail.url],
    {windowsHide:true,maxBuffer:maxBytes,timeout:15000})
  if (request.status!==0) throw Error('暂时无法读取频道头像')
  checkAvatar(request.stdout,thumbnail)
  return {sourceUrl:thumbnail.url,imageBase64:request.stdout.toString('base64')}
}

export async function syncCoachAvatar({home,config,call,isPaused,load=fetchCoachAvatar,now=Date.now}) {
  if (isPaused()) return {paused:true}
  const orgId=config.orgId
  const result=await call('ListYouTubeAvatarJobs',{orgId})
  if (result.success!==true || result.orgId!==orgId || !Array.isArray(result.jobs)) throw Error('头像列表归属未确认')
  const jobs=result.jobs.filter(j=>typeof j?.coachId==='string' && j.coachId.length && channelPattern.test(j.channelId))
  if (!jobs.length) return {pending:0}
  const file=path.join(home,'avatar-retries.json')
  const key=j=>JSON.stringify([j.coachId,j.channelId])
  let previous={}
  if (fs.existsSync(file)) {
    const state=JSON.parse(fs.readFileSync(file,'utf8'))
    if (state.bindingId===config.bindingId) previous=state.retries||{}
  }
  const time=now()
  const retries=Object.fromEntries(jobs.map(j=>[key(j),previous[key(j)]]).filter(([,at])=>Number.isFinite(at)))
  jobs.sort((a,b)=>(retries[key(a)]||0)-(retries[key(b)]||0))
  const job=jobs[0]
  if (retries[key(job)]>time || isPaused()) return {pending:jobs.length}
  // Save the backoff before the network call so even a timeout leaves room
  // for other coaches in the next scheduled poll.
  retries[key(job)]=time+retryDelay
  const tmp=file+'.'+randomUUID()+'.tmp'
  fs.writeFileSync(tmp,JSON.stringify({bindingId:config.bindingId,retries}),{flag:'wx',flush:true})
  try {fs.renameSync(tmp,file)} finally {fs.rmSync(tmp,{force:true})}
  const {coachId,channelId}=job
  const image=await load(channelId)
  if (isPaused()) return {paused:true}
  const saved=await call('FillYouTubeAvatar',{orgId,coachId,channelId,...image})
  if (saved.success!==true || saved.orgId!==orgId || saved.coachId!==coachId || saved.channelId!==channelId ||
      typeof saved.filled!=='boolean') throw Error('后台没有确认头像关联')
  return {coachId,filled:saved.filled,pending:jobs.length}
}
