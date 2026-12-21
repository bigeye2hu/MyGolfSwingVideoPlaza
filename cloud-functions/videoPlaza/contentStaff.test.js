'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createPlazaTestDatabase } = require('../testSupport/plazaDatabase');
const { createContentStaffService, COLLECTIONS, CAPABILITIES } = require('./contentStaff');

async function fixture() {
    const db = createPlazaTestDatabase();
    let timestamp = Date.UTC(2026, 10, 26, 0, 0, 0);
    const service = createContentStaffService(db, { now: () => timestamp, ownerSecret: 'owner-bridge-test-secret',authSecret:'app-auth-test-secret' });
    const owner = await service.issueOwnerSession({ ownerSecret: 'owner-bridge-test-secret' });
    const create = extra => service.createAccount({ token: owner.token, username: 'coach.one', displayName: '教练甲',
        password: 'initial-password-1', ...extra });
    const login = extra => service.login({ username: 'coach.one', password: 'initial-password-1', ...extra });
    const rows = async collection => (await db.collection(collection).where({}).get()).data;
    return { db, service, owner, create, login, rows,time:()=>timestamp,advance: milliseconds => { timestamp += milliseconds; } };
}

test('owner bridge requires the server secret and rotating it invalidates old owner sessions', async () => {
    const f = await fixture();
    await assert.rejects(f.service.issueOwnerSession({ ownerSecret: 'wrong' }), { code: 'STAFF_FORBIDDEN' });
    await assert.rejects(createContentStaffService(f.db).issueOwnerSession({ ownerSecret: 'anything' }), { code: 'OWNER_BRIDGE_DISABLED' });
    const rotated = createContentStaffService(f.db, { ownerSecret: 'rotated-secret' });
    await assert.rejects(rotated.authenticate({ token: f.owner.token }), { code: 'STAFF_SESSION_EXPIRED' });
    assert.equal((await f.service.getSession({ token: f.owner.token })).actor.role, 'owner');
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length, 0);
});

test('independent accounts normalize usernames, use salted scrypt, and never return credentials', async () => {
    const f = await fixture();
    const created = await f.create({ username: ' Coach.ONE ' });
    assert.equal(created.account.username, 'coach.one');
    assert.equal(created.account.role, 'editor');
    assert.equal(created.account.status, 'active');
    const login = await f.login();
    assert.equal(login.actor.displayName, '教练甲');
    assert.deepEqual(login.actor.capabilities, CAPABILITIES.editor);
    const account = (await f.rows(COLLECTIONS.ACCOUNTS))[0];
    assert.match(account.passwordHash, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    assert.equal(Object.hasOwn(created.account,'password'), false);
    assert.equal(Object.hasOwn(created.account,'passwordHash'), false);
    const listed = await f.service.listAccounts({ token: f.owner.token });
    assert.equal(listed.total, 1);
    assert.equal(JSON.stringify(listed).includes(account.passwordHash), false);
    const sessions = await f.rows(COLLECTIONS.SESSIONS);
    assert.equal(JSON.stringify(sessions).includes(login.token), false);
    assert.equal(JSON.stringify(sessions).includes(f.owner.token), false);
    assert.equal(sessions.find(row => row.kind === 'staff').sessionId,
        crypto.createHash('sha256').update(login.token).digest('hex'));
});

test('concurrent creates reserve one normalized username and reject duplicates', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.create(), f.create({ username: 'COACH.ONE' })]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(results.find(row => row.status === 'rejected').reason.code, 'STAFF_USERNAME_EXISTS');
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length, 1);
    await assert.rejects(f.create({ username: 'ab' }), { code: 'INVALID_USERNAME' });
    await assert.rejects(f.create({ username: 'next-person', password: 'short' }), { code: 'INVALID_PASSWORD' });
    await assert.rejects(f.create({ username: 'next-person', role: 'owner' }), { code: 'INVALID_ROLE' });
});

test('editor and manager can publish content but only owner can manage staff or system', async () => {
    const f = await fixture(); await f.create();
    const editor = await f.login();
    assert.equal((await f.service.requireCapability({ token: editor.token, capability: 'content.publish' })).role, 'editor');
    for (const capability of ['staff.manage', 'system.manage', 'ingestion.manage', 'content.advanced']) {
        await assert.rejects(f.service.requireCapability({ token: editor.token, capability }), { code: 'STAFF_FORBIDDEN' });
    }
    await assert.rejects(f.service.createAccount({ token: editor.token, username: 'new-editor', displayName: '甲', password: 'password-next-one' }), { code: 'STAFF_FORBIDDEN' });
    await assert.rejects(f.service.listAccounts({ token: editor.token }), { code: 'STAFF_FORBIDDEN' });
    await assert.rejects(f.service.listAudit({ token: editor.token }), { code: 'STAFF_FORBIDDEN' });
    await f.create({ username: 'advanced', role: 'manager' });
    const manager = await f.login({ username: 'advanced' });
    assert.equal((await f.service.requireCapability({ token: manager.token, capability: 'content.advanced' })).role, 'manager');
    assert.equal((await f.service.listAudit({ token: manager.token })).success, true);
    await assert.rejects(f.service.listAccounts({ token: manager.token }), { code: 'STAFF_FORBIDDEN' });
});

test('disable, restore, password reset, and role changes invalidate every previous session', async () => {
    const f = await fixture(); const { account } = await f.create({ role: 'manager' });
    const first = await f.login(), second = await f.login();
    await f.service.setAccountStatus({ token: f.owner.token, accountId: account.accountId, status: 'disabled' });
    await assert.rejects(f.service.authenticate({ token: first.token }), { code: 'STAFF_SESSION_EXPIRED' });
    await assert.rejects(f.service.authenticate({ token: second.token }), { code: 'STAFF_SESSION_EXPIRED' });
    await assert.rejects(f.login(), { code: 'STAFF_INVALID_CREDENTIALS' });
    await f.service.setAccountStatus({ token: f.owner.token, accountId: account.accountId, status: 'active' });
    await assert.rejects(f.service.authenticate({ token: first.token }), { code: 'STAFF_SESSION_EXPIRED' });
    const third = await f.login();
    await f.service.resetPassword({ token: f.owner.token, accountId: account.accountId, newPassword: 'replacement-password' });
    await assert.rejects(f.service.authenticate({ token: third.token }), { code: 'STAFF_SESSION_EXPIRED' });
    await assert.rejects(f.login(), { code: 'STAFF_INVALID_CREDENTIALS' });
    const fourth = await f.login({ password: 'replacement-password' });
    await f.service.updateAccount({ token: f.owner.token, accountId: account.accountId, role: 'editor' });
    await assert.rejects(f.service.authenticate({ token: fourth.token }), { code: 'STAFF_SESSION_EXPIRED' });
    const fifth = await f.login({ password: 'replacement-password' });
    assert.equal(fifth.actor.role, 'editor');
});

test('staff can change their password and logout; owner password stays with legacy authentication', async () => {
    const f = await fixture(); await f.create();
    const a = await f.login(), b = await f.login();
    await assert.rejects(f.service.changePassword({ token: a.token, currentPassword: 'incorrect', newPassword: 'next-password-1' }), { code: 'STAFF_CURRENT_PASSWORD_INVALID' });
    const changed = await f.service.changePassword({ token: a.token, currentPassword: 'initial-password-1', newPassword: 'next-password-1' });
    assert.equal(changed.requiresLogin, true);
    for (const session of [a, b]) await assert.rejects(f.service.authenticate({ token: session.token }), { code: 'STAFF_SESSION_EXPIRED' });
    const next = await f.login({ password: 'next-password-1' });
    await f.service.logout({ token: next.token });
    await assert.rejects(f.service.getSession({ token: next.token }), { code: 'STAFF_SESSION_EXPIRED' });
    await assert.rejects(f.service.changePassword({ token: f.owner.token, currentPassword: 'owner-bridge-test-secret', newPassword: 'another-secret' }), { code: 'OWNER_PASSWORD_MANAGED_EXTERNALLY' });
});

test('server audit records the token identity, redacts secrets, and survives user profile edits', async () => {
    const f = await fixture(); const { account } = await f.create();
    const login = await f.login();
    await f.service.recordAudit({ token: login.token, actor: { id: 'forged-owner', role: 'owner' }, action: 'content.publish',
        targetType: 'video', targetId: 'video-1', before: { title: '之前', adminKey: 'secret', nested: { password: 'secret' } },
        after: { title: '之后', sessionToken: login.token }, detail: { source: 'manual', passwordHash: 'secret' } });
    await f.service.updateAccount({ token: f.owner.token, accountId: account.accountId, displayName: '新名字' });
    const list = await f.service.listAudit({ token: f.owner.token, targetType: 'video', targetId: 'video-1' });
    assert.equal(list.total, 1);
    const record = list.entries[0];
    assert.equal(record.actor.id, account.accountId);
    assert.equal(record.actor.role, 'editor');
    assert.equal(record.actor.displayName, '教练甲');
    assert.deepEqual(record.before, { title: '之前', nested: {} });
    assert.deepEqual(record.after, { title: '之后' });
    assert.deepEqual(record.detail, { source: 'manual' });
    assert.equal((await f.service.getSession({ token: login.token })).actor.displayName, '新名字');
    const audit = JSON.stringify(await f.rows(COLLECTIONS.AUDIT));
    assert.equal(audit.includes('initial-password-1'), false);
    assert.equal(audit.includes('owner-bridge-test-secret'), false);
});

test('account changes and login sessions roll back if the audit write fails', async () => {
    const f = await fixture();
    f.db.failWriteCollection = COLLECTIONS.AUDIT;
    await assert.rejects(f.create(), /write failed/);
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length, 0);
    f.db.failWriteCollection = null;
    const { account } = await f.create();
    const sessionsBefore = (await f.rows(COLLECTIONS.SESSIONS)).length;
    f.db.failWriteCollection = COLLECTIONS.AUDIT;
    await assert.rejects(f.login(), /write failed/);
    assert.equal((await f.rows(COLLECTIONS.SESSIONS)).length, sessionsBefore);
    await assert.rejects(f.service.setAccountStatus({ token: f.owner.token, accountId: account.accountId, status: 'disabled' }), /write failed/);
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS))[0].status, 'active');
});

test('login rate limit covers existing and unknown usernames, expires, and resets on valid login', async () => {
    const f = await fixture(); await f.create();
    for (let i = 0; i < 5; i++) await assert.rejects(f.login({ password: 'incorrect-password' }), { code: 'STAFF_INVALID_CREDENTIALS' });
    await assert.rejects(f.login(), { code: 'STAFF_LOGIN_RATE_LIMITED' });
    for (let i = 0; i < 5; i++) await assert.rejects(f.login({ username: 'unknown-user' }), { code: 'STAFF_INVALID_CREDENTIALS' });
    await assert.rejects(f.login({ username: 'unknown-user' }), { code: 'STAFF_LOGIN_RATE_LIMITED' });
    f.advance(15 * 60 * 1000);
    assert.equal((await f.login()).success, true);
    for (let i = 0; i < 4; i++) await assert.rejects(f.login({ password: 'incorrect-password' }), { code: 'STAFF_INVALID_CREDENTIALS' });
    assert.equal((await f.login()).success, true);
    assert.equal((await f.login()).success, true);
});

test('session expiry and missing or forged credentials fail closed', async () => {
    const f = await fixture(); await f.create(); const login = await f.login();
    for (const token of [undefined, '', 'owner-bridge-test-secret', 'fake-token']) {
        await assert.rejects(f.service.authenticate({ token }), { code: 'STAFF_SESSION_REQUIRED' });
    }
    await assert.rejects(f.service.authenticate({ token: `cs_${'f'.repeat(64)}` }), { code: 'STAFF_SESSION_EXPIRED' });
    f.advance(12 * 3600 * 1000);
    await assert.rejects(f.service.authenticate({ token: login.token }), { code: 'STAFF_SESSION_EXPIRED' });
    await assert.rejects(f.service.authenticate({ token: f.owner.token }), { code: 'STAFF_SESSION_EXPIRED' });
});

test('collection initializer handles existing collections', async () => {
    const f = await fixture(); const seen = [];
    f.db.createCollection = async name => { seen.push(name); throw Object.assign(new Error('already exists'), { code: 'DATABASE_COLLECTION_EXIST' }); };
    assert.equal((await f.service.ensureCollections()).success, true);
    assert.deepEqual(seen, Object.values(COLLECTIONS));
});

test('collection initializer shares concurrent work and caches success for later permission refreshes', async () => {
    const f = await fixture(); const seen = [];
    let release;
    const firstCollection = new Promise(resolve => { release = resolve; });
    f.db.createCollection = async name => {
        seen.push(name);
        if (seen.length === 1) await firstCollection;
    };
    const first = f.service.ensureCollections();
    const second = f.service.ensureCollections();
    assert.equal(first, second);
    assert.deepEqual(seen, [Object.values(COLLECTIONS)[0]]);
    release();
    const [result, repeated] = await Promise.all([first, second]);
    assert.equal(result, repeated);
    assert.deepEqual(result, { success: true, collections: Object.values(COLLECTIONS) });
    assert.equal(await f.service.ensureCollections(), result);
    assert.deepEqual(seen, Object.values(COLLECTIONS));
});

test('collection initializer shares failures and retries partial initialization once on the next call', async () => {
    const f = await fixture(); const names = Object.values(COLLECTIONS), seen = [], created = new Set();
    const failure = new Error('permission denied');
    let failOnce = true;
    f.db.createCollection = async name => {
        seen.push(name);
        if (name === names[1] && failOnce) { failOnce = false; throw failure; }
        if (created.has(name)) throw Object.assign(new Error('already exists'), { code: 'DATABASE_COLLECTION_EXIST' });
        created.add(name);
    };
    const failures = await Promise.allSettled([f.service.ensureCollections(), f.service.ensureCollections()]);
    assert.ok(failures.every(result => result.status === 'rejected' && result.reason === failure));
    assert.deepEqual(seen, names.slice(0, 2));
    const results = await Promise.all([f.service.ensureCollections(), f.service.ensureCollections()]);
    assert.ok(results.every(result => result.success === true));
    assert.deepEqual(seen, [...names.slice(0, 2), ...names]);
    await f.service.ensureCollections();
    assert.deepEqual(seen, [...names.slice(0, 2), ...names]);
});

test('mutation authentication fences both session and account writes and rolls them back with the transaction', async () => {
    const f = await fixture(); await f.create(); const login = await f.login();
    await assert.rejects(f.service.authenticateIn({ token: login.token, writeFence: true }), { code: 'STAFF_TRANSACTION_REQUIRED' });
    await f.db.runTransaction(tx => f.service.authenticateIn({ token: login.token, transaction: tx, writeFence: true }));
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS))[0].authorizationRevision, 1);
    assert.equal((await f.rows(COLLECTIONS.SESSIONS)).find(row => row.kind === 'staff').authorizationRevision, 1);
    await assert.rejects(f.db.runTransaction(async tx => {
        await f.service.authenticateIn({ token: login.token, transaction: tx, writeFence: true });
        throw new Error('content failed');
    }), /content failed/);
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS))[0].authorizationRevision, 1);
    assert.equal((await f.rows(COLLECTIONS.SESSIONS)).find(row => row.kind === 'staff').authorizationRevision, 1);
});

test('installed CloudBase SDK attaches the same transaction id to session and account fence updates', async () => {
    const { Db, CollectionReference } = require('@cloudbase/database');
    const original = Db.reqClass; const sent = [];
    const token = `cs_${'a'.repeat(64)}`, sessionId = crypto.createHash('sha256').update(token).digest('hex');
    const accountId = 'test-account';
    Db.reqClass = class { async send(name, params) {
        sent.push({ name, params });
        const session = { sessionId, kind:'staff', accountId, authVersion:1, expiresAt:new Date(Date.now()+1000000).toISOString() };
        const account = { accountId, username:'editor', displayName:'编辑', role:'editor', status:'active', authVersion:1 };
        return name === 'database.getDocument' ? { data:{ list:[JSON.stringify(params.collectionName === COLLECTIONS.SESSIONS ? session : account)] } }
            : { data:{ updated:1 } };
    } };
    try {
        const sdk = new Db({ throwOnCode:true });
        const transaction = { collection:name=>new CollectionReference(sdk,name,{},'fence-transaction-id') };
        const service = createContentStaffService(sdk);
        const actor = await service.authenticateIn({ token, transaction, writeFence:true });
        assert.equal(actor.role,'editor');
        const updates = sent.filter(call=>call.name === 'database.modifyDocument');
        assert.equal(updates.length,2);
        assert.deepEqual(new Set(updates.map(call=>call.params.collectionName)),new Set([COLLECTIONS.SESSIONS,COLLECTIONS.ACCOUNTS]));
        assert.ok(updates.every(call=>call.params.transactionId === 'fence-transaction-id'));
        assert.ok(updates.every(call=>String(call.params.data).includes('authorizationRevision')));
    } finally { Db.reqClass = original; }
});

async function appIdentity(f,userId='app-one',extra={}) {
    const sid=`source-${userId}`;
    await f.db.collection('users').doc(userId).set({username:userId,nickname:'App 教练',phone:'13812345678',email:'private@example.test',avatar:'https://avatar.example/image.jpg',status:'active',...extra});
    await f.db.collection('auth_sessions').doc(sid).set({userId,revoked:false,expiresAt:new Date(f.time()+86400000)});
    const token=(overrides={})=>{
        const body=Buffer.from(JSON.stringify({sub:userId,sid,ver:2,exp:(f.time()+3600000)/1000,...overrides})).toString('base64url');
        return `${body}.${crypto.createHmac('sha256','app-auth-test-secret').update(body).digest('base64url')}`;
    };
    return {userId,sid,token};
}

test('owner grants App-only access without fake credentials and repeated grants keep one permissions account',async()=>{
    const f=await fixture(),app=await appIdentity(f);
    const unavailable=await f.service.issueAppSession({authToken:app.token(),userId:'forged'});
    assert.deepEqual(unavailable,{success:true,available:false,staff:null,capabilities:[]});
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length,0);
    const grant=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId,role:'manager',canApproveClassificationExamples:true});
    assert.match(grant.account.accountId,/^[a-f0-9]{64}$/);assert.equal(grant.account.username,null);
    assert.deepEqual(grant.account.loginMethods,['app']);assert.equal(grant.account.appUserId,app.userId);
    const stored=(await f.rows(COLLECTIONS.ACCOUNTS))[0];assert.equal(stored.passwordHash,undefined);assert.equal(stored.username,undefined);
    const again=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId,role:'manager',canApproveClassificationExamples:true});
    assert.equal(again.account.accountId,grant.account.accountId);assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length,1);
    const session=await f.service.issueAppSession({event:{headers:{Authorization:`Bearer ${app.token()}`}},authToken:'ignored'});
    assert.equal(session.available,true);assert.equal(session.staff.role,'manager');assert.equal(session.staff.appUserId,app.userId);
    assert.ok(session.staff.capabilities.includes('classification.examples.approve'));
    assert.equal(session.staff.capabilities.includes('staff.manage'),false);assert.equal(session.staff.capabilities.includes('system.manage'),false);
    assert.equal(new Date(session.expiresAt).getTime(),f.time()+3600000);
    assert.equal(JSON.stringify(await f.rows(COLLECTIONS.SESSIONS)).includes(app.token()),false);
    await assert.rejects(f.service.changePassword({token:session.token,currentPassword:'nonexistent',newPassword:'another-password'}),{code:'STAFF_PASSWORD_LOGIN_DISABLED'});
    await assert.rejects(f.service.resetPassword({token:f.owner.token,accountId:grant.account.accountId,newPassword:'another-password'}),{code:'STAFF_PASSWORD_LOGIN_DISABLED'});
});

test('manager is not a sample approver by default and approval changes invalidate both App and web sessions',async()=>{
    const f=await fixture(),app=await appIdentity(f);const web=await f.create({role:'manager'});
    await f.service.bindAppAccount({token:f.owner.token,accountId:web.account.accountId,appUserId:app.userId,expectedRevision:web.account.revision});
    const a=await f.service.issueAppSession({authToken:app.token()}),w=await f.login();
    await assert.rejects(f.service.requireCapability({token:a.token,capability:'classification.examples.approve'}),{code:'STAFF_FORBIDDEN'});
    await f.service.updateAccount({token:f.owner.token,accountId:web.account.accountId,canApproveClassificationExamples:true});
    for(const session of [a,w])await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    const approved=await f.service.issueAppSession({authToken:app.token()}),approvedWeb=await f.login();
    assert.ok(approved.staff.capabilities.includes('classification.examples.approve'));
    assert.ok(approvedWeb.actor.capabilities.includes('classification.examples.approve'));
    await f.service.updateAccount({token:f.owner.token,accountId:web.account.accountId,canApproveClassificationExamples:false});
    await assert.rejects(f.service.authenticate({token:approved.token}),{code:'STAFF_SESSION_EXPIRED'});
    const owner=await f.service.authenticate({token:f.owner.token});assert.ok(owner.capabilities.includes('classification.examples.approve'));
});

test('App binding is one to one, revision guarded, and unbind/rebind never restores old sessions',async()=>{
    const f=await fixture(),app=await appIdentity(f),other=await appIdentity(f,'app-two');
    const first=await f.create(),second=await f.create({username:'coach.two'});
    const bound=await f.service.bindAppAccount({token:f.owner.token,accountId:first.account.accountId,appUserId:app.userId,expectedRevision:first.account.revision});
    assert.deepEqual(bound.account.loginMethods,['password','app']);
    await assert.rejects(f.service.bindAppAccount({token:f.owner.token,accountId:second.account.accountId,appUserId:app.userId}),{code:'APP_BINDING_CONFLICT'});
    await assert.rejects(f.service.bindAppAccount({token:f.owner.token,accountId:first.account.accountId,appUserId:other.userId}),{code:'APP_BINDING_CONFLICT'});
    await assert.rejects(f.service.unbindAppAccount({token:f.owner.token,accountId:first.account.accountId,expectedRevision:first.account.revision}),{code:'STAFF_EDIT_CONFLICT'});
    const session=await f.service.issueAppSession({authToken:app.token()});
    const unbound=await f.service.unbindAppAccount({token:f.owner.token,accountId:first.account.accountId,expectedRevision:bound.account.revision});
    assert.deepEqual(unbound.account.loginMethods,['password']);assert.equal(unbound.account.appUserId,null);
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.service.issueAppSession({authToken:app.token()})).available,false);
    await f.service.bindAppAccount({token:f.owner.token,accountId:first.account.accountId,appUserId:app.userId});
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.service.issueAppSession({authToken:app.token()})).available,true);
});

test('App sessions cannot outlive staff role/status, source login revocation, account deletion or source identity',async()=>{
    const f=await fixture(),app=await appIdentity(f);
    const grant=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId,role:'manager'});
    let session=await f.service.issueAppSession({authToken:app.token()});
    await f.service.updateAccount({token:f.owner.token,accountId:grant.account.accountId,role:'editor'});
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    session=await f.service.issueAppSession({authToken:app.token()});
    await f.db.collection('auth_sessions').doc(app.sid).update({revoked:true});
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    await assert.rejects(f.service.issueAppSession({authToken:app.token()}),{code:'SESSION_INVALID'});
    await f.db.collection('auth_sessions').doc(app.sid).update({revoked:false});
    await f.db.collection('users').doc(app.userId).update({status:'deleting'});
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    await f.db.collection('users').doc(app.userId).update({status:'active'});
    session=await f.service.issueAppSession({authToken:app.token()});
    await f.service.setAccountStatus({token:f.owner.token,accountId:grant.account.accountId,status:'disabled'});
    await assert.rejects(f.service.authenticate({token:session.token}),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.service.issueAppSession({authToken:app.token()})).available,false);
    await assert.rejects(f.service.issueAppSession({authToken:app.token({ver:1})}),{code:'SESSION_INVALID'});
    await assert.rejects(f.service.issueAppSession({event:{headers:{Authorization:`Bearer ${f.owner.token}`}}}),{code:'SESSION_INVALID'});
});

test('App mutation fences staff, content session, binding, source auth session and source user in one transaction',async()=>{
    const f=await fixture(),app=await appIdentity(f);
    const grant=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId});
    const session=await f.service.issueAppSession({authToken:app.token()});
    const userBefore=(await f.rows('users'))[0].contentAuthorizationRevision;
    await f.db.runTransaction(tx=>f.service.authenticateIn({token:session.token,transaction:tx,writeFence:true}));
    const account=(await f.rows(COLLECTIONS.ACCOUNTS))[0],binding=(await f.rows(COLLECTIONS.APP_BINDINGS))[0];
    assert.equal(account.accountId,grant.account.accountId);assert.equal(account.authorizationRevision,2);assert.equal(binding.authorizationRevision,2);
    assert.equal((await f.rows('users'))[0].contentAuthorizationRevision,userBefore+1);
    assert.equal((await f.rows('auth_sessions'))[0].contentAuthorizationRevision,2);
    const snapshot=JSON.stringify([await f.rows(COLLECTIONS.ACCOUNTS),await f.rows(COLLECTIONS.APP_BINDINGS),await f.rows('users'),await f.rows('auth_sessions')]);
    await assert.rejects(f.db.runTransaction(async tx=>{await f.service.authenticateIn({token:session.token,transaction:tx,writeFence:true});throw new Error('business failed');}),/business failed/);
    assert.equal(JSON.stringify([await f.rows(COLLECTIONS.ACCOUNTS),await f.rows(COLLECTIONS.APP_BINDINGS),await f.rows('users'),await f.rows('auth_sessions')]),snapshot);
});

test('owner-only user search returns masked minimal rows, searches beyond 100 and caps results at twenty',async()=>{
    const f=await fixture();const account=await f.create();const editor=await f.login();
    for(let i=0;i<130;i++)await f.db.collection('users').doc(`user-${String(i).padStart(3,'0')}`).set({username:'unmatched',nickname:i<105?'Earlier':'Search Teacher',phone:'13812345678',email:'secret@example.test',passwordHash:'private-hash',status:'active'});
    await assert.rejects(f.service.searchAppUsers({token:editor.token,query:'Search'}),{code:'STAFF_FORBIDDEN'});
    const result=await f.service.searchAppUsers({token:f.owner.token,query:'Search',limit:100});
    assert.equal(result.users.length,20);assert.equal(result.users[0].userId,'user-105');assert.equal(result.users[0].phoneMasked,'138****5678');
    assert.deepEqual(Object.keys(result.users[0]).sort(),['avatarURL','displayName','phoneMasked','userId']);
    assert.equal(JSON.stringify(result).includes('13812345678'),false);assert.equal(JSON.stringify(result).includes('secret@example'),false);
    assert.deepEqual(await f.service.searchAppUsers({token:f.owner.token,query:''}),{success:true,users:[]});
    await assert.rejects(f.service.grantAppAccess({token:editor.token,appUserId:'user-105'}),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.service.grantAppAccess({token:f.owner.token,appUserId:'user-105',role:'owner'}),{code:'INVALID_ROLE'});
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS))[0].accountId,account.account.accountId);
});

test('App-only staff can enable unique web login, while existing legacy usernames remain reserved',async()=>{
    const f=await fixture(),app=await appIdentity(f);const legacy=await f.create();
    const grant=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId});
    await assert.rejects(f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:grant.account.accountId,username:'COACH.ONE',newPassword:'another-password'}),{code:'STAFF_USERNAME_EXISTS'});
    const enabled=await f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:grant.account.accountId,username:'new.app.login',newPassword:'new-web-password',expectedRevision:grant.account.revision});
    assert.deepEqual(enabled.account.loginMethods,['app','password']);assert.equal(enabled.account.username,'new.app.login');
    assert.equal((await f.service.login({username:'NEW.APP.LOGIN',password:'new-web-password'})).actor.accountId,grant.account.accountId);
    await assert.rejects(f.create({username:'new.app.login'}),{code:'STAFF_USERNAME_EXISTS'});
    await assert.rejects(f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:grant.account.accountId,username:'other.name',newPassword:'new-web-password'}),{code:'STAFF_USERNAME_IMMUTABLE'});
    const legacyStored=(await f.rows(COLLECTIONS.ACCOUNTS)).find(row=>row.accountId===legacy.account.accountId);
    const {_id,loginMethods,revision,...oldRow}=legacyStored;
    await f.db.collection(COLLECTIONS.ACCOUNTS).doc(legacy.account.accountId).set(oldRow);
    const index=await f.rows(COLLECTIONS.USERNAMES);
    for(const row of index)if(row.username==='coach.one')await f.db.collection(COLLECTIONS.USERNAMES).doc(row._id).remove();
    assert.deepEqual((await f.service.listAccounts({token:f.owner.token})).accounts.find(row=>row.accountId===legacy.account.accountId).loginMethods,['password']);
    assert.equal((await f.login()).actor.accountId,legacy.account.accountId);
    assert.equal((await f.rows(COLLECTIONS.USERNAMES)).filter(row=>row.username==='coach.one').length,1);
});

test('username activation collisions and lazy legacy migration cannot overwrite one another',async()=>{
    const f=await fixture(),a=await appIdentity(f,'app-first'),b=await appIdentity(f,'app-second');
    const first=await f.service.grantAppAccess({token:f.owner.token,appUserId:a.userId}),second=await f.service.grantAppAccess({token:f.owner.token,appUserId:b.userId});
    const attempts=await Promise.allSettled([first,second].map(grant=>f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:grant.account.accountId,username:'same.username',newPassword:'identical-password'})));
    assert.equal(attempts.filter(row=>row.status==='fulfilled').length,1);assert.equal(attempts.find(row=>row.status==='rejected').reason.code,'STAFF_USERNAME_EXISTS');
    assert.equal((await f.rows(COLLECTIONS.USERNAMES)).filter(row=>row.username==='same.username').length,1);
    const legacy=await f.create();
    const index=(await f.rows(COLLECTIONS.USERNAMES)).find(row=>row.username==='coach.one');await f.db.collection(COLLECTIONS.USERNAMES).doc(index._id).remove();
    await assert.rejects(f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:second.account.accountId,username:'coach.one',newPassword:'strong-password-now'}),error=>['STAFF_USERNAME_EXISTS','STAFF_USERNAME_IMMUTABLE'].includes(error.code));
    assert.equal((await f.login()).actor.accountId,legacy.account.accountId);
});

test('grant, binding and credential activation roll back alongside audit failures',async()=>{
    const f=await fixture(),app=await appIdentity(f);f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId}),/write failed/);
    assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length,0);assert.equal((await f.rows(COLLECTIONS.APP_BINDINGS)).length,0);
    f.db.failWriteCollection=null;const grant=await f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId});f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.service.enableStaffPasswordLogin({token:f.owner.token,accountId:grant.account.accountId,username:'not.committed',newPassword:'strong-password-now'}),/write failed/);
    assert.equal((await f.rows(COLLECTIONS.USERNAMES)).length,0);assert.equal((await f.rows(COLLECTIONS.ACCOUNTS))[0].passwordHash,undefined);
    await assert.rejects(f.service.unbindAppAccount({token:f.owner.token,accountId:grant.account.accountId}),/write failed/);
    assert.equal((await f.rows(COLLECTIONS.APP_BINDINGS))[0].status,'active');
});

test('concurrent App grants create one subject and competing web bindings cannot claim the same App identity',async()=>{
    const f=await fixture(),app=await appIdentity(f),other=await appIdentity(f,'other-app');
    const grants=await Promise.all([1,2].map(()=>f.service.grantAppAccess({token:f.owner.token,appUserId:app.userId,role:'editor'})));
    assert.equal(grants[0].account.accountId,grants[1].account.accountId);assert.equal((await f.rows(COLLECTIONS.ACCOUNTS)).length,1);
    const a=await f.create(),b=await f.create({username:'another.person'});
    const results=await Promise.allSettled([a,b].map(result=>f.service.bindAppAccount({token:f.owner.token,accountId:result.account.accountId,appUserId:other.userId})));
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(results.find(result=>result.status==='rejected').reason.code,'APP_BINDING_CONFLICT');
    const grant=(await f.service.issueAppSession({authToken:other.token()})).staff.accountId;
    assert.ok([a.account.accountId,b.account.accountId].includes(grant));
});
