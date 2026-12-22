'use strict';

const crypto = require('crypto');
const first = result => Array.isArray(result?.data) ? result.data[0] : result?.data;
const fail = () => Object.assign(new Error('App 登录已失效，请重新登录'), { code:'SESSION_INVALID' });
const activeUser = user => !!user && !['merged','disabled','deleting','deleted'].includes(user.status);

// Only v2 account tokens are accepted here. IM UserSig, bare userId, legacy
// tokens and workbench cs_ credentials are never interchangeable with them.
function createContentAppAuth(db, { now = Date.now, authSecret = process.env.AUTH_TOKEN_SECRET || '' } = {}) {
    function extract(event = {}, params = {}) {
        const header = Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
        if (header !== undefined) {
            if (typeof header !== 'string' || !/^Bearer\s+\S+$/i.test(header)) throw fail();
            return header.replace(/^Bearer\s+/i,'').trim();
        }
        return params.authToken || params.sessionToken;
    }
    function verifiedPayload(token) {
        if (typeof token !== 'string' || token.length > 4096 || !authSecret) throw fail();
        const parts = token.split('.');
        if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0])) throw fail();
        const expected = crypto.createHmac('sha256',authSecret).update(parts[0]).digest('base64url');
        const left = Buffer.from(parts[1]), right = Buffer.from(expected);
        if (left.length !== right.length || !crypto.timingSafeEqual(left,right)) throw fail();
        let payload;
        try { payload = JSON.parse(Buffer.from(parts[0],'base64url').toString()); } catch (_) { throw fail(); }
        if (payload.ver !== 2 || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 160 ||
            typeof payload.sid !== 'string' || !payload.sid || payload.sid.length > 160 ||
            !Number.isFinite(payload.exp) || payload.exp * 1000 <= now()) throw fail();
        return { userId:payload.sub, sourceAuthSessionId:payload.sid, sourceTokenExpiresAt:payload.exp * 1000 };
    }
    async function validateSource(source, storage = db, writeFence = false) {
        if (!source || typeof source.userId !== 'string' || !source.userId ||
            typeof source.sourceAuthSessionId !== 'string' || !source.sourceAuthSessionId ||
            !Number.isFinite(source.sourceTokenExpiresAt) || source.sourceTokenExpiresAt <= now()) throw fail();
        const sessionRef = storage.collection('auth_sessions').doc(source.sourceAuthSessionId);
        const userRef = storage.collection('users').doc(source.userId);
        const session = first(await sessionRef.get()), user = first(await userRef.get());
        const expiry = session ? new Date(session.expiresAt).getTime() : NaN;
        if (!session || session.revoked || session.userId !== source.userId || !Number.isFinite(expiry) || expiry <= now() || !activeUser(user)) throw fail();
        if (writeFence) {
            await sessionRef.update({ contentAuthorizationRevision:db.command.inc(1) });
            await userRef.update({ contentAuthorizationRevision:db.command.inc(1) });
        }
        return { ...source, user, sourceSessionExpiresAt:expiry };
    }
    async function authenticate(event, params) {
        const token = extract(event,params);
        if (!token) throw Object.assign(new Error('请先登录挥呗 App'),{code:'SESSION_REQUIRED'});
        return validateSource(verifiedPayload(token));
    }
    return { authenticate, validateSource };
}

module.exports = { createContentAppAuth, activeUser };
