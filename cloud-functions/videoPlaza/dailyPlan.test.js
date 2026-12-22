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
