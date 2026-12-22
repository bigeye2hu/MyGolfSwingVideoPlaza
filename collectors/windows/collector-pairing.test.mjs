import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {publicEncrypt,constants} from 'node:crypto'
import {requestPairing,finishPairing,watchPairing} from './collector-pairing.mjs'
import {readWorkbenchConfig} from './workbench-api.mjs'

test('Windows owner receipt installs only a verified collector with the expected org and no plaintext on disk',
  {skip:process.platform!=='win32'},async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-pair-fixture-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const first=await requestPairing(home),again=await requestPairing(home)
  assert.equal(again.requestId,first.requestId)
  assert.equal(readWorkbenchConfig(home),null)
  const req=JSON.parse(fs.readFileSync(first.requestFile,'utf8'))
  const {requestId,orgId,username}=req
  const password='test-only-dedicated-collector'
  const publicReceipt={type:'huibei.collector.receipt.v1',requestId,orgId,username}
  const file=path.join(home,'huibei-collector-'+requestId+'.json')
  const pack=payload=>fs.writeFileSync(file,JSON.stringify({...publicReceipt,encrypted:publicEncrypt({
    key:req.publicKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING
  },Buffer.from(JSON.stringify(payload))).toString('base64')}))
  assert.deepEqual(Object.keys(req).sort(),['type','requestId','orgId','username','expiresAt','publicKey'].sort())
  pack({requestId,orgId:'wrong',username,password})
  await assert.rejects(finishPairing(file,home),/身份与申请不符/)
  pack({requestId,orgId,username,password})
  let role='owner', manifestOrg=orgId
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://www.workbench.example.invalid/plaza-api/videoPlaza')
    const b=JSON.parse(options.body)
    if(b.action==='contentWorkbenchLogin'){
      assert.equal(b.password,password)
      return Response.json({success:true,staff:{role,username},capabilities:['youtube.import'],token:'fixture-test-token',expiresAt:new Date(Date.now()+60000).toISOString()})
    }
    assert.equal(b.action,'contentWorkbenchGetYouTubeCollectorManifest')
    return Response.json({success:true,orgId:manifestOrg,configs:[],tasks:[]})
  })
  await assert.rejects(finishPairing(file,home),/专用采集身份/)
  assert.equal(readWorkbenchConfig(home),null)
  role='collector';manifestOrg='wrong'
  await assert.rejects(finishPairing(file,home),{code:'WORKBENCH_ORG_MISMATCH'})
  assert.equal(readWorkbenchConfig(home),null)
  manifestOrg=orgId
  assert.equal((await watchPairing(requestId,home,home)).authenticated,true)
  assert.equal(readWorkbenchConfig(home).bindingId,requestId)
  assert.ok(!fs.readFileSync(path.join(home,'workbench.json'),'utf8').includes(password))
  assert.ok(!fs.existsSync(first.requestFile))
  assert.deepEqual(fs.readdirSync(path.join(home,'pairing')),[])
})
