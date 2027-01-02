/**
 * NTD Agency - Supabase Database Client & RBAC (supabase.js)
 * Quản lý kết nối cơ sở dữ liệu Supabase, phân quyền Admin/Member và xác thực người dùng.
 */

import { sanitizeScheduledJobsForCloud } from './post_schedule_helper.js';
import { isValidMapsJob, pickBestMapsJob, extractMapsJobSnapshot } from './maps_job_state.js';
import { mergeFacebookNotifications, filterNotificationsByViewerAccess, normalizeNotificationOwner, pruneExpiredNotifications } from './fb_notifications_helper.js?v=20261223_1100';

// Key lưu trữ cấu hình trong chrome.storage.local
export const STORAGE_SUPABASE_URL = 'ntd_supabase_url';
export const STORAGE_SUPABASE_KEY = 'ntd_supabase_key';

// URL dự án mẫu cũ (tự động nâng cấp nếu thiết bị vẫn đang cache cấu hình mặc định cũ)
const LEGACY_DEFAULT_SUPABASE_URL = 'https://jwketbnfapscggpvnbui.supabase.co';
const LEGACY_DEFAULT_SUPABASE_KEY = 'sb_publishable_HK-WyUKi4lK9RBJvSrf4Kg_i920nRCv';

// Cấu hình mặc định mới (Project: website-duy)
export const DEFAULT_SUPABASE_URL = 'https://textwlxfxksdtnbzzzok.supabase.co';
export const DEFAULT_SUPABASE_KEY = 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE';

/**
 * Tạo headers chuẩn cho Supabase Data API:
 * - Luôn gửi `apikey`
 * - Chỉ gắn `Authorization: Bearer ...` cho legacy JWT key (`eyJ...`), tránh lỗi parse JWT với `sb_publishable_...`
 */
export function buildSupabaseHeaders(apiKey, extra = {}) {
  const cleanKey = String(apiKey || '').trim();
  const headers = {
    'apikey': cleanKey,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation',
    ...extra
  };
  if (cleanKey.startsWith('eyJ')) {
    headers['Authorization'] = `Bearer ${cleanKey}`;
  }
  return headers;
}

/**
 * Lấy cấu hình Supabase hiện tại
 */
export async function getSupabaseConfig() {
  try {
    const res = await chrome.storage.local.get([STORAGE_SUPABASE_URL, STORAGE_SUPABASE_KEY]);
    const storedUrl = (res[STORAGE_SUPABASE_URL] || '').trim().replace(/\/+$/, '');
    const storedKey = (res[STORAGE_SUPABASE_KEY] || '').trim();

    const isEmptyOrLegacy = !storedUrl || storedUrl === LEGACY_DEFAULT_SUPABASE_URL || storedKey === LEGACY_DEFAULT_SUPABASE_KEY;
    const url = isEmptyOrLegacy ? DEFAULT_SUPABASE_URL : storedUrl;
    const key = isEmptyOrLegacy ? DEFAULT_SUPABASE_KEY : (storedKey || DEFAULT_SUPABASE_KEY);

    // Tự động lưu / nâng cấp lên giá trị mặc định mới vào storage
    if (isEmptyOrLegacy && DEFAULT_SUPABASE_URL) {
      await chrome.storage.local.set({
        [STORAGE_SUPABASE_URL]: url,
        [STORAGE_SUPABASE_KEY]: key
      });
    }
    return { url, key };
  } catch (_) {
    return { url: DEFAULT_SUPABASE_URL, key: DEFAULT_SUPABASE_KEY };
  }
}

/**
 * Lưu cấu hình Supabase
 */
export async function setSupabaseConfig(url, key) {
  const cleanUrl = (url || '').trim().replace(/\/+$/, '');
  const cleanKey = (key || '').trim();
  await chrome.storage.local.set({
    [STORAGE_SUPABASE_URL]: cleanUrl,
    [STORAGE_SUPABASE_KEY]: cleanKey
  });
  return { url: cleanUrl, key: cleanKey };
}

/**
 * Kiểm tra xem Supabase đã được cấu hình hay chưa
 */
export async function isSupabaseConfigured() {
  const cfg = await getSupabaseConfig();
  return Boolean(cfg.url && cfg.key && cfg.url.startsWith('http'));
}

const INTERN_ROLE_NOTE_MARKER = '[Role: intern]';
const ROLE_NOTE_TAG_REGEX = /\s*\[Role:\s*(?:intern|thuc_tap_sinh|member|admin)\]/gi;

export function stripRoleNoteTag(note = '') {
  return String(note || '').replace(ROLE_NOTE_TAG_REGEX, '').trim();
}

function withRoleNoteTag(note = '', role = '') {
  const clean = stripRoleNoteTag(note);
  if (role === 'intern') {
    return clean ? `${clean} ${INTERN_ROLE_NOTE_MARKER}` : INTERN_ROLE_NOTE_MARKER;
  }
  return clean;
}

function isRoleCheckConstraintError(err) {
  return err?.code === '23514' || String(err?.message || '').includes('ntd_users_role_check');
}

function isDuplicateUserError(err) {
  return err?.code === '23505' || err?.status === 409 || String(err?.message || '').toLowerCase().includes('duplicate key');
}

/**
 * Chuẩn hóa vai trò người dùng ('admin' | 'member' | 'intern')
 */
export function normalizeSupabaseRole(role = '', note = '') {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'admin') return 'admin';
  if (r === 'intern' || r === 'thuc_tap_sinh' || r === 'thực tập sinh') return 'intern';
  if (/\[Role:\s*(?:intern|thuc_tap_sinh)\]/i.test(String(note || ''))) return 'intern';
  return 'member';
}

/**
 * Helper thực hiện REST request tới Supabase
 */
export async function supabaseRequest(endpoint, options = {}) {
  const cfg = await getSupabaseConfig();
  if (!cfg.url || !cfg.key) {
    throw new Error('Chưa cấu hình Supabase URL hoặc API Key.');
  }

  const url = `${cfg.url}/rest/v1/${endpoint.replace(/^\/+/, '')}`;
  const headers = buildSupabaseHeaders(cfg.key, options.headers || {});

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeout || 15000);

  try {
    const fetchOpts = {
      ...options,
      headers,
      signal: controller.signal
    };
    if (options.keepalive) fetchOpts.keepalive = true;
    const res = await fetch(url, fetchOpts);
    clearTimeout(timeoutId);

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = text;
    }

    if (!res.ok) {
      const errMsg = (data && typeof data === 'object' && (data.message || data.error || data.hint)) || `HTTP ${res.status}`;
      const err = new Error(errMsg);
      err.status = res.status;
      err.code = data && typeof data === 'object' ? data.code : '';
      throw err;
    }

    const methodUpper = String(options.method || 'GET').toUpperCase();
    if (
      methodUpper === 'GET' &&
      endpoint.startsWith('ntd_users') &&
      endpoint.includes('select=*') &&
      Array.isArray(data) &&
      data.length > 0 &&
      data[0] &&
      typeof data[0] === 'object'
    ) {
      const hasAccNuoiCol = Object.prototype.hasOwnProperty.call(data[0], 'acc_nuoi_count');
      setAccNuoiSchemaSupport(hasAccNuoiCol).catch(() => { });
    }

    return data;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') throw new Error('Hết thời gian kết nối tới Supabase (Timeout).');
    throw err;
  }
}

async function probeSupabaseTable(cleanUrl, cleanKey, tableName) {
  const res = await fetch(`${cleanUrl}/rest/v1/${tableName}?select=id&limit=1`, {
    method: 'GET',
    headers: buildSupabaseHeaders(cleanKey, { 'Range': '0-0' })
  });
  const text = await res.text();
  return { status: res.status, text };
}

/**
 * Kiểm tra kết nối tới Supabase và trạng thái 4 bảng đồng bộ
 */
export async function testSupabaseConnection(url, key) {
  try {
    const cleanUrl = (url || '').trim().replace(/\/+$/, '');
    const cleanKey = (key || '').trim();

    if (!cleanUrl || !cleanKey) {
      return { ok: false, error: 'Vui lòng nhập đầy đủ Supabase URL và Publishable/Anon Key.' };
    }

    const coreProbe = await probeSupabaseTable(cleanUrl, cleanKey, 'ntd_users');
    if (coreProbe.status === 200 || coreProbe.status === 206) {
      const syncTables = ['ntd_workspaces', 'ntd_scanned_phones', 'ntd_scanned_groups'];
      const probes = await Promise.all(syncTables.map(t => probeSupabaseTable(cleanUrl, cleanKey, t).then(r => ({ table: t, ok: r.status === 200 || r.status === 206 }))));
      const missingSync = probes.filter(p => !p.ok).map(p => p.table);
      if (missingSync.length > 0) {
        return {
          ok: true,
          needSyncTables: true,
          missingTables: missingSync,
          message: `Đã nối bảng ntd_users! Còn thiếu ${missingSync.length} bảng đồng bộ (${missingSync.join(', ')}). Hãy chạy đoạn SQL mới nhất bên dưới trong Supabase SQL Editor.`
        };
      }
      return { ok: true, message: 'Kết nối hoàn hảo! Đủ cả 4 bảng (ntd_users, ntd_workspaces, ntd_scanned_phones, ntd_scanned_groups).' };
    }

    if (coreProbe.status === 404 || coreProbe.status === 400 || coreProbe.text.includes('PGRST205')) {
      if (coreProbe.text.includes('does not exist') || coreProbe.text.includes('ntd_users') || coreProbe.text.includes('PGRST205')) {
        return {
          ok: true,
          needTable: true,
          message: 'Kết nối API Supabase thành công nhưng chưa có các bảng dữ liệu! Hãy sao chép đoạn SQL bên dưới chạy trong Supabase SQL Editor.'
        };
      }
      return { ok: false, error: `Lỗi Supabase: ${coreProbe.text}` };
    }

    return { ok: false, error: `Mã HTTP ${coreProbe.status}: ${coreProbe.text}` };
  } catch (err) {
    return { ok: false, error: 'Không thể kết nối tới Supabase: ' + err.message };
  }
}

/**
 * Tách và chuẩn hóa danh sách các mã máy tính được phép (hỗ trợ nhiều máy tính cho 1 tài khoản)
 * @param {string} rawStr Chuỗi chứa 1 hoặc nhiều mã máy (cách nhau bởi phẩy, chấm phẩy, khoảng trắng, xuống dòng)
 * @returns {string[]} Danh sách các mã máy chuẩn hóa (chữ thường, loại bỏ trùng lặp)
 */
export function parseMachineIds(rawStr) {
  if (!rawStr || typeof rawStr !== 'string') return [];
  const parts = rawStr.split(/[\s,;\n\r\t]+/).map(s => s.trim().toLowerCase()).filter(s => s.length >= 8);
  return Array.from(new Set(parts));
}

/**
 * Ghép danh sách mã máy thành chuỗi chuẩn lưu trữ (cách nhau bởi dấu phẩy)
 * @param {string[]|string} mids 
 * @returns {string}
 */
export function formatMachineIds(mids) {
  if (Array.isArray(mids)) {
    return Array.from(new Set(mids.map(s => String(s || '').trim().toLowerCase()).filter(s => s.length >= 8))).join(', ');
  }
  return parseMachineIds(mids).join(', ');
}

/**
 * Kiểm tra xem một mã máy có thuộc danh sách được cấp quyền hay không
 * @param {string} rawStored Chuỗi lưu trong DB
 * @param {string} inputMid Mã máy hiện tại của người dùng
 * @returns {boolean}
 */
export function isMachineIdAllowed(rawStored, inputMid) {
  const allowed = parseMachineIds(rawStored);
  if (allowed.length === 0) return true; // Chưa ghim máy nào -> Cho phép và tự động ghim
  const target = (inputMid || '').trim().toLowerCase();
  if (!target) return true; // Không có mã máy gửi lên
  return allowed.includes(target);
}

/**
 * Đăng nhập người dùng qua Supabase
 */
export async function supabaseLogin(username, password, machineId, options = {}) {
  const u = (username || '').trim().toLowerCase();
  const p = (password || '').trim();

  // 1. Tìm user theo username (hỗ trợ cả khi có hoặc không có tiền tố dng_)
  let users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=*`);
  if ((!users || users.length === 0) && !u.startsWith('dng_')) {
    users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent('dng_' + u)}&select=*`);
  }
  if ((!users || users.length === 0) && u.startsWith('dng_')) {
    users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u.slice(4))}&select=*`);
  }
  if (!users || users.length === 0) {
    return { ok: false, error: 'Tài khoản không tồn tại trên hệ thống.' };
  }

  const user = users[0];
  const canonicalUsername = user.username;

  // Kiểm tra mật khẩu
  if (user.password !== p) {
    return {
      ok: false,
      wrongPassword: true,
      userFound: true,
      error: 'Mật khẩu không chính xác. Vui lòng bấm "Ẩn/Hiện" để kiểm tra lại (lưu ý chữ hoa/thường và dấu cách).'
    };
  }

  // Kiểm tra trạng thái khóa
  if (user.status === 'locked' || user.status === 'khoa') {
    return { ok: false, locked: true, error: 'Tài khoản này đã bị khóa bởi Quản trị viên.' };
  }

  // Kiểm tra hạn sử dụng
  const now = new Date();
  const expiryDate = new Date(user.expiry_date || user.expiry);
  if (isNaN(expiryDate.getTime()) || expiryDate < now) {
    return {
      ok: false,
      expired: true,
      error: `Tài khoản đã hết hạn vào ngày ${expiryDate.toLocaleDateString('vi-VN')}. Vui lòng liên hệ Admin để gia hạn.`
    };
  }

  // Kiểm tra và Ghim mã máy (Hỗ trợ nhiều máy tính cho 1 tài khoản)
  const currentMid = (machineId || '').trim().toLowerCase();
  const allowedMids = parseMachineIds(user.machine_id);
  const isRemoteController = Boolean(options && (options.isRemoteController || options.skipMachineLock));

  let updatedMachine = user.machine_id;

  if (!isRemoteController) {
    if (allowedMids.length === 0 && currentMid) {
      // Lần đầu đăng nhập trên thiết bị -> Tự động ghim mã máy này
      try {
        const loginPatch = { machine_id: currentMid, last_login: new Date().toISOString() };
        if (!isTodayVietnamTime(user.last_login)) {
          loginPatch.today_posts = 0;
          loginPatch.today_group_scans = 0;
          loginPatch.today_maps_scans = 0;
        }
        await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(canonicalUsername)}`, {
          method: 'PATCH',
          body: JSON.stringify(loginPatch)
        });
        updatedMachine = currentMid;
      } catch (_) { }
    } else if (allowedMids.length > 0 && currentMid && !allowedMids.includes(currentMid)) {
      // Máy tính hiện tại KHÔNG nằm trong danh sách mã máy được cấp phép
      return {
        ok: false,
        lockedToOtherMachine: true,
        sheetMid: allowedMids[0],
        allowedMids: allowedMids,
        currentMid: currentMid,
        error: `⚠️ Tài khoản này chưa được cấp quyền trên máy tính này!\n• Mã máy hiện tại của bạn: ${currentMid}\n• Tài khoản đang ghim ${allowedMids.length} máy tính khác.\n\n👉 Vui lòng sao chép Mã máy này gửi cho Quản trị viên để được thêm vào danh sách máy được phép sử dụng!`
      };
    } else {
      // Cập nhật last_login (nếu sang ngày mới VN thì đồng thời reset số liệu ngày cũ về 0)
      const loginPatch = { last_login: new Date().toISOString() };
      if (!isTodayVietnamTime(user.last_login)) {
        loginPatch.today_posts = 0;
        loginPatch.today_group_scans = 0;
        loginPatch.today_maps_scans = 0;
      }
      supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(canonicalUsername)}`, {
        method: 'PATCH',
        body: JSON.stringify(loginPatch)
      }).catch(() => { });
    }
  } else {
    // Phiên điều khiển từ xa (iPhone / Mobile Web / Remote Controller): ghi nhận last_login, không ép mã máy
    const loginPatch = { last_login: new Date().toISOString() };
    if (!isTodayVietnamTime(user.last_login)) {
      loginPatch.today_posts = 0;
      loginPatch.today_group_scans = 0;
      loginPatch.today_maps_scans = 0;
    }
    supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(canonicalUsername)}`, {
      method: 'PATCH',
      body: JSON.stringify(loginPatch)
    }).catch(() => { });
  }

  const role = normalizeSupabaseRole(user.role, user.note);

  return {
    ok: true,
    data: {
      username: user.username,
      role: role,
      expiry: expiryDate.toISOString(),
      expiryFormatted: expiryDate.toLocaleDateString('vi-VN'),
      machineId: updatedMachine || machineId,
      allowedMids,
      status: user.status || 'active',
      note: stripRoleNoteTag(user.note || '')
    }
  };
}

/**
 * Kiểm tra trạng thái tài khoản trên Supabase (cho sync ngầm)
 */
export async function supabaseCheckLicense(username, currentMachineId = null) {
  try {
    const u = (username || '').trim().toLowerCase();
    let users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=*`);
    if ((!users || users.length === 0) && !u.startsWith('dng_')) {
      users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent('dng_' + u)}&select=*`);
    }
    if ((!users || users.length === 0) && u.startsWith('dng_')) {
      users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u.slice(4))}&select=*`);
    }
    if (!users || users.length === 0) return null;

    const user = users[0];
    const canonicalUsername = user.username;
    const expiryDate = new Date(user.expiry_date || user.expiry);
    const role = normalizeSupabaseRole(user.role, user.note);

    const allowedMids = parseMachineIds(user.machine_id);
    let machineMismatch = false;
    if (currentMachineId && allowedMids.length > 0) {
      const cleanMid = currentMachineId.trim().toLowerCase();
      if (!allowedMids.includes(cleanMid)) {
        machineMismatch = true;
      }
    }

    // Cập nhật last_login ngầm để ghi nhận phiên hoạt động (nếu qua ngày mới VN thì reset bộ đếm ngày hôm qua về 0)
    const licensePatch = { last_login: new Date().toISOString() };
    if (!isTodayVietnamTime(user.last_login)) {
      licensePatch.today_posts = 0;
      licensePatch.today_group_scans = 0;
      licensePatch.today_maps_scans = 0;
    }
    supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(canonicalUsername)}`, {
      method: 'PATCH',
      body: JSON.stringify(licensePatch)
    }).catch(() => { });

    return {
      username: user.username,
      role: role,
      status: user.status || 'active',
      isLocked: user.status === 'locked' || user.status === 'khoa',
      isExpired: expiryDate < new Date(),
      expiry: expiryDate.toISOString(),
      expiryFormatted: expiryDate.toLocaleDateString('vi-VN'),
      machineId: user.machine_id || '',
      allowedMids,
      machineMismatch
    };
  } catch (_) {
    return null;
  }
}

export const TELEMETRY_LEDGER_KEY = 'dailyUserTelemetryLedger';

/**
 * Lấy chuỗi ngày YYYY-MM-DD chuẩn theo múi giờ Việt Nam (Asia/Ho_Chi_Minh GMT+7)
 */
export function getVietnamDateStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  } catch (_) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
}

export function getVietnamDayStartIso(date = new Date()) {
  const dayStr = getVietnamDateStr(date);
  return new Date(`${dayStr}T00:00:00+07:00`).toISOString();
}

/**
 * Mutex tuần tự hóa thao tác đọc/cộng dồn/đồng bộ telemetry trên cùng origin (đa tab + service worker)
 */
export async function withTelemetryMutex(fn) {
  const runInQueue = () => {
    const prev = globalThis.__ntdTelemetryQueue || Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    globalThis.__ntdTelemetryQueue = next.catch(() => { });
    return next;
  };
  try {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      return await navigator.locks.request('ntd_telemetry_ledger_lock_v1', () => runInQueue());
    }
  } catch (_) { }
  return await runInQueue();
}

/**
 * Kiểm tra xem một mốc thời gian có thuộc về ngày hôm nay theo giờ Việt Nam (Asia/Ho_Chi_Minh GMT+7) hay không
 */
export function isTodayVietnamTime(dateStr) {
  if (!dateStr) return false;
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return false;
    return getVietnamDateStr(d) === getVietnamDateStr(new Date());
  } catch (_) {
    return false;
  }
}

let _ntdUsersSupportsAccNuoiCol = null;
let _ntdUsersAccNuoiCheckedAt = 0;
const ACC_NUOI_SCHEMA_TTL_MS = 30 * 60 * 1000;
const ACC_NUOI_SCHEMA_CACHE_KEY = 'ntd_users_acc_nuoi_schema_cache';

async function setAccNuoiSchemaSupport(supported) {
  const checkedAt = Date.now();
  _ntdUsersSupportsAccNuoiCol = Boolean(supported);
  _ntdUsersAccNuoiCheckedAt = checkedAt;
  const payload = { supported: _ntdUsersSupportsAccNuoiCol, checkedAt };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ACC_NUOI_SCHEMA_CACHE_KEY, JSON.stringify(payload));
    }
  } catch (_) { }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
      await chrome.storage.local.set({ [ACC_NUOI_SCHEMA_CACHE_KEY]: payload });
    }
  } catch (_) { }
}

async function getAccNuoiSchemaSupport() {
  const now = Date.now();
  if (_ntdUsersSupportsAccNuoiCol !== null && (now - _ntdUsersAccNuoiCheckedAt) < ACC_NUOI_SCHEMA_TTL_MS) {
    return _ntdUsersSupportsAccNuoiCol;
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      const res = await chrome.storage.local.get(ACC_NUOI_SCHEMA_CACHE_KEY);
      const cached = res?.[ACC_NUOI_SCHEMA_CACHE_KEY];
      if (cached && typeof cached.supported === 'boolean' && (now - (Number(cached.checkedAt) || 0)) < ACC_NUOI_SCHEMA_TTL_MS) {
        _ntdUsersSupportsAccNuoiCol = cached.supported;
        _ntdUsersAccNuoiCheckedAt = Number(cached.checkedAt) || now;
        return _ntdUsersSupportsAccNuoiCol;
      }
    }
  } catch (_) { }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ACC_NUOI_SCHEMA_CACHE_KEY);
      const cached = raw ? JSON.parse(raw) : null;
      if (cached && typeof cached.supported === 'boolean' && (now - (Number(cached.checkedAt) || 0)) < ACC_NUOI_SCHEMA_TTL_MS) {
        _ntdUsersSupportsAccNuoiCol = cached.supported;
        _ntdUsersAccNuoiCheckedAt = Number(cached.checkedAt) || now;
        return _ntdUsersSupportsAccNuoiCol;
      }
    }
  } catch (_) { }
  return null;
}

function isAccNuoiSchemaMissingError(err) {
  const msg = String(err?.message || err || '');
  return err?.code === '42703' || err?.code === 'PGRST204' || msg.includes('acc_nuoi_count');
}

async function patchNtdUserWithSchemaFallback(queryEndpoint, payloadObj, extraHeaders = {}) {
  const bodyObj = { ...payloadObj };
  const supported = await getAccNuoiSchemaSupport();
  if (supported === false) {
    delete bodyObj.acc_nuoi_count;
  }
  const hasAccNuoi = 'acc_nuoi_count' in bodyObj;
  try {
    const res = await supabaseRequest(queryEndpoint, {
      method: 'PATCH',
      headers: extraHeaders,
      body: JSON.stringify(bodyObj)
    });
    if (hasAccNuoi) {
      await setAccNuoiSchemaSupport(true);
    }
    return res;
  } catch (err) {
    if (hasAccNuoi && isAccNuoiSchemaMissingError(err)) {
      await setAccNuoiSchemaSupport(false);
      delete bodyObj.acc_nuoi_count;
      if (Object.keys(bodyObj).length === 0) return [];
      return await supabaseRequest(queryEndpoint, {
        method: 'PATCH',
        headers: extraHeaders,
        body: JSON.stringify(bodyObj)
      });
    }
    throw err;
  }
}

/**
 * Tự động làm sạch các dòng đã qua ngày hôm trước trên cơ sở dữ liệu Supabase (chạy ngầm)
 */
async function autoResetStaleDailyStats(usernames) {
  if (!Array.isArray(usernames) || usernames.length === 0) return;
  try {
    const startIso = getVietnamDayStartIso();
    const list = usernames.map(u => `"${String(u || '').replace(/"/g, '')}"`).join(',');
    await supabaseRequest(`ntd_users?username=in.(${list})&or=(last_login.is.null,last_login.lt.${encodeURIComponent(startIso)})`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        today_posts: 0,
        today_group_scans: 0,
        today_maps_scans: 0
      })
    });
  } catch (err) {
    console.warn('Lỗi tự động đặt lại số liệu ngày mới trên Supabase:', err.message);
  }
}

/**
 * [ADMIN] Đặt lại toàn bộ số liệu hôm nay (bài đăng, quét nhóm, quét maps) về 0 cho tất cả hoặc các user qua ngày mới
 */
export async function supabaseResetAllDailyStats(onlyStale = true) {
  try {
    let endpoint = 'ntd_users';
    if (onlyStale) {
      const startIso = getVietnamDayStartIso();
      endpoint = `ntd_users?or=(last_login.is.null,last_login.lt.${encodeURIComponent(startIso)})`;
    }
    await supabaseRequest(endpoint, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        today_posts: 0,
        today_group_scans: 0,
        today_maps_scans: 0
      })
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function sumTelemetryDevices(telPayload) {
  let sumP = 0, sumG = 0, sumM = 0;
  if (telPayload?.devices && typeof telPayload.devices === 'object') {
    for (const d of Object.values(telPayload.devices)) {
      if (!d || typeof d !== 'object') continue;
      sumP += Math.max(0, Number(d.posts) || 0);
      sumG += Math.max(0, Number(d.groupScans) || 0);
      sumM += Math.max(0, Number(d.mapsScans) || 0);
    }
  }
  return { sumP, sumG, sumM };
}

function resolveDailyTelemetryTotals(wsTel, todayVn, {
  fallbackPosts = 0,
  fallbackGroups = 0,
  fallbackMaps = 0,
  dailyPostStatsSum = 0
} = {}) {
  if (wsTel && typeof wsTel === 'object' && wsTel.date === todayVn) {
    const { sumP, sumG, sumM } = sumTelemetryDevices(wsTel);
    const ov = wsTel.adminOverride;
    if (ov && ov.date === todayVn) {
      const ovPosts = Math.max(0, Number(ov.posts) || 0);
      const ovGroups = Math.max(0, Number(ov.groupScans) || 0);
      const ovMaps = Math.max(0, Number(ov.mapsScans) || 0);
      // Nếu có hoạt động MỚI phát sinh sau thời điểm Admin chỉnh tay, cộng nối tiếp thay vì đóng băng cả ngày
      const extraP = ov.baselineSumP !== undefined
        ? Math.max(0, sumP - Math.max(0, Number(ov.baselineSumP) || 0))
        : (ovPosts === 0 ? sumP : 0);
      const extraDps = ov.baselineDps !== undefined
        ? Math.max(0, dailyPostStatsSum - Math.max(0, Number(ov.baselineDps) || 0))
        : (ovPosts === 0 ? dailyPostStatsSum : 0);
      const extraG = ov.baselineGroupScans !== undefined
        ? Math.max(0, sumG - Math.max(0, Number(ov.baselineGroupScans) || 0))
        : (ovGroups === 0 ? sumG : 0);
      const extraM = ov.baselineMapsScans !== undefined
        ? Math.max(0, sumM - Math.max(0, Number(ov.baselineMapsScans) || 0))
        : (ovMaps === 0 ? sumM : 0);

      return {
        hasAdminOverride: true,
        posts: ovPosts + Math.max(extraP, extraDps),
        groupScans: ovGroups + extraG,
        mapsScans: ovMaps + extraM
      };
    }
    return {
      hasAdminOverride: false,
      posts: Math.max(fallbackPosts, sumP, dailyPostStatsSum),
      groupScans: Math.max(fallbackGroups, sumG),
      mapsScans: Math.max(fallbackMaps, sumM)
    };
  }
  return {
    hasAdminOverride: false,
    posts: Math.max(fallbackPosts, dailyPostStatsSum),
    groupScans: fallbackGroups,
    mapsScans: fallbackMaps
  };
}

/**
 * [ADMIN] Lấy toàn bộ danh sách người dùng kèm phân quyền
 */
export async function supabaseListUsers() {
  const [users, workspaces] = await Promise.all([
    supabaseRequest(`ntd_users?select=*&order=created_at.desc`, { timeout: 12000 }),
    supabaseRequest(`ntd_workspaces?data_key=in.(accounts,dailyTelemetry,dailyPostStats)&select=owner_username,data_key,item_count,payload`, { timeout: 7000 }).catch(() => [])
  ]);
  const now = new Date();
  const todayVn = getVietnamDateStr();
  const staleUsernames = [];
  const autoHealUsers = [];

  // Tạo map tra cứu accounts, dailyTelemetry & dailyPostStats từ ntd_workspaces để luôn đối chiếu số liệu thực tế
  const exactAccountsMap = new Map();
  const aliasAccountsMap = new Map();
  const wsTelemetryMap = new Map();
  const aliasTelemetryMap = new Map();
  const wsDailyPostStatsMap = new Map();
  const aliasDailyPostStatsMap = new Map();
  if (Array.isArray(workspaces)) {
    workspaces.forEach(ws => {
      const o = (ws.owner_username || '').trim().toLowerCase();
      if (!o) return;
      if (ws.data_key === 'dailyTelemetry') {
        if (ws.payload && typeof ws.payload === 'object') {
          wsTelemetryMap.set(o, ws.payload);
          if (o.startsWith('dng_')) aliasTelemetryMap.set(o.slice(4), ws.payload);
          else aliasTelemetryMap.set('dng_' + o, ws.payload);
        }
        return;
      }
      if (ws.data_key === 'dailyPostStats') {
        const postSum = sumTodayPostsFromMap(ws.payload, todayVn);
        if (postSum > 0) {
          wsDailyPostStatsMap.set(o, Math.max(wsDailyPostStatsMap.get(o) || 0, postSum));
          if (o.startsWith('dng_')) aliasDailyPostStatsMap.set(o.slice(4), Math.max(aliasDailyPostStatsMap.get(o.slice(4)) || 0, postSum));
          else aliasDailyPostStatsMap.set('dng_' + o, Math.max(aliasDailyPostStatsMap.get('dng_' + o) || 0, postSum));
        }
        return;
      }

      let fb = 0;
      let page = 0;
      let accNuoi = 0;
      let hasPayloadArray = false;
      if (Array.isArray(ws.payload)) {
        hasPayloadArray = true;
        fb = ws.payload.filter(a => a?.type !== 'fanpage').length;
        page = ws.payload.filter(a => a?.type === 'fanpage').length;
        accNuoi = ws.payload.filter(a => {
          if (a?.type === 'fanpage') return false;
          const isRestricted = Boolean(a?.rateLimitRestrictedUntil && Date.now() < Number(a.rateLimitRestrictedUntil));
          return a?.accountGroup === 'Acc nuôi' || isRestricted || a?.rateLimitRestricted === true;
        }).length;
      } else if (ws.item_count > 0) {
        fb = Number(ws.item_count) || 0;
      }
      const entry = { fb, page, accNuoi, hasPayloadArray };
      exactAccountsMap.set(o, entry);
      if (o.startsWith('dng_')) aliasAccountsMap.set(o.slice(4), entry);
      else aliasAccountsMap.set('dng_' + o, entry);
    });
  }

  // Bổ sung đối chiếu local accounts nếu client đang chạy trên cùng trình duyệt
  try {
    const localStore = await readTelemetryStorage(['accounts', 'ntd_license']);
    const localAccs = Array.isArray(localStore?.accounts) ? localStore.accounts : [];
    if (localAccs.length > 0) {
      const curU = (localStore?.ntd_license?.username || '').trim().toLowerCase();
      if (curU) {
        const lFb = localAccs.filter(a => a?.type !== 'fanpage').length;
        const lPage = localAccs.filter(a => a?.type === 'fanpage').length;
        const lAccNuoi = localAccs.filter(a => {
          if (a?.type === 'fanpage') return false;
          const isRestricted = Boolean(a?.rateLimitRestrictedUntil && Date.now() < Number(a.rateLimitRestrictedUntil));
          return a?.accountGroup === 'Acc nuôi' || isRestricted || a?.rateLimitRestricted === true;
        }).length;
        const existing = exactAccountsMap.get(curU) || aliasAccountsMap.get(curU);
        if (!existing || !existing.hasPayloadArray) {
          exactAccountsMap.set(curU, {
            fb: Math.max(existing?.fb || 0, lFb),
            page: Math.max(existing?.page || 0, lPage),
            accNuoi: Math.max(existing?.accNuoi || 0, lAccNuoi),
            hasPayloadArray: true
          });
        }
      }
    }
  } catch (_) { }

  const result = (users || []).map(u => {
    const exp = new Date(u.expiry_date || u.expiry);
    const isExpired = !isNaN(exp.getTime()) && exp < now;
    const uKey = (u.username || '').trim().toLowerCase();

    // Kiểm tra xem khách hàng có đăng nhập / hoạt động trong ngày hôm nay (giờ VN) không
    const rawActiveToday = isTodayVietnamTime(u.last_login);
    const rawPosts = Number(u.today_posts) || 0;
    const rawGroups = Number(u.today_group_scans) || 0;
    const rawMaps = Number(u.today_maps_scans) || 0;

    // Sau 0h mỗi ngày: Nếu khách chưa đăng nhập / hoạt động hôm nay, tất cả số liệu BÀI HÔM NAY, QUÉT NHÓM, QUÉT MAPS tự động quay về 0
    let todayPosts = rawActiveToday ? rawPosts : 0;
    let todayGroupScans = rawActiveToday ? rawGroups : 0;
    let todayMapsScans = rawActiveToday ? rawMaps : 0;

    if (!rawActiveToday && (rawPosts > 0 || rawGroups > 0 || rawMaps > 0) && u.username) {
      staleUsernames.push(u.username);
    }

    const wsPostSum = Math.max(wsDailyPostStatsMap.get(uKey) || 0, aliasDailyPostStatsMap.get(uKey) || 0);

    // Nếu có dailyTelemetry chuẩn theo ngày VN -> đối chiếu cùng dailyPostStats & today_posts để không bao giờ rớt bài hoặc bị ghi đè về 0
    const exactTel = wsTelemetryMap.get(uKey);
    const aliasTel = aliasTelemetryMap.get(uKey);
    const wsTel = (exactTel?.date === todayVn) ? exactTel : ((aliasTel?.date === todayVn) ? aliasTel : (exactTel || aliasTel));
    const resolvedStats = resolveDailyTelemetryTotals(wsTel, todayVn, {
      fallbackPosts: todayPosts,
      fallbackGroups: todayGroupScans,
      fallbackMaps: todayMapsScans,
      dailyPostStatsSum: wsPostSum
    });
    todayPosts = resolvedStats.posts;
    todayGroupScans = resolvedStats.groupScans;
    todayMapsScans = resolvedStats.mapsScans;
    const activeToday = rawActiveToday || todayPosts > 0 || todayGroupScans > 0 || todayMapsScans > 0;

    // Tự động đối chiếu với ntd_workspaces để lấy số lượng Nick FB, Acc nuôi, Fanpage thực tế hiện có (cả tăng lẫn giảm)
    const wsData = exactAccountsMap.get(uKey) || aliasAccountsMap.get(uKey);
    let fbCount = Number(u.fb_count) || 0;
    let fanpageCount = Number(u.fanpage_count) || 0;
    let accNuoiCount = Number(u.acc_nuoi_count) || 0;

    if (wsData && wsData.hasPayloadArray) {
      if (wsData.fb !== fbCount || wsData.page !== fanpageCount) {
        autoHealUsers.push({ username: u.username, fb_count: wsData.fb, fanpage_count: wsData.page });
      }
      fbCount = wsData.fb;
      fanpageCount = wsData.page;
      accNuoiCount = wsData.accNuoi;
    } else if (wsData) {
      if (wsData.fb > fbCount) {
        fbCount = wsData.fb;
        autoHealUsers.push({ username: u.username, fb_count: fbCount, fanpage_count: Math.max(fanpageCount, wsData.page) });
      }
      if (wsData.page > fanpageCount) {
        fanpageCount = wsData.page;
      }
      if (wsData.accNuoi !== undefined) {
        accNuoiCount = Math.max(accNuoiCount, wsData.accNuoi);
      }
    }

    return {
      username: u.username,
      password: u.password,
      role: normalizeSupabaseRole(u.role, u.note),
      expiry: isNaN(exp.getTime()) ? u.expiry_date : exp.toLocaleDateString('vi-VN'),
      rawExpiry: u.expiry_date,
      isExpired,
      status: u.status || 'active',
      machineId: u.machine_id || '',
      note: stripRoleNoteTag(u.note || ''),
      fbCount,
      accNuoiCount,
      fanpageCount,
      todayPosts,
      todayGroupScans,
      todayMapsScans,
      activeToday,
      rawLastLogin: u.last_login || null,
      lastLogin: u.last_login ? new Date(u.last_login).toLocaleString('vi-VN') : 'Chưa đăng nhập',
      createdAt: u.created_at ? new Date(u.created_at).toLocaleDateString('vi-VN') : ''
    };
  });

  // Tự động dọn sạch các số liệu ngày cũ trên Supabase trong nền
  if (staleUsernames.length > 0) {
    autoResetStaleDailyStats(staleUsernames).catch(() => { });
  }

  // Tự động sửa lỗi sai lệch fb_count trên Supabase trong nền
  if (autoHealUsers.length > 0) {
    Promise.allSettled(autoHealUsers.map(h =>
      supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(h.username)}`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=minimal' },
        body: JSON.stringify({
          fb_count: h.fb_count,
          fanpage_count: h.fanpage_count
        })
      })
    )).catch(() => { });
  }

  return result;
}

async function readTelemetryStorage(keys) {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      return await chrome.storage.local.get(keys);
    }
  } catch (_) { }
  const out = {};
  for (const k of (Array.isArray(keys) ? keys : [keys])) {
    try {
      const raw = typeof localStorage !== 'undefined' ? (localStorage.getItem(`ntd_store_${k}`) ?? localStorage.getItem(k)) : null;
      if (raw !== null && raw !== undefined) out[k] = JSON.parse(raw);
    } catch (_) { }
  }
  return out;
}

async function writeTelemetryStorage(obj) {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set(obj);
      return;
    }
  } catch (_) { }
  if (typeof localStorage !== 'undefined') {
    for (const [k, v] of Object.entries(obj)) {
      try { localStorage.setItem(`ntd_store_${k}`, JSON.stringify(v)); } catch (_) { }
    }
  }
}

function sumTodayPostsFromMap(statsMap, todayStr) {
  if (!statsMap || typeof statsMap !== 'object') return 0;
  let total = 0;
  for (const k of Object.keys(statsMap)) {
    const rec = statsMap[k];
    if (rec && rec.date === todayStr) {
      total += Math.max(0, Number(rec.count) || 0);
    }
  }
  return total;
}

function countTodayRowsFromStore(rows, todayStr, idPrefix) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const startOfDayMs = new Date(`${todayStr}T00:00:00+07:00`).getTime();
  const [y, m, d] = todayStr.split('-');
  const todayVi = `${Number(d)}/${Number(m)}/${y}`;
  const todayViPad = `${d}/${m}/${y}`;
  return rows.filter(r => {
    if (!r || typeof r !== 'object') return false;
    if (r.id && typeof r.id === 'string' && r.id.startsWith(`${idPrefix}_`)) {
      const ts = Number(r.id.split('_')[1]);
      if (!isNaN(ts) && ts >= startOfDayMs) return true;
    }
    if (r.at && typeof r.at === 'string' && (r.at.includes(todayVi) || r.at.includes(todayViPad) || r.at.includes(todayStr))) return true;
    if (r.scanned_at) {
      const t = new Date(r.scanned_at).getTime();
      if (!isNaN(t) && t >= startOfDayMs) return true;
    }
    return false;
  }).length;
}

function createFreshTelemetryLedger(todayVn, { baselinePosts = 0, baselineGroups = 0, baselineMaps = 0, forceZeroSynced = false } = {}) {
  const bPosts = Math.max(0, Number(baselinePosts) || 0);
  const bGroups = Math.max(0, Number(baselineGroups) || 0);
  const bMaps = Math.max(0, Number(baselineMaps) || 0);
  return {
    date: todayVn,
    posts: bPosts,
    syncedPosts: forceZeroSynced ? 0 : (bPosts === 0 ? 0 : null),
    baselinePosts: bPosts,
    groupScans: bGroups,
    syncedGroupScans: forceZeroSynced ? 0 : (bGroups === 0 ? 0 : null),
    baselineGroupScans: bGroups,
    mapsScans: bMaps,
    syncedMapsScans: forceZeroSynced ? 0 : (bMaps === 0 ? 0 : null),
    baselineMapsScans: bMaps
  };
}

/**
 * Ghi nhận tăng (+1) số bài đăng hoặc lượt quét vào sổ cái bất biến cục bộ (dailyUserTelemetryLedger).
 * Hoàn toàn tách biệt khỏi dailyPostStats (bộ đếm giới hạn 20 bài/nick có thể Đặt lại),
 * giúp tổng số bài trong ngày KHÔNG BAO GIỜ bị tụt khi khách bấm nút "Đặt lại" hay chạy đa Profile.
 */
export async function recordLocalTelemetryIncrement(deltas = {}, options = {}) {
  return withTelemetryMutex(async () => {
    const todayVn = getVietnamDateStr();
    const store = await readTelemetryStorage([TELEMETRY_LEDGER_KEY, 'dailyPostStats', 'dailyScanStats']);
    let ledger = store?.[TELEMETRY_LEDGER_KEY];

    if (!ledger || ledger.date !== todayVn) {
      let basePosts = 0;
      let baseGroups = 0;
      let baseMaps = 0;
      if (!options.isWebExtensionBridged) {
        basePosts = options.preExistingPostsSum !== undefined
          ? Math.max(0, Number(options.preExistingPostsSum) || 0)
          : sumTodayPostsFromMap(store?.dailyPostStats, todayVn);
        const ds = store?.dailyScanStats;
        if (ds && ds.date === todayVn) {
          baseGroups = options.preExistingGroupScans !== undefined
            ? Math.max(0, Number(options.preExistingGroupScans) || 0)
            : Math.max(0, Number(ds.groupScans) || 0);
          baseMaps = options.preExistingMapsScans !== undefined
            ? Math.max(0, Number(options.preExistingMapsScans) || 0)
            : Math.max(0, Number(ds.mapsScans) || 0);
        }
      }
      ledger = createFreshTelemetryLedger(todayVn, { baselinePosts: basePosts, baselineGroups: baseGroups, baselineMaps: baseMaps });
    }

    ledger.posts = Math.max(0, (Number(ledger.posts) || 0) + Math.max(0, Number(deltas.posts) || 0));
    ledger.groupScans = Math.max(0, (Number(ledger.groupScans) || 0) + Math.max(0, Number(deltas.groupScans) || 0));
    ledger.mapsScans = Math.max(0, (Number(ledger.mapsScans) || 0) + Math.max(0, Number(deltas.mapsScans) || 0));

    await writeTelemetryStorage({ [TELEMETRY_LEDGER_KEY]: ledger });
    return ledger;
  });
}

/**
 * [TELEMETRY AN TOÀN] Cộng dồn số liệu trong ngày lên Supabase bằng Compare-And-Set (CAS).
 * Không bao giờ ghi đè làm giảm số liệu từ máy/profile khác hoặc chỉnh tay của Admin.
 */
export async function supabaseAddUserDailyTelemetry(username, {
  deltaPosts = 0,
  deltaGroupScans = 0,
  deltaMapsScans = 0,
  floorPosts = 0,
  floorGroupScans = 0,
  floorMapsScans = 0,
  exactPosts = null,
  exactGroupScans = null,
  exactMapsScans = null,
  fb_count,
  acc_nuoi_count,
  fanpage_count,
  forceZeroAccountCounts = false,
  skipLastLogin = false
} = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u) return { ok: false };

  const dPosts = Math.max(0, Number(deltaPosts) || 0);
  const dGroups = Math.max(0, Number(deltaGroupScans) || 0);
  const dMaps = Math.max(0, Number(deltaMapsScans) || 0);
  const fPosts = Math.max(0, Number(floorPosts) || 0);
  const fGroups = Math.max(0, Number(floorGroupScans) || 0);
  const fMaps = Math.max(0, Number(floorMapsScans) || 0);

  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const rows = await supabaseRequest(
        `ntd_users?username=eq.${encodeURIComponent(u)}&select=username,today_posts,today_group_scans,today_maps_scans,last_login,fb_count,fanpage_count`
      );
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return { ok: false, error: 'User not found' };

      const activeToday = isTodayVietnamTime(row.last_login);
      const curPosts = activeToday ? (Number(row.today_posts) || 0) : 0;
      const curGroups = activeToday ? (Number(row.today_group_scans) || 0) : 0;
      const curMaps = activeToday ? (Number(row.today_maps_scans) || 0) : 0;

      const nextPosts = (typeof exactPosts === 'number')
        ? Math.max(0, exactPosts)
        : Math.max(curPosts + dPosts, fPosts);
      const nextGroups = (typeof exactGroupScans === 'number')
        ? Math.max(0, exactGroupScans)
        : Math.max(curGroups + dGroups, fGroups);
      const nextMaps = (typeof exactMapsScans === 'number')
        ? Math.max(0, exactMapsScans)
        : Math.max(curMaps + dMaps, fMaps);

      const parsedFb = fb_count !== undefined ? Math.max(0, Number(fb_count) || 0) : null;
      const parsedNuoi = acc_nuoi_count !== undefined ? Math.max(0, Number(acc_nuoi_count) || 0) : null;
      const parsedFp = fanpage_count !== undefined ? Math.max(0, Number(fanpage_count) || 0) : null;
      const hasAnyAccount = (parsedFb !== null && parsedFb > 0) || (parsedFp !== null && parsedFp > 0) || forceZeroAccountCounts;

      const payload = {};
      if (parsedFb !== null && hasAnyAccount) {
        payload.fb_count = parsedFb;
      }
      if (parsedNuoi !== null && hasAnyAccount) {
        payload.acc_nuoi_count = parsedNuoi;
      }
      if (parsedFp !== null && hasAnyAccount) {
        payload.fanpage_count = parsedFp;
      }

      const postsChanged = !activeToday || nextPosts !== curPosts;
      const groupsChanged = !activeToday || nextGroups !== curGroups;
      const mapsChanged = !activeToday || nextMaps !== curMaps;

      if (postsChanged || dPosts > 0) payload.today_posts = nextPosts;
      if (groupsChanged || dGroups > 0) payload.today_group_scans = nextGroups;
      if (mapsChanged || dMaps > 0) payload.today_maps_scans = nextMaps;
      if (!skipLastLogin) payload.last_login = new Date().toISOString();

      if (!postsChanged && !groupsChanged && !mapsChanged && dPosts === 0 && dGroups === 0 && dMaps === 0) {
        if (Object.keys(payload).length > 0) {
          await patchNtdUserWithSchemaFallback(
            `ntd_users?username=eq.${encodeURIComponent(u)}`,
            payload,
            { 'Prefer': 'return=minimal' }
          ).catch(() => { });
        }
        return { ok: true, row, applied: { posts: 0, groupScans: 0, mapsScans: 0 } };
      }

      const filters = [`username=eq.${encodeURIComponent(u)}`];
      const addEqOrNullFilter = (col, rawVal) => {
        if (rawVal === null || rawVal === undefined) {
          filters.push(`${col}=is.null`);
        } else {
          filters.push(`${col}=eq.${encodeURIComponent(String(rawVal))}`);
        }
      };
      if (payload.today_posts !== undefined) addEqOrNullFilter('today_posts', row.today_posts);
      if (payload.today_group_scans !== undefined) addEqOrNullFilter('today_group_scans', row.today_group_scans);
      if (payload.today_maps_scans !== undefined) addEqOrNullFilter('today_maps_scans', row.today_maps_scans);

      const updated = await patchNtdUserWithSchemaFallback(
        `ntd_users?${filters.join('&')}`,
        payload
      ).catch(() => null);

      if (Array.isArray(updated) && updated.length > 0) {
        return {
          ok: true,
          row: updated[0],
          applied: { posts: dPosts, groupScans: dGroups, mapsScans: dMaps }
        };
      }
      await new Promise(r => setTimeout(r, 80 + Math.floor(Math.random() * 140)));
    }

    const finalRows = await supabaseRequest(
      `ntd_users?username=eq.${encodeURIComponent(u)}&select=today_posts,today_group_scans,today_maps_scans,last_login,fb_count,fanpage_count`
    );
    const fr = Array.isArray(finalRows) ? finalRows[0] : null;
    const activeToday = fr ? isTodayVietnamTime(fr.last_login) : false;
    const fallbackPayload = {
      today_posts: (typeof exactPosts === 'number')
        ? Math.max(0, exactPosts)
        : Math.max((activeToday ? (Number(fr?.today_posts) || 0) : 0) + dPosts, fPosts),
      today_group_scans: (typeof exactGroupScans === 'number')
        ? Math.max(0, exactGroupScans)
        : Math.max((activeToday ? (Number(fr?.today_group_scans) || 0) : 0) + dGroups, fGroups),
      today_maps_scans: (typeof exactMapsScans === 'number')
        ? Math.max(0, exactMapsScans)
        : Math.max((activeToday ? (Number(fr?.today_maps_scans) || 0) : 0) + dMaps, fMaps)
    };
    const fb2 = fb_count !== undefined ? Math.max(0, Number(fb_count) || 0) : null;
    const nuoi2 = acc_nuoi_count !== undefined ? Math.max(0, Number(acc_nuoi_count) || 0) : null;
    const fp2 = fanpage_count !== undefined ? Math.max(0, Number(fanpage_count) || 0) : null;
    const hasAny2 = (fb2 !== null && fb2 > 0) || (fp2 !== null && fp2 > 0) || forceZeroAccountCounts;
    if (fb2 !== null && hasAny2) fallbackPayload.fb_count = fb2;
    if (nuoi2 !== null && hasAny2) fallbackPayload.acc_nuoi_count = nuoi2;
    if (fp2 !== null && hasAny2) fallbackPayload.fanpage_count = fp2;
    if (!skipLastLogin) fallbackPayload.last_login = new Date().toISOString();

    await patchNtdUserWithSchemaFallback(
      `ntd_users?username=eq.${encodeURIComponent(u)}`,
      fallbackPayload,
      { 'Prefer': 'return=minimal' }
    ).catch(() => { });
    return { ok: true, applied: { posts: dPosts, groupScans: dGroups, mapsScans: dMaps } };
  } catch (err) {
    console.warn('Không thể gửi telemetry cộng dồn Supabase:', err.message);
    return { ok: false, error: err.message };
  }
}

async function getTelemetryDeviceKey() {
  const isWeb = typeof window !== 'undefined' && window.chrome?.runtime?.id === 'ntd-agency-webapp';
  const prefix = isWeb ? 'web_' : 'ext_';
  try {
    const st = await readTelemetryStorage(['machineId', 'license']);
    const mid = (st?.machineId || st?.license?.machineId || (typeof localStorage !== 'undefined' ? localStorage.getItem('dg_machine_id') : '') || '').trim().toLowerCase();
    if (mid) return prefix + mid;
  } catch (_) { }
  return prefix + 'default';
}

/**
 * Đồng bộ phần chênh lệch chưa đẩy (delta) từ dailyUserTelemetryLedger của thiết bị/profile hiện tại lên Supabase.
 */
export async function syncLocalTelemetryToSupabase(username, { isWebExtensionBridged = false, skipAccountCountsIfEmpty = false } = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u || !(await isSupabaseConfigured())) return { ok: false };

  return withTelemetryMutex(async () => {
    const todayVn = getVietnamDateStr();
    const store = await readTelemetryStorage([
      TELEMETRY_LEDGER_KEY,
      'accounts',
      'dailyPostStats',
      'dailyScanStats',
      'rinFbGroup',
      'rinMaps'
    ]);

    const accounts = Array.isArray(store?.accounts) ? store.accounts : [];
    const fbCount = accounts.filter(a => a?.type !== 'fanpage').length;
    const fanpageCount = accounts.filter(a => a?.type === 'fanpage').length;
    const accNuoiCount = accounts.filter(a => {
      if (a?.type === 'fanpage') return false;
      const isRestricted = Boolean(a?.rateLimitRestrictedUntil && Date.now() < Number(a.rateLimitRestrictedUntil));
      return a?.accountGroup === 'Acc nuôi' || isRestricted || a?.rateLimitRestricted === true;
    }).length;
    const shouldSendAccountCounts = !(skipAccountCountsIfEmpty && accounts.length === 0);

    let ledger = store?.[TELEMETRY_LEDGER_KEY];
    if (!ledger || ledger.date !== todayVn) {
      if (isWebExtensionBridged) {
        // Trên Web đã kết nối Extension: Extension tự quản lý & đẩy dailyPostStats + quét từ Extension.
        // Web KHÔNG kế thừa dailyPostStats copy từ Extension để tránh đếm trùng hoặc ghi đè về 0.
        ledger = createFreshTelemetryLedger(todayVn, { baselinePosts: 0, baselineGroups: 0, baselineMaps: 0, forceZeroSynced: true });
      } else {
        const localPosts = sumTodayPostsFromMap(store?.dailyPostStats, todayVn);
        const ds = store?.dailyScanStats;
        const scanGroups = (ds && ds.date === todayVn) ? Math.max(0, Number(ds.groupScans) || 0) : 0;
        const scanMaps = (ds && ds.date === todayVn) ? Math.max(0, Number(ds.mapsScans) || 0) : 0;
        const tableGroups = countTodayRowsFromStore(store?.rinFbGroup?.rows, todayVn, 'fg');
        const tableMaps = countTodayRowsFromStore(store?.rinMaps?.rows, todayVn, 'mp');
        ledger = createFreshTelemetryLedger(todayVn, {
          baselinePosts: localPosts,
          baselineGroups: Math.max(scanGroups, tableGroups),
          baselineMaps: Math.max(scanMaps, tableMaps)
        });
      }
      await writeTelemetryStorage({ [TELEMETRY_LEDGER_KEY]: ledger });
    }

    // Đối soát lần đầu trong ngày nếu nâng cấp giữa ngày (synced* === null)
    if (ledger.syncedPosts === null || ledger.syncedGroupScans === null || ledger.syncedMapsScans === null) {
      try {
        const rows = await supabaseRequest(
          `ntd_users?username=eq.${encodeURIComponent(u)}&select=today_posts,today_group_scans,today_maps_scans,last_login`
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        const activeToday = row ? isTodayVietnamTime(row.last_login) : false;
        const remotePosts = activeToday ? (Number(row?.today_posts) || 0) : 0;
        const remoteGroups = activeToday ? (Number(row?.today_group_scans) || 0) : 0;
        const remoteMaps = activeToday ? (Number(row?.today_maps_scans) || 0) : 0;

        if (ledger.syncedPosts === null) {
          const baseP = ledger.baselinePosts !== undefined ? (Number(ledger.baselinePosts) || 0) : (Number(ledger.posts) || 0);
          ledger.syncedPosts = Math.min(baseP, remotePosts);
        }
        if (ledger.syncedGroupScans === null) {
          const baseG = ledger.baselineGroupScans !== undefined ? (Number(ledger.baselineGroupScans) || 0) : (Number(ledger.groupScans) || 0);
          ledger.syncedGroupScans = Math.min(baseG, remoteGroups);
        }
        if (ledger.syncedMapsScans === null) {
          const baseM = ledger.baselineMapsScans !== undefined ? (Number(ledger.baselineMapsScans) || 0) : (Number(ledger.mapsScans) || 0);
          ledger.syncedMapsScans = Math.min(baseM, remoteMaps);
        }
        await writeTelemetryStorage({ [TELEMETRY_LEDGER_KEY]: ledger });
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }

    const deltaPosts = Math.max(0, (Number(ledger.posts) || 0) - (Number(ledger.syncedPosts) || 0));
    const deltaGroupScans = Math.max(0, (Number(ledger.groupScans) || 0) - (Number(ledger.syncedGroupScans) || 0));
    const deltaMapsScans = Math.max(0, (Number(ledger.mapsScans) || 0) - (Number(ledger.syncedMapsScans) || 0));

    const curPostsLocal = Math.max(0, Number(ledger.posts) || 0);
    const curGroupsLocal = Math.max(0, Number(ledger.groupScans) || 0);
    const curMapsLocal = Math.max(0, Number(ledger.mapsScans) || 0);
    const hasLocalDailyActivity = curPostsLocal > 0 || curGroupsLocal > 0 || curMapsLocal > 0;

    let exactTotals = null;
    const localDpsPosts = sumTodayPostsFromMap(store?.dailyPostStats, todayVn);
    // Cập nhật snapshot theo ngày VN & mã thiết bị vào dailyTelemetry (chống nhân đôi & bảo vệ không bị tụt bài khi nâng cấp)
    if (!isWebExtensionBridged || hasLocalDailyActivity) {
      try {
        const devKey = await getTelemetryDeviceKey();
        const existingRows = await supabaseRequest(
          `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=in.(dailyTelemetry,dailyPostStats)&select=data_key,payload`
        ).catch(() => []);
        const telRow = Array.isArray(existingRows) ? existingRows.find(r => r?.data_key === 'dailyTelemetry') : null;
        const dpsRow = Array.isArray(existingRows) ? existingRows.find(r => r?.data_key === 'dailyPostStats') : null;
        const remoteDpsPosts = sumTodayPostsFromMap(dpsRow?.payload, todayVn);
        const dpsFloorPosts = Math.max(localDpsPosts, remoteDpsPosts);

        let telPayload = (telRow?.payload && telRow.payload.date === todayVn)
          ? { ...telRow.payload, devices: { ...(telRow.payload.devices || {}) } }
          : { date: todayVn, devices: {} };

        const prevDev = telPayload.devices[devKey];
        if (hasLocalDailyActivity || !prevDev) {
          const prevP = Math.max(0, Number(prevDev?.posts) || 0);
          const prevG = Math.max(0, Number(prevDev?.groupScans) || 0);
          const prevM = Math.max(0, Number(prevDev?.mapsScans) || 0);
          telPayload.devices[devKey] = {
            posts: curPostsLocal >= prevP ? curPostsLocal : (prevP + deltaPosts),
            groupScans: curGroupsLocal >= prevG ? curGroupsLocal : (prevG + deltaGroupScans),
            mapsScans: curMapsLocal >= prevM ? curMapsLocal : (prevM + deltaMapsScans),
            updatedAt: new Date().toISOString()
          };
        }

        await supabaseRequest(`ntd_workspaces?on_conflict=${encodeURIComponent('owner_username,data_key')}`, {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify([{
            owner_username: u,
            data_key: 'dailyTelemetry',
            payload: telPayload,
            item_count: Object.keys(telPayload.devices).length,
            updated_at: new Date().toISOString()
          }])
        }).catch(() => { });

        const resolved = resolveDailyTelemetryTotals(telPayload, todayVn, {
          dailyPostStatsSum: dpsFloorPosts
        });
        exactTotals = {
          exactPosts: resolved.posts,
          exactGroupScans: resolved.groupScans,
          exactMapsScans: resolved.mapsScans
        };
      } catch (_) { }
    }

    const statsArgs = {
      deltaPosts,
      deltaGroupScans,
      deltaMapsScans,
      ...(exactTotals || {})
    };
    if (shouldSendAccountCounts) {
      statsArgs.fb_count = fbCount;
      statsArgs.acc_nuoi_count = accNuoiCount;
      statsArgs.fanpage_count = fanpageCount;
      if (!skipAccountCountsIfEmpty) statsArgs.forceZeroAccountCounts = true;
    }

    const res = await supabaseAddUserDailyTelemetry(u, statsArgs);
    if (res && res.ok) {
      ledger.syncedPosts = (Number(ledger.syncedPosts) || 0) + deltaPosts;
      ledger.syncedGroupScans = (Number(ledger.syncedGroupScans) || 0) + deltaGroupScans;
      ledger.syncedMapsScans = (Number(ledger.syncedMapsScans) || 0) + deltaMapsScans;
      await writeTelemetryStorage({ [TELEMETRY_LEDGER_KEY]: ledger });
    }
    return res;
  });
}

/**
 * [TELEMETRY] Cập nhật số liệu hoạt động của người dùng lên Supabase
 * Mặc định bảo vệ KHÔNG BAO GIỜ hạ thấp today_posts / today_group_scans / today_maps_scans trong cùng ngày VN.
 */
export async function supabaseUpdateUserStats(username, stats = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u) return { ok: false };

  if (stats.forceOverwrite) {
    try {
      const payload = {};
      if (stats.fb_count !== undefined) payload.fb_count = Math.max(0, Number(stats.fb_count) || 0);
      if (stats.acc_nuoi_count !== undefined) payload.acc_nuoi_count = Math.max(0, Number(stats.acc_nuoi_count) || 0);
      if (stats.fanpage_count !== undefined) payload.fanpage_count = Math.max(0, Number(stats.fanpage_count) || 0);
      if (stats.today_posts !== undefined) payload.today_posts = Math.max(0, Number(stats.today_posts) || 0);
      if (stats.today_group_scans !== undefined) payload.today_group_scans = Math.max(0, Number(stats.today_group_scans) || 0);
      if (stats.today_maps_scans !== undefined) payload.today_maps_scans = Math.max(0, Number(stats.today_maps_scans) || 0);
      if (!stats.skipLastLogin) payload.last_login = new Date().toISOString();

      await patchNtdUserWithSchemaFallback(
        `ntd_users?username=eq.${encodeURIComponent(u)}`,
        payload,
        { 'Prefer': 'return=minimal' }
      ).catch(() => { });
      return { ok: true };
    } catch (err) {
      console.warn('Không thể gửi telemetry Supabase:', err.message);
      return { ok: false, error: err.message };
    }
  }

  return await supabaseAddUserDailyTelemetry(u, {
    deltaPosts: 0,
    deltaGroupScans: 0,
    deltaMapsScans: 0,
    floorPosts: stats.today_posts !== undefined ? Math.max(0, Number(stats.today_posts) || 0) : 0,
    floorGroupScans: stats.today_group_scans !== undefined ? Math.max(0, Number(stats.today_group_scans) || 0) : 0,
    floorMapsScans: stats.today_maps_scans !== undefined ? Math.max(0, Number(stats.today_maps_scans) || 0) : 0,
    fb_count: stats.fb_count,
    acc_nuoi_count: stats.acc_nuoi_count,
    fanpage_count: stats.fanpage_count,
    skipLastLogin: Boolean(stats.skipLastLogin)
  });
}

/**
 * [ADMIN] Đặt lại hoặc chỉnh sửa số lượng nick FB & Fanpage của người dùng
 * Hỗ trợ đồng bộ dọn sạch ntd_workspaces khi đưa số lượng về 0
 */
export async function supabaseResetUserAccountCounts(username, fbCount = 0, fanpageCount = 0, clearWorkspace = false, extraStats = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u) throw new Error('Tài khoản không hợp lệ.');

  const payload = {
    fb_count: Math.max(0, Number(fbCount) || 0),
    fanpage_count: Math.max(0, Number(fanpageCount) || 0)
  };

  if (extraStats.acc_nuoi_count !== undefined) {
    payload.acc_nuoi_count = Math.max(0, Number(extraStats.acc_nuoi_count) || 0);
  }
  if (extraStats.today_posts !== undefined) {
    payload.today_posts = Math.max(0, Number(extraStats.today_posts) || 0);
  }
  if (extraStats.today_group_scans !== undefined) {
    payload.today_group_scans = Math.max(0, Number(extraStats.today_group_scans) || 0);
  }
  if (extraStats.today_maps_scans !== undefined) {
    payload.today_maps_scans = Math.max(0, Number(extraStats.today_maps_scans) || 0);
  }
  if (payload.today_posts > 0 || payload.today_group_scans > 0 || payload.today_maps_scans > 0) {
    payload.last_login = new Date().toISOString();
  }

  await patchNtdUserWithSchemaFallback(
    `ntd_users?username=eq.${encodeURIComponent(u)}`,
    payload,
    { 'Prefer': 'return=minimal' }
  ).catch(() => { });

  if (clearWorkspace && payload.fb_count === 0 && payload.fanpage_count === 0) {
    // Dọn dẹp cả bản sao workspace trên đám mây để không bị kéo về lại
    await supabaseRequest(`ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.accounts`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        payload: [],
        item_count: 0,
        updated_at: new Date().toISOString()
      })
    }).catch(() => { });
  }

  // Chỉ ghi adminOverride khi Admin thực sự điều chỉnh số liệu trong ngày, vẫn giữ lại devices & baseline để không khóa bài mới phát sinh sau đó
  const shouldOverrideDaily = extraStats.overrideDailyStats !== false && (
    extraStats.today_posts !== undefined ||
    extraStats.today_group_scans !== undefined ||
    extraStats.today_maps_scans !== undefined
  );
  if (shouldOverrideDaily) {
    try {
      const todayVn = getVietnamDateStr();
      const existingRows = await supabaseRequest(
        `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=in.(dailyTelemetry,dailyPostStats)&select=data_key,payload`
      ).catch(() => []);
      const telRow = Array.isArray(existingRows) ? existingRows.find(r => r?.data_key === 'dailyTelemetry') : null;
      const dpsRow = Array.isArray(existingRows) ? existingRows.find(r => r?.data_key === 'dailyPostStats') : null;
      const existingTel = (telRow?.payload && telRow.payload.date === todayVn)
        ? { ...telRow.payload, devices: { ...(telRow.payload.devices || {}) } }
        : { date: todayVn, devices: {} };
      const { sumP, sumG, sumM } = sumTelemetryDevices(existingTel);
      const baselineDps = sumTodayPostsFromMap(dpsRow?.payload, todayVn);

      const telPayload = {
        ...existingTel,
        date: todayVn,
        adminOverride: {
          date: todayVn,
          posts: Math.max(0, Number(extraStats.today_posts ?? 0) || 0),
          groupScans: Math.max(0, Number(extraStats.today_group_scans ?? 0) || 0),
          mapsScans: Math.max(0, Number(extraStats.today_maps_scans ?? 0) || 0),
          baselineSumP: sumP,
          baselineGroupScans: sumG,
          baselineMapsScans: sumM,
          baselineDps,
          updatedAt: new Date().toISOString()
        }
      };
      await supabaseRequest(`ntd_workspaces?on_conflict=${encodeURIComponent('owner_username,data_key')}`, {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{
          owner_username: u,
          data_key: 'dailyTelemetry',
          payload: telPayload,
          item_count: Math.max(1, Object.keys(telPayload.devices || {}).length),
          updated_at: new Date().toISOString()
        }])
      }).catch(() => { });
    } catch (_) { }
  }

  return { ok: true, fb_count: payload.fb_count, fanpage_count: payload.fanpage_count, acc_nuoi_count: payload.acc_nuoi_count || 0 };
}

/**
 * [ADMIN] Tạo tài khoản mới với vai trò chỉ định
 */
export async function supabaseCreateUser({ username, password, role = 'member', expiryDate, note = '' }) {
  const u = (username || '').trim().toLowerCase();
  const p = (password || '').trim();
  const r = normalizeSupabaseRole(role, note);
  const cleanNote = stripRoleNoteTag(note);

  if (!u) throw new Error('Vui lòng nhập Tên tài khoản.');
  if (!p) throw new Error('Vui lòng nhập Mật khẩu.');

  const nowIso = new Date().toISOString();
  try {
    const res = await supabaseRequest('ntd_users', {
      method: 'POST',
      body: JSON.stringify({
        username: u,
        password: p,
        role: r,
        expiry_date: expiryDate,
        status: 'active',
        note: cleanNote,
        created_at: nowIso
      })
    });

    return { ok: true, data: res, role: r, usedRoleFallback: false };
  } catch (err) {
    if (isDuplicateUserError(err)) {
      throw new Error(`Tài khoản "${u}" đã tồn tại trên hệ thống. Vui lòng chọn tên tài khoản khác hoặc chỉnh sửa tài khoản cũ.`);
    }
    if (r === 'intern' && isRoleCheckConstraintError(err)) {
      // Fallback tương thích khi constraint ntd_users_role_check trên DB chỉ cho phép ('admin', 'member')
      const fallbackNote = withRoleNoteTag(cleanNote, 'intern');
      try {
        const fallbackRes = await supabaseRequest('ntd_users', {
          method: 'POST',
          body: JSON.stringify({
            username: u,
            password: p,
            role: 'member',
            expiry_date: expiryDate,
            status: 'active',
            note: fallbackNote,
            created_at: nowIso
          })
        });
        return { ok: true, data: fallbackRes, role: 'intern', usedRoleFallback: true };
      } catch (fallbackErr) {
        if (isDuplicateUserError(fallbackErr)) {
          throw new Error(`Tài khoản "${u}" đã tồn tại trên hệ thống. Vui lòng chọn tên tài khoản khác hoặc chỉnh sửa tài khoản cũ.`);
        }
        throw fallbackErr;
      }
    }
    if (isRoleCheckConstraintError(err)) {
      throw new Error('Cơ sở dữ liệu Supabase chưa cập nhật quyền "intern" (Thực tập sinh). Vui lòng vào Tab "Cấu hình Supabase" -> chép & chạy đoạn SQL mới nhất để cập nhật ràng buộc role.');
    }
    throw err;
  }
}

/**
 * [ADMIN] Nhập hoặc cập nhật hàng loạt người dùng (Upsert batch)
 */
export async function supabaseUpsertUsers(usersArray) {
  if (!Array.isArray(usersArray) || usersArray.length === 0) {
    return { ok: true, count: 0 };
  }

  // Chuẩn hóa dữ liệu từng user
  const sanitized = usersArray.map(u => {
    const cleanNote = stripRoleNoteTag(u.note || '');
    const r = normalizeSupabaseRole(u.role, u.note);
    return {
      username: (u.username || '').trim().toLowerCase(),
      password: String(u.password || '123456').trim(),
      role: r,
      expiry_date: u.expiryDate || u.expiry_date,
      status: u.status || 'active',
      machine_id: u.machineId || u.machine_id || null,
      note: cleanNote,
      updated_at: new Date().toISOString()
    };
  }).filter(u => Boolean(u.username));

  if (sanitized.length === 0) {
    return { ok: true, count: 0 };
  }

  try {
    const res = await supabaseRequest('ntd_users', {
      method: 'POST',
      headers: {
        'Prefer': 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify(sanitized)
    });

    return { ok: true, data: res, count: Array.isArray(res) ? res.length : sanitized.length };
  } catch (err) {
    if (isRoleCheckConstraintError(err) && sanitized.some(u => u.role === 'intern')) {
      const fallbackPayload = sanitized.map(u => (
        u.role === 'intern'
          ? { ...u, role: 'member', note: withRoleNoteTag(u.note, 'intern') }
          : u
      ));
      const fallbackRes = await supabaseRequest('ntd_users', {
        method: 'POST',
        headers: {
          'Prefer': 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify(fallbackPayload)
      });
      return { ok: true, data: fallbackRes, count: Array.isArray(fallbackRes) ? fallbackRes.length : fallbackPayload.length, usedRoleFallback: true };
    }
    throw err;
  }
}

/**
 * [ADMIN] Phân quyền người dùng (Đổi vai trò giữa admin / member / intern)
 */
export async function supabaseUpdateRole(username, newRole) {
  const u = (username || '').trim().toLowerCase();
  const r = normalizeSupabaseRole(newRole);
  const nowIso = new Date().toISOString();

  if (r === 'intern') {
    try {
      await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          role: 'intern',
          updated_at: nowIso
        })
      });
      return { ok: true, role: 'intern', usedRoleFallback: false };
    } catch (err) {
      if (isRoleCheckConstraintError(err)) {
        let existingNote = '';
        try {
          const rows = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=note`);
          existingNote = Array.isArray(rows) && rows[0] ? (rows[0].note || '') : '';
        } catch (_) { }
        await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            role: 'member',
            note: withRoleNoteTag(existingNote, 'intern'),
            updated_at: nowIso
          })
        });
        return { ok: true, role: 'intern', usedRoleFallback: true };
      }
      throw err;
    }
  }

  const patchBody = {
    role: r,
    updated_at: nowIso
  };
  try {
    const rows = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=note`);
    const existingNote = Array.isArray(rows) && rows[0] ? (rows[0].note || '') : '';
    if (existingNote && ROLE_NOTE_TAG_REGEX.test(existingNote)) {
      ROLE_NOTE_TAG_REGEX.lastIndex = 0;
      patchBody.note = stripRoleNoteTag(existingNote);
    }
  } catch (_) { }

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify(patchBody)
  });

  return { ok: true, role: r, usedRoleFallback: false };
}

/**
 * [ADMIN] Khóa hoặc mở khóa tài khoản
 */
export async function supabaseUpdateStatus(username, newStatus) {
  const u = (username || '').trim().toLowerCase();
  const s = newStatus === 'locked' ? 'locked' : 'active';

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      status: s,
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true, status: s };
}

/**
 * [ADMIN] Gia hạn ngày sử dụng
 */
export async function supabaseRenewUser(username, daysOrDate) {
  const u = (username || '').trim().toLowerCase();
  let finalExpiry = '';

  if (typeof daysOrDate === 'number' || !isNaN(Number(daysOrDate))) {
    const days = Number(daysOrDate);
    const target = new Date();
    target.setDate(target.getDate() + days);
    const pad = n => String(n).padStart(2, '0');
    finalExpiry = `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
  } else {
    finalExpiry = daysOrDate;
  }

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      expiry_date: finalExpiry,
      status: 'active',
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true, expiryDate: finalExpiry };
}

/**
 * [ADMIN] Reset mã máy để khách đổi máy tính
 */
export async function supabaseResetMachine(username) {
  const u = (username || '').trim().toLowerCase();

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      machine_id: null,
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true };
}

/**
 * [ADMIN] Cập nhật toàn bộ danh sách mã máy tính của tài khoản
 * @param {string} username 
 * @param {string|string[]} machineIds 
 */
export async function supabaseUpdateUserMachineIds(username, machineIds) {
  const u = (username || '').trim().toLowerCase();
  if (!u) throw new Error('Chưa cung cấp Tên tài khoản.');

  const formatted = formatMachineIds(machineIds);
  const patchVal = formatted.length > 0 ? formatted : null;

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      machine_id: patchVal,
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true, machine_id: patchVal, mids: parseMachineIds(patchVal) };
}

/**
 * [ADMIN] Thêm 1 hoặc nhiều mã máy mới vào tài khoản khách hàng (không xóa máy cũ)
 * @param {string} username 
 * @param {string} newMachineId 
 */
export async function supabaseAddMachineIdToUser(username, newMachineId) {
  const u = (username || '').trim().toLowerCase();
  if (!u) throw new Error('Chưa cung cấp Tên tài khoản.');

  const incoming = parseMachineIds(newMachineId);
  if (incoming.length === 0) throw new Error('Mã máy không hợp lệ (cần tối thiểu 8 ký tự).');

  const users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=machine_id`);
  const currentRaw = users?.[0]?.machine_id || '';
  const currentList = parseMachineIds(currentRaw);

  const merged = Array.from(new Set([...currentList, ...incoming]));
  const formatted = merged.join(', ');

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      machine_id: formatted,
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true, machine_id: formatted, mids: merged, addedCount: incoming.length };
}

/**
 * [ADMIN] Xóa 1 mã máy cụ thể khỏi tài khoản
 * @param {string} username 
 * @param {string} targetMachineId 
 */
export async function supabaseRemoveMachineIdFromUser(username, targetMachineId) {
  const u = (username || '').trim().toLowerCase();
  if (!u) throw new Error('Chưa cung cấp Tên tài khoản.');

  const target = (targetMachineId || '').trim().toLowerCase();
  const users = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}&select=machine_id`);
  const currentRaw = users?.[0]?.machine_id || '';
  const currentList = parseMachineIds(currentRaw);

  const filtered = currentList.filter(id => id !== target);
  const patchVal = filtered.length > 0 ? filtered.join(', ') : null;

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      machine_id: patchVal,
      updated_at: new Date().toISOString()
    })
  });

  return { ok: true, machine_id: patchVal, mids: filtered };
}

/**
 * [ADMIN] Xóa tài khoản
 */
export async function supabaseDeleteUser(username) {
  const u = (username || '').trim().toLowerCase();

  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(u)}`, {
    method: 'DELETE'
  });

  return { ok: true };
}

/**
 * [ADMIN] Đổi tên tài khoản đăng nhập (Username) trên hệ thống Supabase
 * Tự động di chuyển dữ liệu (workspaces, SĐT quét, nhóm quét) sang username mới
 */
export async function supabaseRenameUser(oldUsername, newUsername) {
  const oldU = (oldUsername || '').trim().toLowerCase();
  const newU = (newUsername || '').trim().toLowerCase();

  if (!oldU) throw new Error('Tài khoản cũ không hợp lệ.');
  if (!newU) throw new Error('Vui lòng nhập tên tài khoản mới.');
  if (oldU === newU) throw new Error('Tên tài khoản mới phải khác tên tài khoản cũ.');

  if (!/^[a-zA-Z0-9._-]+$/.test(newU)) {
    throw new Error('Tên tài khoản mới chỉ được chứa chữ cái, số, gạch dưới (_), gạch ngang (-) hoặc chấm (.). Không dùng khoảng trắng hoặc tiếng Việt có dấu.');
  }

  // 1. Kiểm tra xem newUsername đã tồn tại trong ntd_users chưa
  const existing = await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(newU)}&select=id,username`);
  if (Array.isArray(existing) && existing.length > 0) {
    throw new Error(`Tên tài khoản "${newU}" đã tồn tại trên hệ thống! Vui lòng chọn tên khác.`);
  }

  // 2. Cập nhật bảng ntd_users
  await supabaseRequest(`ntd_users?username=eq.${encodeURIComponent(oldU)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      username: newU,
      updated_at: new Date().toISOString()
    })
  });

  // 3. Cập nhật các bảng dữ liệu liên kết nếu có
  await Promise.allSettled([
    supabaseRequest(`ntd_workspaces?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`ntd_scanned_phones?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`ntd_scanned_groups?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`ntd_devices?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`ntd_remote_tasks?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`zalo_accounts?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`zalo_sim_cards?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    }),
    supabaseRequest(`zalo_employee_groups?owner_username=eq.${encodeURIComponent(oldU)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        owner_username: newU,
        updated_at: new Date().toISOString()
      })
    })
  ]);

  // 4. Cập nhật license lưu cục bộ nếu nick đang đăng nhập chính là nick này
  try {
    let lic = null;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const stored = await chrome.storage.local.get('license');
      lic = stored.license;
    } else if (typeof localStorage !== 'undefined') {
      lic = JSON.parse(localStorage.getItem('license') || 'null');
    }

    if (lic && lic.username && lic.username.toLowerCase() === oldU) {
      lic.username = newU;
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.set({ license: lic });
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('license', JSON.stringify(lic));
      }
    }
  } catch (_) { }

  return { ok: true, oldUsername: oldU, newUsername: newU };
}

// ====================================================================
// ĐỒNG BỘ DỮ LIỆU TOÀN DIỆN (WORKSPACES + SĐT + NHÓM FACEBOOK)
// ====================================================================

export const SYNC_WORKSPACE_KEYS = [
  'accounts',
  'deletedAccounts',
  'accountGroupsList',
  'deletedAccountGroups',
  'accountGroupsUpdatedAt',
  'groupCategories',
  'deletedGroupCategories',
  'draft',
  'scheduledPostJobs',
  'dailyPostStats',
  'warmupConfig',
  'warmupReports',
  'rinZalo',
  'postedGroupHistory',
  'scannedGroupHistory',
  'lastScannedGroups',
  'lastSelectedCategory',
  'rinMapsJob',
  'fbNotifications'
];

export const DELETED_ACCOUNTS_KEY = 'deletedAccounts';
export const DELETED_GROUP_CATEGORIES_KEY = 'deletedGroupCategories';
export const DELETED_ACCOUNT_GROUPS_KEY = 'deletedAccountGroups';
export const ACCOUNT_GROUPS_UPDATED_AT_KEY = 'accountGroupsUpdatedAt';
const DELETED_ACCOUNTS_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const DELETED_ACCOUNTS_MAX_ENTRIES = 1000;

export function mergeDeletedKeyTimestampsMap(localMap, remoteMap, nowMs = Date.now()) {
  const merged = new Map();
  const absorb = (src) => {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    for (const [k, rawTs] of Object.entries(src)) {
      const key = String(k || '').trim();
      const ts = Number(rawTs) || 0;
      if (!key || ts <= 0) continue;
      if ((nowMs - ts) > DELETED_ACCOUNTS_TTL_MS) continue;
      const prev = merged.get(key) || 0;
      if (ts > prev) merged.set(key, ts);
    }
  };
  absorb(localMap);
  absorb(remoteMap);
  const entries = Array.from(merged.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, DELETED_ACCOUNTS_MAX_ENTRIES);
  return Object.fromEntries(entries);
}

export function pruneSupersededKeyTombstones(deletedMap = {}, activeTimestampsMap = {}) {
  const del = (deletedMap && typeof deletedMap === 'object' && !Array.isArray(deletedMap)) ? { ...deletedMap } : {};
  const act = (activeTimestampsMap && typeof activeTimestampsMap === 'object' && !Array.isArray(activeTimestampsMap)) ? activeTimestampsMap : {};
  let changed = false;
  for (const [k, rawDelTs] of Object.entries(del)) {
    const delTs = Number(rawDelTs) || 0;
    const actTs = Number(act[k]) || 0;
    if (actTs > delTs) {
      delete del[k];
      changed = true;
    }
  }
  return { tombstones: del, changed };
}

export function pruneSupersededCategoryTombstones(deletedMap = {}, categories = []) {
  const actMap = {};
  for (const c of (Array.isArray(categories) ? categories : [])) {
    if (!c || typeof c !== 'object') continue;
    const ts = Number(c.updatedAt || c.createdAt || 0);
    if (ts <= 0) continue;
    const key = String(c.id || c.name || '').trim();
    if (key) actMap[key] = Math.max(actMap[key] || 0, ts);
    if (c.id) {
      const idKey = String(c.id).trim();
      actMap[idKey] = Math.max(actMap[idKey] || 0, ts);
    }
  }
  return pruneSupersededKeyTombstones(deletedMap, actMap);
}

export function mergeGroupCategoryLists(localList, remoteList, deletedMap = {}, force = false) {
  const localArr = Array.isArray(localList) ? localList : [];
  const remoteArr = Array.isArray(remoteList) ? remoteList : [];
  const delMap = (deletedMap && typeof deletedMap === 'object') ? deletedMap : {};

  const getCatKey = (c) => String(c?.id || c?.name || '').trim();
  const isDeletedCat = (c) => {
    if (!c || typeof c !== 'object') return true;
    const key = getCatKey(c);
    if (!key) return true;
    const delTs = Math.max(Number(delMap[key]) || 0, c.id ? (Number(delMap[String(c.id).trim()]) || 0) : 0);
    if (delTs <= 0) return false;
    const itemTs = Number(c.updatedAt || c.createdAt || 0);
    return itemTs <= delTs;
  };

  const mergedMap = new Map();
  for (const item of localArr) {
    if (isDeletedCat(item)) continue;
    const k = getCatKey(item);
    mergedMap.set(k, item);
  }
  for (const item of remoteArr) {
    if (isDeletedCat(item)) continue;
    const k = getCatKey(item);
    if (!mergedMap.has(k)) {
      mergedMap.set(k, item);
    } else {
      const existing = mergedMap.get(k);
      const localTs = Number(existing?.updatedAt || existing?.createdAt || 0);
      const remoteTs = Number(item?.updatedAt || item?.createdAt || 0);
      if (remoteTs > localTs || (force && remoteTs >= localTs)) {
        mergedMap.set(k, item);
      }
    }
  }
  return Array.from(mergedMap.values());
}

export function mergeAccountGroupsLists(localList, remoteList, deletedMap = {}, activeAccounts = [], updatedAtMap = {}) {
  const delMap = (deletedMap && typeof deletedMap === 'object') ? deletedMap : {};
  const updMap = (updatedAtMap && typeof updatedAtMap === 'object') ? updatedAtMap : {};
  const accList = Array.isArray(activeAccounts) ? activeAccounts : [];
  const activeUsed = new Set();
  for (const a of accList) {
    const g = String(a?.accountGroup || '').trim();
    if (g) activeUsed.add(g);
  }
  const hasAccNuoi = accList.some(a => a?.accountGroup === 'Acc nuôi' || isAccountActivelyRateLimited(a));
  const hasRelogin = accList.some(a => a?.accountGroup === SUPABASE_RELOGIN_GROUP_NAME || isAccountActivelyReloginRequired(a));

  const localSet = new Set((Array.isArray(localList) ? localList : []).map(g => String(g || '').trim()).filter(Boolean));
  const candidates = new Set([
    ...localSet,
    ...(Array.isArray(remoteList) ? remoteList : []).map(g => String(g || '').trim()).filter(Boolean),
    ...activeUsed,
    ...(hasAccNuoi ? ['Acc nuôi'] : []),
    ...(hasRelogin ? [SUPABASE_RELOGIN_GROUP_NAME] : [])
  ]);

  const out = [];
  for (const g of candidates) {
    const delTs = Number(delMap[g]) || 0;
    const updTs = Number(updMap[g]) || 0;
    if (delTs > 0 && updTs <= delTs && !activeUsed.has(g) && !(g === 'Acc nuôi' && hasAccNuoi) && !(g === SUPABASE_RELOGIN_GROUP_NAME && hasRelogin)) {
      // Nếu nhóm đã bị đánh dấu xóa (và không được tạo lại sau mốc xóa, cũng không còn tài khoản nào đang gắn) thì loại bỏ
      continue;
    }
    out.push(g);
  }
  return out.sort((a, b) => a.localeCompare(b, 'vi'));
}

export function getAccountDeletionKeys(a) {
  if (!a || typeof a !== 'object') return [];
  const keys = [];
  const id = String(a.id || '').trim();
  if (id) keys.push(`id_${id}`);
  const isFanpage = a.type === 'fanpage';
  let fbId = String(a.pageId || a.fbId || a.cUser || a.uid || '').trim();
  if (!fbId && !isFanpage && typeof a.cookies === 'string') {
    const m = a.cookies.match(/(?:^|;\s*)c_user=(\d+)/);
    if (m && m[1]) fbId = m[1].trim();
  }
  if (fbId && fbId !== '0') {
    keys.push(isFanpage ? `page_${fbId}` : `fb_${fbId}`);
  }
  if (!isFanpage) {
    const email = String(a.email || '').trim().toLowerCase();
    if (email) keys.push(`em_${email}`);
  }
  return Array.from(new Set(keys));
}

export function mergeDeletedAccountsMap(localMap, remoteMap, nowMs = Date.now()) {
  const merged = new Map();
  const absorb = (src) => {
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    for (const [k, rawTs] of Object.entries(src)) {
      const key = String(k || '').trim();
      const ts = Number(rawTs) || 0;
      if (!key || ts <= 0) continue;
      if ((nowMs - ts) > DELETED_ACCOUNTS_TTL_MS) continue;
      const prev = merged.get(key) || 0;
      if (ts > prev) merged.set(key, ts);
    }
  };
  absorb(localMap);
  absorb(remoteMap);

  const entries = Array.from(merged.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, DELETED_ACCOUNTS_MAX_ENTRIES);
  return Object.fromEntries(entries);
}

export function isAccountDeletedByTombstones(acc, tombstonesMap) {
  if (!acc || typeof acc !== 'object') return false;
  if (!tombstonesMap || typeof tombstonesMap !== 'object') return false;
  const keys = getAccountDeletionKeys(acc);
  let latestDeletedAt = 0;
  for (const k of keys) {
    const ts = Number(tombstonesMap[k]) || 0;
    if (ts > latestDeletedAt) latestDeletedAt = ts;
  }
  if (latestDeletedAt <= 0) return false;
  const explicitAddedAt = Number(acc.readdedAt || acc.addedAt || 0);
  if (explicitAddedAt > latestDeletedAt) return false;
  return true;
}

export function pruneSupersededTombstones(tombstonesMap, activeAccounts) {
  const next = { ...(tombstonesMap && typeof tombstonesMap === 'object' ? tombstonesMap : {}) };
  let changed = false;
  for (const acc of (Array.isArray(activeAccounts) ? activeAccounts : [])) {
    if (!acc || typeof acc !== 'object') continue;
    const explicitAddedAt = Number(acc.readdedAt || acc.addedAt || 0);
    if (explicitAddedAt <= 0) continue;
    for (const k of getAccountDeletionKeys(acc)) {
      const delTs = Number(next[k]) || 0;
      if (delTs > 0 && explicitAddedAt > delTs) {
        delete next[k];
        changed = true;
      }
    }
  }
  return { tombstones: next, changed };
}

export function applyAccountDeletionTombstones(accList, tombstonesMap) {
  const list = Array.isArray(accList) ? accList : [];
  if (!tombstonesMap || typeof tombstonesMap !== 'object' || Object.keys(tombstonesMap).length === 0) {
    return [...list];
  }
  return list.filter(a => !isAccountDeletedByTombstones(a, tombstonesMap));
}

export async function recordAccountDiffTombstones(prevAccounts, nextAccounts) {
  const prevList = Array.isArray(prevAccounts) ? prevAccounts : [];
  const nextList = Array.isArray(nextAccounts) ? nextAccounts : [];
  const now = Date.now();

  let currentMap = {};
  try {
    if (chrome?.storage?.local?.get) {
      const res = await chrome.storage.local.get(DELETED_ACCOUNTS_KEY);
      if (res?.[DELETED_ACCOUNTS_KEY] && typeof res[DELETED_ACCOUNTS_KEY] === 'object') {
        currentMap = { ...res[DELETED_ACCOUNTS_KEY] };
      }
    }
  } catch (_) { }

  const nextIds = new Set(nextList.map(a => a?.id).filter(Boolean));
  const nextMatchKeys = new Set();
  for (const a of nextList) {
    for (const k of getAccountDeletionKeys(a)) nextMatchKeys.add(k);
  }

  let changed = false;
  for (const prevAcc of prevList) {
    if (!prevAcc || !prevAcc.id || nextIds.has(prevAcc.id)) continue;
    const keys = getAccountDeletionKeys(prevAcc);
    const stillActiveUnderOtherKey = keys.some(k => !k.startsWith('id_') && nextMatchKeys.has(k));
    if (stillActiveUnderOtherKey) {
      if (!currentMap[`id_${prevAcc.id}`]) {
        currentMap[`id_${prevAcc.id}`] = now;
        changed = true;
      }
      continue;
    }
    for (const k of keys) {
      currentMap[k] = now;
      changed = true;
    }
  }

  const prevIds = new Set(prevList.map(a => a?.id).filter(Boolean));
  for (const nextAcc of nextList) {
    if (!nextAcc || !nextAcc.id || prevIds.has(nextAcc.id)) continue;
    let maxPrevDeletedTs = 0;
    for (const k of getAccountDeletionKeys(nextAcc)) {
      if (k in currentMap) {
        maxPrevDeletedTs = Math.max(maxPrevDeletedTs, Number(currentMap[k]) || 0);
        delete currentMap[k];
        changed = true;
      }
    }
    if (!nextAcc.addedAt || nextAcc.addedAt <= maxPrevDeletedTs) {
      nextAcc.addedAt = Math.max(now, maxPrevDeletedTs + 1);
    }
  }

  const normalized = mergeDeletedAccountsMap(currentMap, null, now);
  if (changed && chrome?.storage?.local?.set) {
    await chrome.storage.local.set({ [DELETED_ACCOUNTS_KEY]: normalized }).catch(() => { });
  }
  return { deletedAccounts: normalized, changed };
}

export const CLOUD_CLEAR_LEDGER_KEY = 'ntd_cloud_clear_ledger';

const CLOUD_CLEAR_SPECS = {
  maps: {
    localKey: 'rinMaps',
    endpoints: (u) => [
      `ntd_scanned_phones?owner_username=eq.${encodeURIComponent(u)}&source=eq.maps`
    ]
  },
  fb_group: {
    localKey: 'rinFbGroup',
    endpoints: (u) => [
      `ntd_scanned_phones?owner_username=eq.${encodeURIComponent(u)}&source=eq.fb_group`
    ]
  },
  scanned_groups: {
    localKey: 'lastScannedGroups',
    endpoints: (u) => [
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.lastScannedGroups`,
      `ntd_scanned_groups?owner_username=eq.${encodeURIComponent(u)}&in_saved_category=eq.false`
    ]
  },
  scanned_group_history: {
    localKey: 'scannedGroupHistory',
    endpoints: (u) => [
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.scannedGroupHistory`
    ]
  },
  warmup_reports: {
    localKey: 'warmupReports',
    endpoints: (u) => [
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.warmupReports`
    ]
  },
  posted_group_history: {
    localKey: 'postedGroupHistory',
    endpoints: (u) => [
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.postedGroupHistory`
    ]
  },
  scheduled_post_jobs: {
    localKey: 'scheduledPostJobs',
    endpoints: (u) => [
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.scheduledPostJobs`
    ]
  }
};

const SIMPLE_KEY_CLEAR_SCOPE = {
  warmupReports: 'warmup_reports',
  scannedGroupHistory: 'scanned_group_history',
  postedGroupHistory: 'posted_group_history',
  scheduledPostJobs: 'scheduled_post_jobs'
};

export async function resolveActiveSyncUsername(explicitUsername = '') {
  const direct = String(explicitUsername || '').trim().toLowerCase();
  if (direct) return direct;
  try {
    if (chrome?.storage?.local?.get) {
      const res = await chrome.storage.local.get('license');
      const stored = String(res?.license?.username || '').trim().toLowerCase();
      if (stored) return stored;
    }
  } catch (_) { }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('ntd_store_license');
      const parsed = raw ? JSON.parse(raw) : null;
      const fromLs = String(parsed?.username || '').trim().toLowerCase();
      if (fromLs) return fromLs;
    }
  } catch (_) { }
  return '';
}

export const getActiveSyncUsername = resolveActiveSyncUsername;

export async function readCloudClearLedger() {
  try {
    if (chrome?.storage?.local?.get) {
      const data = await chrome.storage.local.get(CLOUD_CLEAR_LEDGER_KEY);
      const ledger = data?.[CLOUD_CLEAR_LEDGER_KEY];
      return (ledger && typeof ledger === 'object' && !Array.isArray(ledger)) ? { ...ledger } : {};
    }
  } catch (_) { }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`ntd_store_${CLOUD_CLEAR_LEDGER_KEY}`);
      const parsed = raw ? JSON.parse(raw) : null;
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    }
  } catch (_) { }
  return {};
}

async function writeCloudClearLedger(ledger) {
  const safe = (ledger && typeof ledger === 'object' && !Array.isArray(ledger)) ? ledger : {};
  try {
    if (chrome?.storage?.local?.set) {
      await chrome.storage.local.set({ [CLOUD_CLEAR_LEDGER_KEY]: safe });
      return;
    }
  } catch (_) { }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`ntd_store_${CLOUD_CLEAR_LEDGER_KEY}`, JSON.stringify(safe));
    }
  } catch (_) { }
}

function getLedgerSeq(ledger, scope) {
  return Number(ledger?.[scope]?.seq) || 0;
}

function didScopeClearAdvance(beforeLedger, afterLedger, scope) {
  return Boolean(afterLedger?.[scope]?.pending) || getLedgerSeq(afterLedger, scope) > getLedgerSeq(beforeLedger, scope);
}

export async function markCloudClearPending(scopeOrScopes, clearedAt = Date.now()) {
  const scopes = (Array.isArray(scopeOrScopes) ? scopeOrScopes : [scopeOrScopes])
    .filter(s => typeof s === 'string' && Boolean(CLOUD_CLEAR_SPECS[s]));
  if (scopes.length === 0) return {};

  const ledger = await readCloudClearLedger();
  const stamp = Number(clearedAt) || Date.now();
  for (const scope of scopes) {
    const prev = ledger[scope] || {};
    ledger[scope] = {
      pending: true,
      seq: (Number(prev.seq) || 0) + 1,
      clearedAt: stamp
    };
  }
  await writeCloudClearLedger(ledger);
  return ledger;
}

async function deleteScopeFromSupabase(username, scope) {
  const spec = CLOUD_CLEAR_SPECS[scope];
  if (!spec || !username) return { ok: true, skipped: true };
  const endpoints = spec.endpoints(username);
  for (const ep of endpoints) {
    try {
      await supabaseRequest(ep, {
        method: 'DELETE',
        keepalive: true,
        headers: { 'Prefer': 'return=minimal' }
      });
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
  }
  return { ok: true };
}

/**
 * Hoàn tất các lệnh xóa báo cáo đang chờ đẩy lên Supabase (chạy trước khi hydrate hoặc push).
 * Trả về Set các scope vẫn chưa xóa được trên cloud (ví dụ do mất mạng tạm thời).
 */
export async function flushPendingCloudClears(username = '') {
  const ledger = await readCloudClearLedger();
  const pendingScopes = Object.keys(CLOUD_CLEAR_SPECS).filter(s => Boolean(ledger[s]?.pending));
  const stillPending = new Set(pendingScopes);
  if (pendingScopes.length === 0) return stillPending;

  const u = await resolveActiveSyncUsername(username);
  if (!u || !(await isSupabaseConfigured())) return stillPending;

  const clearedScopes = new Set();
  for (const scope of pendingScopes) {
    const seqBefore = getLedgerSeq(ledger, scope);
    try {
      await deleteScopeFromSupabase(u, scope);
      const latest = await readCloudClearLedger();
      if (getLedgerSeq(latest, scope) === seqBefore) {
        clearedScopes.add(scope);
        stillPending.delete(scope);
      }
    } catch (_) {
      // Giữ pending: true để lần chuyển tab tiếp theo tự động xóa lại trên Supabase
    }
  }

  if (clearedScopes.size > 0) {
    const latest = await readCloudClearLedger();
    let anyUpdated = false;
    for (const scope of clearedScopes) {
      if (getLedgerSeq(latest, scope) === getLedgerSeq(ledger, scope) && latest[scope]?.pending) {
        latest[scope] = { ...latest[scope], pending: false };
        anyUpdated = true;
      }
    }
    if (anyUpdated) {
      await writeCloudClearLedger(latest);
    }
  }
  return stillPending;
}

/**
 * Xóa dữ liệu báo cáo trên Supabase cho một phạm vi cụ thể (maps, fb_group, scanned_groups, ...)
 * Luôn ghi nhận trạng thái pending cục bộ trước để tránh khôi phục dữ liệu cũ khi chuyển tab nhanh.
 */
export async function supabaseClearReportScope(username, scopeOrScopes, options = {}) {
  const scopes = (Array.isArray(scopeOrScopes) ? scopeOrScopes : [scopeOrScopes])
    .filter(s => typeof s === 'string' && Boolean(CLOUD_CLEAR_SPECS[s]));
  if (scopes.length === 0) return { ok: false, error: 'Invalid clear scope' };

  await markCloudClearPending(scopes, options?.clearedAt);
  const u = await resolveActiveSyncUsername(username);
  if (!u || !(await isSupabaseConfigured())) {
    return { ok: false, deferred: true };
  }

  const stillPending = await flushPendingCloudClears(u);
  const unresolved = scopes.filter(s => stillPending.has(s));
  return {
    ok: unresolved.length === 0,
    pending: unresolved,
    cleared: scopes.filter(s => !stillPending.has(s))
  };
}

function isMissingTableError(err) {
  const msg = String(err?.message || '');
  return err?.status === 404 || err?.code === 'PGRST205' || /does not exist|PGRST205|schema cache/i.test(msg);
}

export function sanitizeWorkspacePayload(key, value) {
  if (value === undefined || value === null) return null;
  if (key === 'draft' && typeof value === 'object' && !Array.isArray(value)) {
    const clone = { ...value };
    // Tránh lưu chuỗi ảnh base64 quá lớn làm nặng database
    for (const k of Object.keys(clone)) {
      if (typeof clone[k] === 'string' && clone[k].startsWith('data:image/') && clone[k].length > 2048) {
        clone[k] = '';
      }
    }
    return clone;
  }
  if (key === 'scheduledPostJobs' && Array.isArray(value)) {
    return sanitizeScheduledJobsForCloud(value);
  }
  if (key === 'warmupReports' && Array.isArray(value)) {
    return value.slice(0, 200);
  }
  if (key === 'postedGroupHistory' && Array.isArray(value)) {
    return value.length > 600 ? value.slice(-600) : value;
  }
  if (key === 'scannedGroupHistory' && Array.isArray(value)) {
    return value.length > 600 ? value.slice(-600) : value;
  }
  if (key === 'lastScannedGroups' && Array.isArray(value)) {
    return value.slice(0, 1500);
  }
  if (key === 'fbNotifications' && Array.isArray(value)) {
    return value.slice(0, 600);
  }
  return value;
}

function countPayloadItems(value) {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return value ? 1 : 0;
}

async function upsertBatches(table, onConflictCols, rows, conflictKeyFn, chunkSize = 200) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: true, count: 0 };

  // Loại bỏ dòng trùng conflict key ngay trong mảng để Postgres ON CONFLICT không báo lỗi 21000
  const dedupedMap = new Map();
  for (const row of rows) {
    const k = conflictKeyFn(row);
    if (k) dedupedMap.set(k, row);
  }
  const uniqueRows = Array.from(dedupedMap.values());
  let totalWritten = 0;

  for (let i = 0; i < uniqueRows.length; i += chunkSize) {
    const chunk = uniqueRows.slice(i, i + chunkSize);
    await supabaseRequest(`${table}?on_conflict=${encodeURIComponent(onConflictCols)}`, {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(chunk)
    });
    totalWritten += chunk.length;
  }
  return { ok: true, count: totalWritten };
}

export function extractGroupIdFromUrl(urlOrId) {
  const raw = String(urlOrId || '').trim();
  if (!raw) return '';
  const m = raw.match(/\/groups\/([^/?#]+)/i);
  if (m && m[1]) return m[1].toLowerCase();
  return raw.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 120);
}

function normalizePhoneRow(username, source, r) {
  if (!r || typeof r !== 'object') return null;
  const cleanPhone = String(r.phone || '').replace(/[^\d+]/g, '');
  const fallbackId = String(r.url || r.postUrl || r.id || r.name || '').trim().slice(0, 160);
  const rawKey = cleanPhone || fallbackId;
  if (!rawKey) return null;

  const dedupeKey = `${source}|${rawKey}`.slice(0, 220);
  return {
    owner_username: username,
    dedupe_key: dedupeKey,
    source,
    phone: cleanPhone || String(r.phone || ''),
    phone_category: String(r.category || ''),
    name: String(r.name || ''),
    category_or_query: String(source === 'maps' ? (r.query || '') : (r.source || '')),
    address_or_snippet: String(source === 'maps' ? (r.address || '') : (r.context || '')).slice(0, 1000),
    group_name: String(r.groupName || ''),
    source_url: String(r.url || r.postUrl || r.groupUrl || r.website || ''),
    updated_at: new Date().toISOString()
  };
}

function normalizeGroupRow(username, g, defaults = {}) {
  if (!g || typeof g !== 'object') return null;
  const rawUrl = String(g.url || g.groupUrl || '').trim();
  const gid = extractGroupIdFromUrl(g.id || rawUrl || g.name);
  if (!gid) return null;

  const privacyRaw = String(g.privacy || g.groupPrivacy || 'unknown').toLowerCase();
  let privacy = 'unknown';
  if (privacyRaw.includes('public') || privacyRaw.includes('công khai')) privacy = 'public';
  else if (privacyRaw.includes('private') || privacyRaw.includes('riêng tư')) privacy = 'private';

  const approvalStatus = String(g.approvalStatus || defaults.approvalStatus || 'uninspected');
  return {
    owner_username: username,
    group_id: gid,
    group_url: rawUrl || `https://www.facebook.com/groups/${gid}/`,
    group_name: String(g.name || g.title || gid).slice(0, 240),
    privacy,
    approval_status: approvalStatus,
    members_count: Number(g.memberCount ?? g.membersCount ?? 0) || 0,
    members_text: String(g.members || g.membersText || ''),
    category_name: String(g.categoryName || defaults.categoryName || ''),
    in_saved_category: Boolean(g.inSavedCategory ?? defaults.inSavedCategory ?? false),
    keyword: String(g.keyword || defaults.keyword || ''),
    updated_at: new Date().toISOString()
  };
}

/**
 * Đẩy các key cấu hình & dữ liệu workspace lên bảng `ntd_workspaces`
 */
export async function supabaseUpsertWorkspaceKeys(username, keyMap) {
  const u = (username || '').trim().toLowerCase();
  if (!u || !keyMap || typeof keyMap !== 'object') return { ok: false, count: 0 };

  const nowIso = new Date().toISOString();
  const rows = [];
  for (const [key, val] of Object.entries(keyMap)) {
    if (!SYNC_WORKSPACE_KEYS.includes(key)) continue;
    const payload = sanitizeWorkspacePayload(key, val);
    if (payload === null) continue;
    rows.push({
      owner_username: u,
      data_key: key,
      payload,
      item_count: countPayloadItems(payload),
      updated_at: nowIso
    });
  }
  if (rows.length === 0) return { ok: true, count: 0 };

  try {
    return await upsertBatches('ntd_workspaces', 'owner_username,data_key', rows, r => `${r.owner_username}|${r.data_key}`, 20);
  } catch (err) {
    if (isMissingTableError(err)) return { ok: false, needTables: true, error: err.message };
    throw err;
  }
}

export async function supabaseFetchWorkspace(username) {
  const u = (username || '').trim().toLowerCase();
  if (!u) return [];
  try {
    const data = await supabaseRequest(`ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&select=data_key,payload,item_count,updated_at`);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * [ADMIN] Tải toàn bộ thông báo Facebook (`fbNotifications`) và metadata nick (`accounts`) của tất cả nhân viên
 */
export async function supabaseFetchAllUserNotifications() {
  if (!(await isSupabaseConfigured())) return { ok: false, skipped: true, ownerRows: [], accountsByOwner: {} };
  try {
    const [notifRows, accRows] = await Promise.all([
      supabaseRequest('ntd_workspaces?data_key=eq.fbNotifications&select=owner_username,payload,updated_at', { timeout: 12000 }).catch(() => []),
      supabaseRequest('ntd_workspaces?data_key=eq.accounts&select=owner_username,payload', { timeout: 10000 }).catch(() => [])
    ]);

    const accountsByOwner = {};
    if (Array.isArray(accRows)) {
      for (const r of accRows) {
        const owner = normalizeNotificationOwner(r?.owner_username);
        if (!owner || !Array.isArray(r?.payload)) continue;
        accountsByOwner[owner] = r.payload.map(a => (a && typeof a === 'object' ? { ...a, ownerUsername: owner } : a)).filter(Boolean);
      }
    }

    const ownerRows = [];
    if (Array.isArray(notifRows)) {
      for (const r of notifRows) {
        const owner = normalizeNotificationOwner(r?.owner_username);
        if (!owner) continue;
        const rawList = Array.isArray(r?.payload) ? r.payload : [];
        const tagged = rawList
          .filter(x => x && typeof x === 'object')
          .map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || owner }));
        ownerRows.push({
          ownerUsername: owner,
          updatedAt: r.updated_at || null,
          items: tagged
        });
      }
    }
    return { ok: true, ownerRows, accountsByOwner };
  } catch (err) {
    if (isMissingTableError(err)) return { ok: false, needTables: true, ownerRows: [], accountsByOwner: {} };
    throw err;
  }
}

/**
 * [ADMIN] Cập nhật mảng `fbNotifications` cho một user cụ thể trong `ntd_workspaces`
 */
export async function supabasePushUserNotifications(ownerUsername, items = []) {
  const o = normalizeNotificationOwner(ownerUsername);
  if (!o || !(await isSupabaseConfigured())) return { ok: false, skipped: true };
  const cleaned = (Array.isArray(items) ? items : [])
    .filter(x => x && typeof x === 'object')
    .map(x => ({ ...x, ownerUsername: o }));
  return await supabaseUpsertWorkspaceKeys(o, { fbNotifications: cleaned });
}

export async function supabaseUpsertScannedPhones(username, source, rawRows) {
  const u = (username || '').trim().toLowerCase();
  if (!u || !Array.isArray(rawRows) || rawRows.length === 0) return { ok: true, count: 0 };
  const mapped = rawRows.map(r => normalizePhoneRow(u, source, r)).filter(Boolean);
  if (mapped.length === 0) return { ok: true, count: 0 };
  try {
    return await upsertBatches('ntd_scanned_phones', 'owner_username,dedupe_key', mapped, r => r.dedupe_key, 200);
  } catch (err) {
    if (isMissingTableError(err)) return { ok: false, needTables: true, error: err.message };
    throw err;
  }
}

/**
 * Tải toàn bộ dữ liệu theo trang (`limit` + `offset`) để vượt giới hạn mặc định 1.000 dòng của PostgREST
 */
export async function supabaseFetchAllPaged(baseEndpoint, { pageSize = 1000, maxPages = 20, timeout = 12000 } = {}) {
  const sep = baseEndpoint.includes('?') ? '&' : '?';
  const results = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const rows = await supabaseRequest(`${baseEndpoint}${sep}limit=${pageSize}&offset=${offset}`, { timeout });
    if (!Array.isArray(rows) || rows.length === 0) break;
    results.push(...rows);
    if (rows.length < pageSize) break;
  }
  return results;
}

export async function supabaseFetchScannedPhones(username, source = null, limit = 1500) {
  const u = (username || '').trim().toLowerCase();
  if (!u) return [];
  const srcFilter = source ? `&source=eq.${encodeURIComponent(source)}` : '';
  try {
    const data = await supabaseRequest(`ntd_scanned_phones?owner_username=eq.${encodeURIComponent(u)}${srcFilter}&select=*&order=scanned_at.desc&limit=${limit}`);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

export async function supabaseUpsertScannedGroups(username, groups, defaults = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u || !Array.isArray(groups) || groups.length === 0) return { ok: true, count: 0 };
  const mapped = groups.map(g => normalizeGroupRow(u, g, defaults)).filter(Boolean);
  if (mapped.length === 0) return { ok: true, count: 0 };
  try {
    return await upsertBatches('ntd_scanned_groups', 'owner_username,group_id', mapped, r => r.group_id, 200);
  } catch (err) {
    if (isMissingTableError(err)) return { ok: false, needTables: true, error: err.message };
    throw err;
  }
}

export async function supabaseFetchScannedGroups(username, limit = 1500) {
  const u = (username || '').trim().toLowerCase();
  if (!u) return [];
  try {
    const data = await supabaseRequest(`ntd_scanned_groups?owner_username=eq.${encodeURIComponent(u)}&select=*&order=updated_at.desc&limit=${limit}`);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Đẩy toàn bộ dữ liệu hiện có trên máy (hoặc chỉ danh sách key truyền vào) lên Supabase
 */
export async function pushLocalChangesToSupabase(username, changedKeys = null, options = {}) {
  const u = (username || '').trim().toLowerCase();
  if (!u || !(await isSupabaseConfigured())) return { ok: false, skipped: true };

  // Hoàn tất mọi lệnh xóa báo cáo đang chờ trước khi đồng bộ lên Supabase
  await flushPendingCloudClears(u);
  const startLedger = await readCloudClearLedger();

  const keysToRead = changedKeys && Array.isArray(changedKeys) && changedKeys.length > 0
    ? Array.from(new Set([
      ...changedKeys,
      ...(changedKeys.includes('accounts') ? [DELETED_ACCOUNTS_KEY] : []),
      ...(changedKeys.includes('groupCategories') || changedKeys.includes(DELETED_GROUP_CATEGORIES_KEY) ? ['groupCategories', DELETED_GROUP_CATEGORIES_KEY] : []),
      ...(changedKeys.includes('accountGroupsList') || changedKeys.includes(DELETED_ACCOUNT_GROUPS_KEY) || changedKeys.includes(ACCOUNT_GROUPS_UPDATED_AT_KEY)
        ? ['accountGroupsList', DELETED_ACCOUNT_GROUPS_KEY, ACCOUNT_GROUPS_UPDATED_AT_KEY]
        : [])
    ]))
    : [...SYNC_WORKSPACE_KEYS, 'rinMaps', 'rinFbGroup'];

  const local = await chrome.storage.local.get(keysToRead);
  const wsMap = {};
  for (const k of SYNC_WORKSPACE_KEYS) {
    if (keysToRead.includes(k) && (local[k] !== undefined || options?.[k] !== undefined)) {
      if (k === 'lastScannedGroups' && startLedger.scanned_groups?.pending) continue;
      const simpleScope = SIMPLE_KEY_CLEAR_SCOPE[k];
      if (simpleScope && startLedger[simpleScope]?.pending) continue;
      wsMap[k] = options?.[k] !== undefined ? options[k] : local[k];
    }
  }

  // Bảo vệ cách ly dữ liệu thông báo theo chủ sở hữu & tự động xóa thông báo quá 7 ngày
  if (Array.isArray(wsMap.fbNotifications)) {
    const scopedNotifs = filterNotificationsByViewerAccess(
      wsMap.fbNotifications,
      { username: u, role: 'member' },
      { allowUnownedLegacy: true }
    ).map(it => ({ ...it, ownerUsername: normalizeNotificationOwner(it.ownerUsername) || u }));
    wsMap.fbNotifications = pruneExpiredNotifications(scopedNotifs, Date.now()).list;
  }

  // BẢO VỆ ĐỒNG BỘ NICK & CHỐNG HỒI SINH NICK ĐÃ XÓA:
  // Luôn gộp tombstone xóa nick từ Cloud, lọc sạch các nick đã xóa trước khi so sánh/đẩy lên Supabase.
  if (wsMap.accounts !== undefined && Array.isArray(wsMap.accounts)) {
    try {
      const localTombstones = mergeDeletedAccountsMap(
        options?.deletedAccounts !== undefined ? options.deletedAccounts : local[DELETED_ACCOUNTS_KEY],
        null
      );
      let remoteAccs = [];
      let remoteTombstones = {};

      if (!options?.allowReduce) {
        const cloudRows = await supabaseRequest(
          `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=in.(accounts,${DELETED_ACCOUNTS_KEY})&select=data_key,payload`
        ).catch(() => []);
        if (Array.isArray(cloudRows)) {
          const accRow = cloudRows.find(r => r && r.data_key === 'accounts');
          const delRow = cloudRows.find(r => r && r.data_key === DELETED_ACCOUNTS_KEY);
          if (Array.isArray(accRow?.payload)) remoteAccs = accRow.payload;
          if (delRow?.payload && typeof delRow.payload === 'object') remoteTombstones = delRow.payload;
        }
      } else {
        const delRows = await supabaseRequest(
          `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.${DELETED_ACCOUNTS_KEY}&select=payload`
        ).catch(() => []);
        if (Array.isArray(delRows) && delRows[0]?.payload && typeof delRows[0].payload === 'object') {
          remoteTombstones = delRows[0].payload;
        }
      }

      const rawMergedTombstones = mergeDeletedAccountsMap(localTombstones, remoteTombstones);
      const { tombstones: mergedTombstones } = pruneSupersededTombstones(rawMergedTombstones, wsMap.accounts);
      if (Object.keys(mergedTombstones).length > 0 || Object.keys(remoteTombstones || {}).length > 0) {
        wsMap.deletedAccounts = mergedTombstones;
        if (JSON.stringify(mergedTombstones) !== JSON.stringify(local[DELETED_ACCOUNTS_KEY] || {})) {
          await chrome.storage.local.set({ [DELETED_ACCOUNTS_KEY]: mergedTombstones }).catch(() => { });
        }
      }

      const filteredLocalAccs = deduplicateAccountList(
        applyAccountDeletionTombstones(wsMap.accounts, mergedTombstones)
      );
      if (filteredLocalAccs.length !== wsMap.accounts.length || JSON.stringify(filteredLocalAccs) !== JSON.stringify(wsMap.accounts)) {
        wsMap.accounts = filteredLocalAccs;
        await chrome.storage.local.set({ accounts: filteredLocalAccs }).catch(() => { });
      }

      if (!options?.allowReduce) {
        const filteredRemoteAccs = applyAccountDeletionTombstones(remoteAccs, mergedTombstones);
        if (filteredRemoteAccs.length > 0) {
          const mergedAccs = applyAccountDeletionTombstones(
            mergeAccountLists(wsMap.accounts, filteredRemoteAccs, false),
            mergedTombstones
          );
          wsMap.accounts = mergedAccs;
          await chrome.storage.local.set({ accounts: mergedAccs }).catch(() => { });
        }
      }
    } catch (_) { }
  }

  // BẢO VỆ TOMBSTONE DANH MỤC NHÓM ĐA THIẾT BỊ (gộp tombstone Cloud trước khi đẩy để máy B không xóa mất tombstone máy A)
  if (wsMap.groupCategories !== undefined || wsMap[DELETED_GROUP_CATEGORIES_KEY] !== undefined) {
    try {
      const remoteRows = await supabaseRequest(
        `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=eq.${DELETED_GROUP_CATEGORIES_KEY}&select=payload`
      ).catch(() => []);
      const remoteDeletedCats = (Array.isArray(remoteRows) && remoteRows[0]?.payload && typeof remoteRows[0].payload === 'object')
        ? remoteRows[0].payload
        : {};
      const localDeletedCats = wsMap[DELETED_GROUP_CATEGORIES_KEY] !== undefined
        ? wsMap[DELETED_GROUP_CATEGORIES_KEY]
        : local[DELETED_GROUP_CATEGORIES_KEY];
      const rawMergedDeletedCats = mergeDeletedKeyTimestampsMap(localDeletedCats, remoteDeletedCats);
      const activeCats = Array.isArray(wsMap.groupCategories) ? wsMap.groupCategories : (Array.isArray(local.groupCategories) ? local.groupCategories : []);
      const { tombstones: mergedDeletedCats } = pruneSupersededCategoryTombstones(rawMergedDeletedCats, activeCats);
      if (Object.keys(mergedDeletedCats).length > 0 || Object.keys(remoteDeletedCats).length > 0) {
        wsMap[DELETED_GROUP_CATEGORIES_KEY] = mergedDeletedCats;
        if (JSON.stringify(mergedDeletedCats) !== JSON.stringify(local[DELETED_GROUP_CATEGORIES_KEY] || {})) {
          await chrome.storage.local.set({ [DELETED_GROUP_CATEGORIES_KEY]: mergedDeletedCats }).catch(() => { });
        }
      }
      if (Array.isArray(wsMap.groupCategories)) {
        wsMap.groupCategories = mergeGroupCategoryLists(wsMap.groupCategories, [], mergedDeletedCats, false);
      }
    } catch (_) { }
  }

  // BẢO VỆ TOMBSTONE & TẠO LẠI NHÓM TÀI KHOẢN ĐA THIẾT BỊ
  if (wsMap.accountGroupsList !== undefined || wsMap[DELETED_ACCOUNT_GROUPS_KEY] !== undefined || wsMap[ACCOUNT_GROUPS_UPDATED_AT_KEY] !== undefined) {
    try {
      const remoteRows = await supabaseRequest(
        `ntd_workspaces?owner_username=eq.${encodeURIComponent(u)}&data_key=in.(${DELETED_ACCOUNT_GROUPS_KEY},${ACCOUNT_GROUPS_UPDATED_AT_KEY})&select=data_key,payload`
      ).catch(() => []);
      let remoteDeletedGrps = {};
      let remoteUpdatedGrps = {};
      if (Array.isArray(remoteRows)) {
        const dRow = remoteRows.find(r => r && r.data_key === DELETED_ACCOUNT_GROUPS_KEY);
        const uRow = remoteRows.find(r => r && r.data_key === ACCOUNT_GROUPS_UPDATED_AT_KEY);
        if (dRow?.payload && typeof dRow.payload === 'object') remoteDeletedGrps = dRow.payload;
        if (uRow?.payload && typeof uRow.payload === 'object') remoteUpdatedGrps = uRow.payload;
      }
      const localDeletedGrps = wsMap[DELETED_ACCOUNT_GROUPS_KEY] !== undefined
        ? wsMap[DELETED_ACCOUNT_GROUPS_KEY]
        : local[DELETED_ACCOUNT_GROUPS_KEY];
      const localUpdatedGrps = wsMap[ACCOUNT_GROUPS_UPDATED_AT_KEY] !== undefined
        ? wsMap[ACCOUNT_GROUPS_UPDATED_AT_KEY]
        : local[ACCOUNT_GROUPS_UPDATED_AT_KEY];
      const mergedUpdatedGrps = mergeDeletedKeyTimestampsMap(localUpdatedGrps, remoteUpdatedGrps);
      const rawMergedDeletedGrps = mergeDeletedKeyTimestampsMap(localDeletedGrps, remoteDeletedGrps);
      const { tombstones: mergedDeletedGrps } = pruneSupersededKeyTombstones(rawMergedDeletedGrps, mergedUpdatedGrps);
      if (Object.keys(mergedUpdatedGrps).length > 0 || Object.keys(remoteUpdatedGrps).length > 0) {
        wsMap[ACCOUNT_GROUPS_UPDATED_AT_KEY] = mergedUpdatedGrps;
        if (JSON.stringify(mergedUpdatedGrps) !== JSON.stringify(local[ACCOUNT_GROUPS_UPDATED_AT_KEY] || {})) {
          await chrome.storage.local.set({ [ACCOUNT_GROUPS_UPDATED_AT_KEY]: mergedUpdatedGrps }).catch(() => { });
        }
      }
      if (Object.keys(mergedDeletedGrps).length > 0 || Object.keys(remoteDeletedGrps).length > 0) {
        wsMap[DELETED_ACCOUNT_GROUPS_KEY] = mergedDeletedGrps;
        if (JSON.stringify(mergedDeletedGrps) !== JSON.stringify(local[DELETED_ACCOUNT_GROUPS_KEY] || {})) {
          await chrome.storage.local.set({ [DELETED_ACCOUNT_GROUPS_KEY]: mergedDeletedGrps }).catch(() => { });
        }
      }
      if (Array.isArray(wsMap.accountGroupsList)) {
        const activeAccs = Array.isArray(wsMap.accounts) ? wsMap.accounts : (Array.isArray(local.accounts) ? local.accounts : []);
        wsMap.accountGroupsList = mergeAccountGroupsLists(wsMap.accountGroupsList, [], mergedDeletedGrps, activeAccs, mergedUpdatedGrps);
      }
    } catch (_) { }
  }

  let totalRecords = 0;
  let needTables = false;

  if (Object.keys(wsMap).length > 0) {
    const latestBeforeWs = await readCloudClearLedger();
    if (wsMap.lastScannedGroups !== undefined && didScopeClearAdvance(startLedger, latestBeforeWs, 'scanned_groups')) {
      delete wsMap.lastScannedGroups;
    }
    for (const [k, sc] of Object.entries(SIMPLE_KEY_CLEAR_SCOPE)) {
      if (wsMap[k] !== undefined && didScopeClearAdvance(startLedger, latestBeforeWs, sc)) {
        delete wsMap[k];
      }
    }
    if (Object.keys(wsMap).length > 0) {
      const r = await supabaseUpsertWorkspaceKeys(u, wsMap);
      if (r.needTables) needTables = true;
      totalRecords += r.count || 0;

      // Đồng bộ ngay lập tức fb_count, fanpage_count và acc_nuoi_count sang bảng ntd_users (KHÔNG tự ý sửa last_login ở đây để giữ đúng ranh giới reset 0h)
      if (wsMap.accounts !== undefined && Array.isArray(wsMap.accounts)) {
        const fbCount = wsMap.accounts.filter(a => a?.type !== 'fanpage').length;
        const fanpageCount = wsMap.accounts.filter(a => a?.type === 'fanpage').length;
        const accNuoiCount = wsMap.accounts.filter(a => {
          if (a?.type === 'fanpage') return false;
          const isRestricted = Boolean(a?.rateLimitRestrictedUntil && Date.now() < Number(a.rateLimitRestrictedUntil));
          return a?.accountGroup === 'Acc nuôi' || isRestricted || a?.rateLimitRestricted === true;
        }).length;
        if (fbCount > 0 || fanpageCount > 0 || accNuoiCount > 0 || options.allowReduce) {
          const patchBody = {
            fb_count: fbCount,
            acc_nuoi_count: accNuoiCount,
            fanpage_count: fanpageCount
          };
          await patchNtdUserWithSchemaFallback(
            `ntd_users?username=eq.${encodeURIComponent(u)}`,
            patchBody,
            { 'Prefer': 'return=minimal' }
          ).catch(() => { });
        }
      }
    }
  }

  if (keysToRead.includes('rinMaps') && Array.isArray(local.rinMaps?.rows) && local.rinMaps.rows.length > 0) {
    const latestLedger = await readCloudClearLedger();
    if (!didScopeClearAdvance(startLedger, latestLedger, 'maps')) {
      const r = await supabaseUpsertScannedPhones(u, 'maps', local.rinMaps.rows);
      if (r.needTables) needTables = true;
      totalRecords += r.count || 0;
      const afterLedger = await readCloudClearLedger();
      if (didScopeClearAdvance(startLedger, afterLedger, 'maps')) {
        await deleteScopeFromSupabase(u, 'maps').catch(() => { });
      }
    }
  }

  if (keysToRead.includes('rinFbGroup') && Array.isArray(local.rinFbGroup?.rows) && local.rinFbGroup.rows.length > 0) {
    const latestLedger = await readCloudClearLedger();
    if (!didScopeClearAdvance(startLedger, latestLedger, 'fb_group')) {
      const r = await supabaseUpsertScannedPhones(u, 'fb_group', local.rinFbGroup.rows);
      if (r.needTables) needTables = true;
      totalRecords += r.count || 0;
      const afterLedger = await readCloudClearLedger();
      if (didScopeClearAdvance(startLedger, afterLedger, 'fb_group')) {
        await deleteScopeFromSupabase(u, 'fb_group').catch(() => { });
      }
    }
  }

  // Đồng bộ nhóm quét tạm và các nhóm đã lưu danh mục lên bảng ntd_scanned_groups
  if (keysToRead.includes('lastScannedGroups') && Array.isArray(local.lastScannedGroups) && local.lastScannedGroups.length > 0) {
    const latestLedger = await readCloudClearLedger();
    if (!didScopeClearAdvance(startLedger, latestLedger, 'scanned_groups')) {
      const r = await supabaseUpsertScannedGroups(u, local.lastScannedGroups, { inSavedCategory: false });
      if (r.needTables) needTables = true;
      totalRecords += r.count || 0;
      const afterLedger = await readCloudClearLedger();
      if (didScopeClearAdvance(startLedger, afterLedger, 'scanned_groups')) {
        await deleteScopeFromSupabase(u, 'scanned_groups').catch(() => { });
      }
    }
  }
  if (keysToRead.includes('groupCategories') && Array.isArray(local.groupCategories) && local.groupCategories.length > 0) {
    const savedGroups = [];
    for (const cat of local.groupCategories) {
      if (!cat || !Array.isArray(cat.groups)) continue;
      for (const g of cat.groups) {
        if (typeof g === 'string') {
          savedGroups.push({ url: g, categoryName: cat.name || '' });
        } else if (g && typeof g === 'object') {
          savedGroups.push({ ...g, categoryName: cat.name || '' });
        }
      }
    }
    if (savedGroups.length > 0) {
      const r = await supabaseUpsertScannedGroups(u, savedGroups, { inSavedCategory: true });
      if (r.needTables) needTables = true;
      totalRecords += r.count || 0;
    }
  }

  return { ok: !needTables, needTables, count: totalRecords };
}

function normalizeAccountEmail(a) {
  return String(a?.email || '').trim().toLowerCase();
}

function normalizeAccountName(a) {
  return String(a?.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isGenericPlaceholderAccountName(name) {
  const n = String(name || '').trim();
  if (!n) return true;
  return /^(?:fb\s*nick|nick\s*fb|tài\s*khoản\s*fb)(?:\s*\(\d+\))?$/i.test(n);
}

function extractAccountFbId(a) {
  if (!a || typeof a !== 'object') return '';
  const isFanpage = a.type === 'fanpage';
  let fbId = String(isFanpage ? (a.pageId || a.fbId || '') : (a.fbId || a.cUser || a.uid || '')).trim();
  if (!fbId && !isFanpage && typeof a.cookies === 'string') {
    const m = a.cookies.match(/(?:^|;\s*)c_user=(\d+)/);
    if (m && m[1]) fbId = m[1].trim();
  }
  if (!fbId || fbId === '0' || fbId === 'N/A') return '';
  return fbId;
}

function hasValidSessionCookies(a) {
  if (!a || typeof a.cookies !== 'string') return false;
  return /(?:^|;\s*)c_user=\d+/.test(a.cookies) && /(?:^|;\s*)xs=[^;\s]+/.test(a.cookies);
}

export function areSameAccountRecord(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const fpA = a.type === 'fanpage';
  const fpB = b.type === 'fanpage';
  if (fpA !== fpB) return false;

  const idA = String(a.id || '').trim();
  const idB = String(b.id || '').trim();
  const fbA = extractAccountFbId(a);
  const fbB = extractAccountFbId(b);
  const nameA = normalizeAccountName(a);
  const nameB = normalizeAccountName(b);

  if (fpA) {
    if (fbA && fbB && fbA === fbB) return true;
    if (idA && idB && idA === idB && (!fbA || !fbB || (nameA && nameA === nameB))) return true;
    return false;
  }

  const emA = normalizeAccountEmail(a);
  const emB = normalizeAccountEmail(b);

  // 1. Trùng fbId: coi là cùng tài khoản trừ khi rõ ràng là 2 nick khác nhau bị ô nhiễm chéo cookie (khác cả email lẫn tên riêng)
  if (fbA && fbB && fbA === fbB) {
    const distinctRealEmails = Boolean(emA && emB && emA !== emB && emA !== fbA && emB !== fbA);
    const distinctRealNames = Boolean(
      nameA && nameB && nameA !== nameB &&
      !isGenericPlaceholderAccountName(a.name) &&
      !isGenericPlaceholderAccountName(b.name)
    );
    if (distinctRealEmails && distinctRealNames && (!idA || !idB || idA !== idB)) {
      return false;
    }
    return true;
  }

  // 2. Trùng UUID id: coi là cùng 1 tài khoản (ví dụ đổi fbId khi đăng nhập lại / đồng bộ cookie),
  // CHỈ tách đôi nếu rõ ràng là 2 nick hoàn toàn khác nhau từng bị đụng UUID (khác cả fbId, email và tên hiển thị)
  if (idA && idB && idA === idB) {
    const distinctFb = Boolean(fbA && fbB && fbA !== fbB);
    const distinctEmail = Boolean(emA && emB && emA !== emB && emA !== fbB && emB !== fbA);
    const distinctName = Boolean(nameA && nameB && nameA !== nameB);
    if (distinctFb && distinctEmail && distinctName) {
      return false;
    }
    return true;
  }

  // 3. Trùng email/SĐT đăng nhập (không rỗng): gộp các bản clone trùng tên hiển thị, hoặc 1 bản chưa có fbId, hoặc 1 bản mang tên mặc định
  if (emA && emB && emA === emB) {
    if (nameA && nameB && nameA === nameB) return true;
    if (!fbA || !fbB) return true;
    if (isGenericPlaceholderAccountName(a.name) || isGenericPlaceholderAccountName(b.name)) return true;
  }

  return false;
}

export function getAccountKey(a) {
  if (!a || typeof a !== 'object') return '';
  const isFanpage = a.type === 'fanpage';
  const fbId = extractAccountFbId(a);
  if (fbId && fbId !== '0') return isFanpage ? `fp_${fbId}` : `fb_${fbId}`;
  if (!isFanpage) {
    const email = normalizeAccountEmail(a);
    if (email) return `em_${email}`;
  }
  const id = String(a.id || '').trim();
  if (id) return `id_${id}`;
  return '';
}

function isAccountActivelyRateLimited(acc, now = Date.now()) {
  if (!acc || typeof acc !== 'object') return false;
  const restrictedAt = Number(acc.rateLimitRestrictedAt) || 0;
  const releasedAt = Number(acc.rateLimitReleasedAt) || 0;
  if (releasedAt > 0 && releasedAt >= restrictedAt) return false;
  const until = Number(acc.rateLimitRestrictedUntil) || 0;
  if (until > 0) return now < until;
  return acc.rateLimitRestricted === true;
}

function resolveMergedRateLimitState(localAcc, remoteAcc, now = Date.now()) {
  const localRestrictedAt = Number(localAcc?.rateLimitRestrictedAt) || 0;
  const remoteRestrictedAt = Number(remoteAcc?.rateLimitRestrictedAt) || 0;
  const localReleasedAt = Number(localAcc?.rateLimitReleasedAt) || 0;
  const remoteReleasedAt = Number(remoteAcc?.rateLimitReleasedAt) || 0;
  const localManualGroupAt = (localAcc?.accountGroup !== 'Acc nuôi' && localAcc?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME)
    ? (Number(localAcc?.accountGroupUpdatedAt) || 0)
    : 0;
  const remoteManualGroupAt = (remoteAcc?.accountGroup !== 'Acc nuôi' && remoteAcc?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME)
    ? (Number(remoteAcc?.accountGroupUpdatedAt) || 0)
    : 0;
  const latestReleasedAt = Math.max(localReleasedAt, remoteReleasedAt, localManualGroupAt, remoteManualGroupAt);
  const latestRestrictedAt = Math.max(localRestrictedAt, remoteRestrictedAt);

  if (latestReleasedAt > 0 && latestReleasedAt >= latestRestrictedAt) {
    const releaseSource = Math.max(localReleasedAt, localManualGroupAt) >= Math.max(remoteReleasedAt, remoteManualGroupAt) ? localAcc : remoteAcc;
    return {
      isActive: false,
      isReleased: true,
      accountGroup: (releaseSource?.accountGroup !== undefined && releaseSource?.accountGroup !== 'Acc nuôi')
        ? (releaseSource.accountGroup || '')
        : (localAcc?.previousAccountGroup || remoteAcc?.previousAccountGroup || ''),
      rateLimitReleasedAt: Math.max(localReleasedAt, remoteReleasedAt) || latestReleasedAt
    };
  }

  const localActive = isAccountActivelyRateLimited(localAcc, now);
  const remoteActive = isAccountActivelyRateLimited(remoteAcc, now);
  if (!localActive && !remoteActive) {
    return { isActive: false, isReleased: false };
  }

  const primary = (remoteActive && (!localActive || remoteRestrictedAt >= localRestrictedAt)) ? remoteAcc : localAcc;
  const secondary = primary === localAcc ? remoteAcc : localAcc;
  const prevGroup = [
    primary?.previousAccountGroup,
    secondary?.previousAccountGroup,
    secondary?.accountGroup !== 'Acc nuôi' ? secondary?.accountGroup : '',
    primary?.accountGroup !== 'Acc nuôi' ? primary?.accountGroup : ''
  ].find(g => g && g !== 'Acc nuôi') || '';

  return {
    isActive: true,
    isReleased: false,
    accountGroup: 'Acc nuôi',
    previousAccountGroup: prevGroup,
    rateLimitRestricted: true,
    rateLimitRestrictedAt: latestRestrictedAt || now,
    rateLimitRestrictedUntil: Math.max(
      Number(localAcc?.rateLimitRestrictedUntil) || 0,
      Number(remoteAcc?.rateLimitRestrictedUntil) || 0
    ) || (now + 3 * 24 * 60 * 60 * 1000),
    rateLimitReason: primary?.rateLimitReason || secondary?.rateLimitReason || 'Facebook cảnh báo Spam Rate Limit khi đăng bài'
  };
}

const SUPABASE_RELOGIN_GROUP_NAME = 'ACC ĐĂNG NHẬP LẠI';

function isAccountActivelyReloginRequired(acc) {
  if (!acc || typeof acc !== 'object') return false;
  const flaggedAt = Number(acc.reloginFlaggedAt) || 0;
  const resolvedAt = Number(acc.reloginResolvedAt) || 0;
  if (resolvedAt > 0 && resolvedAt >= flaggedAt) return false;
  return acc.reloginRequired === true || acc.accountGroup === SUPABASE_RELOGIN_GROUP_NAME;
}

function resolveMergedReloginState(localAcc, remoteAcc) {
  const localFlaggedAt = Number(localAcc?.reloginFlaggedAt) || 0;
  const remoteFlaggedAt = Number(remoteAcc?.reloginFlaggedAt) || 0;
  const localResolvedAt = Number(localAcc?.reloginResolvedAt) || 0;
  const remoteResolvedAt = Number(remoteAcc?.reloginResolvedAt) || 0;
  const localManualGroupAt = (localAcc?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME && localAcc?.accountGroup !== 'Acc nuôi')
    ? (Number(localAcc?.accountGroupUpdatedAt) || 0)
    : 0;
  const remoteManualGroupAt = (remoteAcc?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME && remoteAcc?.accountGroup !== 'Acc nuôi')
    ? (Number(remoteAcc?.accountGroupUpdatedAt) || 0)
    : 0;
  const latestResolvedAt = Math.max(localResolvedAt, remoteResolvedAt, localManualGroupAt, remoteManualGroupAt);
  const latestFlaggedAt = Math.max(localFlaggedAt, remoteFlaggedAt);

  if (latestResolvedAt > 0 && latestResolvedAt >= latestFlaggedAt) {
    const resolveSource = Math.max(localResolvedAt, localManualGroupAt) >= Math.max(remoteResolvedAt, remoteManualGroupAt) ? localAcc : remoteAcc;
    return {
      isActive: false,
      isResolved: true,
      accountGroup: (resolveSource?.accountGroup !== undefined && resolveSource?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME && resolveSource?.accountGroup !== 'Acc nuôi')
        ? (resolveSource.accountGroup || '')
        : (localAcc?.previousReloginGroup || remoteAcc?.previousReloginGroup || ''),
      reloginResolvedAt: Math.max(localResolvedAt, remoteResolvedAt) || latestResolvedAt
    };
  }

  const localActive = isAccountActivelyReloginRequired(localAcc);
  const remoteActive = isAccountActivelyReloginRequired(remoteAcc);
  if (!localActive && !remoteActive) {
    return { isActive: false, isResolved: false };
  }

  const primary = (remoteActive && (!localActive || remoteFlaggedAt >= localFlaggedAt)) ? remoteAcc : localAcc;
  const secondary = primary === localAcc ? remoteAcc : localAcc;
  const prevGroup = [
    primary?.previousReloginGroup,
    secondary?.previousReloginGroup,
    (secondary?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME && secondary?.accountGroup !== 'Acc nuôi') ? secondary?.accountGroup : '',
    (primary?.accountGroup !== SUPABASE_RELOGIN_GROUP_NAME && primary?.accountGroup !== 'Acc nuôi') ? primary?.accountGroup : ''
  ].find(g => g && g !== SUPABASE_RELOGIN_GROUP_NAME && g !== 'Acc nuôi') || '';

  return {
    isActive: true,
    isResolved: false,
    accountGroup: SUPABASE_RELOGIN_GROUP_NAME,
    previousReloginGroup: prevGroup,
    reloginFlaggedAt: latestFlaggedAt || Date.now(),
    reloginReason: primary?.reloginReason || secondary?.reloginReason || 'Tài khoản Facebook hết phiên đăng nhập'
  };
}

function resolveTimestampedOptionalField(localAcc, remoteAcc, fieldName, tsFieldName) {
  const localTs = Number(localAcc?.[tsFieldName]) || 0;
  const remoteTs = Number(remoteAcc?.[tsFieldName]) || 0;
  if (localTs > 0 || remoteTs > 0) {
    if (localTs >= remoteTs) {
      return { value: localAcc?.[fieldName] || '', updatedAt: localTs };
    }
    return { value: remoteAcc?.[fieldName] || '', updatedAt: remoteTs };
  }
  return { value: localAcc?.[fieldName] || remoteAcc?.[fieldName] || '', updatedAt: 0 };
}

function mergeAccountObjects(localAcc, remoteAcc) {
  if (!localAcc) return remoteAcc;
  if (!remoteAcc) return localAcc;

  const localSync = Number(localAcc.lastCookieSync) || 0;
  const remoteSync = Number(remoteAcc.lastCookieSync) || 0;
  const localFb = extractAccountFbId(localAcc);
  const remoteFb = extractAccountFbId(remoteAcc);
  const localHasCookies = hasValidSessionCookies(localAcc);
  const remoteHasCookies = hasValidSessionCookies(remoteAcc);
  const resolvedEmailForUid = resolveTimestampedOptionalField(localAcc, remoteAcc, 'email', 'emailUpdatedAt');
  const normalizedUidEmail = String(resolvedEmailForUid.value || '').trim().toLowerCase();
  const isNumericUidEmail = /^\d{8,}$/.test(normalizedUidEmail);
  const localMatchesUidEmail = isNumericUidEmail && localFb === normalizedUidEmail;
  const remoteMatchesUidEmail = isNumericUidEmail && remoteFb === normalizedUidEmail;

  let useRemoteCookies;
  if (remoteMatchesUidEmail && !localMatchesUidEmail && (remoteHasCookies || !localHasCookies)) {
    useRemoteCookies = true;
  } else if (localMatchesUidEmail && !remoteMatchesUidEmail && (localHasCookies || !remoteHasCookies)) {
    useRemoteCookies = false;
  } else if (remoteHasCookies && !localHasCookies) {
    useRemoteCookies = true;
  } else if (localHasCookies && !remoteHasCookies) {
    useRemoteCookies = false;
  } else {
    useRemoteCookies = (!localAcc.cookies && Boolean(remoteAcc.cookies)) ||
      (Boolean(remoteAcc.cookies) && remoteSync > localSync) ||
      (!localHasCookies && !remoteHasCookies && remoteSync > localSync);
  }

  const localGroupsTs = Number(localAcc.groupsUpdatedAt) || 0;
  const remoteGroupsTs = Number(remoteAcc.groupsUpdatedAt) || 0;
  let mergedGroups = localAcc.groups;
  let mergedGroupsUpdatedAt = 0;
  if (localGroupsTs > 0 || remoteGroupsTs > 0) {
    if (localGroupsTs >= remoteGroupsTs) {
      mergedGroups = localAcc.groups || '';
      mergedGroupsUpdatedAt = localGroupsTs;
    } else {
      mergedGroups = remoteAcc.groups || '';
      mergedGroupsUpdatedAt = remoteGroupsTs;
    }
  } else {
    if (!mergedGroups || (typeof mergedGroups === 'string' && !mergedGroups.trim())) {
      mergedGroups = remoteAcc.groups || '';
    } else if (remoteAcc.groups && typeof remoteAcc.groups === 'string' && remoteAcc.groups.length > String(mergedGroups).length) {
      mergedGroups = remoteAcc.groups;
    }
  }

  const rlState = resolveMergedRateLimitState(localAcc, remoteAcc);
  const reloginState = resolveMergedReloginState(localAcc, remoteAcc);
  const resolvedAccountGroupField = resolveTimestampedOptionalField(localAcc, remoteAcc, 'accountGroup', 'accountGroupUpdatedAt');
  const isIsolationGroupVal = (g) => g === 'Acc nuôi' || g === SUPABASE_RELOGIN_GROUP_NAME;
  const isResolvedFieldIsolationGroup = isIsolationGroupVal(resolvedAccountGroupField.value);
  // Khi một bên vẫn còn lưu giá trị nhóm cách ly (Acc nuôi / ACC ĐĂNG NHẬP LẠI) cũ đã hết hạn,
  // chọn riêng nhóm phân chia thường (non-isolation) có accountGroupUpdatedAt mới nhất để không bao giờ bị kéo giật về nhóm cũ!
  const localNonIso = !isIsolationGroupVal(localAcc.accountGroup)
    ? { value: localAcc.accountGroup || '', updatedAt: Number(localAcc.accountGroupUpdatedAt) || 0 }
    : null;
  const remoteNonIso = !isIsolationGroupVal(remoteAcc.accountGroup)
    ? { value: remoteAcc.accountGroup || '', updatedAt: Number(remoteAcc.accountGroupUpdatedAt) || 0 }
    : null;
  let bestNonIsoField = null;
  if (localNonIso && remoteNonIso) {
    if (localNonIso.updatedAt > 0 || remoteNonIso.updatedAt > 0) {
      bestNonIsoField = localNonIso.updatedAt >= remoteNonIso.updatedAt ? localNonIso : remoteNonIso;
    } else {
      bestNonIsoField = { value: localNonIso.value || remoteNonIso.value || '', updatedAt: 0 };
    }
  } else {
    bestNonIsoField = localNonIso || remoteNonIso;
  }

  // Khi tài khoản KHÔNG còn trong trạng thái cách ly (Acc nuôi / ACC ĐĂNG NHẬP LẠI),
  // luôn ưu tiên nhóm phân chia mới nhất theo accountGroupUpdatedAt — tuyệt đối không để reloginResolvedAt / rateLimitReleasedAt cũ kéo giật về nhóm cũ!
  const resolvedAccountGroup = rlState.isActive
    ? 'Acc nuôi'
    : (reloginState.isActive
      ? SUPABASE_RELOGIN_GROUP_NAME
      : (bestNonIsoField && (bestNonIsoField.updatedAt > 0 || (!reloginState.isResolved && !rlState.isReleased))
        ? bestNonIsoField.value
        : (!isResolvedFieldIsolationGroup && resolvedAccountGroupField.updatedAt > 0
          ? resolvedAccountGroupField.value
          : (bestNonIsoField && bestNonIsoField.value
            ? bestNonIsoField.value
            : (reloginState.isResolved
              ? reloginState.accountGroup
              : (rlState.isReleased ? rlState.accountGroup : (bestNonIsoField?.value || '')))))));
  const effectiveAccountGroupUpdatedAt = (!rlState.isActive && !reloginState.isActive && bestNonIsoField && bestNonIsoField.updatedAt > 0)
    ? bestNonIsoField.updatedAt
    : resolvedAccountGroupField.updatedAt;

  const resolvedProxy = resolveTimestampedOptionalField(localAcc, remoteAcc, 'proxy', 'proxyUpdatedAt');
  const resolvedTwoFactor = resolveTimestampedOptionalField(localAcc, remoteAcc, 'twoFactor', 'twoFactorUpdatedAt');
  const resolvedMessengerPin = resolveTimestampedOptionalField(localAcc, remoteAcc, 'messengerPin', 'messengerPinUpdatedAt');
  const resolvedEmail = resolveTimestampedOptionalField(localAcc, remoteAcc, 'email', 'emailUpdatedAt');
  const resolvedPassword = resolveTimestampedOptionalField(localAcc, remoteAcc, 'password', 'passwordUpdatedAt');
  const resolvedToken = resolveTimestampedOptionalField(localAcc, remoteAcc, 'token', 'tokenUpdatedAt');

  const mergedCookies = useRemoteCookies
    ? (remoteAcc.cookies || localAcc.cookies || '')
    : (localAcc.cookies || remoteAcc.cookies || '');
  const mergedCookieCUser = typeof mergedCookies === 'string'
    ? (mergedCookies.match(/(?:^|;\s*)c_user=(\d+)/)?.[1] || '')
    : '';
  const isFanpageMerged = localAcc.type === 'fanpage' || remoteAcc.type === 'fanpage';
  const mergedFbId = isFanpageMerged
    ? (localAcc.pageId || remoteAcc.pageId || localAcc.fbId || remoteAcc.fbId || '')
    : (useRemoteCookies
      ? (remoteFb || mergedCookieCUser || localFb || '')
      : (localFb || mergedCookieCUser || remoteFb || ''));
  const mergedName = (!isGenericPlaceholderAccountName(localAcc.name))
    ? localAcc.name
    : (!isGenericPlaceholderAccountName(remoteAcc.name) ? remoteAcc.name : (localAcc.name || remoteAcc.name || ''));
  const addedAts = [Number(localAcc.addedAt) || 0, Number(remoteAcc.addedAt) || 0].filter(v => v > 0);
  const readdedAts = [Number(localAcc.readdedAt) || 0, Number(remoteAcc.readdedAt) || 0].filter(v => v > 0);

  const merged = {
    ...remoteAcc,
    ...localAcc,
    id: localAcc.id || remoteAcc.id,
    name: mergedName,
    cookies: mergedCookies,
    lastCookieSync: Math.max(localSync, remoteSync) || Date.now(),
    email: resolvedEmail.value,
    password: resolvedPassword.value,
    twoFactor: resolvedTwoFactor.value,
    messengerPin: resolvedMessengerPin.value,
    proxy: resolvedProxy.value,
    token: resolvedToken.value,
    fbId: mergedFbId,
    groups: mergedGroups,
    accountGroup: resolvedAccountGroup,
    status: (localAcc.status === 'active' || remoteAcc.status === 'active') ? 'active' : (localAcc.status || remoteAcc.status || 'active')
  };
  if (addedAts.length > 0) merged.addedAt = Math.min(...addedAts);
  if (readdedAts.length > 0) merged.readdedAt = Math.max(...readdedAts);
  if (resolvedProxy.updatedAt > 0) merged.proxyUpdatedAt = resolvedProxy.updatedAt;
  if (resolvedTwoFactor.updatedAt > 0) merged.twoFactorUpdatedAt = resolvedTwoFactor.updatedAt;
  if (resolvedMessengerPin.updatedAt > 0) merged.messengerPinUpdatedAt = resolvedMessengerPin.updatedAt;
  if (resolvedEmail.updatedAt > 0) merged.emailUpdatedAt = resolvedEmail.updatedAt;
  if (resolvedPassword.updatedAt > 0) merged.passwordUpdatedAt = resolvedPassword.updatedAt;
  if (resolvedToken.updatedAt > 0) merged.tokenUpdatedAt = resolvedToken.updatedAt;
  if (mergedGroupsUpdatedAt > 0) merged.groupsUpdatedAt = mergedGroupsUpdatedAt;
  if (effectiveAccountGroupUpdatedAt > 0) merged.accountGroupUpdatedAt = effectiveAccountGroupUpdatedAt;

  if (rlState.isActive) {
    merged.rateLimitRestricted = true;
    merged.rateLimitRestrictedAt = rlState.rateLimitRestrictedAt;
    merged.rateLimitRestrictedUntil = rlState.rateLimitRestrictedUntil;
    merged.rateLimitReason = rlState.rateLimitReason;
    merged.previousAccountGroup = rlState.previousAccountGroup;
    delete merged.rateLimitReleasedAt;
  } else if (rlState.isReleased) {
    merged.rateLimitRestricted = false;
    merged.rateLimitReleasedAt = rlState.rateLimitReleasedAt;
    delete merged.rateLimitRestrictedUntil;
    delete merged.rateLimitRestrictedAt;
    delete merged.rateLimitReason;
    delete merged.previousAccountGroup;
  }

  if (reloginState.isActive) {
    merged.reloginRequired = true;
    merged.reloginFlaggedAt = reloginState.reloginFlaggedAt;
    merged.reloginReason = reloginState.reloginReason;
    merged.previousReloginGroup = reloginState.previousReloginGroup;
    delete merged.reloginResolvedAt;
  } else if (reloginState.isResolved) {
    merged.reloginRequired = false;
    merged.reloginResolvedAt = reloginState.reloginResolvedAt;
    delete merged.reloginFlaggedAt;
    delete merged.reloginReason;
    delete merged.previousReloginGroup;
  }

  return merged;
}

function ensureUniqueAccountIds(list) {
  const arr = Array.isArray(list) ? list : [];
  const seenIds = new Set();
  return arr.map(acc => {
    if (!acc || typeof acc !== 'object') return acc;
    const rawId = String(acc.id || '').trim();
    if (!rawId) {
      const nextId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `acc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      seenIds.add(nextId);
      return { ...acc, id: nextId };
    }
    if (!seenIds.has(rawId)) {
      seenIds.add(rawId);
      return acc;
    }
    // Tự động tách ID riêng nếu 2 tài khoản khác nhau (khác fbId/type) bị trùng UUID từ lỗi phiên cũ
    const freshId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : `acc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    seenIds.add(freshId);
    return { ...acc, id: freshId };
  });
}

export function deduplicateAccountList(list) {
  const arr = Array.isArray(list) ? list : [];
  const deduped = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const matchIdx = deduped.findIndex(existing => areSameAccountRecord(existing, item));
    if (matchIdx >= 0) {
      deduped[matchIdx] = mergeAccountObjects(deduped[matchIdx], item);
    } else {
      deduped.push(item);
    }
  }
  return ensureUniqueAccountIds(deduped);
}

export function mergeAccountLists(localList, remoteList, force = false) {
  const localArr = deduplicateAccountList(Array.isArray(localList) ? localList : []);
  const remoteArr = deduplicateAccountList(Array.isArray(remoteList) ? remoteList : []);

  if (localArr.length === 0) return [...remoteArr];
  if (remoteArr.length === 0) return [...localArr];

  const merged = [];
  const consumedRemote = new Set();

  for (const l of localArr) {
    let cur = l;
    const lKey = getAccountKey(l);
    for (let i = 0; i < remoteArr.length; i++) {
      if (consumedRemote.has(i)) continue;
      const r = remoteArr[i];
      const rKey = getAccountKey(r);
      const exactKeyMatch = Boolean(lKey && rKey && lKey === rKey && areSameAccountRecord(cur, r));
      if (exactKeyMatch || areSameAccountRecord(cur, r)) {
        cur = mergeAccountObjects(cur, r);
        consumedRemote.add(i);
      }
    }
    merged.push(cur);
  }

  for (let i = 0; i < remoteArr.length; i++) {
    if (consumedRemote.has(i)) continue;
    merged.push(remoteArr[i]);
  }

  return deduplicateAccountList(merged);
}

function mergeByKey(localList, remoteList, keyFn, preferRemote = false) {
  const localArr = Array.isArray(localList) ? localList : [];
  const remoteArr = Array.isArray(remoteList) ? remoteList : [];
  if (preferRemote && remoteArr.length > 0) {
    const merged = [...remoteArr];
    const seen = new Set(remoteArr.map(keyFn).filter(Boolean));
    for (const item of localArr) {
      const k = keyFn(item);
      if (!k || !seen.has(k)) {
        if (k) seen.add(k);
        merged.push(item);
      }
    }
    return merged;
  }
  const merged = [...localArr];
  const seen = new Set(localArr.map(keyFn).filter(Boolean));
  for (const item of remoteArr) {
    const k = keyFn(item);
    if (!k || !seen.has(k)) {
      if (k) seen.add(k);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Tải & gộp dữ liệu từ Supabase về máy hiện tại (an toàn, không ghi đè khi đang quét dở)
 */
export async function hydrateLocalFromSupabase(username, options = {}) {
  const u = (username || '').trim().toLowerCase();
  const force = Boolean(options.force);
  if (!u || !(await isSupabaseConfigured())) return { ok: false, skipped: true };

  // Hoàn tất mọi lệnh xóa báo cáo đang chờ trước khi kéo dữ liệu từ Supabase về
  const pendingClearScopes = await flushPendingCloudClears(u);
  const startLedger = await readCloudClearLedger();

  const local = await chrome.storage.local.get([
    ...SYNC_WORKSPACE_KEYS,
    'fbNotificationsOwner',
    'rinMaps',
    'rinFbGroup',
    'dailyScanStats',
    TELEMETRY_LEDGER_KEY,
    'isGroupScanning'
  ]);

  const [wsRows, phoneRows, groupRows] = await Promise.all([
    supabaseFetchWorkspace(u).catch(() => []),
    supabaseFetchScannedPhones(u, null, 1500).catch(() => []),
    supabaseFetchScannedGroups(u, 1500).catch(() => [])
  ]);

  const toSet = {};
  const wsMap = new Map();
  for (const row of wsRows) {
    if (row && row.data_key) wsMap.set(row.data_key, row.payload);
  }

  // 1. Tài khoản Facebook / Fanpage (Gộp đa thiết bị nhưng tôn trọng tombstone các nick đã xóa)
  const localTombstones = local[DELETED_ACCOUNTS_KEY];
  const remoteTombstones = wsMap.get(DELETED_ACCOUNTS_KEY);
  const rawMergedTombstones = mergeDeletedAccountsMap(localTombstones, remoteTombstones);
  const { tombstones: mergedTombstones } = pruneSupersededTombstones(rawMergedTombstones, [
    ...(Array.isArray(local.accounts) ? local.accounts : []),
    ...(Array.isArray(wsMap.get('accounts')) ? wsMap.get('accounts') : [])
  ]);
  if (JSON.stringify(mergedTombstones) !== JSON.stringify(localTombstones || {})) {
    toSet[DELETED_ACCOUNTS_KEY] = mergedTombstones;
  }

  const remoteAccs = wsMap.get('accounts');
  const localAccs = Array.isArray(local.accounts) ? local.accounts : [];
  const filteredLocalAccs = applyAccountDeletionTombstones(localAccs, mergedTombstones);

  if (Array.isArray(remoteAccs)) {
    const filteredRemoteAccs = deduplicateAccountList(applyAccountDeletionTombstones(remoteAccs, mergedTombstones));
    let nextAccounts = null;
    if (filteredLocalAccs.length === 0) {
      nextAccounts = filteredRemoteAccs;
    } else {
      nextAccounts = applyAccountDeletionTombstones(
        mergeAccountLists(filteredLocalAccs, filteredRemoteAccs, force),
        mergedTombstones
      );
    }
    if (
      nextAccounts.length !== localAccs.length ||
      filteredLocalAccs.length !== localAccs.length ||
      JSON.stringify(nextAccounts) !== JSON.stringify(localAccs) ||
      force
    ) {
      toSet.accounts = nextAccounts;
    }
  } else if (filteredLocalAccs.length !== localAccs.length) {
    toSet.accounts = filteredLocalAccs;
  }

  // 2. Danh mục nhóm (gộp theo updatedAt và tôn trọng tombstone danh mục đã xóa)
  const localDeletedCats = local[DELETED_GROUP_CATEGORIES_KEY];
  const remoteDeletedCats = wsMap.get(DELETED_GROUP_CATEGORIES_KEY);
  const remoteCats = wsMap.get('groupCategories');
  const localCats = Array.isArray(local.groupCategories) ? local.groupCategories : [];
  const rawMergedDeletedCats = mergeDeletedKeyTimestampsMap(localDeletedCats, remoteDeletedCats);
  const { tombstones: mergedDeletedCats } = pruneSupersededCategoryTombstones(rawMergedDeletedCats, [
    ...localCats,
    ...(Array.isArray(remoteCats) ? remoteCats : [])
  ]);
  if (JSON.stringify(mergedDeletedCats) !== JSON.stringify(localDeletedCats || {})) {
    toSet[DELETED_GROUP_CATEGORIES_KEY] = mergedDeletedCats;
  }
  if (Array.isArray(remoteCats) || Object.keys(mergedDeletedCats).length > 0) {
    const merged = mergeGroupCategoryLists(localCats, Array.isArray(remoteCats) ? remoteCats : [], mergedDeletedCats, force);
    if (JSON.stringify(merged) !== JSON.stringify(localCats) || force) {
      toSet.groupCategories = merged;
    }
  }

  // 2.5. Danh sách nhóm tài khoản (accountGroupsList) — tôn trọng tombstone + mốc tạo lại nhóm & bảo đảm 'Acc nuôi'/'ACC ĐĂNG NHẬP LẠI'
  const localDeletedAccGroups = local[DELETED_ACCOUNT_GROUPS_KEY];
  const remoteDeletedAccGroups = wsMap.get(DELETED_ACCOUNT_GROUPS_KEY);
  const localAccGroupsUpdatedAt = local[ACCOUNT_GROUPS_UPDATED_AT_KEY];
  const remoteAccGroupsUpdatedAt = wsMap.get(ACCOUNT_GROUPS_UPDATED_AT_KEY);
  const mergedAccGroupsUpdatedAt = mergeDeletedKeyTimestampsMap(localAccGroupsUpdatedAt, remoteAccGroupsUpdatedAt);
  if (JSON.stringify(mergedAccGroupsUpdatedAt) !== JSON.stringify(localAccGroupsUpdatedAt || {})) {
    toSet[ACCOUNT_GROUPS_UPDATED_AT_KEY] = mergedAccGroupsUpdatedAt;
  }
  const rawMergedDeletedAccGroups = mergeDeletedKeyTimestampsMap(localDeletedAccGroups, remoteDeletedAccGroups);
  const { tombstones: mergedDeletedAccGroups } = pruneSupersededKeyTombstones(rawMergedDeletedAccGroups, mergedAccGroupsUpdatedAt);
  if (JSON.stringify(mergedDeletedAccGroups) !== JSON.stringify(localDeletedAccGroups || {})) {
    toSet[DELETED_ACCOUNT_GROUPS_KEY] = mergedDeletedAccGroups;
  }
  const remoteAccountGroups = wsMap.get('accountGroupsList');
  const localAccountGroups = Array.isArray(local.accountGroupsList) ? local.accountGroupsList : [];
  const mergedAccList = toSet.accounts || localAccs;
  const combinedAccGroups = mergeAccountGroupsLists(
    localAccountGroups,
    remoteAccountGroups,
    mergedDeletedAccGroups,
    mergedAccList,
    mergedAccGroupsUpdatedAt
  );
  if (JSON.stringify(combinedAccGroups) !== JSON.stringify(localAccountGroups) || (force && combinedAccGroups.length > 0)) {
    toSet.accountGroupsList = combinedAccGroups;
  }

  // 3. Các key cấu hình / nhật ký đơn lẻ
  const simpleKeys = ['draft', 'scheduledPostJobs', 'dailyPostStats', 'warmupConfig', 'warmupReports', 'rinZalo', 'postedGroupHistory', 'scannedGroupHistory', 'lastSelectedCategory'];
  for (const k of simpleKeys) {
    const simpleScope = SIMPLE_KEY_CLEAR_SCOPE[k];
    if (simpleScope && pendingClearScopes.has(simpleScope)) continue;
    const rv = wsMap.get(k);
    if (rv === undefined || rv === null) continue;
    const lv = local[k];
    const isEmptyLocal = !lv || (Array.isArray(lv) ? lv.length === 0 : (typeof lv === 'object' && Object.keys(lv).length === 0));
    if (isEmptyLocal || force) {
      toSet[k] = rv;
    }
  }

  // 3.5. Thông báo tin nhắn & bình luận Facebook đa nick (fbNotifications) - cách ly & tự động xóa quá 7 ngày
  const localFbNotifsRaw = Array.isArray(local.fbNotifications) ? local.fbNotifications : [];
  const storedNotifOwner = normalizeNotificationOwner(local.fbNotificationsOwner);
  const canAdoptLegacyUnowned = !storedNotifOwner || storedNotifOwner === u;
  const scopedLocalFbNotifs = filterNotificationsByViewerAccess(
    localFbNotifsRaw,
    { username: u, role: 'member' },
    { allowUnownedLegacy: canAdoptLegacyUnowned }
  ).map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || u }));

  const remoteFbNotifsRaw = wsMap.get('fbNotifications');
  const taggedRemoteFbNotifs = Array.isArray(remoteFbNotifsRaw)
    ? remoteFbNotifsRaw
      .filter(x => x && typeof x === 'object')
      .map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || u }))
    : [];

  const { merged: mergedNotifsRaw } = mergeFacebookNotifications(scopedLocalFbNotifs, taggedRemoteFbNotifs);
  const { list: cleanedNotifs, prunedCount: expiredNotifCount, expiredTombstonesRemoved } = pruneExpiredNotifications(mergedNotifsRaw, Date.now());
  if (
    taggedRemoteFbNotifs.length > 0 ||
    scopedLocalFbNotifs.length !== localFbNotifsRaw.length ||
    storedNotifOwner !== u ||
    expiredNotifCount > 0 ||
    expiredTombstonesRemoved > 0
  ) {
    if (JSON.stringify(cleanedNotifs) !== JSON.stringify(localFbNotifsRaw)) {
      toSet.fbNotifications = cleanedNotifs;
    }
    if (storedNotifOwner !== u) {
      toSet.fbNotificationsOwner = u;
    }
    if (expiredNotifCount > 0) {
      supabaseUpsertWorkspaceKeys(u, { fbNotifications: cleanedNotifs }).catch(() => { });
    }
  }

  // 4. Danh sách nhóm quét tạm (`lastScannedGroups`) — chỉ gộp khi không đang quét và không đang chờ xóa
  if (!local.isGroupScanning && !pendingClearScopes.has('scanned_groups')) {
    const remoteScanGroups = Array.isArray(wsMap.get('lastScannedGroups')) ? wsMap.get('lastScannedGroups') : [];
    const tableScanGroups = groupRows
      .filter(g => !g.in_saved_category)
      .map(g => ({
        url: g.group_url,
        name: g.group_name,
        privacy: g.privacy === 'public' ? 'Công khai' : (g.privacy === 'private' ? 'Riêng tư' : 'Chưa rõ'),
        members: g.members_text || (g.members_count ? String(g.members_count) : ''),
        memberCount: g.members_count || 0,
        approvalStatus: g.approval_status || 'uninspected',
        keyword: g.keyword || ''
      }));
    const combinedRemoteGroups = mergeByKey(remoteScanGroups, tableScanGroups, g => extractGroupIdFromUrl(g?.url || g?.id), false);
    if (combinedRemoteGroups.length > 0) {
      const localScanned = Array.isArray(local.lastScannedGroups) ? local.lastScannedGroups : [];
      const merged = mergeByKey(localScanned, combinedRemoteGroups, g => extractGroupIdFromUrl(g?.url || g?.id), force);
      if (merged.length > localScanned.length || force) toSet.lastScannedGroups = merged;
    }
  }

  // 5. SĐT Google Maps (`rinMaps.rows`) + Tiến trình quét Google Maps (`rinMapsJob`)
  if (!local.rinMaps?.isScanning && !pendingClearScopes.has('maps')) {
    const remoteMapsSnap = wsMap.get('rinMapsJob');
    const localMapsSnap = local.rinMapsJob;
    const localMapsClearedAt = Math.max(Number(local.rinMaps?.lastClearedAt || 0), Number(localMapsSnap?.lastClearedAt || 0));
    const remoteMapsJob = remoteMapsSnap?.job;
    const remoteJobClearedBefore = localMapsClearedAt > 0 && Number(remoteMapsJob?.updatedAt || remoteMapsSnap?.updatedAt || 0) <= localMapsClearedAt;
    const chosenMapsJob = pickBestMapsJob(
      pickBestMapsJob(local.rinMaps?.job, localMapsSnap?.job),
      remoteJobClearedBefore ? null : remoteMapsJob
    );

    if (chosenMapsJob) {
      const mergedSettings = local.rinMaps?.settings || localMapsSnap?.settings || remoteMapsSnap?.settings || null;
      const nextSnap = extractMapsJobSnapshot({
        job: chosenMapsJob,
        settings: mergedSettings,
        lastClearedAt: localMapsClearedAt,
        updatedAt: chosenMapsJob.updatedAt || Date.now()
      });
      if (JSON.stringify(nextSnap.job) !== JSON.stringify(localMapsSnap?.job || null)) {
        toSet.rinMapsJob = nextSnap;
      }
    }

    const remoteMaps = phoneRows.filter(p => p.source === 'maps').map(p => ({
      name: p.name || '',
      phone: p.phone || '',
      address: p.address_or_snippet || '',
      query: p.category_or_query || '',
      url: p.source_url || '',
      website: ''
    }));
    const curState = local.rinMaps && typeof local.rinMaps === 'object' ? { ...local.rinMaps } : { job: null, isScanning: false, rows: [], seenKeys: {} };
    const curRows = Array.isArray(curState.rows) ? curState.rows : [];
    const seen = { ...(curState.seenKeys || {}) };
    let mergedRows = curRows;
    if (remoteMaps.length > 0) {
      mergedRows = mergeByKey(curRows, remoteMaps, r => String(r?.phone || '').replace(/[^\d+]/g, '') || r?.url || r?.name, force);
      for (const mr of mergedRows) {
        const mk = String(mr?.phone || '').replace(/[^\d+]/g, '') || mr?.url || mr?.name;
        if (mk) seen[mk] = true;
      }
    }
    const jobRecovered = Boolean(chosenMapsJob && (!isValidMapsJob(curState.job) || JSON.stringify(chosenMapsJob) !== JSON.stringify(curState.job)));
    if ((remoteMaps.length > 0 && (mergedRows.length > curRows.length || force)) || jobRecovered) {
      toSet.rinMaps = {
        ...curState,
        job: chosenMapsJob || curState.job || null,
        settings: curState.settings || localMapsSnap?.settings || remoteMapsSnap?.settings || null,
        rows: mergedRows,
        seenKeys: seen
      };
    }
  }

  // 6. SĐT Facebook Group (`rinFbGroup.rows`)
  if (!local.rinFbGroup?.isScanning && !pendingClearScopes.has('fb_group')) {
    const remoteFb = phoneRows.filter(p => p.source === 'fb_group').map((p, idx) => ({
      id: `fg_sb_${p.id || idx}`,
      phone: p.phone || '',
      rawPhone: p.phone || '',
      name: p.name || 'Thành viên nhóm',
      source: p.category_or_query || 'Bài viết',
      context: p.address_or_snippet || '',
      postUrl: p.source_url || '',
      groupName: p.group_name || 'Nhóm Facebook',
      groupUrl: p.source_url || '',
      category: p.phone_category || 'current',
      at: p.scanned_at ? new Date(p.scanned_at).toLocaleString('vi-VN') : ''
    }));
    if (remoteFb.length > 0) {
      const curGroupState = local.rinFbGroup && typeof local.rinFbGroup === 'object' ? { ...local.rinFbGroup } : { job: null, isScanning: false, rows: [], seenKeys: {} };
      const curRows = Array.isArray(curGroupState.rows) ? curGroupState.rows : [];
      const seen = { ...(curGroupState.seenKeys || {}) };
      const mergedRows = mergeByKey(curRows, remoteFb, r => String(r?.phone || '').replace(/[^\d+]/g, '') || r?.id, force);
      for (const mr of mergedRows) {
        const fk = String(mr?.phone || '').replace(/[^\d+]/g, '') || mr?.id;
        if (fk) seen[fk] = true;
      }
      if (mergedRows.length > curRows.length || force) {
        toSet.rinFbGroup = { ...curGroupState, rows: mergedRows, seenKeys: seen };
      }
    }
  }

  // Chốt chống xung đột đa tab: nếu người dùng vừa bấm Xóa dữ liệu ở tab khác trong lúc đang tải Supabase, bỏ qua ghi đè key đó
  const endLedger = await readCloudClearLedger();
  for (const [scope, spec] of Object.entries(CLOUD_CLEAR_SPECS)) {
    if (toSet[spec.localKey] !== undefined && didScopeClearAdvance(startLedger, endLedger, scope)) {
      delete toSet[spec.localKey];
    }
  }

  // Bảo vệ telemetry: neo sổ cái cục bộ theo dữ liệu TRƯỚC KHI gộp từ Cloud để không đếm trùng số liệu từ máy khác kéo về
  const todayVn = getVietnamDateStr();
  if ((!local[TELEMETRY_LEDGER_KEY] || local[TELEMETRY_LEDGER_KEY].date !== todayVn) &&
    (toSet.dailyPostStats !== undefined || toSet.rinMaps !== undefined || toSet.rinFbGroup !== undefined)) {
    const prePosts = sumTodayPostsFromMap(local.dailyPostStats, todayVn);
    const ds = local.dailyScanStats;
    const preGroups = Math.max(
      (ds && ds.date === todayVn) ? (Number(ds.groupScans) || 0) : 0,
      countTodayRowsFromStore(local.rinFbGroup?.rows, todayVn, 'fg')
    );
    const preMaps = Math.max(
      (ds && ds.date === todayVn) ? (Number(ds.mapsScans) || 0) : 0,
      countTodayRowsFromStore(local.rinMaps?.rows, todayVn, 'mp')
    );
    toSet[TELEMETRY_LEDGER_KEY] = createFreshTelemetryLedger(todayVn, {
      baselinePosts: prePosts,
      baselineGroups: preGroups,
      baselineMaps: preMaps
    });
  }

  const updatedKeys = Object.keys(toSet);
  if (updatedKeys.length > 0) {
    await chrome.storage.local.set(toSet);
  }
  return {
    ok: true,
    updatedKeys,
    counts: {
      workspaces: wsRows.length,
      phones: phoneRows.length,
      groups: groupRows.length
    }
  };
}

// ════════════════════════════════════════════════════════════════════════════════
// KHO NỘI DUNG DÙNG CHUNG (SHARED CLOUD CONTENT LIBRARY) & BỘ GIẢI MÃ SPIN-TAX
// Hỗ trợ nuôi tài khoản đăng bài lên Trang cá nhân (Timeline), tự động cập nhật từ Cloud
// ════════════════════════════════════════════════════════════════════════════════

/**
 * Bộ giải mã cú pháp Spin-tax {tùy chọn 1|tùy chọn 2|tùy chọn 3}
 * Hỗ trợ cả Spin-tax lồng nhau, trả về chuỗi văn bản ngẫu nhiên duy nhất cho mỗi bài đăng
 */
export function resolveSpintax(text) {
  if (!text || typeof text !== 'string') return '';
  let str = text;
  const spinRegex = /\{([^{}]+)\}/g;
  let maxLoops = 25;
  while (spinRegex.test(str) && maxLoops-- > 0) {
    str = str.replace(spinRegex, (_, choices) => {
      const parts = choices.split('|');
      const pick = parts[Math.floor(Math.random() * parts.length)];
      return pick !== undefined ? pick : '';
    });
  }
  return str.trim();
}

/**
 * Kho nội dung mẫu mặc định chất lượng cao (30 mẫu bài viết tiếng Việt đa dạng thể loại)
 * Tích hợp sẵn Spin-tax phong phú, chống trùng lặp tuyệt đối khi đăng bài cá nhân
 */
export const DEFAULT_SHARED_CONTENT_LIBRARY = [];

/**
 * Tải Kho nội dung dùng chung từ Cloud Supabase hoặc fallback bộ đệm
 * Đồng bộ toàn bộ danh mục bài viết cho tất cả khách hàng
 */
export async function fetchSharedContentLibrary(options = {}) {
  const force = Boolean(options?.force);
  const META_KEY = 'ntd_shared_content_library_meta';
  try {
    let localLib = [];
    let localMeta = null;
    try {
      const resLocal = await chrome.storage.local.get(['ntd_shared_content_library', META_KEY]);
      if (Array.isArray(resLocal.ntd_shared_content_library)) {
        localLib = resLocal.ntd_shared_content_library;
      }
      if (resLocal[META_KEY] && typeof resLocal[META_KEY] === 'object') {
        localMeta = resLocal[META_KEY];
      }
    } catch (_) { }

    // 1. Kiểm tra metadata nhẹ (updated_at, item_count) trước để tránh kéo payload ~3MB lặp lại
    try {
      if (!force && localLib.length > 0 && localMeta?.updated_at) {
        const metaRows = await supabaseRequest(
          `ntd_workspaces?data_key=eq.shared_content_library&select=updated_at,item_count&order=updated_at.desc&limit=1`,
          { timeout: 6000 }
        );
        const cloudMeta = Array.isArray(metaRows) ? metaRows[0] : null;
        if (
          cloudMeta &&
          cloudMeta.updated_at === localMeta.updated_at &&
          Number(cloudMeta.item_count) === localLib.length
        ) {
          return localLib;
        }
      }

      const res = await supabaseRequest(`ntd_workspaces?data_key=eq.shared_content_library&select=payload,updated_at,item_count&order=updated_at.desc&limit=1`);
      if (Array.isArray(res) && res.length > 0 && Array.isArray(res[0]?.payload)) {
        const cloudLib = res[0].payload;
        await chrome.storage.local.set({
          ntd_shared_content_library: cloudLib,
          [META_KEY]: {
            updated_at: res[0].updated_at || new Date().toISOString(),
            item_count: cloudLib.length
          }
        });
        return cloudLib;
      }
    } catch (netErr) {
      console.warn('[Supabase] Không thể kết nối Cloud để tải Kho nội dung, dùng bộ đệm:', netErr.message);
    }

    return localLib;
  } catch (err) {
    console.error('[Supabase] Lỗi fetchSharedContentLibrary:', err);
    return [];
  }
}

/**
 * Đẩy Kho nội dung dùng chung lên Cloud Supabase để chia sẻ cho TOÀN BỘ KHÁCH HÀNG
 * Hỗ trợ Smart Merge: Khách hàng nào thêm bài cũng sẽ được gộp tự động lên Cloud,
 * không làm mất bài viết của khách hàng khác hay của Admin.
 */
export async function pushSharedContentLibrary(library, options = {}) {
  const localLib = Array.isArray(library) ? library : [];
  const mode = options.mode || 'merge'; // 'merge' | 'overwrite' | 'delete'
  const deletedId = options.deletedId || null;

  let finalLib = [];

  if (mode === 'overwrite') {
    // Chỉ dùng khi cố ý ghi đè hoặc xóa sạch toàn bộ kho bài
    finalLib = localLib;
  } else {
    // 1. Tải bản mới nhất từ Cloud Supabase về trước để merge
    let cloudLib = [];
    try {
      const res = await supabaseRequest(`ntd_workspaces?data_key=eq.shared_content_library&select=*`);
      if (Array.isArray(res) && res.length > 0 && Array.isArray(res[0]?.payload)) {
        cloudLib = res[0].payload;
      }
    } catch (e) {
      console.warn('[Supabase] Không thể fetch cloud trước khi merge, dùng local:', e?.message || e);
    }

    // 2. Gộp danh sách thông minh theo Map (id làm khóa)
    const postMap = new Map();

    // Nạp các bài từ Cloud trước
    cloudLib.forEach(item => {
      if (item && item.id) {
        postMap.set(item.id, item);
      }
    });

    // Nạp các bài từ Local (ưu tiên bản có updatedAt mới hơn)
    localLib.forEach(item => {
      if (item && item.id) {
        if (postMap.has(item.id)) {
          const existing = postMap.get(item.id);
          if ((item.updatedAt || 0) >= (existing.updatedAt || 0)) {
            postMap.set(item.id, item);
          }
        } else {
          postMap.set(item.id, item);
        }
      }
    });

    // Nếu có yêu cầu xóa 1 id cụ thể
    if (deletedId) {
      postMap.delete(deletedId);
    }

    finalLib = Array.from(postMap.values());
    // Sắp xếp bài viết mới nhất lên trước
    finalLib.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    // Khử trùng lặp nội dung khi gộp bài viết lên Cloud
    const seenContent = new Set();
    const uniqueList = [];
    for (const item of finalLib) {
      if (!item || !item.content) continue;
      const key = String(item.content).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').trim();
      if (key && key.length >= 10) {
        if (seenContent.has(key)) continue;
        seenContent.add(key);
      }
      uniqueList.push(item);
    }
    finalLib = uniqueList;
  }

  // 3. Lưu bản hoàn chỉnh vào bộ nhớ máy người dùng
  const updatedIso = new Date().toISOString();
  await chrome.storage.local.set({
    ntd_shared_content_library: finalLib,
    ntd_shared_content_library_meta: { updated_at: updatedIso, item_count: finalLib.length }
  });

  // 4. Đẩy lên Supabase ntd_workspaces để toàn bộ khách hàng đều thấy
  try {
    const row = {
      owner_username: 'shared_system',
      data_key: 'shared_content_library',
      payload: finalLib,
      item_count: finalLib.length,
      updated_at: updatedIso
    };

    await upsertBatches('ntd_workspaces', 'owner_username,data_key', [row], r => `${r.owner_username}|${r.data_key}`, 10);
    return {
      ok: true,
      count: finalLib.length,
      library: finalLib,
      message: `Đã đồng bộ thành công ${finalLib.length} bài viết (kèm hình ảnh) lên Cloud cho toàn bộ khách hàng.`
    };
  } catch (err) {
    console.error('[Supabase] Lỗi pushSharedContentLibrary:', err);
    return { ok: false, error: err.message, localOnly: true, count: finalLib.length, library: finalLib };
  }
}

// ─── MODULE DANH BẠ: XÁC NHẬN NGƯỜI NHẬN DATA (ATOMIC FIRST-COME LOCK) ─────────

export const CONTACT_CLAIM_OWNER = '__global_contact_claim__';

export function buildContactClaimDataKey(contactKey) {
  const clean = String(contactKey || '').trim().replace(/\s+/g, '_').slice(0, 140);
  return clean ? `claim_${clean}` : '';
}

export async function supabaseListContactClaims() {
  if (!(await isSupabaseConfigured())) return {};
  try {
    const rows = await supabaseFetchAllPaged(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_CLAIM_OWNER)}&select=data_key,payload,updated_at&order=updated_at.desc`,
      { pageSize: 1000, maxPages: 15, timeout: 10000 }
    );
    const map = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const p = row?.payload;
        if (!p || typeof p !== 'object') continue;
        const cKey = String(p.contactKey || String(row.data_key || '').replace(/^claim_/, '')).trim();
        if (cKey && p.claimedBy) {
          map[cKey] = {
            contactKey: cKey,
            claimedBy: String(p.claimedBy),
            claimedAt: p.claimedAt || row.updated_at || new Date().toISOString(),
            phone: String(p.phone || ''),
            name: String(p.name || '')
          };
        }
      }
    }
    return map;
  } catch (err) {
    console.warn('[Supabase] Lỗi tải danh sách người nhận data:', err?.message || err);
    return {};
  }
}

export async function supabaseClaimContact({ contactKey, claimedBy, phone = '', name = '' }) {
  const dataKey = buildContactClaimDataKey(contactKey);
  const claimant = String(claimedBy || '').trim();
  if (!dataKey || !claimant) {
    throw new Error('Thiếu mã liên hệ hoặc tên người nhận data.');
  }
  if (!(await isSupabaseConfigured())) {
    throw new Error('Chưa kết nối cơ sở dữ liệu Supabase để khóa người nhận data.');
  }

  const nowIso = new Date().toISOString();
  const claimPayload = {
    contactKey: String(contactKey),
    claimedBy: claimant,
    claimedAt: nowIso,
    phone: String(phone || ''),
    name: String(name || '')
  };

  try {
    await supabaseRequest('ntd_workspaces', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        owner_username: CONTACT_CLAIM_OWNER,
        data_key: dataKey,
        payload: claimPayload,
        item_count: 1,
        updated_at: nowIso
      })
    });
    return { ok: true, claim: claimPayload };
  } catch (err) {
    const isConflict = err?.status === 409 || String(err?.code || '') === '23505' || /duplicate/i.test(String(err?.message || ''));
    if (isConflict) {
      const existingRows = await supabaseRequest(
        `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_CLAIM_OWNER)}&data_key=eq.${encodeURIComponent(dataKey)}&select=payload,updated_at&limit=1`
      ).catch(() => []);
      const existing = Array.isArray(existingRows) && existingRows[0]?.payload ? existingRows[0].payload : null;
      return {
        ok: false,
        alreadyClaimed: true,
        claim: existing || { contactKey: String(contactKey), claimedBy: 'Người khác', claimedAt: nowIso }
      };
    }
    throw err;
  }
}

export async function supabaseReleaseContactClaim(contactKey) {
  const dataKey = buildContactClaimDataKey(contactKey);
  if (!dataKey || !(await isSupabaseConfigured())) return { ok: false };
  await supabaseRequest(
    `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_CLAIM_OWNER)}&data_key=eq.${encodeURIComponent(dataKey)}`,
    { method: 'DELETE' }
  );
  return { ok: true };
}

// ─── MODULE DANH BẠ: ĐỒNG BỘ XÓA DATA (SOFT DELETE TOMBSTONE + SHEET SYNC) ────

export const CONTACTS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyG2K8QoUu_ONzVLzC4yE3skKBH7WluDsuh6joJDLiLYKBnBqWlRapgmB67yzadk0ARFQ/exec';
export const CONTACT_DELETE_OWNER = '__global_contact_deleted__';

export function buildContactDeleteDataKey(contactKey) {
  const clean = String(contactKey || '').trim().replace(/\s+/g, '_').slice(0, 140);
  return clean ? `del_${clean}` : '';
}

export async function supabaseListDeletedContacts() {
  if (!(await isSupabaseConfigured())) return {};
  try {
    const rows = await supabaseFetchAllPaged(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_DELETE_OWNER)}&select=data_key,payload,updated_at&order=updated_at.desc`,
      { pageSize: 1000, maxPages: 15, timeout: 10000 }
    );
    const map = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const p = row?.payload;
        const cKey = String(p?.contactKey || String(row?.data_key || '').replace(/^del_/, '')).trim();
        if (cKey) {
          map[cKey] = {
            contactKey: cKey,
            deletedBy: String(p?.deletedBy || ''),
            deletedAt: p?.deletedAt || row?.updated_at || new Date().toISOString()
          };
        }
      }
    }
    return map;
  } catch (err) {
    console.warn('[Supabase] Lỗi tải danh sách data đã xóa:', err?.message || err);
    return {};
  }
}

export async function supabaseDeleteContactRecord({ contactKey, deletedBy, phone = '', name = '' }) {
  const dataKey = buildContactDeleteDataKey(contactKey);
  const actor = String(deletedBy || '').trim();
  if (!dataKey || !actor) {
    throw new Error('Thiếu mã liên hệ hoặc tên tài khoản thực hiện xóa.');
  }
  if (!(await isSupabaseConfigured())) {
    throw new Error('Chưa kết nối cơ sở dữ liệu Supabase để xóa data.');
  }

  const nowIso = new Date().toISOString();
  const payload = {
    contactKey: String(contactKey),
    deletedBy: actor,
    deletedAt: nowIso,
    phone: String(phone || ''),
    name: String(name || '')
  };

  await supabaseRequest(`ntd_workspaces?on_conflict=${encodeURIComponent('owner_username,data_key')}`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      owner_username: CONTACT_DELETE_OWNER,
      data_key: dataKey,
      payload,
      item_count: 1,
      updated_at: nowIso
    })
  });

  // Dọn khóa nhận data cũ nếu có
  await supabaseReleaseContactClaim(contactKey).catch(() => { });
  const editKey = buildContactEditDataKey(contactKey);
  if (editKey) {
    await supabaseRequest(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_EDIT_OWNER)}&data_key=eq.${encodeURIComponent(editKey)}`,
      { method: 'DELETE' }
    ).catch(() => { });
  }
  const shareKey = buildContactShareDataKey(contactKey);
  if (shareKey) {
    await supabaseRequest(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_SHARE_OWNER)}&data_key=eq.${encodeURIComponent(shareKey)}`,
      { method: 'DELETE' }
    ).catch(() => { });
  }
  return { ok: true, deleted: payload };
}

// ─── MODULE DANH BẠ: ĐỒNG BỘ CHỈNH SỬA DATA & CẬP NHẬT TÌNH TRẠNG ────────────

export const CONTACT_EDIT_OWNER = '__global_contact_edit__';

export function buildContactEditDataKey(contactKey) {
  const clean = String(contactKey || '').trim().replace(/\s+/g, '_').slice(0, 140);
  return clean ? `edit_${clean}` : '';
}

export async function supabaseListContactEdits() {
  if (!(await isSupabaseConfigured())) return {};
  try {
    const rows = await supabaseFetchAllPaged(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_EDIT_OWNER)}&select=data_key,payload,updated_at&order=updated_at.desc`,
      { pageSize: 1000, maxPages: 15, timeout: 10000 }
    );
    const map = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const p = row?.payload;
        if (!p || typeof p !== 'object') continue;
        const cKey = String(p.contactKey || String(row?.data_key || '').replace(/^edit_/, '')).trim();
        if (cKey) {
          map[cKey] = {
            contactKey: cKey,
            name: String(p.name || ''),
            phone: String(p.phone || ''),
            address: String(p.address || ''),
            fanpage: String(p.fanpage || ''),
            note: String(p.note || ''),
            leadStatus: String(p.leadStatus || ''),
            editedBy: String(p.editedBy || ''),
            editedAt: p.editedAt || row?.updated_at || new Date().toISOString()
          };
        }
      }
    }
    return map;
  } catch (err) {
    console.warn('[Supabase] Lỗi tải danh sách chỉnh sửa data:', err?.message || err);
    return {};
  }
}

export async function supabaseSaveContactEdit({
  contactKey,
  editedBy,
  name = '',
  phone = '',
  address = '',
  fanpage = '',
  note = '',
  leadStatus = ''
}) {
  const dataKey = buildContactEditDataKey(contactKey);
  const actor = String(editedBy || '').trim();
  if (!dataKey || !actor) {
    throw new Error('Thiếu mã liên hệ hoặc tên tài khoản chỉnh sửa.');
  }
  if (!(await isSupabaseConfigured())) {
    throw new Error('Chưa kết nối cơ sở dữ liệu Supabase để lưu chỉnh sửa.');
  }

  const nowIso = new Date().toISOString();
  const payload = {
    contactKey: String(contactKey),
    name: String(name || '').trim(),
    phone: String(phone || '').trim(),
    address: String(address || '').trim(),
    fanpage: String(fanpage || '').trim(),
    note: String(note || '').trim(),
    leadStatus: String(leadStatus || '').trim(),
    editedBy: actor,
    editedAt: nowIso
  };

  await supabaseRequest(`ntd_workspaces?on_conflict=${encodeURIComponent('owner_username,data_key')}`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      owner_username: CONTACT_EDIT_OWNER,
      data_key: dataKey,
      payload,
      item_count: 1,
      updated_at: nowIso
    })
  });

  return { ok: true, edit: payload };
}

// ─── MODULE DANH BẠ: CHIA SẺ DATA KHÁCH CHO TÀI KHOẢN KHÁC ─────────────────

export const CONTACT_SHARE_OWNER = '__global_contact_share__';

export function buildContactShareDataKey(contactKey) {
  const clean = String(contactKey || '').trim().replace(/\s+/g, '_').slice(0, 140);
  return clean ? `share_${clean}` : '';
}

export async function supabaseListShareableWebappUsers() {
  if (!(await isSupabaseConfigured())) return [];
  try {
    const rows = await supabaseRequest('ntd_users?select=username,role,status,note&order=username.asc');
    if (!Array.isArray(rows)) return [];
    return rows
      .filter(u => {
        const uname = String(u?.username || '').trim();
        const st = String(u?.status || 'active').trim().toLowerCase();
        return Boolean(uname) && st !== 'locked' && st !== 'khoa';
      })
      .map(u => ({
        username: String(u.username || '').trim(),
        role: normalizeSupabaseRole(u.role, u.note),
        note: stripRoleNoteTag(u.note || '')
      }));
  } catch (err) {
    console.warn('[Supabase] Lỗi tải danh sách tài khoản webapp để chia sẻ:', err?.message || err);
    return [];
  }
}

export async function supabaseListContactShares() {
  if (!(await isSupabaseConfigured())) return {};
  try {
    const rows = await supabaseFetchAllPaged(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_SHARE_OWNER)}&select=data_key,payload,updated_at&order=updated_at.desc`,
      { pageSize: 1000, maxPages: 15, timeout: 10000 }
    );
    const map = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const p = row?.payload;
        if (!p || typeof p !== 'object') continue;
        const cKey = String(p.contactKey || String(row?.data_key || '').replace(/^share_/, '')).trim();
        const rawList = Array.isArray(p.sharedWith) ? p.sharedWith : (p.sharedTo ? [p.sharedTo] : []);
        const sharedWith = Array.from(new Set(rawList.map(u => String(u || '').trim()).filter(Boolean)));
        if (cKey && sharedWith.length > 0) {
          map[cKey] = {
            contactKey: cKey,
            sharedWith,
            sharedBy: String(p.sharedBy || ''),
            sharedAt: p.sharedAt || row?.updated_at || new Date().toISOString(),
            phone: String(p.phone || ''),
            name: String(p.name || '')
          };
        }
      }
    }
    return map;
  } catch (err) {
    console.warn('[Supabase] Lỗi tải danh sách data đã chia sẻ:', err?.message || err);
    return {};
  }
}

export async function supabaseSaveContactShare({
  contactKey,
  sharedWith = [],
  sharedBy = '',
  phone = '',
  name = ''
}) {
  const dataKey = buildContactShareDataKey(contactKey);
  const actor = String(sharedBy || '').trim();
  const recipients = Array.from(new Set(
    (Array.isArray(sharedWith) ? sharedWith : [sharedWith])
      .map(u => String(u || '').trim())
      .filter(Boolean)
  ));
  if (!dataKey || !actor) {
    throw new Error('Thiếu mã liên hệ hoặc tên tài khoản chia sẻ.');
  }
  if (!(await isSupabaseConfigured())) {
    throw new Error('Chưa kết nối cơ sở dữ liệu Supabase để lưu chia sẻ data.');
  }

  if (recipients.length === 0) {
    await supabaseRequest(
      `ntd_workspaces?owner_username=eq.${encodeURIComponent(CONTACT_SHARE_OWNER)}&data_key=eq.${encodeURIComponent(dataKey)}`,
      { method: 'DELETE' }
    );
    return { ok: true, share: null };
  }

  const nowIso = new Date().toISOString();
  const payload = {
    contactKey: String(contactKey),
    sharedWith: recipients,
    sharedBy: actor,
    sharedAt: nowIso,
    phone: String(phone || ''),
    name: String(name || '')
  };

  await supabaseRequest(`ntd_workspaces?on_conflict=${encodeURIComponent('owner_username,data_key')}`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      owner_username: CONTACT_SHARE_OWNER,
      data_key: dataKey,
      payload,
      item_count: recipients.length,
      updated_at: nowIso
    })
  });

  return { ok: true, share: payload };
}

// ─── MODULE REMOTE CONTROL: DEVICES, REMOTE TASKS & TASK LOGS ─────────────────

/**
 * Đăng ký hoặc cập nhật thiết bị (máy tính chạy Chrome Extension) vào bảng ntd_devices
 */
export async function supabaseRegisterDevice({
  deviceId,
  ownerUsername,
  deviceName = 'Máy tính NTD',
  extVersion = '1.0.0',
  capabilities = ['post_campaign', 'warmup', 'scan_groups', 'scan_maps'],
  systemInfo = {}
}) {
  if (!deviceId || !ownerUsername) {
    throw new Error('deviceId và ownerUsername là bắt buộc để đăng ký thiết bị.');
  }

  const cleanDid = String(deviceId).trim().toLowerCase();
  const cleanOwner = String(ownerUsername).trim().toLowerCase();
  const now = new Date().toISOString();

  const deviceData = {
    id: cleanDid,
    owner_username: cleanOwner,
    device_name: String(deviceName || 'Máy tính NTD').trim(),
    ext_version: String(extVersion || '1.0.0').trim(),
    status: 'idle',
    last_heartbeat: now,
    capabilities: Array.isArray(capabilities) ? capabilities : ['post_campaign', 'warmup', 'scan_groups', 'scan_maps'],
    system_info: typeof systemInfo === 'object' && systemInfo !== null ? systemInfo : {},
    updated_at: now
  };

  try {
    const res = await supabaseRequest(`ntd_devices`, {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(deviceData)
    });
    return Array.isArray(res) ? res[0] : (res || deviceData);
  } catch (err) {
    console.warn('[Supabase] Thử fallback PATCH thiết bị:', err.message);
    try {
      await supabaseRequest(`ntd_devices?id=eq.${encodeURIComponent(cleanDid)}`, {
        method: 'PATCH',
        body: JSON.stringify(deviceData)
      });
      return deviceData;
    } catch (patchErr) {
      console.error('[Supabase] Không thể đăng ký thiết bị:', patchErr);
      throw patchErr;
    }
  }
}

/**
 * Gửi nhịp tim (Heartbeat) định kỳ từ Chrome Extension
 */
export async function supabaseSendHeartbeat(deviceId, status = 'idle', currentTaskId = null) {
  if (!deviceId) return;
  const cleanDid = String(deviceId).trim().toLowerCase();
  const payload = {
    status: status || 'idle',
    last_heartbeat: new Date().toISOString(),
    current_task_id: currentTaskId || null,
    updated_at: new Date().toISOString()
  };

  try {
    await supabaseRequest(`ntd_devices?id=eq.${encodeURIComponent(cleanDid)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.warn('[Supabase] Lỗi gửi heartbeat:', err.message);
  }
}

/**
 * Lấy danh sách thiết bị của một người dùng, tự động tính trạng thái Online/Offline
 * Nếu last_heartbeat > 60 giây -> coi như offline
 */
export async function supabaseListDevices(ownerUsername) {
  if (!ownerUsername) return [];
  const cleanOwner = String(ownerUsername).trim().toLowerCase();
  const altOwner = cleanOwner.startsWith('dng_') ? cleanOwner.slice(4) : ('dng_' + cleanOwner);
  const owners = Array.from(new Set([cleanOwner, altOwner].filter(Boolean)));
  const ownerFilter = owners.length > 1
    ? `owner_username=in.(${owners.map(o => `"${o.replace(/"/g, '')}"`).join(',')})`
    : `owner_username=eq.${encodeURIComponent(cleanOwner)}`;
  try {
    const list = await supabaseRequest(`ntd_devices?${ownerFilter}&order=last_heartbeat.desc`);
    if (!Array.isArray(list)) return [];

    const now = Date.now();
    return list.map(dev => {
      const hbTime = dev.last_heartbeat ? new Date(dev.last_heartbeat).getTime() : 0;
      const diffSec = Math.round((now - hbTime) / 1000);
      const isOnline = diffSec <= 80; // Dưới 80 giây là Online
      return {
        ...dev,
        isOnline,
        computedStatus: isOnline ? (dev.status === 'running' ? 'running' : 'idle') : 'offline',
        secondsSinceHeartbeat: diffSec
      };
    });
  } catch (err) {
    console.warn('[Supabase] Lỗi lấy danh sách thiết bị:', err.message);
    return [];
  }
}

/**
 * Cập nhật tên hoặc cấu hình thiết bị
 */
export async function supabaseUpdateDevice(deviceId, updates = {}) {
  if (!deviceId) return false;
  const cleanDid = String(deviceId).trim().toLowerCase();
  try {
    await supabaseRequest(`ntd_devices?id=eq.${encodeURIComponent(cleanDid)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({ ...updates, updated_at: new Date().toISOString() })
    });
    return true;
  } catch (err) {
    console.warn('[Supabase] Lỗi cập nhật thiết bị:', err.message);
    return false;
  }
}

/**
 * Tạo một tác vụ điều khiển từ xa (Remote Task) mới
 */
export async function supabaseCreateRemoteTask({
  ownerUsername,
  deviceId = 'auto',
  taskType,
  payload = {},
  scheduledAt = null
}) {
  if (!ownerUsername || !taskType) {
    throw new Error('ownerUsername và taskType là bắt buộc để tạo remote task.');
  }

  const cleanOwner = String(ownerUsername).trim().toLowerCase();
  const cleanDid = String(deviceId || 'auto').trim().toLowerCase();
  const now = new Date().toISOString();

  const taskRow = {
    owner_username: cleanOwner,
    device_id: cleanDid,
    task_type: String(taskType).trim(),
    payload: typeof payload === 'object' && payload !== null ? payload : {},
    scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : now,
    status: 'pending',
    progress: {
      current: 0,
      total: 0,
      percent: 0,
      status_text: 'Đang chờ máy tính tiếp nhận...'
    },
    created_at: now,
    updated_at: now
  };

  const res = await supabaseRequest(`ntd_remote_tasks`, {
    method: 'POST',
    headers: { 'Prefer': 'return=representation' },
    body: JSON.stringify(taskRow)
  });

  return Array.isArray(res) ? res[0] : res;
}

/**
 * Tiếp nhận tác vụ nguyên tử (Atomic Claim) qua RPC PostgreSQL
 */
export async function supabaseClaimRemoteTask(deviceId, taskId = null, ownerUsername = null) {
  if (!deviceId) return { ok: false, error: 'Thiếu deviceId' };
  const cleanDid = String(deviceId).trim().toLowerCase();
  const cleanOwner = ownerUsername ? String(ownerUsername).trim().toLowerCase() : null;

  try {
    const res = await supabaseRequest(`rpc/claim_remote_task`, {
      method: 'POST',
      body: JSON.stringify({
        p_device_id: cleanDid,
        p_task_id: taskId || null,
        p_owner_username: cleanOwner
      })
    });
    return res;
  } catch (err) {
    // Fallback: nếu RPC chưa được tạo trong DB, truy vấn trực tiếp
    console.warn('[Supabase] RPC claim_remote_task không khả dụng, sử dụng fallback REST:', err.message);
    try {
      let query = `ntd_remote_tasks?status=eq.pending&order=created_at.asc&limit=1`;
      if (taskId) {
        query = `ntd_remote_tasks?id=eq.${encodeURIComponent(taskId)}&status=eq.pending`;
      } else {
        query += `&or=(device_id.eq.${encodeURIComponent(cleanDid)},device_id.eq.auto,device_id.eq.)`;
        if (cleanOwner) query += `&owner_username=eq.${encodeURIComponent(cleanOwner)}`;
      }
      const pendingTasks = await supabaseRequest(query);
      if (!Array.isArray(pendingTasks) || pendingTasks.length === 0) {
        return { ok: false, message: 'No pending task available' };
      }
      const task = pendingTasks[0];
      const now = new Date().toISOString();
      const updated = await supabaseRequest(`ntd_remote_tasks?id=eq.${encodeURIComponent(task.id)}&status=eq.pending`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=representation' },
        body: JSON.stringify({
          status: 'running',
          device_id: cleanDid,
          started_at: now,
          updated_at: now
        })
      });
      if (Array.isArray(updated) && updated.length > 0) {
        await supabaseSendHeartbeat(cleanDid, 'running', task.id);
        return { ok: true, task: updated[0] };
      }
      return { ok: false, message: 'Task already claimed by another worker' };
    } catch (fallbackErr) {
      return { ok: false, error: fallbackErr.message };
    }
  }
}

/**
 * Lấy chi tiết tác vụ từ xa theo Task ID
 */
export async function supabaseGetRemoteTask(taskId, includePayload = false) {
  if (!taskId) return null;
  const cols = includePayload
    ? '*'
    : 'id,owner_username,device_id,task_type,status,progress,result,error_message,scheduled_at,started_at,finished_at,created_at,updated_at';
  try {
    const res = await supabaseRequest(`ntd_remote_tasks?id=eq.${encodeURIComponent(taskId)}&select=${cols}`);
    return Array.isArray(res) && res.length > 0 ? res[0] : null;
  } catch (_) {
    return null;
  }
}

/**
 * Lấy danh sách tác vụ từ xa của người dùng
 */
export async function supabaseListRemoteTasks(ownerUsername, options = {}) {
  if (!ownerUsername) return [];
  const cleanOwner = String(ownerUsername).trim().toLowerCase();
  const limit = options.limit || 20;
  const cols = options.includePayload
    ? '*'
    : 'id,owner_username,device_id,task_type,status,progress,error_message,scheduled_at,started_at,finished_at,created_at,updated_at';
  let query = `ntd_remote_tasks?owner_username=eq.${encodeURIComponent(cleanOwner)}&select=${cols}&order=created_at.desc&limit=${limit}`;
  if (options.deviceId) {
    query += `&device_id=eq.${encodeURIComponent(options.deviceId)}`;
  }
  if (options.status) {
    query += `&status=eq.${encodeURIComponent(options.status)}`;
  }
  try {
    const res = await supabaseRequest(query);
    return Array.isArray(res) ? res : [];
  } catch (err) {
    console.warn('[Supabase] Lỗi lấy danh sách remote tasks:', err.message);
    return [];
  }
}

/**
 * Cập nhật tiến độ tác vụ
 */
export async function supabaseUpdateTaskProgress(taskId, {
  progress = null,
  status = null,
  result = null,
  errorMessage = null
}) {
  if (!taskId) return false;
  const now = new Date().toISOString();
  const patchData = { updated_at: now };

  if (progress) patchData.progress = progress;
  if (status) {
    patchData.status = status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      patchData.finished_at = now;
    }
  }
  if (result) patchData.result = result;
  if (errorMessage !== null && errorMessage !== undefined) patchData.error_message = errorMessage;

  try {
    await supabaseRequest(`ntd_remote_tasks?id=eq.${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify(patchData)
    });
    return true;
  } catch (err) {
    console.warn('[Supabase] Lỗi cập nhật task progress:', err.message);
    return false;
  }
}

/**
 * Hủy tác vụ từ xa
 */
export async function supabaseCancelRemoteTask(taskId, reason = 'Người dùng hủy từ xa') {
  return await supabaseUpdateTaskProgress(taskId, {
    status: 'cancelled',
    errorMessage: reason
  });
}

/**
 * Gửi lệnh điều khiển tức thì tới thiết bị (Tạm dừng, Tiếp tục, Dừng hẳn...)
 */
export async function supabaseSendRemoteCommand(deviceId, commandType, payload = {}, ownerUsername) {
  return await supabaseCreateRemoteTask({
    ownerUsername,
    deviceId,
    taskType: commandType, // 'pause_task', 'resume_task', 'stop_task', 'stop_all'
    payload
  });
}

/**
 * Kiểm tra các lệnh điều khiển khẩn cấp đang chờ cho tác vụ hoặc thiết bị
 */
export async function supabaseFetchPendingCommands(deviceId, targetTaskId = null) {
  if (!deviceId) return [];
  const cleanDid = String(deviceId).trim().toLowerCase();
  try {
    let query = `ntd_remote_tasks?status=eq.pending&task_type=in.(pause_task,resume_task,stop_task,stop_all)&device_id=in.(${encodeURIComponent(cleanDid)},auto)&order=created_at.asc&limit=5`;
    const res = await supabaseRequest(query);
    if (!Array.isArray(res) || res.length === 0) return [];

    // Nếu có targetTaskId, lọc các lệnh khớp targetTaskId hoặc lệnh toàn cục (stop_all)
    if (targetTaskId) {
      return res.filter(cmd => {
        if (cmd.task_type === 'stop_all') return true;
        const cmdTarget = cmd.payload?.target_task_id;
        return !cmdTarget || cmdTarget === targetTaskId;
      });
    }
    return res;
  } catch (_) {
    return [];
  }
}

/**
 * Thêm một bản ghi nhật ký (Task Log) vào bảng ntd_task_logs
 */
export async function supabaseAppendTaskLog({
  taskId,
  ownerUsername,
  deviceId = '',
  message,
  details = {},
  logLevel = 'info'
}) {
  if (!taskId || !message) return false;
  try {
    await supabaseRequest(`ntd_task_logs`, {
      method: 'POST',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        task_id: taskId,
        owner_username: String(ownerUsername || '').trim().toLowerCase(),
        device_id: String(deviceId || '').trim().toLowerCase(),
        message: String(message).trim(),
        details: typeof details === 'object' && details !== null ? details : {},
        log_level: ['info', 'success', 'warning', 'error'].includes(logLevel) ? logLevel : 'info',
        created_at: new Date().toISOString()
      })
    });
    return true;
  } catch (err) {
    console.warn('[Supabase] Lỗi ghi task log:', err.message);
    return false;
  }
}

/**
 * Lấy danh sách nhật ký của tác vụ
 */
export async function supabaseGetTaskLogs(taskId, limit = 50) {
  if (!taskId) return [];
  try {
    const res = await supabaseRequest(`ntd_task_logs?task_id=eq.${encodeURIComponent(taskId)}&order=created_at.asc&limit=${limit}`);
    return Array.isArray(res) ? res : [];
  } catch (_) {
    return [];
  }
}

/**
 * Đoạn mã SQL chuẩn để người dùng copy và dán vào Supabase SQL Editor
 */
export const SUPABASE_SETUP_SQL = `-- ====================================================================
-- NTD AGENCY - SUPABASE FULL DATABASE SCHEMA (RBAC + QUẢN LÝ DỮ LIỆU + REMOTE CONTROL)
-- Chạy đoạn mã này trong: Supabase Dashboard -> SQL Editor -> Run
-- ====================================================================

-- 1. Bảng ntd_users (Tài khoản tool, phân quyền Admin/Member/Intern & thống kê)
create table if not exists public.ntd_users (
    id uuid default gen_random_uuid() primary key,
    username text unique not null,
    password text not null,
    role text not null default 'member' check (role in ('admin', 'member', 'intern')),
    expiry_date date not null default (current_date + interval '30 days'),
    status text not null default 'active' check (status in ('active', 'locked')),
    machine_id text,
    note text default '',
    last_login timestamptz,
    fb_count integer default 0,
    acc_nuoi_count integer default 0,
    fanpage_count integer default 0,
    today_posts integer default 0,
    today_group_scans integer default 0,
    today_maps_scans integer default 0,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
);

alter table public.ntd_users
drop constraint if exists ntd_users_role_check;

alter table public.ntd_users
add constraint ntd_users_role_check check (role in ('admin', 'member', 'intern'));

alter table public.ntd_users
add column if not exists fb_count integer default 0,
add column if not exists acc_nuoi_count integer default 0,
add column if not exists fanpage_count integer default 0,
add column if not exists today_posts integer default 0,
add column if not exists today_group_scans integer default 0,
add column if not exists today_maps_scans integer default 0;

-- 2. Bảng ntd_workspaces (Đồng bộ nick FB, danh mục nhóm, cấu hình nuôi acc, bài nháp...)
create table if not exists public.ntd_workspaces (
    id bigint generated always as identity primary key,
    owner_username text not null,
    data_key text not null,
    payload jsonb not null default '{}'::jsonb,
    item_count integer not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint ntd_workspaces_owner_key_uidx unique (owner_username, data_key)
);
create index if not exists idx_ntd_workspaces_owner on public.ntd_workspaces (owner_username, updated_at desc);

-- 3. Bảng ntd_scanned_phones (Quản lý toàn bộ SĐT quét từ Google Maps & Facebook Group)
create table if not exists public.ntd_scanned_phones (
    id bigint generated always as identity primary key,
    owner_username text not null,
    dedupe_key text not null,
    source text not null check (source in ('maps', 'fb_group')),
    phone text not null default '',
    phone_category text not null default '',
    name text not null default '',
    category_or_query text not null default '',
    address_or_snippet text not null default '',
    group_name text not null default '',
    source_url text not null default '',
    scanned_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint ntd_scanned_phones_owner_key_uidx unique (owner_username, dedupe_key)
);
create index if not exists idx_ntd_phones_owner_source on public.ntd_scanned_phones (owner_username, source, scanned_at desc);
create index if not exists idx_ntd_phones_phone on public.ntd_scanned_phones (phone);

-- 4. Bảng ntd_scanned_groups (Quản lý danh sách nhóm FB đã quét & đã lưu danh mục)
create table if not exists public.ntd_scanned_groups (
    id bigint generated always as identity primary key,
    owner_username text not null,
    group_id text not null,
    group_url text not null,
    group_name text not null default '',
    privacy text not null default 'unknown',
    approval_status text not null default 'uninspected',
    members_count integer not null default 0,
    members_text text not null default '',
    category_name text not null default '',
    in_saved_category boolean not null default false,
    keyword text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint ntd_scanned_groups_owner_gid_uidx unique (owner_username, group_id)
);
create index if not exists idx_ntd_groups_owner_filter on public.ntd_scanned_groups (owner_username, approval_status, privacy);
create index if not exists idx_ntd_groups_saved on public.ntd_scanned_groups (owner_username, in_saved_category);

-- 5. Bảng ntd_devices (Quản lý các máy tính/thiết bị chạy Chrome Extension)
create table if not exists public.ntd_devices (
    id text primary key,
    owner_username text not null,
    device_name text not null default 'Máy tính NTD',
    ext_version text not null default '1.0.0',
    status text not null default 'idle' check (status in ('online', 'idle', 'running', 'offline')),
    last_heartbeat timestamptz not null default now(),
    current_task_id text,
    capabilities jsonb not null default '["post_campaign","warmup","scan_groups","scan_maps"]'::jsonb,
    system_info jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
create index if not exists idx_ntd_devices_owner on public.ntd_devices (owner_username, last_heartbeat desc);

-- 6. Bảng ntd_remote_tasks (Hàng đợi tác vụ điều khiển từ xa: Đăng bài, Nuôi nick, Quét data...)
create table if not exists public.ntd_remote_tasks (
    id uuid default gen_random_uuid() primary key,
    owner_username text not null,
    device_id text not null default 'auto',
    task_type text not null,
    payload jsonb not null default '{}'::jsonb,
    scheduled_at timestamptz not null default now(),
    started_at timestamptz,
    finished_at timestamptz,
    status text not null default 'pending' check (status in ('pending', 'running', 'paused', 'completed', 'failed', 'cancelled')),
    progress jsonb not null default '{"current":0,"total":0,"percent":0,"status_text":"Chờ thiết bị nhận việc..."}'::jsonb,
    result jsonb not null default '{}'::jsonb,
    error_message text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
create index if not exists idx_ntd_tasks_owner_status on public.ntd_remote_tasks (owner_username, status, created_at desc);
create index if not exists idx_ntd_tasks_device on public.ntd_remote_tasks (device_id, status);

-- 7. Bảng ntd_task_logs (Nhật ký thời gian thực chi tiết từng bước thực thi)
create table if not exists public.ntd_task_logs (
    id bigint generated always as identity primary key,
    task_id uuid not null references public.ntd_remote_tasks(id) on delete cascade,
    owner_username text not null,
    device_id text not null default '',
    message text not null,
    details jsonb not null default '{}'::jsonb,
    log_level text not null default 'info' check (log_level in ('info', 'success', 'warning', 'error')),
    created_at timestamptz not null default now()
);
create index if not exists idx_ntd_logs_task on public.ntd_task_logs (task_id, created_at asc);

-- 8. Hàm tiếp nhận tác vụ nguyên tử (Atomic Claim Task) chống trùng lặp tuyệt đối
create or replace function public.claim_remote_task(
    p_device_id text,
    p_task_id uuid default null,
    p_owner_username text default null
)
returns jsonb
language plpgsql
security definer
as $$
declare
    v_task record;
begin
    if p_task_id is not null then
        select * into v_task
        from public.ntd_remote_tasks
        where id = p_task_id
          and status = 'pending'
          and (device_id = p_device_id or device_id = '' or device_id = 'auto')
        for update skip locked;
    else
        select * into v_task
        from public.ntd_remote_tasks
        where status = 'pending'
          and (device_id = p_device_id or (device_id in ('', 'auto') and (p_owner_username is null or owner_username = p_owner_username)))
          and (scheduled_at is null or scheduled_at <= now())
        order by created_at asc
        limit 1
        for update skip locked;
    end if;

    if v_task.id is null then
        return jsonb_build_object('ok', false, 'message', 'No pending task available');
    end if;

    update public.ntd_remote_tasks
    set status = 'running',
        device_id = p_device_id,
        started_at = coalesce(started_at, now()),
        updated_at = now()
    where id = v_task.id;

    update public.ntd_devices
    set status = 'running',
        current_task_id = v_task.id::text,
        last_heartbeat = now(),
        updated_at = now()
    where id = p_device_id;

    return jsonb_build_object(
        'ok', true,
        'task', row_to_json(v_task)
    );
end;
$$;

-- 9. Bật Row Level Security (RLS) & cấp quyền Data API cho toàn bộ các bảng
alter table public.ntd_users enable row level security;
alter table public.ntd_workspaces enable row level security;
alter table public.ntd_scanned_phones enable row level security;
alter table public.ntd_scanned_groups enable row level security;
alter table public.ntd_devices enable row level security;
alter table public.ntd_remote_tasks enable row level security;
alter table public.ntd_task_logs enable row level security;

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.ntd_users, public.ntd_workspaces, public.ntd_scanned_phones, public.ntd_scanned_groups, public.ntd_devices, public.ntd_remote_tasks, public.ntd_task_logs to anon, authenticated;
grant usage, select on all sequences in schema public to anon, authenticated;
grant execute on function public.claim_remote_task(text, uuid, text) to anon, authenticated;

-- Chính sách truy cập Data API
drop policy if exists "ntd_users_select" on public.ntd_users;
drop policy if exists "Cho phép đọc người dùng" on public.ntd_users;
create policy "ntd_users_select" on public.ntd_users for select to anon, authenticated using (true);

drop policy if exists "ntd_users_insert" on public.ntd_users;
drop policy if exists "Cho phép thêm người dùng" on public.ntd_users;
create policy "ntd_users_insert" on public.ntd_users for insert to anon, authenticated with check (true);

drop policy if exists "ntd_users_update" on public.ntd_users;
drop policy if exists "Cho phép cập nhật người dùng" on public.ntd_users;
create policy "ntd_users_update" on public.ntd_users for update to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_users_delete" on public.ntd_users;
drop policy if exists "Cho phép xóa người dùng" on public.ntd_users;
create policy "ntd_users_delete" on public.ntd_users for delete to anon, authenticated using (true);

drop policy if exists "ntd_workspaces_all" on public.ntd_workspaces;
create policy "ntd_workspaces_all" on public.ntd_workspaces for all to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_scanned_phones_all" on public.ntd_scanned_phones;
create policy "ntd_scanned_phones_all" on public.ntd_scanned_phones for all to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_scanned_groups_all" on public.ntd_scanned_groups;
create policy "ntd_scanned_groups_all" on public.ntd_scanned_groups for all to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_devices_all" on public.ntd_devices;
create policy "ntd_devices_all" on public.ntd_devices for all to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_remote_tasks_all" on public.ntd_remote_tasks;
create policy "ntd_remote_tasks_all" on public.ntd_remote_tasks for all to anon, authenticated using (true) with check (true);

drop policy if exists "ntd_task_logs_all" on public.ntd_task_logs;
create policy "ntd_task_logs_all" on public.ntd_task_logs for all to anon, authenticated using (true) with check (true);

-- 10. Kích hoạt Supabase Realtime cho thiết bị và tác vụ từ xa
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'ntd_devices') then
    alter publication supabase_realtime add table public.ntd_devices;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'ntd_remote_tasks') then
    alter publication supabase_realtime add table public.ntd_remote_tasks;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'ntd_task_logs') then
    alter publication supabase_realtime add table public.ntd_task_logs;
  end if;
exception when others then
  null;
end $$;

-- 11. Thêm tài khoản Quản trị viên (Admin) mặc định
insert into public.ntd_users (username, password, role, expiry_date, note)
values
    ('admin', '123456', 'admin', '2030-12-31', 'Tài khoản Quản trị tối cao'),
    ('khach_demo', '123456', 'member', (current_date + interval '30 days'), 'Tài khoản thành viên dùng thử')
on conflict (username) do update
set role = excluded.role,
    expiry_date = excluded.expiry_date;

-- 12. Tự động hóa đặt lại số liệu ngày mới (0h hàng ngày)
create or replace function public.reset_daily_stats_if_new_day()
returns jsonb
language plpgsql
security definer
as $$
declare
    v_count integer;
    v_start_of_day_vn timestamptz;
begin
    v_start_of_day_vn := date_trunc('day', timezone('Asia/Ho_Chi_Minh', now())) at time zone 'Asia/Ho_Chi_Minh';

    update public.ntd_users
    set today_posts = 0,
        today_group_scans = 0,
        today_maps_scans = 0
    where last_login is null
       or last_login < v_start_of_day_vn;

    get diagnostics v_count = row_count;

    return jsonb_build_object(
        'ok', true,
        'reset_count', v_count,
        'executed_at', now()
    );
end;
$$;

grant execute on function public.reset_daily_stats_if_new_day() to anon, authenticated;
`;


