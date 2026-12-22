import {productionOrg as orgId,productionOrigin,collectorUsername as username} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {constants,generateKeyPairSync,privateDecrypt,randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {dpapi,installVerifiedProductionBinding,openWorkbenchApi,readWorkbenchConfig} from './workbench-api.mjs'

const requestType='huibei.collector.request.v1'
const receiptType='huibei.collector.receipt.v1'
const lifetime=25*60000
const validId=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
const script=fileURLToPath(import.meta.url)
const defaultHome=path.resolve(process.env.HUIBEI_QUEUE_HOME||path.join(path.dirname(script),'.collector'))

function readJson(file) {
  if(fs.statSync(file).size>32000) throw Error('配对文件过大')
  try {return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))}
  catch {throw Error('配对文件无法读取')}
}
function writeAtomic(file,data) {
  const tmp=file+'.'+randomUUID()+'.tmp'
  fs.writeFileSync(tmp,data,{flag:'wx',flush:true})
  try {fs.renameSync(tmp,file)} finally {fs.rmSync(tmp,{force:true})}
}
function readPending(dir) {
  const file=path.join(dir,'pending.dpapi')
  if(!fs.existsSync(file))return null
  const plain=dpapi('Unprotect',fs.readFileSync(file))
  try {
    const p=JSON.parse(plain.toString('utf8'))
    if(p.request?.type!==requestType || !validId(p.request.requestId) || p.request.orgId!==orgId ||
       p.request.username!==username || !Number.isSafeInteger(p.request.expiresAt) ||
       typeof p.privateKey!=='string')throw Error()
    return p
  } catch {throw Error('本机配对记录无效')} finally {plain.fill(0)}
}
// Multiple simultaneous enrollments have different private keys. Serialize
// issuance and completion so a second request cannot invalidate a live one.
async function withLock(dir,work) {
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,'pairing.lock')
  const owner=String(process.pid)
  const tmp=file+'.'+randomUUID()
  fs.writeFileSync(tmp,owner,{flag:'wx',flush:true})
  try {
    try {fs.linkSync(tmp,file)} catch(e) {
      if(e.code!=='EEXIST')throw e
      const pid=Number(fs.readFileSync(file,'utf8'))
      let active=true
      try {process.kill(pid,0)} catch(err){if(err.code==='ESRCH')active=false}
      if(active)throw Error('已有配对操作正在运行')
      fs.unlinkSync(file)
      fs.linkSync(tmp,file)
    }
    try {return await work()} finally {fs.rmSync(file,{force:true})}
  } finally {fs.rmSync(tmp,{force:true})}
}
export async function requestPairing(home=defaultHome) {
  if(!productionOrigin||!orgId||!username)throw Error('请先配置正式工作台地址、组织和采集账号')
  if(readWorkbenchConfig(home))throw Error('此电脑已有工作台绑定')
  const dir=path.join(home,'pairing')
  return withLock(dir,()=>{
    let pending=readPending(dir)
    if(!pending || pending.request.expiresAt<=Date.now()){
      const pair=generateKeyPairSync('rsa',{modulusLength:3072,
        publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'der'}})
      const request={type:requestType,requestId:randomUUID(),orgId,username,expiresAt:Date.now()+lifetime,publicKey:pair.publicKey}
      pending={request,privateKey:pair.privateKey.toString('base64')}
      const bytes=Buffer.from(JSON.stringify(pending))
      try {writeAtomic(path.join(dir,'pending.dpapi'),dpapi('Protect',bytes))}
      finally {bytes.fill(0);pair.privateKey.fill(0)}
    }
    const file=path.join(dir,'request.json')
    writeAtomic(file,JSON.stringify(pending.request))
    return {status:'awaiting_owner',requestId:pending.request.requestId,expiresAt:pending.request.expiresAt,requestFile:file}
  })
}
export async function finishPairing(file,home=defaultHome) {
  const receipt=readJson(file)
  if(receipt?.type!==receiptType || !validId(receipt.requestId) || receipt.orgId!==orgId || receipt.username!==username ||
      typeof receipt.encrypted!=='string' || !/^[A-Za-z0-9+/]{512}$/.test(receipt.encrypted))
    throw Error('正式工作台回执格式或归属有误')
  const dir=path.join(home,'pairing')
  return withLock(dir,async()=>{
    const existing=readWorkbenchConfig(home)
    if(existing){
      if(existing.environment!=='production' || existing.orgId!==orgId || existing.username!==username ||
         existing.bindingId!==receipt.requestId)throw Error('此电脑已绑定其他账户或申请')
      await openWorkbenchApi(home,existing)('GetYouTubeCollectorManifest',{page:1,pageSize:1})
    }else{
      const pending=readPending(dir)
      if(!pending || pending.request.requestId!==receipt.requestId || pending.request.expiresAt<=Date.now())
        throw Error('回执与本机当前有效申请不匹配')
      const key=Buffer.from(pending.privateKey,'base64')
      let payload
      try {
        const decrypted=privateDecrypt({key,type:'pkcs8',format:'der',padding:constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash:'sha256'},Buffer.from(receipt.encrypted,'base64'))
        try {payload=JSON.parse(decrypted.toString('utf8'))} finally {decrypted.fill(0)}
      } catch {throw Error('本机无法验证回执')} finally {key.fill(0)}
      if(payload?.requestId!==receipt.requestId || payload.orgId!==orgId || payload.username!==username ||
          typeof payload.password!=='string' || payload.password.length<10 || payload.password.length>128)
        throw Error('回执内的采集身份与申请不符')
      try {await installVerifiedProductionBinding(home,username,payload.password,receipt.requestId)}
      finally {delete payload.password}
    }
    fs.rmSync(path.join(dir,'pending.dpapi'),{force:true})
    fs.rmSync(path.join(dir,'request.json'),{force:true})
    return {status:'bound',authenticated:true,orgId,username,requestId:receipt.requestId}
  })
}
function downloadsDirectory() {
  const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const cmd=`$ErrorActionPreference='Stop'
    $folders=Get-Item -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'
    $dest=$folders.GetValue('{374DE290-123F-4565-9164-39C4925E467B}')
    if(!$dest){exit 2}
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    [Console]::Write([Environment]::ExpandEnvironmentVariables($dest))`
  const r=spawnSync(ps,['-NoProfile','-NonInteractive','-Command',cmd],{encoding:'utf8',windowsHide:true,timeout:10000})
  if(r.status!==0 || !path.isAbsolute(r.stdout.trim())) throw Error('无法找到 Windows 下载目录，请向 watch 指定绝对目录')
  return r.stdout.trim()
}
export async function watchPairing(requestId,directory,home=defaultHome) {
  if(!validId(requestId))throw Error('请提供有效的本次申请编号')
  const dir=path.join(home,'pairing'),p=readPending(dir)
  if(!p || p.request.requestId!==requestId || p.request.expiresAt<=Date.now())throw Error('本机当前没有此有效配对申请')
  const dest=directory??downloadsDirectory()
  if(!path.isAbsolute(dest)||!fs.statSync(dest).isDirectory())throw Error('下载目录无效')
  const file=path.join(dest,'huibei-collector-'+requestId+'.json')
  while(Date.now()<p.request.expiresAt){
    if(fs.existsSync(file))return finishPairing(file,home)
    await sleep(Math.min(1000,Math.max(0,p.request.expiresAt-Date.now())))
  }
  return {status:'expired',requestId}
}
if(process.argv[1] && path.resolve(process.argv[1])===script){
  try {
    const [op,...args]=process.argv.slice(2)
    let result
    if(op==='request'&&!args.length)result=await requestPairing()
    else if(op==='finish'&&args.length===1)result=await finishPairing(args[0])
    else if(op==='watch'&&(args.length===1||args.length===2))result=await watchPairing(...args)
    else throw Error('用法：node collector-pairing.mjs request、finish <回执文件> 或 watch <申请编号> [下载目录]')
    console.log(JSON.stringify(result))
  }catch(e){console.error(e.message);process.exitCode=1}
}
