function matches(row, filter) {
    if (filter.op === 'and') return filter.value.every(f => matches(row, f));
    if (filter.op === 'or') return filter.value.some(f => matches(row, f));
    return Object.entries(filter).every(([key, value]) => {
        const actual = key.split('.').reduce((v, part) => v?.[part], row);
        if (value?.op) {
            switch (value.op) {
            case 'elemMatch': return Array.isArray(actual) && actual.some(item => matches(item, value.value));
            case 'in': return value.value.includes(actual);
            case 'nin': return !value.value.includes(actual);
            case 'neq': return actual !== value.value;
            case 'lt': return actual < value.value;
            case 'gt': return actual > value.value;
            case 'lte': return actual <= value.value;
            case 'gte': return actual >= value.value;
            }
        }
        return actual instanceof Date && value instanceof Date ? +actual === +value : actual === value;
    });
}
function memoryDB() {
    let tables = new Map(), chain = Promise.resolve();
    const table = name => { if (!tables.has(name)) tables.set(name, new Map()); return tables.get(name); };
    const db = {
        command: Object.fromEntries(['pull', 'inc', 'in', 'nin', 'lt', 'gt', 'lte', 'gte', 'neq', 'and', 'or', 'elemMatch'].map(op => [op, value => ({ op, value })])),
        collection(name) {
            return {
                doc(id) { return {
                    async get() { return { data: table(name).has(id) ? [{ _id: id, ...structuredClone(table(name).get(id)) }] : [] }; },
                    async set(value) { if (db.failWriteCollection === name) throw new Error('write failed'); table(name).set(id, structuredClone(value)); },
                    async remove() { if (db.failWriteCollection === name) throw new Error('write failed'); return { deleted: Number(table(name).delete(id)) }; },
                    async update(value) {
                        if (db.failWriteCollection === name) throw new Error('write failed');
                        const old = table(name).get(id) || {};
                        for (const [key, next] of Object.entries(value)) {
                            const parts = key.split('.'); let target = old; for (const part of parts.slice(0, -1)) target = target[part] ||= {}; const field = parts.at(-1);
                            target[field] = next?.op === 'pull' ? (target[field] || []).filter(x => x !== next.value) : next?.op === 'inc' ? (target[field] || 0) + next.value : next;
                        }
                        table(name).set(id, old);
                    }
                }; },
                where(filter) {
                    const ordering = []; let count = Infinity;
                    const query = {
                        orderBy(key, direction) { ordering.push([key, direction]); return query; },
                        limit(value) { count = value; return query; },
                        async count() { return { total: [...table(name).values()].filter(row => matches(row, filter)).length }; },
                        async get() {
                            if (db.failQuery) throw new Error('network unavailable');
                            const data = [...table(name)].map(([id, value]) => ({ _id: id, ...structuredClone(value) }))
                                .filter(row => matches(row, filter));
                            data.sort((a, b) => {
                                for (const [key, direction] of ordering) {
                                    const n = a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0;
                                    if (n) return direction === 'desc' ? -n : n;
                                }
                                return 0;
                            });
                            return { data: data.slice(0, count) };
                        }
                    };
                    return query;
                }
            };
        },
        runTransaction(callback) {
            const run = chain.then(async () => {
                const before = structuredClone(tables);
                try { return await callback(db); }
                catch (error) { tables = before; throw error; }
            });
            chain = run.catch(() => {});
            return run;
        }
    };
    return db;
}

module.exports = { memoryDB };
