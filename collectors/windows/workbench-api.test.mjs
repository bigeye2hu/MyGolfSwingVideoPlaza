import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {readWorkbenchConfig,openWorkbenchApi} from './workbench-api.mjs'

const setup=fileURLToPath(new URL('./setup-workbench.ps1',import.meta.url))
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'workbench-fixture-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir
}
function configureFixture(home) {
  const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const command=`$ErrorActionPreference='Stop'
    function Read-Host {param($Prompt,[switch]$AsSecureString)
      $sample=[Security.SecureString]::new();foreach($letter in 'fixture-only'.ToCharArray()){$sample.AppendChar($letter)};$sample}
    & $env:YOUTUBE_FIXTURE_SETUP -WorkbenchUrl 'https://staging.example.invalid/plaza/content-workbench.html' -OrgId 'qa-org' -Username 'fixture' -QueueDirectory $env:YOUTUBE_FIXTURE_DIR`
  const child=spawnSync(exe,['-NoProfile','-NonInteractive','-Command',command],{encoding:'utf8',windowsHide:true,
    env:{...process.env,YOUTUBE_FIXTURE_SETUP:setup,YOUTUBE_FIXTURE_DIR:home},timeout:15000})
  assert.equal(child.status,0,'fixture setup failed: '+child.stderr)
}
test('production, non-HTTPS and inconsistent service origins are rejected before a request',t=>{
  const home=temp(t)
  assert.equal(readWorkbenchConfig(home),null)
  const valid={version:1,bindingId:'11111111-1111-1111-1111-111111111111',orgId:'qa',username:'fixture'}
  for (const url of ['https://www.workbench.example.invalid./plaza-api/videoPlaza','http://staging.example.invalid/api',
    'https://fixture-org.example.invalid/api','https://name@staging.example.invalid/api']) {
    fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify({...valid,origin:new URL(url).origin,endpoint:url}))
    assert.throws(()=>readWorkbenchConfig(home))
  }
  fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify({...valid,origin:'https://different.invalid',endpoint:'https://staging.example.invalid/api'}))
  assert.throws(()=>readWorkbenchConfig(home))
})
test('Windows DPAPI setup and cached session enforce the account, fixed endpoint and organization',{skip:process.platform!=='win32'},async t=>{
  const home=temp(t);configureFixture(home)
  const priorBinding=readWorkbenchConfig(home).bindingId
  configureFixture(home)
  const config=readWorkbenchConfig(home)
  assert.notEqual(config.bindingId,priorBinding)
  assert.equal(config.endpoint,'https://staging.example.invalid/plaza-api/videoPlaza')
  const saved=fs.readFileSync(path.join(home,'workbench.json'),'utf8')
  assert.ok(!saved.includes('fixture-only'))
  const account={username:'fixture',role:'collector'}
  let manifestOrg='qa-org',logins=0,mutations=0,handleCalls=0,supportsHandleResolution=false
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(url,config.endpoint);assert.equal(opts.redirect,'error')
    const {action,password,orgId}=JSON.parse(opts.body)
    let data
    if (action==='contentWorkbenchLogin') {
      assert.equal(password,'fixture-only');assert.equal(opts.headers.Authorization,undefined);logins++
      data={token:'dummy-session-value',expiresAt:new Date(Date.now()+600000).toISOString(),staff:account,capabilities:['youtube.import']}
    } else {
      assert.equal(opts.headers.Authorization,'Bearer dummy-session-value')
      if (action==='contentWorkbenchMe') data={staff:account,capabilities:['youtube.import']}
      else {
        assert.equal(orgId,'qa-org');data={orgId:manifestOrg}
        if(action==='contentWorkbenchGetYouTubeCollectorManifest')data.supportsHandleResolution=supportsHandleResolution
        if(action==='contentWorkbenchListYouTubeHandleJobs')handleCalls++
        if(action==='contentWorkbenchCommitYouTubeDraft')mutations++
      }
    }
    return Response.json({success:true,...data})
  })
  const call=openWorkbenchApi(home,config)
  await assert.rejects(call('PublishVideo'))
  await call('GetYouTubeDraft')
  await assert.rejects(call('ListYouTubeHandleJobs'),{code:'YOUTUBE_HANDLE_UNSUPPORTED'})
  assert.equal(handleCalls,0)
  supportsHandleResolution=true
  await openWorkbenchApi(home,config)('ListYouTubeHandleJobs')
  assert.equal(handleCalls,1)
  assert.equal(logins,1)
  assert.ok(!fs.readFileSync(path.join(home,'workbench-session.json'),'utf8').includes('dummy-session-value'))
  await openWorkbenchApi(home,config)('GetYouTubeDraft')
  assert.equal(logins,1)
  manifestOrg='different-org'
  await assert.rejects(openWorkbenchApi(home,config)('CommitYouTubeDraft'),{code:'WORKBENCH_ORG_MISMATCH'})
  assert.equal(mutations,0)
  manifestOrg='qa-org';account.role='editor'
  await assert.rejects(openWorkbenchApi(home,config)('GetYouTubeDraft'),{code:'WORKBENCH_ACCOUNT_MISMATCH'})
  const altered={...JSON.parse(saved),origin:'https://other.invalid',endpoint:'https://other.invalid/api'}
  fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify(altered))
  await assert.rejects(openWorkbenchApi(home,readWorkbenchConfig(home))('GetYouTubeDraft'),/不匹配/)
})

test('production accepts only the explicitly bound official workbench endpoint',t=>{
  const home=temp(t)
  const raw={version:2,environment:'production',orgId:'golf',username:'collector-1',bindingId:'11111111-1111-1111-1111-111111111111',
    origin:'https://www.workbench.example.invalid',endpoint:'https://www.workbench.example.invalid/plaza-api/videoPlaza'}
  const write=v=>fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify(v))
  write(raw);assert.equal(readWorkbenchConfig(home).environment,'production')
  for(const change of [{version:1},{environment:undefined},{endpoint:raw.endpoint+'/'},
    {origin:'https://p.example.org',endpoint:'https://p.example.org/plaza-api/videoPlaza'}]){
    write({...raw,...change});assert.throws(()=>readWorkbenchConfig(home))
  }
})
