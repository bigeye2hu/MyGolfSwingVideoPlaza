import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {admitDailyTasks,manualReceipts} from './workbench-sync.mjs'

test('resume all ten reserved downloads but do not take a new download slot; report the isolated source independently',async()=>{
  const orgId='team',channelId='UC'+'A'.repeat(22)
  const eligible=Array.from({length:12},(_,i)=>({channelId,sourceVideoId:'fixture'+String(i).padStart(4,'0')}))
  const [old,active,...rest]=eligible
  const reservedDownloads=eligible.slice(0,11).map(t=>t.sourceVideoId)
  const download={key:'new/m2',jobs:{[old.sourceVideoId]:{channelId,binding:'old/m1',phase:'confirm_intent'},
    [active.sourceVideoId]:{channelId,binding:'new/m2',phase:'confirm_intent'}},last:{state:'downloading',activeId:active.sourceVideoId}}
  const reports=[],claims=[],issues=[]
  const call=async(name,p)=>{
    if(name==='HeartbeatYouTubeCollector')return {orgId,success:true,dailyManaged:true,reservedDownloads}
    if(name==='ReportYouTubeDelivery'){
      reports.push([p.sourceVideoId,p.phase])
      if(p.sourceVideoId===old.sourceVideoId)throw Error('isolated report unavailable')
    } else claims.push(p.sourceVideoId)
    return {orgId,success:true,dailyManaged:true,permitted:true}
  }
  const opts={orgId,eligible,download,call,issues,guestReady:true,sourceChannels:{},prior:new Map(),manual:new Map()}
  assert.deepEqual(await admitDailyTasks(opts),eligible.slice(1,11))
  assert.deepEqual(claims,reservedDownloads.slice(1))
  assert.deepEqual(reports.slice(0,3),[[old.sourceVideoId,'needs_reconcile'],[active.sourceVideoId,'downloading'],[rest[0].sourceVideoId,'download_queued']])
  assert.equal(issues.length,1)
  claims.length=0;reports.length=0;reservedDownloads.length=0
  download.last={state:'submitted',activeId:active.sourceVideoId}
  assert.deepEqual(await admitDailyTasks(opts),[active])
  assert.deepEqual(claims,[active.sourceVideoId])
  assert.deepEqual(reports,[[active.sourceVideoId,'download_submitted']])
})

test('a rejected claim does not block another source or consume the only download position',async()=>{
  const orgId='team',channelId='UC'+'A'.repeat(22)
  const eligible=['abcdefghijk','klmnopqrstu','12345678901'].map(sourceVideoId=>({channelId,sourceVideoId}))
  const issues=[]
  const call=async(name,p)=>{
    if(name==='ClaimYouTubeDailySlot'&&p.sourceVideoId===eligible[0].sourceVideoId)throw Error('conflict')
    return {success:true,orgId,dailyManaged:true,permitted:true,reservedDownloads:[]}
  }
  const opts={orgId,eligible,download:{key:'new/m2',jobs:{}},call,issues,guestReady:true,sourceChannels:{},prior:new Map(),manual:new Map()}
  assert.deepEqual(await admitDailyTasks(opts),[eligible[1]])
  assert.equal(issues[0].sourceVideoId,eligible[0].sourceVideoId)
})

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
