import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {admitDailyTasks,manualReceipts} from './workbench-sync.mjs'

test('daily admission excludes prior manual receipts, resumes cached work without a guest, and requires cloud slots for fresh work',async t=>{
  const channelId='UC'+'A'.repeat(22),orgId='team',handles=['abcdefghijk','klmnopqrstu','12345678901','98765432109']
  const tasks=handles.map(sourceVideoId=>({sourceVideoId,channelId}))
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'golf-daily-test-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  const config={origin:'https://www.workbench.example.invalid',environment:'production'}
  fs.writeFileSync(path.join(folder,'sample-handoff.json'),JSON.stringify({sourcePlatform:'youtube',channelId,videoId:handles[0],
    sourceUrl:'https://www.youtube.com/watch?v='+handles[0],sha256:'a'.repeat(64),productionReceipt:{
      workbench:config.origin+'/plaza/content-workbench.html',method:'manual_upload',title:'sample',vodFileId:'123',
      librarySearchMatches:1,videoManagementFileIdVerified:true,published:false,mediaIntegrityPassed:true,previewSecondsPlayed:10}}))
  const manual=manualReceipts(folder,config),log=[]
  const prior=new Map([[handles[1],{vod:'345',phase:'vod_received'}]])
  const call=async(name,p)=>{log.push([name,p]);return {success:true,orgId,dailyManaged:true,permitted:p.sourceVideoId===handles[2]}}
  const opts={call,orgId,eligible:tasks,issues:[],guestReady:false,sourceChannels:{['youtube:'+handles[1]]:channelId},prior,manual}
  assert.deepEqual(await admitDailyTasks(opts),[tasks[1]])
  assert.equal(log.length,1)
  log.length=0
  assert.deepEqual(await admitDailyTasks({...opts,guestReady:true}),[tasks[1],tasks[2]])
  assert.equal(log[0][1].available,3)
  assert.deepEqual(log.slice(1).map(e=>e[1].sourceVideoId),handles.slice(2))
  assert.deepEqual(await admitDailyTasks({...opts,guestReady:true,call:async()=>({success:true,orgId,dailyManaged:false})}),[tasks[1]])
})
