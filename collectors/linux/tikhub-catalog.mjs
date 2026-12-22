import {spawnSync} from 'node:child_process'
import {orderedEntries} from '../windows/youtube-channel-order.mjs'

const base='https://api.tikhub.io/api/v1/youtube/web_v2/'
const channelId=id=>typeof id==='string'&&/^UC[A-Za-z0-9_-]{22}$/.test(id)
const videoId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)
const routes=new Set(['get_channel_id','get_channel_description','get_channel_videos','get_channel_shorts','get_video_info'])

export function createTikHubRequest(token,{run=spawnSync}={}){
  if(typeof token!=='string'||!/^[!-~]{1,4096}$/.test(token))throw Error('TikHub Token 未配置或格式无效')
  return (route,params)=>{
    if(!routes.has(route))throw Error('未知的目录接口')
    const url=base+route+'?'+new URLSearchParams(params)
    // Same documented HTTP client as the Douyin worker. Pass the credential
    // via stdin, not argv; never follow redirects or log the response body.
    const result=run('curl',['-q','-sS','--proto','=https','--connect-timeout','15','--max-time','35',
      '--max-filesize','7000000','--header','@-','--write-out','\n%{http_code}',url],
      {input:'Authorization: Bearer '+token+'\nAccept: application/json\n',encoding:'utf8',
        timeout:40000,maxBuffer:8*1024*1024})
    if(result.error||result.status!==0)throw Error('TikHub 目录连接失败')
    const split=result.stdout.lastIndexOf('\n')
    const http=result.stdout.slice(split+1)
    if(split<0||!/^\d{3}$/.test(http))throw Error('TikHub 未返回 HTTP 状态')
    let payload
    try{payload=JSON.parse(result.stdout.slice(0,split))}catch{throw Error('TikHub HTTP '+http+'：非 JSON 回执')}
    if(http!=='200'||String(payload?.code)!=='200'){
      const code=String(payload?.error_code??payload?.detail?.code??payload?.code??'')
      throw Error('TikHub HTTP '+http+(/^[0-9]{1,8}$/.test(code)?' / '+code:''))
    }
    if(!payload.data||typeof payload.data!=='object'||Array.isArray(payload.data))throw Error('TikHub 缺少目录数据')
    return payload.data
  }
}

function publishedBy(value){
  if(typeof value!=='string')return undefined
  const day=value.slice(0,10),start=Date.parse(day+'T00:00:00Z')
  if(!Number.isFinite(start)||new Date(start).toISOString().slice(0,10)!==day)return undefined
  const end=value===day?start+36*3600000-1:
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)?Date.parse(value):NaN
  return Number.isSafeInteger(end)&&end>0?end:undefined
}
function displayedDate(value){
  if(typeof value!=='string')return undefined
  const match=/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{1,2}), ([0-9]{4})$/.exec(value)
  if(!match)return undefined
  const month='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(match[1])+1
  return match[3]+'-'+String(month).padStart(2,'0')+'-'+match[2].padStart(2,'0')
}
const handleValue=value=>{
  if(typeof value!=='string')return ''
  try{
    const handle=value.startsWith('@')?value:decodeURIComponent(new URL(value).pathname.slice(1))
    return /^@[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(handle)?handle.normalize('NFC').toLowerCase():''
  }catch{return ''}
}
function checkedHandle(value){
  if(typeof value!=='string')return ''
  if(!value.includes('://'))return handleValue(value.startsWith('@')?value:'@'+value)
  try{
    const u=new URL(value)
    if(!['https:','http:'].includes(u.protocol)||!['youtube.com','www.youtube.com'].includes(u.hostname)||
      u.username||u.password||u.port||u.search||u.hash)return ''
    return handleValue(value)
  }catch{return ''}
}

export function createTikHubCatalog({request}){
  function open(partner,kind){
    const cid=partner.id
    if(!channelId(cid)||!['videos','shorts'].includes(kind))throw Error('频道栏目无效')
    if(partner.publicVideos&&kind==='videos')throw Error('该频道要求专用公开筛选，TikHub 列表无法确认该筛选')
    let verified=false
    return resume=>{
      const command=resume?.continuationCommand,token=command?.token
      if(resume&&(!verified||resume.provider!=='tikhub'||resume.channelId!==cid||resume.kind!==kind||
        typeof token!=='string'||!token.length||token.length>8192))throw Error('TikHub 分页归属无效')
      const page=request(kind==='videos'?'get_channel_videos':'get_channel_shorts',
        {channel_id:cid,need_format:'true',...(kind==='videos'?{language_code:'en-US'}:{}),
          ...(token?{continuation_token:token}:{})})
      const owner=page.channel?.id??page.channel_id
      // The ordinary-video endpoint omits channel metadata on continuation
      // pages. Only accept those pages after verifying this turn's head.
      if((owner!=null&&owner!==cid)||(!resume&&owner!==cid))throw Error('TikHub 返回的频道归属不符')
      if(!Array.isArray(page[kind]))throw Error('TikHub 未返回作品列表')
      const next=page.continuation_token??''
      if(typeof next!=='string'||next.length>8192||(page.has_more!=null&&page.has_more!==Boolean(next))||
        (token&&token===next))throw Error('TikHub 分页状态无效')
      const seen=new Set(),entries=page[kind].map(row=>{
        if(!videoId(row?.video_id)||seen.has(row.video_id)||typeof row.title!=='string'||!row.title.trim()||
          (row.channel_id!=null&&row.channel_id!==cid))throw Error('TikHub 作品记录无效')
        seen.add(row.video_id)
        return {id:row.video_id,title:row.title.trim(),url:kind==='shorts'?'https://www.youtube.com/shorts/'+row.video_id:'https://www.youtube.com/watch?v='+row.video_id}
      })
      verified=true
      return {channelId:cid,kind,entries,hasMore:!!next,
        continuation:next?{provider:'tikhub',channelId:cid,kind,continuationCommand:{token:next}}:null}
    }
  }
  function readMetadata(item){
    if(!videoId(item.id)||!channelId(item.channelId))throw Error('作品身份无效')
    const info=request('get_video_info',{video_id:item.id,language_code:'en-US',need_format:'true'})
    if(info.video_id!==item.id||info.channel_id!==item.channelId||typeof info.title!=='string'||!info.title.trim()||
      info.is_private===true||info.is_unlisted===true||info.is_members_only===true||info.is_live===true)
      throw Error('未能核实公开目录作品详情')
    // This is catalog metadata, not evidence of playback or authorization.
    // Never use any media fields from the provider. Publication dates that
    // are missing or relative are not evidence for a historical cutoff.
    const sourcePublishedBy=publishedBy(info.publish_date)??publishedBy(displayedDate(info.date_text))
    return {title:info.title.trim().slice(0,500),...(sourcePublishedBy?{sourcePublishedBy}:{})}
  }
  function list(partner,kind,stop){
    const read=open(partner,kind),all=[],tokens=new Set()
    const start=Date.now()
    let continuation=null,page
    for(let i=0;i<100;i++){
      page=read(continuation)
      all.push(...page.entries)
      if(!page.hasMore||stop?.(page.entries)||Date.now()-start>=35000)break
      continuation=page.continuation
      const token=continuation.continuationCommand.token
      if(tokens.has(token))throw Error('TikHub 返回重复分页')
      tokens.add(token)
    }
    return {...page,filter:'Latest',entries:all}
  }
  function resolve(handle){
    const wanted=checkedHandle(handle)
    if(!wanted||!handle.startsWith('@'))throw Error('待解析频道账号无效')
    const d=request('get_channel_id',{channel_url:new URL('/'+handle,'https://www.youtube.com').href})
    if(!channelId(d.channel_id))throw Error('TikHub 未返回固定频道 ID')
    const checked=request('get_channel_description',{channel_id:d.channel_id,need_format:'true'})
    if(checked.channel_id!==d.channel_id||checkedHandle(checked.handle)!==wanted)
      throw Error('TikHub 未确认频道和账号一致')
    return {channelId:d.channel_id,channelUrl:'https://www.youtube.com/channel/'+d.channel_id,verifiedHandle:handle}
  }
  function avatar(channel){
    if(!channelId(channel))throw Error('频道身份无效')
    const info=request('get_channel_description',{channel_id:channel,need_format:'true'})
    if(info.channel_id!==channel||!Array.isArray(info.avatar))throw Error('频道头像归属未确认')
    return info.avatar
  }
  return {open,readEntries:(rotation,c,k,options)=>orderedEntries(rotation,c,k,{...options,open}),readMetadata,list,resolve,avatar}
}
