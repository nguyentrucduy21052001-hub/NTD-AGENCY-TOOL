/**
 * NTD Agency - Web Server (server.js)
 * Máy chủ phục vụ Website công khai (Node.js Native HTTP - Không cần cài thêm npm package nào).
 * Chạy lệnh: node server.js
 * Hoặc deploy lên Vercel, Render, Railway, VPS Ubuntu/Windows.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const ZALO_DEMO_SEED_FILE = process.env.ZALO_DEMO_SEED_FILE || 'C:\\Users\\T&Tcenter\\.gemini\\antigravity\\brain\\5fe91174-17d4-4906-866f-5a024437c732\\scratch\\zalo_demo_store.json';
const ZALO_DEMO_LIVE_FILE = process.env.ZALO_DEMO_LIVE_FILE || 'C:\\Users\\T&Tcenter\\.gemini\\antigravity\\brain\\5fe91174-17d4-4906-866f-5a024437c732\\scratch\\zalo_demo_live.json';

function readZaloDemoStore() {
  if (!fs.existsSync(ZALO_DEMO_LIVE_FILE) && fs.existsSync(ZALO_DEMO_SEED_FILE)) {
    fs.copyFileSync(ZALO_DEMO_SEED_FILE, ZALO_DEMO_LIVE_FILE);
  }
  if (!fs.existsSync(ZALO_DEMO_LIVE_FILE)) {
    return { accounts: [], simCards: [], employeeGroups: [], owners: [] };
  }
  return JSON.parse(fs.readFileSync(ZALO_DEMO_LIVE_FILE, 'utf8'));
}

function writeZaloDemoStore(store) {
  fs.mkdirSync(path.dirname(ZALO_DEMO_LIVE_FILE), { recursive: true });
  fs.writeFileSync(ZALO_DEMO_LIVE_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function normalizePhoneDemo(phone) {
  const trimmed = String(phone ?? '').trim().replace(/\s+/g, '');
  if (/^\d{9}$/.test(trimmed) && !trimmed.startsWith('0')) return '0' + trimmed;
  return trimmed;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

const server = http.createServer((req, res) => {
  // CORS Headers cho mọi request
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Parse URL
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = decodeURIComponent(parsedUrl.pathname);

  // API Health Check
  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      app: 'NTD Agency Web Platform',
      version: '0.4.4',
      uptime: process.uptime(),
      time: new Date().toISOString()
    }));
    return;
  }

  // Local Demo API cho module Quản lý Zalo (hoạt động nội bộ trước khi migration DB chính)
  if (pathname.startsWith('/api/zalo-demo')) {
    (async () => {
      try {
        const store = readZaloDemoStore();
        const actor = String(parsedUrl.searchParams.get('actor') || 'dng_duynt121').trim().toLowerCase();
        const isAdminActor = String(parsedUrl.searchParams.get('role') || '').toLowerCase() === 'admin'
          || ['admin', 'admin_test', 'dng_duynt121', 'dng_rinnd2', 'dng_phucvhd'].includes(actor)
          || actor.startsWith('nguyentrucduy');

        if (pathname === '/api/zalo-demo/state' && req.method === 'GET') {
          const accounts = isAdminActor ? store.accounts : store.accounts.filter(a => String(a.owner_username || '').toLowerCase() === actor);
          const simCards = isAdminActor ? store.simCards : store.simCards.filter(s => String(s.owner_username || '').toLowerCase() === actor);
          const employeeGroups = isAdminActor ? store.employeeGroups : store.employeeGroups.filter(g => String(g.owner_username || '').toLowerCase() === actor);
          return sendJson(res, 200, {
            ok: true,
            demoMode: true,
            accounts,
            simCards,
            employeeGroups,
            owners: store.owners || []
          });
        }

        const body = req.method === 'GET' ? {} : await readJsonBody(req);

        if (pathname === '/api/zalo-demo/reset' && req.method === 'POST') {
          if (fs.existsSync(ZALO_DEMO_SEED_FILE)) {
            fs.copyFileSync(ZALO_DEMO_SEED_FILE, ZALO_DEMO_LIVE_FILE);
          }
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/zalo-demo/check-duplicates' && req.method === 'POST') {
          const phones = Array.isArray(body.phones) ? body.phones.map(normalizePhoneDemo).filter(Boolean) : [];
          const phoneSet = new Set(phones);
          if (body.kind === 'sim') {
            const matches = store.simCards
              .filter(s => phoneSet.has(normalizePhoneDemo(s.phone)) && (!body.excludeId || s.id !== Number(body.excludeId)))
              .map(s => ({ id: s.id, phone: s.phone, sim_type: s.sim_type, owner_username: s.owner_username }));
            return sendJson(res, 200, { ok: true, matches });
          }
          const matches = store.accounts
            .filter(a => phoneSet.has(normalizePhoneDemo(a.phone)) && (!body.excludeId || a.id !== Number(body.excludeId)))
            .map(a => ({ id: a.id, phone: a.phone, zalo_name: a.zalo_name, account_status: a.account_status, owner_username: a.owner_username }));
          return sendJson(res, 200, { ok: true, matches });
        }

        if (pathname === '/api/zalo-demo/accounts' && req.method === 'POST') {
          const rows = Array.isArray(body.rows) ? body.rows : [body];
          let nextId = store.accounts.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
          const nowIso = new Date().toISOString();
          const inserted = [];
          for (const row of rows) {
            const owner = isAdminActor && row.owner_username ? String(row.owner_username).trim().toLowerCase() : actor;
            const created = {
              id: nextId++,
              owner_username: owner,
              account_status: row.account_status === 'dead' ? 'dead' : 'live',
              created_date: row.created_date || nowIso.slice(0, 10),
              zalo_name: String(row.zalo_name || '').trim(),
              phone: normalizePhoneDemo(row.phone || ''),
              password: String(row.password || 'tcdtdng@1234'),
              cccd_verifier: String(row.cccd_verifier || '').trim(),
              device: String(row.device || '').trim(),
              chotcare_status: String(row.chotcare_status || (row.account_status === 'dead' ? 'unrun_die' : 'nurturing')),
              locked_date: row.locked_date || null,
              work_group: String(row.work_group || ''),
              note: String(row.note || ''),
              updated_by: actor,
              created_at: nowIso,
              updated_at: nowIso
            };
            store.accounts.unshift(created);
            inserted.push(created);
          }
          writeZaloDemoStore(store);
          return sendJson(res, 201, { ok: true, rows: inserted });
        }

        if (pathname === '/api/zalo-demo/accounts' && req.method === 'PATCH') {
          const ids = Array.isArray(body.ids) ? body.ids.map(Number) : (body.id ? [Number(body.id)] : []);
          const idSet = new Set(ids);
          const patch = body.patch || {};
          const nowIso = new Date().toISOString();
          const updated = [];
          store.accounts = store.accounts.map(acc => {
            if (!idSet.has(Number(acc.id))) return acc;
            if (!isAdminActor && String(acc.owner_username || '').toLowerCase() !== actor) return acc;
            const next = { ...acc, ...patch, updated_by: actor, updated_at: nowIso };
            if ('phone' in patch) next.phone = normalizePhoneDemo(patch.phone);
            if (!isAdminActor) next.owner_username = acc.owner_username;
            updated.push(next);
            return next;
          });
          writeZaloDemoStore(store);
          return sendJson(res, 200, { ok: true, rows: updated });
        }

        if (pathname === '/api/zalo-demo/accounts' && req.method === 'DELETE') {
          const ids = Array.isArray(body.ids) ? body.ids.map(Number) : (body.id ? [Number(body.id)] : []);
          const idSet = new Set(ids);
          const before = store.accounts.length;
          store.accounts = store.accounts.filter(acc => {
            if (!idSet.has(Number(acc.id))) return true;
            if (!isAdminActor && String(acc.owner_username || '').toLowerCase() !== actor) return true;
            return false;
          });
          writeZaloDemoStore(store);
          return sendJson(res, 200, { ok: true, deleted: before - store.accounts.length });
        }

        if (pathname === '/api/zalo-demo/sims' && req.method === 'POST') {
          let nextId = store.simCards.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
          const nowIso = new Date().toISOString();
          const owner = isAdminActor && body.owner_username ? String(body.owner_username).trim().toLowerCase() : actor;
          const created = {
            id: nextId,
            owner_username: owner,
            phone: normalizePhoneDemo(body.phone || ''),
            sim_type: body.sim_type === 'doanh_nghiep' ? 'doanh_nghiep' : 'chinh_chu',
            note: String(body.note || ''),
            updated_by: actor,
            created_at: nowIso,
            updated_at: nowIso
          };
          store.simCards.unshift(created);
          writeZaloDemoStore(store);
          return sendJson(res, 201, { ok: true, row: created });
        }

        if (pathname === '/api/zalo-demo/sims' && req.method === 'PATCH') {
          const id = Number(body.id);
          const patch = body.patch || {};
          const nowIso = new Date().toISOString();
          let updatedRow = null;
          store.simCards = store.simCards.map(s => {
            if (Number(s.id) !== id) return s;
            if (!isAdminActor && String(s.owner_username || '').toLowerCase() !== actor) return s;
            const next = { ...s, ...patch, updated_by: actor, updated_at: nowIso };
            if ('phone' in patch) next.phone = normalizePhoneDemo(patch.phone);
            if (!isAdminActor) next.owner_username = s.owner_username;
            updatedRow = next;
            return next;
          });
          writeZaloDemoStore(store);
          return sendJson(res, 200, { ok: true, row: updatedRow });
        }

        if (pathname === '/api/zalo-demo/sims' && req.method === 'DELETE') {
          const ids = Array.isArray(body.ids) ? body.ids.map(Number) : (body.id ? [Number(body.id)] : []);
          const idSet = new Set(ids);
          const before = store.simCards.length;
          store.simCards = store.simCards.filter(s => {
            if (!idSet.has(Number(s.id))) return true;
            if (!isAdminActor && String(s.owner_username || '').toLowerCase() !== actor) return true;
            return false;
          });
          writeZaloDemoStore(store);
          return sendJson(res, 200, { ok: true, deleted: before - store.simCards.length });
        }

        if (pathname === '/api/zalo-demo/groups' && req.method === 'POST') {
          const targetOwner = (isAdminActor && body.owner_username ? String(body.owner_username) : actor).trim().toLowerCase();
          const nextGroups = Array.isArray(body.groups) ? body.groups : [];
          let nextId = store.employeeGroups.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
          const nowIso = new Date().toISOString();
          store.employeeGroups = store.employeeGroups.filter(g => String(g.owner_username || '').toLowerCase() !== targetOwner);
          for (const g of nextGroups) {
            store.employeeGroups.push({
              id: nextId++,
              owner_username: targetOwner,
              slot_key: String(g.slot_key || '').trim(),
              name: String(g.name || '').trim(),
              sort_order: Number(g.sort_order || 0),
              created_at: nowIso,
              updated_at: nowIso
            });
          }
          writeZaloDemoStore(store);
          return sendJson(res, 200, { ok: true, groups: store.employeeGroups.filter(g => String(g.owner_username || '').toLowerCase() === targetOwner) });
        }

        return sendJson(res, 404, { ok: false, error: 'Demo endpoint not found' });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message || 'Demo API error' });
      }
    })();
    return;
  }

  // Mặc định chuyển thẳng vào Giao diện làm việc chính với thanh menu Sidebar (Hình 2: panel.html)
  if (pathname === '/' || pathname === '' || pathname === '/index.html') {
    pathname = '/panel.html';
  }

  // Ngăn Path Traversal
  const safePath = path.normalize(path.join(__dirname, pathname));
  if (!safePath.startsWith(__dirname)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  // Kiểm tra file có tồn tại không
  fs.stat(safePath, (err, stats) => {
    if (err) {
      // Thử tìm thêm đuôi .html nếu truy cập /panel -> /panel.html
      const htmlCandidate = safePath + '.html';
      if (fs.existsSync(htmlCandidate)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(htmlCandidate).pipe(res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <!doctype html>
        <html lang="vi">
        <head><meta charset="utf-8"><title>404 - Không tìm thấy trang</title></head>
        <body style="font-family:sans-serif;text-align:center;padding:50px;background:#070b14;color:#f8fafc">
          <h1 style="color:#ed6b22">404 - Không tìm thấy trang</h1>
          <p>Đường dẫn <code>${pathname}</code> không tồn tại trên hệ thống.</p>
          <p><a href="/index.html" style="color:#ed6b22;text-decoration:none;font-weight:bold">← Quay lại Trang Chủ</a></p>
        </body>
        </html>
      `);
      return;
    }

    // Nếu là thư mục, thử tìm index.html
    let filePathToRead = safePath;
    if (stats.isDirectory()) {
      filePathToRead = path.join(safePath, 'index.html');
      if (!fs.existsSync(filePathToRead)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    }

    const ext = path.extname(filePathToRead).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isCodeOrHtml = ['.html', '.css', '.js', '.mjs'].includes(ext);

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': isCodeOrHtml ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3600'
    });

    const stream = fs.createReadStream(filePathToRead);
    stream.pipe(res);
  });
});

server.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 NTD Agency Web Platform đang chạy tại:`);
  console.log(`   👉 http://localhost:${PORT}`);
  console.log(`   👉 Trang chủ:   http://localhost:${PORT}/index.html`);
  console.log(`   👉 Đăng nhập:   http://localhost:${PORT}/activate.html`);
  console.log(`   👉 Quản lý Zalo: http://localhost:${PORT}/zalo.html`);
  console.log(`   👉 Bảng điều khiển: http://localhost:${PORT}/panel.html`);
  console.log(`====================================================`);
});

