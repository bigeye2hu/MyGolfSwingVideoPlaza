'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { createRequire } = require('module');
const { createPlazaTestDatabase } = require('../testSupport/plazaDatabase');

const plain = value => JSON.parse(JSON.stringify(value));

function loadMain(db) {
    const filename = `${__dirname}/index.js`;
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    const localRequire = name => name === '@cloudbase/node-sdk'
        ? { init: () => ({ database: () => db }) }
        : name === 'nodemailer'
            ? { createTransport: () => ({}) }
            : realRequire(name);
    vm.runInNewContext(
        fs.readFileSync(filename, 'utf8'),
        {
            require: localRequire,
            module,
            exports: module.exports,
            process: { env: { PLAZA_ADMIN_KEY: 'local-cat-admin' } },
            console: { log() {}, error() {}, warn() {} },
            Buffer,
            Date,
            URL,
            URLSearchParams,
        },
        { filename }
    );
    return async (action, params = {}) => plain(await module.exports.main({ action, ...params }));
}

function createCategoriesTestDb() {
    const db = createPlazaTestDatabase();
    const origCollection = db.collection.bind(db);
    db.collection = name => {
        const col = origCollection(name);
        const origWhere = col.where.bind(col);
        col.where = filter => {
            const q = origWhere(filter);
            q.field = () => q;
            q.update = async updates => {
                const { data } = await q.get();
                for (const row of data) {
                    await col.doc(row._id).update(updates);
                }
                return { updated: data.length };
            };
            return q;
        };
        return col;
    };
    return db;
}

test('getCategories deduplicates records sharing the same id', async () => {
    const db = createCategoriesTestDb();
    const api = loadMain(db);
    await db.collection('plaza_categories').doc('parent-doc').set({
        id: 'swing_analyse', name: '挥杆分析', parentId: '', sortOrder: 1,
    });
    await db.collection('plaza_categories').doc('slice-1').set({
        id: 'slice', name: 'slice右曲', parentId: 'swing_analyse', sortOrder: 1,
    });
    await db.collection('plaza_categories').doc('slice-2').set({
        id: 'slice', name: 'slice右曲', parentId: 'swing_analyse', sortOrder: 1,
    });
    await db.collection('plaza_categories').doc('chunk-1').set({
        id: 'Chunk', name: '打深打薄', parentId: 'swing_analyse', sortOrder: 2,
    });

    const result = await api('getCategories');
    assert.equal(result.success, true);
    assert.deepEqual(result.categories.map(c => c.id), ['swing_analyse', 'slice', 'Chunk']);
});

test('addCategory rejects duplicate category id', async () => {
    const db = createPlazaTestDatabase();
    const api = loadMain(db);
    await db.collection('plaza_categories').doc('parent-doc').set({
        id: 'swing_analyse', name: '挥杆分析', parentId: '', sortOrder: 1,
    });

    const first = await api('addCategory', {
        adminKey: 'local-cat-admin',
        id: 'slice',
        name: 'slice右曲',
        parentId: 'swing_analyse',
        sortOrder: 1,
    });
    assert.equal(first.success, true);

    const duplicate = await api('addCategory', {
        adminKey: 'local-cat-admin',
        id: ' slice ',
        name: 'slice右曲重复',
        parentId: 'swing_analyse',
        sortOrder: 2,
    });
    assert.equal(duplicate.success, false);
    assert.match(duplicate.error, /已存在/);

    const rows = (await db.collection('plaza_categories').where({ id: 'slice' }).get()).data;
    assert.equal(rows.length, 1);
});

test('getCategories scores by manual sortOrder and public video counts and respects ranking config', async () => {
    const db = createCategoriesTestDb();
    const api = loadMain(db);

    await db.collection('plaza_categories').doc('p1').set({ id: 'parent_a', name: 'A类', parentId: '', sortOrder: 1 });
    await db.collection('plaza_categories').doc('p2').set({ id: 'parent_b', name: 'B类', parentId: '', sortOrder: 10 });
    await db.collection('plaza_categories').doc('p3').set({ id: 'parent_c', name: 'C类隐藏', parentId: '', sortOrder: 1, hiddenInApp: true });
    await db.collection('plaza_categories').doc('p4').set({ id: 'parent_d', name: 'D类不参评', parentId: '', sortOrder: 1, excludeFromRanking: true });
    await db.collection('plaza_categories').doc('c1').set({ id: 'child_a1', name: 'A子1', parentId: 'parent_a', sortOrder: 2 });
    await db.collection('plaza_categories').doc('c2').set({ id: 'child_b1', name: 'B子1', parentId: 'parent_b', sortOrder: 10 });

    // parent_a has 1 public video; parent_b has 25 public videos; parent_c has 5; parent_d has 5; plus 1 deleted video
    await db.collection('plaza_videos').doc('va1').set({ categoryId: 'child_a1', parentCategoryId: 'parent_a', isAuthorized: true });
    for (let i = 0; i < 25; i++) {
        await db.collection('plaza_videos').doc(`vb${i}`).set({ categoryId: 'child_b1', parentCategoryId: 'parent_b', isAuthorized: true });
    }
    await db.collection('plaza_videos').doc('vdel').set({ categoryId: 'child_a1', parentCategoryId: 'parent_a', isAuthorized: true, deleted: true });
    await db.collection('plaza_videos').doc('vc1').set({ categoryId: 'parent_c', isAuthorized: true });
    await db.collection('plaza_videos').doc('vd1').set({ categoryId: 'parent_d', isAuthorized: true });

    // Save config: manualWeightPct = 30 (70% video count), topParentLimit = 1
    const saved = await api('setCategoryRankingConfig', {
        adminKey: 'local-cat-admin',
        manualWeightPct: 30,
        videoCountSaturation: 25,
        topParentLimit: 1,
        topSubcategoryLimit: 2,
        minVideoCount: 1,
        minScore: 0,
    });
    assert.equal(saved.success, true);
    assert.equal(saved.config.manualWeightPct, 30);
    assert.equal(saved.config.topParentLimit, 1);

    const res = await api('getCategories');
    assert.equal(res.success, true);
    assert.equal(res.rankingConfig.manualWeightPct, 30);

    const byId = Object.fromEntries(res.categories.map(c => [c.id, c]));
    assert.equal(byId.parent_a.videoCount, 1);
    assert.equal(byId.parent_b.videoCount, 25);
    assert.equal(byId.parent_b.displayRank, 1);
    assert.equal(byId.parent_b.inTopStrip, true);
    assert.equal(byId.parent_a.displayRank, 2);
    assert.equal(byId.parent_a.inTopStrip, false);
    assert.equal(byId.parent_c.displayRank, null);
    assert.equal(byId.parent_d.displayRank, null);
});

test('updateCategory toggles hiddenInApp and excludeFromRanking', async () => {
    const db = createCategoriesTestDb();
    const api = loadMain(db);

    await db.collection('plaza_categories').doc('p1').set({ id: 'parent_a', name: 'A类', parentId: '', sortOrder: 1 });
    const upd = await api('updateCategory', {
        adminKey: 'local-cat-admin',
        categoryId: 'parent_a',
        hiddenInApp: true,
        excludeFromRanking: true,
    });
    assert.equal(upd.success, true);

    const res = await api('getCategories');
    assert.equal(res.categories[0].hiddenInApp, true);
    assert.equal(res.categories[0].excludeFromRanking, true);
});
