import {spawnSync} from 'node:child_process'
import {checkAvatar} from '../windows/workbench-avatars.mjs'

const channelPattern=/^UC[A-Za-z0-9_-]{22}$/
const maxBytes=2*1024*1024
const allowedHosts=new Set(['yt3.googleusercontent.com','yt3.ggpht.com'])

export function chooseAvatar(thumbnails){
  if(!Array.isArray(thumbnails))throw Error('没有可用频道头像')
  const choices=thumbnails.filter(t=>{
    if(!Number.isInteger(t?.width)||t.width!==t.height||t.width<1||t.width>2048)return false
    try{const u=new URL(t.url);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&allowedHosts.has(u.hostname)&&u.pathname!=='/'}catch{return false}
  }).sort((a,b)=>b.width-a.width)
  if(!choices.length)throw Error('没有可核验的频道头像')
  return choices[0]
}

export function fetchLinuxAvatar(channelId,readThumbnails,{run=spawnSync}={}){
  if(!channelPattern.test(channelId))throw Error('频道身份无效')
  return downloadLinuxAvatar(chooseAvatar(readThumbnails(channelId)),{run})
}

export function downloadLinuxAvatar(thumbnail,{run=spawnSync}={}){
  thumbnail=chooseAvatar([thumbnail])
  const result=run('curl',['-q','--fail','--silent','--show-error','--proto','=https','--connect-timeout','6','--max-time','12','--max-filesize',String(maxBytes),'--',thumbnail.url],
    {maxBuffer:maxBytes,timeout:15000})
  if(result.error||result.status!==0)throw Error('暂时无法获取频道头像')
  checkAvatar(result.stdout,thumbnail)
  let bytes=result.stdout
  if(bytes.length>32*1024){
    const size=Math.min(300,thumbnail.width)
    for(const quality of ['5','10','20']){
      const converted=run('ffmpeg',['-nostdin','-v','error','-i','pipe:0','-vf',`scale=${size}:${size}`,'-frames:v','1','-q:v',quality,'-f','image2pipe','-vcodec','mjpeg','pipe:1'],{input:result.stdout,maxBuffer:maxBytes,timeout:15000})
      if(converted.status===0&&Buffer.isBuffer(converted.stdout)&&converted.stdout.length<=32*1024){
        checkAvatar(converted.stdout,{width:size,height:size});bytes=converted.stdout;break
      }
    }
    if(bytes.length>32*1024)throw Error('头像压缩后仍超出上传限制')
  }
  return {sourceUrl:thumbnail.url,imageBase64:bytes.toString('base64')}
}

export async function syncLinuxAvatar({call,orgId,load}){
  const result=await call('ClaimAvatar',{})
  if(result.success!==true||result.orgId!==orgId)throw Error('头像任务归属未确认')
  if(!result.job)return {pending:false}
  const {coachId,channelId,attemptId}=result.job
  if(typeof coachId!=='string'||!coachId||!channelPattern.test(channelId)||!/^\w{32}$/.test(attemptId))throw Error('头像任务身份无效')
  const identity={coachId,channelId,attemptId}
  try{
    const image=await load(channelId,async thumbnail=>{
      const saved=await call('AvatarThumbnail',{...identity,thumbnail})
      if(saved.success!==true||saved.orgId!==orgId)throw Error('头像来源回执未确认')
    },result.job.thumbnail)
    const saved=await call('FillAvatar',{...identity,...image})
    if(saved.success!==true||saved.orgId!==orgId||typeof saved.filled!=='boolean')throw Error('头像回执未确认')
    return {coachId,filled:saved.filled}
  }catch(error){
    try{await call('AvatarFailure',identity)}catch{}
    throw error
  }
}
