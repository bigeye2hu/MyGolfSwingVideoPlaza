'use strict';

const {readFileSync} = require('node:fs');
const disabled = Object.freeze({VERSION: 'disabled', ENTRIES: Object.freeze(Object.create(null))});

// Only operators can provision the repair evidence. The request body cannot select a file or a cohort.
function loadCohort(file) {
    if (!file) return disabled;
    const {version, entries} = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof version !== 'string' || !version.trim() || !Array.isArray(entries)) throw Error('invalid cohort');
    const byId = Object.create(null), sources = new Set(), files = new Set();
    for (const row of entries) {
        if (!row || typeof row.videoId !== 'string' || !row.videoId.trim() || byId[row.videoId] ||
            typeof row.sourceId !== 'string' || !/^\d{5,40}$/.test(row.sourceId) || sources.has(row.sourceId) ||
            typeof row.oldVodFileId !== 'string' || !row.oldVodFileId || files.has(row.oldVodFileId) ||
            typeof row.oldVodURL !== 'string' || new URL(row.oldVodURL).protocol !== 'https:' ||
            !Number.isFinite(row.expectedDuration) || row.expectedDuration <= 0 || !Number.isSafeInteger(row.fileBytes) ||
            row.fileBytes <= 0 || !/^[a-f0-9]{64}$/.test(row.sha256 || '')) throw Error('invalid cohort member');
        byId[row.videoId] = Object.freeze(row);
        sources.add(row.sourceId);
        files.add(row.oldVodFileId);
    }
    return Object.freeze({VERSION: version, ENTRIES: Object.freeze(byId)});
}

try {
    module.exports = loadCohort(process.env.PLAZA_MEDIA_REPAIR_ALLOWLIST_FILE);
} catch {
    console.error('无法读取有效的历史修复名单，历史名单修复已停用');
    module.exports = disabled;
}
