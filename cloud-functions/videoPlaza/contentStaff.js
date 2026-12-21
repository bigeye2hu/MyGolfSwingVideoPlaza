'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const { createContentAppAuth, activeUser } = require('./contentAppAuth');

const COLLECTIONS = Object.freeze({
    ACCOUNTS: 'plaza_content_staff_accounts', SESSIONS: 'plaza_content_staff_sessions',
    AUDIT: 'plaza_content_staff_audit', LOGIN_LIMITS: 'plaza_content_staff_login_limits',
    APP_BINDINGS: 'plaza_content_staff_app_bindings', USERNAMES: 'plaza_content_staff_usernames',
});
const EDITOR = ['content.read', 'content.edit', 'content.publish', 'content.review', 'coach.read', 'coach.edit'];
const MANAGER = [...EDITOR, 'content.advanced', 'category.manage', 'question.manage', 'ingestion.manage', 'audit.read'];
const CAPABILITIES = Object.freeze({
    collector: Object.freeze(['youtube.import']),
    editor: Object.freeze(EDITOR), manager: Object.freeze(MANAGER),
    owner: Object.freeze([...MANAGER, 'staff.manage', 'system.manage', 'classification.examples.approve']),
});
const SESSION_MS = 12 * 3600 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const first = result => Array.isArray(result?.data) ? result.data[0] : result?.data;
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const safeEqual = (a, b) => {
    const left = Buffer.from(String(a)), right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
};

function usernameValue(value) {
    const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9_.-]{2,39}$/.test(username)) {
        throw fail('INVALID_USERNAME', '用户名需为 3–40 位字母、数字、点、下划线或连字符');
    }
    return username;
}
function displayNameValue(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > 60) throw fail('INVALID_DISPLAY_NAME', '请填写 1–60 字的人员姓名');
    return name;
}
function passwordValue(value) {
    if (typeof value !== 'string' || value.length < 10 || value.length > 128) {
        throw fail('INVALID_PASSWORD', '密码需为 10–128 位字符');
    }
    return value;
}
function roleValue(value) {
    if (!['editor', 'manager', 'collector'].includes(value)) throw fail('INVALID_ROLE', '请选择有效的工作台角色');
    return value;
}
async function passwordHash(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = await scrypt(password, salt, 64);
    return `scrypt$${salt}$${hash.toString('hex')}`;
}
async function passwordMatches(password, encoded) {
    const parts = String(encoded || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{128}$/.test(parts[2])) return false;
    const candidate = await scrypt(password, parts[1], 64);
    return crypto.timingSafeEqual(candidate, Buffer.from(parts[2], 'hex'));
}
function publicAccount(account) {
    return { accountId: account.accountId, username: account.username || null, displayName: account.displayName,
        role: account.role, status: account.status, createdAt: account.createdAt, updatedAt: account.updatedAt,
        lastLoginAt: account.lastLoginAt || null, loginMethods:loginMethods(account), appUserId:account.appUserId || null,
        canApproveClassificationExamples:account.role !== 'collector' && account.canApproveClassificationExamples === true, revision:Number(account.revision) || 0 };
}
function loginMethods(account) {
    return Array.isArray(account.loginMethods) ? [...new Set(account.loginMethods.filter(value => ['password','app'].includes(value)))] : ['password'];
}
function approvalValue(value) {
    if (typeof value !== 'boolean') throw fail('INVALID_CAPABILITY','请选择是否允许确认分类样例');
    return value;
}
const bindingKey = userId => digest(`app-user:${userId}`);
const usernameKey = username => digest(`username:${username}`);
const legacyAccountId = username => digest(`staff:${username}`);
const withoutId = row => { const { _id, ...value } = row; return value; };

// Never persist credentials in the audit stream, even if an integrator passes a full request.
function auditValue(value, depth = 0) {
    if (depth > 8) return '[省略]';
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value.slice(0, 4000);
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.slice(0, 100).map(item => auditValue(item, depth + 1));
    if (!value || typeof value !== 'object') return null;
    return Object.fromEntries(Object.entries(value).slice(0, 100)
        .filter(([key]) => !/password|passwd|secret|token|admin.?key|credential/i.test(key))
        .map(([key, item]) => [key, auditValue(item, depth + 1)]));
}

/**
 * Independent content-workbench identity. Only the legacy owner bridge receives
 * ownerSecret; every subsequent API takes the random workbench token. Do not
 * expose issueOwnerSession or recordAudit as unguarded generic HTTP actions.
 */
function createContentStaffService(db, { now = Date.now, ownerSecret = '', authSecret = process.env.AUTH_TOKEN_SECRET || '' } = {}) {
    const appAuth = createContentAppAuth(db,{now,authSecret});
    async function optional(ref) {
        try { return first(await ref.get()); }
        catch (error) {
            if (['DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND'].includes(error.code)) return null;
            throw error;
        }
    }

    let initialization;
    function ensureCollections() {
        if (!initialization) initialization = (async () => {
            const names = Object.values(COLLECTIONS);
            if (typeof db.createCollection !== 'function') return { success: true, collections: names };
            for (const name of names) {
                try { await db.createCollection(name); }
                catch (error) {
                    if (!/already|exist|已存在/i.test(String(error.code || '') + ' ' + error.message)) throw error;
                }
            }
            return { success: true, collections: names };
        })().catch(error => { initialization = null; throw error; });
        return initialization;
    }

    function actorFor(session, account) {
        const role = account ? account.role : 'owner';
        const capabilities = [...(CAPABILITIES[role] || [])];
        if(role !== 'collector' && account?.canApproveClassificationExamples === true)capabilities.push('classification.examples.approve');
        return { id: account ? account.accountId : session.ownerId, accountId: account?.accountId || null,
            username: account ? account.username || '' : 'owner', displayName: account?.displayName || session.displayName,
            role, capabilities, sessionId: session.sessionId, appUserId:session.loginMethod==='app'?session.appUserId:null,
            loginMethod:account ? session.loginMethod || 'password' : 'owner',
            canApproveClassificationExamples:account ? role!=='collector' && account.canApproveClassificationExamples===true : true,
            kind: account ? session.loginMethod==='app'?'app':'staff' : 'owner' };
    }

    async function authenticateIn(storage, token) {
        if (typeof token !== 'string' || !/^cs_[a-f0-9]{64}$/.test(token)) throw fail('STAFF_SESSION_REQUIRED', '请登录内容工作台');
        const session = await optional(storage.collection(COLLECTIONS.SESSIONS).doc(digest(token)));
        const expiry = session ? new Date(session.expiresAt).getTime() : NaN;
        if (!session || session.revoked || !Number.isFinite(expiry) || expiry <= now() ||
            session.sessionId !== digest(token) || !['staff', 'owner'].includes(session.kind)) {
            throw fail('STAFF_SESSION_EXPIRED', '登录已失效，请重新登录');
        }
        if (session.kind === 'owner') {
            // Rotating the owner management password also invalidates bridge sessions.
            if (!ownerSecret || session.ownerSecretVersion !== digest(ownerSecret)) throw fail('STAFF_SESSION_EXPIRED', '登录已失效，请重新登录');
            return actorFor(session);
        }
        const account = await optional(storage.collection(COLLECTIONS.ACCOUNTS).doc(session.accountId));
        if (!account || account.status !== 'active' || account.authVersion !== session.authVersion || !['editor', 'manager', 'collector'].includes(account.role)) {
            throw fail('STAFF_SESSION_EXPIRED', '登录已失效，请重新登录');
        }
        if (!loginMethods(account).includes(session.loginMethod || 'password')) throw fail('STAFF_SESSION_EXPIRED','登录方式已变更，请重新登录');
        if(session.loginMethod==='app') {
            if(account.role==='collector')throw fail('STAFF_SESSION_EXPIRED','采集账号仅支持独立密码登录');
            const binding = await optional(storage.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(session.appUserId)));
            if(!binding || binding.status!=='active' || binding.accountId!==account.accountId || account.appUserId!==session.appUserId ||
                binding.bindingVersion!==session.bindingVersion || account.bindingVersion!==session.bindingVersion) {
                throw fail('STAFF_SESSION_EXPIRED','App 授权已变更，请重新进入内容管理');
            }
            try { await appAuth.validateSource({userId:session.appUserId,sourceAuthSessionId:session.sourceAuthSessionId,sourceTokenExpiresAt:session.sourceTokenExpiresAt},storage); }
            catch(error) { if(error.code==='SESSION_INVALID')throw fail('STAFF_SESSION_EXPIRED','App 登录已失效，请重新登录'); throw error; }
        }
        return actorFor(session, account);
    }

    async function authenticate({ token } = {}) { return authenticateIn(db, token); }
    async function authenticateTransaction({ token, transaction, writeFence = false } = {}) {
        if (writeFence && !transaction) throw fail('STAFF_TRANSACTION_REQUIRED', '此操作需要事务验证');
        const storage = transaction || db;
        const actor = await authenticateIn(storage, token);
        if (writeFence) {
            // Read-only snapshot checks can otherwise race an account disable or logout.
            // Updating the same documents creates a write conflict so CloudBase retries
            // the mutation against the new authentication state before it can commit.
            await storage.collection(COLLECTIONS.SESSIONS).doc(actor.sessionId)
                .update({ authorizationRevision: db.command.inc(1) });
            if (actor.accountId) await storage.collection(COLLECTIONS.ACCOUNTS).doc(actor.accountId)
                .update({ authorizationRevision: db.command.inc(1) });
            if(actor.loginMethod==='app') {
                const session=await optional(storage.collection(COLLECTIONS.SESSIONS).doc(actor.sessionId));
                await appAuth.validateSource({userId:session.appUserId,sourceAuthSessionId:session.sourceAuthSessionId,sourceTokenExpiresAt:session.sourceTokenExpiresAt},storage,true);
                await storage.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(session.appUserId)).update({authorizationRevision:db.command.inc(1)});
            }
        }
        return actor;
    }
    async function requireCapability({ token, capability } = {}) {
        const actor = await authenticate({ token });
        if (!actor.capabilities.includes(capability)) throw fail('STAFF_FORBIDDEN', '当前账号没有此操作权限');
        return actor;
    }
    async function ownerIn(storage, token) {
        const actor = await authenticateIn(storage, token);
        if (actor.role !== 'owner') throw fail('STAFF_FORBIDDEN', '只有负责人可以管理人员账号');
        await storage.collection(COLLECTIONS.SESSIONS).doc(actor.sessionId).update({authorizationRevision:db.command.inc(1)});
        return actor;
    }

    async function auditIn(storage, actor, { action, targetType, targetId, before, after, detail } = {}) {
        if (typeof action !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(action)) throw fail('INVALID_AUDIT_ACTION', '无效的操作记录类型');
        const auditId = crypto.randomUUID();
        const doc = { auditId, action, scope: action.startsWith('staff.') ? 'staff' : 'content',
            actor: { id: actor.id || null, username: actor.username || '',
            displayName: actor.displayName || '', role: actor.role, kind: actor.kind, appUserId:actor.appUserId || null },
            targetType: String(targetType || '').slice(0, 80), targetId: String(targetId || '').slice(0, 200),
            createdAt: now() };
        if (before !== undefined) doc.before = auditValue(before);
        if (after !== undefined) doc.after = auditValue(after);
        if (detail !== undefined) doc.detail = auditValue(detail);
        await storage.collection(COLLECTIONS.AUDIT).doc(auditId).set(doc);
        return auditId;
    }

    function newSession(fields) {
        const token = `cs_${crypto.randomBytes(32).toString('hex')}`;
        const sessionId = digest(token);
        return { token, session: { sessionId, ...fields, createdAt: now(), expiresAt: new Date(now() + SESSION_MS), revoked: false } };
    }
    function sessionResponse(token, session, account) {
        return { success: true, token, expiresAt: session.expiresAt.toISOString(), actor: actorFor(session, account) };
    }

    async function issueOwnerSession({ ownerSecret: suppliedSecret, ownerId = 'legacy-owner', displayName = '负责人' } = {}) {
        if (!ownerSecret) throw fail('OWNER_BRIDGE_DISABLED', '负责人登录尚未配置');
        if (typeof suppliedSecret !== 'string' || !safeEqual(suppliedSecret, ownerSecret)) throw fail('STAFF_FORBIDDEN', '负责人验证失败');
        const { token, session } = newSession({ kind: 'owner', ownerId: String(ownerId).slice(0, 100),
            displayName: displayNameValue(displayName), ownerSecretVersion: digest(ownerSecret) });
        await db.runTransaction(async tx => {
            await tx.collection(COLLECTIONS.SESSIONS).doc(session.sessionId).set(session);
            await auditIn(tx, actorFor(session), { action: 'staff.ownerLogin', targetType: 'session', targetId: session.sessionId });
        });
        return sessionResponse(token, session);
    }

    function accountIdValue(value) {
        if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))throw fail('INVALID_STAFF_ID','无效的人员账号');
        return value;
    }
    function appUserIdValue(value) {
        if(typeof value!=='string'||!value.trim()||value.length>160)throw fail('INVALID_APP_USER','请选择有效的 App 账号');
        return value.trim();
    }
    function checkRevision(account,expectedRevision) {
        if(expectedRevision!==undefined&&Number(expectedRevision)!==(Number(account.revision)||0))throw fail('STAFF_EDIT_CONFLICT','人员授权已更新，请刷新后重试');
    }
    async function targetAppUser(storage,userId,writeFence=false) {
        const user=await optional(storage.collection('users').doc(userId));
        if(!activeUser(user))throw fail('APP_USER_UNAVAILABLE','这个 App 账号不存在或当前不可用');
        if(writeFence)await storage.collection('users').doc(userId).update({contentAuthorizationRevision:db.command.inc(1)});
        return user;
    }
    async function claimUsername(storage,username,accountId) {
        const ref=storage.collection(COLLECTIONS.USERNAMES).doc(usernameKey(username));
        const [index,legacy]=await Promise.all([optional(ref),optional(storage.collection(COLLECTIONS.ACCOUNTS).doc(legacyAccountId(username)))]);
        if(index&&index.accountId!==accountId||legacy&&legacy.accountId!==accountId)throw fail('STAFF_USERNAME_EXISTS','用户名已存在');
        await ref.set({username,accountId,updatedAt:now()});
    }
    async function bindIn(storage,current,userId) {
        if(current.role==='collector')throw fail('COLLECTOR_PASSWORD_ONLY','采集账号仅支持独立密码登录');
        await targetAppUser(storage,userId,true);
        if(current.appUserId&&current.appUserId!==userId)throw fail('APP_BINDING_CONFLICT','该人员已绑定其他 App 账号，请先解除原绑定');
        const ref=storage.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(userId)),binding=await optional(ref);
        if(binding?.status==='active'&&binding.accountId!==current.accountId)throw fail('APP_BINDING_CONFLICT','该 App 账号已授权给其他人员，请先解除原绑定');
        if(binding?.status==='active'&&current.appUserId===userId&&binding.bindingVersion===current.bindingVersion)return {current,bindingChanged:false};
        const version=Math.max(Number(binding?.bindingVersion)||0,Number(current.bindingVersion)||0)+1;
        const next={...withoutId(current),appUserId:userId,bindingVersion:version,
            loginMethods:[...new Set([...loginMethods(current),'app'])],authVersion:(Number(current.authVersion)||0)+1};
        await ref.set({appUserId:userId,accountId:current.accountId,bindingVersion:version,status:'active',updatedAt:now()});
        return {current:next,bindingChanged:true};
    }

    async function searchAppUsers({token,query,limit=20}={}) {
        await requireCapability({token,capability:'staff.manage'});
        const actor=await authenticate({token});if(actor.role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可以查找 App 账号');
        const keyword=typeof query==='string'?query.trim().slice(0,80):'';
        if(keyword.length<2)return {success:true,users:[]};
        const maximum=Math.max(1,Math.min(20,Math.floor(Number(limit)||20))),found=[];
        let after='';
        // Production uses literal regex search; the read-only keyset fallback also
        // supports the local QA database, which intentionally has no RegExp helper.
        const filter=typeof db.RegExp==='function'?db.command.or([
            {_id:keyword},...['username','nickname','phone'].map(field=>({[field]:db.RegExp({regexp:keyword.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),options:'i'})})),
        ]):{};
        for(;;) {
            const where=after?db.command.and([filter,{_id:db.command.gt(after)}]):filter;
            const response=await db.collection('users').where(where).orderBy('_id','asc').limit(100).get();
            if(!Array.isArray(response.data))throw fail('STAFF_SEARCH_FAILED','App 账号读取失败，请重试');
            for(const user of response.data) {
                if(!activeUser(user)||!['_id','username','nickname','phone'].some(key=>String(user[key]||'').toLowerCase().includes(keyword.toLowerCase())))continue;
                const phone=String(user.phone||'').replace(/\D/g,'');
                found.push({userId:user._id,displayName:String(user.nickname||user.username||'App 用户').slice(0,60),
                    phoneMasked:phone.length>=7?`${phone.slice(0,3)}****${phone.slice(-4)}`:phone?'****':'',
                    avatarURL:typeof user.avatar==='string'?user.avatar:typeof user.avatarURL==='string'?user.avatarURL:''});
                if(found.length>=maximum)return {success:true,users:found};
            }
            if(response.data.length<100)return {success:true,users:found};
            const next=response.data.at(-1)._id;
            if(!next||next===after)throw fail('STAFF_SEARCH_FAILED','App 账号读取失败，请重试');
            after=next;
        }
    }
    async function grantAppAccess({token,appUserId,role='editor',canApproveClassificationExamples=false,displayName}={}) {
        appUserId=appUserIdValue(appUserId);role=roleValue(role);canApproveClassificationExamples=approvalValue(canApproveClassificationExamples);
        if(role==='collector')throw fail('COLLECTOR_PASSWORD_ONLY','请创建独立的采集密码账号');
        return db.runTransaction(async tx=>{
            const actor=await ownerIn(tx,token),user=await targetAppUser(tx,appUserId);
            const binding=await optional(tx.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(appUserId)));
            let current=binding?.accountId?await optional(tx.collection(COLLECTIONS.ACCOUNTS).doc(binding.accountId)):null;
            if(binding?.status==='active'&&(!current||current.appUserId!==appUserId||current.bindingVersion!==binding.bindingVersion))throw fail('APP_BINDING_INCONSISTENT','App 授权记录不一致，请先解除并重新绑定');
            if(current?.appUserId&&current.appUserId!==appUserId)current=null;
            const before=current;
            if(!current)current={accountId:digest(`app-staff:${appUserId}:${crypto.randomUUID()}`),displayName:displayNameValue(displayName===undefined?String(user.nickname||user.username||'App 用户').slice(0,60):displayName),
                role,status:'active',loginMethods:[],authVersion:0,revision:0,createdAt:now(),createdBy:actor.id};
            const bound=await bindIn(tx,current,appUserId);current=bound.current;
            const permissionChanged=current.role!==role||current.canApproveClassificationExamples!==canApproveClassificationExamples||current.status!=='active';
            const saved={...current,role,status:'active',canApproveClassificationExamples,
                displayName:displayName===undefined?current.displayName:displayNameValue(displayName),
                authVersion:current.authVersion+(permissionChanged&&!bound.bindingChanged?1:0),revision:(Number(current.revision)||0)+1,updatedAt:now()};
            await tx.collection(COLLECTIONS.ACCOUNTS).doc(saved.accountId).set(withoutId(saved));
            await auditIn(tx,actor,{action:'staff.grantAppAccess',targetType:'staff',targetId:saved.accountId,before:before?publicAccount(before):null,after:publicAccount(saved)});
            return {success:true,account:publicAccount(saved)};
        });
    }
    async function bindAppAccount({token,accountId,appUserId,expectedRevision}={}) {
        accountId=accountIdValue(accountId);appUserId=appUserIdValue(appUserId);
        return mutateAccount(token,accountId,'staff.bindAppAccount',async(current,tx)=>{
            const bound=await bindIn(tx,current,appUserId);return bound.current;
        },expectedRevision);
    }
    async function unbindAppAccount({token,accountId,expectedRevision}={}) {
        return mutateAccount(token,accountId,'staff.unbindAppAccount',async(current,tx)=>{
            if(!current.appUserId)return {};
            const ref=tx.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(current.appUserId)),binding=await optional(ref);
            if(binding&&binding.accountId!==accountId)throw fail('APP_BINDING_INCONSISTENT','App 授权记录不一致，请刷新后重试');
            const version=Math.max(Number(binding?.bindingVersion)||0,Number(current.bindingVersion)||0)+1;
            await ref.set({appUserId:current.appUserId,accountId,bindingVersion:version,status:'unbound',updatedAt:now()});
            return {appUserId:null,bindingVersion:version,loginMethods:loginMethods(current).filter(value=>value!=='app'),authVersion:current.authVersion+1};
        },expectedRevision);
    }
    async function enableStaffPasswordLogin({token,accountId,username,newPassword,expectedRevision}={}) {
        await requireCapability({token,capability:'staff.manage'});
        username=usernameValue(username);const encoded=await passwordHash(passwordValue(newPassword));
        return mutateAccount(token,accountId,'staff.enablePasswordLogin',async(current,tx)=>{
            if(current.username&&current.username!==username)throw fail('STAFF_USERNAME_IMMUTABLE','已开通的网页登录用户名不能更改');
            await claimUsername(tx,username,current.accountId);
            return {username,passwordHash:encoded,loginMethods:[...new Set([...loginMethods(current),'password'])],authVersion:current.authVersion+1};
        },expectedRevision);
    }
    async function issueAppSession({event={},authToken,sessionToken}={}) {
        const source=await appAuth.authenticate(event,{authToken,sessionToken});
        return db.runTransaction(async tx=>{
            const validated=await appAuth.validateSource(source,tx);
            const binding=await optional(tx.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(source.userId)));
            const account=binding?.status==='active'?await optional(tx.collection(COLLECTIONS.ACCOUNTS).doc(binding.accountId)):null;
            if(!account||account.status!=='active'||!['editor','manager'].includes(account.role)||!loginMethods(account).includes('app')||
                account.appUserId!==source.userId||account.bindingVersion!==binding.bindingVersion) {
                return {success:true,available:false,staff:null,capabilities:[]};
            }
            await appAuth.validateSource(source,tx,true);
            const {token,session}=newSession({kind:'staff',loginMethod:'app',accountId:account.accountId,authVersion:account.authVersion,
                appUserId:source.userId,sourceAuthSessionId:source.sourceAuthSessionId,sourceTokenExpiresAt:source.sourceTokenExpiresAt,bindingVersion:binding.bindingVersion});
            session.expiresAt=new Date(Math.min(+session.expiresAt,source.sourceTokenExpiresAt,validated.sourceSessionExpiresAt));
            await tx.collection(COLLECTIONS.ACCOUNTS).doc(account.accountId).update({lastLoginAt:now(),authorizationRevision:db.command.inc(1)});
            await tx.collection(COLLECTIONS.APP_BINDINGS).doc(bindingKey(source.userId)).update({authorizationRevision:db.command.inc(1)});
            await tx.collection(COLLECTIONS.SESSIONS).doc(session.sessionId).set(session);
            await auditIn(tx,actorFor(session,account),{action:'staff.appLogin',targetType:'session',targetId:session.sessionId});
            const response=sessionResponse(token,session,account);
            return {...response,available:true,staff:response.actor,capabilities:response.actor.capabilities};
        });
    }

    async function createAccount({ token, username, displayName, password, role = 'editor',canApproveClassificationExamples=false } = {}) {
        await requireCapability({ token, capability: 'staff.manage' });
        username = usernameValue(username); displayName = displayNameValue(displayName); role = roleValue(role);
        const encodedPassword = await passwordHash(passwordValue(password));
        canApproveClassificationExamples=approvalValue(canApproveClassificationExamples);
        if(role==='collector' && canApproveClassificationExamples)throw fail('INVALID_CAPABILITY','采集账号不能确认分类样例');
        // Deterministic ID plus a transaction supplies username uniqueness without a second index.
        const accountId = digest(`staff:${username}`);
        return db.runTransaction(async tx => {
            const actor = await ownerIn(tx, token), ref = tx.collection(COLLECTIONS.ACCOUNTS).doc(accountId);
            if (await optional(ref)) throw fail('STAFF_USERNAME_EXISTS', '用户名已存在');
            await claimUsername(tx,username,accountId);
            const account = { accountId, username, displayName, role, status: 'active', passwordHash: encodedPassword,
                loginMethods:['password'],canApproveClassificationExamples,revision:1,
                authVersion: 1, createdAt: now(), updatedAt: now(), createdBy: actor.id };
            await ref.set(account);
            await auditIn(tx, actor, { action: 'staff.create', targetType: 'staff', targetId: accountId, after: publicAccount(account) });
            return { success: true, account: publicAccount(account) };
        });
    }

    async function listAccounts({ token, limit = 50, offset = 0 } = {}) {
        await requireCapability({ token, capability: 'staff.manage' });
        const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
        const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
        const query = db.collection(COLLECTIONS.ACCOUNTS).where({});
        const [{ data }, { total }] = await Promise.all([
            query.orderBy('createdAt', 'desc').skip(safeOffset).limit(safeLimit).get(),
            db.collection(COLLECTIONS.ACCOUNTS).where({}).count(),
        ]);
        return { success: true, accounts: data.map(publicAccount), total, hasMore: safeOffset + data.length < total };
    }

    async function mutateAccount(token, accountId, action, change, expectedRevision) {
        accountIdValue(accountId);
        return db.runTransaction(async tx => {
            const actor = await ownerIn(tx, token), ref = tx.collection(COLLECTIONS.ACCOUNTS).doc(accountId);
            const current = await optional(ref);
            if (!current) throw fail('STAFF_NOT_FOUND', '人员账号不存在');
            checkRevision(current,expectedRevision);
            const updates = await change(current,tx,actor);
            const next = { ...current, ...updates, revision:(Number(current.revision)||0)+1,updatedAt: now() };
            delete next._id;
            await ref.set(next);
            await auditIn(tx, actor, { action, targetType: 'staff', targetId: accountId,
                before: publicAccount(current), after: publicAccount(next) });
            return { success: true, account: publicAccount(next) };
        });
    }

    async function updateAccount({ token, accountId, displayName, role,canApproveClassificationExamples,expectedRevision } = {}) {
        const updates = {};
        if (displayName !== undefined) updates.displayName = displayNameValue(displayName);
        if (role !== undefined) updates.role = roleValue(role);
        if(canApproveClassificationExamples!==undefined)updates.canApproveClassificationExamples=approvalValue(canApproveClassificationExamples);
        if (!Object.keys(updates).length) throw fail('INVALID_STAFF_UPDATE', '没有可更新的人员资料');
        return mutateAccount(token, accountId, 'staff.update', current => {
            if (updates.role && updates.role!==current.role && (current.role==='collector' || updates.role==='collector'))
                throw fail('COLLECTOR_PASSWORD_ONLY','采集账号须独立创建，请保留独立的人员账号');
            if (current.role==='collector' && updates.canApproveClassificationExamples)
                throw fail('INVALID_CAPABILITY','采集账号不能确认分类样例');
            const changed=updates.role && updates.role!==current.role || updates.canApproveClassificationExamples!==undefined &&
                updates.canApproveClassificationExamples!==(current.canApproveClassificationExamples===true);
            return {...updates,...(changed?{authVersion:current.authVersion+1}:{})};
        },expectedRevision);
    }
    async function resetPassword({ token, accountId, newPassword } = {}) {
        await requireCapability({ token, capability: 'staff.manage' });
        const encodedPassword = await passwordHash(passwordValue(newPassword));
        return mutateAccount(token, accountId, 'staff.resetPassword', current => {
            if(!loginMethods(current).includes('password'))throw fail('STAFF_PASSWORD_LOGIN_DISABLED','请先为该人员开通网页登录');
            return { passwordHash: encodedPassword, authVersion: current.authVersion + 1 };
        });
    }
    async function setAccountStatus({ token, accountId, status } = {}) {
        if (!['active', 'disabled'].includes(status)) throw fail('INVALID_STAFF_STATUS', '请选择启用或停用');
        return mutateAccount(token, accountId, status === 'active' ? 'staff.enable' : 'staff.disable', current => ({ status,
            ...(status !== current.status ? { authVersion: current.authVersion + 1 } : {}) }));
    }

    async function reserveLogin(username) {
        const key = digest(`login:${username}`);
        await db.runTransaction(async tx => {
            const ref = tx.collection(COLLECTIONS.LOGIN_LIMITS).doc(key), existing = await optional(ref);
            const current = existing && existing.windowEndsAt > now() ? existing : { attempts: 0, windowEndsAt: now() + LOGIN_WINDOW_MS };
            if (current.attempts >= MAX_LOGIN_ATTEMPTS) throw fail('STAFF_LOGIN_RATE_LIMITED', '尝试次数过多，请 15 分钟后重试',
                { retryAfterSeconds: Math.ceil((current.windowEndsAt - now()) / 1000) });
            await ref.set({ attempts: current.attempts + 1, windowEndsAt: current.windowEndsAt });
        });
        return key;
    }

    async function login({ username, password } = {}) {
        // Even unknown usernames consume the same bounded attempt budget.
        const input = typeof username === 'string' ? username.trim().toLowerCase().slice(0, 100) : '';
        const limiterId = await reserveLogin(input);
        let normalized;
        try { normalized = usernameValue(input); } catch (_) { /* generic authentication error */ }
        const usernameIndex=normalized?await optional(db.collection(COLLECTIONS.USERNAMES).doc(usernameKey(normalized))):null;
        const accountId = normalized ? usernameIndex?.accountId || legacyAccountId(normalized) : '';
        const account = accountId ? await optional(db.collection(COLLECTIONS.ACCOUNTS).doc(accountId)) : null;
        const validInput = typeof password === 'string' && password.length >= 10 && password.length <= 128;
        // A missing account still pays the normal scrypt cost to avoid an account oracle.
        const encoded = account?.passwordHash || `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
        const valid = await passwordMatches(validInput ? password : 'invalid-password', encoded);
        if (!valid || !validInput || !account || account.status !== 'active' || account.username!==normalized || !loginMethods(account).includes('password')) {
            await auditIn(db, { kind: 'anonymous', role: 'anonymous' }, { action: 'staff.loginFailed', targetType: 'staff',
                targetId: accountId, detail: { attemptedUsername: input } });
            throw fail('STAFF_INVALID_CREDENTIALS', '用户名或密码错误，或账号已停用');
        }
        const { token, session } = newSession({ kind: 'staff', loginMethod:'password',accountId, authVersion: account.authVersion });
        return db.runTransaction(async tx => {
            const ref = tx.collection(COLLECTIONS.ACCOUNTS).doc(accountId), current = await optional(ref);
            if (!current || current.status !== 'active' || current.authVersion !== account.authVersion || current.passwordHash !== account.passwordHash ||
                current.username!==normalized||!loginMethods(current).includes('password')) {
                throw fail('STAFF_INVALID_CREDENTIALS', '账号状态已变更，请重新登录');
            }
            await claimUsername(tx,normalized,accountId);
            await tx.collection(COLLECTIONS.SESSIONS).doc(session.sessionId).set(session);
            await ref.update({ lastLoginAt: now() });
            await tx.collection(COLLECTIONS.LOGIN_LIMITS).doc(limiterId).set({ attempts: 0, windowEndsAt: now() + LOGIN_WINDOW_MS });
            await auditIn(tx, actorFor(session, current), { action: 'staff.login', targetType: 'session', targetId: session.sessionId });
            return sessionResponse(token, session, current);
        });
    }

    async function getSession({ token } = {}) {
        const actor = await authenticate({ token });
        const session = await optional(db.collection(COLLECTIONS.SESSIONS).doc(actor.sessionId));
        return { success: true, actor, expiresAt: new Date(session.expiresAt).toISOString() };
    }
    async function changePassword({ token, currentPassword, newPassword } = {}) {
        const actor = await authenticate({ token });
        if (actor.role === 'owner') throw fail('OWNER_PASSWORD_MANAGED_EXTERNALLY', '请通过原管理后台维护负责人密码');
        const account = await optional(db.collection(COLLECTIONS.ACCOUNTS).doc(actor.accountId));
        if(!loginMethods(account).includes('password'))throw fail('STAFF_PASSWORD_LOGIN_DISABLED','该账号使用 App 登录，尚未开通网页登录');
        if (typeof currentPassword !== 'string' || currentPassword.length > 128 || !await passwordMatches(currentPassword, account.passwordHash)) {
            throw fail('STAFF_CURRENT_PASSWORD_INVALID', '原密码不正确');
        }
        const encodedPassword = await passwordHash(passwordValue(newPassword));
        return db.runTransaction(async tx => {
            const currentActor = await authenticateIn(tx, token), ref = tx.collection(COLLECTIONS.ACCOUNTS).doc(actor.accountId);
            const current = await optional(ref);
            if (current.passwordHash !== account.passwordHash) throw fail('STAFF_SESSION_EXPIRED', '账号密码已变更，请重新登录');
            await ref.update({ passwordHash: encodedPassword, authVersion: current.authVersion + 1, updatedAt: now() });
            await auditIn(tx, currentActor, { action: 'staff.changePassword', targetType: 'staff', targetId: actor.accountId });
            return { success: true, requiresLogin: true };
        });
    }
    async function logout({ token } = {}) {
        return db.runTransaction(async tx => {
            const actor = await authenticateIn(tx, token);
            await tx.collection(COLLECTIONS.SESSIONS).doc(actor.sessionId).update({ revoked: true, revokedAt: now() });
            await auditIn(tx, actor, { action: 'staff.logout', targetType: 'session', targetId: actor.sessionId });
            return { success: true };
        });
    }
    async function recordAudit({ token, ...entry } = {}) {
        return db.runTransaction(async tx => {
            const actor = await authenticateIn(tx, token);
            const auditId = await auditIn(tx, actor, entry);
            return { success: true, auditId };
        });
    }
    async function listAudit({ token, limit = 50, offset = 0, targetType, targetId } = {}) {
        const actor = await requireCapability({ token, capability: 'audit.read' });
        const filter = actor.role === 'owner' ? {} : { scope: 'content' };
        if (targetType) filter.targetType = String(targetType).slice(0, 80);
        if (targetId) filter.targetId = String(targetId).slice(0, 200);
        const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
        const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
        const [{ data }, { total }] = await Promise.all([
            db.collection(COLLECTIONS.AUDIT).where(filter).orderBy('createdAt', 'desc').skip(safeOffset).limit(safeLimit).get(),
            db.collection(COLLECTIONS.AUDIT).where(filter).count(),
        ]);
        return { success: true, entries: data.map(({ _id, ...entry }) => entry), total, hasMore: safeOffset + data.length < total };
    }

    return { ensureCollections, issueOwnerSession, login, authenticate,
        authenticateIn: authenticateTransaction,
        requireCapability, getSession, logout, changePassword,
        createAccount, listAccounts, updateAccount, resetPassword, setAccountStatus, recordAudit, listAudit,
        searchAppUsers,grantAppAccess,bindAppAccount,unbindAppAccount,enableStaffPasswordLogin,issueAppSession };
}

module.exports = { createContentStaffService, COLLECTIONS, CAPABILITIES };
