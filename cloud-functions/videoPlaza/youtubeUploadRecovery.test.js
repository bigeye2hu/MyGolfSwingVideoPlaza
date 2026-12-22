'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createUploadRecovery}=require('./youtubeUploadRecovery');

const at=Date.parse('2026-12-22T10:00:00Z'),sourceContext='huibei-youtube-'+'a'.repeat(64);
const args={sourceContext,bytes:123456,seconds:63,firstRequestedAt:at-7200000,lastRequestedAt:at-7200000};
const media=(FileId,context=sourceContext,size=args.bytes,duration=args.seconds)=>({FileId,
    BasicInfo:{SourceInfo:{SourceContext:context}},MetaData:{Size:size,Duration:duration}});
function recovery(rows,overrides={}){
    return createUploadRecovery(async(action,p)=>{
        if(action==='SearchMedia'){
            assert.equal(p.SubAppId,123);
            assert.ok(p.CreateTime.After<p.CreateTime.Before);
            return {success:true,TotalCount:rows.length,MediaInfoSet:rows.slice(p.Offset,p.Offset+p.Limit).map(r=>({FileId:r.FileId})),...overrides.search};
        }
        assert.equal(action,'DescribeMediaInfos');assert.equal(p.SubAppId,123);
        return {success:true,MediaInfoSet:rows.filter(r=>p.FileIds.includes(r.FileId)),...overrides.describe};
    },{now:()=>at,subAppId:123,limit:2,maxPages:3});
}
test('recovery uses source context, duration and bytes across every search page',async()=>{
    assert.deepEqual(await recovery([media('unrelated','different'),media('other','different'),media('real')])(args),
        {status:'found',fileId:'real'});
    assert.deepEqual(await recovery([media('wrong',sourceContext,1)])(args),{status:'conflict',code:'VOD_RECOVERY_FILE_MISMATCH'});
    assert.deepEqual(await recovery([media('one'),media('two')])(args),{status:'conflict',code:'VOD_RECOVERY_MULTIPLE_FILES'});
});
test('only a complete aged search permits a retry; incomplete and failed reads are not absence',async()=>{
    assert.deepEqual(await recovery([])(args),{status:'absent'});
    assert.deepEqual(await recovery([])({...args,lastRequestedAt:at-60000}),{status:'pending'});
    await assert.rejects(recovery([],{search:{success:false,Error:{Code:'AccessDenied'}}})(args),{code:'VOD_RECOVERY_UNAVAILABLE'});
    await assert.rejects(recovery([media('one')],{describe:{MediaInfoSet:[]}})(args),{code:'VOD_RECOVERY_INCOMPLETE'});
    await assert.rejects(recovery([],{search:{TotalCount:4}})(args),{code:'VOD_RECOVERY_INCOMPLETE'});
    assert.deepEqual(await recovery([media('incomplete',sourceContext,0,0)])(args),{status:'pending'});
});
