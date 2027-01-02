import { test } from 'node:test';
import assert from 'node:assert/strict';

let store = {};
const calls = [];
let mockHandler = null;

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return structuredClone(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) {
          if (store[k] !== undefined) out[k] = structuredClone(store[k]);
        }
        return out;
      },
      async set(obj) {
        Object.assign(store, structuredClone(obj));
      },
      async remove(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
      }
    }
  }
};

globalThis.fetch = async (url, opts = {}) => {
  calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || null, headers: opts.headers || {} });
  return await mockHandler(String(url), opts);
};

const {
  fetchSharedContentLibrary,
  supabaseUpdateUserStats,
  supabaseListUsers,
  recordAccountDiffTombstones,
  pushLocalChangesToSupabase,
  hydrateLocalFromSupabase,
  supabaseResetUserAccountCounts,
  syncLocalTelemetryToSupabase,
  mergeAccountLists,
  supabaseFetchAllPaged,
  sanitizeWorkspacePayload,
  supabaseRenameUser,
  normalizeSupabaseRole,
  stripRoleNoteTag,
  supabaseCreateUser,
  supabaseUpdateRole,
  supabaseLogin,
  supabaseCheckLicense,
  supabaseListShareableWebappUsers,
  supabaseListContactShares,
  supabaseSaveContactShare
} = await import('../supabase.js');

test('fetchSharedContentLibrary uses metadata check and avoids re-downloading payload when unchanged', async () => {
  store = {};
  calls.length = 0;

  mockHandler = async (url) => {
    if (url.includes('select=payload')) {
      return new Response(JSON.stringify([{
        payload: [{ id: 'p1', content: 'Hello world sample post' }],
        item_count: 1,
        updated_at: '2026-12-04T01:00:00.000Z'
      }]), { status: 200 });
    }
    return new Response(JSON.stringify([{
      item_count: 1,
      updated_at: '2026-12-04T01:00:00.000Z'
    }]), { status: 200 });
  };

  // First call: downloads payload once and stores metadata
  const first = await fetchSharedContentLibrary();
  assert.equal(first.length, 1);
  assert.equal(calls.some(c => c.url.includes('select=payload')), true);

  // Second call: checks metadata only, does NOT download payload again
  calls.length = 0;
  const second = await fetchSharedContentLibrary();
  assert.equal(second.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.includes('select=updated_at,item_count'), true);
  assert.equal(calls[0].url.includes('select=payload'), false);
});

test('supabaseUpdateUserStats stops sending acc_nuoi_count after first 42703 missing column error', async () => {
  store = {};
  calls.length = 0;

  mockHandler = async (url, opts) => {
    if ((opts.method || 'GET') === 'PATCH') {
      const parsed = JSON.parse(opts.body || '{}');
      if ('acc_nuoi_count' in parsed) {
        return new Response(JSON.stringify({ code: '42703', message: 'column ntd_users.acc_nuoi_count does not exist' }), { status: 400 });
      }
      return new Response(JSON.stringify([]), { status: 204 });
    }
    return new Response('[]', { status: 200 });
  };

  const r1 = await supabaseUpdateUserStats('demo_user', {
    forceOverwrite: true,
    fb_count: 5,
    acc_nuoi_count: 2,
    fanpage_count: 1
  });
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 2); // 1st fails 42703, 2nd retries without acc_nuoi_count

  // Next call should send ONLY 1 PATCH without acc_nuoi_count
  calls.length = 0;
  const r2 = await supabaseUpdateUserStats('demo_user', {
    forceOverwrite: true,
    fb_count: 6,
    acc_nuoi_count: 3,
    fanpage_count: 1
  });
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 1);
  assert.equal('acc_nuoi_count' in JSON.parse(calls[0].body), false);
});

test('supabaseListUsers resolves dng_ alias dailyTelemetry when exact key is absent', async () => {
  store = {};
  const todayIso = new Date().toISOString();
  const vnToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  mockHandler = async (url) => {
    if (url.includes('ntd_users?select=')) {
      return new Response(JSON.stringify([{
        username: 'dng_tulva4',
        password: 'x',
        role: 'member',
        expiry_date: '2030-01-01',
        status: 'active',
        last_login: todayIso,
        today_posts: 0,
        today_group_scans: 0,
        today_maps_scans: 0
      }]), { status: 200 });
    }
    if (url.includes('ntd_workspaces?')) {
      return new Response(JSON.stringify([{
        owner_username: 'tulva4',
        data_key: 'dailyTelemetry',
        payload: {
          date: vnToday,
          devices: {
            ext_abc: { posts: 4, groupScans: 2, mapsScans: 15 }
          }
        }
      }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  const list = await supabaseListUsers();
  assert.equal(list.length, 1);
  assert.equal(list[0].todayPosts, 4);
  assert.equal(list[0].todayGroupScans, 2);
  assert.equal(list[0].todayMapsScans, 15);
});

test('supabaseListUsers falls back to dailyPostStats and today_posts when dailyTelemetry is zero without adminOverride', async () => {
  store = {};
  const todayIso = new Date().toISOString();
  const vnToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  mockHandler = async (url) => {
    if (url.includes('ntd_users?select=')) {
      return new Response(JSON.stringify([{
        username: 'dng_user_a',
        password: 'x',
        role: 'member',
        expiry_date: '2030-01-01',
        status: 'active',
        last_login: todayIso,
        today_posts: 18,
        today_group_scans: 3,
        today_maps_scans: 9
      }]), { status: 200 });
    }
    if (url.includes('ntd_workspaces?')) {
      return new Response(JSON.stringify([
        {
          owner_username: 'dng_user_a',
          data_key: 'dailyTelemetry',
          payload: {
            date: vnToday,
            devices: { web_1: { posts: 0, groupScans: 0, mapsScans: 0 } }
          }
        },
        {
          owner_username: 'dng_user_a',
          data_key: 'dailyPostStats',
          payload: {
            acc_1: { date: vnToday, count: 25 },
            acc_2: { date: '2026-01-01', count: 99 }
          }
        }
      ]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  const list = await supabaseListUsers();
  assert.equal(list.length, 1);
  assert.equal(list[0].todayPosts, 25);
  assert.equal(list[0].todayGroupScans, 3);
  assert.equal(list[0].todayMapsScans, 9);
});

test('select=* schema detection avoids any 400 PATCH for acc_nuoi_count and re-enables once column exists', async () => {
  store = {};
  calls.length = 0;
  let hasColOnServer = false;

  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_users?select=')) {
      const row = {
        username: 'dng_user_b',
        password: 'x',
        role: 'member',
        expiry_date: '2030-01-01',
        status: 'active',
        last_login: new Date().toISOString(),
        today_posts: 0,
        today_group_scans: 0,
        today_maps_scans: 0
      };
      if (hasColOnServer) row.acc_nuoi_count = 0;
      return new Response(JSON.stringify([row]), { status: 200 });
    }
    if (method === 'GET' && url.includes('ntd_workspaces?')) {
      return new Response('[]', { status: 200 });
    }
    if (method === 'PATCH') {
      const parsed = JSON.parse(opts.body || '{}');
      if (!hasColOnServer && 'acc_nuoi_count' in parsed) {
        return new Response(JSON.stringify({ code: '42703', message: 'column ntd_users.acc_nuoi_count does not exist' }), { status: 400 });
      }
      return new Response(JSON.stringify([]), { status: 204 });
    }
    return new Response('[]', { status: 200 });
  };

  await supabaseListUsers();
  calls.length = 0;
  const rNoCol = await supabaseUpdateUserStats('dng_user_b', {
    forceOverwrite: true,
    fb_count: 5,
    acc_nuoi_count: 2,
    fanpage_count: 1
  });
  assert.equal(rNoCol.ok, true);
  assert.equal(calls.length, 1);
  assert.equal('acc_nuoi_count' in JSON.parse(calls[0].body), false);

  // Simulate admin running ALTER TABLE to add acc_nuoi_count
  hasColOnServer = true;
  await supabaseListUsers();
  calls.length = 0;
  const rWithCol = await supabaseUpdateUserStats('dng_user_b', {
    forceOverwrite: true,
    fb_count: 6,
    acc_nuoi_count: 3,
    fanpage_count: 1
  });
  assert.equal(rWithCol.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].body).acc_nuoi_count, 3);
});

test('deleted accounts record tombstones and are not resurrected by push or multi-device hydrate', async () => {
  const accKeep = { id: 'id_keep', type: 'personal', name: 'Nick Giữ Lại', fbId: '1000111' };
  const accDel1 = { id: 'id_del_1', type: 'personal', name: 'Vân Anh', fbId: '0775652187' };
  const accDel2 = { id: 'id_del_2', type: 'personal', name: 'Hoàng Quân', fbId: '61596546429286' };

  store = {
    accounts: [accKeep]
  };
  calls.length = 0;

  const { deletedAccounts } = await recordAccountDiffTombstones([accKeep, accDel1, accDel2], [accKeep]);
  assert.ok(deletedAccounts.id_id_del_1 > 0);
  assert.ok(deletedAccounts.fb_0775652187 > 0);
  assert.ok(deletedAccounts.fb_61596546429286 > 0);

  let cloudAccounts = [accKeep, accDel1, accDel2];
  let cloudTombstones = {};

  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_workspaces?')) {
      const rows = [];
      if (!url.includes('data_key=eq.deletedAccounts')) {
        rows.push({ data_key: 'accounts', payload: structuredClone(cloudAccounts), item_count: cloudAccounts.length, updated_at: new Date().toISOString() });
      }
      if (Object.keys(cloudTombstones).length > 0) {
        rows.push({ data_key: 'deletedAccounts', payload: structuredClone(cloudTombstones), item_count: Object.keys(cloudTombstones).length, updated_at: new Date().toISOString() });
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'POST' && url.includes('ntd_workspaces?')) {
      const bodyRows = JSON.parse(opts.body || '[]');
      for (const row of bodyRows) {
        if (row.data_key === 'accounts') cloudAccounts = structuredClone(row.payload);
        if (row.data_key === 'deletedAccounts') cloudTombstones = structuredClone(row.payload);
      }
      return new Response('[]', { status: 201 });
    }
    return new Response('[]', { status: 200 });
  };

  // Even a push WITHOUT allowReduce must NOT merge deleted accounts back from stale Cloud!
  const pushRes = await pushLocalChangesToSupabase('dng_tulva4', ['accounts']);
  assert.equal(pushRes.ok, true);
  assert.deepEqual(store.accounts.map(a => a.id), ['id_keep']);
  assert.deepEqual(cloudAccounts.map(a => a.id), ['id_keep']);

  // Device B still has stale local accounts including accDel1 & accDel2:
  // hydrateLocalFromSupabase must strip them using cloudTombstones!
  store = {
    accounts: [accKeep, accDel1, accDel2]
  };
  await hydrateLocalFromSupabase('dng_tulva4', { force: false });
  assert.deepEqual(store.accounts.map(a => a.id), ['id_keep']);

  // Re-adding an account explicitly clears its tombstone and persists cleanly
  const accReadded = { id: 'id_del_1_new', type: 'personal', name: 'Vân Anh Mới', fbId: '0775652187' };
  await recordAccountDiffTombstones(store.accounts, [...store.accounts, accReadded]);
  store.accounts.push(accReadded);
  await pushLocalChangesToSupabase('dng_tulva4', ['accounts', 'deletedAccounts'], { allowReduce: true });
  assert.equal(cloudAccounts.some(a => a.fbId === '0775652187'), true);
});

test('active Acc nuoi rate-limit isolation is preserved across stale local push and hydrate merges', async () => {
  const futureUntil = Date.now() + 2 * 24 * 60 * 60 * 1000;
  const isolatedAt = Date.now() - 60000;
  const remoteIsolatedAcc = {
    id: 'acc_rl_1',
    type: 'personal',
    name: 'Nick Bị Limit',
    fbId: '1000555666',
    accountGroup: 'Acc nuôi',
    previousAccountGroup: 'Đăng Bài',
    rateLimitRestricted: true,
    rateLimitRestrictedAt: isolatedAt,
    rateLimitRestrictedUntil: futureUntil,
    rateLimitReason: 'We limit how often you can post'
  };
  const staleLocalAcc = {
    id: 'acc_rl_1',
    type: 'personal',
    name: 'Nick Bị Limit',
    fbId: '1000555666',
    accountGroup: 'Đăng Bài',
    rateLimitRestricted: false
  };

  let cloudAccounts = [structuredClone(remoteIsolatedAcc)];
  store = {
    accounts: [structuredClone(staleLocalAcc)]
  };
  calls.length = 0;

  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_workspaces?')) {
      return new Response(JSON.stringify([
        { data_key: 'accounts', payload: structuredClone(cloudAccounts), item_count: cloudAccounts.length, updated_at: new Date().toISOString() }
      ]), { status: 200 });
    }
    if (method === 'POST' && url.includes('ntd_workspaces?')) {
      const bodyRows = JSON.parse(opts.body || '[]');
      for (const row of bodyRows) {
        if (row.data_key === 'accounts') cloudAccounts = structuredClone(row.payload);
      }
      return new Response('[]', { status: 201 });
    }
    return new Response('[]', { status: 200 });
  };

  // Equal-length stale local push (allowReduce: false) must NOT wipe remote Acc nuôi isolation
  const pushRes = await pushLocalChangesToSupabase('dng_tulva4', ['accounts']);
  assert.equal(pushRes.ok, true);
  assert.equal(cloudAccounts[0].accountGroup, 'Acc nuôi');
  assert.equal(cloudAccounts[0].rateLimitRestricted, true);
  assert.equal(store.accounts[0].accountGroup, 'Acc nuôi');

  // Stale local device hydrating from remote must also receive Acc nuôi isolation
  store = {
    accounts: [structuredClone(staleLocalAcc)]
  };
  await hydrateLocalFromSupabase('dng_tulva4', { force: false });
  assert.equal(store.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(store.accounts[0].rateLimitRestricted, true);
  assert.equal(store.accounts[0].previousAccountGroup, 'Đăng Bài');
});

test('supabaseResetUserAccountCounts preserves devices, adds subsequent posts after adminOverride, and skips override when overrideDailyStats=false', async () => {
  const vnToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  let serverTel = {
    date: vnToday,
    devices: {
      ext_1: { posts: 10, groupScans: 2, mapsScans: 5 }
    }
  };
  let serverDps = {
    acc_1: { date: vnToday, count: 10 }
  };
  let serverUserPosts = 10;

  store = {
    ntd_supabase_url: 'https://textwlxfxksdtnbzzzok.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE',
    machineId: '1',
    dailyPostStats: { acc_1: { date: vnToday, count: 10 } },
    dailyUserTelemetryLedger: {
      date: vnToday,
      posts: 0,
      syncedPosts: 0,
      groupScans: 0,
      syncedGroupScans: 0,
      mapsScans: 0,
      syncedMapsScans: 0
    }
  };

  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_workspaces?') && url.includes('owner_username=eq.')) {
      return new Response(JSON.stringify([
        { owner_username: 'dng_test', data_key: 'dailyTelemetry', payload: structuredClone(serverTel) },
        { owner_username: 'dng_test', data_key: 'dailyPostStats', payload: structuredClone(serverDps) }
      ]), { status: 200 });
    }
    if (method === 'GET' && url.includes('ntd_workspaces?')) {
      return new Response(JSON.stringify([
        { owner_username: 'dng_test', data_key: 'dailyTelemetry', payload: structuredClone(serverTel) },
        { owner_username: 'dng_test', data_key: 'dailyPostStats', payload: structuredClone(serverDps) }
      ]), { status: 200 });
    }
    if (method === 'POST' && url.includes('ntd_workspaces?')) {
      const rows = JSON.parse(opts.body || '[]');
      for (const r of rows) {
        if (r.data_key === 'dailyTelemetry') serverTel = structuredClone(r.payload);
      }
      return new Response('[]', { status: 201 });
    }
    if (method === 'GET' && url.includes('ntd_users?select=*')) {
      return new Response(JSON.stringify([{
        username: 'dng_test',
        password: 'x',
        role: 'member',
        expiry_date: '2030-01-01',
        status: 'active',
        last_login: new Date().toISOString(),
        today_posts: serverUserPosts,
        today_group_scans: 2,
        today_maps_scans: 5
      }]), { status: 200 });
    }
    if (method === 'GET' && url.includes('ntd_users?')) {
      return new Response(JSON.stringify([{
        username: 'dng_test',
        last_login: new Date().toISOString(),
        today_posts: serverUserPosts,
        today_group_scans: 2,
        today_maps_scans: 5
      }]), { status: 200 });
    }
    if (method === 'PATCH' && url.includes('ntd_users?')) {
      const body = JSON.parse(opts.body || '{}');
      if (body.today_posts !== undefined) serverUserPosts = body.today_posts;
      return new Response(JSON.stringify([{ username: 'dng_test', today_posts: serverUserPosts }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  // 1. Editing only FB/Page counts (overrideDailyStats: false) must NOT set adminOverride
  await supabaseResetUserAccountCounts('dng_test', 20, 3, false, { acc_nuoi_count: 1, overrideDailyStats: false });
  assert.equal(serverTel.adminOverride, undefined);
  assert.equal(serverTel.devices.ext_1.posts, 10);

  // 2. Explicit adminOverride sets baselineSumP=10; new device post afterwards (+1) adds on top
  await supabaseResetUserAccountCounts('dng_test', 20, 3, false, { today_posts: 2, today_group_scans: 2, today_maps_scans: 5, overrideDailyStats: true });
  assert.equal(serverTel.adminOverride.posts, 2);
  assert.equal(serverTel.adminOverride.baselineSumP, 10);
  assert.equal(serverTel.devices.ext_1.posts, 10);

  // Simulate device ext_1 posting 3 more posts after reinstall (ledger restarted at 3, delta=3)
  store.dailyUserTelemetryLedger.posts = 3;
  store.dailyUserTelemetryLedger.syncedPosts = 0;
  await syncLocalTelemetryToSupabase('dng_test', { skipAccountCountsIfEmpty: true });
  assert.equal(serverTel.devices.ext_1.posts, 13);
  const usersAfter = await supabaseListUsers();
  assert.equal(usersAfter[0].todayPosts, 5); // 2 (override) + (13 - 10) = 5
});

test('mergeAccountLists preserves messengerPin across local and remote account merges', () => {
  const mergedFromRemote = mergeAccountLists(
    [{ id: 'a1', name: 'Nick 1', cookies: 'c_user=1; xs=a', lastCookieSync: 2000 }],
    [{ id: 'a1', name: 'Nick 1', cookies: 'c_user=1; xs=a', messengerPin: '123456', lastCookieSync: 1000 }]
  );
  assert.equal(mergedFromRemote[0].messengerPin, '123456');

  const mergedFromLocal = mergeAccountLists(
    [{ id: 'a2', name: 'Nick 2', cookies: 'c_user=2; xs=b', messengerPin: '654321', lastCookieSync: 1000 }],
    [{ id: 'a2', name: 'Nick 2', cookies: 'c_user=2; xs=b', lastCookieSync: 2000 }]
  );
  assert.equal(mergedFromLocal[0].messengerPin, '654321');

  // Explicit proxy deletion with newer proxyUpdatedAt must NOT resurrect old proxy
  const deletedProxy = mergeAccountLists(
    [{ id: 'a3', name: 'Nick 3', cookies: 'c_user=3; xs=c', proxy: null, proxyUpdatedAt: 5000 }],
    [{ id: 'a3', name: 'Nick 3', cookies: 'c_user=3; xs=c', proxy: '160.250.59.145:30146:u1:p1', proxyUpdatedAt: 1000 }]
  );
  assert.equal(deletedProxy[0].proxy, '');
  assert.equal(deletedProxy[0].proxyUpdatedAt, 5000);

  // Explicit proxy deletion against legacy remote record (no proxyUpdatedAt) also wins
  const deletedAgainstLegacy = mergeAccountLists(
    [{ id: 'a4', name: 'Nick 4', cookies: 'c_user=4; xs=d', proxy: null, proxyUpdatedAt: 5000 }],
    [{ id: 'a4', name: 'Nick 4', cookies: 'c_user=4; xs=d', proxy: '160.250.59.145:30146:u1:p1' }]
  );
  assert.equal(deletedAgainstLegacy[0].proxy, '');

  // Newer remote proxy addition/replacement wins over older local proxy
  const updatedRemoteProxy = mergeAccountLists(
    [{ id: 'a5', name: 'Nick 5', cookies: 'c_user=5; xs=e', proxy: '1.1.1.1:8080', proxyUpdatedAt: 2000 }],
    [{ id: 'a5', name: 'Nick 5', cookies: 'c_user=5; xs=e', proxy: '2.2.2.2:9090:u:p', proxyUpdatedAt: 6000 }]
  );
  assert.equal(updatedRemoteProxy[0].proxy, '2.2.2.2:9090:u:p');
  assert.equal(updatedRemoteProxy[0].proxyUpdatedAt, 6000);

  // Remote proxy deletion syncs to another device with older proxyUpdatedAt
  const remoteDeletedProxy = mergeAccountLists(
    [{ id: 'a6', name: 'Nick 6', cookies: 'c_user=6; xs=f', proxy: '1.1.1.1:8080', proxyUpdatedAt: 2000 }],
    [{ id: 'a6', name: 'Nick 6', cookies: 'c_user=6; xs=f', proxy: '', proxyUpdatedAt: 7000 }]
  );
  assert.equal(remoteDeletedProxy[0].proxy, '');
  assert.equal(remoteDeletedProxy[0].proxyUpdatedAt, 7000);

  // Regression (dng_kieumtt): 2 distinct personal accounts with different fbId that collided on same id
  // MUST both be preserved and healed to have distinct unique IDs; fanpage sharing email with personal never collides
  const healed = mergeAccountLists(
    [
      { id: '315a19e9-dup', type: 'personal', name: 'Đan Khánh', fbId: '61596814835093', email: 'tumytcdt@gmail.com' },
      { id: 'fp-1', type: 'fanpage', name: 'Wifi Toàn Quốc', fbId: '61596763005210', pageId: '61596763005210', email: '0706278499' }
    ],
    [
      { id: '315a19e9-dup', type: 'personal', name: 'Mai Thanh (proxy 2)', fbId: '61597112512234', email: 'thanhthanhtcdtdng@gmail.com' },
      { id: 'acc-p1', type: 'personal', name: 'Quỳnh Nga', fbId: '61596106208926', email: '0706278499' }
    ]
  );
  assert.equal(healed.length, 4, 'All 4 distinct accounts must be preserved');
  const maiThanh = healed.find(a => a.fbId === '61597112512234');
  const danKhanh = healed.find(a => a.fbId === '61596814835093');
  assert.ok(maiThanh && danKhanh, 'Both Mai Thanh and Dan Khanh must survive merge');
  assert.notEqual(maiThanh.id, danKhanh.id, 'Colliding IDs between different fbIds must be auto-healed to distinct UUIDs');
});

test('parseProxyString & normalizeProxyString handle passwords with @, bare scheme prefixes, socks5h, and whitespace', async () => {
  const { parseProxyString, normalizeProxyString } = await import('../core.js');
  // Password containing '@'
  const pAt = parseProxyString('160.250.59.145:30146:user1:Pass@123');
  assert.equal(pAt?.host, '160.250.59.145');
  assert.equal(pAt?.port, 30146);
  assert.equal(pAt?.username, 'user1');
  assert.equal(pAt?.password, 'Pass@123');
  assert.equal(normalizeProxyString('160.250.59.145:30146:user1:Pass@123'), '160.250.59.145:30146:user1:Pass@123');

  // Email username in host:port:user:pass
  const pMail = parseProxyString('160.250.59.145:30146:abc@mail.com:secret');
  assert.equal(pMail?.host, '160.250.59.145');
  assert.equal(pMail?.port, 30146);
  assert.equal(pMail?.username, 'abc@mail.com');
  assert.equal(pMail?.password, 'secret');

  // Bare scheme prefix without // (common VN proxy shops) & socks5h
  assert.equal(normalizeProxyString('http:103.10.20.30:8080:u:p'), '103.10.20.30:8080:u:p');
  assert.equal(normalizeProxyString('socks5:103.10.20.30:1080:u:p'), 'socks5://103.10.20.30:1080:u:p');
  assert.equal(normalizeProxyString('socks5h://103.10.20.30:1080:u:p'), 'socks5://103.10.20.30:1080:u:p');

  // Space/tab separated from spreadsheet
  assert.equal(normalizeProxyString('103.10.20.30\t8080\tu1\tp1'), '103.10.20.30:8080:u1:p1');

  // Classic user:pass@host:port still works
  assert.equal(normalizeProxyString('http://u1:p1@103.10.20.30:8080'), '103.10.20.30:8080:u1:p1');
});

test('supabaseFetchAllPaged paginates past single-page limits cleanly', async () => {
  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };
  const pages = [[{ id: 1 }, { id: 2 }], [{ id: 3 }, { id: 4 }], [{ id: 5 }]];
  let pageCalls = 0;
  mockHandler = async (url) => {
    const idx = pageCalls++;
    assert.match(url, /limit=2&offset=/);
    return new Response(JSON.stringify(pages[idx] || []), { status: 200 });
  };
  const rows = await supabaseFetchAllPaged('zalo_accounts?select=*', { pageSize: 2, maxPages: 10 });
  assert.equal(pageCalls, 3);
  assert.deepEqual(rows.map(r => r.id), [1, 2, 3, 4, 5]);
});

test('sanitizeWorkspacePayload caps oversized history arrays and supabaseRenameUser cascades across Zalo/Devices', async () => {
  const bigPosted = Array.from({ length: 800 }, (_, i) => `g_${i}`);
  const cappedPosted = sanitizeWorkspacePayload('postedGroupHistory', bigPosted);
  assert.equal(cappedPosted.length, 600);
  assert.equal(cappedPosted[0], 'g_200');
  assert.equal(cappedPosted[599], 'g_799');

  const bigWarmup = Array.from({ length: 300 }, (_, i) => ({ id: i }));
  const cappedWarmup = sanitizeWorkspacePayload('warmupReports', bigWarmup);
  assert.equal(cappedWarmup.length, 200);
  assert.equal(cappedWarmup[0].id, 0);

  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };
  const patchedEndpoints = [];
  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_users?username=eq.new_user')) {
      return new Response('[]', { status: 200 });
    }
    if (method === 'PATCH') {
      patchedEndpoints.push(url);
      return new Response('[]', { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  const res = await supabaseRenameUser('old_user', 'new_user');
  assert.equal(res.ok, true);
  for (const table of ['ntd_users', 'ntd_workspaces', 'ntd_scanned_phones', 'ntd_scanned_groups', 'ntd_devices', 'ntd_remote_tasks', 'zalo_accounts', 'zalo_sim_cards', 'zalo_employee_groups']) {
    assert.ok(patchedEndpoints.some(u => u.includes(`/${table}?`)), `Expected rename cascade on ${table}`);
  }
});

test('normalizeSupabaseRole, supabaseCreateUser, and supabaseUpdateRole support intern role cleanly', async () => {
  assert.equal(normalizeSupabaseRole('intern'), 'intern');
  assert.equal(normalizeSupabaseRole('Thực tập sinh'), 'intern');
  assert.equal(normalizeSupabaseRole('ADMIN'), 'admin');
  assert.equal(normalizeSupabaseRole('unknown'), 'member');

  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };
  let lastPostBody = null;
  let lastPatchBody = null;
  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'POST' && url.includes('ntd_users')) {
      lastPostBody = JSON.parse(opts.body);
      return new Response(JSON.stringify([lastPostBody]), { status: 201 });
    }
    if (method === 'PATCH' && url.includes('ntd_users')) {
      lastPatchBody = JSON.parse(opts.body);
      return new Response(JSON.stringify([lastPatchBody]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  await supabaseCreateUser({ username: 'tts_an', password: '123', role: 'intern', expiryDate: '2027-01-01' });
  assert.equal(lastPostBody.role, 'intern');

  const upd = await supabaseUpdateRole('tts_an', 'intern');
  assert.equal(upd.role, 'intern');
  assert.equal(lastPatchBody.role, 'intern');
});

test('supabaseCreateUser and supabaseUpdateRole fall back cleanly on 23514 ntd_users_role_check and preserve intern role across reads', async () => {
  assert.equal(normalizeSupabaseRole('member', 'Ghi chú [Role: intern]'), 'intern');
  assert.equal(normalizeSupabaseRole('admin', 'Ghi chú [Role: intern]'), 'admin');
  assert.equal(stripRoleNoteTag('TTS mới [Role: intern]'), 'TTS mới');

  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };

  let createdRow = null;
  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'POST' && url.includes('ntd_users')) {
      const body = JSON.parse(opts.body);
      if (body.role === 'intern') {
        return new Response(JSON.stringify({
          code: '23514',
          message: 'new row for relation "ntd_users" violates check constraint "ntd_users_role_check"'
        }), { status: 400 });
      }
      createdRow = { ...body, status: 'active' };
      return new Response(JSON.stringify([createdRow]), { status: 201 });
    }
    if (method === 'GET' && url.includes('ntd_users') && url.includes('select=note')) {
      return new Response(JSON.stringify([{ note: createdRow?.note || '' }]), { status: 200 });
    }
    if (method === 'GET' && url.includes('ntd_users')) {
      return new Response(JSON.stringify(createdRow ? [createdRow] : []), { status: 200 });
    }
    if (method === 'PATCH' && url.includes('ntd_users')) {
      const body = JSON.parse(opts.body);
      if (body.role === 'intern') {
        return new Response(JSON.stringify({
          code: '23514',
          message: 'new row for relation "ntd_users" violates check constraint "ntd_users_role_check"'
        }), { status: 400 });
      }
      createdRow = { ...createdRow, ...body };
      return new Response(JSON.stringify([createdRow]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  const createRes = await supabaseCreateUser({
    username: 'thuctapsinhbb7_1',
    password: 'ABC.12345',
    role: 'intern',
    expiryDate: '2027-01-16',
    note: 'TTS tuần 1'
  });
  assert.equal(createRes.ok, true);
  assert.equal(createRes.role, 'intern');
  assert.equal(createRes.usedRoleFallback, true);
  assert.equal(createdRow.role, 'member');
  assert.equal(createdRow.note, 'TTS tuần 1 [Role: intern]');

  const list = await supabaseListUsers();
  assert.equal(list.length, 1);
  assert.equal(list[0].role, 'intern');
  assert.equal(list[0].note, 'TTS tuần 1');

  const loginRes = await supabaseLogin('thuctapsinhbb7_1', 'ABC.12345', '');
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.data.role, 'intern');
  assert.equal(loginRes.data.note, 'TTS tuần 1');

  const lic = await supabaseCheckLicense('thuctapsinhbb7_1', '');
  assert.equal(lic.role, 'intern');

  const toMember = await supabaseUpdateRole('thuctapsinhbb7_1', 'member');
  assert.equal(toMember.role, 'member');
  assert.equal(createdRow.note, 'TTS tuần 1');

  const backToIntern = await supabaseUpdateRole('thuctapsinhbb7_1', 'intern');
  assert.equal(backToIntern.role, 'intern');
  assert.equal(backToIntern.usedRoleFallback, true);
  assert.equal(createdRow.note, 'TTS tuần 1 [Role: intern]');
});

test('supabaseListShareableWebappUsers, supabaseSaveContactShare, and supabaseListContactShares work cleanly', async () => {
  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };

  let savedShareRow = null;
  let deleteCalled = false;
  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('ntd_users?select=username,role,status,note')) {
      return new Response(JSON.stringify([
        { username: 'dng_hoangdtm3', role: 'member', status: 'active', note: 'Hoàng' },
        { username: 'thuctapsinhbb7_1', role: 'member', status: 'active', note: 'TTS [Role: intern]' },
        { username: 'locked_acc', role: 'member', status: 'locked', note: 'Đã khóa' }
      ]), { status: 200 });
    }
    if (method === 'POST' && url.includes('ntd_workspaces')) {
      savedShareRow = JSON.parse(opts.body);
      return new Response(JSON.stringify([savedShareRow]), { status: 201 });
    }
    if (method === 'GET' && url.includes('ntd_workspaces') && url.includes('__global_contact_share__')) {
      return new Response(JSON.stringify(savedShareRow ? [savedShareRow] : []), { status: 200 });
    }
    if (method === 'DELETE' && url.includes('ntd_workspaces') && url.includes('__global_contact_share__')) {
      deleteCalled = true;
      savedShareRow = null;
      return new Response('[]', { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  const users = await supabaseListShareableWebappUsers();
  assert.deepEqual(users.map(u => u.username), ['dng_hoangdtm3', 'thuctapsinhbb7_1']);
  assert.equal(users[1].role, 'intern');
  assert.equal(users[1].note, 'TTS');

  const saved = await supabaseSaveContactShare({
    contactKey: 'batch-101',
    sharedWith: ['dng_hoangdtm3'],
    sharedBy: 'dng_linhpna',
    phone: '0905123456',
    name: 'Khách test'
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.share.sharedWith, ['dng_hoangdtm3']);

  const listed = await supabaseListContactShares();
  assert.deepEqual(listed['batch-101'].sharedWith, ['dng_hoangdtm3']);
  assert.equal(listed['batch-101'].sharedBy, 'dng_linhpna');

  const cleared = await supabaseSaveContactShare({
    contactKey: 'batch-101',
    sharedWith: [],
    sharedBy: 'dng_linhpna'
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.share, null);
  assert.equal(deleteCalled, true);
});

test('mergeAccountLists prevents resurrection of cleared groups, accountGroup, email, password, token, and respects Acc nuoi release', async () => {
  const { mergeAccountLists } = await import('../supabase.js');

  const remote = [{
    id: 'acc-res-1',
    fbId: '1000999888777',
    name: 'Nick Test',
    email: 'old@example.com',
    password: 'oldPassword123',
    token: 'EAAG_OLD_TOKEN',
    twoFactor: 'OLD2FAKEY12345678',
    messengerPin: '654321',
    proxy: '1.2.3.4:8080:u:p',
    groups: 'https://www.facebook.com/groups/g1/\nhttps://www.facebook.com/groups/g2/',
    accountGroup: 'Team A',
    emailUpdatedAt: 1000,
    passwordUpdatedAt: 1000,
    tokenUpdatedAt: 1000,
    groupsUpdatedAt: 1000,
    accountGroupUpdatedAt: 1000,
    proxyUpdatedAt: 1000,
    twoFactorUpdatedAt: 1000,
    messengerPinUpdatedAt: 1000
  }];

  const localCleared = [{
    id: 'acc-res-1',
    fbId: '1000999888777',
    name: 'Nick Test',
    email: '',
    password: '',
    token: null,
    twoFactor: null,
    messengerPin: null,
    proxy: null,
    groups: 'https://www.facebook.com/groups/g1/',
    accountGroup: '',
    emailUpdatedAt: 2000,
    passwordUpdatedAt: 2000,
    tokenUpdatedAt: 2000,
    groupsUpdatedAt: 2000,
    accountGroupUpdatedAt: 2000,
    proxyUpdatedAt: 2000,
    twoFactorUpdatedAt: 2000,
    messengerPinUpdatedAt: 2000
  }];

  const merged = mergeAccountLists(localCleared, remote, false);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].email, '');
  assert.equal(merged[0].password, '');
  assert.equal(merged[0].token, '');
  assert.equal(merged[0].twoFactor, '');
  assert.equal(merged[0].messengerPin, '');
  assert.equal(merged[0].proxy, '');
  assert.equal(merged[0].groups, 'https://www.facebook.com/groups/g1/');
  assert.equal(merged[0].accountGroup, '');

  // Also test clearing groups completely to empty string
  const localEmptyGroups = [{ ...localCleared[0], groups: '', groupsUpdatedAt: 3000 }];
  const mergedEmpty = mergeAccountLists(localEmptyGroups, remote, false);
  assert.equal(mergedEmpty[0].groups, '');

  // Test manually releasing from Acc nuoi to empty group ("Chưa phân nhóm")
  const remoteRateLimited = [{
    id: 'acc-rl-1',
    fbId: '1000777666555',
    accountGroup: 'Acc nuôi',
    previousAccountGroup: 'Team B',
    rateLimitRestricted: true,
    rateLimitRestrictedAt: 1000,
    rateLimitRestrictedUntil: Date.now() + 86400000
  }];
  const localReleasedToEmpty = [{
    id: 'acc-rl-1',
    fbId: '1000777666555',
    accountGroup: '',
    accountGroupUpdatedAt: 5000,
    rateLimitRestricted: false,
    rateLimitReleasedAt: 5000
  }];
  const mergedRl = mergeAccountLists(localReleasedToEmpty, remoteRateLimited, false);
  assert.equal(mergedRl[0].rateLimitRestricted, false);
  assert.equal(mergedRl[0].accountGroup, '');
});

test('mergeGroupCategoryLists and mergeAccountGroupsLists honor tombstones and updatedAt without resurrecting deleted items', async () => {
  const { mergeGroupCategoryLists, mergeAccountGroupsLists } = await import('../supabase.js');

  const localCats = [
    { id: 'cat-keep', name: 'Giữ lại', links: 'https://www.facebook.com/groups/g1/', updatedAt: 5000 }
  ];
  const remoteCats = [
    { id: 'cat-keep', name: 'Giữ lại', links: 'https://www.facebook.com/groups/g1/\nhttps://www.facebook.com/groups/old/', updatedAt: 1000 },
    { id: 'cat-del', name: 'Đã xóa', links: 'https://www.facebook.com/groups/del/', updatedAt: 1000 }
  ];
  const deletedCats = { 'cat-del': 4000 };

  const mergedCats = mergeGroupCategoryLists(localCats, remoteCats, deletedCats, false);
  assert.equal(mergedCats.length, 1);
  assert.equal(mergedCats[0].id, 'cat-keep');
  assert.equal(mergedCats[0].links, 'https://www.facebook.com/groups/g1/');

  // Account groups list tombstone
  const mergedGroups = mergeAccountGroupsLists(
    ['Team A'],
    ['Team A', 'Team Deleted'],
    { 'Team Deleted': 4000 },
    [{ id: 'a1', accountGroup: 'Team A' }]
  );
  assert.deepEqual(mergedGroups, ['Team A']);

  // Re-creating a previously deleted Account Group with newer updatedAt MUST survive stale tombstone & prune it
  const { pruneSupersededKeyTombstones, mergeDeletedKeyTimestampsMap } = await import('../supabase.js');
  const rawMergedDel = mergeDeletedKeyTimestampsMap({}, { 'Team Reborn': 1000 }, 5000);
  const updMap = { 'Team Reborn': 3000 };
  const { tombstones: prunedDel } = pruneSupersededKeyTombstones(rawMergedDel, updMap);
  assert.equal(prunedDel['Team Reborn'], undefined);
  const mergedReborn = mergeAccountGroupsLists(['Team Reborn'], [], rawMergedDel, [], updMap);
  assert.deepEqual(mergedReborn, ['Team Reborn']);
});

test('pushLocalChangesToSupabase merges remote category & account-group tombstones instead of overwriting them', async () => {
  const { pushLocalChangesToSupabase } = await import('../supabase.js');
  const nowTs = Date.now();
  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE',
    groupCategories: [{ id: 'cat-keep', name: 'Keep', links: 'https://www.facebook.com/groups/k/', updatedAt: nowTs }],
    deletedGroupCategories: { 'cat-dev-b': nowTs },
    accountGroupsList: ['Team Active'],
    deletedAccountGroups: { 'Team Del B': nowTs },
    accountGroupsUpdatedAt: { 'Team Active': nowTs }
  };

  let pushedPayloads = {};
  mockHandler = async (url, opts) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('data_key=eq.deletedGroupCategories')) {
      return new Response(JSON.stringify([{ data_key: 'deletedGroupCategories', payload: { 'cat-dev-a': nowTs - 5000 } }]), { status: 200 });
    }
    if (method === 'GET' && url.includes('data_key=in.(deletedAccountGroups,accountGroupsUpdatedAt)')) {
      return new Response(JSON.stringify([
        { data_key: 'deletedAccountGroups', payload: { 'Team Del A': nowTs - 5000, 'Team Active': nowTs - 5000 } },
        { data_key: 'accountGroupsUpdatedAt', payload: {} }
      ]), { status: 200 });
    }
    if (method === 'POST' && url.includes('ntd_workspaces')) {
      const rows = JSON.parse(opts.body);
      for (const r of rows) pushedPayloads[r.data_key] = r.payload;
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  await pushLocalChangesToSupabase('dev_b_user', ['groupCategories', 'accountGroupsList']);
  assert.ok(pushedPayloads.deletedGroupCategories['cat-dev-a'] > 0, 'Must preserve Device A category tombstone');
  assert.ok(pushedPayloads.deletedGroupCategories['cat-dev-b'] > 0, 'Must include Device B category tombstone');
  assert.ok(pushedPayloads.deletedAccountGroups['Team Del A'] > 0, 'Must preserve Device A account-group tombstone');
  assert.ok(pushedPayloads.deletedAccountGroups['Team Del B'] > 0, 'Must include Device B account-group tombstone');
  assert.equal(pushedPayloads.deletedAccountGroups['Team Active'], undefined, 'Superseded tombstone for re-created Team Active must be pruned');
  assert.deepEqual(pushedPayloads.accountGroupsList, ['Team Active']);
});

test('deduplicateAccountList and mergeAccountLists heal double-acc clones without over-merging genuinely distinct accounts', async () => {
  const { mergeAccountLists, deduplicateAccountList } = await import('../supabase.js');
  const now = Date.now();

  // 1. Same id + same email + changed fbId (single-device saveAccounts / multi-device sync) -> MUST merge to 1, NEVER clone!
  const localUpdated = [{
    id: 'a0e01b17-c577-4698-bcbc-b5e4494e6bc7',
    type: 'personal',
    name: 'Hoàng Thái',
    email: '0782779647',
    fbId: '61596741342742',
    cookies: 'c_user=61596741342742; xs=newer_xs',
    proxy: '163.223.7.10:44095:1004vl9d5d:1004vl9d5d',
    accountGroup: 'nhóm nuôi',
    lastCookieSync: now + 5000
  }];
  const remoteOld = [{
    id: 'a0e01b17-c577-4698-bcbc-b5e4494e6bc7',
    type: 'personal',
    name: 'Hoàng Thái',
    email: '0782779647',
    fbId: '61597133915009',
    cookies: 'c_user=61597133915009; xs=older_xs',
    proxy: '163.223.7.10:44095:1004vl9d5d:1004vl9d5d',
    accountGroup: 'Acc nuôi',
    rateLimitRestricted: true,
    rateLimitRestrictedAt: now,
    rateLimitRestrictedUntil: now + 2 * 86400000,
    lastCookieSync: now
  }];
  const mergedSameId = mergeAccountLists(localUpdated, remoteOld, false);
  assert.equal(mergedSameId.length, 1, 'Changed fbId on same id must NOT clone account');
  assert.equal(mergedSameId[0].fbId, '61596741342742', 'fbId must match newer winning cookies');
  assert.equal(mergedSameId[0].cookies, 'c_user=61596741342742; xs=newer_xs');
  assert.equal(mergedSameId[0].accountGroup, 'Acc nuôi', 'Active rate-limit isolation must be preserved');

  // 2. Existing multi-UUID clones (same email + same name, 3 different ids & fbIds) -> collapses to 1 clean account!
  const multiClones = [
    {
      id: '33b76166-1',
      type: 'personal',
      name: 'Hoàng Thái',
      email: '0782779647',
      fbId: '61597133915009',
      cookies: 'c_user=61597133915009; xs=old1',
      accountGroup: 'Acc nuôi',
      rateLimitRestricted: true,
      rateLimitRestrictedAt: now - 3600000,
      rateLimitRestrictedUntil: now + 2 * 86400000,
      lastCookieSync: now - 3600000
    },
    {
      id: 'fb546eb6-2',
      type: 'personal',
      name: 'Hoàng Thái',
      email: '0782779647',
      fbId: '61596741342742',
      cookies: '',
      accountGroup: 'nhóm nuôi',
      lastCookieSync: now - 1000
    },
    {
      id: '0022ee14-3',
      type: 'personal',
      name: 'Hoàng Thái',
      email: '0782779647',
      fbId: '61596338589239',
      cookies: 'c_user=61596338589239; xs=fresh3',
      accountGroup: '',
      lastCookieSync: now
    }
  ];
  const healed = deduplicateAccountList(multiClones);
  assert.equal(healed.length, 1, 'Multi-UUID clones with same email & name must collapse to 1');
  assert.equal(healed[0].fbId, '61596338589239', 'Must keep newest valid session fbId');
  assert.equal(healed[0].cookies, 'c_user=61596338589239; xs=fresh3');
  assert.equal(healed[0].rateLimitRestricted, true);

  // 3. Blank fbId + populated fbId sharing email (my tien case) -> collapses to 1 with populated fbId
  const blankAndPopulated = deduplicateAccountList([
    { id: 'mt-1', type: 'personal', name: 'my tien', email: 'mytien3702@gmail.com', fbId: '', cookies: '', lastCookieSync: 1000 },
    { id: 'mt-2', type: 'personal', name: 'my tien', email: 'mytien3702@gmail.com', fbId: '61595707334405', cookies: 'c_user=61595707334405; xs=ok', lastCookieSync: 2000 }
  ]);
  assert.equal(blankAndPopulated.length, 1);
  assert.equal(blankAndPopulated[0].fbId, '61595707334405');

  // 4. Numeric UID email prefers the record whose fbId matches the numeric UID email
  const uidClones = deduplicateAccountList([
    { id: 'lk-1', type: 'personal', name: 'Lư Khiêm', email: '61578964972374', fbId: '61579007519308', cookies: 'c_user=61579007519308; xs=wrong', lastCookieSync: 5000 },
    { id: 'lk-1', type: 'personal', name: 'Lư Khiêm', email: '61578964972374', fbId: '61578964972374', cookies: 'c_user=61578964972374; xs=real', lastCookieSync: 4000 }
  ]);
  assert.equal(uidClones.length, 1);
  assert.equal(uidClones[0].fbId, '61578964972374');
  assert.equal(uidClones[0].cookies, 'c_user=61578964972374; xs=real');

  // 5. NEGATIVE GUARD: Two distinct accounts sharing same phone but DIFFERENT id, fbId, AND custom names (dng_myltm case) MUST stay 2!
  const distinctSamePhone = deduplicateAccountList([
    { id: '511909e9', type: 'personal', name: 'LA BÔNG', email: '0706260364', fbId: '61596519725158', cookies: 'c_user=61596519725158; xs=a' },
    { id: 'c42e2193', type: 'personal', name: 'hoàng nhật', email: '0706260364', fbId: '61597014339766', cookies: 'c_user=61597014339766; xs=b' }
  ]);
  assert.equal(distinctSamePhone.length, 2, 'Distinct custom-named accounts with distinct fbIds must NOT be merged');

  // 6. NEGATIVE GUARD: Legacy UUID collision across 2 completely different accounts (dng_kieumtt case) MUST stay 2 with unique UUIDs!
  const distinctUuidCollision = mergeAccountLists(
    [{ id: '315a19e9-dup', type: 'personal', name: 'Đan Khánh', email: 'tumytcdt@gmail.com', fbId: '61596814835093', cookies: 'c_user=61596814835093; xs=a' }],
    [{ id: '315a19e9-dup', type: 'personal', name: 'Mai Thanh (proxy 2)', email: 'thanhthanhtcdtdng@gmail.com', fbId: '61597112512234', cookies: 'c_user=61597112512234; xs=b' }],
    false
  );
  assert.equal(distinctUuidCollision.length, 2, 'Distinct accounts colliding on UUID must both survive');
  assert.notEqual(distinctUuidCollision[0].id, distinctUuidCollision[1].id, 'Colliding UUIDs must be split into unique IDs');
});

test('mergeAccountLists & mergeIsolatedAccountsFromSource never revert manually assigned accountGroup back to old group the next day', async () => {
  const { mergeAccountLists } = await import('../supabase.js');
  const { mergeIsolatedAccountsFromSource } = await import('../core.js');
  const tOld = Date.now() - 3 * 86400000;
  const tIsolate = Date.now() - 2 * 86400000;
  const tManualAssign = Date.now() - 86400000;
  const tNextDay = Date.now();

  // Case 1: Next-day auto-relogin sets newer reloginResolvedAt on stale device carrying "Nhóm Cũ"
  // MUST NOT override user's newer manual assignment "Nhóm Mới"!
  const res1 = mergeAccountLists(
    [{
      id: 'grp-keep-1',
      fbId: '1000111222333',
      name: 'Nick 1',
      accountGroup: 'Nhóm Mới',
      accountGroupUpdatedAt: tManualAssign
    }],
    [{
      id: 'grp-keep-1',
      fbId: '1000111222333',
      name: 'Nick 1',
      accountGroup: 'Nhóm Cũ',
      accountGroupUpdatedAt: tOld,
      reloginRequired: false,
      reloginResolvedAt: tNextDay
    }],
    false
  );
  assert.equal(res1[0].accountGroup, 'Nhóm Mới', 'Newer reloginResolvedAt must NOT revert accountGroup back to Nhóm Cũ');

  // Case 2: User moved account to "Nhóm Mới" at tManualAssign (> tIsolate); stale offline device expires 3-day Acc nuôi next day
  // (rateLimitReleasedAt = tNextDay, accountGroup = "Nhóm Cũ", accountGroupUpdatedAt = tIsolate < tManualAssign)
  const res2 = mergeAccountLists(
    [{
      id: 'grp-keep-2',
      fbId: '1000111222444',
      name: 'Nick 2',
      accountGroup: 'Nhóm Mới',
      accountGroupUpdatedAt: tManualAssign,
      rateLimitReleasedAt: tManualAssign
    }],
    [{
      id: 'grp-keep-2',
      fbId: '1000111222444',
      name: 'Nick 2',
      accountGroup: 'Nhóm Cũ',
      accountGroupUpdatedAt: tIsolate,
      rateLimitRestricted: false,
      rateLimitReleasedAt: tNextDay
    }],
    false
  );
  assert.equal(res2[0].accountGroup, 'Nhóm Mới', 'Next-day stale Acc nuôi expiry must NOT revert Nhóm Mới back to Nhóm Cũ');

  // Case 3: User assigned "Nhóm Mới" at tManualAssign (> tIsolate) while stale device still has active Acc nuôi from tIsolate
  const res3 = mergeAccountLists(
    [{
      id: 'grp-keep-3',
      fbId: '1000111222555',
      name: 'Nick 3',
      accountGroup: 'Nhóm Mới',
      accountGroupUpdatedAt: tManualAssign
    }],
    [{
      id: 'grp-keep-3',
      fbId: '1000111222555',
      name: 'Nick 3',
      accountGroup: 'Acc nuôi',
      previousAccountGroup: 'Nhóm Cũ',
      rateLimitRestricted: true,
      rateLimitRestrictedAt: tIsolate,
      rateLimitRestrictedUntil: tNextDay + 86400000
    }],
    false
  );
  assert.equal(res3[0].accountGroup, 'Nhóm Mới', 'Manual assignment newer than rateLimitRestrictedAt must win over stale Acc nuôi');
  assert.equal(res3[0].rateLimitRestricted, false);

  // Case 4: core.js mergeIsolatedAccountsFromSource respects accountGroupUpdatedAt > srcRestrictedAt
  const isoRes = mergeIsolatedAccountsFromSource(
    [{ id: 'grp-keep-3', fbId: '1000111222555', accountGroup: 'Nhóm Mới', accountGroupUpdatedAt: tManualAssign }],
    [{ id: 'grp-keep-3', fbId: '1000111222555', accountGroup: 'Acc nuôi', previousAccountGroup: 'Nhóm Cũ', rateLimitRestricted: true, rateLimitRestrictedAt: tIsolate, rateLimitRestrictedUntil: tNextDay + 86400000 }],
    tNextDay
  );
  assert.equal(isoRes.changed, false);
  assert.equal(isoRes.accounts[0].accountGroup, 'Nhóm Mới');
});

test('supabaseLogin flags wrongPassword & userFound so license.js never falls back to Google Sheets "account does not exist"', async () => {
  const { supabaseLogin } = await import('../supabase.js');
  store = {
    ntd_supabase_url: 'https://example.supabase.co',
    ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
  };
  mockHandler = async (url) => {
    if (String(url).includes('ntd_users')) {
      return new Response(JSON.stringify([{
        username: 'dng_tulva4',
        password: 'RealPassword1',
        role: 'admin',
        status: 'active',
        expiry_date: '2027-02-08',
        machine_id: 'mid1'
      }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };
  const badPw = await supabaseLogin('dng_tulva4', 'WrongPass', 'mid1');
  assert.equal(badPw.ok, false);
  assert.equal(badPw.wrongPassword, true);
  assert.equal(badPw.userFound, true);
  assert.match(badPw.error, /Mật khẩu không chính xác/i);
});

test('accountGroup anti-revert v0.6.17: manual group beats expired isolation with higher timestamp, and accounts.js merges realtime events + hydrates cloud first', async () => {
  const fs = await import('node:fs');
  const tOld = 1798000000000;
  const tManual = tOld + 3600000;
  const tExpiredIso = tManual + 7200000;
  const tReleased = tExpiredIso + 86400000;

  // Even if remote has an expired isolation group ('Acc nuôi') whose accountGroupUpdatedAt was stale/higher,
  // once neither side is actively isolated, the non-isolation manual group ('Nhóm Mới') MUST win!
  const merged = mergeAccountLists(
    [{
      id: 'grp-v17-1',
      fbId: '1000999111222',
      name: 'Nick Test V17',
      accountGroup: 'Nhóm Mới',
      accountGroupUpdatedAt: tManual,
      rateLimitRestricted: false,
      rateLimitReleasedAt: tReleased
    }],
    [{
      id: 'grp-v17-1',
      fbId: '1000999111222',
      name: 'Nick Test V17',
      accountGroup: 'Acc nuôi',
      previousAccountGroup: 'Nhóm Cũ',
      accountGroupUpdatedAt: tExpiredIso,
      rateLimitRestricted: true,
      rateLimitRestrictedAt: tOld,
      rateLimitRestrictedUntil: tExpiredIso
    }],
    false
  );
  assert.equal(merged[0].accountGroup, 'Nhóm Mới', 'Non-isolation manual group must beat stale expired isolation record');
  assert.equal(merged[0].accountGroupUpdatedAt, tManual);

  // Verify accounts.js merges ACCOUNT_RATE_LIMIT_RESTRICTED / ACCOUNT_RELOGIN_REQUIRED (no raw overwrite) and hydrates cloud before Extension sync
  const accSrc = fs.readFileSync(new URL('../accounts.js', import.meta.url), 'utf8');
  assert.match(accSrc, /if \(m\?\.type === 'ACCOUNT_RATE_LIMIT_RESTRICTED' \|\| m\?\.type === 'ACCOUNT_RELOGIN_REQUIRED'\)/);
  assert.match(accSrc, /mergeAccountLists\(localAccs, m\.accounts, false\)/);
  const idxHydrate = accSrc.indexOf('const hRes = await hydrateLocalFromSupabase(username, { force: false })');
  const idxExtSync = accSrc.indexOf('const extUpdated = await syncExtensionRateLimitIntoLocal()');
  assert.ok(idxHydrate > 0 && idxExtSync > idxHydrate, 'accounts.js init must hydrate Cloud BEFORE syncExtensionRateLimitIntoLocal');
});
