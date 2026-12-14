/**
 * NTD Agency - Zalo Hub Data & Format Module (zalo_supabase.js)
 * Quy chung dữ liệu Zalo (Acc sống, Acc chết, Sim Trắng, Nhóm chạy) về Supabase chính
 * hoặc Local Demo API (/api/zalo-demo/*) khi chạy thử trên localhost.
 */

import {
  getSupabaseConfig,
  supabaseFetchAllPaged,
  supabaseListUsers,
  supabaseRequest
} from './supabase.js?v=20261214_2130';

export const LOCKED_ALERT_DAYS = 30;

export const DEFAULT_WORK_GROUPS = [
  { slot_key: 'group_1', name: 'Nhóm 1', sort_order: 1 },
  { slot_key: 'group_2', name: 'Nhóm 2', sort_order: 2 },
  { slot_key: 'group_3', name: 'Nhóm 3', sort_order: 3 },
  { slot_key: 'group_4', name: 'Nhóm 4', sort_order: 4 },
  { slot_key: 'group_5', name: 'Nhóm 5', sort_order: 5 },
  { slot_key: 'group_sop', name: 'Nhóm SOP', sort_order: 6 }
];

export const STATUS_OPTIONS = [
  { value: 'uploaded', label: 'Đã đưa lên Chotcare', shortLabel: 'Đã lên Chotcare' },
  { value: 'pending', label: 'Chưa đưa lên Chotcare', shortLabel: 'Chưa lên Chotcare' },
  { value: 'sop', label: 'Đã đưa lên SOP', shortLabel: 'Đã đưa lên SOP' },
  { value: 'nurturing', label: 'Đang nuôi', shortLabel: 'Đang nuôi' },
  { value: 'verifying', label: 'Đợi xác thực', shortLabel: 'Đợi xác thực' },
  { value: 'ran_die', label: 'Đã chạy => Die', shortLabel: 'Đã chạy => Die' },
  { value: 'unrun_die', label: 'Chưa chạy => Die', shortLabel: 'Chưa chạy => Die' }
];

export const LIVE_STATUS_OPTIONS = [
  STATUS_OPTIONS[0],
  STATUS_OPTIONS[3],
  STATUS_OPTIONS[2],
  STATUS_OPTIONS[4]
];

export const DEAD_STATUS_OPTIONS = [
  STATUS_OPTIONS[5],
  STATUS_OPTIONS[6]
];

export function getStatusOptionsForMode(mode) {
  return mode === 'dead' ? DEAD_STATUS_OPTIONS : LIVE_STATUS_OPTIONS;
}

export function getChotcareShortLabel(status) {
  return STATUS_OPTIONS.find(o => o.value === status)?.shortLabel || 'Đang nuôi';
}

export function getTodayVN() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
}

export function formatDateVN(isoDate) {
  if (!isoDate) return '—';
  const clean = String(isoDate).slice(0, 10);
  const parts = clean.split('-');
  if (parts.length !== 3) return String(isoDate);
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function normalizeZaloPhone(phone) {
  const trimmed = String(phone ?? '').trim().replace(/\s+/g, '');
  if (/^\d{9}$/.test(trimmed) && !trimmed.startsWith('0')) {
    return `0${trimmed}`;
  }
  return trimmed;
}

export function normalizeVietnameseText(val) {
  return String(val ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');
}

function parseIsoUtcMs(isoDate) {
  if (!isoDate) return null;
  const m = String(isoDate).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime();
}

export function getDaysSinceDateVN(isoDate, todayIso = getTodayVN()) {
  const start = parseIsoUtcMs(isoDate);
  const end = parseIsoUtcMs(todayIso);
  if (start === null || end === null) return null;
  return Math.floor((end - start) / 86_400_000);
}

export function parseManualDateInput(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return null;
  let y, m, d;
  const iso = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (iso) {
    y = Number(iso[1]); m = Number(iso[2]); d = Number(iso[3]);
  } else {
    const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
    if (!dmy) return null;
    d = Number(dmy[1]); m = Number(dmy[2]);
    const curY = Number(getTodayVN().slice(0, 4));
    y = dmy[3] ? Number(dmy[3]) : curY;
    if (dmy[3] && dmy[3].length <= 2) y += 2000;
  }
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseFlexibleDate(raw) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  }
  const str = String(raw ?? '').trim();
  if (!str) return getTodayVN();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  return parseManualDateInput(str) || getTodayVN();
}

export function parseChotcareText(raw, mode = 'dead') {
  const norm = normalizeVietnameseText(raw);
  if (mode === 'dead') {
    if (norm === 'ran_die' || norm.includes('da chay') || norm === 'uploaded' || norm.includes('chotcare') || norm.includes('sop') || norm === '1' || norm === 'true') {
      return 'ran_die';
    }
    return 'unrun_die';
  }
  if (norm === 'sop' || norm.includes('sop')) return 'sop';
  if (norm === 'nurturing' || norm.includes('dang nuoi') || norm === 'nuoi') return 'nurturing';
  if (norm === 'verifying' || norm.includes('xac thuc')) return 'verifying';
  if (norm === 'uploaded' || norm.includes('chotcare') || norm === 'da len' || norm === '1' || norm === 'true') return 'uploaded';
  return 'nurturing';
}

export function getOwnerWorkGroups(ownerUsername, dbGroups = []) {
  const bySlot = new Map();
  DEFAULT_WORK_GROUPS.forEach(g => bySlot.set(g.slot_key, { ...g }));
  const target = String(ownerUsername || '').trim().toLowerCase();
  if (target) {
    (dbGroups || [])
      .filter(g => String(g.owner_username || '').trim().toLowerCase() === target)
      .forEach(g => {
        bySlot.set(g.slot_key, {
          slot_key: g.slot_key,
          name: g.name,
          sort_order: Number(g.sort_order) || 0
        });
      });
  }
  return Array.from(bySlot.values()).sort((a, b) => a.sort_order - b.sort_order || a.slot_key.localeCompare(b.slot_key));
}

export function getWorkGroupDisplayName(slotKey, ownerGroups = []) {
  if (!slotKey) return 'Chưa chia nhóm';
  const found = ownerGroups.find(g => g.slot_key === slotKey) || DEFAULT_WORK_GROUPS.find(g => g.slot_key === slotKey);
  return found?.name || slotKey;
}

export function parseWorkGroupText(raw, ownerGroups = []) {
  const norm = normalizeVietnameseText(raw);
  if (!norm || norm.includes('chua chia') || norm.includes('khong co')) return '';
  for (const g of ownerGroups) {
    if (normalizeVietnameseText(g.name) === norm || normalizeVietnameseText(g.slot_key) === norm) {
      return g.slot_key;
    }
  }
  if (norm === 'group_sop' || norm === 'group sop' || norm === 'sop' || norm.includes('nhom sop')) return 'group_sop';
  for (let i = 1; i <= 5; i++) {
    if (norm === `nhom ${i}` || norm === `nhom${i}` || norm === String(i) || norm === `n${i}` || norm === `group ${i}` || norm === `group_${i}`) {
      return `group_${i}`;
    }
  }
  return '';
}

// ── Minimal Browser XLSX + CSV Parser (Zero External Dependencies) ────────────
function splitCsvLine(line, sep) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function parseDelimitedText(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (!lines.length) return [];
  const first = lines[0];
  const sep = (first.split('\t').length > first.split(',').length) ? '\t'
    : (first.split(';').length > first.split(',').length ? ';' : ',');
  return lines.map(l => splitCsvLine(l, sep));
}

async function readZipEntries(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('File không đúng định dạng ZIP/XLSX.');
  const cdCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();

  let ptr = cdOffset;
  for (let idx = 0; idx < cdCount; idx++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const compMethod = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    let textOut = '';
    if (compMethod === 0) {
      textOut = decoder.decode(rawSlice);
    } else if (compMethod === 8 && typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(rawSlice);
      writer.close();
      const outBuf = await new Response(ds.readable).arrayBuffer();
      textOut = decoder.decode(outBuf);
    }
    if (textOut) entries.set(name, textOut);
  }
  return entries;
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Z]/gi, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

export async function parseSpreadsheetFile(file) {
  const fileName = String(file?.name || '').toLowerCase();
  if (fileName.endsWith('.csv') || fileName.endsWith('.txt')) {
    const text = await file.text();
    return parseDelimitedText(text);
  }
  if (!fileName.endsWith('.xlsx')) {
    throw new Error('Vui lòng chọn file .xlsx hoặc .csv (UTF-8).');
  }

  const buf = await file.arrayBuffer();
  const entries = await readZipEntries(buf);
  const sheetXml = entries.get('xl/worksheets/sheet1.xml')
    || Array.from(entries.entries()).find(([k]) => k.startsWith('xl/worksheets/sheet') && k.endsWith('.xml'))?.[1];
  if (!sheetXml) throw new Error('Không tìm thấy sheet dữ liệu trong file Excel.');

  const parser = new DOMParser();
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    const ssDoc = parser.parseFromString(ssXml, 'application/xml');
    ssDoc.querySelectorAll('si').forEach(si => {
      sharedStrings.push(si.textContent || '');
    });
  }

  const doc = parser.parseFromString(sheetXml, 'application/xml');
  const rows = [];
  doc.querySelectorAll('sheetData > row').forEach(rowEl => {
    const rowArr = [];
    rowEl.querySelectorAll('c').forEach(cell => {
      const ref = cell.getAttribute('r') || '';
      const colIdx = ref ? colRefToIndex(ref) : rowArr.length;
      const type = cell.getAttribute('t') || '';
      let val = '';
      if (type === 'inlineStr') {
        val = cell.querySelector('is')?.textContent || '';
      } else {
        const rawV = cell.querySelector('v')?.textContent ?? '';
        val = (type === 's' && rawV !== '') ? (sharedStrings[Number(rawV)] ?? '') : rawV;
      }
      while (rowArr.length < colIdx) rowArr.push('');
      rowArr[colIdx] = String(val).trim();
    });
    if (rowArr.some(v => v !== '')) rows.push(rowArr);
  });
  return rows;
}

// ── Backend Transport (Supabase Chính textwlxfxksdtnbzzzok vs Local Demo API) ──
let _cachedBackendMode = null; // 'supabase' | 'demo'

export function resetZaloBackendCache() {
  _cachedBackendMode = null;
}

function isLocalhostHost() {
  if (typeof window === 'undefined' || !window.location) return false;
  const h = window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1';
}

export async function detectZaloBackendMode() {
  if (_cachedBackendMode) return _cachedBackendMode;
  try {
    const cfg = await getSupabaseConfig();
    if (cfg?.url && cfg?.key) {
      await supabaseRequest('zalo_accounts?select=id&limit=1', { timeout: 5000 });
      _cachedBackendMode = 'supabase';
      return 'supabase';
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (isLocalhostHost()) {
      _cachedBackendMode = 'demo';
      return 'demo';
    }
    throw new Error(
      msg.includes('zalo_accounts') || msg.includes('PGRST205') || msg.includes('404')
        ? 'Bảng Quản lý Zalo chưa được tạo trên Supabase chính. Vui lòng chạy script SQL migration trước.'
        : msg
    );
  }
  if (isLocalhostHost()) {
    _cachedBackendMode = 'demo';
    return 'demo';
  }
  throw new Error('Chưa cấu hình kết nối Supabase chính.');
}

async function demoFetch(path, actor, isAdmin, options = {}) {
  const qs = `actor=${encodeURIComponent(actor)}&role=${isAdmin ? 'admin' : 'member'}`;
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${path}${sep}${qs}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function loadZaloState(actorUsername, isAdmin) {
  const mode = await detectZaloBackendMode();
  const actor = String(actorUsername || '').trim().toLowerCase();
  if (mode === 'demo') {
    const data = await demoFetch('/api/zalo-demo/state', actor, isAdmin);
    return {
      backendMode: 'demo',
      accounts: data.accounts || [],
      simCards: data.simCards || [],
      employeeGroups: data.employeeGroups || [],
      owners: data.owners || []
    };
  }

  const ownerFilter = isAdmin ? '' : `&owner_username=eq.${encodeURIComponent(actor)}`;
  const [accounts, simCards, employeeGroups, users] = await Promise.all([
    supabaseFetchAllPaged(`zalo_accounts?select=*${ownerFilter}&order=created_date.desc,id.desc`),
    supabaseFetchAllPaged(`zalo_sim_cards?select=*${ownerFilter}&order=id.desc`),
    supabaseFetchAllPaged(`zalo_employee_groups?select=*${ownerFilter}&order=sort_order.asc,id.asc`),
    isAdmin ? supabaseListUsers().catch(() => []) : Promise.resolve([])
  ]);

  const ownerSet = new Set([actor]);
  (users || []).forEach(u => { if (u?.username) ownerSet.add(String(u.username).trim().toLowerCase()); });
  (accounts || []).forEach(a => { if (a?.owner_username) ownerSet.add(String(a.owner_username).trim().toLowerCase()); });

  return {
    backendMode: 'supabase',
    accounts: accounts || [],
    simCards: simCards || [],
    employeeGroups: employeeGroups || [],
    owners: Array.from(ownerSet).filter(Boolean).sort()
  };
}

async function checkDuplicatePhonesChunked(table, selectCols, cleanList, excludeId = null) {
  const exFilter = excludeId ? `&id=neq.${Number(excludeId)}` : '';
  const allMatches = [];
  const chunkSize = 80;
  for (let i = 0; i < cleanList.length; i += chunkSize) {
    const chunk = cleanList.slice(i, i + chunkSize);
    const encoded = chunk.map(p => `"${p.replace(/"/g, '')}"`).join(',');
    const rows = await supabaseRequest(`${table}?phone=in.(${encoded})${exFilter}&select=${selectCols}`);
    if (Array.isArray(rows) && rows.length > 0) {
      allMatches.push(...rows);
    }
  }
  return allMatches;
}

export async function checkDuplicateZaloPhones(phones, excludeId = null, actorUsername = '', isAdmin = false) {
  const cleanList = Array.from(new Set((phones || []).map(normalizeZaloPhone).filter(Boolean)));
  if (!cleanList.length) return [];
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/check-duplicates', actorUsername, isAdmin, {
      method: 'POST',
      body: { kind: 'account', phones: cleanList, excludeId }
    });
    return res.matches || [];
  }
  return await checkDuplicatePhonesChunked('zalo_accounts', 'id,phone,zalo_name,account_status,owner_username', cleanList, excludeId);
}

export async function checkDuplicateZaloSimPhones(phones, excludeId = null, actorUsername = '', isAdmin = false) {
  const cleanList = Array.from(new Set((phones || []).map(normalizeZaloPhone).filter(Boolean)));
  if (!cleanList.length) return [];
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/check-duplicates', actorUsername, isAdmin, {
      method: 'POST',
      body: { kind: 'sim', phones: cleanList, excludeId }
    });
    return res.matches || [];
  }
  return await checkDuplicatePhonesChunked('zalo_sim_cards', 'id,phone,sim_type,owner_username', cleanList, excludeId);
}

export async function createZaloAccounts(rows, actorUsername, isAdmin) {
  const mode = await detectZaloBackendMode();
  const payloadRows = (Array.isArray(rows) ? rows : [rows]).map(r => ({
    owner_username: (isAdmin && r.owner_username) ? String(r.owner_username).trim().toLowerCase() : actorUsername,
    account_status: r.account_status === 'dead' ? 'dead' : 'live',
    created_date: r.created_date || getTodayVN(),
    zalo_name: String(r.zalo_name || '').trim(),
    phone: normalizeZaloPhone(r.phone || ''),
    password: String(r.password || 'tcdtdng@1234'),
    cccd_verifier: String(r.cccd_verifier || '').trim(),
    device: String(r.device || '').trim(),
    chotcare_status: String(r.chotcare_status || (r.account_status === 'dead' ? 'unrun_die' : 'nurturing')),
    locked_date: r.locked_date || null,
    work_group: String(r.work_group || ''),
    note: String(r.note || ''),
    updated_by: actorUsername
  }));

  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/accounts', actorUsername, isAdmin, {
      method: 'POST',
      body: { rows: payloadRows }
    });
    return res.rows || [];
  }

  return await supabaseRequest('zalo_accounts', {
    method: 'POST',
    body: JSON.stringify(payloadRows)
  });
}

export async function updateZaloAccounts(ids, patch, actorUsername, isAdmin) {
  const idList = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean);
  if (!idList.length) return [];
  const mode = await detectZaloBackendMode();
  const cleanPatch = { ...patch, updated_by: actorUsername };
  if ('phone' in cleanPatch) cleanPatch.phone = normalizeZaloPhone(cleanPatch.phone);
  if (!isAdmin) delete cleanPatch.owner_username;

  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/accounts', actorUsername, isAdmin, {
      method: 'PATCH',
      body: { ids: idList, patch: cleanPatch }
    });
    return res.rows || [];
  }

  const ownerGuard = isAdmin ? '' : `&owner_username=eq.${encodeURIComponent(actorUsername)}`;
  return await supabaseRequest(`zalo_accounts?id=in.(${idList.join(',')})${ownerGuard}`, {
    method: 'PATCH',
    body: JSON.stringify(cleanPatch)
  });
}

export async function deleteZaloAccounts(ids, actorUsername, isAdmin) {
  const idList = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean);
  if (!idList.length) return;
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    await demoFetch('/api/zalo-demo/accounts', actorUsername, isAdmin, {
      method: 'DELETE',
      body: { ids: idList }
    });
    return;
  }
  const ownerGuard = isAdmin ? '' : `&owner_username=eq.${encodeURIComponent(actorUsername)}`;
  await supabaseRequest(`zalo_accounts?id=in.(${idList.join(',')})${ownerGuard}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' }
  });
}

export async function clearDeadZaloConflict(deadId, phone, actorUsername, isAdmin) {
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    await demoFetch('/api/zalo-demo/accounts', actorUsername, isAdmin, {
      method: 'DELETE',
      body: { id: Number(deadId) }
    });
    return true;
  }
  await supabaseRequest(`zalo_accounts?id=eq.${Number(deadId)}&account_status=eq.dead&phone=eq.${encodeURIComponent(normalizeZaloPhone(phone))}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' }
  });
  return true;
}

export async function createZaloSim(row, actorUsername, isAdmin) {
  const mode = await detectZaloBackendMode();
  const payload = {
    owner_username: (isAdmin && row.owner_username) ? String(row.owner_username).trim().toLowerCase() : actorUsername,
    phone: normalizeZaloPhone(row.phone || ''),
    sim_type: row.sim_type === 'doanh_nghiep' ? 'doanh_nghiep' : 'chinh_chu',
    note: String(row.note || ''),
    updated_by: actorUsername
  };
  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/sims', actorUsername, isAdmin, {
      method: 'POST',
      body: payload
    });
    return res.row;
  }
  const rows = await supabaseRequest('zalo_sim_cards', {
    method: 'POST',
    body: JSON.stringify([payload])
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

export async function updateZaloSim(id, patch, actorUsername, isAdmin) {
  const mode = await detectZaloBackendMode();
  const cleanPatch = { ...patch, updated_by: actorUsername };
  if ('phone' in cleanPatch) cleanPatch.phone = normalizeZaloPhone(cleanPatch.phone);
  if (!isAdmin) delete cleanPatch.owner_username;
  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/sims', actorUsername, isAdmin, {
      method: 'PATCH',
      body: { id: Number(id), patch: cleanPatch }
    });
    return res.row;
  }
  const ownerGuard = isAdmin ? '' : `&owner_username=eq.${encodeURIComponent(actorUsername)}`;
  const rows = await supabaseRequest(`zalo_sim_cards?id=eq.${Number(id)}${ownerGuard}`, {
    method: 'PATCH',
    body: JSON.stringify(cleanPatch)
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

export async function deleteZaloSims(ids, actorUsername, isAdmin) {
  const idList = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean);
  if (!idList.length) return;
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    await demoFetch('/api/zalo-demo/sims', actorUsername, isAdmin, {
      method: 'DELETE',
      body: { ids: idList }
    });
    return;
  }
  const ownerGuard = isAdmin ? '' : `&owner_username=eq.${encodeURIComponent(actorUsername)}`;
  await supabaseRequest(`zalo_sim_cards?id=in.(${idList.join(',')})${ownerGuard}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' }
  });
}

export async function saveZaloEmployeeGroups(targetOwner, nextGroups, actorUsername, isAdmin) {
  const owner = (isAdmin && targetOwner) ? String(targetOwner).trim().toLowerCase() : actorUsername;
  const mode = await detectZaloBackendMode();
  if (mode === 'demo') {
    const res = await demoFetch('/api/zalo-demo/groups', actorUsername, isAdmin, {
      method: 'POST',
      body: { owner_username: owner, groups: nextGroups }
    });
    return res.groups || [];
  }
  await supabaseRequest(`zalo_employee_groups?owner_username=eq.${encodeURIComponent(owner)}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' }
  });
  const payload = (nextGroups || []).map((g, i) => ({
    owner_username: owner,
    slot_key: g.slot_key,
    name: String(g.name || '').trim(),
    sort_order: Number(g.sort_order ?? i + 1)
  }));
  if (!payload.length) return [];
  return await supabaseRequest('zalo_employee_groups', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export const ZALO_TABLES_SCHEMA_SQL = `-- Tạo 3 bảng Quản lý Zalo trên Supabase chính (textwlxfxksdtnbzzzok)
create table if not exists public.zalo_employee_groups (
  id bigint generated always as identity primary key,
  owner_username text not null,
  slot_key text not null,
  name text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_username, slot_key)
);

create table if not exists public.zalo_accounts (
  id bigint generated always as identity primary key,
  owner_username text not null,
  account_status text not null default 'live',
  created_date date not null default current_date,
  zalo_name text not null,
  phone text not null,
  password text not null,
  cccd_verifier text not null default '',
  device text not null default '',
  chotcare_status text not null default 'nurturing',
  locked_date date,
  work_group text not null default '',
  note text not null default '',
  updated_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.zalo_sim_cards (
  id bigint generated always as identity primary key,
  owner_username text not null,
  phone text not null,
  sim_type text not null default 'chinh_chu',
  note text not null default '',
  updated_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_zalo_accounts_owner_status on public.zalo_accounts(owner_username, account_status);
create index if not exists idx_zalo_accounts_phone on public.zalo_accounts(phone);
create index if not exists idx_zalo_sim_cards_owner on public.zalo_sim_cards(owner_username);
create index if not exists idx_zalo_sim_cards_phone on public.zalo_sim_cards(phone);

alter table public.zalo_employee_groups enable row level security;
alter table public.zalo_accounts enable row level security;
alter table public.zalo_sim_cards enable row level security;
grant select, insert, update, delete on public.zalo_employee_groups, public.zalo_accounts, public.zalo_sim_cards to anon, authenticated;
grant usage, select on all sequences in schema public to anon, authenticated;
drop policy if exists "zalo_employee_groups_all" on public.zalo_employee_groups;
create policy "zalo_employee_groups_all" on public.zalo_employee_groups for all to anon, authenticated using (true) with check (true);
drop policy if exists "zalo_accounts_all" on public.zalo_accounts;
create policy "zalo_accounts_all" on public.zalo_accounts for all to anon, authenticated using (true) with check (true);
drop policy if exists "zalo_sim_cards_all" on public.zalo_sim_cards;
create policy "zalo_sim_cards_all" on public.zalo_sim_cards for all to anon, authenticated using (true) with check (true);`;

export async function resetZaloDemoData(actorUsername, isAdmin) {
  return await demoFetch('/api/zalo-demo/reset', actorUsername, isAdmin, { method: 'POST', body: {} });
}
