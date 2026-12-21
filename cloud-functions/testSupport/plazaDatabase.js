// Shared local QA adapter. Production always uses the CloudBase SDK.
const crypto = require('crypto');
const { memoryDB } = require('./memoryDatabase');

function createPlazaTestDatabase() {
    const db = memoryDB(), original = db.collection.bind(db);
    db.queries = [];
    db.collection = name => {
        const base = original(name), where = base.where;
        base.doc = ((doc) => id => {
            const ref = doc(id), get = ref.get, remove = ref.remove;
            ref.get = async () => { if (db.failReadCollection === name) throw new Error('read unavailable'); return get(); };
            ref.remove = async () => {
                if (db.failRemoveDocument?.collection === name && db.failRemoveDocument.id === id) {
                    if (db.failRemoveDocument.returnCode) return { code: 'DATABASE_REQUEST_FAILED' };
                    throw new Error('remove unavailable');
                }
                return remove();
            };
            return ref;
        })(base.doc);
        base.where = filter => {
            const query = where(filter), get = query.get, limit = query.limit;
            let offset = 0, count = Infinity;
            query.limit = value => { count = value; return query; };
            query.skip = value => { offset = value; return query; };
            query.get = async () => {
                db.queries.push({ name, filter });
                if (db.failReadCollection === name) throw new Error('read unavailable');
                limit(offset + count);
                const result = await get();
                return { ...result, data: result.data.slice(offset) };
            };
            return query;
        };
        base.limit = value => base.where({}).limit(value);
        base.orderBy = (key, direction) => base.where({}).orderBy(key, direction);
        base.add = async value => { const id = crypto.randomUUID(); await base.doc(id).set(value); return { id }; };
        return base;
    };
    return db;
}

module.exports = { createPlazaTestDatabase };
