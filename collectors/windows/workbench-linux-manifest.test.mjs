import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {constants,publicEncrypt,randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {finishPairing,requestPairing} from './collector-pairing.mjs'
import {catalogCapabilities,openWorkbenchApi,readWorkbenchConfig} from './workbench-api.mjs'

const require=createRequire(import.meta.url)
const {createPlazaTestDatabase}=require('../../cloud-functions/testSupport/plazaDatabase')
const {createContentStaffService}=require('../../cloud-functions/videoPlaza/contentStaff')
const {createContentWorkbench}=require('../../cloud-functions/videoPlaza/contentWorkbench')

test('Linux discovery accepts Windows manifests during binding, binding replay, cached login and reauthentication',
  {skip:process.platform!=='win32'},async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'collector-linux-discovery-'))
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
    const {requestFile}=await requestPairing(home)
    const {requestId,orgId,username,publicKey}=JSON.parse(fs.readFileSync(requestFile,'utf8'))
    const db=createPlazaTestDatabase(),ownerSecret=randomUUID(),password=randomUUID()
    const staff=createContentStaffService(db,{ownerSecret})
    const {token:owner}=await staff.issueOwnerSession({ownerSecret})
    await staff.createAccount({token:owner,role:'collector',username,displayName:'Fixture',password})
    const workbench=createContentWorkbench(db,staff,{youtubeOrgId:orgId,linuxDiscoveryKey:'offline-test'})
    const requests=[],manifests=[]
    let lastToken
    t.mock.method(globalThis,'fetch',async (url,init)=>{
      assert.equal(url,'https://www.workbench.example.invalid/plaza-api/videoPlaza')
      const {action,...params}=JSON.parse(init.body),name=action.slice('contentWorkbench'.length)
      const token=init.headers.Authorization?.slice('Bearer '.length)
      requests.push(name)
      if(name==='GetYouTubeCollectorManifest')manifests.push(params)
      try {
        const reply=await workbench.handle(name,params,token)
        if(name==='Login')lastToken=reply.token
        return Response.json(reply)
      } catch(error) {return Response.json({success:false,code:error.code})}
    })
    const encrypted=publicEncrypt({key:publicKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING},
      Buffer.from(JSON.stringify({requestId,orgId,username,password}))).toString('base64')
    const receipt=path.join(home,'test-receipt.json')
    fs.writeFileSync(receipt,JSON.stringify({type:'huibei.collector.receipt.v1',requestId,orgId,username,encrypted}))
    const manifest='GetYouTubeCollectorManifest',heartbeat='HeartbeatYouTubeCollector'
    assert.equal((await finishPairing(receipt,home)).authenticated,true)
    assert.deepEqual(requests.splice(0),['Login',manifest,manifest])
    assert.equal((await finishPairing(receipt,home)).authenticated,true)
    assert.deepEqual(requests.splice(0),['Login',manifest,manifest])
    const config=readWorkbenchConfig(home)
    const beat=()=>openWorkbenchApi(home,config)(heartbeat,{...catalogCapabilities,orgId,ready:true,scanned:false,available:0})
    assert.equal((await beat()).success,true)
    assert.deepEqual(requests.splice(0),['Me',manifest,heartbeat])
    await workbench.handle('Logout',{},lastToken)
    assert.equal((await beat()).success,true)
    assert.deepEqual(requests,['Me','Login',manifest,heartbeat])
    assert.equal(manifests.length,6)
    for(const body of manifests)assert.equal(body.supportsLinuxDiscovery,true)
    const status=await workbench.handle('GetDailyPlan',{},owner)
    assert.equal(status.windowsOnline,true)
    assert.equal(status.windowsSupportsLinuxDiscovery,true)
})
