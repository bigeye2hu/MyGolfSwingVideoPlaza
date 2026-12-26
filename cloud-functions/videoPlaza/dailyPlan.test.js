'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createDailyPlan}=require('./dailyPlan');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');

async function fixture(count=2,mode='daily') {
    const db=createPlazaTestDatabase();
    let time=Date.parse('2026-11-26T09:00:00+08:00');
    const plan=createDailyPlan({db,now:()=>time,optional:async ref=>(await ref.get()).data[0],
        requireManagedYouTube:true,youtubePublicationTarget:true});
    const tx=fn=>db.runTransaction(fn);
    const ping=()=>tx(t=>plan.heartbeat(t,{ready:true,scanned:true,available:100}));
    await tx(t=>plan.save(t,{enabled:true,expectedRevision:0,douyinCount:0,youtubeCount:count,startTime:'09:00'}));
    await ping();
    const {runId}=await tx(t=>plan.start(t,'fixture-run-id',{mode}));
    return {db,plan,runId,tx,ping,advance:ms=>{time+=ms;},
        reserve:id=>tx(t=>plan.reserve(t,'youtube',id,runId)),
        permit:(id,commit=false)=>tx(t=>plan.uploadPermit(t,id,commit)),
        progress:(id,phase='verified',published=true)=>tx(t=>plan.progress(t,runId,'youtube',id,phase,'draft-'+id,published)),
        status:async()=>{const v=await plan.status(null,true);return mode==='daily'?v.day:v.manualRun;}};
}

test('verified but unpublished YouTube titles do not satisfy the publication target',async()=>{
    const f=await fixture();
    assert.equal((await f.reserve('low-score')).permitted,true);
    await f.permit('low-score');await f.progress('low-score','verified',false);
    let status=await f.status();
    assert.equal(status.completed.youtube,1);assert.equal(status.published.youtube,0);
    assert.equal(status.shortfall,2);
    assert.equal((await f.reserve('second')).permitted,true);
    assert.equal((await f.reserve('third')).permitted,true);
    assert.equal((await f.reserve('fourth')).permitted,false);
    await f.permit('second');await f.progress('second');
    await f.permit('third');await f.progress('third');
    status=await f.status();
    assert.equal(status.completed.youtube,3);assert.equal(status.targetCompleted.youtube,2);assert.equal(status.shortfall,0);
    assert.equal((await f.reserve('fourth')).permitted,false);
});

test('a timed-out upload permits a replacement but keeps its deduplication and late commit receipt',async()=>{
    const f=await fixture(1,'independent');
    await f.reserve('first');await f.permit('first');
    assert.equal((await f.reserve('replacement')).permitted,false);
    f.advance(61*60000);await f.ping();
    const old=await f.status();
    assert.equal(old.stalled.youtube,1);assert.equal(old.itemRefs[0].uploadStalled,true);
    assert.equal((await f.reserve('replacement')).permitted,true);
    await assert.rejects(f.permit('first'),{code:'DAILY_SLOT_REQUIRED'});
    await f.permit('replacement');await f.progress('replacement');
    assert.equal((await f.status()).state,'completed');
    assert.equal(await f.permit('first',true),f.runId);
    await f.progress('first','checking');await f.progress('first');
    const final=await f.status();
    assert.equal(final.state,'completed');assert.equal(final.published.youtube,2);
    assert.equal(final.stalled.youtube,0);assert.equal(final.itemRefs.length,2);
});

test('replacement attempts are bounded and failed checks count toward the attempt limit',async()=>{
    const f=await fixture(1);
    for(const [id,phase] of [['one','verified'],['two','released'],['three','verified']]){
        assert.equal((await f.reserve(id)).permitted,true);
        await f.permit(id);await f.progress(id,phase,false);
    }
    assert.equal((await f.reserve('four')).permitted,false);
    assert.equal(await f.tx(t=>f.plan.catalogDemand(t)),null);
    const status=await f.status();
    assert.equal(status.shortfall,1);assert.match(status.reason,/尝试上限/);
});

test('existing upload keeps its oldest and latest permit times for recovery without granting another slot',async()=>{
    const f=await fixture(1);
    await f.reserve('one');await f.permit('one');
    const first=await f.tx(t=>f.plan.uploadReceipt(t,'one'));
    f.advance(120000);await f.ping();await f.permit('one');
    const second=await f.tx(t=>f.plan.uploadReceipt(t,'one'));
    assert.equal(first.firstRequestedAt,second.firstRequestedAt);
    assert.equal(second.lastRequestedAt,first.lastRequestedAt+120000);
    assert.equal(await f.permit('one',true),f.runId);
});

test('a settled batch renews only its previously signed upload and records late publication without a new daily slot',async()=>{
    const f=await fixture(1);
    await f.reserve('one');await f.permit('one');
    f.advance(13*3600000+60000);await f.ping();
    await f.tx(t=>f.plan.change(t,{trigger:'schedule'}));
    assert.equal((await f.status()).state,'settled');
    assert.equal((await f.reserve('one')).permitted,true);
    assert.equal((await f.reserve('new')).permitted,false);
    assert.equal(await f.permit('one'),f.runId);
    await f.progress('one','checking');
    await f.progress('one','verified',false);
    const verified=await f.status();
    assert.equal(verified.completed.youtube,1);assert.equal(verified.published.youtube,0);
    await f.progress('one','verified',true);
    const published=await f.status();
    assert.equal(published.published.youtube,1);assert.equal(published.shortfall,0);
    assert.equal(published.settlement.shortfall,1);assert.equal(published.settlement.completed.youtube,0);
    await assert.rejects(f.permit('one'),{code:'DAILY_SLOT_REQUIRED'});
});

async function publicationDay({mode='scheduled',youtubeCount=10,douyinCount=2}={}) {
    let time=Date.parse('2026-11-26T09:00:00+08:00');
    const db=createPlazaTestDatabase();
    const plan=createDailyPlan({db,now:()=>time,optional:async ref=>(await ref.get()).data[0],
        requireManagedYouTube:true,youtubePublicationTarget:true});
    const tx=fn=>db.runTransaction(fn);
    const ping=(ready,available,scanned=true,capabilities={})=>tx(t=>plan.heartbeat(t,{ready,scanned,available,...capabilities}));
    await tx(t=>plan.save(t,{enabled:true,expectedRevision:0,douyinCount,youtubeCount,startTime:'09:00'}));
    await ping(true,30);
    const runId=mode==='scheduled'
        ? (await tx(t=>plan.change(t,{trigger:'schedule'}))).day.date
        : (await tx(t=>plan.start(t,'strict-extra-test',{mode:'independent',douyinCount,youtubeCount}))).runId;
    return {
        runId, ping,
        reserve:(platform,id,preferred=runId)=>tx(t=>plan.reserve(t,platform,id,preferred)),
        permit:(id,commit=false)=>tx(t=>plan.uploadPermit(t,id,commit)),
        progress:(platform,id,phase,published,taskId)=>tx(t=>plan.progress(t,runId,platform,id,phase,'work-'+id,published,taskId)),
        canPublish:(platform,id)=>tx(t=>plan.canPublish(t,runId,platform,id,'work-'+id)),
        task:(id,fields)=>db.collection('plaza_content_tasks').doc(id).set(fields),
        now:()=>time,
        report:(id,phase)=>tx(t=>plan.reportDownload(t,id,phase)),
        extra:()=>tx(t=>plan.start(t,'parallel-extra-batch',{mode:'independent',douyinCount:0,youtubeCount:1})),
        advance:ms=>{time+=ms;},
        tick:()=>tx(t=>plan.change(t,{trigger:'schedule'})),
        exhaustedDouyin:()=>tx(t=>plan.change(t,{mutate:({day})=>{day.douyinExhausted=true;}})),
        status:async()=>{const all=await plan.status(null,true);return mode==='scheduled'?all.day:all.manualRun;}
    };
}

for(const phase of ['verified','checking']){
    test('an offline Windows collector leaves four replacement slots after six YouTube assets are '+phase,async()=>{
        const f=await publicationDay();
        for(let i=0;i<6;i++){
            const id='youtube-'+i;
            assert.equal((await f.reserve('youtube',id)).permitted,true);
            await f.permit(id);
            await f.progress('youtube',id,phase,phase==='verified');
        }
        for(const id of ['douyin-1','douyin-2']){
            assert.equal((await f.reserve('douyin',id)).permitted,true);
            await f.progress('douyin',id,'verified',true);
        }
        f.advance(13*60000);  // Windows stopped heartbeating while Linux stayed up.
        await f.tick();
        const ids=Array.from({length:5},(_,i)=>'replacement-'+i);
        const claims=await Promise.all(ids.map(id=>f.reserve('douyin',id)));
        const accepted=ids.filter((_,i)=>claims[i].permitted);
        assert.equal(accepted.length,4);
        for(const id of accepted){
            await f.progress('douyin',id,'verified',true);
            // A replayed receipt for the same source counts once.
            await f.progress('douyin',id,'verified',true);
        }
        const day=await f.status();
        assert.deepEqual(day.targetCompleted,{douyin:6,youtube:phase==='verified'?6:0});
        assert.equal(day.shortfall,phase==='verified'?0:6);
        assert.equal((await f.reserve('douyin','surplus')).permitted,false);
        if(phase==='checking'){
            for(let i=0;i<6;i++)await f.progress('youtube','youtube-'+i,'verified',true);
            assert.equal((await f.status()).shortfall,0);
        }
    });
}

test('a private Douyin work does not satisfy the scheduled publication target, and the same public receipt counts only once',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    await f.ping(false,0);
    await f.tick();
    assert.equal((await f.reserve('douyin','private')).permitted,true);
    await f.progress('douyin','private','verified',false);
    assert.equal((await f.status()).targetCompleted.douyin,0);
    assert.equal((await f.status()).shortfall,2);
    assert.equal((await f.reserve('douyin','first-public')).permitted,true);
    await f.progress('douyin','first-public','verified',true);
    await f.progress('douyin','first-public','verified',true);
    assert.equal((await f.status()).shortfall,1);
    assert.equal((await f.reserve('douyin','second-public')).permitted,true);
    await f.progress('douyin','second-public','verified',true);
    assert.equal((await f.status()).shortfall,0);
});

test('an exhausted Douyin source gives YouTube the remaining public target without exceeding the combined count',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    assert.equal((await f.reserve('youtube','first')).permitted,true);
    await f.progress('youtube','first','verified',true);
    assert.equal((await f.reserve('youtube','before-exhausted')).permitted,false);
    await f.exhaustedDouyin();
    assert.equal((await f.reserve('youtube','replacement')).permitted,true);
    await f.progress('youtube','replacement','verified',true);
    assert.equal((await f.status()).shortfall,0);
    assert.equal((await f.reserve('youtube','extra')).permitted,false);
});

test('an independent YouTube-only batch never borrows Douyin slots when Windows is offline',async()=>{
    const f=await publicationDay({mode:'independent',youtubeCount:2,douyinCount:0});
    await f.ping(false,0);
    assert.equal((await f.reserve('douyin','not-selected')).permitted,false);
    assert.equal((await f.reserve('youtube','offline')).permitted,false);
    assert.equal((await f.status()).shortfall,2);
    await f.ping(true,1);
    assert.equal((await f.reserve('youtube','back-online')).permitted,true);
});

test('a partial inventory scan keeps the preferred mix until ready stock is known',async()=>{
    const f=await publicationDay();
    await f.ping(true,0,false,{supportsCatalogSampling:true});
    await f.tick();
    assert.deepEqual((await f.status()).allocated,{douyin:2,youtube:10});
    f.advance(11*60000);
    await f.ping(true,6,true,{supportsCatalogSampling:true});
    await f.tick();
    assert.deepEqual((await f.status()).allocated,{douyin:6,youtube:6});
    const results=await Promise.all(Array.from({length:7},(_,i)=>f.reserve('youtube','ready-'+i)));
    assert.equal(results.filter(r=>r.permitted).length,6);
    const douyin=await Promise.all(Array.from({length:7},(_,i)=>f.reserve('douyin','top-up-'+i)));
    assert.equal(douyin.filter(r=>r.permitted).length,6);
});

test('repeated progress for a stuck download expires; its released reservation cannot consume the replacement',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    assert.equal((await f.reserve('youtube','stalled')).permitted,true);
    assert.equal(await f.report('stalled','download_submitted'),true);
    f.advance(40*60000);
    await f.ping(true,2);
    assert.equal(await f.report('stalled','download_submitted'),true);
    f.advance(21*60000);
    await f.ping(true,2);
    await f.tick();
    const day=await f.status();
    assert.equal(day.itemRefs.find(i=>i.source==='stalled').phase,'released');
    assert.deepEqual(day.allocated,{douyin:2,youtube:0});
    assert.equal((await f.reserve('youtube','stalled')).permitted,false);
    assert.equal((await f.reserve('douyin','other-source')).permitted,true);
});

test('an overlapping independent run reuses the source reservation without taking a second credit',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    assert.equal((await f.reserve('youtube','existing')).day,f.runId);
    const manual=await f.extra();
    assert.notEqual(f.runId,manual.runId);
    const replay=await f.reserve('youtube','existing',manual.runId);
    assert.equal(replay.day,f.runId);
    assert.equal(await f.permit('existing'),f.runId);
    await f.progress('youtube','existing','verified',true);
    assert.deepEqual((await f.status()).targetCompleted,{douyin:0,youtube:1});
    assert.equal((await f.reserve('youtube','manual-only',manual.runId)).day,manual.runId);
});

test('a stalled signed upload retains its late commit while the scheduled run admits one replacement for the missing public work',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    assert.equal((await f.reserve('douyin','first')).permitted,true);
    await f.progress('douyin','first','verified',true);
    assert.equal((await f.reserve('youtube','stalled')).permitted,true);
    await f.permit('stalled');
    f.advance(61*60000);
    await f.tick();
    assert.equal((await f.status()).stalled.youtube,1);
    assert.equal((await f.reserve('douyin','replacement')).permitted,true);
    assert.equal((await f.reserve('douyin','unneeded')).permitted,false);
    await f.progress('douyin','replacement','verified',true);
    assert.equal(await f.permit('stalled',true),f.runId);
    await f.progress('youtube','stalled','checking');
    await f.progress('youtube','stalled','verified',false);
    assert.deepEqual((await f.status()).targetCompleted,{douyin:2,youtube:0});
    assert.equal((await f.status()).shortfall,0);
});

test('an uploaded work being verified in the cloud still holds its place after an hour without Windows',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:1});
    assert.equal((await f.reserve('douyin','one')).permitted,true);
    await f.progress('douyin','one','verified',true);
    assert.equal((await f.reserve('youtube','checking')).permitted,true);
    await f.permit('checking');
    await f.progress('youtube','checking','checking');
    f.advance(61*60000);
    await f.tick();
    assert.equal((await f.reserve('douyin','unneeded')).permitted,false);
    await f.progress('youtube','checking','verified',true);
    assert.equal((await f.status()).shortfall,0);
});

for(const mode of ['scheduled','independent']){
    test(mode+' YouTube-only batch can replace a stalled signer with its one available YouTube candidate',async()=>{
        const f=await publicationDay({mode,douyinCount:0,youtubeCount:1});
        assert.equal((await f.reserve('youtube','first')).permitted,true);
        await f.permit('first');
        f.advance(61*60000);
        await f.ping(true,1,true,{supportsCatalogSampling:true});
        assert.equal((await f.reserve('douyin','disabled-platform')).permitted,false);
        assert.equal((await f.reserve('youtube','available')).permitted,true);
        assert.equal((await f.reserve('youtube','extra')).permitted,false);
        await f.permit('available');
        await f.progress('youtube','available','verified',true);
        assert.equal(await f.permit('first',true),f.runId);
        assert.equal((await f.status()).shortfall,0);
    });
}

test('an active verification lease or recent task update protects its cloud work beyond three hours offline',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:2});
    assert.equal((await f.reserve('douyin','original')).permitted,true);
    await f.progress('douyin','original','verified',true);
    for(const id of ['leased','progressing']){
        assert.equal((await f.reserve('youtube',id)).permitted,true);
        await f.permit(id);
        await f.progress('youtube',id,'checking',undefined,'task-'+id);
    }
    const start=f.now();
    f.advance(181*60000);
    await f.task('task-leased',{kind:'verify_media',status:'processing',videoId:'work-leased',updatedAt:start,leaseExpiresAt:f.now()+120000});
    await f.task('task-progressing',{kind:'verify_media',status:'queued',videoId:'work-progressing',updatedAt:f.now()-60000});
    await f.tick();
    assert.equal((await f.status()).stalled.youtube,0);
    assert.equal((await f.reserve('douyin','spare')).permitted,false);
    for(const id of ['leased','progressing'])await f.progress('youtube',id,'verified',true);
    assert.deepEqual((await f.status()).targetCompleted,{douyin:1,youtube:2});
});

test('an absent or expired verification worker releases only its scheduling credit and retains the late draft result',async()=>{
    const f=await publicationDay({douyinCount:1,youtubeCount:2});
    assert.equal((await f.reserve('douyin','original')).permitted,true);
    await f.progress('douyin','original','verified',true);
    for(const id of ['absent','expired']){
        assert.equal((await f.reserve('youtube',id)).permitted,true);
        await f.permit(id);
        await f.progress('youtube',id,'checking',undefined,'task-'+id);
    }
    await f.task('task-expired',{kind:'verify_media',status:'processing',videoId:'work-expired',updatedAt:f.now(),leaseExpiresAt:f.now()+60000});
    f.advance(179*60000);
    await f.tick();
    assert.equal((await f.reserve('douyin','early-replacement')).permitted,false);
    f.advance(2*60000);
    await f.tick();
    assert.equal((await f.status()).stalled.youtube,2);
    for(const id of ['spare-one','spare-two']){
        assert.equal((await f.reserve('douyin',id)).permitted,true);
        await f.progress('douyin',id,'verified',true);
    }
    assert.equal((await f.reserve('douyin','extra')).permitted,false);
    assert.equal(await f.canPublish('youtube','expired'),false);
    await f.progress('youtube','expired','verified',false);
    const result=await f.status();
    assert.equal(result.itemRefs.find(item=>item.source==='expired').phase,'verified');
    assert.deepEqual(result.targetCompleted,{douyin:3,youtube:0});
    assert.equal(result.shortfall,0);
});
