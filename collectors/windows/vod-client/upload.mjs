import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const vendor = path.join(root,'..','..','admin-server','vendor','vod-js-sdk-v6.js')
const failure=(code,message)=>Object.assign(new Error(message),{code})

// The desktop profile is never opened. A stable, separate origin/profile lets
// the vendored SDK keep its own multipart checkpoints between scheduled runs.
export async function uploadVod({config,home,media,signature,beforeCommit,onReceipt,browserChannel='msedge'}) {
  if (!signature || !fs.statSync(media.localPath).isFile()) throw Error('缺少点播签名或本地成片')
  let sdkSource,chromium
  try {sdkSource=fs.readFileSync(vendor,'utf8');({chromium}=await import('playwright-core'))}
  catch {throw failure('VOD_CLIENT_MISSING','点播上传组件不可用')}
  if (!sdkSource.includes('Action=CommitUploadUGC')) throw failure('VOD_CLIENT_CHANGED','点播上传组件版本不匹配')
  const profileKey = createHash('sha256').update(JSON.stringify([config.origin,config.orgId])).digest('hex').slice(0,24)+(browserChannel==='msedge'?'':'-'+browserChannel)
  let context
  try {context=await chromium.launchPersistentContext(path.join(home,'vod-edge',profileKey), {
    channel:browserChannel,headless:true,acceptDownloads:false,serviceWorkers:'block',timeout:30000,
    args:['--disable-background-networking','--disable-extensions','--mute-audio','--no-first-run']
  })}catch{throw failure('VOD_BROWSER_LAUNCH_FAILED','独立点播上传进程启动失败')}
  let stage='SETUP',commitObserved=false
  try {
    const page = context.pages()[0] || await context.newPage()
    const privatePage = new URL('/.huibei-local-uploader',config.origin).href
    await context.route(privatePage,route => route.fulfill({
      contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><input id="media" type="file">'
    }))
    page.on('request',request=>{
      let action,host
      try{const url=new URL(request.url());action=url.searchParams.get('Action');host=url.hostname}catch{return}
      if(action==='PrepareUploadUGC')stage='PREPARE'
      else if(action==='ApplyUploadUGC')stage='APPLY'
      else if(action==='CommitUploadUGC')stage='COMMIT'
      else if(!commitObserved && /\.cos[.-].*\.myqcloud\.com$/i.test(host))stage='TRANSFER'
    })
    await context.route(url => url.protocol === 'https:' && url.pathname === '/v3/index.php' &&
      url.searchParams.get('Action') === 'CommitUploadUGC', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      // Write the intent before allowing the SDK's first finalization request.
      // An unknown result can then never silently cause a second VOD upload.
      try { beforeCommit(); commitObserved = true }
      catch { return route.abort() }
      await route.continue()
    })
    await page.goto(privatePage)
    await page.addScriptTag({content:sdkSource})
    await page.locator('#media').setInputFiles(media.localPath)
    // Resolve only the file ID. No signature or raw vendor response is logged.
    stage='TRANSFER'
    const result = await page.evaluate(async ({signature,title}) => {
      const Ctor = window.TcVod.default || window.TcVod
      const sdk = new Ctor({enableRaceRegion:false,getSignature:async()=>signature})
      const uploader = sdk.upload({mediaFile:document.querySelector('#media').files[0],mediaName:title,dynamicAccelerate:false})
      let timer,lastProgress=Date.now(),loaded=0
      const started=Date.now()
      uploader.on('media_progress',progress=>{
        const next=Number(progress?.loaded??progress?.percent)
        if(Number.isFinite(next)&&next>loaded){loaded=next;lastProgress=Date.now()}
      })
      uploader.on('media_upload',()=>{lastProgress=Date.now()})
      try {
        const expiry = new Promise((_,reject)=>{timer=setInterval(()=>{
          if(Date.now()-lastProgress>=10*60*1000)reject({code:'IDLE_TIMEOUT'})
          else if(Date.now()-started>=55*60*1000)reject({code:'TIMEOUT'})
        },15000)})
        const result = await Promise.race([uploader.done(),expiry])
        return {fileId:result.fileId || result.FileId || result.media?.fileId || result.video?.fileId}
      } catch(error) {
        // Preserve only a short diagnostic code, never URLs or SDK responses.
        const code=String(error?.code??error?.response?.data?.code??'ERROR').toUpperCase()
        return {error:/^[A-Z0-9_]{1,24}$/.test(code)?code:'ERROR'}
      } finally { clearInterval(timer) }
    },{signature,title:media.videoId})
    if(result?.error)throw failure('VOD_'+(commitObserved?'COMMIT':stage)+'_'+result.error,'腾讯云点播上传步骤失败')
    if (!commitObserved) {
      beforeCommit()
      throw failure('VOD_COMMIT_PATH_CHANGED','点播登记接口已变化，需要恢复回执')
    }
    const fileId=result?.fileId
    if (typeof fileId!=='string' || !/^[\w-]{1,160}$/.test(fileId)) throw Error('点播没有返回可识别的文件 ID')
    onReceipt(fileId)
    return fileId
  } catch(error) {
    if(/^[A-Z][A-Z_0-9]{1,64}$/.test(error?.code||''))throw error
    throw failure('VOD_'+(commitObserved?'COMMIT':stage)+'_FAILED','点播上传未完成')
  } finally { await context.close().catch(()=>{}) }
}
