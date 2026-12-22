'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('crypto');
const fs=require('fs');
const vm=require('vm');
const {createRequire}=require('module');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');
const {createContentAppAuth}=require('./contentAppAuth');

async function fixture() {
    const db=createPlazaTestDatabase();let time=Date.UTC(2026,10,28);
    const auth=createContentAppAuth(db,{now:()=>time,authSecret:'app-signing-test-secret'});
    await db.collection('users').doc('app-user').set({username:'app-user',status:'active'});
    await db.collection('auth_sessions').doc('app-session').set({userId:'app-user',revoked:false,expiresAt:new Date(time+3600000)});
    const token=(extra={},secret='app-signing-test-secret')=>{
        const body=Buffer.from(JSON.stringify({sub:'app-user',sid:'app-session',ver:2,exp:(time+3600000)/1000,...extra})).toString('base64url');
        return `${body}.${crypto.createHmac('sha256',secret).update(body).digest('base64url')}`;
    };
    return {db,auth,token,advance:ms=>{time+=ms;}};
}
test('App bridge accepts only a signed v2 account token and ignores caller supplied identity',async()=>{
    const f=await fixture(),token=f.token();
    const result=await f.auth.authenticate({headers:{Authorization:`Bearer ${token}`}},{userId:'forged-owner'});
    assert.equal(result.userId,'app-user');assert.equal(result.sourceAuthSessionId,'app-session');
    for(const invalid of [f.token({ver:1}),f.token({sid:''}),f.token({sub:'other-user'}),f.token({},'wrong-secret'),`cs_${'a'.repeat(64)}`]) {
        await assert.rejects(f.auth.authenticate({}, {authToken:invalid}),{code:'SESSION_INVALID'});
    }
    await assert.rejects(f.auth.authenticate({}, {userId:'app-user',userSig:'not-an-account-token'}),{code:'SESSION_REQUIRED'});
    await assert.rejects(f.auth.authenticate({headers:{Authorization:'Basic arbitrary'}},{authToken:token}),{code:'SESSION_INVALID'});
});
test('App source expires and revoked, disabled, deleted or cross-user sessions fail closed',async()=>{
    const f=await fixture();
    await assert.rejects(f.auth.authenticate({}, {authToken:f.token({exp:1})}),{code:'SESSION_INVALID'});
    for(const update of [{revoked:true},{revoked:false,userId:'other-user'},{userId:'app-user',expiresAt:'not-a-date'}]) {
        await f.db.collection('auth_sessions').doc('app-session').update(update);
        await assert.rejects(f.auth.authenticate({}, {authToken:f.token()}),{code:'SESSION_INVALID'});
    }
    await f.db.collection('auth_sessions').doc('app-session').update({userId:'app-user',revoked:false,expiresAt:new Date(Date.UTC(2026,10,29))});
    for(const status of ['disabled','merged','deleting','deleted']) {
        await f.db.collection('users').doc('app-user').update({status});
        await assert.rejects(f.auth.authenticate({}, {authToken:f.token()}),{code:'SESSION_INVALID'});
    }
});
test('source fences are part of the caller transaction and roll back on mutation failure',async()=>{
    const f=await fixture(),source=await f.auth.authenticate({}, {authToken:f.token()});
    await f.db.runTransaction(tx=>f.auth.validateSource(source,tx,true));
    assert.equal((await f.db.collection('auth_sessions').doc('app-session').get()).data[0].contentAuthorizationRevision,1);
    assert.equal((await f.db.collection('users').doc('app-user').get()).data[0].contentAuthorizationRevision,1);
    await assert.rejects(f.db.runTransaction(async tx=>{await f.auth.validateSource(source,tx,true);throw new Error('mutation failed');}),/mutation failed/);
    assert.equal((await f.db.collection('users').doc('app-user').get()).data[0].contentAuthorizationRevision,1);
});

test('real main distinguishes the App bridge from owner credentials and routes App management through live permissions',async()=>{
    const db=createPlazaTestDatabase(),filename=`${__dirname}/index.js`,realRequire=createRequire(filename),module={exports:{}};
    const localRequire=name=>name==='@cloudbase/node-sdk'?{init:()=>({database:()=>db})}:name==='nodemailer'?{createTransport:()=>({})}:realRequire(name);
    vm.runInNewContext(fs.readFileSync(filename,'utf8'),{require:localRequire,module,exports:module.exports,
        process:{env:{PLAZA_ADMIN_KEY:'test-owner-secret',AUTH_TOKEN_SECRET:'app-signing-test-secret'}},
        console:{log(){},error(){}},Buffer,Date,URL,URLSearchParams},{filename});
    const main=module.exports.main;
    const call=(action,params={},bearer)=>main({headers:bearer?{Authorization:`Bearer ${bearer}`}:{},body:JSON.stringify({action,...params})});
    const expiry=Math.floor(Date.now()/1000)+3600;
    await db.collection('users').doc('app-user').set({nickname:'App 操作人',status:'active'});
    await db.collection('auth_sessions').doc('app-sid').set({userId:'app-user',revoked:false,expiresAt:new Date(Date.now()+86400000)});
    const encoded=Buffer.from(JSON.stringify({sub:'app-user',sid:'app-sid',ver:2,exp:expiry})).toString('base64url');
    const appToken=`${encoded}.${crypto.createHmac('sha256','app-signing-test-secret').update(encoded).digest('base64url')}`;
    const notGranted=await call('contentWorkbenchAppSession',{},appToken);
    assert.equal(notGranted.success,true);assert.equal(notGranted.available,false);assert.equal(notGranted.token,undefined);
    const owner=await call('contentWorkbenchOwnerSession',{adminKey:'test-owner-secret'});assert.equal(owner.success,true);
    assert.equal((await call('contentWorkbenchAppSession',{},owner.token)).code,'SESSION_INVALID');
    assert.equal((await call('contentWorkbenchOwnerSession',{role:'owner'},appToken)).code,'STAFF_FORBIDDEN');
    const granted=await call('contentWorkbenchGrantAppAccess',{appUserId:'app-user',role:'editor',canApproveClassificationExamples:true},owner.token);
    assert.equal(granted.success,true);
    const appSession=await call('contentWorkbenchAppSession',{userId:'forged-owner',role:'owner'},appToken);
    assert.equal(appSession.success,true);assert.equal(appSession.staff.role,'editor');assert.equal(appSession.staff.appUserId,'app-user');
    assert.ok(appSession.capabilities.includes('classification.examples.approve'));
    assert.equal((await call('contentWorkbenchListStaff',{},appSession.token)).code,'STAFF_FORBIDDEN');
    assert.equal((await call('contentWorkbenchGetOverview',{},appSession.token)).success,true);
    await db.collection('auth_sessions').doc('app-sid').update({revoked:true});
    assert.equal((await call('contentWorkbenchGetOverview',{},appSession.token)).code,'STAFF_SESSION_EXPIRED');
    assert.equal((await call('contentWorkbenchAppSession',{},appToken)).code,'SESSION_INVALID');
});
