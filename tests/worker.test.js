import { test } from 'node:test';
import assert from 'node:assert/strict';

const events = () => ({
  listeners: [],
  addListener(fn) {
    this.fn = fn;
    this.listeners.push(fn);
  },
  removeListener(fn) {
    this.listeners = this.listeners.filter(l => l !== fn);
    this.fn = this.listeners[this.listeners.length - 1];
  }
});

let data = {};
let tabId = 0;
const alarms = new Map();
let tabCreateCalls = [];
let tabRemoveCalls = [];
let tabSendCalls = [];
let windowUpdateCalls = [];
let setCookieCalls = [];

globalThis.__NTD_TEST_ENV__ = true;

const clone = v => (v === undefined ? undefined : structuredClone(v));

const storageGet = async keys => {
  if (keys == null) return clone(data);
  if (typeof keys === 'string') return { [keys]: clone(data[keys]) };
  if (Array.isArray(keys)) {
    const out = {};
    for (const k of keys) out[k] = clone(data[k]);
    return out;
  }
  const out = {};
  for (const [k, def] of Object.entries(keys)) {
    out[k] = data[k] !== undefined ? clone(data[k]) : def;
  }
  return out;
};

globalThis.chrome = {
  storage: {
    local: {
      get: storageGet,
      async set(x) {
        Object.assign(data, structuredClone(x));
      },
      async remove(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          delete data[k];
        }
      }
    },
    onChanged: events()
  },
  action: { onClicked: events() },
  cookies: {
    async getAll() {
      return [
        { name: 'c_user', value: '1000123456', domain: '.facebook.com' },
        { name: 'xs', value: 'valid_xs_cookie_value_123456', domain: '.facebook.com' }
      ];
    },
    async getAllCookieStores() {
      return [{ id: '0' }];
    },
    async set(details) {
      setCookieCalls.push(structuredClone(details));
      return { name: details?.name, value: details?.value };
    },
    async remove() {
      return {};
    },
    onChanged: events()
  },
  runtime: {
    id: 'test',
    onInstalled: events(),
    onStartup: events(),
    onConnect: events(),
    onMessage: events(),
    onMessageExternal: events(),
    getURL: x => 'chrome-extension://test/' + x,
    async sendMessage() {
      return { ok: true };
    }
  },
  tabs: {
    onUpdated: events(),
    onRemoved: events(),
    query(_q, cb) {
      if (typeof cb === 'function') cb([]);
      return Promise.resolve([]);
    },
    async create(props = {}) {
      tabCreateCalls.push(structuredClone(props));
      return { id: ++tabId, windowId: 1, url: props.url || 'https://facebook.com/groups/a', status: 'loading' };
    },
    async get(id) {
      return { id, status: 'complete', url: 'https://facebook.com/groups/a' };
    },
    async update(id, props = {}) {
      return { id, ...props };
    },
    async remove(id) {
      tabRemoveCalls.push(id);
    },
    async sendMessage(id, msg) {
      tabSendCalls.push({ id, msg: structuredClone(msg) });
      return { ok: true, started: true };
    }
  },
  scripting: { async executeScript() { return [{ result: null }]; } },
  alarms: {
    onAlarm: events(),
    create(k, v) {
      alarms.set(k, v);
    },
    async clear(k) {
      alarms.delete(k);
    },
    async getAll() {
      return [...alarms.entries()].map(([name, info]) => ({ name, ...info }));
    }
  },
  windows: {
    async get() { return null; },
    async update(id, props = {}) {
      windowUpdateCalls.push({ id, ...structuredClone(props) });
    }
  },
  power: {
    requestKeepAwake() {},
    releaseKeepAwake() {}
  },
  proxy: {
    settings: {
      set(_cfg, cb) {
        if (typeof cb === 'function') cb();
        return Promise.resolve();
      },
      clear(_cfg, cb) {
        if (typeof cb === 'function') cb();
        return Promise.resolve();
      }
    }
  },
  webRequest: {
    onAuthRequired: events(),
    onCompleted: events(),
    onErrorOccurred: events()
  }
};

await import('../worker.js');

const send = (type, extra = {}, sender = { id: 'test', url: 'chrome-extension://test/panel.html', frameId: 0, tab: { id: 100 } }) =>
  new Promise(resolve => chrome.runtime.onMessage.fn({ type, ...extra }, sender, resolve));

const baseConfig = {
  text: 'Nội dung test chuẩn không vi phạm',
  links: 'https://facebook.com/groups/a\nhttps://facebook.com/groups/b',
  gap: 60,
  gapMin: 60,
  gapMax: 60,
  mode: 'auto',
  randomTag: false,
  humanBehavior: false,
  enableDailyLimit: false,
  autoSkipOnError: false,
  at: Date.now()
};

function resetMockState() {
  data = {
    accounts: [
      {
        id: 'acc1',
        name: 'Nick Test 1',
        type: 'personal',
        fbId: '1000123456',
        cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456',
        groups: 'https://facebook.com/groups/a\nhttps://facebook.com/groups/b'
      }
    ]
  };
  alarms.clear();
}

test('queue ownership, unknown result pauses, skip avoids repost, stop cancels', async () => {
  resetMockState();
  const startRes = await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  assert.equal(startRes.ok, true);
  assert.equal(data.campaigns.acc1.index, 0);

  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  await new Promise(r => setTimeout(r, 20));

  const active = structuredClone(data.campaigns.acc1.active);
  assert.ok(active && active.token && active.tabId);

  // Wrong tab RESULT must be ignored
  await send('RESULT', { accountId: 'acc1', token: active.token, status: 'submitted' }, { id: 'test', tab: { id: 999 } });
  assert.equal(data.campaigns.acc1.index, 0);

  // Valid tab RESULT with status 'unknown' pauses when autoSkipOnError === false
  await send('RESULT', { accountId: 'acc1', token: active.token, status: 'unknown' }, { id: 'test', tab: { id: active.tabId } });
  assert.equal(data.campaigns.acc1.state, 'paused');
  assert.equal((await send('CHECK', { accountId: 'acc1', token: active.token }, { id: 'test', tab: { id: active.tabId } })).ok, false);

  // NEXT skips group 0 and advances index to 1
  await send('NEXT', { accountId: 'acc1' });
  assert.equal(data.campaigns.acc1.index, 1);
  assert.equal(data.campaigns.acc1.jobs[0].status, 'skipped');
  assert.equal(data.campaigns.acc1.active, null);

  // STOP_ALL cancels campaigns and clears queue/tick alarms
  await send('STOP_ALL');
  assert.equal(data.campaigns, undefined);
  assert.equal(alarms.has('queue'), false);
  assert.equal(alarms.has('tick_acc1'), false);
});

test('restart before due time resumes without skipping first group', async () => {
  resetMockState();
  const startRes = await send('START_ONE', { accountId: 'acc1', data: { ...baseConfig, at: Date.now() + 3600000 } });
  assert.equal(startRes.ok, true);
  assert.equal(data.campaigns.acc1.active, null);
  assert.equal(data.campaigns.acc1.state, 'running');

  chrome.runtime.onStartup.fn();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(data.campaigns.acc1.state, 'paused');

  await send('RESUME_ALL');
  assert.equal(data.campaigns.acc1.state, 'running');
  assert.equal(data.campaigns.acc1.index, 0);

  await send('STOP_ALL');
});

test('content script cannot start a campaign', async () => {
  resetMockState();
  const res = await send('START_ONE', { accountId: 'acc1', data: baseConfig }, { id: 'test', tab: { id: 1 } });
  assert.equal(res.ok, false);
});

test('submitted post advances once and next group opens after delay', async () => {
  resetMockState();
  await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  await new Promise(r => setTimeout(r, 20));

  const a = structuredClone(data.campaigns.acc1.active);
  assert.ok(a && a.token && a.tabId);

  const result = { accountId: 'acc1', token: a.token, status: 'sent_unverified' };
  await send('RESULT', result, { id: 'test', tab: { id: a.tabId } });
  assert.equal(data.campaigns.acc1.state, 'running');
  assert.equal(data.campaigns.acc1.index, 1);
  assert.equal(data.campaigns.acc1.jobs[0].status, 'sent_unverified');
  assert.equal(data.campaigns.acc1.active, null);

  // Duplicate RESULT must be ignored
  await send('RESULT', result, { id: 'test', tab: { id: a.tabId } });
  assert.equal(data.campaigns.acc1.index, 1);

  data.campaigns.acc1.nextAt = 0;
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  await new Promise(r => setTimeout(r, 20));

  assert.equal(data.campaigns.acc1.jobs[1].status, 'working');
  assert.notEqual(data.campaigns.acc1.active.tabId, a.tabId);

  await send('STOP_ALL');
});

test('only the real top-level panel may send control commands', async () => {
  resetMockState();
  const badSenders = [
    { id: 'test', url: 'https://www.facebook.com/groups/a/', frameId: 0, tab: { id: 100 } },
    { id: 'test', url: 'chrome-extension://test/panel.html.evil', frameId: 0 },
    { id: 'test', url: 'chrome-extension://test/panel.html', frameId: 2 }
  ];
  for (const sender of badSenders) {
    for (const type of ['START_ONE', 'START_ALL', 'STOP_ONE', 'STOP_ALL', 'NEXT']) {
      const res = await send(type, { accountId: 'acc1', data: baseConfig }, sender);
      assert.equal(res.ok, false, `Expected ${type} from ${sender.url} (frameId=${sender.frameId}) to be rejected`);
    }
  }
});

test('background posting opens tabs with active=false and does not focus window', async () => {
  resetMockState();
  tabCreateCalls = [];
  windowUpdateCalls = [];

  await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  for (let i = 0; i < 200 && tabCreateCalls.length === 0; i++) {
    await new Promise(r => setTimeout(r, 10));
  }

  assert.equal(tabCreateCalls.length, 1);
  assert.equal(tabCreateCalls[0].active, false);
  assert.equal(windowUpdateCalls.some(w => w.focused === true), false);

  await send('STOP_ALL');
});

test('preview mode pause preserves Facebook tab while deriving accountFbId from cookies', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc_cookie_only',
      name: 'Nick Alias',
      type: 'personal',
      cookies: 'c_user=1000999888; xs=valid_xs_cookie_value_123456',
      groups: 'https://facebook.com/groups/a'
    }
  ];
  const origGetAllCookies = chrome.cookies.getAll;
  chrome.cookies.getAll = async () => [
    { name: 'c_user', value: '1000999888', domain: '.facebook.com' },
    { name: 'xs', value: 'valid_xs_cookie_value_123456', domain: '.facebook.com' }
  ];
  tabRemoveCalls = [];
  tabSendCalls = [];

  try {
    await send('START_ONE', { accountId: 'acc_cookie_only', data: { ...baseConfig, mode: 'preview' } });
    await chrome.alarms.onAlarm.fn({ name: 'tick_acc_cookie_only' });
    const getRunMsg = () => tabSendCalls.find(call => call.msg?.type === 'RUN' && call.msg?.job?.accountId === 'acc_cookie_only');
    for (let i = 0; i < 250 && !getRunMsg(); i++) {
      await new Promise(r => setTimeout(r, 10));
    }

    const runCall = getRunMsg();
    assert.ok(runCall);
    assert.equal(runCall.msg.job.accountFbId, '1000999888');

    const active = structuredClone(data.campaigns.acc_cookie_only.active);
    const removesBeforePause = tabRemoveCalls.length;
    await send(
      'RESULT',
      { accountId: 'acc_cookie_only', token: active.token, status: 'error', accountMismatch: true, note: 'Test mismatch' },
      { id: 'test', tab: { id: active.tabId } }
    );
    assert.equal(data.campaigns.acc_cookie_only.state, 'paused');
    assert.equal(tabRemoveCalls.length, removesBeforePause);

    await send('STOP_ALL');
  } finally {
    chrome.cookies.getAll = origGetAllCookies;
  }
});

test('UNIVERSAL_TABS_SEND_MESSAGE is accepted by worker message router', async () => {
  resetMockState();
  tabSendCalls = [];
  const res = await send('UNIVERSAL_TABS_SEND_MESSAGE', { tabId: 42, message: { type: 'PING' } });
  assert.equal(res.ok, true);
  assert.equal(tabSendCalls.length, 1);
  assert.equal(tabSendCalls[0].id, 42);
});

test('rate-limited RESULT isolates account into Acc nuoi and stale SYNC_DATA_TO_EXTENSION cannot wipe it', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc1',
      name: 'Account 1',
      type: 'personal',
      accountGroup: 'Đăng Bài',
      cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456',
      groups: 'https://facebook.com/groups/a\nhttps://facebook.com/groups/b'
    }
  ];
  data.accountGroupsList = ['Đăng Bài'];

  await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  for (let i = 0; i < 150 && !data.campaigns?.acc1?.active?.tabId; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const active = structuredClone(data.campaigns.acc1.active);
  assert.ok(active && active.token && active.tabId);

  // Even if status arrived as 'error' or 'skipped' with a Vietnamese rate-limit note, worker upgrades it to blocked
  await send(
    'RESULT',
    {
      accountId: 'acc1',
      token: active.token,
      status: 'error',
      note: 'Facebook cảnh báo spam hoặc tạm thời hạn chế tài khoản.'
    },
    { id: 'test', tab: { id: active.tabId } }
  );

  assert.equal(data.campaigns.acc1.state, 'stopped');
  assert.equal(data.campaigns.acc1.jobs[0].status, 'blocked');
  assert.equal(data.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(data.accounts[0].previousAccountGroup, 'Đăng Bài');
  assert.equal(data.accounts[0].rateLimitRestricted, true);
  assert.ok(data.accounts[0].rateLimitRestrictedUntil > Date.now());
  assert.equal(data.accountGroupsList.includes('Acc nuôi'), true);

  // GET_STATE over internal onMessage (web_bridge fallback) must include accounts & accountGroupsList
  const stateRes = await send('GET_STATE');
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(stateRes.accountGroupsList.includes('Acc nuôi'), true);

  // Stale SYNC_DATA_TO_EXTENSION with old 'Đăng Bài' group must NOT wipe active 'Acc nuôi' isolation
  const syncRes = await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [{ id: 'acc1', name: 'Account 1', type: 'personal', accountGroup: 'Đăng Bài' }],
      accountGroupsList: ['Đăng Bài']
    }
  });
  assert.equal(syncRes.ok, true);
  assert.equal(data.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(data.accounts[0].rateLimitRestricted, true);
  assert.equal(data.accountGroupsList.includes('Acc nuôi'), true);

  await send('STOP_ALL');
});

test('RESULT with errorCode 368 or Vietnamese feature block phrase isolates into Acc nuoi and core merge helper respects releases', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc2',
      name: 'Account 2',
      type: 'personal',
      accountGroup: 'Kinh Doanh',
      cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456',
      groups: 'https://facebook.com/groups/a'
    }
  ];
  data.accountGroupsList = ['Kinh Doanh'];

  await send('START_ONE', { accountId: 'acc2', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc2' });
  for (let i = 0; i < 250 && !data.campaigns?.acc2?.active?.tabId; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const active = structuredClone(data.campaigns.acc2.active);
  assert.ok(active && active.token && active.tabId);

  await send(
    'RESULT',
    {
      accountId: 'acc2',
      token: active.token,
      status: 'unknown',
      errorCode: 368,
      note: 'Bạn hiện không thể sử dụng tính năng này.'
    },
    { id: 'test', tab: { id: active.tabId } }
  );

  assert.equal(data.campaigns.acc2.state, 'stopped');
  assert.equal(data.campaigns.acc2.jobs[0].status, 'blocked');
  assert.equal(data.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(data.accounts[0].previousAccountGroup, 'Kinh Doanh');
  assert.equal(data.accounts[0].rateLimitRestricted, true);
  assert.equal(data.accountGroupsList.includes('Acc nuôi'), true);

  const { mergeIsolatedAccountsFromSource } = await import('../core.js');
  const now = Date.now();
  const merged = mergeIsolatedAccountsFromSource(
    [{ id: 'acc2', name: 'Account 2', accountGroup: 'Kinh Doanh' }],
    data.accounts,
    now
  );
  assert.equal(merged.changed, true);
  assert.equal(merged.accounts[0].accountGroup, 'Acc nuôi');
  assert.equal(merged.accounts[0].rateLimitRestricted, true);

  const alreadyReleased = mergeIsolatedAccountsFromSource(
    [{ id: 'acc2', name: 'Account 2', accountGroup: 'Kinh Doanh', rateLimitReleasedAt: data.accounts[0].rateLimitRestrictedAt + 5000 }],
    data.accounts,
    now
  );
  assert.equal(alreadyReleased.changed, false);
  assert.equal(alreadyReleased.accounts[0].accountGroup, 'Kinh Doanh');

  await send('STOP_ALL');
});

test('non-delete SYNC_DATA_TO_EXTENSION preserves existing accounts unless tombstoned or allowReduce is set', async () => {
  resetMockState();
  data.accounts = [
    { id: 'acc_keep', name: 'Nick Existing', type: 'personal', fbId: '1000111', cookies: 'c_user=1000111; xs=ok', addedAt: 1000 },
    { id: 'acc_old_del', name: 'Nick Deleted', type: 'personal', fbId: '1000222', cookies: 'c_user=1000222; xs=ok', addedAt: 1000 }
  ];

  // Stale push missing acc_keep (without allowReduce/tombstone) must NOT drop acc_keep
  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [
        { id: 'acc_new', name: 'Nick Newly Added', type: 'personal', fbId: '1000333', cookies: 'c_user=1000333; xs=ok', addedAt: 2000 }
      ]
    }
  });
  assert.equal(data.accounts.length, 3);
  assert.ok(data.accounts.some(a => a.id === 'acc_keep'));
  assert.ok(data.accounts.some(a => a.id === 'acc_new'));

  // Explicit deletion with deletedAccounts removes acc_old_del while keeping acc_keep & acc_new
  const delTs = Date.now();
  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [
        { id: 'acc_new', name: 'Nick Newly Added', type: 'personal', fbId: '1000333', cookies: 'c_user=1000333; xs=ok', addedAt: 2000 }
      ],
      deletedAccounts: { id_acc_old_del: delTs, fb_1000222: delTs }
    }
  });
  assert.equal(data.accounts.some(a => a.id === 'acc_old_del'), false);
  assert.ok(data.accounts.some(a => a.id === 'acc_keep'));
  assert.ok(data.accounts.some(a => a.id === 'acc_new'));
});

test('Zalo Bot rinPair, rinTest, and rinZalo cleanup work and bypass CORS via web_adapter bridge', async () => {
  resetMockState();
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/getUpdates')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            result: [
              { message: { text: 'NTD-PAIR99', chat: { chat_type: 'PRIVATE', id: '589f0142930b7a55231a' } } }
            ]
          };
        }
      };
    }
    if (String(url).endsWith('/sendMessage')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { message_id: 'm1' } };
        }
      };
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  try {
    const pairResp = await send('rinPair', { token: '123456:TESTTOKEN', code: 'NTD-PAIR99' });
    assert.equal(pairResp.ok, true);
    assert.equal(pairResp.chat, '589f0142930b7a55231a');

    // rinTest works directly via passed token/chat even before local storage sync, and updates rinDelivery
    const testResp = await send('rinTest', { token: '123456:TESTTOKEN', chat: '589f0142930b7a55231a' });
    assert.equal(testResp.ok, true);
    assert.equal(data.rinDelivery?.ok, true);
    assert.equal(fetchCalls.length, 2);

    // SYNC_DATA_TO_EXTENSION with rinZalo: null removes rinZalo & rinDelivery cleanly
    data.rinZalo = { enabled: true, token: '123456:TESTTOKEN', chat: '589f0142930b7a55231a' };
    await send('SYNC_DATA_TO_EXTENSION', { data: { rinZalo: null, rinQueue: [], rinDelivery: null } });
    assert.equal('rinZalo' in data, false);
    assert.equal('rinDelivery' in data, false);

    // Verify web_adapter.js forwards Zalo commands to EXT_PRIVILEGED and rejects web CORS fallback
    const fs = await import('node:fs');
    const vm = await import('node:vm');
    const adapterSrc = fs.readFileSync(new URL('../web_adapter.js', import.meta.url), 'utf8');
    const lsMap = new Map();
    const fakeDoc = {
      documentElement: { dataset: {} },
      addEventListener() {}
    };
    const bridgedMsgs = [];
    const fakeWin = {
      location: { href: 'https://nguyentrucduy21052001-hub.github.io/settings.html' },
      addEventListener() {},
      removeEventListener() {},
      postMessage() {},
      dispatchEvent() {},
      chrome: { runtime: {} },
      localStorage: {
        get length() { return lsMap.size; },
        key(i) { return Array.from(lsMap.keys())[i] ?? null; },
        getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
        setItem(k, v) { lsMap.set(k, String(v)); },
        removeItem(k) { lsMap.delete(k); }
      },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      BroadcastChannel: undefined,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console
    };
    fakeWin.window = fakeWin;
    fakeWin.document = fakeDoc;
    fakeWin.__NTD_SKIP_EMBEDDED_WORKER__ = true;
    vm.runInNewContext(adapterSrc, fakeWin);

    fakeWin.chrome.runtime.sendToExtension = async (msg) => {
      bridgedMsgs.push(msg);
      if (msg.type === 'rinTest') {
        return { ok: false, error: 'Zalo từ chối (HTTP 401): Unauthorized' };
      }
      return { ok: true };
    };
    const bridgeErr = await fakeWin.chrome.runtime.sendMessage({ type: 'rinTest', token: 'bad', chat: 'c1' });
    assert.equal(bridgedMsgs.some(m => m.type === 'rinTest'), true);
    assert.equal(bridgeErr.ok, false);
    assert.match(bridgeErr.error, /HTTP 401/);

    // When extension is unavailable on web, return actionable CORS/Extension message instead of falling back to fetch
    fakeWin.chrome.runtime.sendToExtension = async () => ({
      ok: false,
      extensionUnavailable: true,
      error: 'Extension Runner timeout'
    });
    const noExtResp = await fakeWin.chrome.runtime.sendMessage({ type: 'rinPair', token: '123:abc', code: 'NTD-1' });
    assert.equal(noExtResp.ok, false);
    assert.equal(noExtResp.extensionUnsupported, true);
    assert.match(noExtResp.error, /CORS|Extension/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Proxy 407 auth loop caps retries to avoid ERR_TOO_MANY_RETRIES and pauses campaign cleanly', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc_proxy',
      name: 'Nick Proxy Loi',
      type: 'personal',
      fbId: '1000888',
      cookies: 'c_user=1000888; xs=ok_xs',
      proxy: '14.224.147.200:23118:u1:p1',
      status: 'active'
    }
  ];

  // Apply proxy so activeProxyAuth / activeProxyConfig are populated
  const applyRes = await send('APPLY_PROXY', { proxy: '14.224.147.200:23118:u1:p1' });
  assert.equal(applyRes.ok, true);

  const authHandler = chrome.webRequest.onAuthRequired.fn;
  const invokeAuth = (details) => new Promise(resolve => {
    const syncRet = authHandler(details, (resp) => resolve(resp));
    if (syncRet !== true) resolve({});
  });

  // First 2 attempts supply credentials for matching challenger; 3rd attempt cancels loop cleanly
  const r1 = await invokeAuth({ isProxy: true, requestId: 'req_407', challenger: { host: '14.224.147.200', port: 23118 } });
  const r2 = await invokeAuth({ isProxy: true, requestId: 'req_407', challenger: { host: '14.224.147.200', port: 23118 } });
  const r3 = await invokeAuth({ isProxy: true, requestId: 'req_407', challenger: { host: '14.224.147.200', port: 23118 } });
  assert.deepEqual(r1, { authCredentials: { username: 'u1', password: 'p1' } });
  assert.deepEqual(r2, { authCredentials: { username: 'u1', password: 'p1' } });
  assert.deepEqual(r3, { cancel: true });

  // Simulate active campaign whose main tab hit net::ERR_TOO_MANY_RETRIES
  data.campaigns = {
    acc_proxy: {
      state: 'running',
      accountId: 'acc_proxy',
      accountName: 'Nick Proxy Loi',
      jobs: [{ url: 'https://www.facebook.com/groups/123', status: 'working' }],
      index: 0,
      postedCount: 0,
      active: { token: 'tok_407', tabId: 777, since: Date.now() }
    }
  };
  chrome.webRequest.onErrorOccurred.fn({
    requestId: 'req_err',
    tabId: 777,
    type: 'main_frame',
    error: 'net::ERR_TOO_MANY_RETRIES'
  });

  await new Promise(r => setTimeout(r, 80));
  assert.equal(data.campaigns.acc_proxy.state, 'paused');
  assert.match(data.campaigns.acc_proxy.breakNote, /407|ERR_TOO_MANY_RETRIES|Proxy/i);
  assert.equal(data.activeProxyConfig, undefined);

  // Invalid proxy format on ACTIVATE_ACCOUNT_SESSION returns proxyError=true
  data.accounts[0].proxy = 'invalid_proxy_no_port';
  const actRes = await send('ACTIVATE_ACCOUNT_SESSION', { accountId: 'acc_proxy', openFacebookTab: true });
  assert.equal(actRes.ok, false);
  assert.equal(actRes.proxyError, true);
});

test('inPageCheckApproval detects Buy & Sell groups ("Bán gì đó" / "Sell something") as sell_only without false positives', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const startIdx = workerSrc.indexOf('async function inPageCheckApproval()');
  const endIdx = workerSrc.indexOf('async function runGroupSearchLoop(');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSrc = workerSrc.slice(startIdx, endIdx);

  const makeMockDoc = ({ bodyText = '', mainNodes = [] }) => ({
    title: 'Hội Cho Thuê Nhà | Facebook',
    body: { innerText: bodyText },
    querySelector(sel) {
      if (sel.includes('h1')) return { innerText: 'Hội Cho Thuê Nhà Giá Rẻ Tp.HCM' };
      if (sel === '[role="main"]') {
        return {
          querySelectorAll() { return mainNodes; }
        };
      }
      return null;
    },
    querySelectorAll() { return mainNodes; }
  });

  // Case 1: Public Buy & Sell group (not joined yet) showing "Tham gia nhóm" + "Bán gì đó"
  const buySellNodes = [
    { innerText: 'Tham gia nhóm', textContent: 'Tham gia nhóm', getAttribute: () => 'Tham gia nhóm', closest: () => null },
    { innerText: 'Bán gì đó', textContent: 'Bán gì đó', getAttribute: () => null, closest: () => null }
  ];
  const ctx1 = { setTimeout, document: makeMockDoc({ bodyText: 'Hội Cho Thuê Nhà Giá Rẻ Tp.HCM\nNhóm Công khai · 11,8K thành viên\nMua và bán\nBán gì đó', mainNodes: buySellNodes }) };
  vm.runInNewContext(fnSrc, ctx1);
  const r1 = await ctx1.inPageCheckApproval();
  assert.equal(r1.status, 'sell_only');
  assert.equal(r1.isBuySell, true);
  assert.equal(r1.canPost, false);

  // Case 2: English "Sell something" Buy & Sell group
  const enBuySellNodes = [
    { innerText: 'Join group', textContent: 'Join group', getAttribute: () => null, closest: () => null },
    { innerText: 'Sell something', textContent: 'Sell something', getAttribute: () => null, closest: () => null }
  ];
  const ctx2 = { setTimeout, document: makeMockDoc({ bodyText: 'Public group\nBuy and sell\nSell something', mainNodes: enBuySellNodes }) };
  vm.runInNewContext(fnSrc, ctx2);
  const r2 = await ctx2.inPageCheckApproval();
  assert.equal(r2.status, 'sell_only');
  assert.equal(r2.isBuySell, true);

  // Case 3: Normal free group with "Bạn viết gì đi..." composer and "Bán gì đó" only inside a feed article -> NOT sell_only
  const freeNodes = [
    { innerText: 'Bạn viết gì đi...', textContent: 'Bạn viết gì đi...', getAttribute: () => null, closest: () => null },
    { innerText: 'Bán gì đó', textContent: 'Bán gì đó', getAttribute: () => null, closest: (s) => s === '[role="article"]' ? {} : null }
  ];
  const ctx3 = { setTimeout, document: makeMockDoc({ bodyText: 'Nhóm Công khai\nThảo luận\nBạn viết gì đi...', mainNodes: freeNodes }) };
  vm.runInNewContext(fnSrc, ctx3);
  const r3 = await ctx3.inPageCheckApproval();
  assert.equal(r3.status, 'free');
  assert.equal(r3.canPost, true);
});

test('ACTIVATE_ACCOUNT_SESSION injects locale=vi_VN cookie even when foreign account cookies specify another locale', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc_foreign',
      name: 'Foreign FB Acc',
      type: 'personal',
      fbId: '1000777',
      cookies: 'c_user=1000777; xs=foreign_xs; locale=th_TH',
      status: 'active'
    }
  ];
  setCookieCalls = [];
  const res = await send('ACTIVATE_ACCOUNT_SESSION', { accountId: 'acc_foreign', openFacebookTab: false });
  assert.equal(res.ok, true);
  assert.equal(setCookieCalls.some(c => c.name === 'locale' && c.value === 'vi_VN'), true);
});

test('1h auto notification scan skips when any Facebook process is running and runs only when Facebook is idle', async () => {
  resetMockState();
  const workerMod = await import('../worker.js');

  // Chờ cooldown endSessionSwitch(..., 2500) từ test ACTIVATE_ACCOUNT_SESSION trước đó nhả ra
  await new Promise(r => setTimeout(r, 2650));

  // 1. Toggle status via runtime messages
  const offRes = await send('FB_NOTIFY_SET_AUTO_SCAN', { enabled: false });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.enabled, false);
  const disabledRun = await workerMod.runAutoFbNotificationScanIfIdle({ trigger: 'alarm' });
  assert.equal(disabledRun.skipped, true);
  assert.equal(disabledRun.reason, 'disabled');

  const onRes = await send('FB_NOTIFY_SET_AUTO_SCAN', { enabled: true });
  assert.equal(onRes.ok, true);
  assert.equal(onRes.enabled, true);

  // 2. When a Facebook posting campaign is running -> auto scan must skip & defer without running
  data.campaigns = {
    acc1: { id: 'c1', accountId: 'acc1', state: 'running', index: 0, jobs: [{ url: 'https://facebook.com/groups/a', status: 'queued' }] }
  };
  const busyRes = await workerMod.runAutoFbNotificationScanIfIdle({ trigger: 'alarm' });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.busy, true);
  assert.equal(busyRes.skipped, true);
  assert.match(busyRes.reason, /Đăng bài Facebook/);
  assert.equal(data.fbNotifyAutoScanDeferred, true);

  const stRes = await send('FB_NOTIFY_GET_AUTO_SCAN_STATUS');
  assert.equal(stRes.ok, true);
  assert.equal(stRes.enabled, true);
  assert.equal(stRes.deferred, true);

  // 2b. Waiting campaign (multi-account sequential/round-robin) or running schedule MUST also block auto scan
  data.campaigns = {
    acc1: { id: 'c1', accountId: 'acc1', state: 'waiting', index: 0, jobs: [{ url: 'https://facebook.com/groups/a', status: 'queued' }] }
  };
  const waitingBusy = await workerMod.runAutoFbNotificationScanIfIdle({ trigger: 'alarm' });
  assert.equal(waitingBusy.ok, false);
  assert.equal(waitingBusy.busy, true);
  assert.equal(waitingBusy.skipped, true);

  data.campaigns = {};
  data.scheduledPostJobs = [{ id: 'sched1', state: 'running' }];
  const schedBusy = await workerMod.getActiveFacebookProcessStatus();
  assert.equal(schedBusy.busy, true);
  assert.match(schedBusy.reason, /Đăng bài Facebook/);
  data.scheduledPostJobs = [];

  // 3. Once Facebook campaign pauses/stops and 1h interval elapsed -> periodic retry runs auto scan cleanly
  data.campaigns = {
    acc1: { id: 'c1', accountId: 'acc1', state: 'paused', index: 0, jobs: [{ url: 'https://facebook.com/groups/a', status: 'queued' }] }
  };
  const oldRunAt = Date.now() - (workerMod.FB_NOTIFY_AUTO_SCAN_INTERVAL_MS + 5000);
  data.fbNotifyAutoScanLastRunAt = oldRunAt;
  const activeBefore = await workerMod.getActiveFacebookProcessStatus();
  assert.equal(activeBefore.busy, false);

  const idleRes = await workerMod.runAutoFbNotificationScanIfIdle({ trigger: 'periodic_retry' });
  assert.equal(idleRes.ok, true);
  assert.equal(idleRes.started, true);
  assert.equal(idleRes.isAuto, true);
  assert.equal(data.fbNotifyAutoScanDeferred, false);

  // 4. Starting single-account posting (START_ONE) while auto scan runs immediately aborts auto scan & restores lastRunAt for retry
  const startOneRes = await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  assert.equal(startOneRes.ok, true);
  await new Promise(r => setTimeout(r, 40));
  const afterAbortStatus = await send('FB_NOTIFY_SCAN_GET_STATUS');
  assert.equal(afterAbortStatus.running, false);
  assert.equal(afterAbortStatus.status.running, false);
  assert.equal(data.fbNotifyAutoScanDeferred, true);
  assert.equal(data.fbNotifyAutoScanLastRunAt, oldRunAt);

  await send('STOP_ALL');
  await new Promise(r => setTimeout(r, 40));
});

test('RESULT with group-related skipped reason auto-removes group from accounts, categories, draft, and schedule while rate-limit/auth preserves group', async () => {
  resetMockState();
  data.accounts[0].categoryIds = ['cat_main'];
  data.accounts[0].groups = 'https://www.facebook.com/groups/a/\nhttps://www.facebook.com/groups/b/';
  data.groupCategories = [
    { id: 'cat_main', name: 'Nhóm test', links: 'https://www.facebook.com/groups/a/\nhttps://www.facebook.com/groups/b/' }
  ];
  data.draft = {
    links: 'https://www.facebook.com/groups/a/\nhttps://www.facebook.com/groups/b/',
    groupSourceMode: 'shared',
    accountGroups: { acc1: 'https://www.facebook.com/groups/a/\nhttps://www.facebook.com/groups/b/' }
  };

  await send('START_ONE', { accountId: 'acc1', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  await new Promise(r => setTimeout(r, 30));

  const a1 = structuredClone(data.campaigns.acc1.active);
  assert.ok(a1 && a1.token && a1.tabId);

  // Job 0 (groups/a) bị skipped do Nhóm Mua & Bán ("Bán gì đó") -> tự động xóa khỏi mọi danh sách
  await send('RESULT', {
    accountId: 'acc1',
    token: a1.token,
    status: 'skipped',
    note: 'Bỏ qua: Nhóm Mua & Bán (chỉ có nút "Bán gì đó", không hỗ trợ đăng bài thường).'
  }, { id: 'test', tab: { id: a1.tabId } });

  assert.equal(data.campaigns.acc1.jobs[0].status, 'skipped');
  assert.equal(data.campaigns.acc1.jobs[0].removedFromGroupList, true);
  assert.match(data.campaigns.acc1.jobs[0].note, /Đã tự động xóa khỏi danh sách group/);
  assert.equal(data.accounts[0].groups, 'https://www.facebook.com/groups/b/');
  assert.equal(data.groupCategories[0].links, 'https://www.facebook.com/groups/b/');
  assert.equal(data.draft.links, 'https://www.facebook.com/groups/b/');
  assert.equal(data.draft.accountGroups.acc1, 'https://www.facebook.com/groups/b/');

  // Job 1 (groups/b) gặp Spam Rate Limit (lỗi từ tài khoản, không phải từ group) -> KHÔNG được xóa groups/b
  await send('START_ONE', { accountId: 'acc1', data: { ...baseConfig, links: 'https://www.facebook.com/groups/b/' } });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc1' });
  await new Promise(r => setTimeout(r, 30));
  const a2 = structuredClone(data.campaigns.acc1.active);
  assert.ok(a2 && a2.token && a2.tabId);
  await send('RESULT', {
    accountId: 'acc1',
    token: a2.token,
    status: 'blocked',
    rateLimited: true,
    note: 'We limit how often you can post'
  }, { id: 'test', tab: { id: a2.tabId } });

  assert.equal(data.accounts[0].groups, 'https://www.facebook.com/groups/b/');
  assert.equal(data.groupCategories[0].links, 'https://www.facebook.com/groups/b/');
  assert.equal(data.draft.links, 'https://www.facebook.com/groups/b/');
});

test('POST_COMMENT_START validates empty commentText, blocks when posting campaign runs, and starts/stops cleanly', async () => {
  resetMockState();

  const emptyRes = await send('POST_COMMENT_START', { accountIds: ['acc1'], config: { commentText: '', postCountPerAccount: 5 } });
  assert.equal(emptyRes.ok, false);

  // Khi chiến dịch Đăng bài đang chạy -> không cho chạy CMT chồng chéo
  data.campaigns = { acc1: { id: 'c1', accountId: 'acc1', state: 'running', jobs: [] } };
  const busyRes = await send('POST_COMMENT_START', { accountIds: ['acc1'], config: { commentText: 'Up bài ạ', postCountPerAccount: 5 } });
  assert.equal(busyRes.ok, false);

  // Khi rảnh -> khởi tạo đúng targetPostsTotal theo số lượng đã cài đặt
  data.campaigns.acc1.state = 'paused';
  const startRes = await send('POST_COMMENT_START', {
    accountIds: ['acc1'],
    config: { commentText: '{{Up bài|Ib em}}', postCountPerAccount: 12, gapMin: 30, gapMax: 45 }
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.totalAccounts, 1);
  assert.equal(startRes.targetPostsTotal, 12);

  await new Promise(r => setTimeout(r, 30));
  const stRes = await send('POST_COMMENT_GET_STATUS');
  assert.equal(stRes.ok, true);

  const stopRes = await send('POST_COMMENT_STOP');
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.stopped, true);
});

test('executeCommentOnPostDomScript activates focused-state submit button, verifies clearing, and never fakes success when comment stays unsent', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const startIdx = workerSrc.indexOf('async function executeCommentOnPostDomScript(');
  const endIdx = workerSrc.indexOf('async function appendPostCommentLog(');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSrc = workerSrc.slice(startIdx, endIdx);

  const makeMockEnv = ({ clearOnSend = true } = {}) => {
    const commentText = 'Hỗ trợ lắp wifi 6 FPT 0935626841';
    let clicks = 0;

    const sendBtn = {
      id: 'send_btn',
      isConnected: true,
      disabled: false,
      attributes: { 'aria-label': 'Bình luận', 'aria-disabled': 'true' },
      getAttribute(k) { return this.attributes[k] || null; },
      getBoundingClientRect: () => ({ width: 28, height: 28 }),
      scrollIntoView() {},
      contains: () => false,
      closest: (s) => (s === '#focused-state-composer-submit' ? submitWrap : null),
      querySelector: () => ({}),
      dispatchEvent() {},
      click() {
        clicks++;
        if (clearOnSend && this.attributes['aria-disabled'] !== 'true') {
          box.innerText = '';
          box.textContent = '';
        }
      }
    };

    const submitWrap = {
      id: 'focused-state-composer-submit',
      isConnected: true,
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
      getAttribute: () => null,
      contains: (el) => el === sendBtn,
      querySelector: (sel) => (sel.includes('[role="button"]') ? sendBtn : null)
    };

    const box = {
      isConnected: true,
      innerText: '',
      textContent: '',
      attributes: {
        role: 'textbox',
        contenteditable: 'true',
        'aria-label': 'Bình luận dưới tên Sang Trương'
      },
      getAttribute(k) { return this.attributes[k] || null; },
      getBoundingClientRect: () => ({ width: 400, height: 36 }),
      scrollIntoView() {},
      focus() {},
      click() {},
      contains: (el) => el === box,
      closest: (s) => (s === 'form' ? form : null),
      querySelector: () => null,
      dispatchEvent(ev) {
        if (ev?.type === 'input' && this.innerText) {
          sendBtn.attributes['aria-disabled'] = 'false';
        }
      },
      __reactProps$mock: {
        onPaste(e) {
          const t = e.clipboardData?.getData?.('text/plain') || '';
          box.innerText = t;
          box.textContent = t;
        }
      }
    };

    const form = {
      isConnected: true,
      innerText: '',
      getAttribute: () => null,
      querySelector: (sel) => {
        if (sel.includes('[role="button"]') || sel.includes('button') || sel.includes('tabindex')) return sendBtn;
        if (sel.includes('#focused-state-composer-submit')) return submitWrap;
        return null;
      },
      querySelectorAll: (sel) => (sel.includes('[role="button"]') ? [sendBtn] : [])
    };

    const dialog = {
      isConnected: true,
      getAttribute: () => 'dialog',
      querySelectorAll: (sel) => {
        if (sel.includes('[role="textbox"]')) return [box];
        return [];
      }
    };

    const document = {
      body: { innerText: 'Bài viết của Sang Trương' },
      querySelector: (sel) => {
        if (sel === '[role="dialog"]') return dialog;
        if (sel.includes('#focused-state-composer-submit') && (sel.includes('[role="button"]') || sel.includes('button'))) return sendBtn;
        if (sel.includes('#focused-state-composer-submit')) return submitWrap;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('[role="textbox"]')) return [box];
        return [];
      },
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText' && typeof val === 'string' && val === ' ') {
          sendBtn.attributes['aria-disabled'] = 'false';
        }
        return true;
      }
    };

    class MockDataTransfer {
      constructor() { this.map = {}; }
      setData(k, v) { this.map[k] = v; }
      getData(k) { return this.map[k] || ''; }
    }
    class MockEvent {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    }

    const ctx = {
      setTimeout,
      document,
      window: { getSelection: () => null },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      DataTransfer: MockDataTransfer,
      ClipboardEvent: MockEvent,
      InputEvent: MockEvent,
      MouseEvent: MockEvent,
      KeyboardEvent: MockEvent
    };

    return { ctx, commentText, getClicks: () => clicks };
  };

  // Case 1: Button enables after Lexical nudge and click clears box -> returns success
  const envOk = makeMockEnv({ clearOnSend: true });
  vm.runInNewContext(fnSrc, envOk.ctx);
  const okRes = await envOk.ctx.executeCommentOnPostDomScript(envOk.commentText);
  assert.equal(okRes.status, 'success');
  assert.ok(envOk.getClicks() >= 1);

  // Case 2: Text stays stuck in box and comment never appears in DOM -> MUST return error, never false success
  const envStuck = makeMockEnv({ clearOnSend: false });
  vm.runInNewContext(fnSrc, envStuck.ctx);
  const stuckRes = await envStuck.ctx.executeCommentOnPostDomScript(envStuck.commentText);
  assert.equal(stuckRes.status, 'error');
  assert.match(stuckRes.note, /không bấm gửi được|chữ vẫn còn trong ô nhập/i);
});

test('extractFbCommentDetailDomScript prioritizes post modal dialog over background feed, avoids "Đoạn chat" heading, and extracts exact comment body', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const startIdx = workerSrc.indexOf('async function extractFbCommentDetailDomScript(');
  const endIdx = workerSrc.indexOf('async function waitForTabCompleteAndSettle(');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSrc = workerSrc.slice(startIdx, endIdx);

  const makeEl = ({
    innerText = '',
    textContent = innerText,
    href = '',
    ariaLabel = '',
    role = '',
    rect = { width: 400, height: 40 },
    closestMap = {},
    queryOneMap = {},
    queryAllMap = {}
  } = {}) => ({
    isConnected: true,
    innerText,
    textContent,
    href,
    attributes: { 'aria-label': ariaLabel, role, href },
    getAttribute(k) { return this.attributes[k] || null; },
    getBoundingClientRect: () => rect,
    parentElement: { closest: () => null },
    closest(sel) {
      for (const [k, v] of Object.entries(closestMap)) {
        if (sel.includes(k)) return v;
      }
      return null;
    },
    querySelector(sel) {
      for (const [k, v] of Object.entries(queryOneMap)) {
        if (sel.includes(k)) return v;
      }
      return null;
    },
    querySelectorAll(sel) {
      for (const [k, v] of Object.entries(queryAllMap)) {
        if (sel.includes(k)) return v;
      }
      return [];
    }
  });

  // Reply block by Ánh Tú mentioning Thanh Luu
  const replyTextNode = makeEl({ innerText: 'Thanh Luu đã bay ạ', closestMap: {} });
  const replyLink = makeEl({ href: 'https://www.facebook.com/groups/772207231098261/?comment_id=148027125362518&reply_comment_id=999' });
  const replyArticle = makeEl({
    role: 'article',
    ariaLabel: 'Phản hồi của Ánh Tú 40 phút trước',
    innerText: 'Ánh Tú\nThanh Luu đã bay ạ\n40 phút',
    queryOneMap: { 'comment_id': replyLink },
    queryAllMap: { 'a[href]': [replyLink], 'div[dir="auto"]': [replyTextNode] }
  });
  replyLink.closest = (s) => (s.includes('[role="article"]') ? replyArticle : null);
  replyTextNode.closest = (s) => (s.includes('[role="article"]') ? replyArticle : null);

  // Target comment block by Thanh Luu ("Ib ad") inside dialog (FIRST [role="article"] in modal)
  const cmtLink = makeEl({ href: 'https://www.facebook.com/groups/772207231098261/?comment_id=148027125362518' });
  const cmtAuthor = makeEl({ innerText: 'Thanh Luu' });
  const cmtBody = makeEl({ innerText: 'Ib ad' });
  const cmtArticle = makeEl({
    role: 'article',
    ariaLabel: 'Bình luận của Thanh Luu 1 giờ trước',
    innerText: 'Thanh Luu\nIb ad\n1 giờ',
    queryOneMap: { 'comment_id': cmtLink },
    queryAllMap: {
      'a[href]': [cmtLink],
      'strong': [cmtAuthor],
      'div[dir="auto"]': [cmtAuthor, cmtBody, replyTextNode]
    }
  });
  cmtLink.closest = (s) => (s.includes('[role="article"]') ? cmtArticle : null);
  cmtAuthor.closest = (s) => (s.includes('[role="article"]') ? cmtArticle : null);
  cmtBody.closest = (s) => (s.includes('[role="article"]') ? cmtArticle : null);

  // Post modal [role="dialog"] for video with NO text caption
  const dialog = makeEl({
    innerText: 'Bài viết của Ánh\nThanh Luu\nIb ad',
    rect: { width: 680, height: 640 },
    queryOneMap: {
      '[role="article"]': cmtArticle
    },
    queryAllMap: {
      'a[href*="comment_id="]': [cmtLink, replyLink],
      '[role="article"]': [cmtArticle, replyArticle],
      'data-ad-preview': []
    }
  });

  // Background group feed [role="main"] behind modal contains unrelated post & "Đoạn chat" h1
  const chatH1 = makeEl({ innerText: 'Đoạn chat' });
  const realGroupLink = makeEl({ innerText: 'Hội Cá Chép Phi Tần Đà Nẵng', href: '/groups/772207231098261/' });
  const bgPostMsg = makeEl({ innerText: 'Cuối năm rồi AE nào cần công việc apply nào hẹ hẹ' });
  const mainFeed = makeEl({
    rect: { width: 1200, height: 900 },
    queryOneMap: { '[role="article"]': bgPostMsg },
    queryAllMap: {
      'groups/772207231098261': [realGroupLink],
      'h1': [chatH1],
      'data-ad-preview': [bgPostMsg],
      '[role="article"]': [bgPostMsg]
    }
  });

  const ctx = {
    setTimeout,
    URL,
    location: { origin: 'https://www.facebook.com', pathname: '/groups/772207231098261/' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: {
      title: 'Hội Cá Chép Phi Tần Đà Nẵng | Facebook',
      body: mainFeed,
      querySelector: (sel) => (sel === '[role="main"]' ? mainFeed : null),
      querySelectorAll: (sel) => (sel === '[role="dialog"]' ? [dialog] : [])
    }
  };

  vm.runInNewContext(fnSrc, ctx);
  const res = await ctx.extractFbCommentDetailDomScript('Thanh Luu', '148027125362518');
  assert.equal(res.commentText, 'Ib ad');
  assert.equal(res.postSnippet, '');
  assert.equal(res.groupName, 'Hội Cá Chép Phi Tần Đà Nẵng');
});

test('detectAndHandleMessengerPinDomScript fills 6-box PIN inputs without maxLength=1, hidden opacity:0 OTP inputs, and SYNC_DATA_TO_EXTENSION preserves messengerPin', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const startIdx = workerSrc.indexOf('function detectAndHandleMessengerPinDomScript(');
  const endIdx = workerSrc.indexOf('async function handleMessengerPinOnTab(');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const fnSrc = workerSrc.slice(startIdx, endIdx);

  const makeMockInput = ({ maxLength = -1, opacity = '1', autocomplete = 'one-time-code' } = {}) => ({
    isConnected: true,
    type: 'text',
    inputMode: 'numeric',
    autocomplete,
    maxLength,
    disabled: false,
    value: '',
    styleOpacity: opacity,
    events: [],
    getAttribute: () => '',
    getBoundingClientRect: () => (opacity === '0' ? { width: 1, height: 1 } : { width: 42, height: 48 }),
    focus() {},
    click() {},
    dispatchEvent(ev) {
      this.events.push(ev?.type);
    }
  });

  class MockEvent {
    constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
  }
  class MockDataTransfer {
    constructor() { this.m = {}; }
    setData(k, v) { this.m[k] = v; }
    getData(k) { return this.m[k] || ''; }
  }

  // Case 1: 6 separate PIN boxes whose maxLength defaults to -1 (no HTML maxlength="1" attr)
  const boxes6 = Array.from({ length: 6 }, () => makeMockInput({ maxLength: -1, opacity: '1' }));
  const dlg1 = {
    isConnected: true,
    innerText: 'Nhập mã PIN để khôi phục đoạn chat của bạn\nQuên mã PIN?',
    getBoundingClientRect: () => ({ width: 520, height: 380 }),
    querySelectorAll: (sel) => (sel === 'input' ? boxes6 : [])
  };
  const ctx1 = {
    window: {},
    Event: MockEvent,
    InputEvent: MockEvent,
    KeyboardEvent: MockEvent,
    ClipboardEvent: MockEvent,
    DataTransfer: MockDataTransfer,
    getComputedStyle: (el) => ({ display: 'block', visibility: 'visible', opacity: el.styleOpacity || '1' }),
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes('[role="dialog"]') ? [dlg1] : [])
    }
  };
  vm.runInNewContext(fnSrc, ctx1);
  const res1 = ctx1.detectAndHandleMessengerPinDomScript('222222');
  assert.equal(res1.hasPinPrompt, true);
  assert.equal(res1.attempted, true);
  assert.equal(res1.mode, 'multi_boxes');
  assert.deepEqual(boxes6.map(b => b.value), ['2', '2', '2', '2', '2', '2']);

  // Case 2: Single backing input hidden with opacity:0 and 1x1 rect behind fake "-" display cells
  const hiddenInput = makeMockInput({ maxLength: 6, opacity: '0', autocomplete: 'one-time-code' });
  const dlg2 = {
    isConnected: true,
    innerText: 'Nhập mã PIN để khôi phục đoạn chat của bạn\n-\n-\n-\n-\n-\n-\nQuên mã PIN?',
    getBoundingClientRect: () => ({ width: 520, height: 380 }),
    querySelectorAll: (sel) => (sel === 'input' ? [hiddenInput] : [])
  };
  const ctx2 = {
    ...ctx1,
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes('[role="dialog"]') ? [dlg2] : [])
    }
  };
  vm.runInNewContext(fnSrc, ctx2);
  const res2 = ctx2.detectAndHandleMessengerPinDomScript('222222');
  assert.equal(res2.hasPinPrompt, true);
  assert.equal(res2.attempted, true);
  assert.equal(res2.mode, 'single_input');
  assert.equal(hiddenInput.value, '222222');

  // Case 3: Stale SYNC_DATA_TO_EXTENSION without messengerPin preserves stored messengerPin on matching account
  resetMockState();
  data.accounts = [{ id: 'acc_pin', name: 'Lê Quân', fbId: '61596259767173', messengerPin: '222222', cookies: 'c_user=61596259767173; xs=ok' }];
  await send('SYNC_DATA_TO_EXTENSION', {
    data: { accounts: [{ id: 'acc_pin', name: 'Lê Quân', fbId: '61596259767173', cookies: 'c_user=61596259767173; xs=ok' }] }
  });
  const savedPinAcc = data.accounts.find(a => a.id === 'acc_pin');
  assert.equal(savedPinAcc?.messengerPin, '222222');
});

test('auth-expired RESULT without credentials moves account into ACC ĐĂNG NHẬP LẠI and stale sync cannot wipe it', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc_rl',
      name: 'Trương Quân',
      type: 'personal',
      accountGroup: 'Đăng Bài',
      cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456',
      groups: 'https://facebook.com/groups/a\nhttps://facebook.com/groups/b'
    }
  ];
  data.accountGroupsList = ['Đăng Bài'];

  await send('START_ONE', { accountId: 'acc_rl', data: baseConfig });
  await chrome.alarms.onAlarm.fn({ name: 'tick_acc_rl' });
  for (let i = 0; i < 200 && !data.campaigns?.acc_rl?.active?.tabId; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const active = structuredClone(data.campaigns.acc_rl.active);
  assert.ok(active && active.token && active.tabId);

  // Mark cookie-retry already done so the worker goes straight to the final expired branch
  data.campaigns.acc_rl.jobs[data.campaigns.acc_rl.index]._cookieRetryDone = true;

  await send(
    'RESULT',
    {
      accountId: 'acc_rl',
      token: active.token,
      status: 'error',
      authExpired: true,
      note: 'Tài khoản Facebook chưa đăng nhập hoặc Cookie đã hết hạn.'
    },
    { id: 'test', tab: { id: active.tabId } }
  );

  for (let i = 0; i < 100 && data.accounts[0].accountGroup !== 'ACC ĐĂNG NHẬP LẠI'; i++) {
    await new Promise(r => setTimeout(r, 10));
  }

  assert.equal(data.campaigns.acc_rl.state, 'paused');
  assert.equal(data.accounts[0].accountGroup, 'ACC ĐĂNG NHẬP LẠI');
  assert.equal(data.accounts[0].previousReloginGroup, 'Đăng Bài');
  assert.equal(data.accounts[0].reloginRequired, true);
  assert.equal(data.accountGroupsList.includes('ACC ĐĂNG NHẬP LẠI'), true);

  // Stale sync with old group must NOT wipe relogin flag
  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [{ id: 'acc_rl', name: 'Trương Quân', type: 'personal', accountGroup: 'Đăng Bài' }],
      accountGroupsList: ['Đăng Bài']
    }
  });
  assert.equal(data.accounts[0].accountGroup, 'ACC ĐĂNG NHẬP LẠI');
  assert.equal(data.accounts[0].reloginRequired, true);
  assert.equal(data.accountGroupsList.includes('ACC ĐĂNG NHẬP LẠI'), true);

  // Explicit resolve (user re-logged in / moved out) is respected
  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [{ id: 'acc_rl', name: 'Trương Quân', type: 'personal', accountGroup: 'Đăng Bài', reloginRequired: false, reloginResolvedAt: Date.now() + 1000 }]
    }
  });
  assert.equal(data.accounts[0].accountGroup, 'Đăng Bài');

  await send('STOP_ALL');
});

test('autoJoinGroup enforces 10%-100% quota per campaign and preserves pending-approval group from auto-removal', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc_join',
      name: 'Join Tester',
      type: 'personal',
      accountGroup: 'Đăng Bài',
      cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456',
      groups: 'https://facebook.com/groups/join_a\nhttps://facebook.com/groups/join_b'
    }
  ];

  await send('START_ONE', {
    accountId: 'acc_join',
    data: {
      ...baseConfig,
      autoRemoveFailedGroup: true,
      autoJoinGroup: true,
      autoJoinGroupRate: 50
    }
  });
  assert.equal(data.campaigns.acc_join.autoJoinGroup, true);
  assert.equal(data.campaigns.acc_join.autoJoinGroupRate, 50);
  assert.equal(data.campaigns.acc_join.autoJoinedCount, 0);

  await chrome.alarms.onAlarm.fn({ name: 'tick_acc_join' });
  for (let i = 0; i < 150 && !data.campaigns?.acc_join?.active?.tabId; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const active = structuredClone(data.campaigns.acc_join.active);
  assert.ok(active && active.token && active.tabId);

  // Simulate content.js auto-joining a private group (pending approval -> status skipped + autoJoinedGroup: true)
  await send(
    'RESULT',
    {
      accountId: 'acc_join',
      token: active.token,
      status: 'skipped',
      autoJoinedGroup: true,
      note: '🤝 Đã tự động bấm Tham gia nhóm (đang chờ quản trị viên phê duyệt — giữ lại nhóm trong danh sách).'
    },
    { id: 'test', tab: { id: active.tabId } }
  );

  assert.equal(data.campaigns.acc_join.autoJoinedCount, 1);
  assert.equal(data.campaigns.acc_join.jobs[0].autoJoinedGroup, true);
  // Group must NOT be deleted because autoJoinedGroup is true
  assert.equal(data.accounts[0].groups.includes('https://facebook.com/groups/join_a'), true);

  // Quota is 50% of 2 jobs = 1 -> next job must NOT allow auto-join anymore
  const { shouldAllowAutoJoinOnJob } = await import('../core.js');
  assert.equal(shouldAllowAutoJoinOnJob(data.campaigns.acc_join), false);

  await send('STOP_ALL');
});

test('POST_COMMENT_START validates keyword_search mode requires searchKeywords and starts cleanly when provided', async () => {
  resetMockState();
  data.accounts = [
    { id: 'acc_kw', name: 'Nick Săn Bài', type: 'personal', cookies: 'c_user=1000123456; xs=valid_xs_cookie_value_123456' }
  ];

  const badRes = await send('POST_COMMENT_START', {
    accountIds: ['acc_kw'],
    config: { mode: 'keyword_search', commentText: 'Chúc mừng khai trương!', searchKeywords: '' }
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /từ khóa/i);

  const okRes = await send('POST_COMMENT_START', {
    accountIds: ['acc_kw'],
    config: {
      mode: 'keyword_search',
      commentText: 'Chúc mừng khai trương!',
      searchKeywords: 'khai trương\nchuyển nhà',
      searchLocations: '',
      excludeKeywords: 'lắp wifi, fpt',
      postCountPerAccount: 5
    }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.started, true);
  assert.equal(okRes.targetPostsTotal, 5);
  assert.equal(data.postCommentConfig.mode, 'keyword_search');
  assert.equal(data.postCommentConfig.searchKeywords, 'khai trương\nchuyển nhà');
  await send('POST_COMMENT_STOP');
});

test('POST_COMMENT_START restricts execution to Admin role only and rejects member/intern accounts', async () => {
  resetMockState();
  const futureExpiry = new Date(Date.now() + 30 * 86400000).toISOString();

  // Member bị chặn
  data.license = { username: 'nhanvien_01', role: 'member', expiry: futureExpiry };
  const memberRes = await send('POST_COMMENT_START', {
    accountIds: ['acc1'],
    config: { commentText: 'Up bài ạ', postCountPerAccount: 3 }
  });
  assert.equal(memberRes.ok, false);
  assert.match(memberRes.error, /Admin/i);

  // Intern bị chặn
  data.license = { username: 'tts_01', role: 'intern', expiry: futureExpiry };
  const internRes = await send('POST_COMMENT_START', {
    accountIds: ['acc1'],
    config: { commentText: 'Up bài ạ', postCountPerAccount: 3 }
  });
  assert.equal(internRes.ok, false);
  assert.match(internRes.error, /Admin/i);

  // Admin được phép chạy
  data.license = { username: 'nguyentrucduy', role: 'admin', expiry: futureExpiry };
  const adminRes = await send('POST_COMMENT_START', {
    accountIds: ['acc1'],
    config: { commentText: 'Up bài ạ', postCountPerAccount: 3 }
  });
  assert.equal(adminRes.ok, true);
  assert.equal(adminRes.started, true);
  await send('POST_COMMENT_STOP');
});

test('extractSearchPostsDomScript extracts lazy href="#" posts via React Fiber URL/creation_time and filters old posts', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('function extractSearchPostsDomScript(');
  const end = workerSrc.indexOf('\nasync function startPostCommentCampaign(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  const nowSec = Math.floor(Date.now() / 1000);
  const makeCard = ({ text, href = '#', ariaLabel = '', fiber = null, heading = 'Quán Cà Phê Mới' }) => {
    const link = {
      getAttribute: (k) => (k === 'href' ? href : (k === 'aria-label' ? ariaLabel : '')),
      innerText: ariaLabel,
      textContent: ariaLabel,
      dispatchEvent: () => {}
    };
    const card = {
      innerText: text,
      textContent: text,
      parentElement: { closest: () => null },
      querySelectorAll: (sel) => (sel.includes('a[') ? [link] : []),
      querySelector: (sel) => (sel.includes('h2') ? { innerText: heading, textContent: heading } : null)
    };
    if (fiber) card.__reactFiber$test = fiber;
    return card;
  };

  const recentFiberCard = makeCard({
    text: 'Quán Cà Phê Mới\nSắp khai trương cơ sở mới tại Đà Nẵng, mời mọi người ghé ủng hộ!',
    href: '#',
    fiber: {
      memoizedProps: {
        story: {
          wwwURL: 'https://www.facebook.com/quancafemoi/posts/pfbid012345',
          creation_time: nowSec - 7200
        }
      },
      return: null
    }
  });
  const oldFiberCard = makeCard({
    text: 'Shop Cũ\nKhai trương tuần trước cảm ơn quý khách đã ghé thăm!',
    href: '#',
    fiber: {
      memoizedProps: {
        story: {
          wwwURL: 'https://www.facebook.com/shopcu/posts/pfbid099999',
          creation_time: nowSec - 5 * 86400
        }
      },
      return: null
    }
  });
  const shareCard = makeCard({
    text: 'Hội Chuyển Nhà\nMình mới chuyển nhà sang quận Sơn Trà, cần tư vấn dịch vụ.',
    href: 'https://www.facebook.com/share/p/1XyZ98765/',
    ariaLabel: 'Hôm qua lúc 10:00'
  });

  const ctx = {
    location: { origin: 'https://www.facebook.com' },
    URL,
    Date,
    Math,
    Set,
    Array,
    Object,
    String,
    Number,
    MouseEvent: class {},
    FocusEvent: class {},
    window: { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1', fontSize: '13px', position: 'static' }) },
    document: {
      body: { scrollHeight: 2400 },
      querySelectorAll: (sel) => (sel === '[role="article"]' ? [recentFiberCard, oldFiberCard, shareCard] : []),
      querySelector: () => null
    }
  };
  vm.runInNewContext(fnSrc, ctx);
  const res = ctx.extractSearchPostsDomScript(10, [], ['khai trương', 'chuyển nhà'], ['viettel', 'fpt'], 'khai trương', 2);

  assert.equal(res.posts.length, 2);
  assert.equal(res.posts[0].postUrl, 'https://www.facebook.com/quancafemoi/posts/pfbid012345');
  assert.equal(res.posts[0].postKey, 'post/quancafemoi/pfbid012345');
  assert.equal(res.posts[1].postUrl, 'https://www.facebook.com/share/p/1XyZ98765/');
  assert.equal(res.stats.tooOld, 1);
});

test('extractSearchPostsDomScript + openSearchPostCardCommentDomScript support direct in-page commenting when href="#" and no Fiber URL exists', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('function extractSearchPostsDomScript(');
  const end = workerSrc.indexOf('\nasync function startPostCommentCampaign(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  let dialogOpen = false;
  const attrs = {};
  const commentBtn = {
    isConnected: true,
    innerText: 'Bình luận',
    textContent: 'Bình luận',
    getAttribute: (k) => (k === 'aria-label' ? 'Viết bình luận' : ''),
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    scrollIntoView: () => {},
    dispatchEvent: () => {},
    click: () => { dialogOpen = true; }
  };
  const lazyLink = {
    getAttribute: (k) => (k === 'href' ? '#' : (k === 'aria-label' ? '3 giờ trước' : '')),
    innerText: '3 giờ',
    textContent: '3 giờ',
    dispatchEvent: () => {}
  };
  const card = {
    isConnected: true,
    innerText: 'Spa Hoa Hồng\n3 giờ\nChính thức khai-trương chi nhánh mới hôm nay, ưu đãi 50%!',
    textContent: 'Spa Hoa Hồng\n3 giờ\nChính thức khai-trương chi nhánh mới hôm nay, ưu đãi 50%!',
    parentElement: { closest: () => null },
    getAttribute: (k) => attrs[k] || '',
    setAttribute: (k, v) => { attrs[k] = v; },
    scrollIntoView: () => {},
    querySelectorAll: (sel) => {
      if (sel.includes('a[')) return [lazyLink];
      if (sel.includes('button')) return [commentBtn];
      return [];
    },
    querySelector: (sel) => (sel.includes('h2') ? { innerText: 'Spa Hoa Hồng', textContent: 'Spa Hoa Hồng' } : null)
  };
  const dialogBox = {
    isConnected: true,
    getAttribute: (k) => (k === 'aria-label' ? 'Viết bình luận công khai...' : ''),
    getBoundingClientRect: () => ({ width: 320, height: 40 })
  };
  const dialogEl = {
    querySelectorAll: (sel) => {
      if (sel.includes('textbox')) return [dialogBox];
      if (sel.includes('a[href]')) return [{ getAttribute: () => '/spahoahong/posts/pfbid0777888' }];
      return [];
    }
  };

  const ctx = {
    location: { origin: 'https://www.facebook.com', href: 'https://www.facebook.com/search/posts/?q=khai+truong' },
    URL,
    Date,
    Math,
    Set,
    Array,
    Object,
    String,
    Number,
    Promise,
    setTimeout,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', fontSize: '13px', position: 'static' }),
    MouseEvent: class {},
    FocusEvent: class {},
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', fontSize: '13px', position: 'static' }) },
    document: {
      body: { scrollHeight: 1800, innerText: 'Kết quả tìm kiếm bài viết' },
      querySelectorAll: (sel) => {
        if (sel === '[role="article"]') return [card];
        if (sel === '[role="dialog"]') return dialogOpen ? [dialogEl] : [];
        return [];
      },
      querySelector: (sel) => {
        if (sel.includes('data-ntd-kw-card-id') && attrs['data-ntd-kw-card-id']) return card;
        if (sel === '[role="dialog"]' && dialogOpen) return dialogEl;
        return null;
      }
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const extracted = ctx.extractSearchPostsDomScript(5, [], ['khai trương'], ['viettel'], 'khai trương', 2);
  assert.equal(extracted.posts.length, 1);
  assert.equal(extracted.posts[0].canInlineComment, true);
  assert.ok(extracted.posts[0].cardDomId);
  assert.match(extracted.posts[0].postKey, /^card\//);

  const opened = await ctx.openSearchPostCardCommentDomScript(extracted.posts[0].cardDomId);
  assert.equal(opened.opened, true);
  assert.equal(opened.mode, 'dialog');
  assert.equal(opened.resolvedPostUrl, 'https://www.facebook.com/spahoahong/posts/pfbid0777888');
});

test('extractSearchPostsDomScript strictly rejects old posts like "6 tháng 12 lúc 18:00" even when caption says "Hôm nay khai trương" and fails closed on unknown age', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('function extractSearchPostsDomScript(');
  const end = workerSrc.indexOf('\nasync function startPostCommentCampaign(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  const makeSimpleCard = ({ headerLines, bodyText, linkAria = '' }) => {
    const fullText = `${headerLines}\n${bodyText}`;
    const btn = {
      isConnected: true,
      innerText: 'Bình luận',
      textContent: 'Bình luận',
      getAttribute: (k) => (k === 'aria-label' ? 'Bình luận' : ''),
      getBoundingClientRect: () => ({ width: 80, height: 32 })
    };
    const link = {
      getAttribute: (k) => (k === 'href' ? '#' : (k === 'aria-label' ? linkAria : '')),
      innerText: linkAria,
      textContent: linkAria,
      dispatchEvent: () => {}
    };
    return {
      isConnected: true,
      innerText: fullText,
      textContent: fullText,
      parentElement: { closest: () => null },
      getAttribute: () => '',
      setAttribute: () => {},
      querySelectorAll: (sel) => {
        if (sel.includes('a[')) return [link];
        if (sel.includes('button')) return [btn];
        return [];
      },
      querySelector: () => null
    };
  };

  // 1. Exact user bug: old post ("6 tháng 12 lúc 18:00") whose caption contains "Hôm nay khai trương"
  const oldDec6Card = makeSimpleCard({
    headerLines: 'Kính Mắt Anna\n6 tháng 12 lúc 18:00 · ',
    bodyText: 'Hôm nay khai trương cơ sở mới giảm giá 50% toàn bộ gọng kính!',
    linkAria: '6 tháng 12 lúc 18:00'
  });

  // 2. Unknown timestamp card whose caption says "Hôm nay khai trương" -> MUST fail-closed (rejected!)
  const unknownAgeCard = makeSimpleCard({
    headerLines: 'Shop Bí Ẩn',
    bodyText: 'Hôm nay khai trương cửa hàng mới cực lớn, mời mọi người ghé chơi!',
    linkAria: ''
  });

  // 3. Fresh post ("Hôm qua lúc 18:00") -> MUST be accepted!
  const freshYesterdayCard = makeSimpleCard({
    headerLines: 'Tiệm Bánh Mới\nHôm qua lúc 18:00 · ',
    bodyText: 'Chính thức khai trương tiệm bánh tại Đà Nẵng!',
    linkAria: 'Hôm qua lúc 18:00'
  });

  const ctx = {
    location: { origin: 'https://www.facebook.com' },
    URL,
    Date,
    Math,
    Set,
    Array,
    Object,
    String,
    Number,
    MouseEvent: class {},
    FocusEvent: class {},
    window: { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1', fontSize: '13px', position: 'static' }) },
    document: {
      body: { scrollHeight: 2000 },
      querySelectorAll: (sel) => (sel === '[role="article"]' ? [oldDec6Card, unknownAgeCard, freshYesterdayCard] : []),
      querySelector: () => null
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const res = ctx.extractSearchPostsDomScript(10, [], ['khai trương'], ['viettel'], 'khai trương', 2);
  assert.equal(res.posts.length, 1);
  assert.match(res.posts[0].snippet, /Tiệm Bánh Mới/);
  assert.equal(res.stats.tooOld, 2);
});

test('enableRecentPostsFilterDomScript toggles "Bài viết mới đây" ON and selects "Bài viết của" -> "Bài viết công khai"', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('async function enableRecentPostsFilterDomScript(');
  const end = workerSrc.indexOf('\nfunction extractSearchPostsDomScript(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  let allExpanded = false;
  let allClickCount = 0;
  let recentChecked = false;
  let recentClickCount = 0;
  let dropdownOpen = false;
  let postsFromClickCount = 0;
  let publicSelected = false;
  let publicClickCount = 0;

  const allTabBtn = {
    isConnected: true,
    innerText: 'Tất cả',
    textContent: 'Tất cả',
    closest: (sel) => {
      if (sel.includes('role="main"')) return { role: 'main' };
      if (sel.includes('role="button"')) return allTabBtn;
      return null;
    },
    getAttribute: () => '',
    getBoundingClientRect: () => ({ left: 24, width: 160, height: 36 }),
    scrollIntoView: () => {},
    click: () => { allClickCount++; allExpanded = true; }
  };

  const recentSwitch = {
    isConnected: true,
    get checked() { return recentChecked; },
    getAttribute: (k) => (k === 'aria-checked' ? String(recentChecked) : (k === 'aria-label' ? 'Bài viết mới đây' : '')),
    getBoundingClientRect: () => ({ left: 24, width: 40, height: 22 }),
    scrollIntoView: () => {},
    dispatchEvent: () => {},
    click: () => { recentClickCount++; recentChecked = !recentChecked; }
  };

  const postsFromBtn = {
    isConnected: true,
    innerText: 'Bài viết của',
    textContent: 'Bài viết của',
    closest: () => null,
    getAttribute: () => '',
    getBoundingClientRect: () => ({ left: 24, width: 120, height: 24 }),
    scrollIntoView: () => {},
    dispatchEvent: () => {},
    click: () => { postsFromClickCount++; dropdownOpen = !dropdownOpen; }
  };

  const publicOption = {
    isConnected: true,
    innerText: 'Bài viết công khai',
    textContent: 'Bài viết công khai',
    closest: (sel) => (sel.includes('menuitem') ? publicOption : null),
    getAttribute: () => '',
    getBoundingClientRect: () => ({ left: 24, width: 140, height: 28 }),
    scrollIntoView: () => {},
    dispatchEvent: () => {},
    click: () => { publicClickCount++; publicSelected = true; dropdownOpen = false; }
  };

  const ctx = {
    Promise,
    setTimeout: (fn) => { fn(); return 0; },
    MouseEvent: class {},
    window: {
      getComputedStyle: (el) => ({
        display: 'block',
        visibility: 'visible',
        opacity: el === recentSwitch ? '0' : '1'
      })
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('a[role="link"]')) return [allTabBtn];
        if (!allExpanded) return [];
        if (sel.includes('input[type="checkbox"]') && !sel.includes('span')) return [recentSwitch];
        if (sel.includes('combobox')) return dropdownOpen ? [postsFromBtn, publicOption] : [postsFromBtn];
        return [recentSwitch, postsFromBtn];
      }
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const r = await ctx.enableRecentPostsFilterDomScript(true, true);
  assert.equal(r.allExpandedClicked, true);
  assert.equal(allClickCount, 1);
  assert.equal(r.recentClicked, true);
  assert.equal(r.publicClicked, true);
  assert.equal(r.clicked, true);
  assert.equal(recentChecked, true);
  assert.equal(recentClickCount, 1);
  assert.equal(postsFromClickCount, 1);
  assert.equal(publicClickCount, 1);
  assert.equal(publicSelected, true);
});

test('extractSearchPostsDomScript resolves group pcb/gm photo links to real group permalinks and never generates broken /posts/pcb. URLs', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('function extractSearchPostsDomScript(');
  const end = workerSrc.indexOf('\nasync function openSearchPostCardCommentDomScript(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  const makeCard = ({ text, hrefs, timeLabel = '20 phút trước' }) => {
    const btn = {
      isConnected: true,
      innerText: 'Bình luận',
      textContent: 'Bình luận',
      getAttribute: (k) => (k === 'aria-label' ? 'Bình luận' : ''),
      getBoundingClientRect: () => ({ width: 80, height: 32 })
    };
    const links = hrefs.map((h, i) => ({
      getAttribute: (k) => (k === 'href' ? h.href : (k === 'aria-label' && i === 0 ? timeLabel : '')),
      innerText: h.text || '',
      textContent: h.text || '',
      dispatchEvent: () => {}
    }));
    return {
      isConnected: true,
      innerText: `${text}\n${timeLabel}`,
      textContent: `${text}\n${timeLabel}`,
      parentElement: { closest: () => null },
      getAttribute: () => '',
      setAttribute: () => {},
      querySelectorAll: (sel) => {
        if (sel.includes('a[')) return links;
        if (sel.includes('button')) return [btn];
        return [];
      },
      querySelector: () => null
    };
  };

  // Card 1: Group multi-photo post with set=pcb.<postId> -> must resolve to /groups/<gid>/permalink/<postId>/
  const pcbGroupCard = makeCard({
    text: 'Phòng Trọ Đà Nẵng\nCho thuê phòng có điện nước giá rẻ',
    hrefs: [
      { href: '/groups/199174037282039/?__cft__[0]=abc', text: 'Phòng Trọ Đà Nẵng' },
      { href: 'https://www.facebook.com/photo/?fbid=4778180735745492&set=pcb.2559272421272177', text: '' }
    ]
  });

  // Card 2: Group photo post with set=gm.<postId>&idorvanity=<gid> -> must resolve to /groups/<gid>/permalink/<postId>/
  const gmGroupCard = makeCard({
    text: 'Nhóm tìm việc\nTuyển thợ điện nước đi làm ngay',
    hrefs: [
      { href: 'https://www.facebook.com/photo/?fbid=1096593863395654&set=gm.2178039859462590&idorvanity=821813031751953', text: '' }
    ]
  });

  // Card 3: Legacy /<uid>/photos/pcb.<postId>/<photoId> in a group -> must resolve to group permalink, NEVER /<uid>/posts/pcb.<postId>
  const legacyPhotosPcbCard = makeCard({
    text: 'Phòng Trọ Đà Nẵng 2\nPhòng mới sửa điện nước đầy đủ',
    hrefs: [
      { href: '/groups/777888999/', text: 'Phòng Trọ Đà Nẵng 2' },
      { href: 'https://www.facebook.com/100079085876329/photos/pcb.28607538172256134/122249382918273/', text: '' }
    ]
  });

  // Card 4: Non-group broken /<uid>/posts/pcb.<id> -> must NOT produce broken /posts/pcb. URL (falls back to inline card key)
  const brokenNoGroupCard = makeCard({
    text: 'Trang Cá Nhân\nDịch vụ sửa điện nước tại nhà',
    hrefs: [
      { href: 'https://www.facebook.com/100079085876329/posts/pcb.999888777666', text: '' }
    ]
  });

  const ctx = {
    location: { origin: 'https://www.facebook.com' },
    URL,
    Date,
    Math,
    Set,
    Array,
    Object,
    String,
    Number,
    MouseEvent: class {},
    FocusEvent: class {},
    window: { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1', fontSize: '13px', position: 'static' }) },
    document: {
      body: { scrollHeight: 2000 },
      querySelectorAll: (sel) => (sel === '[role="article"]' ? [pcbGroupCard, gmGroupCard, legacyPhotosPcbCard, brokenNoGroupCard] : []),
      querySelector: () => null
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const res = ctx.extractSearchPostsDomScript(10, [], ['điện nước'], [], 'điện nước', 2);
  assert.equal(res.posts.length, 4);
  assert.equal(res.posts[0].postUrl, 'https://www.facebook.com/groups/199174037282039/permalink/2559272421272177/');
  assert.equal(res.posts[1].postUrl, 'https://www.facebook.com/groups/821813031751953/permalink/2178039859462590/');
  assert.equal(res.posts[2].postUrl, 'https://www.facebook.com/groups/777888999/permalink/28607538172256134/');
  assert.equal(res.posts[3].postUrl, '');
  assert.equal(res.posts[3].canInlineComment, true);
  assert.equal(res.posts.some(p => /\/posts\/pcb\./i.test(p.postUrl)), false);

  // Passing legacy photo fbid key in excludeKeys must still dedupe the upgraded group permalink post via altKeys
  const deduped = ctx.extractSearchPostsDomScript(10, ['fbid/4778180735745492'], ['điện nước'], [], 'điện nước', 2);
  assert.equal(deduped.posts.some(p => p.postUrl.includes('2559272421272177')), false);
});

test('executeCommentOnPostDomScript ignores hidden 0x0 Messenger dialog and skips already-commented post in real dialog', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('async function executeCommentOnPostDomScript(');
  const end = workerSrc.indexOf('async function appendPostCommentLog(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  let sendClicked = 0;
  const hiddenMessengerDlg = {
    isConnected: true,
    getAttribute: (k) => (k === 'aria-label' ? 'Messenger' : (k === 'role' ? 'dialog' : '')),
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    querySelectorAll: () => []
  };

  const existingCommentNode = {
    innerText: 'Hỗ trợ lắp đặt wifi 6 FPT trả theo tháng cho nhà thuê, sinh viên',
    textContent: 'Hỗ trợ lắp đặt wifi 6 FPT trả theo tháng cho nhà thuê, sinh viên',
    closest: () => null,
    contains: () => false
  };

  const realPostDlg = {
    isConnected: true,
    getAttribute: (k) => (k === 'role' ? 'dialog' : ''),
    getBoundingClientRect: () => ({ width: 700, height: 610 }),
    querySelectorAll: (sel) => (sel.includes('[role="article"]') ? [existingCommentNode] : [])
  };

  const box = {
    isConnected: true,
    innerText: '',
    textContent: '',
    getAttribute: (k) => (k === 'aria-label' ? 'Bình luận dưới tên Sang Trương' : ''),
    getBoundingClientRect: () => ({ width: 400, height: 36 }),
    closest: (sel) => (sel === '[role="dialog"]' ? realPostDlg : null),
    contains: () => false,
    focus: () => {},
    click: () => { sendClicked++; }
  };

  const ctx = {
    Promise,
    setTimeout: (fn) => { fn(); return 0; },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: {
      body: { innerText: 'Bài viết công khai', querySelectorAll: () => [] },
      querySelector: (sel) => (sel === '[role="dialog"]' ? hiddenMessengerDlg : null),
      querySelectorAll: (sel) => {
        if (sel === '[role="dialog"]') return [hiddenMessengerDlg, realPostDlg];
        if (sel.includes('[role="textbox"]')) return [box];
        return [];
      }
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const res = await ctx.executeCommentOnPostDomScript('Hỗ trợ lắp đặt wifi 6 FPT trả theo tháng cho nhà thuê, sinh viên');
  assert.equal(res.status, 'skipped');
  assert.match(res.note, /đã bình luận/i);
  assert.equal(sendClicked, 0);
});

test('executeCommentOnPostDomScript waits past optimistic "Đang viết..." and catches Facebook "Không thể đăng bình luận của bạn" instead of faking success', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('async function executeCommentOnPostDomScript(');
  const end = workerSrc.indexOf('async function appendPostCommentLog(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  let tick = 0;
  const dialog = {
    isConnected: true,
    innerText: 'Bài viết công khai',
    getAttribute: (k) => (k === 'role' ? 'dialog' : ''),
    getBoundingClientRect: () => ({ width: 700, height: 600 }),
    querySelectorAll: () => []
  };

  let boxText = '';
  const sendBtn = {
    isConnected: true,
    disabled: false,
    getAttribute: (k) => (k === 'aria-label' ? 'Đăng bình luận' : (k === 'aria-disabled' ? 'false' : null)),
    getBoundingClientRect: () => ({ width: 28, height: 28 }),
    closest: (sel) => (sel === '#focused-state-composer-submit' ? sendBtn : null),
    contains: () => false,
    querySelector: () => ({ tagName: 'SVG' }),
    dispatchEvent: () => {},
    click: () => {
      // Facebook optimistically clears box and renders "Đang viết..." first, then fails with "Không thể đăng bình luận của bạn"
      boxText = '';
      dialog.innerText = 'Bài viết công khai · Đang viết...';
    }
  };

  const form = {
    isConnected: true,
    innerText: '',
    getAttribute: () => null,
    querySelector: (sel) => (sel.includes('focused-state-composer-submit') ? sendBtn : null),
    querySelectorAll: () => [sendBtn]
  };

  const box = {
    isConnected: true,
    get innerText() { return boxText; },
    get textContent() { return boxText; },
    getAttribute: (k) => (k === 'aria-label' ? 'Viết bình luận công khai…' : ''),
    getBoundingClientRect: () => ({ width: 420, height: 24 }),
    closest: (sel) => (sel === 'form' ? form : (sel === '[role="dialog"]' ? dialog : null)),
    contains: () => false,
    querySelector: () => null,
    focus: () => {},
    click: () => {},
    scrollIntoView: () => {},
    dispatchEvent: () => {},
    __reactProps$test: {
      onPaste: (e) => { boxText = e.clipboardData.getData('text/plain'); }
    }
  };

  const ctx = {
    Promise,
    setTimeout: (fn) => {
      tick++;
      if (tick >= 8 && dialog.innerText.includes('Đang viết...')) {
        dialog.innerText = 'Bài viết công khai · Không thể đăng bình luận của bạn. Thử lạiChỉnh sửaBáo cáo lỗi';
      }
      fn();
      return 0;
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    DataTransfer: class {
      constructor() { this.m = {}; }
      setData(k, v) { this.m[k] = v; }
      getData(k) { return this.m[k] || ''; }
    },
    window: { getSelection: () => null },
    document: {
      body: { innerText: 'Bài viết công khai', querySelectorAll: () => [] },
      querySelector: (sel) => (sel === '[role="dialog"]' ? dialog : (sel.includes('focused-state-composer-submit') ? sendBtn : null)),
      querySelectorAll: (sel) => {
        if (sel === '[role="dialog"]') return [dialog];
        if (sel.includes('[role="textbox"]')) return [box];
        return [];
      }
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const res = await ctx.executeCommentOnPostDomScript('Hỗ trợ lắp wifi 6 FPT 0935626841');
  assert.equal(res.status, 'error');
  assert.equal(res.postRejected, true);
  assert.match(res.note, /Không thể đăng bình luận/i);
});

test('extractFbCommentDetailDomScript extracts comments with Vietnamese "Bình luận dưới tên ... vào ..." and "Phản hồi bình luận của ... dưới tên ... vào ..." aria-labels', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('async function extractFbCommentDetailDomScript(');
  const end = workerSrc.indexOf('async function waitForTabCompleteAndSettle(', start);
  assert.ok(start > 0 && end > start);
  const fnSrc = workerSrc.slice(start, end);

  const makeDirNode = (txt, parentArt) => ({
    innerText: txt,
    textContent: txt,
    querySelector: () => null,
    closest: (sel) => (sel === '[role="article"]' ? parentArt : null)
  });

  const replyArt = {
    isConnected: true,
    getAttribute: (k) => (k === 'role' ? 'article' : (k === 'aria-label' ? 'Phản hồi bình luận của Sang Trương dưới tên Lắp Đặt Internet Đà Nẵng vào 4 giờ trước' : '')),
    parentElement: { closest: () => null },
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const replyNodes = [
    makeDirNode('Lắp Đặt Internet Đà Nẵng', replyArt),
    makeDirNode('Thứ Sáu, 18 Tháng 12, 2026 lúc 10:49', replyArt),
    makeDirNode('Tác giả', replyArt),
    makeDirNode('của tác giả', replyArt),
    makeDirNode('Theo dõi', replyArt),
    makeDirNode('Dạ mình check Ib giúp em', replyArt)
  ];
  replyArt.querySelectorAll = (sel) => (sel.includes('dir="auto"') ? replyNodes : []);

  const inputBox = {
    isConnected: true,
    getAttribute: (k) => (k === 'role' ? 'textbox' : (k === 'contenteditable' ? 'true' : (k === 'aria-label' ? 'Bình luận dưới tên Sang Trương' : ''))),
    parentElement: { closest: () => null },
    querySelector: () => null,
    querySelectorAll: () => []
  };

  const mainEl = {
    isConnected: true,
    querySelector: (sel) => (sel.includes('article') ? replyArt : null),
    querySelectorAll: (sel) => {
      if (sel.includes('[role="article"]')) return [replyArt, inputBox];
      return [];
    }
  };

  const ctx = {
    Promise,
    setTimeout: (fn) => { fn(); return 0; },
    location: { origin: 'https://www.facebook.com', pathname: '/reel/1038190808673695' },
    URL,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    document: {
      title: '(3) TUYỂN DỤNG HỘI AN | Bài viết mới - Facebook',
      body: mainEl,
      querySelector: (sel) => (sel === '[role="main"]' ? mainEl : null),
      querySelectorAll: () => []
    }
  };
  vm.runInNewContext(fnSrc, ctx);

  const out = await ctx.extractFbCommentDetailDomScript('Lắp Đặt Internet Đà Nẵng', '');
  assert.equal(out.commentText, 'Dạ mình check Ib giúp em');
  assert.equal(out.groupName, 'TUYỂN DỤNG HỘI AN');
});

test('FB_NOTIFY_SCAN_START closes each account tab before opening the next account tab and prevents concurrent duplicate scans', async () => {
  resetMockState();
  await send('STOP_ALL');
  await send('POST_COMMENT_STOP');
  await send('FB_NOTIFY_SCAN_STOP');
  const workerMod = await import('../worker.js');
  const idleWaitDeadline = Date.now() + 2000;
  while (Date.now() < idleWaitDeadline) {
    const active = await workerMod.getActiveFacebookProcessStatus();
    if (!active.busy) break;
    await new Promise(r => setTimeout(r, 40));
  }
  data.accounts = [
    { id: 'acc_n1', name: 'Nick 1', type: 'personal', fbId: '1000111', cookies: 'c_user=1000111; xs=xs_111' },
    { id: 'acc_n2', name: 'Nick 2', type: 'personal', fbId: '1000222', cookies: 'c_user=1000222; xs=xs_222' },
    { id: 'acc_n3', name: 'Nick 3', type: 'personal', fbId: '1000333', cookies: 'c_user=1000333; xs=xs_333' }
  ];

  const origCreate = chrome.tabs.create;
  const origRemove = chrome.tabs.remove;
  const origGet = chrome.tabs.get;
  const eventsLog = [];
  const openTabs = new Set();
  let maxConcurrentOpen = 0;

  chrome.tabs.create = async (props = {}) => {
    const t = await origCreate(props);
    openTabs.add(t.id);
    if (openTabs.size > maxConcurrentOpen) maxConcurrentOpen = openTabs.size;
    eventsLog.push({ op: 'create', id: t.id, url: props.url || '' });
    return t;
  };
  chrome.tabs.remove = async (id) => {
    openTabs.delete(id);
    eventsLog.push({ op: 'remove', id });
    return origRemove(id);
  };
  chrome.tabs.get = async (id) => ({ id, status: 'complete', url: 'https://www.facebook.com/notifications/' });

  try {
    // 1. Bấm đúp đồng thời -> chỉ 1 tiến trình được phép chạy, tiến trình thứ 2 bị chặn ngay
    const [r1, r2] = await Promise.all([
      send('FB_NOTIFY_SCAN_START', { accountIds: [], accounts: data.accounts }),
      send('FB_NOTIFY_SCAN_START', { accountIds: [], accounts: data.accounts })
    ]);
    const okCount = [r1, r2].filter(r => r?.ok).length;
    const failCount = [r1, r2].filter(r => !r?.ok).length;
    assert.equal(okCount, 1, `Expected exactly 1 scan to start on simultaneous calls; got r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
    assert.equal(failCount, 1, 'Expected duplicate simultaneous call to be rejected');

    // Chờ vòng quét 3 tài khoản hoàn tất
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st = await send('FB_NOTIFY_SCAN_GET_STATUS');
      if (!st?.running) break;
      await new Promise(r => setTimeout(r, 30));
    }

    const finalSt = await send('FB_NOTIFY_SCAN_GET_STATUS');
    assert.equal(finalSt.running, false);

    // 2. Xác minh đúng 3 tab được mở lần lượt và tab trước LUÔN đóng trước khi mở tab sau
    const creates = eventsLog.filter(e => e.op === 'create');
    assert.equal(creates.length, 3, `Expected 3 sequential tabs created (1 per account), got ${creates.length}`);
    assert.equal(maxConcurrentOpen, 1, `Expected at most 1 tab open at any moment, got ${maxConcurrentOpen}`);
    assert.equal(openTabs.size, 0, 'Expected 0 leftover open tabs after scan finishes');

    // Kiểm tra thứ tự nghiêm ngặt: create(1) -> remove(1) -> create(2) -> remove(2) -> create(3) -> remove(3)
    const seq = eventsLog.map(e => `${e.op}:${e.id}`);
    assert.deepEqual(seq, [
      `create:${creates[0].id}`,
      `remove:${creates[0].id}`,
      `create:${creates[1].id}`,
      `remove:${creates[1].id}`,
      `create:${creates[2].id}`,
      `remove:${creates[2].id}`
    ]);

    // 3. Bấm Dừng quét khi đang chạy -> dừng ngay lượt này, đóng tab và giữ nguyên cài đặt Tự quét 1h
    data.fbNotifyAutoScanEnabled = true;
    const idleStop = await send('FB_NOTIFY_SCAN_STOP');
    assert.equal(idleStop.ok, true);
    assert.equal(idleStop.wasRunning, false);

    const startAgain = await send('FB_NOTIFY_SCAN_START', { accountIds: [], accounts: data.accounts });
    assert.equal(startAgain.ok, true);
    await new Promise(r => setTimeout(r, 60));
    const midStop = await send('FB_NOTIFY_SCAN_STOP');
    assert.equal(midStop.ok, true);
    assert.equal(midStop.stopped, true);
    assert.equal(midStop.wasRunning, true);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(openTabs.size, 0, 'Expected 0 open tabs after stopping current round');
    assert.equal(data.fbNotifyAutoScanEnabled, true, 'Stopping current round must NOT disable 1h auto-scan setting');
  } finally {
    chrome.tabs.create = origCreate;
    chrome.tabs.remove = origRemove;
    chrome.tabs.get = origGet;
  }
});

test('FB_NOTIFY_SCAN recovers persisted orphan tabs, retries transient tabs.remove errors, and closes spawned child/bg FB tabs without closing pre-existing user tabs', async () => {
  resetMockState();
  await send('STOP_ALL');
  await send('FB_NOTIFY_SCAN_STOP');

  data.accounts = [
    { id: 'acc_r1', name: 'Nick Retry 1', type: 'personal', fbId: '1000444', cookies: 'c_user=1000444; xs=xs_444' },
    { id: 'acc_r2', name: 'Nick Retry 2', type: 'personal', fbId: '1000555', cookies: 'c_user=1000555; xs=xs_555' }
  ];
  // Giả lập 2 tab bị bỏ sót từ phiên trước khi Service Worker bị tắt ngang
  data.fbNotifyScanTrackedTabIds = [9001, 9002];

  const origCreate = chrome.tabs.create;
  const origRemove = chrome.tabs.remove;
  const origGet = chrome.tabs.get;
  const origQuery = chrome.tabs.query;

  const liveTabs = new Map([
    [7000, { id: 7000, active: true, url: 'https://www.facebook.com/' }], // Tab Facebook người dùng mở sẵn trước khi quét
    [9001, { id: 9001, active: false, url: 'https://www.facebook.com/notifications/' }], // Tab mồ côi cũ
    [9002, { id: 9002, active: false, url: 'https://www.facebook.com/vannn.anhh/about/' }] // Tab mồ côi cũ
  ]);
  const removeAttempts = new Map();
  let nextTabId = 9100;
  let injectedChildForFirstAcc = false;

  chrome.tabs.query = async () => Array.from(liveTabs.values());
  chrome.tabs.get = async (id) => {
    const t = liveTabs.get(id);
    if (!t) throw new Error(`No tab with id: ${id}`);
    return t;
  };
  chrome.tabs.create = async (props = {}) => {
    const id = ++nextTabId;
    const tab = { id, active: Boolean(props.active), url: props.url || 'https://www.facebook.com/notifications/', status: 'complete' };
    liveTabs.set(id, tab);
    // Ở nick đầu tiên, giả lập Facebook bật thêm 1 tab con (openerTabId) và 1 tab FB chạy ngầm phát sinh
    if (!injectedChildForFirstAcc) {
      injectedChildForFirstAcc = true;
      liveTabs.set(9501, { id: 9501, openerTabId: id, active: false, url: 'https://www.facebook.com/vannn.anhh/about/?fb_profile_edit_entry_point=1' });
      liveTabs.set(9502, { id: 9502, active: false, url: 'https://www.facebook.com/groups/extra_popup' });
    }
    return tab;
  };
  chrome.tabs.remove = async (id) => {
    const count = (removeAttempts.get(id) || 0) + 1;
    removeAttempts.set(id, count);
    // Giả lập lỗi Chrome "Tabs cannot be edited right now" ở 2 lần đầu cho tab quét đầu tiên (9101)
    if (id === 9101 && count <= 2) {
      throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    }
    liveTabs.delete(id);
  };

  try {
    const startRes = await send('FB_NOTIFY_SCAN_START', { accountIds: [], accounts: data.accounts });
    assert.equal(startRes.ok, true);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st = await send('FB_NOTIFY_SCAN_GET_STATUS');
      if (!st?.running) break;
      await new Promise(r => setTimeout(r, 30));
    }

    // 1. Tab mồ côi 9001 & 9002, tab quét 9101 (dù lỗi 2 lần đầu) & 9102, tab con 9501 & tab phát sinh 9502 đều phải bị đóng sạch
    assert.equal(liveTabs.has(9001), false, 'Orphan tab 9001 must be closed');
    assert.equal(liveTabs.has(9002), false, 'Orphan tab 9002 must be closed');
    assert.equal(liveTabs.has(9101), false, 'Scan tab 9101 must be closed after retrying transient remove error');
    assert.equal(liveTabs.has(9102), false, 'Scan tab 9102 must be closed');
    assert.equal(liveTabs.has(9501), false, 'Child opener tab 9501 must be closed');
    assert.equal(liveTabs.has(9502), false, 'Spawned background FB tab 9502 must be closed');
    assert.ok((removeAttempts.get(9101) || 0) >= 3, 'Expected safeRemoveFbTab to retry tab 9101 after transient errors');

    // 2. Tab người dùng mở sẵn trước khi quét (7000) PHẢI được giữ nguyên
    assert.equal(liveTabs.has(7000), true, 'Pre-existing user Facebook tab 7000 must be preserved');

    // 3. Danh sách tab theo dõi trong storage phải rỗng sau khi xong
    assert.deepEqual(data.fbNotifyScanTrackedTabIds, []);
  } finally {
    chrome.tabs.create = origCreate;
    chrome.tabs.remove = origRemove;
    chrome.tabs.get = origGet;
    chrome.tabs.query = origQuery;
  }
});

test('web_adapter blocks FB_NOTIFY_* embedded fallback and forwards 10-digit Chrome tabId (>= 1e9) to UNIVERSAL_TABS_REMOVE', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const adapterSrc = fs.readFileSync(new URL('../web_adapter.js', import.meta.url), 'utf8');
  const lsMap = new Map();
  const fakeDoc = { documentElement: { dataset: {} }, addEventListener() {} };
  const extCalls = [];
  const fakeWin = {
    __NTD_SKIP_EMBEDDED_WORKER__: true,
    location: { href: 'https://nguyentrucduy21052001-hub.github.io/notifications.html' },
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    dispatchEvent() {},
    chrome: { runtime: {} },
    localStorage: {
      get length() { return lsMap.size; },
      key(i) { return Array.from(lsMap.keys())[i] ?? null; },
      getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
      setItem(k, v) { lsMap.set(k, String(v)); },
      removeItem(k) { lsMap.delete(k); }
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    setTimeout,
    clearTimeout,
    console
  };
  const ctx = vm.createContext({ window: fakeWin, document: fakeDoc, localStorage: fakeWin.localStorage, setTimeout, clearTimeout, console });
  vm.runInContext(adapterSrc, ctx);

  // 1. Khi Extension không phản hồi, FB_NOTIFY_SCAN_START không được rơi xuống embedded worker
  let embeddedInvoked = false;
  fakeWin.chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'FB_NOTIFY_SCAN_START') embeddedInvoked = true;
  });
  fakeWin.chrome.runtime.sendToExtension = async (msg) => {
    extCalls.push(msg);
    if (msg.type === 'FB_NOTIFY_SCAN_START') {
      return { ok: false, extensionUnavailable: true, error: 'Extension Runner timeout' };
    }
    if (msg.type === 'UNIVERSAL_TABS_CREATE') {
      return { ok: true, tabId: 1847293012 }; // 10-digit modern Chrome tabId >= 1e9
    }
    return { ok: true };
  };

  const scanRes = await new Promise(resolve => fakeWin.chrome.runtime.sendMessage({ type: 'FB_NOTIFY_SCAN_START' }, resolve));
  assert.equal(scanRes.ok, false);
  assert.equal(scanRes.webFallback, true);
  assert.equal(embeddedInvoked, false, 'FB_NOTIFY_SCAN_START must never fall through to embedded web worker');

  // 2. Chrome tabId 10 chữ số (>= 1,000,000,000) vẫn phải được chuyển tiếp sang UNIVERSAL_TABS_REMOVE / UPDATE / GET
  const created = await fakeWin.chrome.tabs.create({ url: 'https://www.facebook.com/notifications/', active: false });
  assert.equal(created.id, 1847293012);
  await fakeWin.chrome.tabs.update(1847293012, { autoDiscardable: false });
  await fakeWin.chrome.tabs.remove(1847293012);

  assert.ok(extCalls.some(c => c.type === 'UNIVERSAL_TABS_UPDATE' && c.tabId === 1847293012), 'Expected 10-digit tabId to forward UNIVERSAL_TABS_UPDATE');
  assert.ok(extCalls.some(c => c.type === 'UNIVERSAL_TABS_REMOVE' && c.tabId === 1847293012), 'Expected 10-digit tabId to forward UNIVERSAL_TABS_REMOVE');
});

test('extractFbNotificationsDomScript ignores old weekday/week notifications even when comment text contains 24h/100m, and parses "27 phút · Page"', async () => {
  const workerMod = await import('../worker.js');
  const prevDoc = globalThis.document;
  const makeRow = ({ href, sender, innerText }) => {
    const strong = { innerText: sender };
    const anchor = {
      href,
      isConnected: true,
      innerText,
      getAttribute: (k) => (k === 'href' ? href : ''),
      getBoundingClientRect: () => ({ width: 320, height: 48 }),
      closest: () => row
    };
    const row = {
      innerText,
      querySelector: (sel) => (sel.includes('strong') ? strong : null),
      querySelectorAll: () => []
    };
    return { row, anchor };
  };

  const oldSat = makeRow({
    href: 'https://www.facebook.com/groups/g1/posts/p1/?comment_id=c_sat',
    sender: 'Vinh Quang',
    innerText: 'Vinh Quang đã bình luận về bài viết của bạn: "Hỗ trợ lắp 24h cách 100m ko"\nThứ 7 lúc 14:20'
  });
  const oldWeek = makeRow({
    href: 'https://www.facebook.com/groups/g1/posts/p2/?comment_id=c_wk',
    sender: 'Minh Anh',
    innerText: 'Minh Anh đã bình luận về bài viết của bạn: "Lắp nhanh 1h nhé"\n1 tuần'
  });
  const freshDot = makeRow({
    href: 'https://www.facebook.com/reel/990126190471925/?comment_id=c_fresh',
    sender: 'THanh Đặng',
    innerText: 'THanh Đặng và Ngoc Duc đã bình luận về thước phim của bạn.\n27 phút · May 10'
  });
  const oldEnDate = makeRow({
    href: 'https://www.facebook.com/groups/g1/posts/p3/?comment_id=c_old_en',
    sender: 'John Doe',
    innerText: 'John Doe commented on your post: "Need wifi install in 2h"\nMay 10 at 2:30 PM'
  });
  const oldEnWeek = makeRow({
    href: 'https://www.facebook.com/groups/g1/posts/p4/?comment_id=c_old_en_wk',
    sender: 'Jane Smith',
    innerText: 'Jane Smith commented on your post: "Call me in 10m"\na week ago'
  });
  const freshEnHour = makeRow({
    href: 'https://www.facebook.com/groups/g1/posts/p5/?comment_id=c_en_hr',
    sender: 'Alex Tran',
    innerText: 'Alex Tran commented on your post: "Price please"\nabout an hour ago'
  });

  const anchors = [oldSat.anchor, oldWeek.anchor, oldEnDate.anchor, oldEnWeek.anchor, freshDot.anchor, freshEnHour.anchor];
  globalThis.document = {
    body: { innerText: anchors.map(a => a.innerText).join('\n') },
    querySelector: (sel) => {
      if (sel === '[role="main"]') return { querySelectorAll: () => anchors };
      if (sel === '[role="listitem"] a[href]') return anchors[0];
      return null;
    }
  };

  try {
    const res = await workerMod.extractFbNotificationsDomScript('Anh Tú', 'personal', []);
    assert.equal(res.length, 2, `Expected only the 27-min & 1h notifications to pass 24h filter, got ${JSON.stringify(res)}`);
    assert.equal(res[0].commentId, 'c_fresh');
    assert.equal(res[0].timeLabel, '27 phút');
    assert.equal(res[1].commentId, 'c_en_hr');
    assert.equal(res[1].timeLabel, 'about an hour ago');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Chotcare scanner lifecycle: login, launch monitor+work tabs, strict monitorTabId context, report dedup & Zalo Bot send, stop', async () => {
  resetMockState();
  const origCreate = chrome.tabs.create;
  const origGet = chrome.tabs.get;
  const origFetch = globalThis.fetch;
  const createdTabs = new Map();
  const zaloSentTexts = [];

  chrome.tabs.create = async (props = {}) => {
    const t = await origCreate(props);
    createdTabs.set(t.id, { ...t, url: props.url || t.url });
    return createdTabs.get(t.id);
  };
  chrome.tabs.get = async (id) => createdTabs.get(id) || { id, status: 'complete', url: 'https://facebook.com/groups/a' };
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('bot-api.zaloplatforms.com') && String(url).includes('/sendMessage')) {
      const body = JSON.parse(opts.body);
      zaloSentTexts.push(body.text);
      return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 'm1' } }; } };
    }
    return origFetch(url, opts);
  };

  try {
    const futureExpiry = new Date(Date.now() + 30 * 86400000).toISOString();

    // 0. Member & Intern bị chặn hoàn toàn khỏi tính năng Thông báo Chotcare
    data.license = { username: 'nhanvien_01', role: 'member', expiry: futureExpiry };
    const memLaunch = await send('CHOTCARE_LAUNCH');
    assert.equal(memLaunch.ok, false);
    assert.match(memLaunch.error, /Admin/i);
    const memLogin = await send('CHOTCARE_OPEN_LOGIN');
    assert.equal(memLogin.ok, false);
    assert.match(memLogin.error, /Admin/i);

    data.license = { username: 'tts_01', role: 'intern', expiry: futureExpiry };
    const internLaunch = await send('CHOTCARE_LAUNCH');
    assert.equal(internLaunch.ok, false);
    assert.match(internLaunch.error, /Admin/i);

    // Chuyển sang Admin -> được phép dùng đầy đủ
    data.license = { username: 'nguyentrucduy', role: 'admin', expiry: futureExpiry };

    // Bước 1: Mở trang đăng nhập care.chotnhanh.vn/login
    const loginRes = await send('CHOTCARE_OPEN_LOGIN');
    assert.equal(loginRes.ok, true);
    assert.equal(createdTabs.get(loginRes.tabId)?.url, 'https://care.chotnhanh.vn/login');

    // Lưu cấu hình Bot riêng và bật quét (Bước 2)
    await send('CHOTCARE_SAVE_CONFIG', { token: 'bot_tok_123', chatId: 'chat_999' });
    const launchRes = await send('CHOTCARE_LAUNCH');
    assert.equal(launchRes.ok, true);

    const st1 = await send('CHOTCARE_GET_STATE');
    assert.equal(st1.ok, true);
    assert.equal(st1.enabled, true);
    assert.ok(st1.monitorTabId);
    assert.ok(st1.workTabId);
    assert.notEqual(st1.monitorTabId, st1.workTabId);
    assert.ok(alarms.has('chotcare-watchdog'));

    // Kiểm tra CHOTCARE_SCAN_CONTEXT: chỉ monitorTabId trả active=true
    const ctxMonitor = await send('CHOTCARE_SCAN_CONTEXT', {}, { id: 'test', tab: { id: st1.monitorTabId } });
    assert.equal(ctxMonitor.active, true);
    const ctxWork = await send('CHOTCARE_SCAN_CONTEXT', {}, { id: 'test', tab: { id: st1.workTabId } });
    assert.equal(ctxWork.active, false);

    // Gửi báo cáo hội thoại chưa đọc từ monitorTabId -> lưu alert + gửi Zalo Bot + chống trùng ID
    const rep1 = await send('CHOTCARE_SCAN_REPORT', {
      id: 'sess1:1',
      accountName: 'Zalo Sale 01',
      count: 2,
      label: 'Kiểm tra ban đầu',
      items: [
        { id: 'f1', name: 'Anh Nam', preview: 'Cho anh giá gói wifi' },
        { id: 'f2', name: 'Chị Lan', preview: 'Lắp đặt hôm nay được không?' }
      ],
      text: 'RIN CARE — Kiểm tra ban đầu\nNick: Zalo Sale 01\nCó ít nhất 2 hội thoại chưa đọc'
    }, { id: 'test', tab: { id: st1.monitorTabId } });
    assert.equal(rep1.ok, true);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(zaloSentTexts.length, 1);

    // Gửi trùng ID -> không gửi lại Zalo Bot và không tạo thêm alert trùng
    const repDup = await send('CHOTCARE_SCAN_REPORT', {
      id: 'sess1:1',
      accountName: 'Zalo Sale 01',
      count: 2,
      text: 'Duplicate'
    }, { id: 'test', tab: { id: st1.monitorTabId } });
    assert.equal(repDup.ok, true);
    assert.equal(zaloSentTexts.length, 1);

    const st2 = await send('CHOTCARE_GET_STATE');
    assert.equal(st2.alerts.length, 1);
    assert.equal(st2.alerts[0].accountName, 'Zalo Sale 01');
    assert.equal(st2.alerts[0].items.length, 2);
    assert.equal(st2.logs.length, 1);
    assert.equal(st2.logs[0].status, 'Đã gửi');

    // Đánh dấu đã xem và dừng quét
    await send('CHOTCARE_TOGGLE_ALERT_HANDLED', { id: 'sess1:1' });
    const stopRes = await send('CHOTCARE_STOP');
    assert.equal(stopRes.ok, true);
    const st3 = await send('CHOTCARE_GET_STATE');
    assert.equal(st3.enabled, false);
    assert.equal(st3.alerts[0].handled, true);

    await send('CHOTCARE_CLEAR_LOGS');
    const st4 = await send('CHOTCARE_GET_STATE');
    assert.equal(st4.alerts.length, 0);
    assert.equal(st4.logs.length, 0);
  } finally {
    chrome.tabs.create = origCreate;
    chrome.tabs.get = origGet;
    globalThis.fetch = origFetch;
  }
});

test('SYNC_DATA_TO_EXTENSION respects updatedAt timestamps when clearing 2FA, PIN, proxy, groups, and accountGroup (zero resurrection) and web_adapter has single worker import', async () => {
  const fs = await import('node:fs');
  const adapterSrc = fs.readFileSync(new URL('../web_adapter.js', import.meta.url), 'utf8');
  const workerImports = adapterSrc.match(/import\(\s*['"]\.\/worker\.js/g) || [];
  assert.equal(workerImports.length, 1, 'web_adapter.js must not have duplicate worker.js imports');
  assert.ok(adapterSrc.includes("'APPLY_PROXY'") && adapterSrc.includes("'CLEAR_PROXY'"));

  const existingAcc = {
    id: 'acc-sync-clear-1',
    fbId: '1000888777666',
    name: 'Nick Clear Test',
    email: 'old@mail.com',
    password: 'oldPassword',
    twoFactor: 'JBSWY3DPEHPK3PXP',
    messengerPin: '123456',
    proxy: '1.2.3.4:8080:u:p',
    token: 'EAAG_OLD',
    groups: 'https://www.facebook.com/groups/g1/\nhttps://www.facebook.com/groups/g2/',
    accountGroup: 'Team Old',
    emailUpdatedAt: 1000,
    passwordUpdatedAt: 1000,
    twoFactorUpdatedAt: 1000,
    messengerPinUpdatedAt: 1000,
    proxyUpdatedAt: 1000,
    tokenUpdatedAt: 1000,
    groupsUpdatedAt: 1000,
    accountGroupUpdatedAt: 1000
  };
  await chrome.storage.local.set({ accounts: [existingAcc] });

  const clearedAcc = {
    ...existingAcc,
    email: '',
    password: '',
    twoFactor: null,
    messengerPin: null,
    proxy: null,
    token: null,
    groups: '',
    accountGroup: '',
    emailUpdatedAt: 2000,
    passwordUpdatedAt: 2000,
    twoFactorUpdatedAt: 2000,
    messengerPinUpdatedAt: 2000,
    proxyUpdatedAt: 2000,
    tokenUpdatedAt: 2000,
    groupsUpdatedAt: 2000,
    accountGroupUpdatedAt: 2000
  };
  const resp = await send('SYNC_DATA_TO_EXTENSION', { data: { accounts: [clearedAcc] } });
  assert.equal(resp.ok, true);

  const { accounts: stored } = await chrome.storage.local.get('accounts');
  const updated = stored.find(a => a.id === 'acc-sync-clear-1');
  assert.ok(updated);
  assert.equal(updated.email, '');
  assert.equal(updated.password, '');
  assert.equal(updated.twoFactor, null);
  assert.equal(updated.messengerPin, null);
  assert.equal(updated.proxy, null);
  assert.equal(updated.token, null);
  assert.equal(updated.groups, '');
  assert.equal(updated.accountGroup, '');

  // Stale incoming account deleted in Extension MUST NOT resurrect, while readdedAt > tombstone MUST survive & prune tombstone
  await chrome.storage.local.set({
    accounts: [],
    deletedAccounts: { 'id_stale-del-1': 5000, 'fb_1000999888': 5000 },
    license: { username: 'test_u', role: 'admin' }
  });
  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [
        { id: 'stale-del-1', fbId: '1000999888', name: 'Stale Ghost', addedAt: 1000 }
      ]
    }
  });
  const afterStale = await chrome.storage.local.get(['accounts', 'deletedAccounts']);
  assert.equal(afterStale.accounts.length, 0, 'Stale incoming Web account must be filtered by Extension tombstone');

  await send('SYNC_DATA_TO_EXTENSION', {
    data: {
      accounts: [
        { id: 'stale-del-1', fbId: '1000999888', name: 'Reborn Acc', addedAt: 6000, readdedAt: 6000 }
      ]
    }
  });
  const afterReborn = await chrome.storage.local.get(['accounts', 'deletedAccounts']);
  assert.equal(afterReborn.accounts.length, 1, 'Re-added account with readdedAt > tombstone must survive');
  assert.equal(afterReborn.deletedAccounts['fb_1000999888'], undefined, 'Superseded tombstone must be pruned');

  // allowClearLicense: true with license: null removes license key cleanly
  await send('SYNC_DATA_TO_EXTENSION', { allowClearLicense: true, data: { license: null } });
  const afterLogout = await chrome.storage.local.get('license');
  assert.equal(afterLogout.license, undefined, 'allowClearLicense: true must remove license key from Extension storage');

  // Regression (dng_kieumtt): SYNC_DATA_TO_EXTENSION must NEVER drop an existing account with a different fbId
  // even if a legacy bug caused the incoming new account to reuse the same UUID!
  await chrome.storage.local.set({
    accounts: [
      { id: '315a19e9-dup', type: 'personal', name: 'Mai Thanh (proxy 2)', fbId: '61597112512234', email: 'thanhthanhtcdtdng@gmail.com', cookies: 'c_user=61597112512234; xs=old' }
    ],
    deletedAccounts: {}
  });
  await send('SYNC_DATA_TO_EXTENSION', {
    allowReduce: false,
    data: {
      accounts: [
        { id: '315a19e9-dup', type: 'personal', name: 'Đan Khánh', fbId: '61596814835093', email: 'tumytcdt@gmail.com', cookies: 'c_user=61596814835093; xs=new' }
      ]
    }
  });
  const afterDupId = await chrome.storage.local.get('accounts');
  assert.equal(afterDupId.accounts.length, 2, 'Both Mai Thanh and Dan Khanh must be preserved in Extension storage');
  const extMai = afterDupId.accounts.find(a => a.fbId === '61597112512234');
  const extDan = afterDupId.accounts.find(a => a.fbId === '61596814835093');
  assert.ok(extMai && extDan, 'Neither account may be dropped');
  assert.notEqual(extMai.id, extDan.id, 'Duplicate UUIDs across distinct fbIds must be split');

  // Regression: accounts.js getCurrentFacebookSession must define cookieStr before parseUniversalCookies(cookieStr)
  const accSrc = fs.readFileSync(new URL('../accounts.js', import.meta.url), 'utf8');
  assert.match(accSrc, /const cookieStr = extCookieStr \|\| \[\.\.\.cookieMap\.values\(\)\]/, 'getCurrentFacebookSession must define cookieStr');

  // Regression (double-acc): SYNC_DATA_TO_EXTENSION must merge same account whose fbId changed
  // and collapse pre-existing multi-UUID clones (same email + same name) instead of creating duplicate cards
  const rlUntil = Date.now() + 2 * 86400000;
  await chrome.storage.local.set({
    accounts: [
      {
        id: 'a0e01b17-ht',
        type: 'personal',
        name: 'Hoàng Thái',
        email: '0782779647',
        fbId: '61597133915009',
        cookies: 'c_user=61597133915009; xs=old',
        accountGroup: 'Acc nuôi',
        rateLimitRestricted: true,
        rateLimitRestrictedAt: Date.now() - 10000,
        rateLimitRestrictedUntil: rlUntil,
        lastCookieSync: Date.now() - 10000
      }
    ],
    deletedAccounts: {}
  });
  await send('SYNC_DATA_TO_EXTENSION', {
    allowReduce: false,
    data: {
      accounts: [
        {
          id: 'fb546eb6-ht-clone',
          type: 'personal',
          name: 'Hoàng Thái',
          email: '0782779647',
          fbId: '61596741342742',
          cookies: 'c_user=61596741342742; xs=new',
          accountGroup: 'nhóm nuôi',
          lastCookieSync: Date.now()
        }
      ]
    }
  });
  const afterDoubleSync = await chrome.storage.local.get('accounts');
  assert.equal(afterDoubleSync.accounts.length, 1, 'SYNC_DATA_TO_EXTENSION must NOT double-clone Hoàng Thái when fbId differs');
  assert.equal(afterDoubleSync.accounts[0].fbId, '61596741342742');
  assert.equal(afterDoubleSync.accounts[0].accountGroup, 'Acc nuôi', 'Active Acc nuôi rate limit must still be preserved across fbId update');

  // Regression: manual accountGroup assignment newer than Extension's stale Acc nuôi/previousAccountGroup
  // MUST update Extension storage to the new group and clear previousAccountGroup so it never jumps back next day!
  const tIso = Date.now() - 3600000;
  const tManual = Date.now();
  await chrome.storage.local.set({
    accounts: [{
      id: 'acc-grp-sticky-1',
      type: 'personal',
      name: 'Sticky Group Nick',
      fbId: '1000555666777',
      accountGroup: 'Acc nuôi',
      previousAccountGroup: 'Nhóm Cũ',
      rateLimitRestricted: true,
      rateLimitRestrictedAt: tIso,
      rateLimitRestrictedUntil: Date.now() + 2 * 86400000
    }],
    deletedAccounts: {}
  });
  await send('SYNC_DATA_TO_EXTENSION', {
    allowReduce: false,
    data: {
      accounts: [{
        id: 'acc-grp-sticky-1',
        type: 'personal',
        name: 'Sticky Group Nick',
        fbId: '1000555666777',
        accountGroup: 'Nhóm Mới',
        accountGroupUpdatedAt: tManual
      }]
    }
  });
  const afterManualGrp = await chrome.storage.local.get('accounts');
  assert.equal(afterManualGrp.accounts[0].accountGroup, 'Nhóm Mới', 'Extension must accept newer manual group assignment');
  assert.equal(afterManualGrp.accounts[0].previousAccountGroup, undefined, 'Stale previousAccountGroup must be cleared');
  assert.equal(afterManualGrp.accounts[0].rateLimitRestricted, false, 'Older Acc nuôi isolation must be released');

  // Regression (v0.6.11 / v0.6.17): panel.js checkAndReleaseRateLimitAccounts must preserve only existing accountGroupUpdatedAt (never stamp now or rateLimitRestrictedAt),
  // and accounts.js must surface visible floating toast + inline proxy bypass UI when Đăng nhập FB fails
  const panelSrc = fs.readFileSync(new URL('../panel.js', import.meta.url), 'utf8');
  assert.match(panelSrc, /releaseGroupTs = Number\(acc\.accountGroupUpdatedAt\) \|\| 0/, 'panel.js must preserve only existing accountGroupUpdatedAt instead of stamping now/rateLimitRestrictedAt');
  assert.match(accSrc, /ntdAccountsFloatingToast/, 'accounts.js must render floating toast visible when scrolled');
  assert.match(accSrc, /showInlineLoginError/, 'accounts.js must render inline error box inside account card');
  assert.match(accSrc, /bypassProxy: true/, 'accounts.js must support 1-click Direct IP bypass on dead proxy');
  assert.match(accSrc, /ntdOutdatedExtBanner/, 'accounts.js must warn when local Chrome Extension is outdated');
});

test('self-healing dispatch: re-injects content.js when tab reload wipes it, and never re-dispatches after JOB_POST_CLICKED', async () => {
  resetMockState();
  const origSendMessage = chrome.tabs.sendMessage;
  const origGet = chrome.tabs.get;
  const origExec = chrome.scripting.executeScript;

  let pingAlive = false;
  const runTokens = [];
  let currentTabUrl = 'https://www.facebook.com/groups/487905509774865/';
  let execCount = 0;

  chrome.tabs.get = async (id) => ({ id, status: 'complete', url: currentTabUrl });
  chrome.scripting.executeScript = async (opts) => {
    if (Array.isArray(opts?.files) && opts.files.includes('content.js')) execCount++;
    return [{ result: true }];
  };
  chrome.tabs.sendMessage = async (tabId, payload) => {
    if (payload?.type === 'PING_JOB') {
      if (!pingAlive) throw new Error('Receiving end does not exist');
      return { ok: true, alive: true, running: true };
    }
    if (payload?.type === 'RUN') {
      runTokens.push(payload.job.token);
      return { ok: true, started: true };
    }
    return origSendMessage(tabId, payload);
  };

  try {
    data.accounts = [{ id: 'acc-heal-1', name: 'Heal Nick', type: 'personal', fbId: '1000123456', cookies: 'c_user=1000123456; xs=ok' }];
    data.campaigns = {
      'acc-heal-1': {
        id: 'camp-heal-1',
        accountId: 'acc-heal-1',
        accountName: 'Heal Nick',
        state: 'running',
        mode: 'auto',
        text: 'Hello',
        index: 0,
        jobs: [{ url: 'https://www.facebook.com/groups/487905509774865/', status: 'working' }],
        active: { since: Date.now() - 5000, token: 'tok-initial', tabId: 777, dispatched: true, dispatchedAt: Date.now() - 5000 }
      }
    };

    // 1. Tab reloads (content.js wiped -> PING_JOB throws) -> onUpdated MUST re-dispatch with fresh token!
    const onUpdatedListener = chrome.tabs.onUpdated.listeners[0];
    assert.ok(onUpdatedListener, 'tabs.onUpdated listener must exist');
    onUpdatedListener(777, { status: 'complete' }, { id: 777, url: currentTabUrl });
    for (let i = 0; i < 40 && runTokens.length === 0; i++) await new Promise(r => setTimeout(r, 80));
    assert.equal(runTokens.length, 1, 'Reloaded tab with wiped content.js must auto re-dispatch RUN');
    assert.notEqual(runTokens[0], 'tok-initial', 'Re-dispatch must issue a fresh token');
    assert.ok(execCount >= 1);

    // 2. When content.js IS alive (PING_JOB returns running: true) -> onUpdated MUST NOT double-dispatch!
    pingAlive = true;
    onUpdatedListener(777, { status: 'complete' }, { id: 777, url: currentTabUrl });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(runTokens.length, 1, 'Live content.js must NOT be double-dispatched');

    // 3. After JOB_POST_CLICKED, even if tab reloads & content.js dies -> MUST NEVER re-dispatch (zero double-post)!
    const latestToken = data.campaigns['acc-heal-1'].active.token;
    await send('JOB_POST_CLICKED', { accountId: 'acc-heal-1', token: latestToken });
    assert.equal(data.campaigns['acc-heal-1'].active.postClicked, true);
    pingAlive = false;
    onUpdatedListener(777, { status: 'complete' }, { id: 777, url: currentTabUrl });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(runTokens.length, 1, 'Must NEVER re-dispatch after JOB_POST_CLICKED');

    // 4. about:blank URL must NEVER burn dispatched=true
    currentTabUrl = 'about:blank';
    data.campaigns['acc-heal-1'].active = { since: Date.now(), token: 'tok-blank', tabId: 778, dispatched: false };
    onUpdatedListener(778, { status: 'complete' }, { id: 778, url: 'about:blank' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(data.campaigns['acc-heal-1'].active.dispatched, false, 'about:blank must NOT set dispatched=true');
  } finally {
    chrome.tabs.sendMessage = origSendMessage;
    chrome.tabs.get = origGet;
    chrome.scripting.executeScript = origExec;
  }
});

test('auto-relogin enforces 60-minute per-account cooldown on repeated mid-posting logout to prevent 956/282', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc-cool-1',
      name: 'Quân Minh',
      type: 'personal',
      fbId: '61595870703703',
      email: '0364681111',
      password: 'secret-password',
      twoFactor: 'JBSWY3DPEHPK3PXP',
      accountGroup: 'Spam 1',
      cookies: 'c_user=61595870703703; xs=valid_xs_abc; datr=abc; sb=def',
      groups: 'https://www.facebook.com/groups/111111/'
    }
  ];
  // Nick vừa mới auto-relogin cách đây 5 phút -> phải bị chặn bởi cooldown 60 phút
  data.accountAutoReloginAt = { 'acc-cool-1': Date.now() - 5 * 60 * 1000 };
  data.campaigns = {
    'acc-cool-1': {
      id: 'camp-cool-1',
      accountId: 'acc-cool-1',
      accountName: 'Quân Minh',
      state: 'running',
      mode: 'auto',
      index: 0,
      postedCount: 0,
      jobs: [{ url: 'https://www.facebook.com/groups/111111/', status: 'working' }],
      active: { since: Date.now(), token: 'tok-cool-1', tabId: 881, dispatched: true }
    }
  };
  tabCreateCalls = [];

  await send(
    'RESULT',
    {
      accountId: 'acc-cool-1',
      token: 'tok-cool-1',
      status: 'error',
      authExpired: true,
      note: 'Tài khoản Facebook chưa đăng nhập hoặc Cookie đã hết hạn (bị đăng xuất).'
    },
    { id: 'test', tab: { id: 881 } }
  );

  assert.equal(tabCreateCalls.length, 0, 'Must NOT open a login tab while account is within 60-minute relogin cooldown');
  assert.equal(data.campaigns['acc-cool-1'].state, 'paused', 'Campaign must pause cleanly on cooldown hit');
  const updatedAcc = data.accounts.find(a => a.id === 'acc-cool-1');
  assert.equal(updatedAcc.reloginRequired, true);
  assert.equal(updatedAcc.accountGroup, 'ACC ĐĂNG NHẬP LẠI');
  assert.match(updatedAcc.reloginReason, /khóa an toàn chống Checkpoint 956\/282/i);
});

test('concurrent ticks across two accounts are atomically serialized so only one account claims active session', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc-race-a',
      name: 'Nick Race A',
      type: 'personal',
      fbId: '10001111111',
      cookies: 'c_user=10001111111; xs=xs_a_123456; datr=d1; sb=s1',
      groups: 'https://www.facebook.com/groups/101/'
    },
    {
      id: 'acc-race-b',
      name: 'Nick Race B',
      type: 'personal',
      fbId: '10002222222',
      cookies: 'c_user=10002222222; xs=xs_b_123456; datr=d2; sb=s2',
      groups: 'https://www.facebook.com/groups/102/'
    }
  ];
  data.campaigns = {
    'acc-race-a': {
      id: 'c-race-a',
      accountId: 'acc-race-a',
      accountName: 'Nick Race A',
      state: 'running',
      mode: 'auto',
      nextAt: Date.now() - 1000,
      index: 0,
      jobs: [{ url: 'https://www.facebook.com/groups/101/', status: 'queued' }],
      active: null
    },
    'acc-race-b': {
      id: 'c-race-b',
      accountId: 'acc-race-b',
      accountName: 'Nick Race B',
      state: 'running',
      mode: 'auto',
      nextAt: Date.now() - 1000,
      index: 0,
      jobs: [{ url: 'https://www.facebook.com/groups/102/', status: 'queued' }],
      active: null
    }
  };
  const origGetAllCookies = chrome.cookies.getAll;
  const liveCookies = new Map();
  const origSetCookie = chrome.cookies.set;
  chrome.cookies.set = async (details) => {
    liveCookies.set(details.name, { name: details.name, value: details.value, domain: details.domain || '.facebook.com' });
    return details;
  };
  chrome.cookies.getAll = async () => [...liveCookies.values()];

  try {
    await Promise.all([
      chrome.alarms.onAlarm.fn({ name: 'tick_acc-race-a' }),
      chrome.alarms.onAlarm.fn({ name: 'tick_acc-race-b' })
    ]);
    for (let i = 0; i < 120; i++) {
      const aTab = data.campaigns['acc-race-a']?.active?.tabId;
      const bTab = data.campaigns['acc-race-b']?.active?.tabId;
      if (aTab || bTab) break;
      await new Promise(r => setTimeout(r, 20));
    }
    const activeCount = [data.campaigns['acc-race-a']?.active, data.campaigns['acc-race-b']?.active].filter(Boolean).length;
    assert.equal(activeCount, 1, 'Exactly one account must hold active Facebook session when two ticks race');
  } finally {
    chrome.cookies.getAll = origGetAllCookies;
    chrome.cookies.set = origSetCookie;
    await send('STOP_ALL');
    await new Promise(r => setTimeout(r, 50));
  }
});

test('preempted FB_NOTIFY_SCAN does not clear proxy or restore old cookies in finally block', async () => {
  resetMockState();
  data.accounts = [
    {
      id: 'acc-preempt-1',
      name: 'Nick Scan 1',
      type: 'personal',
      fbId: '10003333333',
      cookies: 'c_user=10003333333; xs=xs_scan_123456; datr=d3; sb=s3'
    }
  ];
  let proxyClearCount = 0;
  const origProxyClear = chrome.proxy.settings.clear;
  chrome.proxy.settings.clear = async (...args) => {
    proxyClearCount++;
    return origProxyClear ? origProxyClear.apply(chrome.proxy.settings, args) : undefined;
  };

  try {
    const startRes = await send('FB_NOTIFY_SCAN_START', { targetAccountIds: ['acc-preempt-1'] });
    assert.equal(startRes.ok, true);
    // Hủy ngang ngay lập tức (mô phỏng bị ngắt khi đăng bài/đăng nhập chen vào)
    const stopRes = await send('FB_NOTIFY_SCAN_STOP');
    assert.equal(stopRes.ok, true);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(proxyClearCount, 0, 'Cancelled/preempted notification scan finally block must NOT clear active proxy');
  } finally {
    chrome.proxy.settings.clear = origProxyClear;
  }
});

test('login_helper never blindly clicks Continue on mismatched profile & worker enforces expectedTargetFbId and fanpage parent matching', async () => {
  const fs = await import('node:fs');
  const loginHelperSrc = fs.readFileSync(new URL('../login_helper.js', import.meta.url), 'utf8');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');

  // Verify login_helper does NOT click continueBtn in the mismatched-user fallback branch
  const fallbackMatch = loginHelperSrc.match(/else if \(!attemptedContinue && continueBtn && !switchBtn && !passInput && !emailInput\)\s*\{[\s\S]*?\n        \}/);
  assert.ok(fallbackMatch, 'Expected fallback branch in login_helper.js');
  assert.equal(/continueBtn\.click\(\)/.test(fallbackMatch[0]), false, 'login_helper must NOT blindly click continueBtn for mismatched saved profile');
  assert.match(fallbackMatch[0], /login\.php\?login_attempt=1/, 'login_helper should redirect to clean login form instead');

  // Verify worker checks expectedTargetFbId inside login polling loop and resolves fanpage parent by cookie UID
  assert.match(workerSrc, /const isWrongTargetFbId = Boolean\(expectedTargetFbId && cleanLiveCUser !== expectedTargetFbId\)/);
  assert.match(workerSrc, /function resolveFanpageParentAccount\(/);
});

test('Comet split-screen login guards: spinner anti-double-submit, session commit wait, datr preservation, duplicate fbId self-heal, and attemptedAutoLogin', async () => {
  const fs = await import('node:fs');
  const loginHelperSrc = fs.readFileSync(new URL('../login_helper.js', import.meta.url), 'utf8');
  const workerSrc = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const accountsSrc = fs.readFileSync(new URL('../accounts.js', import.meta.url), 'utf8');

  // 1. login_helper checks spinner/busy state before fallback retry submit
  assert.match(loginHelperSrc, /const isLoginFormBusy = \(\) =>/);
  assert.match(loginHelperSrc, /if \(isLoginFormBusy\(\)\) return;/);

  // 2. worker detects isLoginSubmitting, preserves own datr, skips duplicate fbId lock, waits for post-login auth URL commit, and avoids forced ?_r= reload when already logged in
  assert.match(workerSrc, /const isLoginSubmitting = Boolean\(/);
  assert.match(workerSrc, /!probeState\.isLoginSubmitting/);
  assert.match(workerSrc, /const isDuplicateFbIdOnOtherEmail = Boolean\(/);
  assert.match(workerSrc, /if \(preservedTargetDatr\)/);
  assert.match(workerSrc, /const stillOnAuthStepUrl =/);
  assert.match(workerSrc, /const alreadyOnLoggedInFb =/);

  // 3. ACTIVATE_ACCOUNT_SESSION marks attemptedAutoLogin so accounts.js doesn't trigger a duplicate DO_LOGIN
  assert.match(workerSrc, /attemptedAutoLogin:\s*true/);
  assert.match(accountsSrc, /!res\?\.attemptedAutoLogin && acc\?\.password/);
});
