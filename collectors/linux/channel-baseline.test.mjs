import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {readResumableBaseline} from './channel-baseline.mjs'

function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'plaza-baseline-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const partner={id:'UC'+'f'.repeat(22)},kind='videos',calls=[]
  const row=id=>({id,title:id,url:'https://www.youtube.com/watch?v='+id})
  const page=(id,next)=>({channelId:partner.id,kind,entries:[row(id)],hasMore:!!next,
    continuation:next?{continuationCommand:{token:next}}:null})
  const pages={head:page('History0001','two'),two:page('History0002','three'),three:page('History0003',null)}
  const open=()=>resume=>{
    const token=resume?.continuationCommand.token||'head';calls.push(token)
    const value=pages[token];if(value instanceof Error)throw value;return value
  }
  const scan=()=>readResumableBaseline(home,partner,kind,{open,maxPages:2})
  return {scan,pages,page,calls}
}

test('a long first baseline resumes from its saved continuation on the next turn',t=>{
  const {scan,calls}=fixture(t)
  const first=scan()
  assert.equal(first.hasMore,true)
  assert.deepEqual(first.entries.map(e=>e.id),['History0001','History0002'])
  const next=scan()
  assert.equal(next.hasMore,false)
  assert.deepEqual(next.entries.map(e=>e.id),['History0001','History0002','History0003'])
  assert.deepEqual(calls,['head','two','head','three'])
})

test('changed head or rejected old continuation restarts the incomplete snapshot',t=>{
  const {scan,pages,page,calls}=fixture(t)
  assert.equal(scan().hasMore,true)
  pages.head=page('Changed0001','two')
  assert.deepEqual(scan().entries.map(e=>e.id),['Changed0001','History0002'])
  assert.deepEqual(calls,['head','two','head','two'])
  pages.three=Error('expired token')
  assert.throws(scan,/expired token/)
  pages.three=page('History0003',null)
  assert.equal(scan().hasMore,true)
  assert.deepEqual(scan().entries.map(e=>e.id),['Changed0001','History0002','History0003'])
})
