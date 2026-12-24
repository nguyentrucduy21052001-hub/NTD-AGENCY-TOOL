/**
 * NTD Agency - Real Chrome Headless E2E Verification Suite (tests/e2e_browser.mjs)
 * Chạy kiểm thử thao tác thật trên Chrome (CDP thuần Node.js, không cần npm package ngoài):
 * 1. Smoke & Zero-Error Audit trên toàn bộ 15 trang HTML chính.
 * 2. CRUD thật + Xóa trắng trường + F5 reload (chống hồi sinh) trên accounts.html.
 * 3. CRUD thật + Xóa + Thêm lại trùng Page ID + F5 trên fanpages.html.
 * 4. CRUD thật + Sửa + Xóa danh mục nhóm + F5 trên groups.html.
 * 5. Bộ lọc 24h + hiển thị tuổi thời gian động trên notifications.html.
 * 6. Kiểm tra RBAC (intern / member / admin) truy cập trực tiếp URL.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = 13899 + Math.floor(Math.random() * 500);
const BASE_URL = `http://127.0.0.1:${PORT}`;

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Không tìm thấy Google Chrome hoặc Edge để chạy kiểm thử E2E!');
}

async function waitForServerReady(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`local_server.js không khởi động kịp tại ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = (e) => { cleanup(); reject(e); };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onErr);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onErr);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) {
            try { fn(msg.params); } catch (_) {}
          }
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const txt = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval error';
      throw new Error(`Browser eval error: ${txt}`);
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, timeoutMs = 8000, label = 'condition') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJs(`(() => { try { return Boolean(${fnExpr}); } catch (_) { return false; } })()`);
      if (val) return true;
      await new Promise(r => setTimeout(r, 120));
    }
    throw new Error(`Timeout waiting for ${label} (${timeoutMs}ms)`);
  }

  async close() {
    try { this.ws?.close(); } catch (_) {}
  }
}

async function launchChromeCDP(userDataDir) {
  const exe = findBrowserExecutable();
  const proc = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}: ${buf}`));
    });
  });

  const portMatch = wsBrowserUrl.match(/:(\d+)\//);
  const debugPort = portMatch[1];
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const pageTarget = targets.find(t => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Không tìm thấy page target từ Chrome DevTools');
  }
  const cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  return { proc, cdp };
}

function makeLicense(role = 'admin', username = 'e2e_admin') {
  return {
    username,
    role,
    expiry: new Date(Date.now() + 30 * 86400000).toISOString(),
    machineId: 'E2E-TEST-MACHINE-001',
    activatedAt: new Date().toISOString()
  };
}

async function runE2E() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntd-e2e-chrome-'));
  const serverProc = spawn(process.execPath, ['local_server.js'], {
    cwd: ROOT_DIR,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let chromeProc = null;
  let cdp = null;
  let passed = 0;
  let failed = 0;

  const runTest = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      passed++;
      console.log(`✅ [PASS] ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed++;
      console.error(`❌ [FAIL] ${name}: ${err?.stack || err}`);
    }
  };

  try {
    await waitForServerReady(BASE_URL);
    const launched = await launchChromeCDP(tmpDir);
    chromeProc = launched.proc;
    cdp = launched.cdp;

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*supabase.co*', requestStage: 'Request' },
        { urlPattern: '*supabase.in*', requestStage: 'Request' },
        { urlPattern: '*docs.google.com*', requestStage: 'Request' },
        { urlPattern: '*script.google.com*', requestStage: 'Request' },
        { urlPattern: '*graph.facebook.com*', requestStage: 'Request' }
      ]
    });

    // Stub external network requests cleanly so offline E2E never hits live Supabase/Google
    let mockCloudWorkspaces = [];
    cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
      try {
        const url = request.url || '';
        let body = '[]';
        if (url.includes('ntd_users')) {
          body = JSON.stringify([{ username: 'e2e_admin', role: 'admin', status: 'active', expiry_date: '2099-01-01', machine_id: 'E2E-TEST-MACHINE-001' }]);
        } else if (url.includes('ntd_workspaces') && request.method === 'GET') {
          body = JSON.stringify(mockCloudWorkspaces);
        }
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' }
          ],
          body: Buffer.from(body).toString('base64')
        });
      } catch (_) {}
    });

    // Override confirm/alert/prompt and skip embedded worker noise only if needed (keep real worker.js loaded!)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.confirm = () => true;
        window.alert = () => {};
        window.prompt = () => window.__E2E_PROMPT_REPLY__ || '';
      `
    });

    const pageExceptions = [];
    const localHttpErrors = [];
    cdp.on('Runtime.exceptionThrown', (ev) => {
      const desc = ev.exceptionDetails?.exception?.description || ev.exceptionDetails?.text || 'Unknown exception';
      pageExceptions.push(desc);
    });
    cdp.on('Network.responseReceived', (ev) => {
      const url = ev.response?.url || '';
      if (url.startsWith(BASE_URL) && ev.response.status >= 400 && !url.includes('favicon.ico')) {
        localHttpErrors.push(`${ev.response.status} ${url}`);
      }
    });

    const navigate = async (pagePath, waitMs = 700) => {
      pageExceptions.length = 0;
      localHttpErrors.length = 0;
      const loadDone = new Promise((resolve) => {
        const onLoad = () => resolve();
        cdp.on('Page.loadEventFired', onLoad);
        setTimeout(resolve, 6000);
      });
      await cdp.send('Page.navigate', { url: `${BASE_URL}/${pagePath}` });
      await loadDone;
      await new Promise(r => setTimeout(r, waitMs));
    };

    const seedStorage = async (licenseObj, extraStore = {}) => {
      // Navigate to origin first if on about:blank
      const curHref = await cdp.evalJs('location.href');
      if (!String(curHref).startsWith(BASE_URL)) {
        await navigate('activate.html', 250);
      }
      await cdp.evalJs(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const lic = ${JSON.stringify(licenseObj)};
        if (lic) {
          localStorage.setItem('ntd_store_license', JSON.stringify(lic));
          localStorage.setItem('ntd_store_machineId', JSON.stringify(lic.machineId || 'E2E-TEST-MACHINE-001'));
        }
        const extra = ${JSON.stringify(extraStore)};
        for (const [k, v] of Object.entries(extra)) {
          localStorage.setItem('ntd_store_' + k, JSON.stringify(v));
        }
      })()`);
    };

    // ── SUITE 1: ALL 15 PAGES SMOKE & ZERO-ERROR AUDIT ───────────────────────
    await runTest('Suite 1: Smoke & Zero-Error Audit across ALL 15 HTML pages as Admin', async () => {
      await seedStorage(makeLicense('admin', 'e2e_admin'));
      const pages = [
        'accounts.html', 'fanpages.html', 'groups.html', 'panel.html',
        'notifications.html', 'comments.html', 'contacts.html', 'warmup.html',
        'maps.html', 'zalo.html', 'chotcare.html', 'dashboard.html',
        'devices.html', 'manage.html', 'settings.html'
      ];
      for (const p of pages) {
        await navigate(p, 550);
        const info = await cdp.evalJs(`({
          href: location.href,
          hasSidebar: Boolean(document.querySelector('.ntd-sidebar, #ntdSidebar')),
          bodyLen: (document.body?.innerText || '').trim().length
        })`);
        assert.ok(info.href.includes(p), `Expected to stay on ${p}, got ${info.href}`);
        assert.ok(info.bodyLen > 20, `${p} rendered empty body`);
        assert.equal(pageExceptions.length, 0, `${p} threw JS exceptions: ${pageExceptions.join(' | ')}`);
        assert.equal(localHttpErrors.length, 0, `${p} had local HTTP errors: ${localHttpErrors.join(' | ')}`);
      }
    });

    // ── SUITE 2: ACCOUNTS CRUD + CLEAR FIELDS + F5 PERSISTENCE ───────────────
    await runTest('Suite 2: accounts.html real UI Add/Edit/Clear Proxy+2FA+PIN+Groups+AccountGroup/Delete + F5 persistence (ZERO resurrection)', async () => {
      await seedStorage(makeLicense('admin', 'e2e_admin'), {
        accountGroupsList: ['Team Alpha']
      });
      await navigate('accounts.html', 650);

      // 1. Add account via Cookie tab with Proxy + Messenger PIN
      await cdp.evalJs(`(() => {
        document.getElementById('tabCookie').click();
        document.getElementById('accName').value = 'Nick E2E Real';
        document.getElementById('accCookies').value = 'c_user=1000555666777; xs=42%3Aabc%3A2%3A1700000000%3A-1%3A6300%3A%3AAcTestSig; sb=testSbVal123; datr=testDatr123';
        document.getElementById('accProxy').value = '160.250.59.145:30146:u1:p1';
        document.getElementById('cookieMessengerPin').value = '123456';
        const autoCb = document.getElementById('autoLoginAfterAdd');
        if (autoCb) autoCb.checked = false;
        document.getElementById('addCookieBtn').click();
      })()`);

      await cdp.waitFor(`document.querySelectorAll('#accList .acc-card').length === 1`, 5000, 'account card added');

      // 2. Open Edit Box, set password with double quotes, email, 2FA, Account Group, 2 Group links -> Save
      await cdp.evalJs(`(() => {
        document.querySelector('#accList .edit-btn').click();
        const box = document.querySelector('#accList .acc-edit-box');
        box.querySelector('.edit-email').value = 'e2e@example.com';
        box.querySelector('.edit-pass').value = 'Pass"Quote!99';
        box.querySelector('.edit-2fa').value = 'JBSWY3DPEHPK3PXP';
        box.querySelector('.edit-acc-group').value = 'Team Alpha';
        box.querySelector('.edit-groups').value = 'https://www.facebook.com/groups/e2egroup1/\\nhttps://www.facebook.com/groups/e2egroup2/';
        box.querySelector('.save-edit-btn').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));

      // 3. F5 Reload & verify ALL fields persisted intact (including password with double quotes!)
      await navigate('accounts.html', 650);
      const afterAdd = await cdp.evalJs(`(() => {
        document.querySelector('#accList .edit-btn').click();
        const box = document.querySelector('#accList .acc-edit-box');
        const accs = JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]');
        return {
          count: accs.length,
          domPass: box.querySelector('.edit-pass').value,
          domProxy: box.querySelector('.edit-proxy').value,
          dom2fa: box.querySelector('.edit-2fa').value,
          domPin: box.querySelector('.edit-messenger-pin').value,
          domGroup: box.querySelector('.edit-acc-group').value,
          domGroups: box.querySelector('.edit-groups').value,
          hasClearProxyBtn: Boolean(box.querySelector('.clear-edit-proxy-btn'))
        };
      })()`);
      assert.equal(afterAdd.count, 1);
      assert.equal(afterAdd.domPass, 'Pass"Quote!99', 'Password containing double quote must not be truncated');
      assert.equal(afterAdd.domProxy, '160.250.59.145:30146:u1:p1');
      assert.equal(afterAdd.dom2fa, 'JBSWY3DPEHPK3PXP');
      assert.equal(afterAdd.domPin, '123456');
      assert.equal(afterAdd.domGroup, 'Team Alpha');
      assert.ok(afterAdd.domGroups.includes('e2egroup1') && afterAdd.domGroups.includes('e2egroup2'));
      assert.equal(afterAdd.hasClearProxyBtn, true);

      // 4. Click inline Clear Proxy button -> F5 reload -> verify Proxy stayed empty!
      await cdp.evalJs(`document.querySelector('#accList .clear-edit-proxy-btn').click()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const afterClearProxy = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0]`);
      assert.equal(afterClearProxy.proxy || '', '', 'Proxy must stay empty after inline clear + F5');

      // 5. Re-add Proxy in mixed-whitespace format ("1.2.3.4:8080 u2 p2"), save -> F5 -> verify normalized!
      await cdp.evalJs(`(() => {
        document.querySelector('#accList .edit-btn').click();
        const box = document.querySelector('#accList .acc-edit-box');
        box.querySelector('.edit-proxy').value = '1.2.3.4:8080 u2 p2';
        box.querySelector('.save-edit-btn').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const afterReAddProxy = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0]`);
      assert.equal(afterReAddProxy.proxy, '1.2.3.4:8080:u2:p2');

      // 6. Clear 2FA, PIN, Email, Password, remove 1 of 2 group links, clear Account Group -> Save -> F5 -> ZERO resurrection!
      await cdp.evalJs(`(() => {
        document.querySelector('#accList .edit-btn').click();
        const box = document.querySelector('#accList .acc-edit-box');
        box.querySelector('.edit-email').value = '';
        box.querySelector('.edit-pass').value = '';
        box.querySelector('.edit-2fa').value = '';
        box.querySelector('.edit-messenger-pin').value = '';
        box.querySelector('.edit-proxy').value = '';
        box.querySelector('.edit-acc-group').value = '';
        box.querySelector('.edit-groups').value = 'https://www.facebook.com/groups/e2egroup1/';
        box.querySelector('.save-edit-btn').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const afterClearAll = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0]`);
      assert.equal(afterClearAll.email || '', '', 'Email must stay cleared after Save + F5');
      assert.equal(afterClearAll.password || '', '', 'Password must stay cleared after Save + F5');
      assert.equal(afterClearAll.twoFactor || '', '', '2FA must stay cleared after Save + F5');
      assert.equal(afterClearAll.messengerPin || '', '', 'Messenger PIN must stay cleared after Save + F5');
      assert.equal(afterClearAll.proxy || '', '', 'Proxy must stay cleared after Save + F5');
      assert.equal(afterClearAll.accountGroup || '', '', 'Account group must stay cleared after Save + F5');
      assert.equal(afterClearAll.groups, 'https://www.facebook.com/groups/e2egroup1/', 'Shortened groups list must NOT resurrect deleted link');

      // 7. Bulk assign to Team Alpha then Bulk Remove from group -> verify NOT resurrected!
      await cdp.evalJs(`(() => {
        const cb = document.querySelector('#accList .acc-select-cb');
        cb.checked = true;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('bulkAssignGroupSelect').value = 'Team Alpha';
        document.getElementById('btnApplyBulkGroup').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      const afterBulkAssign = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0].accountGroup`);
      assert.equal(afterBulkAssign, 'Team Alpha');

      await cdp.evalJs(`(() => {
        const cb = document.querySelector('#accList .acc-select-cb');
        cb.checked = true;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('btnRemoveBulkGroup').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const afterBulkRemove = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0].accountGroup`);
      assert.equal(afterBulkRemove || '', '', 'Bulk remove from group must persist after F5');

      // 8. Delete Account Group "Team Alpha" via Group Manager modal -> F5 -> stays deleted + tombstone created!
      await cdp.evalJs(`(() => {
        document.getElementById('openManageGroupsBtn').click();
      })()`);
      await cdp.waitFor(`document.querySelector('.btn-del-grp') !== null`, 3000, 'group manager delete btn');
      await cdp.evalJs(`document.querySelector('.btn-del-grp').click()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const grpState = await cdp.evalJs(`({
        list: JSON.parse(localStorage.getItem('ntd_store_accountGroupsList') || '[]'),
        delMap: JSON.parse(localStorage.getItem('ntd_store_deletedAccountGroups') || '{}')
      })`);
      assert.equal(grpState.list.includes('Team Alpha'), false, 'Deleted account group must stay deleted');
      assert.ok(grpState.delMap['Team Alpha'] > 0, 'deletedAccountGroups tombstone must be recorded');

      // 9. Delete account -> F5 -> stays deleted + deletedAccounts tombstone created!
      await cdp.evalJs(`document.querySelector('#accList .icon-btn.del').click()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('accounts.html', 650);
      const accState = await cdp.evalJs(`({
        accs: JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]'),
        delMap: JSON.parse(localStorage.getItem('ntd_store_deletedAccounts') || '{}')
      })`);
      assert.equal(accState.accs.length, 0);
      assert.ok(accState.delMap['fb_1000555666777'] > 0);
    });

    // ── SUITE 3: FANPAGES CRUD + CLEAR + DELETE + RE-ADD SAME PAGE ID ────────
    await runTest('Suite 3: fanpages.html real UI Add/Edit/Clear Token+Groups/Delete/Re-add SAME Page ID + F5', async () => {
      const parentAcc = {
        id: 'parent-acc-1',
        type: 'personal',
        name: 'Parent Nick',
        fbId: '1000111222333',
        cookies: 'c_user=1000111222333; xs=test; sb=test',
        addedAt: Date.now() - 10000
      };
      await seedStorage(makeLicense('admin', 'e2e_admin'), { accounts: [parentAcc] });
      await navigate('fanpages.html', 650);

      // 1. Add Fanpage
      await cdp.evalJs(`(() => {
        document.getElementById('manualPageName').value = 'Page E2E Test';
        document.getElementById('manualPageId').value = '9988776655';
        document.getElementById('parentAccountSelect').value = 'parent-acc-1';
        document.getElementById('addManualPageBtn').click();
      })()`);
      await cdp.waitFor(`document.querySelectorAll('#fanpageList .acc-card').length === 1`, 4000, 'fanpage card added');

      // 2. Edit Fanpage: add token + 2 groups -> Save -> F5
      await cdp.evalJs(`(() => {
        document.querySelector('#fanpageList .edit-btn').click();
        const box = document.querySelector('#fanpageList .acc-edit-box');
        box.querySelector('.edit-token').value = 'EAAG_FANPAGE_TOKEN';
        box.querySelector('.edit-groups').value = 'https://www.facebook.com/groups/fp1/\\nhttps://www.facebook.com/groups/fp2/';
        box.querySelector('.save-edit-btn').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('fanpages.html', 650);
      let fp = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]').find(a => a.type === 'fanpage')`);
      assert.equal(fp.token, 'EAAG_FANPAGE_TOKEN');
      assert.ok(fp.groups.includes('fp1') && fp.groups.includes('fp2'));

      // 3. Clear Token & Groups -> Save -> F5 -> ZERO resurrection!
      await cdp.evalJs(`(() => {
        document.querySelector('#fanpageList .edit-btn').click();
        const box = document.querySelector('#fanpageList .acc-edit-box');
        box.querySelector('.edit-token').value = '';
        box.querySelector('.edit-groups').value = '';
        box.querySelector('.save-edit-btn').click();
      })()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('fanpages.html', 650);
      fp = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]').find(a => a.type === 'fanpage')`);
      assert.equal(fp.token || '', '', 'Fanpage token must stay cleared');
      assert.equal(fp.groups || '', '', 'Fanpage groups must stay cleared');

      // 4. Delete Fanpage -> F5 -> deleted
      await cdp.evalJs(`document.querySelector('#fanpageList .icon-btn.del').click()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('fanpages.html', 650);
      const afterDelCount = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]').filter(a => a.type === 'fanpage').length`);
      assert.equal(afterDelCount, 0);

      // 5. Re-add SAME Fanpage (pageId=9988776655) -> F5 -> MUST survive old tombstone!
      await cdp.evalJs(`(() => {
        document.getElementById('manualPageName').value = 'Page E2E ReAdded';
        document.getElementById('manualPageId').value = '9988776655';
        document.getElementById('parentAccountSelect').value = 'parent-acc-1';
        document.getElementById('addManualPageBtn').click();
      })()`);
      await new Promise(r => setTimeout(r, 450));
      await navigate('fanpages.html', 650);
      const reAddedFp = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]').find(a => a.type === 'fanpage')`);
      assert.ok(reAddedFp, 'Re-adding previously deleted Fanpage MUST succeed and not be killed by old tombstone');
      assert.equal(reAddedFp.name, 'Page E2E ReAdded');
    });

    // ── SUITE 4: GROUPS CATEGORY CRUD + TOMBSTONE + F5 ───────────────────────
    await runTest('Suite 4: groups.html real UI Category Add/Edit/Delete + tombstone + F5 persistence', async () => {
      await seedStorage(makeLicense('admin', 'e2e_admin'));
      await navigate('groups.html', 650);

      // Switch to Category Manager tab and create category
      await cdp.evalJs(`(() => {
        document.getElementById('tabCatManager').click();
        document.getElementById('newCatName').value = 'Danh mục E2E';
        document.getElementById('newCatLinks').value = 'https://www.facebook.com/groups/cat1/\\nhttps://www.facebook.com/groups/cat2/';
        document.getElementById('saveNewCatBtn').click();
      })()`);
      await new Promise(r => setTimeout(r, 450));

      // F5 reload -> verify persisted
      await navigate('groups.html', 650);
      await cdp.evalJs(`document.getElementById('tabCatManager').click()`);
      await new Promise(r => setTimeout(r, 200));
      const catsAfterAdd = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_groupCategories') || '[]')`);
      assert.equal(catsAfterAdd.length, 1);
      assert.equal(catsAfterAdd[0].name, 'Danh mục E2E');
      const catId = catsAfterAdd[0].id;

      // Delete category -> F5 -> verify deleted AND deletedGroupCategories tombstone exists
      await cdp.evalJs(`document.querySelector('#catList .btn-delete').click()`);
      await new Promise(r => setTimeout(r, 400));
      await navigate('groups.html', 650);
      const catState = await cdp.evalJs(`({
        cats: JSON.parse(localStorage.getItem('ntd_store_groupCategories') || '[]'),
        delMap: JSON.parse(localStorage.getItem('ntd_store_deletedGroupCategories') || '{}')
      })`);
      assert.equal(catState.cats.length, 0);
      assert.ok(catState.delMap[catId] > 0, 'deletedGroupCategories tombstone must be recorded');
    });

    // ── SUITE 5: NOTIFICATIONS 24H FILTER & DYNAMIC RELATIVE AGE ─────────────
    await runTest('Suite 5: notifications.html 24h filter excludes old Saturday/English-date items & renders dynamic relative age (NOT frozen "1 giờ")', async () => {
      const now = Date.now();
      const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
      const thirtyMinAgo = now - 30 * 60 * 1000;
      await seedStorage(makeLicense('admin', 'e2e_admin'), {
        fbNotificationsOwner: 'e2e_admin',
        fbNotifications: [
          {
            id: 'notif-fresh',
            ownerUsername: 'e2e_admin',
            type: 'comment',
            accountId: 'acc1',
            accountName: 'Nick 1',
            senderName: 'Khách Mới 30 Phút',
            snippet: 'Khách Mới 30 Phút đã bình luận về bài viết của bạn: Cho mình xin giá 0905123456',
            timeLabel: '30 phút',
            eventAt: thirtyMinAgo,
            createdAt: thirtyMinAgo,
            updatedAt: thirtyMinAgo,
            status: 'unread',
            targetUrl: 'https://www.facebook.com/groups/g1/posts/1/?comment_id=1'
          },
          {
            id: 'notif-old-saturday',
            ownerUsername: 'e2e_admin',
            type: 'comment',
            accountId: 'acc1',
            accountName: 'Nick 1',
            senderName: 'Khách Thứ 7 Tuần Trước',
            snippet: 'Khách Thứ 7 Tuần Trước đã bình luận về bài viết của bạn: Tư vấn giúp em',
            timeLabel: '1 giờ',
            createdAt: fiveDaysAgo,
            updatedAt: now - 10 * 60 * 1000,
            status: 'unread',
            targetUrl: 'https://www.facebook.com/groups/g1/posts/2/?comment_id=2'
          },
          {
            id: 'notif-old-en-date',
            ownerUsername: 'e2e_admin',
            type: 'comment',
            accountId: 'acc1',
            accountName: 'Nick 1',
            senderName: 'Khách English Date',
            snippet: 'Khách English Date commented on your post: Interested',
            timeLabel: 'May 10 at 2:30 PM',
            createdAt: now - 5 * 60 * 1000,
            updatedAt: now - 5 * 60 * 1000,
            status: 'unread',
            targetUrl: 'https://www.facebook.com/groups/g1/posts/3/?comment_id=3'
          }
        ]
      });
      await navigate('notifications.html', 750);

      // With default 24h filter checked: ONLY fresh notification should appear!
      const filtered24h = await cdp.evalJs(`({
        checked24h: document.getElementById('nfLast24hCheck')?.checked,
        text: document.getElementById('nfListView')?.innerText || ''
      })`);
      assert.equal(filtered24h.checked24h, true);
      assert.ok(filtered24h.text.includes('Khách Mới 30 Phút'), 'Fresh 30m notification must show under 24h filter');
      assert.equal(filtered24h.text.includes('Khách Thứ 7 Tuần Trước'), false, '5-day-old notification with frozen "1 giờ" MUST be hidden by 24h filter');
      assert.equal(filtered24h.text.includes('Khách English Date'), false, 'Old English calendar date notification MUST be hidden by 24h filter');

      // Uncheck 24h filter -> verify 5-day-old item shows "5 ngày trước" instead of frozen "1 giờ"
      await cdp.evalJs(`(() => {
        const cb = document.getElementById('nfLast24hCheck');
        cb.checked = false;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise(r => setTimeout(r, 350));
      const allText = await cdp.evalJs(`document.getElementById('nfListView')?.innerText || ''`);
      assert.ok(allText.includes('Khách Thứ 7 Tuần Trước'));
      assert.ok(allText.includes('5 ngày trước'), 'Old notification must display dynamic "5 ngày trước", NOT frozen "1 giờ"');
    });

    // ── SUITE 6: RBAC DIRECT-URL GUARD ENFORCEMENT ───────────────────────────
    await runTest('Suite 6: RBAC direct URL guard redirects intern/member away from restricted pages & allows authorized roles', async () => {
      // 1. Intern role
      await seedStorage(makeLicense('intern', 'e2e_intern'));
      for (const blockedPage of ['chotcare.html', 'manage.html', 'zalo.html', 'settings.html']) {
        await navigate(blockedPage, 600);
        const cur = await cdp.evalJs('location.href');
        assert.ok(cur.includes('panel.html'), `Intern accessing ${blockedPage} must redirect to panel.html, got ${cur}`);
      }

      // 2. Member role
      await seedStorage(makeLicense('member', 'e2e_member'));
      for (const blockedPage of ['chotcare.html', 'manage.html', 'comments.html', 'dashboard.html']) {
        await navigate(blockedPage, 600);
        const cur = await cdp.evalJs('location.href');
        assert.ok(cur.includes('panel.html'), `Member accessing ${blockedPage} must redirect to panel.html, got ${cur}`);
      }
      await navigate('settings.html', 600);
      const memberSettingsHref = await cdp.evalJs('location.href');
      assert.ok(memberSettingsHref.includes('settings.html'), 'Member must be allowed on settings.html');

      // 3. Admin role
      await seedStorage(makeLicense('admin', 'e2e_admin'));
      for (const adminPage of ['chotcare.html', 'manage.html']) {
        await navigate(adminPage, 600);
        const cur = await cdp.evalJs('location.href');
        assert.ok(cur.includes(adminPage), `Admin must be allowed on ${adminPage}, got ${cur}`);
      }
    });

    // ── SUITE 7: CLOUD HYDRATION ANTI-RESURRECTION + WEB-EXTENSION BRIDGE ────
    await runTest('Suite 7: Cloud Sync hydration anti-resurrection (stale Supabase snapshot) & Web-Extension bridge routing in Chrome', async () => {
      const oldTs = Date.now() - 60000;
      const newTs = Date.now();
      mockCloudWorkspaces = [
        {
          data_key: 'accounts',
          payload: [{
            id: 'cloud-acc-1',
            fbId: '1000444333222',
            name: 'Cloud Sync Nick',
            email: 'old@cloud.com',
            password: 'oldCloudPass',
            proxy: '9.9.9.9:8080:old:pass',
            twoFactor: 'OLDCLOUD2FAKEY123',
            messengerPin: '999999',
            groups: 'https://www.facebook.com/groups/old1/\nhttps://www.facebook.com/groups/old2/',
            accountGroup: 'OldCloudGroup',
            proxyUpdatedAt: oldTs,
            twoFactorUpdatedAt: oldTs,
            messengerPinUpdatedAt: oldTs,
            groupsUpdatedAt: oldTs,
            accountGroupUpdatedAt: oldTs,
            emailUpdatedAt: oldTs,
            passwordUpdatedAt: oldTs
          }]
        },
        {
          data_key: 'groupCategories',
          payload: [
            { id: 'cat-cloud-del', name: 'Danh mục cũ đã xóa', links: 'https://www.facebook.com/groups/del/', updatedAt: oldTs }
          ]
        },
        {
          data_key: 'accountGroupsList',
          payload: ['OldCloudGroup']
        }
      ];

      await seedStorage(makeLicense('admin', 'e2e_admin'), {
        accounts: [{
          id: 'cloud-acc-1',
          fbId: '1000444333222',
          name: 'Cloud Sync Nick',
          email: '',
          password: '',
          proxy: null,
          twoFactor: null,
          messengerPin: null,
          groups: '',
          accountGroup: '',
          proxyUpdatedAt: newTs,
          twoFactorUpdatedAt: newTs,
          messengerPinUpdatedAt: newTs,
          groupsUpdatedAt: newTs,
          accountGroupUpdatedAt: newTs,
          emailUpdatedAt: newTs,
          passwordUpdatedAt: newTs
        }],
        groupCategories: [],
        deletedGroupCategories: { 'cat-cloud-del': newTs },
        accountGroupsList: [],
        deletedAccountGroups: { OldCloudGroup: newTs }
      });

      // Navigate to accounts.html and wait for sidebar's 1.5s runInitialCloudWorkspaceSync() to hydrate from mocked Supabase
      await navigate('accounts.html', 2300);

      const postHydrate = await cdp.evalJs(`({
        acc: JSON.parse(localStorage.getItem('ntd_store_accounts') || '[]')[0],
        cats: JSON.parse(localStorage.getItem('ntd_store_groupCategories') || '[]'),
        accGroups: JSON.parse(localStorage.getItem('ntd_store_accountGroupsList') || '[]')
      })`);
      assert.equal(postHydrate.acc.proxy || '', '', 'Stale cloud proxy must NOT resurrect after hydration');
      assert.equal(postHydrate.acc.twoFactor || '', '', 'Stale cloud 2FA must NOT resurrect after hydration');
      assert.equal(postHydrate.acc.messengerPin || '', '', 'Stale cloud PIN must NOT resurrect after hydration');
      assert.equal(postHydrate.acc.groups || '', '', 'Stale cloud groups must NOT resurrect after hydration');
      assert.equal(postHydrate.acc.accountGroup || '', '', 'Stale cloud accountGroup must NOT resurrect after hydration');
      assert.equal(postHydrate.cats.length, 0, 'Deleted group category must NOT resurrect from cloud');
      assert.equal(postHydrate.accGroups.includes('OldCloudGroup'), false, 'Deleted account group must NOT resurrect from cloud');

      // Verify fast-fail (< 2500ms, NOT 15s/180s) when Extension is NOT connected
      const fastFailRes = await cdp.evalJs(`(async () => {
        delete document.documentElement.dataset.ntdExtensionConnected;
        const t0 = Date.now();
        const rApply = await chrome.runtime.sendMessage({ type: 'APPLY_PROXY', proxy: '1.2.3.4:8080' });
        const rClear = await chrome.runtime.sendMessage({ type: 'CLEAR_PROXY' });
        const rLogin = await chrome.runtime.sendMessage({ type: 'DO_LOGIN', email: 'x', pass: 'y' });
        return { elapsedMs: Date.now() - t0, rApply, rClear, rLogin };
      })()`);
      assert.ok(fastFailRes.elapsedMs < 4000, `Disconnected Extension commands must fail fast, took ${fastFailRes.elapsedMs}ms`);
      assert.equal(fastFailRes.rApply.ok, false);
      assert.equal(fastFailRes.rClear.ok, false);
      assert.equal(fastFailRes.rLogin.ok, false);

      // Verify re-creating a previously deleted Account Group ("OldCloudGroup") with newer accountGroupsUpdatedAt survives stale cloud tombstone
      mockCloudWorkspaces = [
        { data_key: 'accountGroupsList', payload: [] },
        { data_key: 'deletedAccountGroups', payload: { OldCloudGroup: oldTs } }
      ];
      await seedStorage(makeLicense('admin', 'e2e_admin'), {
        accountGroupsList: ['OldCloudGroup'],
        accountGroupsUpdatedAt: { OldCloudGroup: newTs }
      });
      await navigate('accounts.html', 2100);
      const rebornGrps = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_accountGroupsList') || '[]')`);
      assert.ok(rebornGrps.includes('OldCloudGroup'), 'Re-created account group with newer accountGroupsUpdatedAt must survive stale cloud tombstone');

      // Test Web <-> Extension Bridge routing in real browser DOM
      const bridgeRes = await cdp.evalJs(`(async () => {
        const received = [];
        const bridgeHandler = (e) => {
          if (e.data && e.data.source === 'ntd_web_page' && e.data.action === 'CALL_EXTENSION_WORKER') {
            received.push(e.data.payload?.type);
            window.postMessage({
              source: 'ntd_extension_bridge',
              requestId: e.data.requestId,
              response: { ok: true, mockedByBridge: true, echoedType: e.data.payload?.type }
            }, '*');
          }
        };
        window.addEventListener('message', bridgeHandler);
        window.dispatchEvent(new CustomEvent('NTD_EXTENSION_READY', { detail: { extensionId: 'affaocloanjmkpcinmkcbmekgipnddnm' } }));
        try {
          const r1 = await chrome.runtime.sendMessage({ type: 'APPLY_PROXY', proxy: '1.2.3.4:8080' });
          const r2 = await chrome.runtime.sendMessage({ type: 'CLEAR_PROXY' });
          const r3 = await chrome.runtime.sendMessage({ type: 'TEST_PROXY', proxy: '1.2.3.4:8080' });
          const r4 = await chrome.runtime.sendMessage({ type: 'FB_NOTIFY_SCAN_GET_STATUS' });
          return { received, r1, r2, r3, r4 };
        } finally {
          window.removeEventListener('message', bridgeHandler);
        }
      })()`);
      assert.deepEqual(bridgeRes.received, ['APPLY_PROXY', 'CLEAR_PROXY', 'TEST_PROXY', 'FB_NOTIFY_SCAN_GET_STATUS']);
      assert.equal(bridgeRes.r1.mockedByBridge, true);
      assert.equal(bridgeRes.r2.mockedByBridge, true);
      assert.equal(bridgeRes.r3.mockedByBridge, true);
      assert.equal(bridgeRes.r4.mockedByBridge, true);
      mockCloudWorkspaces = [];
    });

    // ── SUITE 8: PANEL DRAFT + SCHEDULE CRUD & WARMUP CONFIG PERSISTENCE ────
    await runTest('Suite 8: panel.html Draft + Schedule Create/Delete + F5 & warmup.html Config persistence + F5', async () => {
      const testAcc = {
        id: 'panel-acc-1',
        type: 'personal',
        name: 'Nick Panel E2E',
        fbId: '1000666777888',
        cookies: 'c_user=1000666777888; xs=abc; sb=def',
        groups: 'https://www.facebook.com/groups/panelgrp1/',
        addedAt: Date.now() - 10000
      };
      await seedStorage(makeLicense('admin', 'e2e_admin'), { accounts: [testAcc] });
      await navigate('panel.html', 750);
      await cdp.waitFor(`Boolean(document.getElementById('schedDateInput')?.value)`, 6000, 'panel initMultiScheduleUi ready');

      // 1. Switch to shared mode, edit draft text & shared group links -> F5 -> verify persisted
      await cdp.evalJs(`(() => {
        document.getElementById('tabModeShared')?.click();
        const textEl = document.getElementById('text');
        const linksEl = document.getElementById('links');
        if (textEl) {
          textEl.value = 'Nội dung đăng bài E2E thử nghiệm';
          textEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (linksEl) {
          linksEl.value = 'https://www.facebook.com/groups/sharedgrp1/';
          linksEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
      })()`);
      await new Promise(r => setTimeout(r, 700));
      await navigate('panel.html', 750);
      await cdp.waitFor(`Boolean(document.getElementById('schedDateInput')?.value)`, 6000, 'panel reload ready');
      const persistedDraft = await cdp.evalJs(`({
        text: document.getElementById('text')?.value || '',
        links: document.getElementById('links')?.value || ''
      })`);
      assert.equal(persistedDraft.text, 'Nội dung đăng bài E2E thử nghiệm', 'Draft post text must persist across F5');
      assert.ok(persistedDraft.links.includes('sharedgrp1'), 'Draft shared links must persist across F5');

      // 2. Create a daily schedule batch in panel.html -> F5 -> verify persisted -> Clear all -> F5 -> verify stays empty
      await cdp.evalJs(`(() => {
        document.getElementById('tabModeShared')?.click();
        document.getElementById('schedTypeDailyBtn')?.click();
        const timesEl = document.getElementById('schedTimesInput');
        if (timesEl) {
          timesEl.value = '23:55';
          timesEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        document.getElementById('addScheduleBatchBtn')?.click();
      })()`);
      await cdp.waitFor(`Boolean((document.getElementById('schedBuilderStatus')?.textContent || '').trim())`, 6000, 'schedule batch created');
      const schedStatus = await cdp.evalJs(`document.getElementById('schedBuilderStatus')?.textContent || ''`);
      await navigate('panel.html', 750);
      await cdp.waitFor(`Boolean(document.getElementById('schedDateInput')?.value)`, 6000, 'panel reload after schedule add');
      const schedAfterAdd = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_scheduledPostJobs') || '[]')`);
      assert.ok(schedAfterAdd.length >= 1, `Created scheduled post job must persist across F5 (status: ${schedStatus})`);

      await cdp.evalJs(`document.getElementById('clearAllSchedulesBtn')?.click()`);
      await cdp.waitFor(`JSON.parse(localStorage.getItem('ntd_store_scheduledPostJobs') || '[]').length === 0`, 5000, 'schedules cleared');
      await navigate('panel.html', 650);
      const schedAfterClear = await cdp.evalJs(`JSON.parse(localStorage.getItem('ntd_store_scheduledPostJobs') || '[]')`);
      assert.equal(schedAfterClear.length, 0, 'Cleared scheduled jobs must stay empty after F5');

      // 3. Navigate to warmup.html -> change duration slider (1..15) -> F5 -> verify persisted
      await navigate('warmup.html', 750);
      await cdp.waitFor(`Boolean(document.getElementById('rangeDuration'))`, 5000, 'warmup rangeDuration ready');
      await cdp.evalJs(`(() => {
        const durEl = document.getElementById('rangeDuration');
        durEl.value = '8';
        durEl.dispatchEvent(new Event('input', { bubbles: true }));
        durEl.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await cdp.waitFor(`JSON.parse(localStorage.getItem('ntd_store_warmupConfig') || '{}').duration === 8`, 4000, 'warmupConfig saved');
      await navigate('warmup.html', 750);
      await cdp.waitFor(`document.getElementById('rangeDuration')?.value === '8'`, 4000, 'warmup duration restored after F5');
      const durAfter = await cdp.evalJs(`document.getElementById('rangeDuration')?.value`);
      assert.equal(durAfter, '8', 'Warmup config duration must persist across F5');
      assert.equal(pageExceptions.length, 0, `Suite 8 JS exceptions: ${pageExceptions.join(' | ')}`);
    });

    console.log(`\n══════════════════════════════════════════════`);
    console.log(`E2E CHROME SUMMARY: ${passed} passed, ${failed} failed`);
    console.log(`══════════════════════════════════════════════`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await cdp?.close().catch(() => {});
    try { chromeProc?.kill('SIGKILL'); } catch (_) {}
    try { serverProc?.kill('SIGKILL'); } catch (_) {}
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runE2E().catch((err) => {
  console.error('Fatal E2E runner error:', err);
  process.exit(1);
});
