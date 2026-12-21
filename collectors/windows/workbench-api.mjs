import {productionOrigin,productionOrg as productionEnv,isAllowedStagingOrigin} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'

export const catalogCapabilities=Object.freeze({supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true,supportsChannelCollection:true})
export function isCatalogCollectionTask(task){
  return task?.collectionEligible===true && task.selection==='catalog' && task.catalogOrder==='channel_sequence'
}
const handleOperations=new Set(['ListYouTubeHandleJobs','ResolveYouTubeHandle'])
const operations = new Set(['GetYouTubeCollectorManifest','ConfirmYouTubeDiscovery',
  'GetYouTubeDraft','GetYouTubeUploadSignature','CommitYouTubeDraft','HeartbeatYouTubeCollector','ClaimYouTubeDailySlot',
  'ListYouTubeAvatarJobs','FillYouTubeAvatar',...handleOperations])
const authErrors = new Set(['STAFF_SESSION_REQUIRED','STAFF_SESSION_EXPIRED','STAFF_AUTH_REQUIRED'])
const configFile = 'workbench.json'
const sessionFile = 'workbench-session.json'
const productionEndpoint = productionOrigin && productionOrigin+'/plaza-api/videoPlaza'
const failure = (code,message) => Object.assign(new Error(message),{code})

function validate(config) {
  const production=config?.version===2 && config.environment==='production'
  if ((!production && (config?.version!==1 || config.environment!==undefined)) || typeof config.orgId !== 'string' || !config.orgId.trim() ||
      config.orgId.length>160 || config.orgId!==config.orgId.trim() || !/^[a-z0-9][a-z0-9_.-]{2,39}$/.test(config.username||'') ||
      !/^[\da-f-]{36}$/i.test(config.bindingId||'')) throw Error('工作台配置不完整')
  const endpoint = new URL(config.endpoint)
  if (endpoint.protocol!=='https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.origin!==config.origin) throw Error('工作台 HTTPS 地址无效')
  if (production ? endpoint.href!==productionEndpoint :
      !isAllowedStagingOrigin(endpoint.origin)) throw Error('工作台地址与绑定环境不匹配')
  return {version:config.version,...(production?{environment:'production'}:{}),origin:endpoint.origin,endpoint:endpoint.href,orgId:config.orgId,username:config.username,bindingId:config.bindingId}
}

function readJson(home,file) {
  try { return JSON.parse(fs.readFileSync(path.join(home,file),'utf8').replace(/^\uFEFF/,'')) }
  catch(e) { if (e.code==='ENOENT') return null; throw Error('无法读取本机工作台配置或会话，请核对设置') }
}

export function readWorkbenchConfig(home) {
  const raw = readJson(home,configFile)
  return raw===null ? null : validate(raw)
}

// Only ciphertext is stored on disk. Plaintext travels through inherited pipes
// to a noninteractive child, never command-line arguments or PowerShell output logs.
export function dpapi(mode,value) {
  if (!['Protect','Unprotect'].includes(mode)) throw Error('不支持的 Windows 凭据操作')
  if (process.platform!=='win32') throw Error('工作台账号绑定在此 Windows 用户下')
  const command = `$ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $inputData = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    try {
      $outputData = [Security.Cryptography.ProtectedData]::${mode}($inputData, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      try { [Console]::Out.Write([Convert]::ToBase64String($outputData)) }
      finally { [Array]::Clear($outputData, 0, $outputData.Length) }
    } finally { [Array]::Clear($inputData, 0, $inputData.Length) }`
  const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const result=spawnSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',command],{
    input:value.toString('base64'),encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:128*1024
  })
  if (result.status!==0 || !result.stdout?.trim()) throw Error('此 Windows 用户无法访问已保存的工作台凭据')
  return Buffer.from(result.stdout.trim(),'base64')
}

function decode(blob) {
  const bytes=dpapi('Unprotect',Buffer.from(blob,'base64'))
  try { return JSON.parse(bytes.toString('utf8')) } finally { bytes.fill(0) }
}
function matches(record,c) {
  return record && ['endpoint','origin','orgId','username','bindingId'].every(k=>record[k]===c[k])
}
function saveToken(home,config,token,expiresAt) {
  const bytes=Buffer.from(JSON.stringify({...config,token,expiresAt}))
  try {
    const sealed=dpapi('Protect',bytes).toString('base64')
    const dest=path.join(home,sessionFile), tmp=dest+'.'+randomUUID()+'.tmp'
    fs.writeFileSync(tmp,JSON.stringify({bindingId:config.bindingId,sealed}),{flag:'wx',flush:true})
    try {fs.renameSync(tmp,dest)} finally {fs.rmSync(tmp,{force:true})}
  } finally {bytes.fill(0)}
}

// The scheduler only discovers workbench.json. Validate enrollment outside
// that path, then publish the sealed configuration without replacing a binding.
export async function installVerifiedProductionBinding(home,username,password,bindingId=randomUUID()) {
  if(!productionOrigin||!productionEnv)throw Error('请配置工作台正式地址和组织')
  const config=validate({version:2,environment:'production',origin:new URL(productionEndpoint).origin,
    endpoint:productionEndpoint,orgId:productionEnv,username,bindingId})
  if (typeof password!=='string' || !password.length || password.length>128) throw Error('需要有效的专用采集账号密码')
  if (readWorkbenchConfig(home)) throw Error('已经存在工作台绑定')
  fs.mkdirSync(home,{recursive:true})
  const stage=fs.mkdtempSync(path.join(home,'.binding-'))
  const stagedConfig=path.join(stage,configFile)
  const bytes=Buffer.from(JSON.stringify({...config,password}))
  try {
    let sealed
    try {sealed=dpapi('Protect',bytes).toString('base64')} finally {bytes.fill(0)}
    fs.writeFileSync(stagedConfig,JSON.stringify({...config,sealed}),{flag:'wx',flush:true})
    const call=openWorkbenchApi(stage,config)
    const reply=await call('GetYouTubeCollectorManifest',{page:1,pageSize:1})
    if (reply.orgId!==productionEnv || !Array.isArray(reply.configs) || !Array.isArray(reply.tasks))
      throw Error('正式工作台未确认采集清单')
    // Same-volume hard linking is atomic and fails if another installer won.
    fs.linkSync(stagedConfig,path.join(home,configFile))
    return config
  } finally {
    fs.rmSync(stagedConfig,{force:true})
    fs.rmSync(path.join(stage,sessionFile),{force:true})
    fs.rmdirSync(stage)
  }
}

export function openWorkbenchApi(home,options) {
  const config=validate(options)
  async function post(name,body,token) {
    let response
    try {
      response=await fetch(config.endpoint,{method:'POST',redirect:'error',cache:'no-store',
        signal:AbortSignal.timeout(handleOperations.has(name)?8000:45000),headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
        body:JSON.stringify({...body,action:'contentWorkbench'+name})})
    } catch {throw failure('WORKBENCH_UNAVAILABLE','暂时无法连接已配置的工作台')}
    let data
    try {data=await response.json()} catch {throw failure('WORKBENCH_RESPONSE_INVALID','工作台响应格式无效')}
    if (!response.ok || data?.success!==true) {
      const code=response.status===401?'STAFF_SESSION_REQUIRED':/^[A-Z][A-Z\d_]{2,60}$/.test(data?.code)?data.code:'WORKBENCH_REQUEST_FAILED'
      throw failure(code,`工作台请求未完成（${code}）`)
    }
    return data
  }
  function assertStaff(result) {
    const who=result.staff
    if (!who || who.role!=='collector' || who.username!==config.username ||
        !Array.isArray(result.capabilities) || result.capabilities.length!==1 || result.capabilities[0]!=='youtube.import')
      throw failure('WORKBENCH_ACCOUNT_MISMATCH','此账号不是绑定的专用采集身份')
  }
  let session
  async function establish(useCached) {
    const raw=readJson(home,configFile)
    if (!raw || !matches(validate(raw),config)) throw Error('工作台配置已经变更')
    let token,expiresAt,fresh=false
    const cached=useCached && readJson(home,sessionFile)
    if (cached && cached.bindingId===config.bindingId) {
      const entry=decode(cached.sealed)
      if (!matches(entry,config)) throw Error('工作台会话与地址或组织不匹配')
      if (Date.parse(entry.expiresAt)>Date.now()+30000 && entry.token) {
        try {assertStaff(await post('Me',{},entry.token));token=entry.token;expiresAt=entry.expiresAt}
        catch(e) {if (!authErrors.has(e.code)) throw e}
      }
    }
    if (!token) {
      const secret=decode(raw.sealed)
      if (!matches(secret,config) || typeof secret.password!=='string' || !secret.password) throw Error('工作台凭据与地址或组织不匹配')
      const login=await post('Login',{username:config.username,password:secret.password})
      assertStaff(login)
      if (typeof login.token!=='string'||!login.token || !(Date.parse(login.expiresAt)>Date.now())) throw Error('工作台会话无效')
      token=login.token;expiresAt=login.expiresAt;fresh=true
    }
    const manifest=await post('GetYouTubeCollectorManifest',{orgId:config.orgId,page:1,pageSize:1},token)
    if (manifest.orgId!==config.orgId) throw failure('WORKBENCH_ORG_MISMATCH','工作台采集组织与本机配置不匹配')
    if (fresh) saveToken(home,config,token,expiresAt)
    return {token,expiresAt,supportsHandleResolution:manifest.supportsHandleResolution===true}
  }
  return async function call(name,body={}) {
    if (!operations.has(name)) throw Error('未开放该工作台操作')
    if (!matches(readWorkbenchConfig(home),config)) throw Error('工作台凭据绑定已撤销或变更')
    if (body.orgId!==undefined && body.orgId!==config.orgId) throw Error('请求与已绑定组织不匹配')
    if (!session || Date.parse(session.expiresAt)<=Date.now()+30000) session=await establish(true)
    const request=()=>{
      if(handleOperations.has(name)&&!session.supportsHandleResolution)
        throw failure('YOUTUBE_HANDLE_UNSUPPORTED','工作台尚未启用频道账号解析')
      return post(name,{...body,orgId:config.orgId},session.token)
    }
    let result
    try {result=await request()} catch(e) {
      if (!authErrors.has(e.code)) throw e
      session=await establish(false)
      result=await request()
    }
    if ((result.orgId ?? result.task?.orgId)!==config.orgId) throw failure('WORKBENCH_ORG_MISMATCH','工作台回执与已绑定组织不匹配')
    return result
  }
}
