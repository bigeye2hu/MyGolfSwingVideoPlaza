import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {uploadVod} from './vod-client/upload.mjs'

test('VOD SDK requests an upload for a source whose title contains reserved filename characters',
  {skip:process.platform!=='win32',timeout:60000},async t=>{
    const require=createRequire(new URL('./vod-client/package.json',import.meta.url))
    const {chromium}=require('playwright-core')
    const launch=chromium.launchPersistentContext.bind(chromium)
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'vod-filename-'))
    t.after(()=>fs.promises.rm(home,{recursive:true,force:true,maxRetries:8,retryDelay:200}))
    let application
    t.mock.method(chromium,'launchPersistentContext',async (dir,options)=>{
      const context=await launch(dir,options)
      await context.route('**/*',async route=>{
        const request=route.request()
        if(request.method()==='POST' && new URL(request.url()).searchParams.get('Action')==='ApplyUploadUGC'){
          application=request.postDataJSON()
          // The request body is the SDK's output. Stop here, before any transfer.
          await route.abort()
          await context.close()
        } else await route.abort()
      })
      return context
    })
    const localPath=path.join(home,'source.mp4')
    fs.writeFileSync(localPath,Buffer.alloc(64))
    const media={localPath,videoId:'fixtureID01',title:'教学 | A/B: "demo" <1>?'}
    await assert.rejects(uploadVod({config:{origin:'https://station.invalid',orgId:'fixture'},
      home,media,signature:'synthetic',beforeCommit:assert.fail,onReceipt:assert.fail}))
    assert.ok(application,'The SDK must accept the name and send ApplyUploadUGC')
    assert.equal(application.videoName,media.videoId)
    assert.equal(application.videoType,'mp4')
    assert.equal(application.videoSize,64)
  })
