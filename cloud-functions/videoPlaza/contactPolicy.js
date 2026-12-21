// Kept byte-identical in videoPlaza: each CloudBase function deploys independently.
const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');

const first = result => Array.isArray(result && result.data) ? result.data[0] : result && result.data;
const failure = (code, message) => Object.assign(new Error(message), { code });

function createContactPolicy(db, { imRequest = requestIM } = {}) {
    async function authenticate(event, params = {}) {
        const headers = event && event.headers || {};
        const key = Object.keys(headers).find(key => key.toLowerCase() === 'authorization');
        const authorization = key ? String(headers[key]) : '';
        const token = /^Bearer\s+/i.test(authorization)
            ? authorization.replace(/^Bearer\s+/i, '').trim() : params.authToken;
        const secret = process.env.AUTH_TOKEN_SECRET;
        if (!token || !secret) return null;
        try {
            const parts = String(token).split('.');
            if (parts.length !== 2) return null;
            const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url');
            const actualBytes = Buffer.from(parts[1]);
            const expectedBytes = Buffer.from(expected);
            if (actualBytes.length !== expectedBytes.length ||
                !crypto.timingSafeEqual(actualBytes, expectedBytes)) return null;
            const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
            if (payload.ver !== 2 || !payload.sub || !payload.sid ||
                !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000) return null;
            const [sessionResult, userResult] = await Promise.all([
                db.collection('auth_sessions').doc(payload.sid).get(),
                db.collection('users').doc(payload.sub).get()
            ]);
            const session = first(sessionResult), user = first(userResult);
            if (!session || session.revoked || session.userId !== payload.sub ||
                !(new Date(session.expiresAt).getTime() > Date.now()) || !user ||
                ['merged', 'disabled', 'deleting', 'deleted'].includes(user.status)) return null;
            return { userId: payload.sub, user };
        } catch (_) { return null; }
    }

    async function allowedPeers(userId, peerIds) {
        const ids = [...new Set(peerIds.map(String).filter(id => id && id !== String(userId)))];
        const allowed = new Set();
        for (let offset = 0; offset < ids.length; offset += 100) {
            const response = await imRequest('black_list_check', {
                From_Account: String(userId), To_Account: ids.slice(offset, offset + 100),
                CheckType: 'BlackCheckResult_Type_Both'
            });
            if (!response || response.ActionStatus !== 'OK' || Number(response.ErrorCode) !== 0) {
                throw failure('CONTACT_CHECK_FAILED', '暂时无法确认屏蔽状态，请稍后重试');
            }
            const rows = response.BlackListCheckItem || [];
            for (const id of ids.slice(offset, offset + 100)) {
                const row = rows.find(row => String(row.To_Account) === id);
                if (!row || Number(row.ResultCode) !== 0) {
                    throw failure('CONTACT_CHECK_FAILED', '暂时无法确认屏蔽状态，请稍后重试');
                }
                if (row.Relation === 'BlackCheckResult_Type_NO') allowed.add(id);
            }
        }
        return allowed;
    }

    async function assertAllowed(userId, peerId) {
        if (!(await allowedPeers(userId, [peerId])).has(String(peerId))) {
            throw failure('CONTACT_BLOCKED', '对方或你已屏蔽此联系，无法继续发送');
        }
    }
    return { authenticate, allowedPeers, assertAllowed };
}

function requestIM(action, body) {
    const secret = process.env.IM_SECRET_KEY;
    if (!secret) return Promise.reject(failure('CONTACT_CHECK_FAILED', '暂时无法确认屏蔽状态，请稍后重试'));
    const appId = process.env.IM_SDK_APP_ID;
    if (!/^\d+$/.test(appId || '')) return Promise.reject(failure('CONTACT_CHECK_FAILED', '未配置即时通讯应用编号'));
    const admin = process.env.IM_ADMIN_USERID || 'administrator';
    const time = Math.floor(Date.now() / 1000), expiry = 300;
    const signed = `TLS.identifier:${admin}\nTLS.sdkappid:${appId}\nTLS.time:${time}\nTLS.expire:${expiry}\n`;
    const signature = zlib.deflateSync(Buffer.from(JSON.stringify({
        'TLS.ver': '2.0', 'TLS.identifier': admin, 'TLS.sdkappid': Number(appId),
        'TLS.expire': expiry, 'TLS.time': time,
        'TLS.sig': crypto.createHmac('sha256', secret).update(signed).digest('base64')
    }))).toString('base64').replace(/\+/g, '*').replace(/\//g, '-').replace(/=/g, '_');
    const query = new URLSearchParams({ sdkappid: appId, identifier: admin, usersig: signature,
        random: String(crypto.randomInt(0, 0xFFFFFFFF)), contenttype: 'json' });
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const request = https.request({ hostname: 'console.tim.qq.com',
            path: `/v4/sns/${action}?${query}`, method: 'POST', timeout: 5000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        }, response => {
            let data = '';
            response.on('data', chunk => { data += chunk; });
            response.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (_) { reject(failure('CONTACT_CHECK_FAILED', '屏蔽状态校验失败')); }
            });
        });
        request.on('timeout', () => request.destroy(failure('CONTACT_CHECK_FAILED', '屏蔽状态校验超时')));
        request.on('error', () => reject(failure('CONTACT_CHECK_FAILED', '暂时无法确认屏蔽状态')));
        request.end(payload);
    });
}

module.exports = { createContactPolicy };
