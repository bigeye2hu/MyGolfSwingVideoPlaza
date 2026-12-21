import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const vendor = path.join(root,'..','..','admin-server','vendor','vod-js-sdk-v6.js')

// The desktop profile is never opened. A stable, separate origin/profile lets
// the vendored SDK keep its own multipart checkpoints between scheduled runs.
export async function uploadVod({config,home,media,signature,beforeCommit,onReceipt}) {
  if (!signature || !fs.statSync(media.localPath).isFile()) throw Error('缺少点播签名或本地成片')
  const sdkSource = fs.readFileSync(vendor,'utf8')
  if (!sdkSource.includes('Action=CommitUploadUGC')) throw Error('点播 SDK 的登记接口已变化，请先复核断点处理')
  const {chromium} = await import('playwright-core')
  const profileKey = createHash('sha256').update(JSON.stringify([config.origin,config.orgId])).digest('hex').slice(0,24)
  const context = await chromium.launchPersistentContext(path.join(home,'vod-edge',profileKey), {
    channel:'msedge',headless:true,acceptDownloads:false,serviceWorkers:'block',
    args:['--disable-background-networking','--disable-extensions','--mute-audio','--no-first-run']
  })
  try {
    const page = context.pages()[0] || await context.newPage()
    const privatePage = new URL('/.huibei-local-uploader',config.origin).href
    await context.route(privatePage,route => route.fulfill({
      contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><input id="media" type="file">'
    }))
    let commitObserved = false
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
    const fileId = await page.evaluate(async ({signature,title}) => {
      const Ctor = window.TcVod.default || window.TcVod
      const sdk = new Ctor({enableRaceRegion:false,getSignature:async()=>signature})
      const uploader = sdk.upload({mediaFile:document.querySelector('#media').files[0],mediaName:title,dynamicAccelerate:false})
      let timer
      try {
        const expiry = new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('upload_timeout')),80*60*1000)})
        const result = await Promise.race([uploader.done(),expiry])
        return result.fileId || result.FileId || result.media?.fileId || result.video?.fileId
      } finally { clearTimeout(timer) }
    },{signature,title:media.title})
    if (!commitObserved) {
      beforeCommit()
      throw Error('点播 SDK 登记路径与预期不同，需要核对回执')
    }
    if (typeof fileId!=='string' || !/^[\w-]{1,160}$/.test(fileId)) throw Error('点播没有返回可识别的文件 ID')
    onReceipt(fileId)
    return fileId
  } finally { await context.close().catch(()=>{}) }
}
