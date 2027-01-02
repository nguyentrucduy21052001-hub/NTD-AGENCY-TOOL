// accounts.js – Quản lý nhiều tài khoản Facebook
import { enforceLicenseGate } from './license.js?v=20261230_0910';
await enforceLicenseGate();
import { initSyncModal, exportJsonBackup, parseJsonFile, applyRestoredData } from './sync_helper.js';
import {
  getTodayDateStr,
  getAccountDailyLimit,
  parseUniversalCookies,
  cookiesObjToStr,
  hasCompleteFacebookCookies,
  isTruncatedXsToken,
  activateAccountSessionDirectly,
  fetchTokenEAAG,
  fetchTokenEAAB,
  fetchProfileByToken,
  fetchFanpagesByToken,
  convertTokenToCookies,
  parseTokenOrCookieInput,
  parseViaString,
  generate2FACode,
  injectCookies,
  parseProxyString,
  formatProxyDisplay,
  normalizeProxyString,
  RELOGIN_ACCOUNT_GROUP,
  isAccountReloginRequired,
  selectExpiredAccountsForBatchRelogin,
  restoreAccountAfterBatchRelogin,
  mergeIsolatedAccountsFromSource,
  snapshotOpenEditBox,
  restoreOpenEditBox
} from './core.js?v=20270102_1125';
import { recordAccountDiffTombstones, mergeAccountLists, applyAccountDeletionTombstones, deduplicateAccountList } from './supabase.js?v=20270102_1125';

const $ = id => document.getElementById(id);

function normalizeMessengerPin(val) {
  const s = String(val || '').replace(/\s+/g, '').trim();
  return s ? s.slice(0, 12) : null;
}

if ($('backBtn')) $('backBtn').href = chrome.runtime.getURL('panel.html');

// ── Msg helper (luôn hiển thị thêm Floating Toast để lỗi không bị khuất khi cuộn trang) ──
let _toastHideTimer = null;
const msg = (text, type = 'ok') => {
  const el = $('msg');
  if (el) {
    el.textContent = text;
    el.className = type === 'ok' ? 'msg-ok' : 'msg-err';
    if (type === 'ok') setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 4000);
  }
  if (typeof document !== 'undefined' && text) {
    let toast = document.getElementById('ntdAccountsFloatingToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ntdAccountsFloatingToast';
      toast.style.cssText = 'position:fixed;top:18px;right:20px;z-index:999999;max-width:460px;padding:12px 16px;border-radius:12px;font-size:13px;font-weight:600;line-height:1.45;box-shadow:0 12px 32px rgba(15,23,42,0.28);display:flex;align-items:flex-start;gap:10px;transition:opacity 0.2s ease';
      document.body.appendChild(toast);
    }
    const isErr = type !== 'ok';
    toast.style.background = isErr ? '#fef2f2' : '#ecfdf5';
    toast.style.color = isErr ? '#991b1b' : '#065f46';
    toast.style.border = isErr ? '1.5px solid #fca5a5' : '1.5px solid #6ee7b7';
    toast.style.opacity = '1';
    toast.style.display = 'flex';
    toast.innerHTML = '';
    const txtSpan = document.createElement('span');
    txtSpan.style.flex = '1';
    txtSpan.textContent = text;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'background:transparent;border:none;color:inherit;font-size:14px;cursor:pointer;padding:0 2px;line-height:1;opacity:0.75;flex-shrink:0';
    closeBtn.onclick = () => { toast.style.display = 'none'; };
    toast.appendChild(txtSpan);
    toast.appendChild(closeBtn);
    if (_toastHideTimer) clearTimeout(_toastHideTimer);
    _toastHideTimer = setTimeout(() => {
      if (toast) toast.style.display = 'none';
    }, isErr ? 9000 : 4500);
  }
};

// ── Proxy tester helper ───────────────────────────────────────────────────────
async function testProxyViaWorker(proxyStr) {
  if (!proxyStr || !proxyStr.trim()) {
    return { ok: false, error: 'Chưa nhập địa chỉ Proxy để kiểm tra.' };
  }
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');

  let res = null;
  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    try {
      res = await window.chrome.runtime.sendToExtension({
        type: 'TEST_PROXY',
        proxy: proxyStr.trim()
      });
    } catch (e) {
      res = { ok: false, error: e.message || 'Lỗi kết nối tới Extension' };
    }
  }

  if (!res) {
    res = await new Promise((resolve) => {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({
          type: 'TEST_PROXY',
          proxy: proxyStr.trim()
        }, (r) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(r || { ok: false, error: 'Không nhận được phản hồi từ extension' });
          }
        });
      } else {
        resolve({ ok: false, error: 'Extension API không khả dụng.' });
      }
    });
  }

  if (res && res.error && (res.error.includes('Lệnh không hợp lệ') || res.error.includes('Invalid command'))) {
    res.error = 'Extension NTD Agency trên trình duyệt đang chạy bản cũ trong bộ nhớ. Hãy vào chrome://extensions và bấm nút ↻ Tải lại (Reload) tiện ích để kích hoạt tính năng kiểm tra Proxy!';
  }
  return res;
}

function handleProxyTestUi(btnEl, inputEl, statusEl) {
  if (!btnEl || !inputEl || !statusEl) return;
  btnEl.onclick = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const val = inputEl.value.trim();
    if (!val) {
      statusEl.style.display = 'block';
      statusEl.style.background = '#fffbeb';
      statusEl.style.border = '1px solid #fde68a';
      statusEl.style.color = '#b45309';
      statusEl.textContent = '⚠️ Vui lòng nhập địa chỉ Proxy (IP:Port hoặc IP:Port:User:Pass) trước khi kiểm tra!';
      return;
    }

    const origText = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = '⏳ Đang kiểm tra...';
    statusEl.style.display = 'block';
    statusEl.style.background = '#eff6ff';
    statusEl.style.border = '1px solid #bfdbfe';
    statusEl.style.color = '#1d4ed8';
    statusEl.textContent = '⏳ Đang kết nối thử và đo tốc độ phản hồi qua Proxy...';

    try {
      const res = await testProxyViaWorker(val);
      if (res && res.ok) {
        statusEl.style.background = '#f0fdf4';
        statusEl.style.border = '1px solid #86efac';
        statusEl.style.color = '#15803d';
        statusEl.innerHTML = `✅ <b>Proxy hoạt động tốt!</b> IP thực tế: <code>${res.ip}</code> · Độ trễ: <b>${res.pingMs}ms</b>${res.hasAuth ? ' · Xác thực: OK' : ''}`;
      } else {
        statusEl.style.background = '#fef2f2';
        statusEl.style.border = '1px solid #fca5a5';
        statusEl.style.color = '#dc2626';
        statusEl.innerHTML = `❌ <b>Kiểm tra thất bại:</b> ${res?.error || 'Không thể kết nối qua Proxy này.'}`;
      }
    } catch (err) {
      statusEl.style.background = '#fef2f2';
      statusEl.style.border = '1px solid #fca5a5';
      statusEl.style.color = '#dc2626';
      statusEl.innerHTML = `❌ <b>Lỗi:</b> ${err.message || 'Không thể kiểm tra Proxy'}`;
    } finally {
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  };
}

// ── Tab switcher ──────────────────────────────────────────────────────────────
$('tabPass').onclick = () => {
  $('tabPass').classList.add('active');
  $('tabCookie').classList.remove('active');
  $('panePass').classList.add('show');
  $('paneCookie').classList.remove('show');
};
$('tabCookie').onclick = () => {
  $('tabCookie').classList.add('active');
  $('tabPass').classList.remove('active');
  $('paneCookie').classList.add('show');
  $('panePass').classList.remove('show');
};

// ── Quản lý cách ly tài khoản khi bị Spam Rate Limit (3 ngày) ──────────────────
function checkAndReleaseRateLimitAccounts(accounts) {
  if (!Array.isArray(accounts)) return { changed: false, accounts: [], releasedAccounts: [] };

  const now = Date.now();
  let changed = false;
  const releasedAccounts = [];

  const updatedAccounts = accounts.map(acc => {
    if (acc && acc.rateLimitRestrictedUntil) {
      if (now >= acc.rateLimitRestrictedUntil) {
        changed = true;
        const previousGrp = acc.previousAccountGroup || '';
        const oldGroup = acc.accountGroup;
        const releaseGroupTs = Number(acc.accountGroupUpdatedAt) || 0;

        const restoredAcc = {
          ...acc,
          rateLimitRestricted: false,
          rateLimitReleasedAt: now,
          accountGroup: (oldGroup === 'Acc nuôi') ? previousGrp : oldGroup,
          ...(releaseGroupTs > 0 ? { accountGroupUpdatedAt: releaseGroupTs } : {})
        };
        delete restoredAcc.rateLimitRestrictedUntil;
        delete restoredAcc.rateLimitRestrictedAt;
        delete restoredAcc.rateLimitReason;
        delete restoredAcc.previousAccountGroup;

        releasedAccounts.push(restoredAcc);
        return restoredAcc;
      }
    }
    return acc;
  });

  return { changed, accounts: updatedAccounts, releasedAccounts };
}

function getRateLimitRemainingText(restrictedUntil) {
  if (!restrictedUntil) return '';
  const diffMs = restrictedUntil - Date.now();
  if (diffMs <= 0) return '0 giờ';
  const totalHours = Math.ceil(diffMs / (1000 * 60 * 60));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0) {
    return hours > 0 ? `${days} ngày ${hours} giờ` : `${days} ngày`;
  }
  return `${hours} giờ`;
}

function isAccountRateLimited(acc) {
  if (!acc) return false;
  return Boolean(acc.rateLimitRestrictedUntil && Date.now() < acc.rateLimitRestrictedUntil);
}

// ── Load / Save accounts ──────────────────────────────────────────────────────
let _dedupHealSyncTimer = null;
function isCUserOwnedByAnotherAccount(accounts, targetId, candidateCUser, targetEmail = '') {
  const cleanCUser = String(candidateCUser || '').trim();
  if (!cleanCUser || cleanCUser === 'N/A' || cleanCUser === '0') return false;
  const cleanTargetEmail = String(targetEmail || '').trim().toLowerCase();
  return (Array.isArray(accounts) ? accounts : []).some(a => {
    if (!a || a.type === 'fanpage' || a.id === targetId) return false;
    const aFbId = String(a.fbId || '').trim() || parseUniversalCookies(a.cookies || '')['c_user'] || '';
    if (aFbId !== cleanCUser) return false;
    const aEmail = String(a.email || '').trim().toLowerCase();
    return !(cleanTargetEmail && aEmail && aEmail === cleanTargetEmail);
  });
}

async function loadAccounts() {
  const { accounts } = await chrome.storage.local.get('accounts');
  const rawAccounts = accounts || [];
  const dedupedAccounts = deduplicateAccountList(rawAccounts);
  const dedupChanged = dedupedAccounts.length !== rawAccounts.length;
  const { changed, accounts: updatedAccounts } = checkAndReleaseRateLimitAccounts(dedupedAccounts);
  let finalAccounts = changed ? updatedAccounts : dedupedAccounts;

  let groupFixed = false;
  let needReloginGrp = false;
  finalAccounts.forEach(a => {
    if (a && a.rateLimitRestrictedUntil && Date.now() < a.rateLimitRestrictedUntil) {
      if (a.accountGroup !== 'Acc nuôi') {
        if (a.accountGroup !== RELOGIN_ACCOUNT_GROUP) a.previousAccountGroup = a.accountGroup || '';
        a.accountGroup = 'Acc nuôi';
        groupFixed = true;
      }
    } else if (isAccountReloginRequired(a) && a.accountGroup !== RELOGIN_ACCOUNT_GROUP) {
      if (a.accountGroup && a.accountGroup !== 'Acc nuôi') a.previousReloginGroup = a.accountGroup;
      a.accountGroup = RELOGIN_ACCOUNT_GROUP;
      groupFixed = true;
      needReloginGrp = true;
    }
  });

  if (dedupChanged || changed || groupFixed) {
    await chrome.storage.local.set({ accounts: finalAccounts });
    if (dedupChanged) {
      const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
      if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
        window.chrome.runtime.sendToExtension({
          type: 'SYNC_DATA_TO_EXTENSION',
          allowReduce: true,
          data: { accounts: finalAccounts }
        }).catch(() => {});
      }
      if (!_dedupHealSyncTimer) {
        _dedupHealSyncTimer = setTimeout(() => {
          _dedupHealSyncTimer = null;
          syncAccountsToCloudImmediately(finalAccounts, { allowReduce: true }).catch(() => {});
        }, 1200);
      }
    }
    const { accountGroupsList = [] } = await chrome.storage.local.get('accountGroupsList');
    const cleanList = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
    let groupsUpdated = false;
    if (!cleanList.includes('Acc nuôi') && finalAccounts.some(a => a?.accountGroup === 'Acc nuôi')) {
      cleanList.push('Acc nuôi');
      groupsUpdated = true;
    }
    if (needReloginGrp && !cleanList.includes(RELOGIN_ACCOUNT_GROUP)) {
      cleanList.push(RELOGIN_ACCOUNT_GROUP);
      groupsUpdated = true;
    }
    if (groupsUpdated) {
      await chrome.storage.local.set({ accountGroupsList: cleanList });
    }
    return finalAccounts;
  }
  return finalAccounts;
}
let _saveAccountsCloudSyncTimer = null;
let _saveAccountsPendingAllowReduce = false;
async function saveAccounts(accounts, { allowReduce = false } = {}) {
  const incomingList = deduplicateAccountList(Array.isArray(accounts) ? accounts : []);
  const prevAccounts = await loadAccounts().catch(() => []);
  let finalAccounts = incomingList;
  let deletedAccounts;

  if (allowReduce) {
    const res = await recordAccountDiffTombstones(prevAccounts, incomingList).catch(() => ({ deletedAccounts: undefined }));
    deletedAccounts = res?.deletedAccounts;
  } else {
    const { deletedAccounts: storedTombstones = {} } = await chrome.storage.local.get('deletedAccounts').catch(() => ({}));
    // Khi không phải thao tác xóa chủ đích: gộp lại với danh sách mới nhất đang có trong storage để tránh ghi đè mất nick do race-condition
    finalAccounts = deduplicateAccountList(
      applyAccountDeletionTombstones(
        mergeAccountLists(incomingList, prevAccounts, false),
        storedTombstones
      )
    );
  }

  await chrome.storage.local.set({ accounts: finalAccounts });
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    try {
      await window.chrome.runtime.sendToExtension({
        type: 'SYNC_DATA_TO_EXTENSION',
        allowReduce: Boolean(allowReduce),
        data: {
          accounts: finalAccounts,
          ...(deletedAccounts ? { deletedAccounts } : {})
        }
      });
    } catch (_) {}
  }
  // Tự động đồng bộ ngay lên Cloud sau khi lưu tài khoản (debounce 1.5s)
  if (allowReduce) _saveAccountsPendingAllowReduce = true;
  if (_saveAccountsCloudSyncTimer) clearTimeout(_saveAccountsCloudSyncTimer);
  _saveAccountsCloudSyncTimer = setTimeout(() => {
    const shouldAllowReduce = _saveAccountsPendingAllowReduce;
    _saveAccountsCloudSyncTimer = null;
    _saveAccountsPendingAllowReduce = false;
    syncAccountsToCloudImmediately(finalAccounts, { allowReduce: shouldAllowReduce }).catch(() => {});
  }, 1500);
  return finalAccounts;
}

// ── Account Groups (Nhóm tài khoản) State & Helpers ───────────────────────────
let currentAccGroupFilter = 'all';
let selectedAccIdsForBulk = new Set();

async function loadAccountGroupsList() {
  const { accountGroupsList = [] } = await chrome.storage.local.get('accountGroupsList');
  const accounts = await loadAccounts();
  const set = new Set();
  if (Array.isArray(accountGroupsList)) {
    accountGroupsList.forEach(g => {
      const s = String(g || '').trim();
      if (s) set.add(s);
    });
  }
  accounts.forEach(a => {
    const g = String(a.accountGroup || '').trim();
    if (g) set.add(g);
    if (a && a.rateLimitRestrictedUntil && Date.now() < a.rateLimitRestrictedUntil) {
      set.add('Acc nuôi');
    } else if (isAccountReloginRequired(a)) {
      set.add(RELOGIN_ACCOUNT_GROUP);
    }
  });
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
}

function escAttrVal(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function applyManualAccountGroupChange(acc, targetGroup, nowTs = Date.now()) {
  if (!acc || typeof acc !== 'object') return;
  const cleanTarget = String(targetGroup || '').trim();
  acc.accountGroup = cleanTarget;
  acc.accountGroupUpdatedAt = nowTs;
  if (cleanTarget !== 'Acc nuôi') {
    acc.rateLimitRestricted = false;
    acc.rateLimitReleasedAt = Math.max(Number(acc.rateLimitReleasedAt) || 0, nowTs);
    delete acc.rateLimitRestrictedUntil;
    delete acc.rateLimitRestrictedAt;
    delete acc.rateLimitReason;
    delete acc.previousAccountGroup;
  }
  if (cleanTarget !== RELOGIN_ACCOUNT_GROUP) {
    acc.reloginRequired = false;
    acc.reloginResolvedAt = Math.max(Number(acc.reloginResolvedAt) || 0, nowTs);
    delete acc.reloginFlaggedAt;
    delete acc.reloginReason;
    delete acc.previousReloginGroup;
  }
}

async function pushHydratedAccountsToExtension() {
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (!isWebPlatform || !window.chrome?.runtime?.sendToExtension) return;
  try {
    const snap = await chrome.storage.local.get(['accounts', 'deletedAccounts', 'accountGroupsList', 'deletedAccountGroups', 'accountGroupsUpdatedAt']);
    const data = {};
    if (Array.isArray(snap.accounts)) data.accounts = snap.accounts;
    if (snap.deletedAccounts && typeof snap.deletedAccounts === 'object') data.deletedAccounts = snap.deletedAccounts;
    if (Array.isArray(snap.accountGroupsList)) data.accountGroupsList = snap.accountGroupsList;
    if (snap.deletedAccountGroups && typeof snap.deletedAccountGroups === 'object') data.deletedAccountGroups = snap.deletedAccountGroups;
    if (snap.accountGroupsUpdatedAt && typeof snap.accountGroupsUpdatedAt === 'object') data.accountGroupsUpdatedAt = snap.accountGroupsUpdatedAt;
    if (Object.keys(data).length > 0) {
      await window.chrome.runtime.sendToExtension({
        type: 'SYNC_DATA_TO_EXTENSION',
        allowReduce: false,
        data
      });
    }
  } catch (_) {}
}

function releaseRateLimitOnAccountIfNeeded(acc, targetGroup, nowTs = Date.now()) {
  if (!acc || targetGroup === 'Acc nuôi') return;
  const wasRestricted = Boolean(
    acc.rateLimitRestricted === true ||
    (acc.rateLimitRestrictedUntil && nowTs < Number(acc.rateLimitRestrictedUntil)) ||
    acc.accountGroup === 'Acc nuôi'
  );
  if (wasRestricted) {
    acc.rateLimitRestricted = false;
    acc.rateLimitReleasedAt = nowTs;
    delete acc.rateLimitRestrictedUntil;
    delete acc.rateLimitRestrictedAt;
    delete acc.rateLimitReason;
    delete acc.previousAccountGroup;
  }
}

async function saveAccountGroupsList(groupsList, { deletedGroupName = null, restoredGroupName = null } = {}) {
  const cleanList = Array.from(new Set((groupsList || []).map(g => String(g || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'vi'));
  const { deletedAccountGroups = {}, accountGroupsUpdatedAt = {} } = await chrome.storage.local.get(['deletedAccountGroups', 'accountGroupsUpdatedAt']).catch(() => ({}));
  const nextDeletedMap = { ...(deletedAccountGroups && typeof deletedAccountGroups === 'object' ? deletedAccountGroups : {}) };
  const nextUpdatedMap = { ...(accountGroupsUpdatedAt && typeof accountGroupsUpdatedAt === 'object' ? accountGroupsUpdatedAt : {}) };
  const nowTs = Date.now();
  let delChanged = false;
  let updChanged = false;
  if (deletedGroupName && String(deletedGroupName).trim()) {
    const delKey = String(deletedGroupName).trim();
    nextDeletedMap[delKey] = nowTs;
    delChanged = true;
  }
  if (restoredGroupName && String(restoredGroupName).trim()) {
    const resKey = String(restoredGroupName).trim();
    nextUpdatedMap[resKey] = nowTs;
    updChanged = true;
    if (nextDeletedMap[resKey]) {
      delete nextDeletedMap[resKey];
      delChanged = true;
    }
  }
  const toSave = { accountGroupsList: cleanList };
  if (delChanged) toSave.deletedAccountGroups = nextDeletedMap;
  if (updChanged) toSave.accountGroupsUpdatedAt = nextUpdatedMap;
  await chrome.storage.local.set(toSave);
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    try {
      await window.chrome.runtime.sendToExtension({
        type: 'SYNC_DATA_TO_EXTENSION',
        data: toSave
      });
    } catch (_) {}
  }
  const accounts = await loadAccounts();
  syncAccountsToCloudImmediately(accounts).catch(() => {});
  return cleanList;
}

function getSelectedOrTypedAccountGroup() {
  const input = $('accGroupNewInput');
  const select = $('accGroupSelect');
  if (input && input.style.display !== 'none' && input.value.trim()) {
    return input.value.trim();
  }
  return select ? select.value.trim() : '';
}

async function sendExtensionCommand(message) {
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    return await window.chrome.runtime.sendToExtension(message);
  }
  return await chrome.runtime.sendMessage(message);
}

// ── Kích hoạt session đăng nhập Facebook (có fallback trực tiếp) ─────────────
async function activateSessionWithFallback(accountId, openFacebookTab = true, opts = {}) {
  const bypassProxy = Boolean(opts?.bypassProxy);
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  const accounts = await loadAccounts();
  const acc = accounts.find(a => a.id === accountId);

  // 1. Nếu trên Web Platform và có Extension: đồng bộ ngay và gửi sang Extension Runner
  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    try {
      await window.chrome.runtime.sendToExtension({
        type: 'SYNC_DATA_TO_EXTENSION',
        data: { accounts }
      });
      const res = await window.chrome.runtime.sendToExtension({
        type: 'ACTIVATE_ACCOUNT_SESSION',
        accountId,
        accountData: acc || null,
        openFacebookTab,
        bypassProxy
      });
      if (res && res.ok) return res;
      if (res && res.proxyError) {
        const pErr = new Error(res.error || 'Proxy của tài khoản bị lỗi.');
        pErr.isProxyError = true;
        throw pErr;
      }
      if (res && res.extensionUnavailable) {
        throw new Error('Chưa kết nối được Extension NTD Agency trên Chrome. Hãy mở chrome://extensions, bật/tải lại tiện ích NTD Agency rồi F5 trang này.');
      }
      if (res && res.ok === false && res.error) {
        return res;
      }
    } catch (err) {
      if (err?.isProxyError || /proxy|407|err_too_many_retries|extension ntd agency/i.test(err?.message || '')) throw err;
      console.warn('sendToExtension ACTIVATE_ACCOUNT_SESSION failed:', err);
    }
  }

  // 2. Chạy qua chrome.runtime.sendMessage
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'ACTIVATE_ACCOUNT_SESSION',
      accountId,
      accountData: acc || null,
      openFacebookTab,
      bypassProxy
    });
    if (res && res.ok) return res;
    if (res && res.proxyError) {
      const pErr = new Error(res.error || 'Proxy của tài khoản bị lỗi.');
      pErr.isProxyError = true;
      throw pErr;
    }
    // Nếu worker chưa reload hoặc lỗi bất kỳ, fallback nạp trực tiếp từ tab (chỉ khi chạy trong Extension context thực)
    if (isWebPlatform) {
      return res || { ok: false, error: 'Chưa nhận được phản hồi từ Extension NTD Agency. Hãy kiểm tra Extension trong chrome://extensions rồi F5 lại trang.' };
    }
    console.warn('Worker trả về không thành công, chạy trực tiếp fallback:', res);
    return await activateAccountSessionDirectly(accountId, openFacebookTab);
  } catch (err) {
    if (err?.isProxyError || /proxy|407|err_too_many_retries|extension ntd agency/i.test(err?.message || '')) throw err;
    if (isWebPlatform) {
      throw new Error(err?.message || 'Không thể kết nối tới Extension NTD Agency trên Chrome.');
    }
    console.warn('Không thể gửi tin nhắn tới worker, chạy trực tiếp fallback:', err);
    return await activateAccountSessionDirectly(accountId, openFacebookTab);
  }
}

// ── Parse / Validate cookies string ──────────────────────────────────────────
function parseCookiesStr(str) {
  return parseUniversalCookies(str);
}
function validateCookies(cookieStr) {
  const obj = parseUniversalCookies(cookieStr);
  if (!obj['c_user']) throw new Error('Cookies thiếu "c_user" – hãy kiểm tra lại định dạng cookies Facebook.');
  if (!obj['xs'])     throw new Error('Cookies thiếu "xs" – hãy kiểm tra lại định dạng cookies Facebook.');

  const xsVal = String(obj['xs'] || '');
  const hasSb = Boolean(obj['sb']);
  // Chuỗi xs chuẩn của Facebook luôn gồm 7 phần phân tách bằng : hoặc %3A và có chữ ký HMAC ở cuối
  const isTruncatedXs = isTruncatedXsToken(xsVal);

  if (!hasSb || isTruncatedXs) {
    const reasons = [];
    if (!hasSb) reasons.push('thiếu "sb" (Secure Browser token)');
    if (isTruncatedXs) reasons.push('chuỗi "xs" bị cắt ngắn thiếu chữ ký bảo mật Facebook');
    throw new Error(`Cookies không đầy đủ (${reasons.join(', ')}). Facebook hiện tại bắt buộc phải có đủ "c_user", "xs", "sb" còn hạn. Khuyên dùng nút "⚡ Lấy cookie từ Facebook đang mở trên Chrome" bên trên để lấy chuẩn 100%!`);
  }

  return obj;
}

// ── Validate group links ──────────────────────────────────────────────────────
function validateGroups(groups) {
  if (!groups) return;
  for (const line of groups.split('\n').map(l => l.trim()).filter(Boolean)) {
    try {
      const u = new URL(line);
      const m = u.pathname.match(/^\/groups\/([a-zA-Z0-9._-]+)(?:\/.*)?$/);
      if (!['www.facebook.com', 'facebook.com', 'm.facebook.com', 'web.facebook.com'].includes(u.hostname) || !m)
        throw new Error(`Link nhóm không hợp lệ: ${line}`);
    } catch { throw new Error(`Link không hợp lệ: ${line}`); }
  }
}

// ── Progress steps UI ─────────────────────────────────────────────────────────
function setStep(stepId, status) {
  // status: 'done' | 'active' | 'wait'
  const el = $(stepId);
  if (!el) return;
  const icons = { done: '✅', active: '⏳', wait: '○' };
  const text = el.textContent.replace(/^[✅⏳○]\s*/, '');
  el.textContent = icons[status] + ' ' + text;
  el.className = { done: 'step-done', active: 'step-active', wait: 'step-wait' }[status];
}

// ── Helper: Lấy session & cookies Facebook hiện tại trên Chrome ──────────────
async function getCurrentFacebookSession() {
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  let extCookieStr = '';
  let extCUser = '';

  if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
    try {
      const extResp = await window.chrome.runtime.sendToExtension({ type: 'GET_FACEBOOK_COOKIES' });
      if (extResp?.ok && (extResp.cookieStr || extResp.cUser)) {
        extCookieStr = extResp.cookieStr || '';
        extCUser = extResp.cUser || '';
      }
    } catch (_) {}
  }

  let allCookies = [];
  if (!extCookieStr && typeof chrome !== 'undefined' && chrome.cookies?.getAll) {
    try {
      allCookies = (await chrome.cookies.getAll({})).filter(c =>
        c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
      );
    } catch (_) {}
  }

  const cookieMap = new Map();
  for (const ck of allCookies) {
    if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
      cookieMap.set(ck.name, ck);
    }
  }

  const cookieStr = extCookieStr || [...cookieMap.values()].map(c => `${c.name}=${c.value}`).join('; ');
  const parsedSess = parseUniversalCookies(cookieStr);
  const cUser = extCUser || cookieMap.get('c_user')?.value || parsedSess['c_user'] || '';
  const xs = cookieMap.get('xs')?.value || parsedSess['xs'] || '';

  return {
    cUser,
    xs,
    cookieStr,
    hasSession: Boolean(cUser && cookieStr),
    hasAuthSession: Boolean(cUser && xs && cookieStr)
  };
}

// Biến theo dõi tiến trình đăng nhập hiện tại để chống pollInterval bắt nhầm cookie nick cũ
let _activeLoginFlowState = null;

// ── Helper: Lưu hoặc cập nhật tài khoản vào cơ sở dữ liệu ───────────────────
async function saveOrUpdateAccountRecord({ accountId = null, name, email, pass, twoFactor, messengerPin, proxy, cookies, token, cUser, groups, accountGroup = '' }) {
  const accounts = await loadAccounts();
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanCUser = String(cUser || '').trim();
  const cleanAccId = String(accountId || '').trim();
  const cleanAccGroup = String(accountGroup || '').trim();
  const cleanMessengerPin = normalizeMessengerPin(messengerPin);

  // CHỈ tìm trong tài khoản cá nhân (a.type !== 'fanpage') để tuyệt đối không lưu đè vào bản ghi Fanpage bị ẩn!
  // CHỐNG GHI ĐÈ NICK KHÁC:
  // - Không bao giờ ghi đè nick cũ nếu cUser trùng nhưng email mới hoàn toàn khác email đã lưu của nick cũ (dấu hiệu bắt nhầm cookie nick cũ đang mở sẵn!)
  // - Không bao giờ ghi đè nick cũ nếu email trùng nhưng fbId khác nhau!
  const existingIdx = accounts.findIndex(a => {
    if (!a || a.type === 'fanpage') return false;
    const accFbId = String(a.fbId || '').trim() || parseUniversalCookies(a.cookies || '')['c_user'] || '';
    const accEmail = String(a.email || '').trim().toLowerCase();
    if (cleanAccId && a.id === cleanAccId) {
      if (cleanCUser && accFbId && accFbId !== cleanCUser) return false;
      if (cleanEmail && accEmail && accEmail !== cleanEmail && cleanEmail !== accFbId && accEmail !== cleanCUser) return false;
      return true;
    }
    if (cleanCUser && accFbId && accFbId === cleanCUser) {
      if (cleanEmail && accEmail && accEmail !== cleanEmail && cleanEmail !== cleanCUser && accEmail !== cleanCUser) {
        return false;
      }
      return true;
    }
    if (cleanEmail && accEmail && accEmail === cleanEmail) {
      if (cleanCUser && accFbId && accFbId !== cleanCUser) return false;
      return true;
    }
    return false;
  });
  const isExisting = existingIdx >= 0;
  const nowTs = Date.now();
  // Bảo vệ ID duy nhất: nếu cleanAccId trùng với 1 nick khác không khớp (khác fbId/email), cấp UUID mới!
  const safeNewId = (cleanAccId && !accounts.some(a => a && a.id === cleanAccId)) ? cleanAccId : crypto.randomUUID();

  if (isExisting) {
    const cur = accounts[existingIdx];
    cur.type = 'personal';
    cur.name = name || cur.name;
    if (email) { cur.email = email; cur.emailUpdatedAt = nowTs; }
    if (pass) { cur.password = pass; cur.passwordUpdatedAt = nowTs; }
    if (twoFactor) { cur.twoFactor = twoFactor; cur.twoFactorUpdatedAt = nowTs; }
    if (cleanMessengerPin) { cur.messengerPin = cleanMessengerPin; cur.messengerPinUpdatedAt = nowTs; }
    if (proxy !== null && proxy !== undefined) { cur.proxy = proxy; cur.proxyUpdatedAt = nowTs; }
    if (cookies) cur.cookies = cookies;
    if (token) { cur.token = token; cur.tokenUpdatedAt = nowTs; }
    if (cleanCUser) cur.fbId = cleanCUser;
    if (cleanAccGroup) { cur.accountGroup = cleanAccGroup; cur.accountGroupUpdatedAt = nowTs; }
    cur.status = 'active';
    cur.errorMsg = null;
    cur.lastCookieSync = nowTs;
    cur.addedAt = cur.addedAt || nowTs;
    cur.readdedAt = nowTs;
    if (groups) { cur.groups = groups; cur.groupsUpdatedAt = nowTs; }
    const savedList = await saveAccounts(accounts, { allowReduce: false });
    syncAccountsToCloudImmediately(savedList, { allowReduce: false }).catch(() => {});
    if (cleanAccGroup) {
      loadAccountGroupsList().then(list => {
        if (!list.includes(cleanAccGroup)) saveAccountGroupsList([...list, cleanAccGroup], { restoredGroupName: cleanAccGroup });
      }).catch(() => {});
    }
    return { isExisting: true, account: cur };
  } else {
    const newAcc = {
      id: safeNewId,
      type: 'personal',
      name: name || (cleanCUser ? `FB Nick (${cleanCUser})` : 'Tài khoản FB'),
      email: email || '',
      ...(email ? { emailUpdatedAt: nowTs } : {}),
      password: pass || '',
      ...(pass ? { passwordUpdatedAt: nowTs } : {}),
      twoFactor: twoFactor || null,
      ...(twoFactor ? { twoFactorUpdatedAt: nowTs } : {}),
      messengerPin: cleanMessengerPin,
      ...(cleanMessengerPin ? { messengerPinUpdatedAt: nowTs } : {}),
      proxy: proxy || null,
      ...(proxy ? { proxyUpdatedAt: nowTs } : {}),
      cookies: cookies || '',
      token: token || null,
      ...(token ? { tokenUpdatedAt: nowTs } : {}),
      groups: groups || '',
      ...(groups ? { groupsUpdatedAt: nowTs } : {}),
      accountGroup: cleanAccGroup || '',
      ...(cleanAccGroup ? { accountGroupUpdatedAt: nowTs } : {}),
      addedVia: twoFactor ? 'via' : 'password',
      fbId: cleanCUser || '',
      status: 'active',
      errorMsg: null,
      lastCookieSync: nowTs,
      addedAt: nowTs,
      readdedAt: nowTs
    };
    accounts.push(newAcc);
    const savedList = await saveAccounts(accounts, { allowReduce: false });
    syncAccountsToCloudImmediately(savedList, { allowReduce: false }).catch(() => {});
    if (cleanAccGroup) {
      loadAccountGroupsList().then(list => {
        if (!list.includes(cleanAccGroup)) saveAccountGroupsList([...list, cleanAccGroup], { restoredGroupName: cleanAccGroup });
      }).catch(() => {});
    }
    return { isExisting: false, account: newAcc };
  }
}

// ── Add account via PASSWORD ──────────────────────────────────────────────────
$('loginBtn').onclick = async () => {
  if ($('loginBtn').disabled) return;
  const name   = $('accName').value.trim();
  const email  = $('fbEmail').value.trim();
  const pass   = $('fbPass').value;
  const twoFactor = $('fb2FA')?.value?.trim() || null;
  const messengerPin = normalizeMessengerPin($('fbMessengerPin')?.value);
  const proxyRaw  = $('fbProxy')?.value?.trim() || null;
  const normalizedProxy = proxyRaw ? normalizeProxyString(proxyRaw) : null;
  if (proxyRaw && !normalizedProxy) {
    msg('Định dạng Proxy không hợp lệ. Vui lòng nhập: IP:Port hoặc IP:Port:User:Pass!', 'err');
    const ps = $('passProxyStatus');
    if (ps) {
      ps.style.display = 'block';
      ps.style.background = '#fef2f2';
      ps.style.color = '#b91c1c';
      ps.style.border = '1px solid #fecaca';
      ps.textContent = '❌ Định dạng Proxy không hợp lệ. VD: 160.250.59.145:30146:user:pass hoặc IP:Port';
    }
    return;
  }
  const groups = $('accGroups')?.value?.trim() || '';
  const accountGroup = getSelectedOrTypedAccountGroup();

  if (!name)  { msg('Hãy nhập tên hiển thị.', 'err'); return; }
  if (!email) { msg('Hãy nhập email / số điện thoại.', 'err'); return; }
  if (!pass)  { msg('Hãy nhập mật khẩu.', 'err'); return; }
  if (groups) {
    try { validateGroups(groups); } catch(e) { msg(e.message, 'err'); return; }
  }

  // Ghi nhận phiên Facebook cũ đang mở trên Chrome (nếu có) trước khi bấm đăng nhập
  // để vòng quét cookie TUYỆT ĐỐI KHÔNG bắt nhầm cookie nick cũ rồi ghi đè mất nick mới!
  let preLoginCUser = '';
  try {
    const preSess = await getCurrentFacebookSession();
    if (preSess?.hasSession && preSess.cUser) {
      preLoginCUser = String(preSess.cUser).trim();
    }
  } catch (_) {}

  // Show progress
  $('loginProgress').classList.add('show');
  $('loginBtn').disabled = true;
  $('msg').textContent = '';
  ['step1','step2','step3','step4','step5'].forEach(s => setStep(s, 'wait'));
  const el2fa = $('step_2fa');
  if (el2fa) { el2fa.style.display = 'none'; el2fa.className = 'step-wait'; }
  $('progressTitle').textContent = '🔄 Đang đăng nhập...';

  setStep('step1', 'active');

  let isDone = false;
  let loginCmdSettled = false;
  let pollInterval = null;
  const loginStartedAt = Date.now();
  const flowState = {
    sessionClearedSeen: !preLoginCUser,
    loginSubmittedSeen: false
  };
  _activeLoginFlowState = flowState;

  const cleanupProgress = (keepPolling = false) => {
    if (!keepPolling && pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (!keepPolling && _activeLoginFlowState === flowState) {
      _activeLoginFlowState = null;
    }
    $('loginBtn').disabled = false;
  };

  const finishLoginSuccessfully = async (cookies, cUser, token = null, accountId = null) => {
    if (isDone) return;
    isDone = true;
    cleanupProgress(false);

    ['step1','step2','step3','step4'].forEach(s => setStep(s, 'done'));
    if (el2fa && el2fa.style.display !== 'none') el2fa.className = 'step-done';
    setStep('step5', 'active');

    const saveRes = await saveOrUpdateAccountRecord({
      accountId,
      name,
      email,
      pass,
      twoFactor,
      messengerPin,
      proxy: normalizedProxy,
      cookies,
      token,
      cUser,
      groups,
      accountGroup
    });

    setStep('step5', 'done');
    $('progressTitle').textContent = saveRes.isExisting
      ? '✅ Đăng nhập & cập nhật tài khoản thành công!'
      : '✅ Đăng nhập & thêm tài khoản thành công!';

    msg(saveRes.isExisting
      ? `🔄 Đã cập nhật tài khoản "${name}" với Mật khẩu, Cookies và Proxy mới!`
      : `✅ Đã thêm tài khoản "${name}" (FB ID: ${cUser || 'OK'})!`, 'ok');

    // Clear form
    $('accName').value = '';
    $('fbEmail').value = '';
    $('fbPass').value  = '';
    if ($('fb2FA')) $('fb2FA').value = '';
    if ($('fbMessengerPin')) $('fbMessengerPin').value = '';
    if ($('fbProxy')) $('fbProxy').value = '';
    if ($('passProxyStatus')) $('passProxyStatus').style.display = 'none';
    if ($('accGroups')) $('accGroups').value = '';
    if ($('accGroupSelect')) $('accGroupSelect').value = '';
    if ($('accGroupNewInput')) {
      $('accGroupNewInput').value = '';
      $('accGroupNewInput').style.display = 'none';
      if ($('accGroupSelect')) $('accGroupSelect').style.display = 'block';
    }
    if ($('btnToggleNewGroupInput')) $('btnToggleNewGroupInput').textContent = '➕ Nhóm mới';

    setTimeout(() => {
      $('loginProgress').classList.remove('show');
      $('progressTitle').textContent = 'Đang đăng nhập…';
      ['step1','step2','step3','step4','step5'].forEach(s => setStep(s, 'wait'));
      if (el2fa) { el2fa.style.display = 'none'; el2fa.className = 'step-wait'; }
    }, 2500);

    await render();
  };

  // Nút 1: Hủy chờ đăng nhập
  const btnCancel = $('btnCancelLoginProgress');
  if (btnCancel) {
    btnCancel.onclick = () => {
      if (isDone) return;
      isDone = true;
      cleanupProgress(false);
      $('loginProgress').classList.remove('show');
      msg('Đã dừng chờ đăng nhập.', 'ok');
    };
  }

  // Nút 2: Bấm lấy Cookie ngay lập tức khi tab Facebook đã đăng nhập
  const btnForce = $('btnForceCaptureCookie');
  if (btnForce) {
    btnForce.onclick = async () => {
      if (isDone) return;
      btnForce.disabled = true;
      const prevText = btnForce.textContent;
      btnForce.textContent = '⏳ Đang quét cookie từ Chrome...';
      try {
        const sess = await getCurrentFacebookSession();
        if (sess.hasSession) {
          await finishLoginSuccessfully(sess.cookieStr, sess.cUser);
          return;
        } else {
          msg('Chưa tìm thấy phiên Facebook (c_user) trên trình duyệt. Vui lòng kiểm tra tab Facebook đã đăng nhập thành công chưa nhé!', 'err');
        }
      } catch (err) {
        msg('Lỗi quét cookie: ' + err.message, 'err');
      } finally {
        btnForce.disabled = false;
        btnForce.textContent = prevText;
      }
    };
  }

  // Vòng quét cookie dự phòng (CHỈ chấp nhận cookie mới SAU KHI phiên nick cũ đã bị xóa sạch và đã có đủ c_user + xs)
  pollInterval = setInterval(async () => {
    if (isDone) return;
    try {
      const sess = await getCurrentFacebookSession();
      if (!sess.hasSession) {
        // Đã thấy Chrome xóa sạch cookie cũ!
        flowState.sessionClearedSeen = true;
        return;
      }
      if (!sess.hasAuthSession) return;
      const curCUser = String(sess.cUser || '').trim();
      const elapsed = Date.now() - loginStartedAt;
      const isDifferentUser = Boolean(preLoginCUser && curCUser && curCUser !== preLoginCUser);

      // Chặn tuyệt đối việc bắt nhầm cookie của nick cũ trước khi worker kịp xóa session cũ!
      if (!flowState.sessionClearedSeen && !isDifferentUser) {
        return;
      }
      // Nếu DO_LOGIN vẫn đang chạy bước lấy token & cookies đầy đủ (<12s), ưu tiên đợi DO_LOGIN trả kết quả hoàn chỉnh
      if (!loginCmdSettled && elapsed < 12000) {
        return;
      }
      // Nếu là cùng UID cũ đăng nhập lại, chỉ chấp nhận sau khi đã qua bước xóa phiên + gửi form (ít nhất 4s)
      if (!isDifferentUser && (!flowState.loginSubmittedSeen || elapsed < 4000)) {
        return;
      }
      if (elapsed < 3500) return;

      await finishLoginSuccessfully(sess.cookieStr, curCUser);
    } catch (_) {}
  }, 2000);

  try {
    // Gửi lệnh DO_LOGIN tới Extension Background Worker (kèm autoSaveNewAccount: true làm lưới an toàn kép)
    const loginCmd = sendExtensionCommand({
      type: 'DO_LOGIN',
      accountName: name,
      email,
      password: pass,
      twoFactor,
      messengerPin,
      proxy: normalizedProxy,
      groups,
      preLoginCUser,
      autoSaveNewAccount: true,
      keepSession: true,
      openFacebookTab: true
    }).finally(() => {
      loginCmdSettled = true;
    });

    // Dù timeoutGuard có chạm ngưỡng trước, nếu DO_LOGIN hoàn tất trễ hơn vẫn tự động lưu nick mới!
    loginCmd.then(async (lateRes) => {
      if (!isDone && lateRes && lateRes.ok && lateRes.cookies) {
        await finishLoginSuccessfully(lateRes.cookies, lateRes.cUser, lateRes.token, lateRes.accountId);
      }
    }).catch(() => {});

    // Nâng ngưỡng chờ lên 125 giây (khớp với thời gian chờ 2FA của worker.js)
    const timeoutGuard = new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 125000));
    const result = await Promise.race([loginCmd, timeoutGuard]).catch(e => ({ ok: false, error: e?.message }));

    if (result && result.ok && result.cookies) {
      await finishLoginSuccessfully(result.cookies, result.cUser, result.token, result.accountId);
      return;
    }

    // Nếu lệnh DO_LOGIN kết thúc hoặc timeout nhưng chưa xong:
    if (!isDone) {
      // Quét session 1 lần nữa (CHỈ lấy nếu phiên cũ đã được xóa hoặc là UID khác và đủ c_user + xs)
      const finalSess = await getCurrentFacebookSession();
      const finalCUser = String(finalSess.cUser || '').trim();
      const canUseFinalSess = Boolean(
        finalSess.hasAuthSession &&
        (flowState.sessionClearedSeen || (preLoginCUser && finalCUser && finalCUser !== preLoginCUser))
      );
      if (canUseFinalSess) {
        await finishLoginSuccessfully(finalSess.cookieStr, finalCUser);
        return;
      }

      // Vẫn lưu bản nháp tài khoản (không ghi đè Fanpage) để user không mất thông tin
      const accounts = await loadAccounts();
      const cleanEmail = email.trim().toLowerCase();
      const existingIdx = accounts.findIndex(a => a && a.type !== 'fanpage' && a.email && a.email.trim().toLowerCase() === cleanEmail);
      const isExisting = existingIdx >= 0;

      const nowDraftTs = Date.now();
      if (isExisting) {
        accounts[existingIdx].name = name || accounts[existingIdx].name;
        accounts[existingIdx].password = pass;
        accounts[existingIdx].passwordUpdatedAt = nowDraftTs;
        if (twoFactor) { accounts[existingIdx].twoFactor = twoFactor; accounts[existingIdx].twoFactorUpdatedAt = nowDraftTs; }
        if (messengerPin) { accounts[existingIdx].messengerPin = messengerPin; accounts[existingIdx].messengerPinUpdatedAt = nowDraftTs; }
        if (normalizedProxy !== null) { accounts[existingIdx].proxy = normalizedProxy; accounts[existingIdx].proxyUpdatedAt = nowDraftTs; }
        if (groups) { accounts[existingIdx].groups = groups; accounts[existingIdx].groupsUpdatedAt = nowDraftTs; }
        if (accountGroup) { accounts[existingIdx].accountGroup = accountGroup; accounts[existingIdx].accountGroupUpdatedAt = nowDraftTs; }
        accounts[existingIdx].addedAt = accounts[existingIdx].addedAt || nowDraftTs;
        accounts[existingIdx].readdedAt = nowDraftTs;
        await saveAccounts(accounts);
      } else {
        const detectedFbId = email.match(/^\d+$/) ? email : '';
        accounts.push({
          id: crypto.randomUUID(),
          type: 'personal',
          name,
          email,
          ...(email ? { emailUpdatedAt: nowDraftTs } : {}),
          password: pass,
          ...(pass ? { passwordUpdatedAt: nowDraftTs } : {}),
          twoFactor: twoFactor || null,
          ...(twoFactor ? { twoFactorUpdatedAt: nowDraftTs } : {}),
          messengerPin: messengerPin || null,
          ...(messengerPin ? { messengerPinUpdatedAt: nowDraftTs } : {}),
          proxy: normalizedProxy,
          ...(normalizedProxy ? { proxyUpdatedAt: nowDraftTs } : {}),
          cookies: '',
          token: null,
          groups,
          ...(groups ? { groupsUpdatedAt: nowDraftTs } : {}),
          accountGroup: accountGroup || '',
          ...(accountGroup ? { accountGroupUpdatedAt: nowDraftTs } : {}),
          addedVia: twoFactor ? 'via' : 'password',
          fbId: detectedFbId,
          lastCookieSync: nowDraftTs,
          addedAt: nowDraftTs,
          readdedAt: nowDraftTs
        });
        await saveAccounts(accounts);
      }
      syncAccountsToCloudImmediately(accounts, { allowReduce: false }).catch(() => {});

      // Giữ bảng chờ & vòng quét mở để user hoàn tất đăng nhập thủ công là tự bắt cookie ngay
      setStep('step1', 'done');
      setStep('step2', 'done');
      $('progressTitle').textContent = '⚠️ Hãy đăng nhập trên tab Facebook vừa mở...';
      const errDetail = (result && result.error && !result.timeout) ? ` (${result.error})` : '';
      msg(`⚠️ Tab Facebook đã mở${errDetail}. Khi bạn đã vào được trang Facebook, hệ thống sẽ tự bắt hoặc bạn bấm nút xanh: [⚡ Tab Facebook đã đăng nhập? Bấm lấy Cookie ngay] phía trên!`, 'err');
      await render();
    }
  } catch (e) {
    if (!isDone) {
      cleanupProgress(false);
      $('loginProgress').classList.remove('show');
      msg('❌ ' + e.message, 'err');
    }
  } finally {
    // CHỈ tắt vòng quét nếu đã xong; nếu user đang đăng nhập tay trên tab thì giữ vòng quét tiếp tục chạy
    cleanupProgress(!isDone);
  }
};

$('clearPassFormBtn').onclick = () => {
  $('fbEmail').value = '';
  $('fbPass').value  = '';
  if ($('fb2FA')) $('fb2FA').value = '';
  if ($('fbMessengerPin')) $('fbMessengerPin').value = '';
  if ($('fbProxy')) $('fbProxy').value = '';
  if ($('passProxyStatus')) $('passProxyStatus').style.display = 'none';
  if ($('accGroups')) $('accGroups').value = '';
  if ($('accGroupSelect')) $('accGroupSelect').value = '';
  if ($('accGroupNewInput')) {
    $('accGroupNewInput').value = '';
    $('accGroupNewInput').style.display = 'none';
    if ($('accGroupSelect')) $('accGroupSelect').style.display = 'block';
  }
  if ($('btnToggleNewGroupInput')) $('btnToggleNewGroupInput').textContent = '➕ Nhóm mới';
  $('msg').textContent = '';
  $('loginProgress').classList.remove('show');
};

// ── Lấy Token & Cookies tự động từ Facebook đang mở trên Chrome ──────────────
const fetchBtn = $('fetchTokenCookieBtn') || $('fetchCurrentCookieBtn');
if (fetchBtn) {
  fetchBtn.onclick = async () => {
    const origText = fetchBtn.textContent;
    fetchBtn.disabled = true;
    fetchBtn.textContent = '⏳ Đang quét Facebook...';
    msg('⏳ Đang quét phiên Facebook, lấy Token và Cookies...');

    try {
      // 1. Quét cookies hiện tại trên Chrome
      let allCookies = [];
      const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
      let extCookieStr = '';
      let extCUser = '';

      if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
        try {
          const extResp = await window.chrome.runtime.sendToExtension({ type: 'GET_FACEBOOK_COOKIES' });
          if (extResp?.ok && extResp.cookieStr) {
            extCookieStr = extResp.cookieStr;
            extCUser = extResp.cUser;
          }
        } catch (_) {}
      }

      if (!extCookieStr) {
        allCookies = (await chrome.cookies.getAll({})).filter(c =>
          c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
        );
      }

      const cookieMap = new Map();
      for (const ck of allCookies) {
        if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
          cookieMap.set(ck.name, ck);
        }
      }
      const cUser = extCUser || cookieMap.get('c_user')?.value;
      if (!cUser && !extCookieStr) {
        msg('Chưa tìm thấy phiên đăng nhập Facebook trên Chrome. Hãy mở tab facebook.com đăng nhập nick trước!', 'err');
        return;
      }

      const cookieStr = extCookieStr || [...cookieMap.values()].map(c => `${c.name}=${c.value}`).join('; ');

      // 2. Lấy Token EAAG (Business) và Token EAAB (Ads) từ Facebook (theo cơ chế Get Token Cookie)
      fetchBtn.textContent = '⏳ Đang lấy Token EAAG & EAAB...';
      const [tokenEAAG, tokenEAAB] = await Promise.all([
        fetchTokenEAAG().catch(() => null),
        fetchTokenEAAB().catch(() => null)
      ]);
      const activeToken = tokenEAAG || tokenEAAB;

      // 3. Lấy thông tin tài khoản (Tên & Avatar) từ Graph API hoặc cookies
      let accountName = '';
      if (activeToken) {
        const profile = await fetchProfileByToken(activeToken);
        if (profile.ok && profile.name) {
          accountName = profile.name;
        }
      }

      if (!accountName) {
        accountName = `FB Nick (${cUser})`;
      }

      // 4. Điền vào Form
      if (!$('accName').value.trim()) {
        $('accName').value = accountName;
      }

      // Chuỗi lưu trữ đầy đủ: cookie hoặc cookie|token
      const combinedStr = activeToken ? `${cookieStr}|${activeToken}` : cookieStr;
      $('accCookies').value = combinedStr;

      // 5. Hiển thị thông tin Token đã lấy được
      const tokenBadge = $('tokenBadge');
      const tokenInfoBox = $('tokenInfoBox');
      const tokenInfoContent = $('tokenInfoContent');

      if (tokenBadge) {
        tokenBadge.style.display = 'inline-block';
        tokenBadge.className = 'badge badge-ok';
        tokenBadge.textContent = activeToken ? `Có Token & Cookies` : `Có Cookies`;
      }

      if (tokenInfoBox && tokenInfoContent) {
        tokenInfoBox.style.display = 'block';
        tokenInfoContent.innerHTML = `
          <div><b>Tài khoản:</b> ${accountName} (FB ID: <code>${cUser}</code>)</div>
          ${tokenEAAG ? `<div><b>Token EAAG (Business):</b> <code>${tokenEAAG.slice(0, 25)}...${tokenEAAG.slice(-10)}</code></div>` : ''}
          ${tokenEAAB ? `<div><b>Token EAAB (Ads):</b> <code>${tokenEAAB.slice(0, 25)}...${tokenEAAB.slice(-10)}</code></div>` : ''}
          <div><b>Cookies:</b> Đã bắt đầy đủ <code>${cookieMap.size}</code> cookies hợp lệ</div>
        `;
      }

      msg(`✅ Đã lấy thành công Token & Cookies cho "${accountName}" (FB ID: ${cUser})! Bấm "➕ Thêm & Đăng nhập".`);
    } catch (e) {
      msg('❌ Lỗi: ' + e.message, 'err');
    } finally {
      fetchBtn.disabled = false;
      fetchBtn.textContent = origText;
    }
  };
}

// ── Kiểm tra VIA, Token & Cookies thời gian thực khi dán vào ô ───────────────
if ($('accCookies')) {
  $('accCookies').oninput = async () => {
    const val = $('accCookies').value.trim();
    const tokenBadge = $('tokenBadge');
    const tokenInfoBox = $('tokenInfoBox');
    const tokenInfoContent = $('tokenInfoContent');

    if (!val) {
      if (tokenBadge) tokenBadge.style.display = 'none';
      if (tokenInfoBox) tokenInfoBox.style.display = 'none';
      return;
    }

    const parsed = parseViaString(val);
    const details = [];

    // 1. Nhận diện UID
    if (parsed.uid) {
      details.push(`<div><b>UID / Tài khoản:</b> <code>${parsed.uid}</code></div>`);
    }

    // 2. Nhận diện Password
    if (parsed.password) {
      details.push(`<div><b>Mật khẩu:</b> <code>${'•'.repeat(Math.min(8, parsed.password.length))}</code></div>`);
    }

    // 3. Nhận diện 2FA Secret Key
    if (parsed.twoFactor) {
      const otp = await generate2FACode(parsed.twoFactor);
      details.push(`<div><b>Mã 2FA Key:</b> <code>${parsed.twoFactor.slice(0, 10)}...</code> &nbsp;<b>Mã 6 số hiện tại:</b> <b style="color:#ea580c;font-size:13px">${otp || '...'}</b> <span style="font-size:10px;color:#059669;font-weight:600">(Tự động giải mã)</span></div>`);
    }

    // 4. Nhận diện Cookies
    if (parsed.cookies) {
      const ckStatus = hasCompleteFacebookCookies(parsed.cookieObj)
        ? '<span style="color:#059669;font-weight:700">Đầy đủ (c_user, xs, sb)</span>'
        : '<span style="color:#d97706;font-weight:700">Thiếu sb/cũ (Hệ thống sẽ tự động dùng Pass+2FA để lấy Cookie chuẩn 100%)</span>';
      details.push(`<div><b>Cookies:</b> ${ckStatus}</div>`);
    }

    // 5. Nhận diện Token & Kiểm tra Graph API
    let tokenStatusText = '';
    if (parsed.token) {
      const profile = await fetchProfileByToken(parsed.token);
      if (profile.ok) {
        tokenStatusText = `Token sống (${profile.name})`;
        details.push(`<div><b>Mã Token:</b> <code>${parsed.token.slice(0, 20)}...</code> &nbsp;<span style="color:#059669;font-weight:700">Hoạt động tốt (${profile.name})</span></div>`);
        if (!$('accName').value.trim()) {
          $('accName').value = profile.name;
        }
      } else {
        tokenStatusText = 'Token cũ / hết hạn';
        details.push(`<div><b>Mã Token:</b> <code>${parsed.token.slice(0, 20)}...</code> &nbsp;<span style="color:#d97706;font-weight:600">Hết hạn (Sẽ tự động cấp Token mới sau khi đăng nhập)</span></div>`);
      }
    }

    // 6. Nhận diện Email / Hotmail
    if (parsed.email) {
      details.push(`<div><b>Email phụ:</b> <code>${parsed.email}</code></div>`);
    }

    // 7. Nhận diện Proxy riêng nếu có trong chuỗi VIA
    if (parsed.proxy) {
      if ($('accProxy') && !$('accProxy').value) {
        $('accProxy').value = parsed.proxy;
      }
      details.push(`<div><b>Proxy riêng:</b> <code>${formatProxyDisplay(parsed.proxy)}</code> &nbsp;<span style="color:#059669;font-weight:700">✓ Đã nhận diện</span></div>`);
    }

    // Cập nhật Badge
    if (tokenBadge) {
      tokenBadge.style.display = 'inline-block';
      if (parsed.type === 'via') {
        tokenBadge.className = 'badge badge-ok';
        tokenBadge.textContent = 'Nhận diện định dạng VIA chuẩn';
      } else if (parsed.token) {
        tokenBadge.className = tokenStatusText.includes('✓') ? 'badge badge-ok' : 'badge badge-warn';
        tokenBadge.textContent = tokenStatusText;
      } else if (parsed.cookies) {
        tokenBadge.className = 'badge badge-ok';
        tokenBadge.textContent = 'Định dạng Cookies';
      }
    }

    // Cập nhật Tên nick nếu chưa có
    if (!$('accName').value.trim() && parsed.uid) {
      $('accName').value = `Nick FB (${parsed.uid})`;
    }

    if (tokenInfoBox && tokenInfoContent) {
      if (details.length > 0) {
        tokenInfoBox.style.display = 'block';
        tokenInfoContent.innerHTML = details.join('');
      } else {
        tokenInfoBox.style.display = 'none';
      }
    }
  };
}

// ── Thêm tài khoản bằng VIA, Token hoặc Cookies ──────────────────────────────
$('addCookieBtn').onclick = async () => {
  const addBtn = $('addCookieBtn');
  const origBtnText = addBtn.textContent;
  let name      = $('accName').value.trim();
  const rawInput  = $('accCookies').value.trim();
  const groups    = $('accGroups')?.value?.trim() || '';
  const accountGroup = getSelectedOrTypedAccountGroup();
  const autoLogin = $('autoLoginAfterAdd') ? $('autoLoginAfterAdd').checked : true;

  if (!rawInput)  { msg('Hãy nhập mã Token, Cookies hoặc chuỗi VIA.', 'err'); return; }

  addBtn.disabled = true;
  addBtn.textContent = '⏳ Đang xử lý...';

  try {
    const parsed = parseViaString(rawInput);
    let cookieObj = parsed.cookieObj || {};
    let cUser = parsed.uid || cookieObj['c_user'] || '';
    let token = parsed.token || null;
    let finalCookieStr = parsed.cookies || '';
    const password = parsed.password || null;
    const twoFactor = parsed.twoFactor || null;
    const messengerPin = normalizeMessengerPin($('cookieMessengerPin')?.value);
    const proxyRaw = $('accProxy')?.value?.trim() || parsed.proxy || null;
    const normalizedProxy = proxyRaw ? normalizeProxyString(proxyRaw) : null;
    if ($('accProxy')?.value?.trim() && !normalizedProxy) {
      msg('Định dạng Proxy không hợp lệ. Vui lòng nhập: IP:Port hoặc IP:Port:User:Pass!', 'err');
      const cs = $('cookieProxyStatus');
      if (cs) {
        cs.style.display = 'block';
        cs.style.background = '#fef2f2';
        cs.style.color = '#b91c1c';
        cs.style.border = '1px solid #fecaca';
        cs.textContent = '❌ Định dạng Proxy không hợp lệ. VD: 160.250.59.145:30146:user:pass hoặc IP:Port';
      }
      return;
    }

    if (groups) {
      try { validateGroups(groups); } catch (e) { msg(e.message, 'err'); return; }
    }

    // 1. Nếu có token: thử kiểm tra xem có sống không
    let isTokenAlive = false;
    if (token) {
      const profile = await fetchProfileByToken(token);
      if (profile.ok) {
        isTokenAlive = true;
        if (!name) name = profile.name;
        if (!cUser) cUser = profile.id;
      }
    }

    const hasCompleteCookies = hasCompleteFacebookCookies(cookieObj);
    const hasBasicAuthCookies = Boolean(cookieObj['c_user'] && cookieObj['xs']);
    let didAutoLoginOk = false;
    let autoLoginError = '';

    // 2. Tự động đăng nhập bằng Pass + 2FA khi VIA chưa có Cookies hoặc Cookies thiếu sb / bị cắt cũ
    if (password && (cUser || parsed.email) && !hasCompleteCookies && (autoLogin || !hasBasicAuthCookies)) {
      msg(`⏳ VIA chưa có Cookies chuẩn (hoặc thiếu sb/cũ). Đang tự động đăng nhập Facebook bằng mật khẩu & 2FA...`);
      addBtn.textContent = '⏳ Đang đăng nhập Facebook...';

      try {
        const loginRes = await sendExtensionCommand({
          type: 'DO_LOGIN',
          email: cUser || parsed.email,
          password: password,
          twoFactor: twoFactor,
          proxy: normalizedProxy,
          keepSession: autoLogin,
          openFacebookTab: autoLogin
        });

        if (loginRes?.ok && loginRes.cookies) {
          didAutoLoginOk = true;
          finalCookieStr = loginRes.cookies;
          cookieObj = parseUniversalCookies(finalCookieStr);
          cUser = loginRes.cUser || cUser;
          if (loginRes.token) token = loginRes.token;
        } else {
          autoLoginError = loginRes?.error || 'Không thể tự động đăng nhập Facebook';
          console.warn('[AddVIA] Auto login không thành công, tiếp tục lưu dữ liệu VIA:', autoLoginError);
        }
      } catch (loginErr) {
        autoLoginError = loginErr?.message || 'Lỗi kết nối Extension';
        console.warn('[AddVIA] Lỗi gọi DO_LOGIN:', loginErr);
      }
    }

    if (!name) name = `Nick FB (${cUser || 'Mới'})`;

    const accounts = await loadAccounts();
    // Kiểm tra xem tài khoản này đã có trong danh sách chưa (CHỈ khớp trong nick cá nhân, không đụng Fanpage và không ghi đè nick khác fbId/email)
    const existingIdx = accounts.findIndex(a => {
      if (!a || a.type === 'fanpage') return false;
      const accFbId = String(a.fbId || '').trim() || parseUniversalCookies(a.cookies || '')['c_user'] || '';
      const accEmail = String(a.email || '').trim().toLowerCase();
      const parsedEmail = String(parsed.email || '').trim().toLowerCase();
      if (cUser && accFbId && accFbId === String(cUser).trim()) {
        if (parsedEmail && accEmail && accEmail !== parsedEmail && parsedEmail !== String(cUser).trim() && accEmail !== String(cUser).trim()) return false;
        return true;
      }
      if (parsedEmail && accEmail && accEmail === parsedEmail) {
        if (cUser && accFbId && accFbId !== String(cUser).trim()) return false;
        return true;
      }
      return false;
    });

    const nowCookieTs = Date.now();
    let accId;
    if (existingIdx >= 0) {
      accounts[existingIdx].type = 'personal';
      accounts[existingIdx].name = name;
      if (finalCookieStr) accounts[existingIdx].cookies = finalCookieStr;
      if (token) { accounts[existingIdx].token = token; accounts[existingIdx].tokenUpdatedAt = nowCookieTs; }
      if (password) { accounts[existingIdx].password = password; accounts[existingIdx].passwordUpdatedAt = nowCookieTs; }
      if (twoFactor) { accounts[existingIdx].twoFactor = twoFactor; accounts[existingIdx].twoFactorUpdatedAt = nowCookieTs; }
      if (messengerPin) { accounts[existingIdx].messengerPin = messengerPin; accounts[existingIdx].messengerPinUpdatedAt = nowCookieTs; }
      if (normalizedProxy !== null) { accounts[existingIdx].proxy = normalizedProxy; accounts[existingIdx].proxyUpdatedAt = nowCookieTs; }
      if (cUser) accounts[existingIdx].fbId = cUser;
      if (cUser || parsed.email) {
        accounts[existingIdx].email = cUser || parsed.email || accounts[existingIdx].email;
        accounts[existingIdx].emailUpdatedAt = nowCookieTs;
      }
      accounts[existingIdx].lastCookieSync = nowCookieTs;
      accounts[existingIdx].addedAt = accounts[existingIdx].addedAt || nowCookieTs;
      accounts[existingIdx].readdedAt = nowCookieTs;
      if (groups) { accounts[existingIdx].groups = groups; accounts[existingIdx].groupsUpdatedAt = nowCookieTs; }
      if (accountGroup) { accounts[existingIdx].accountGroup = accountGroup; accounts[existingIdx].accountGroupUpdatedAt = nowCookieTs; }
      accId = accounts[existingIdx].id;
      const savedList = await saveAccounts(accounts, { allowReduce: false });
      syncAccountsToCloudImmediately(savedList, { allowReduce: false }).catch(() => {});
      if (accountGroup) {
        loadAccountGroupsList().then(list => {
          if (!list.includes(accountGroup)) saveAccountGroupsList([...list, accountGroup], { restoredGroupName: accountGroup });
        }).catch(() => {});
      }
      msg(`🔄 Đã cập nhật tài khoản "${name}" (FB ID: ${cUser || 'N/A'})!`);
    } else {
      accId = crypto.randomUUID();
      const resolvedEmailVal = cUser || parsed.email || '';
      accounts.push({
        id: accId,
        type: 'personal',
        name,
        email: resolvedEmailVal,
        ...(resolvedEmailVal ? { emailUpdatedAt: nowCookieTs } : {}),
        password: password,
        ...(password ? { passwordUpdatedAt: nowCookieTs } : {}),
        twoFactor: twoFactor,
        ...(twoFactor ? { twoFactorUpdatedAt: nowCookieTs } : {}),
        messengerPin: messengerPin,
        ...(messengerPin ? { messengerPinUpdatedAt: nowCookieTs } : {}),
        proxy: normalizedProxy,
        ...(normalizedProxy ? { proxyUpdatedAt: nowCookieTs } : {}),
        cookies: finalCookieStr || '',
        token: token || null,
        ...(token ? { tokenUpdatedAt: nowCookieTs } : {}),
        groups,
        ...(groups ? { groupsUpdatedAt: nowCookieTs } : {}),
        accountGroup: accountGroup || '',
        ...(accountGroup ? { accountGroupUpdatedAt: nowCookieTs } : {}),
        addedVia: (password && twoFactor) ? 'via' : (token ? 'token' : 'cookies'),
        fbId: cUser || '',
        lastCookieSync: nowCookieTs,
        addedAt: nowCookieTs,
        readdedAt: nowCookieTs
      });
      const savedList = await saveAccounts(accounts, { allowReduce: false });
      syncAccountsToCloudImmediately(savedList, { allowReduce: false }).catch(() => {});
      if (accountGroup) {
        loadAccountGroupsList().then(list => {
          if (!list.includes(accountGroup)) saveAccountGroupsList([...list, accountGroup], { restoredGroupName: accountGroup });
        }).catch(() => {});
      }
    }

    // 3. Tự động nạp cookies và đăng nhập Facebook trên Chrome nếu được chọn
    if (autoLogin) {
      if (didAutoLoginOk) {
        msg(`✅ Đã tự động đăng nhập Facebook bằng VIA/2FA và lưu "${name}" (FB ID: ${cUser || 'N/A'}) thành công!`);
      } else if (autoLoginError && !hasCompleteFacebookCookies(cookieObj)) {
        msg(`⚠️ Đã lưu tài khoản "${name}", nhưng tự động đăng nhập thất bại: ${autoLoginError}`, 'err');
      } else if (finalCookieStr && (cookieObj['c_user'] && cookieObj['xs'])) {
        msg(`⏳ Đang nạp phiên đăng nhập Facebook cho "${name}"...`);
        const res = await activateSessionWithFallback(accId, true);
        if (res?.ok) {
          if (res.autoRelogged && res.cookies) {
            const refreshedAccs = await loadAccounts();
            const targetAcc = refreshedAccs.find(a => a.id === accId);
            if (targetAcc && !isCUserOwnedByAnotherAccount(refreshedAccs, targetAcc.id, res.cUser, targetAcc.email)) {
              targetAcc.cookies = res.cookies;
              if (res.cUser && res.cUser !== 'N/A') targetAcc.fbId = res.cUser;
              targetAcc.lastCookieSync = Date.now();
              await saveAccounts(refreshedAccs);
            }
          }
          msg(`✅ Đã nạp và tự động đăng nhập Facebook thành công cho "${name}" (FB ID: ${res.cUser || cUser})!`);
        } else {
          msg(`❌ Đã lưu tài khoản "${name}", nhưng đăng nhập Facebook thất bại: ${res?.error || 'Cookies không hợp lệ'}`, 'err');
        }
      } else {
        msg(`⚠️ Đã thêm tài khoản "${name}", chưa đủ dữ liệu đăng nhập tự động (${autoLoginError || 'thiếu Cookies/Pass'}).`, 'err');
      }
    } else {
      msg(`✅ Đã thêm tài khoản "${name}" (FB ID: ${cUser || 'N/A'}) thành công!`);
    }

    $('accName').value = '';
    $('accCookies').value = '';
    if ($('cookieMessengerPin')) $('cookieMessengerPin').value = '';
    if ($('accProxy')) $('accProxy').value = '';
    if ($('cookieProxyStatus')) $('cookieProxyStatus').style.display = 'none';
    if ($('accGroups')) $('accGroups').value = '';
    if ($('accGroupSelect')) $('accGroupSelect').value = '';
    if ($('accGroupNewInput')) {
      $('accGroupNewInput').value = '';
      $('accGroupNewInput').style.display = 'none';
      if ($('accGroupSelect')) $('accGroupSelect').style.display = 'block';
    }
    if ($('btnToggleNewGroupInput')) $('btnToggleNewGroupInput').textContent = '➕ Nhóm mới';
    if ($('tokenBadge')) $('tokenBadge').style.display = 'none';
    if ($('tokenInfoBox')) $('tokenInfoBox').style.display = 'none';
    render();
  } catch (err) {
    msg('❌ Lỗi: ' + err.message, 'err');
  } finally {
    addBtn.disabled = false;
    addBtn.textContent = origBtnText;
  }
};

$('clearCookieFormBtn').onclick = () => {
  $('accCookies').value = '';
  if ($('cookieMessengerPin')) $('cookieMessengerPin').value = '';
  if ($('accProxy')) $('accProxy').value = '';
  if ($('cookieProxyStatus')) $('cookieProxyStatus').style.display = 'none';
  if ($('accGroups')) $('accGroups').value  = '';
  if ($('accGroupSelect')) $('accGroupSelect').value = '';
  if ($('accGroupNewInput')) {
    $('accGroupNewInput').value = '';
    $('accGroupNewInput').style.display = 'none';
    if ($('accGroupSelect')) $('accGroupSelect').style.display = 'block';
  }
  if ($('btnToggleNewGroupInput')) $('btnToggleNewGroupInput').textContent = '➕ Nhóm mới';
  $('msg').textContent  = '';
  if ($('tokenBadge')) $('tokenBadge').style.display = 'none';
  if ($('tokenInfoBox')) $('tokenInfoBox').style.display = 'none';
};

// ── Modal Quản lý Nhóm tài khoản Facebook ──────────────────────────────────────
function openManageAccountGroupsModal() {
  let overlay = document.getElementById('manageAccountGroupsModal');
  if (overlay) overlay.remove();

  overlay = document.createElement('div');
  overlay.id = 'manageAccountGroupsModal';
  overlay.className = 'rename-modal-overlay';
  overlay.innerHTML = `
    <div class="rename-modal-card" style="max-width:540px;max-height:90vh;display:flex;flex-direction:column">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid #e2e8f0;background:#f8fafc">
        <div style="font-weight:800;font-size:16px;color:#0f172a;display:flex;align-items:center;gap:8px">
          <span style="font-size:18px">📁</span>
          <span>Quản lý Nhóm tài khoản Facebook</span>
        </div>
        <button type="button" class="group-modal-close" style="background:none;border:none;font-size:20px;cursor:pointer;color:#64748b;line-height:1;padding:4px" title="Đóng">✕</button>
      </div>
      <div style="padding:18px 20px;overflow-y:auto;flex:1">
        <p style="font-size:12px;color:#64748b;margin:0 0 14px;line-height:1.5">
          Gom tài khoản theo nhóm (VD: <b>Nhóm BĐS, Dàn Nuôi 1, Nick Spa</b>...) giúp bạn lọc danh sách và dễ dàng chọn từng nhóm nick để <b>chia đều bài đăng</b>.
        </p>

        <!-- Thêm nhóm mới -->
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px;margin-bottom:16px">
          <label style="display:block;font-size:12px;font-weight:700;color:#1e40af;margin-bottom:6px">➕ Thêm nhóm tài khoản mới:</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="modalNewGroupName" placeholder="Nhập tên nhóm mới (VD: Nhóm 1, BĐS Hà Nội)..." style="flex:1;padding:8px 12px;font-size:13px;border-radius:8px;border:1.5px solid #cbd5e1;background:#fff;color:#0f172a;outline:none">
            <button type="button" class="btn btn-primary" id="modalBtnAddGroup" style="padding:8px 16px;font-size:12.5px;font-weight:700;white-space:nowrap">Thêm</button>
          </div>
        </div>

        <!-- Danh sách các nhóm hiện có -->
        <div style="font-size:12.5px;font-weight:700;color:#0f172a;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between">
          <span>Danh sách nhóm đã tạo:</span>
          <span id="modalGroupTotalBadge" style="font-size:11px;color:#64748b;font-weight:600">0 nhóm</span>
        </div>
        <div id="modalGroupsListContainer" style="display:flex;flex-direction:column;gap:8px;max-height:260px;overflow-y:auto;padding-right:4px">
          <!-- Rendered items -->
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px;padding:12px 20px;border-top:1px solid #e2e8f0;background:#f8fafc">
        <button type="button" class="btn btn-light group-modal-close" style="padding:8px 18px;font-size:13px;font-weight:600">Đóng</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const close = () => {
    overlay.remove();
  };

  overlay.querySelectorAll('.group-modal-close').forEach(b => b.onclick = close);
  overlay.onclick = (e) => { if (e.target === overlay) close(); };

  const inputNew = overlay.querySelector('#modalNewGroupName');
  const btnAdd = overlay.querySelector('#modalBtnAddGroup');
  const listContainer = overlay.querySelector('#modalGroupsListContainer');
  const badgeTotal = overlay.querySelector('#modalGroupTotalBadge');

  const refreshList = async () => {
    const allGroups = await loadAccountGroupsList();
    const accounts = await loadAccounts();
    const personal = accounts.filter(a => a.type !== 'fanpage');
    badgeTotal.textContent = `${allGroups.length} nhóm`;

    if (!allGroups.length) {
      listContainer.innerHTML = `<div style="text-align:center;padding:16px;color:#94a3b8;font-size:12px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px">Chưa có nhóm nào được tạo. Hãy nhập tên nhóm phía trên và bấm Thêm!</div>`;
      return;
    }

    listContainer.innerHTML = '';
    allGroups.forEach(g => {
      const count = personal.filter(a => a.accountGroup === g).length;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;gap:10px';
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
          <span style="font-size:15px">📁</span>
          <span class="group-name-text" style="font-size:13px;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${g}</span>
          <span style="font-size:11px;background:#f1f5f9;color:#475569;padding:2px 6px;border-radius:10px;font-weight:600;white-space:nowrap">${count} nick</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
          <button type="button" class="btn btn-light btn-rename-grp" style="padding:4px 8px;font-size:11px;font-weight:600" title="Đổi tên nhóm này">✏️ Đổi tên</button>
          <button type="button" class="btn btn-light btn-del-grp" style="padding:4px 8px;font-size:11px;font-weight:600;color:#dc2626;border-color:#fca5a5" title="Xóa nhóm này (tài khoản trong nhóm sẽ chuyển về Chưa phân nhóm)">🗑 Xóa</button>
        </div>
      `;

      // Rename
      row.querySelector('.btn-rename-grp').onclick = async () => {
        const newName = prompt(`Nhập tên mới cho nhóm "${g}":`, g);
        if (!newName || !newName.trim() || newName.trim() === g) return;
        const cleanNew = newName.trim();
        const nowTs = Date.now();
        const currentGroups = await loadAccountGroupsList();
        const updatedList = currentGroups.map(name => name === g ? cleanNew : name);
        await saveAccountGroupsList(updatedList, { deletedGroupName: g, restoredGroupName: cleanNew });

        // Update in accounts
        const curAccs = await loadAccounts();
        let changed = false;
        curAccs.forEach(a => {
          if (a.accountGroup === g) {
            applyManualAccountGroupChange(a, cleanNew, nowTs);
            changed = true;
          }
        });
        if (changed) {
          const savedList = await saveAccounts(curAccs);
          syncAccountsToCloudImmediately(savedList).catch(() => {});
        }
        msg(`✏️ Đã đổi tên nhóm thành "${cleanNew}".`);
        await refreshList();
        await render();
      };

      // Delete
      row.querySelector('.btn-del-grp').onclick = async () => {
        if (!confirm(`Xóa nhóm "${g}"?\n\nCác tài khoản đang thuộc nhóm này sẽ không bị xóa, chỉ được chuyển về trạng thái "Chưa phân nhóm".`)) return;
        const nowTs = Date.now();
        const currentGroups = await loadAccountGroupsList();
        const updatedList = currentGroups.filter(name => name !== g);
        await saveAccountGroupsList(updatedList, { deletedGroupName: g });

        // Clear in accounts
        const curAccs = await loadAccounts();
        let changed = false;
        curAccs.forEach(a => {
          if (a.accountGroup === g) {
            applyManualAccountGroupChange(a, '', nowTs);
            changed = true;
          }
        });
        if (changed) {
          const savedList = await saveAccounts(curAccs);
          syncAccountsToCloudImmediately(savedList).catch(() => {});
        }
        if (currentAccGroupFilter === g) currentAccGroupFilter = 'all';
        msg(`🗑 Đã xóa nhóm "${g}".`);
        await refreshList();
        await render();
      };

      listContainer.appendChild(row);
    });
  };

  btnAdd.onclick = async () => {
    const val = inputNew.value.trim();
    if (!val) { alert('Vui lòng nhập tên nhóm!'); return; }
    const currentGroups = await loadAccountGroupsList();
    if (currentGroups.includes(val)) {
      alert(`Nhóm "${val}" đã tồn tại!`);
      return;
    }
    await saveAccountGroupsList([...currentGroups, val], { restoredGroupName: val });
    inputNew.value = '';
    msg(`➕ Đã tạo nhóm "${val}".`);
    await refreshList();
    await render();
  };

  inputNew.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      btnAdd.click();
    }
  });

  refreshList();
}

$('btnToggleNewGroupInput')?.addEventListener('click', () => {
  const select = $('accGroupSelect');
  const input = $('accGroupNewInput');
  const btn = $('btnToggleNewGroupInput');
  if (!select || !input || !btn) return;
  const isInputVisible = input.style.display !== 'none';
  if (isInputVisible) {
    input.style.display = 'none';
    select.style.display = 'block';
    btn.textContent = '➕ Nhóm mới';
    btn.title = 'Chuyển sang gõ nhóm mới';
  } else {
    select.style.display = 'none';
    input.style.display = 'block';
    input.focus();
    btn.textContent = '📋 Danh sách nhóm';
    btn.title = 'Chuyển sang chọn từ danh sách nhóm có sẵn';
  }
});

$('openManageGroupsLink')?.addEventListener('click', (e) => {
  e.preventDefault();
  openManageAccountGroupsModal();
});
$('openManageGroupsBtn')?.addEventListener('click', (e) => {
  e.preventDefault();
  openManageAccountGroupsModal();
});

// ── Hộp thoại Đổi tên tài khoản Facebook chuyên nghiệp ──────────────────────────
function openRenameModal({ id, currentName, fbId = '', type = 'personal' }) {
  let overlay = document.getElementById('renameAccountModal');
  if (overlay) overlay.remove();

  const isPage = type === 'fanpage';
  const labelType = isPage ? 'Fanpage' : 'tài khoản Facebook';

  overlay = document.createElement('div');
  overlay.id = 'renameAccountModal';
  overlay.className = 'rename-modal-overlay';
  overlay.innerHTML = `
    <div class="rename-modal-card">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid #e2e8f0">
        <div style="font-weight:700;font-size:16px;color:#0f172a;display:flex;align-items:center;gap:8px">
          <span style="font-size:18px">✏️</span>
          <span>Đổi tên ${labelType}</span>
        </div>
        <button type="button" class="rename-modal-close" style="background:none;border:none;font-size:20px;cursor:pointer;color:#64748b;line-height:1;padding:4px" title="Đóng">✕</button>
      </div>
      <div style="padding:20px">
        <div style="font-size:12.5px;color:#64748b;margin-bottom:14px;background:#f8fafc;padding:10px 14px;border-radius:10px;border:1px solid #e2e8f0;line-height:1.6">
          <div><b>Tên hiện tại:</b> <span style="color:#0f172a;font-weight:700">${currentName}</span></div>
          ${fbId ? `<div><b>${isPage ? 'Page ID' : 'Facebook ID'}:</b> <code style="font-size:11.5px;padding:2px 6px;background:#e2e8f0;border-radius:4px;color:#0f172a;font-weight:600">${fbId}</code></div>` : ''}
        </div>
        <label style="display:block;margin-bottom:6px;font-size:13px;font-weight:700;color:#0f172a">
          Tên gợi nhớ mới (theo khách hàng / dự án):
        </label>
        <input type="text" id="renameModalInput" value="${currentName.replace(/"/g, '&quot;')}" placeholder="VD: [Khách BĐS] Anh Tú, Nick 01 - Chị Lan Spa..." style="width:100%;box-sizing:border-box;padding:10px 14px;font-size:14px;border:1.5px solid #cbd5e1;border-radius:8px;outline:none;background:#ffffff;color:#0f172a;font-family:inherit;font-weight:600">
        
        <div style="margin-top:10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-size:11.5px;color:#64748b;font-weight:600">Gợi ý mẫu tiền tố:</span>
          <button type="button" class="rename-tag-chip" data-prefix="[Khách BĐS] " style="font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600;color:#334155">+ [Khách BĐS]</button>
          <button type="button" class="rename-tag-chip" data-prefix="[Khách Spa] " style="font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600;color:#334155">+ [Khách Spa]</button>
          <button type="button" class="rename-tag-chip" data-prefix="[Dự án] " style="font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600;color:#334155">+ [Dự án]</button>
          <button type="button" class="rename-tag-chip" data-prefix="[Nick chính] " style="font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600;color:#334155">+ [Nick chính]</button>
          <button type="button" class="rename-tag-chip" data-prefix="[Nick phụ] " style="font-size:11px;padding:3px 8px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-weight:600;color:#334155">+ [Nick phụ]</button>
        </div>

        <div style="font-size:12px;color:#64748b;margin-top:14px;line-height:1.5;background:#eff6ff;padding:10px 12px;border-radius:8px;border:1px solid #bfdbfe">
          💡 <b>Tác dụng:</b> Tên mới sẽ hiển thị ngay trên bảng quản lý, thanh chọn tài khoản, tiến độ đăng bài và cả tin nhắn báo cáo Zalo giúp bạn quản lý bài đăng cho từng khách hàng thuận tiện nhất.
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px;padding:14px 20px;border-top:1px solid #e2e8f0;background:#f8fafc">
        <button type="button" class="btn btn-light rename-modal-cancel" style="padding:8px 16px;font-size:13px;font-weight:600">Hủy (Esc)</button>
        <button type="button" class="btn btn-primary rename-modal-save" style="padding:8px 22px;font-size:13px;font-weight:700">💾 Lưu tên mới (Enter)</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const input = overlay.querySelector('#renameModalInput');
  const closeBtn = overlay.querySelector('.rename-modal-close');
  const cancelBtn = overlay.querySelector('.rename-modal-cancel');
  const saveBtn = overlay.querySelector('.rename-modal-save');

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', handleKey);
  };

  const handleKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') doSave();
  };
  document.addEventListener('keydown', handleKey);

  closeBtn.onclick = close;
  cancelBtn.onclick = close;
  overlay.onclick = (e) => {
    if (e.target === overlay) close();
  };

  overlay.querySelectorAll('.rename-tag-chip').forEach(chip => {
    chip.onclick = () => {
      const p = chip.dataset.prefix;
      if (!input.value.startsWith(p)) {
        input.value = p + input.value.replace(/^\[[^\]]+\]\s*/, '');
      }
      input.focus();
    };
  });

  const doSave = async () => {
    const newName = input.value.trim();
    if (!newName) {
      alert('Vui lòng nhập tên tài khoản.');
      input.focus();
      return;
    }

    try {
      saveBtn.disabled = true;
      saveBtn.textContent = '⏳ Đang lưu...';

      const accounts = await loadAccounts();
      const targetAcc = accounts.find(a => a.id === id);
      if (!targetAcc) throw new Error('Không tìm thấy tài khoản.');

      targetAcc.name = newName;

      // Cập nhật parentAccountName cho Fanpage con (nếu có)
      for (const a of accounts) {
        if (a.type === 'fanpage' && a.parentAccountId === id) {
          a.parentAccountName = newName;
        }
      }
      await saveAccounts(accounts);

      // Cập nhật tên trong chiến dịch đang chạy/chờ (nếu có)
      const { campaigns = {} } = await chrome.storage.local.get('campaigns');
      if (campaigns[id]) {
        campaigns[id].accountName = newName;
        await chrome.storage.local.set({ campaigns });
      }

      close();
      msg(`✅ Đã đổi tên ${labelType} thành "${newName}"!`);
      render();
    } catch (err) {
      alert('Lỗi lưu tên: ' + err.message);
      saveBtn.disabled = false;
      saveBtn.textContent = '💾 Lưu tên mới (Enter)';
    }
  };

  saveBtn.onclick = doSave;

  setTimeout(() => {
    input.focus();
    input.select();
  }, 50);
}

// ── Render account list (Chỉ tài khoản cá nhân / VIA) ─────────────────────────
let activeEditAccountId = null;
let _renderSeq = 0;
let _deferredPassiveRender = false;
let _focusOutFlushTimer = null;

function isUserTypingInsideEditBox(listEl) {
  if (!listEl || typeof document === 'undefined') return false;
  const active = document.activeElement;
  return Boolean(active && listEl.contains(active) && active.closest?.('.acc-edit-box'));
}

async function render(opts = {}) {
  const listElQuick = $('accList');
  if (opts?.passive && isUserTypingInsideEditBox(listElQuick)) {
    _deferredPassiveRender = true;
    return;
  }

  const seq = ++_renderSeq;
  const accounts = await loadAccounts();
  if (seq !== _renderSeq) return;
  const personalAccounts = accounts.filter(a => a.type !== 'fanpage');
  const allGroups = await loadAccountGroupsList();
  if (seq !== _renderSeq) return;

  // Cập nhật dropdown chọn nhóm ở form thêm nick và toolbar bulk
  const updateGroupDropdowns = () => {
    const selForm = $('accGroupSelect');
    if (selForm) {
      const curVal = selForm.value || '';
      selForm.innerHTML = `<option value="">-- Chưa phân nhóm (Mặc định) --</option>` +
        allGroups.map(g => `<option value="${g.replace(/"/g, '&quot;')}">📁 ${g}</option>`).join('');
      if (curVal && allGroups.includes(curVal)) selForm.value = curVal;
    }
    const selBulk = $('bulkAssignGroupSelect');
    if (selBulk) {
      selBulk.innerHTML = `<option value="">-- Chọn nhóm tài khoản --</option>` +
        allGroups.map(g => `<option value="${g.replace(/"/g, '&quot;')}">📁 ${g}</option>`).join('');
    }
  };
  updateGroupDropdowns();
  if (typeof updateExpiredReloginButton === 'function') {
    updateExpiredReloginButton(accounts);
  }

  // Tính số lượng tài khoản theo nhóm
  const totalCount = personalAccounts.length;
  const unassignedCount = personalAccounts.filter(a => !a.accountGroup || !a.accountGroup.trim()).length;
  const groupCountsMap = {};
  allGroups.forEach(g => { groupCountsMap[g] = 0; });
  personalAccounts.forEach(a => {
    const g = String(a.accountGroup || '').trim();
    if (g) groupCountsMap[g] = (groupCountsMap[g] || 0) + 1;
  });

  // Render pills vào #accGroupPillsContainer
  const pillsContainer = $('accGroupPillsContainer');
  if (pillsContainer) {
    pillsContainer.innerHTML = `
      <button type="button" class="acc-group-pill ${currentAccGroupFilter === 'all' ? 'active' : ''}" data-group="all">
        Tất cả <span class="pill-count">${totalCount}</span>
      </button>
      <button type="button" class="acc-group-pill ${currentAccGroupFilter === 'unassigned' ? 'active' : ''}" data-group="unassigned">
        Chưa phân nhóm <span class="pill-count">${unassignedCount}</span>
      </button>
      ${allGroups.map(g => `
        <button type="button" class="acc-group-pill ${currentAccGroupFilter === g ? 'active' : ''}" data-group="${g.replace(/"/g, '&quot;')}">
          📁 ${g} <span class="pill-count">${groupCountsMap[g] || 0}</span>
        </button>
      `).join('')}
    `;
    pillsContainer.querySelectorAll('.acc-group-pill').forEach(pill => {
      pill.onclick = () => {
        currentAccGroupFilter = pill.dataset.group || 'all';
        render();
      };
    });
  }

  // Lọc tài khoản theo nhóm đang chọn
  let filteredAccounts = personalAccounts;
  if (currentAccGroupFilter === 'unassigned') {
    filteredAccounts = personalAccounts.filter(a => !a.accountGroup || !a.accountGroup.trim());
  } else if (currentAccGroupFilter !== 'all') {
    filteredAccounts = personalAccounts.filter(a => a.accountGroup === currentAccGroupFilter);
  }

  const { campaigns, groupCategories, dailyPostStats, draft: savedDraft } = await chrome.storage.local.get(['campaigns', 'groupCategories', 'dailyPostStats', 'draft']);
  if (seq !== _renderSeq) return;
  const cats = groupCategories || [];
  const statsMap = dailyPostStats || {};
  const todayStr = getTodayDateStr();
  const globalDailyLimit = savedDraft?.dailyLimit ? Number(savedDraft.dailyLimit) : 20;
  const customDailyLimits = (savedDraft?.accountDailyLimits && typeof savedDraft.accountDailyLimits === 'object') ? savedDraft.accountDailyLimits : null;

  if ($('countBadge')) {
    const filterDesc = currentAccGroupFilter === 'all' ? '' : (currentAccGroupFilter === 'unassigned' ? ' (Chưa phân nhóm)' : ` (${currentAccGroupFilter})`);
    $('countBadge').textContent = `${filteredAccounts.length}/${personalAccounts.length} nick cá nhân${filterDesc}`;
  }

  const list = $('accList');
  if (!list) return;
  const editSnapshot = snapshotOpenEditBox(list, activeEditAccountId);
  list.replaceChildren();

  if (!personalAccounts.length) {
    activeEditAccountId = null;
    list.innerHTML = `<div class="empty-state"><p>Chưa có tài khoản Facebook cá nhân nào. Hãy thêm tài khoản đầu tiên!</p></div>`;
    return;
  }
  if (!filteredAccounts.length) {
    activeEditAccountId = null;
    list.innerHTML = `<div class="empty-state"><p>Không có tài khoản nào trong nhóm "${currentAccGroupFilter}". Hãy chọn nhóm khác hoặc gán nick vào nhóm này!</p></div>`;
    return;
  }

  for (const acc of filteredAccounts) {
    const campaign = campaigns?.[acc.id];
    const isRunning = campaign?.state === 'running';
    const cUser = parseCookiesStr(acc.cookies || '')['c_user'];

    let statusBadge = `<span class="badge badge-ok" title="Đang tự động đồng bộ cookie theo thời gian thực">Cookie OK · Tự động đồng bộ</span>`;
    if (!cUser) statusBadge = `<span class="badge badge-warn">Cookies lỗi</span>`;
    if (isRunning) statusBadge += `<span class="badge badge-run">Đang chạy</span>`;

    const isRestricted = isAccountRateLimited(acc);
    const remText = isRestricted ? getRateLimitRemainingText(acc.rateLimitRestrictedUntil) : '';
    if (isRestricted) {
      statusBadge += ` <span class="badge" style="background:#fee2e2;color:#dc2626;border:1px solid #fecaca;font-weight:700" title="Tài khoản gặp cảnh báo Spam Rate Limit, đang cách ly 3 ngày trong nhóm 'Acc nuôi'. Hết 3 ngày sẽ tự động mở khóa.">⏳ Cách ly 3 ngày (còn ${remText})</span>`;
    } else if (isAccountReloginRequired(acc)) {
      const reasonTitle = (acc.reloginReason || 'Tài khoản bị hết phiên đăng nhập khi đăng bài').replace(/"/g, '&quot;');
      statusBadge += ` <span class="badge" style="background:#fff7ed;color:#c2410c;border:1px solid #fdba74;font-weight:700" title="${reasonTitle}">🔑 Cần đăng nhập lại</span>`;
    }

    if (acc.addedVia === 'via' || (acc.password && acc.twoFactor)) {
      statusBadge += ` <span class="badge" style="background:#fff4ed;color:#ea580c;border:1px solid #fdba74">VIA (Pass+2FA)</span>`;
    } else if (acc.addedVia === 'password') {
      statusBadge += ` <span class="badge badge-pass">Mật khẩu</span>`;
    } else if (acc.token) {
      statusBadge += ` <span class="badge" style="background:#eff6ff;color:#2563eb;border:1px solid #bfdbfe">Token</span>`;
    } else {
      statusBadge += ` <span class="badge" style="background:#f1f5f9;color:#475569;border:1px solid #cbd5e1">Cookies</span>`;
    }

    const proxyBadge = acc.proxy
      ? `<span class="badge badge-proxy" title="Tài khoản này sử dụng Proxy riêng: ${acc.proxy}">🌐 Proxy: ${formatProxyDisplay(acc.proxy)}</span>`
      : `<span class="badge badge-direct" title="Tài khoản này kết nối trực tiếp qua IP máy của bạn">🌐 IP máy</span>`;
    const pinBadge = acc.messengerPin
      ? ` <span class="badge" style="background:#f3e8ff;color:#7e22ce;border:1px solid #d8b4fe;font-weight:700" title="Đã lưu Mã PIN Messenger để tự mở khóa kiểm tra tin nhắn">🔐 PIN Messenger</span>`
      : '';

    const groupLines = acc.groups?.trim().split('\n').filter(Boolean) || [];
    const groupInfo  = groupLines.length ? `${groupLines.length} nhóm riêng` : `<span style="color:#059669;font-weight:600">Dùng chung nhóm</span>`;

    const emailInfo = acc.email ? ` · ${acc.email}` : '';
    const syncTimeInfo = acc.lastCookieSync
      ? ` &nbsp;·&nbsp; <span style="color:#059669;font-weight:600">Tự động cập nhật: ${new Date(acc.lastCookieSync).toLocaleTimeString('vi-VN', {hour12:false})}</span>`
      : ` &nbsp;·&nbsp; <span style="color:#059669">Tự động đồng bộ</span>`;

    const todayRecord = statsMap[acc.id];
    const todayCount = (todayRecord && todayRecord.date === todayStr) ? (Number(todayRecord.count) || 0) : 0;
    const maxDaily = getAccountDailyLimit(acc, globalDailyLimit, customDailyLimits);
    const hasCustomLimit = Boolean(customDailyLimits && customDailyLimits[acc.id] !== undefined && Number(customDailyLimits[acc.id]) >= 1);
    const dailyInfo = ` &nbsp;·&nbsp; Hôm nay: <b style="color:${todayCount >= maxDaily ? '#dc2626' : '#059669'}">${todayCount}/${maxDaily} bài</b> (Tối đa ${maxDaily} bài/ngày${hasCustomLimit ? ' · Riêng' : ''})`;

    const isChecked = selectedAccIdsForBulk.has(acc.id);
    const card = document.createElement('div');
    card.className = `acc-card ${isChecked ? 'bulk-selected' : ''}`;
    card.id = `card_${acc.id}`;
    card.innerHTML = `
      <div style="display:flex;gap:12px;align-items:flex-start">
        <input type="checkbox" class="acc-select-cb" data-id="${acc.id}" ${isChecked ? 'checked' : ''} style="cursor:pointer;accent-color:#ea580c;width:17px;height:17px;margin-top:4px;flex-shrink:0" title="Chọn tài khoản để chuyển nhóm">
        <div style="flex:1;min-width:0">
          <div class="acc-name">
            <span class="acc-name-text" data-id="${acc.id}" data-name="${acc.name.replace(/"/g, '&quot;')}" data-fbid="${cUser || ''}" data-type="personal" title="Bấm vào tên để đổi tên tài khoản nhanh">
              <span>${acc.name}</span>
              <span class="acc-rename-hint" title="Đổi tên">✏️</span>
            </span>
            ${acc.accountGroup ? `<span class="badge" style="background:#e0f2fe;color:#0369a1;border:1px solid #bae6fd;font-weight:700" title="Nhóm tài khoản: ${acc.accountGroup}">📁 ${acc.accountGroup}</span>` : ''}
            ${statusBadge} ${proxyBadge}${pinBadge}
          </div>
          <div class="acc-meta">
            FB ID: <code class="acc-id-code">${cUser || '???'}</code>${emailInfo}${syncTimeInfo}
            &nbsp;·&nbsp; Nhóm FB đăng bài: ${groupInfo}
            ${dailyInfo}
          </div>
          ${groupLines.length ? `<div class="acc-groups" title="Danh sách nhóm riêng">${groupLines.join('\n')}</div>` : ''}
        </div>
      </div>
      <div class="acc-actions" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
        <button type="button" class="btn btn-primary login-fb-btn" data-id="${acc.id}" data-name="${acc.name.replace(/"/g, '&quot;')}" style="font-size:11px;padding:4px 10px;font-weight:700" title="Chuyển trình duyệt sang đăng nhập tài khoản này và mở Facebook">Đăng nhập FB</button>
        <button type="button" class="btn btn-light refresh-cookie-btn" data-id="${acc.id}" title="Lấy cookie mới nhất từ tab Facebook đang mở trên Chrome và lưu vào nick này" style="font-size:11px;padding:4px 8px;border:1px solid #059669;color:#059669;font-weight:700">Đồng bộ cookie</button>
        <button type="button" class="btn btn-light rename-acc-btn" data-id="${acc.id}" data-name="${acc.name.replace(/"/g, '&quot;')}" data-fbid="${cUser || ''}" data-type="personal" style="font-size:11px;padding:4px 8px;border:1px solid #cbd5e1;color:var(--text);font-weight:700;display:flex;align-items:center;gap:4px" title="Đổi tên gợi nhớ cho tài khoản theo yêu cầu khách hàng / dự án">✏️ Đổi tên</button>
        ${todayCount > 0 ? `<button type="button" class="btn btn-light reset-daily-btn" data-id="${acc.id}" data-name="${acc.name.replace(/"/g, '&quot;')}" style="font-size:11px;padding:4px 8px;border:1px solid #d97706;color:#d97706;font-weight:700" title="Đặt lại số bài đã đăng hôm nay của tài khoản này về 0">Đặt lại (${todayCount})</button>` : ''}
        <button class="icon-btn edit-btn" data-id="${acc.id}" title="Chỉnh sửa danh sách nhóm &amp; thông tin chi tiết">⚙️</button>
        <button class="icon-btn del" data-id="${acc.id}" title="Xóa tài khoản này">🗑</button>
      </div>
      <div class="acc-edit-box" id="editBox_${acc.id}" style="display:none">
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Tên hiển thị:</span>
          <input type="text" class="edit-name" value="${escAttrVal(acc.name)}" style="margin-top:4px">
        </label>
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Nhóm tài khoản:</span>
          <select class="edit-acc-group" style="margin-top:4px;width:100%;padding:8px 10px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#0f172a">
            <option value="">-- Chưa phân nhóm --</option>
            ${allGroups.map(g => `<option value="${escAttrVal(g)}" ${acc.accountGroup === g ? 'selected' : ''}>📁 ${escAttrVal(g)}</option>`).join('')}
          </select>
        </label>
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Email / SĐT đăng nhập:</span>
          <input type="text" class="edit-email" placeholder="email@gmail.com hoặc SĐT" value="${escAttrVal(acc.email || '')}" style="margin-top:4px">
        </label>
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Mật khẩu Facebook (để tự động đăng nhập khi bị đăng xuất):</span>
          <input type="password" class="edit-pass" placeholder="Nhập mật khẩu Facebook nếu muốn tự động đăng nhập..." value="${escAttrVal(acc.password || '')}" style="margin-top:4px">
        </label>
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Mã bảo mật 2FA Secret Key (để tự động giải mã không cần nhập tay):</span>
          <input type="text" class="edit-2fa" placeholder="Ví dụ: JBSWY3DPEHPK3PXP..." value="${escAttrVal(acc.twoFactor || '')}" style="margin-top:4px">
        </label>
        <label style="margin-bottom:10px">
          <span style="font-size:12px;font-weight:600;color:var(--text)">Mã PIN Messenger (6 số - tự động mở khóa khi kiểm tra tin nhắn mã hóa đầu cuối):</span>
          <input type="text" class="edit-messenger-pin" inputmode="numeric" maxlength="12" placeholder="Ví dụ: 123456 (để trống nếu nick không bật mã PIN)" value="${escAttrVal(acc.messengerPin || '')}" style="margin-top:4px">
        </label>
        <label style="margin-bottom:10px">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;gap:6px;flex-wrap:wrap">
            <span style="font-size:12px;font-weight:600;color:var(--text)">Proxy riêng cho nick (IP:Port hoặc IP:Port:User:Pass):</span>
            <div style="display:flex;align-items:center;gap:6px">
              ${acc.proxy ? `<button type="button" class="btn btn-light clear-edit-proxy-btn" data-id="${acc.id}" style="font-size:10px;padding:2px 8px;border-radius:6px;border:1px solid #fca5a5;color:#b91c1c;background:#fef2f2;font-weight:600" title="Xóa Proxy khỏi tài khoản này và dùng IP máy">🗑️ Xóa Proxy</button>` : ''}
              <button type="button" class="btn btn-light test-edit-proxy-btn" data-id="${acc.id}" style="font-size:10px;padding:2px 8px;border-radius:6px;border:1px solid #cbd5e1;font-weight:600" title="Kiểm tra kết nối và độ trễ của Proxy">⚡ Kiểm tra Proxy</button>
            </div>
          </div>
          <input type="text" class="edit-proxy" placeholder="VD: 160.250.59.145:30146:user:pass hoặc IP:Port (để trống = dùng IP máy)" value="${escAttrVal(acc.proxy || '')}" style="margin-top:2px">
          <div class="edit-proxy-status" id="editProxyStatus_${acc.id}" style="display:none;font-size:11.5px;margin-top:4px;padding:4px 8px;border-radius:6px"></div>
        </label>
        <label style="margin-bottom:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;flex-wrap:wrap;gap:4px">
            <span style="font-size:12px;font-weight:600;color:var(--text)">Danh sách nhóm riêng cho "${escAttrVal(acc.name)}":</span>
            ${cats.length ? `
              <div style="display:flex;align-items:center;gap:6px">
                <span style="font-size:11px;color:var(--accent)">Nạp từ danh mục:</span>
                <select class="cat-fill-select" data-id="${acc.id}" style="width:auto;padding:2px 6px;font-size:11px;background:#ffffff;color:#0f172a;border:1px solid #cbd5e1;border-radius:6px">
                  <option value="">-- Chọn danh mục --</option>
                  ${cats.map(c => `<option value="${escAttrVal(c.id)}">${escAttrVal(c.name)} (${(c.links||'').split(/\r?\n/).filter(Boolean).length} nhóm)</option>`).join('')}
                </select>
              </div>` : ''}
          </div>
          <span style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px">Mỗi dòng 1 link (https://www.facebook.com/groups/...). Để trống để dùng chung nhóm ở bảng chính.</span>
          <textarea class="edit-groups" rows="5" placeholder="https://www.facebook.com/groups/ten-nhom-1/&#10;https://www.facebook.com/groups/ten-nhom-2/&#10;Để trống = dùng chung nhóm ở bảng chính">${escAttrVal(acc.groups || '')}</textarea>
        </label>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
          <button type="button" class="btn btn-light cancel-edit-btn" data-id="${acc.id}" style="padding:6px 14px;font-size:12px">Hủy</button>
          <button type="button" class="btn btn-primary save-edit-btn" data-id="${acc.id}" style="padding:6px 16px;font-size:12px">💾 Lưu thay đổi</button>
        </div>
      </div>`;
    list.append(card);
  }

  // Handle Cat Fill Select
  list.querySelectorAll('.cat-fill-select').forEach(sel => {
    sel.onchange = () => {
      const catId = sel.value;
      if (!catId) return;
      const cat = cats.find(c => c.id === catId);
      if (!cat) return;
      const box = sel.closest('.acc-edit-box');
      const textarea = box?.querySelector('.edit-groups');
      if (textarea) {
        textarea.value = cat.links || '';
        msg(`📁 Đã nạp nhóm từ danh mục "${cat.name}". Nhớ bấm "Lưu thay đổi"!`);
      }
    };
  });

  // Handle Rename Account Modal (Cả nút "Đổi tên" và bấm trực tiếp vào Tên tài khoản)
  list.querySelectorAll('.rename-acc-btn, .acc-name-text').forEach(el => {
    el.onclick = (e) => {
      e.stopPropagation();
      const id = el.dataset.id;
      const currentName = el.dataset.name;
      const fbId = el.dataset.fbid || '';
      const type = el.dataset.type || 'personal';
      openRenameModal({ id, currentName, fbId, type });
    };
  });

  // Toggle Edit Box
  list.querySelectorAll('.icon-btn.edit-btn').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.id;
      const box = $(`editBox_${id}`);
      if (!box) return;
      const isOpen = box.style.display !== 'none';
      list.querySelectorAll('.acc-edit-box').forEach(b => { if (b !== box) b.style.display = 'none'; });
      box.style.display = isOpen ? 'none' : 'block';
      activeEditAccountId = isOpen ? null : id;
      if (!isOpen) {
        const textarea = box.querySelector('.edit-groups');
        if (textarea) textarea.focus({ preventScroll: true });
      }
    };
  });

  // Cancel Edit
  list.querySelectorAll('.cancel-edit-btn').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.id;
      const box = $(`editBox_${id}`);
      if (box) box.style.display = 'none';
      if (activeEditAccountId === id) activeEditAccountId = null;
    };
  });

  // Save Edit
  list.querySelectorAll('.save-edit-btn').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const box = $(`editBox_${id}`);
      if (!box) return;

      const newName = box.querySelector('.edit-name').value.trim();
      const newEmail = box.querySelector('.edit-email')?.value?.trim() || '';
      const newPass = box.querySelector('.edit-pass')?.value || '';
      const new2FA = box.querySelector('.edit-2fa')?.value?.trim() || '';
      const newMessengerPin = normalizeMessengerPin(box.querySelector('.edit-messenger-pin')?.value);
      const statusBox = box.querySelector('.edit-proxy-status');
      const showInlineEditErr = (text) => {
        msg(text, 'err');
        if (statusBox) {
          statusBox.style.display = 'block';
          statusBox.style.background = '#fef2f2';
          statusBox.style.color = '#b91c1c';
          statusBox.style.border = '1px solid #fecaca';
          statusBox.textContent = '❌ ' + text;
        }
      };

      const newProxyRaw = box.querySelector('.edit-proxy')?.value?.trim() || '';
      const newProxy = newProxyRaw ? normalizeProxyString(newProxyRaw) : null;
      if (newProxyRaw && !newProxy) {
        showInlineEditErr('Định dạng Proxy không hợp lệ. Vui lòng nhập: IP:Port hoặc IP:Port:User:Pass!');
        return;
      }
      const newGroups = box.querySelector('.edit-groups').value.trim();

      if (!newName) {
        showInlineEditErr('Tên hiển thị không được để trống.');
        return;
      }

      try {
        validateGroups(newGroups);
      } catch (e) {
        showInlineEditErr(e.message);
        return;
      }

      const accs = await loadAccounts();
      const acc = accs.find(a => a.id === id);
      if (!acc) return;

      const editNowTs = Date.now();
      const prevEmailVal = acc.email || '';
      const prevPassVal = acc.password || '';
      const prevProxyVal = acc.proxy || null;
      const prevTwoFactorVal = acc.twoFactor || null;
      const prevMessengerPinVal = acc.messengerPin || null;
      const prevGroupsVal = acc.groups || '';
      const prevAccGroupVal = acc.accountGroup || '';

      acc.name = newName;
      acc.email = newEmail;
      if (acc.email !== prevEmailVal || !newEmail) acc.emailUpdatedAt = editNowTs;
      acc.password = newPass;
      if (acc.password !== prevPassVal || !newPass) acc.passwordUpdatedAt = editNowTs;
      acc.twoFactor = new2FA || null;
      if ((acc.twoFactor || null) !== prevTwoFactorVal || !new2FA) acc.twoFactorUpdatedAt = editNowTs;
      acc.messengerPin = newMessengerPin;
      if ((acc.messengerPin || null) !== prevMessengerPinVal || !newMessengerPin) acc.messengerPinUpdatedAt = editNowTs;
      acc.proxy = newProxy;
      if ((acc.proxy || null) !== prevProxyVal || !newProxy) acc.proxyUpdatedAt = editNowTs;
      acc.groups = newGroups;
      if (acc.groups !== prevGroupsVal || !newGroups) acc.groupsUpdatedAt = editNowTs;
      const newAccGroup = box.querySelector('.edit-acc-group')?.value || '';
      if (newAccGroup !== prevAccGroupVal || !newAccGroup) {
        applyManualAccountGroupChange(acc, newAccGroup, editNowTs);
      } else {
        releaseRateLimitOnAccountIfNeeded(acc, newAccGroup, editNowTs);
      }

      for (const a of accs) {
        if (a.type === 'fanpage' && a.parentAccountId === id) {
          a.parentAccountName = newName;
        }
      }
      const savedEditAccs = await saveAccounts(accs);
      syncAccountsToCloudImmediately(savedEditAccs).catch(() => {});

      const { campaigns = {} } = await chrome.storage.local.get('campaigns');
      if (campaigns[id]) {
        campaigns[id].accountName = newName;
        await chrome.storage.local.set({ campaigns });
      }

      msg(`✅ Đã cập nhật tài khoản "${newName}".`);
      if (activeEditAccountId === id) activeEditAccountId = null;
      render();
    };
  });

  // Helper hiển thị lỗi đăng nhập trực tiếp ngay trên thẻ tài khoản (kèm nút mở bằng IP máy / xóa Proxy lỗi)
  function clearInlineLoginError(accountId) {
    const card = $(`card_${accountId}`);
    card?.querySelector('.inline-login-err-box')?.remove();
  }

  function showInlineLoginError(accountId, accountName, errText, { isProxyErr = false } = {}) {
    const card = $(`card_${accountId}`);
    if (!card) return;
    card.querySelector('.inline-login-err-box')?.remove();
    const box = document.createElement('div');
    box.className = 'inline-login-err-box';
    box.style.cssText = 'margin-top:8px;padding:10px 12px;border-radius:10px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font-size:12px;line-height:1.5;display:flex;flex-direction:column;gap:8px';
    const textDiv = document.createElement('div');
    textDiv.textContent = `❌ ${errText}`;
    box.appendChild(textDiv);

    if (isProxyErr) {
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center';

      const bypassBtn = document.createElement('button');
      bypassBtn.type = 'button';
      bypassBtn.className = 'btn btn-primary';
      bypassBtn.style.cssText = 'font-size:11.5px;padding:5px 10px;font-weight:700';
      bypassBtn.textContent = '🌐 Tạm mở bằng IP máy';
      bypassBtn.onclick = async () => {
        bypassBtn.disabled = true;
        bypassBtn.textContent = '⏳ Đang mở...';
        try {
          const r = await activateSessionWithFallback(accountId, true, { bypassProxy: true });
          if (r?.ok) {
            clearInlineLoginError(accountId);
            msg(`✅ Đã mở Facebook cho "${accountName}" bằng IP máy (tạm bỏ qua Proxy lỗi)!`, 'ok');
          } else {
            msg(`❌ Không thể mở bằng IP máy: ${r?.error || 'Lỗi không xác định'}`, 'err');
          }
        } catch (e2) {
          msg(`❌ Lỗi: ${e2.message}`, 'err');
        } finally {
          bypassBtn.disabled = false;
          bypassBtn.textContent = '🌐 Tạm mở bằng IP máy';
        }
      };

      const clearAndLoginBtn = document.createElement('button');
      clearAndLoginBtn.type = 'button';
      clearAndLoginBtn.className = 'btn btn-light';
      clearAndLoginBtn.style.cssText = 'font-size:11.5px;padding:5px 10px;font-weight:700;border:1px solid #fca5a5;color:#b91c1c;background:#fff';
      clearAndLoginBtn.textContent = '🗑️ Xóa Proxy lỗi & Đăng nhập';
      clearAndLoginBtn.onclick = async () => {
        clearAndLoginBtn.disabled = true;
        clearAndLoginBtn.textContent = '⏳ Đang xóa Proxy...';
        try {
          const curAccs = await loadAccounts();
          const target = curAccs.find(a => a.id === accountId);
          if (target) {
            target.proxy = null;
            target.proxyUpdatedAt = Date.now();
            const saved = await saveAccounts(curAccs);
            syncAccountsToCloudImmediately(saved).catch(() => {});
          }
          const r = await activateSessionWithFallback(accountId, true, { bypassProxy: true });
          if (r?.ok) {
            msg(`✅ Đã xóa Proxy lỗi và đăng nhập Facebook cho "${accountName}" bằng IP máy!`, 'ok');
          } else {
            msg(`⚠️ Đã xóa Proxy lỗi, nhưng mở Facebook báo: ${r?.error || 'Chưa thành công'}`, 'err');
          }
          render();
        } catch (e2) {
          msg(`❌ Lỗi: ${e2.message}`, 'err');
        }
      };

      btnRow.appendChild(bypassBtn);
      btnRow.appendChild(clearAndLoginBtn);
      box.appendChild(btnRow);
    }
    card.appendChild(box);
  }

  // Handle Login / Activate Facebook Session for Account
  list.querySelectorAll('.login-fb-btn').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name;
      const origText = btn.textContent;
      clearInlineLoginError(id);
      btn.disabled = true;
      btn.textContent = '⏳ Đang vào...';
      try {
        const accounts = await loadAccounts();
        const acc = accounts.find(a => a.id === id);

        // 1. Thử kích hoạt phiên (worker tự kiểm tra và fallback sang Pass+2FA nếu cookie thiếu sb/hết hạn)
        const res = await activateSessionWithFallback(id, true);
        if (res?.ok) {
          if (res.autoRelogged && res.cookies) {
            const refreshed = await loadAccounts();
            const targetAcc = refreshed.find(a => a.id === id);
            if (targetAcc && !isCUserOwnedByAnotherAccount(refreshed, targetAcc.id, res.cUser, targetAcc.email)) {
              targetAcc.cookies = res.cookies;
              if (res.cUser && res.cUser !== 'N/A') targetAcc.fbId = res.cUser;
              targetAcc.lastCookieSync = Date.now();
              await saveAccounts(refreshed);
              render();
            }
          }
          msg(`✅ Đã chuyển đổi Facebook sang tài khoản "${name}" (FB ID: ${res.cUser})!`);
        } else if (!res?.attemptedAutoLogin && acc?.password && (acc?.email || acc?.fbId)) {
          // 2. Nếu cookies hết hạn (và ACTIVATE chưa tự chạy login) và có Mật khẩu -> Tự động đăng nhập lại bằng Pass + 2FA
          msg(`⏳ Cookies của "${name}" đã hết hạn. Đang tự động đăng nhập lại bằng mật khẩu & 2FA...`);
          const loginRes = await sendExtensionCommand({
            type: 'DO_LOGIN',
            email: acc.email || acc.fbId,
            password: acc.password,
            twoFactor: acc.twoFactor || null,
            proxy: acc.proxy || null,
            existingAccountId: acc.id,
            openFacebookTab: true,
            keepSession: true
          });
          if (loginRes?.ok) {
            if (loginRes.cookies) {
              const refreshed = await loadAccounts();
              const targetAcc = refreshed.find(a => a.id === id);
              if (targetAcc && !isCUserOwnedByAnotherAccount(refreshed, targetAcc.id, loginRes.cUser, targetAcc.email)) {
                targetAcc.cookies = loginRes.cookies;
                if (loginRes.token) targetAcc.token = loginRes.token;
                if (loginRes.cUser) targetAcc.fbId = loginRes.cUser;
                targetAcc.lastCookieSync = Date.now();
                await saveAccounts(refreshed);
              }
            }
            msg(`✅ Đã tự động đăng nhập Facebook thành công cho "${name}"!`);
            render();
          } else {
            const errTxt = loginRes?.error || 'Không xác định';
            const isProxyErr = Boolean(loginRes?.proxyError || /proxy|407|err_too_many_retries|kết nối qua proxy/i.test(errTxt));
            msg(`❌ Lỗi đăng nhập lại: ${errTxt}`, 'err');
            showInlineLoginError(id, name, errTxt, { isProxyErr });
          }
        } else {
          const errTxt = res?.error || 'Không xác định';
          const isProxyErr = Boolean(res?.proxyError || /proxy|407|err_too_many_retries|kết nối qua proxy/i.test(errTxt));
          msg(`❌ Lỗi đăng nhập: ${errTxt}`, 'err');
          showInlineLoginError(id, name, errTxt, { isProxyErr });
        }
      } catch (e) {
        const errTxt = e?.message || String(e || 'Lỗi không xác định');
        const isProxyErr = Boolean(e?.isProxyError || /proxy|407|err_too_many_retries|kết nối qua proxy/i.test(errTxt));
        msg('❌ ' + errTxt, 'err');
        showInlineLoginError(id, name, errTxt, { isProxyErr });
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    };
  });

  // Handle Refresh Cookies From Chrome
  list.querySelectorAll('.refresh-cookie-btn').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      try {
        const allCookies = (await chrome.cookies.getAll({})).filter(c =>
          c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
        );
        const cookieMap = new Map();
        for (const ck of allCookies) {
          if (!cookieMap.has(ck.name) || ck.domain.startsWith('.')) {
            cookieMap.set(ck.name, ck);
          }
        }
        const cUser = cookieMap.get('c_user');
        if (!cUser || !cUser.value) {
          msg('Chưa tìm thấy phiên đăng nhập Facebook trên Chrome. Hãy mở tab facebook.com đăng nhập trước.', 'err');
          return;
        }

        const accounts = await loadAccounts();
        const acc = accounts.find(a => a.id === id);
        if (!acc) return;

        const currentCUser = String(cUser.value).trim();
        const expectedCUser = acc.fbId || parseUniversalCookies(acc.cookies || '')['c_user'];
        if (expectedCUser && expectedCUser !== currentCUser) {
          if (!confirm(`Cảnh báo: Tab Facebook trên Chrome đang đăng nhập nick khác (FB ID: ${currentCUser}), khác với "${acc.name}" (FB ID: ${expectedCUser}).\n\nBạn có chắc chắn muốn ghi đè cookie của nick này thành FB ID ${currentCUser} không?`)) {
            return;
          }
        }

        const cookieStr = [...cookieMap.values()].map(c => `${c.name}=${c.value}`).join('; ');
        acc.cookies = cookieStr;
        acc.fbId = currentCUser;
        acc.lastCookieSync = Date.now();
        await saveAccounts(accounts);
        msg(`✅ Đã cập nhật phiên cookies mới cho "${acc.name}" (FB ID: ${currentCUser})!`);
        render();
      } catch (e) {
        msg('Lỗi cập nhật cookies: ' + e.message, 'err');
      }
    };
  });

  // Handle Reset Daily Count For Single Account
  list.querySelectorAll('.reset-daily-btn').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name;
      if (!confirm(`Đặt lại số bài group đã đăng hôm nay của tài khoản "${name}" về 0?`)) return;
      try {
        const res = await sendExtensionCommand({ type: 'RESET_DAILY_COUNT', accountId: id });
        if (res && res.ok === false) throw new Error(res.error || 'Không thể đặt lại.');
        const { dailyPostStats = {} } = await chrome.storage.local.get('dailyPostStats');
        if (dailyPostStats[id]) {
          delete dailyPostStats[id];
          await chrome.storage.local.set({ dailyPostStats });
        }
        msg(`✅ Đã đặt lại số bài hôm nay của "${name}" về 0.`);
        render();
      } catch (e) { msg('Lỗi đặt lại: ' + e.message, 'err'); }
    };
  });

  // Handle Proxy Clear & Proxy Test inside Account Edit Box
  list.querySelectorAll('.clear-edit-proxy-btn').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const box = $(`editBox_${id}`);
      const input = box?.querySelector('.edit-proxy');
      if (input) input.value = '';
      const accs = await loadAccounts();
      const acc = accs.find(a => a.id === id);
      if (!acc) return;
      acc.proxy = null;
      acc.proxyUpdatedAt = Date.now();
      const savedList = await saveAccounts(accs);
      syncAccountsToCloudImmediately(savedList, { allowReduce: false }).catch(() => {});
      msg(`✅ Đã xóa Proxy của tài khoản "${acc.name}" (chuyển về IP máy).`);
      render();
    };
  });

  list.querySelectorAll('.test-edit-proxy-btn').forEach(btn => {
    const id = btn.dataset.id;
    const box = $(`editBox_${id}`);
    const input = box?.querySelector('.edit-proxy');
    const status = box?.querySelector('.edit-proxy-status');
    if (btn && input && status) {
      handleProxyTestUi(btn, input, status);
    }
  });

  // Delete Account
  list.querySelectorAll('.icon-btn.del').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const accs = await loadAccounts();
      const acc = accs.find(a => a.id === id);
      if (!acc || !confirm(`Xóa tài khoản "${acc.name}"?`)) return;
      const remaining = accs.filter(a => a.id !== id);
      await saveAccounts(remaining, { allowReduce: true });
      const { campaigns } = await chrome.storage.local.get('campaigns');
      if (campaigns?.[id]) { delete campaigns[id]; await chrome.storage.local.set({ campaigns }); }
      msg('Đã xóa tài khoản.');
      render();
      await syncAccountsToCloudImmediately(remaining, { allowReduce: true });
    };
  });

  // ── Xử lý thao tác chọn hàng loạt (Bulk Bar) ──────────────────────────────
  const updateBulkBar = () => {
    const bulkBar = $('accBulkBar');
    const countEl = $('bulkSelectedCount');
    const selectAllCb = $('bulkSelectAllCb');
    if (!bulkBar) return;
    const selectedCount = selectedAccIdsForBulk.size;
    if (countEl) countEl.textContent = selectedCount;
    bulkBar.style.display = selectedCount > 0 ? 'flex' : 'none';
    if (selectAllCb) {
      selectAllCb.checked = filteredAccounts.length > 0 && filteredAccounts.every(a => selectedAccIdsForBulk.has(a.id));
    }
  };
  updateBulkBar();

  // Checkbox từng thẻ nick
  list.querySelectorAll('.acc-select-cb').forEach(cb => {
    cb.onchange = (e) => {
      e.stopPropagation();
      const id = cb.dataset.id;
      const card = $(`card_${id}`);
      if (cb.checked) {
        selectedAccIdsForBulk.add(id);
        if (card) card.classList.add('bulk-selected');
      } else {
        selectedAccIdsForBulk.delete(id);
        if (card) card.classList.remove('bulk-selected');
      }
      updateBulkBar();
    };
  });

  // Checkbox chọn tất cả
  const bulkSelectAllCb = $('bulkSelectAllCb');
  if (bulkSelectAllCb) {
    bulkSelectAllCb.onchange = () => {
      if (bulkSelectAllCb.checked) {
        filteredAccounts.forEach(a => {
          selectedAccIdsForBulk.add(a.id);
          const card = $(`card_${a.id}`);
          if (card) card.classList.add('bulk-selected');
        });
      } else {
        filteredAccounts.forEach(a => {
          selectedAccIdsForBulk.delete(a.id);
          const card = $(`card_${a.id}`);
          if (card) card.classList.remove('bulk-selected');
        });
      }
      list.querySelectorAll('.acc-select-cb').forEach(cb => {
        cb.checked = selectedAccIdsForBulk.has(cb.dataset.id);
      });
      updateBulkBar();
    };
  }

  // Nút Áp dụng chuyển nhóm
  const btnApplyBulkGroup = $('btnApplyBulkGroup');
  if (btnApplyBulkGroup) {
    btnApplyBulkGroup.onclick = async () => {
      const targetGroup = $('bulkAssignGroupSelect')?.value;
      if (!targetGroup) {
        msg('Vui lòng chọn một nhóm tài khoản để gán!', 'err');
        return;
      }
      if (selectedAccIdsForBulk.size === 0) {
        msg('Chưa chọn tài khoản nào.', 'err');
        return;
      }
      const accs = await loadAccounts();
      const nowTs = Date.now();
      let count = 0;
      accs.forEach(a => {
        if (selectedAccIdsForBulk.has(a.id)) {
          applyManualAccountGroupChange(a, targetGroup, nowTs);
          count++;
        }
      });
      const savedBulkAccs = await saveAccounts(accs);
      syncAccountsToCloudImmediately(savedBulkAccs).catch(() => {});
      msg(`📁 Đã chuyển ${count} tài khoản vào nhóm "${targetGroup}"!`, 'ok');
      selectedAccIdsForBulk.clear();
      render();
    };
  }

  // Nút Bỏ khỏi nhóm
  const btnRemoveBulkGroup = $('btnRemoveBulkGroup');
  if (btnRemoveBulkGroup) {
    btnRemoveBulkGroup.onclick = async () => {
      if (selectedAccIdsForBulk.size === 0) {
        msg('Chưa chọn tài khoản nào.', 'err');
        return;
      }
      const accs = await loadAccounts();
      const nowTs = Date.now();
      let count = 0;
      accs.forEach(a => {
        if (selectedAccIdsForBulk.has(a.id)) {
          applyManualAccountGroupChange(a, '', nowTs);
          count++;
        }
      });
      const savedClearedAccs = await saveAccounts(accs);
      syncAccountsToCloudImmediately(savedClearedAccs).catch(() => {});
      msg(`📁 Đã đưa ${count} tài khoản về trạng thái "Chưa phân nhóm"!`, 'ok');
      selectedAccIdsForBulk.clear();
      render();
    };
  }

  // Nút Bỏ chọn
  const btnCancelBulkSelect = $('btnCancelBulkSelect');
  if (btnCancelBulkSelect) {
    btnCancelBulkSelect.onclick = () => {
      selectedAccIdsForBulk.clear();
      list.querySelectorAll('.acc-select-cb').forEach(cb => cb.checked = false);
      list.querySelectorAll('.acc-card').forEach(card => card.classList.remove('bulk-selected'));
      updateBulkBar();
    };
  }

  if (editSnapshot) {
    const restored = restoreOpenEditBox(list, editSnapshot);
    if (!restored && activeEditAccountId === editSnapshot.id) {
      activeEditAccountId = null;
    }
  }
}

// ── Đồng bộ danh sách tài khoản ngay lập tức lên Supabase khi thêm/sửa/xóa ───────
async function syncAccountsToCloudImmediately(remainingAccs, { allowReduce = false } = {}) {
  try {
    if (_saveAccountsCloudSyncTimer) {
      clearTimeout(_saveAccountsCloudSyncTimer);
      _saveAccountsCloudSyncTimer = null;
    }
    let username = '';
    try {
      const { checkCurrentLicense } = await import('./license.js?v=20261230_0910');
      const lic = await checkCurrentLicense(false);
      username = (lic?.username || '').trim().toLowerCase();
    } catch (_) {}
    if (!username) {
      try {
        const lic = JSON.parse(localStorage.getItem('ntd_store_license') || 'null');
        username = (lic?.username || '').trim().toLowerCase();
      } catch (_) {}
    }
    if (!username) return;

    const sb = await import('./supabase.js?v=20270102_1125');
    if (typeof sb.pushLocalChangesToSupabase === 'function') {
      const { deletedAccounts, accountGroupsList, deletedAccountGroups, accountGroupsUpdatedAt } = await chrome.storage.local.get(['deletedAccounts', 'accountGroupsList', 'deletedAccountGroups', 'accountGroupsUpdatedAt']).catch(() => ({}));
      const keysToSync = ['accounts', 'deletedAccounts'];
      if (Array.isArray(accountGroupsList)) keysToSync.push('accountGroupsList');
      if (deletedAccountGroups && typeof deletedAccountGroups === 'object') keysToSync.push('deletedAccountGroups');
      if (accountGroupsUpdatedAt && typeof accountGroupsUpdatedAt === 'object') keysToSync.push('accountGroupsUpdatedAt');
      await sb.pushLocalChangesToSupabase(username, keysToSync, {
        allowReduce: Boolean(allowReduce),
        accounts: remainingAccs,
        ...(deletedAccounts ? { deletedAccounts } : {}),
        ...(Array.isArray(accountGroupsList) ? { accountGroupsList } : {}),
        ...(deletedAccountGroups && typeof deletedAccountGroups === 'object' ? { deletedAccountGroups } : {}),
        ...(accountGroupsUpdatedAt && typeof accountGroupsUpdatedAt === 'object' ? { accountGroupsUpdatedAt } : {})
      });
    }

    const all = Array.isArray(remainingAccs) ? remainingAccs : [];
    const fbCount = all.filter(a => a.type !== 'fanpage').length;
    const fanpageCount = all.filter(a => a.type === 'fanpage').length;
    const accNuoiCount = all.filter(a => {
      if (a?.type === 'fanpage') return false;
      const isRestricted = Boolean(a?.rateLimitRestrictedUntil && Date.now() < Number(a.rateLimitRestrictedUntil));
      return a?.accountGroup === 'Acc nuôi' || isRestricted || a?.rateLimitRestricted === true;
    }).length;

    if (typeof sb.supabaseUpdateUserStats === 'function') {
      await sb.supabaseUpdateUserStats(username, {
        fb_count: fbCount,
        acc_nuoi_count: accNuoiCount,
        fanpage_count: fanpageCount,
        forceZeroAccountCounts: Boolean(allowReduce)
      });
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ntd_force_telemetry'));
      if (typeof window.ntdForceReportActivity === 'function') {
        window.ntdForceReportActivity();
      }
    }
  } catch (err) {
    console.warn('Sync accounts to cloud immediately error:', err);
  }
}

// ── Xóa tất cả tài khoản Facebook cá nhân (Đưa số lượng về 0 trên hệ thống) ────
const clearAllAccountsBtn = $('clearAllAccountsBtn');
if (clearAllAccountsBtn) {
  clearAllAccountsBtn.onclick = async () => {
    const accs = await loadAccounts();
    const personal = accs.filter(a => a.type !== 'fanpage');
    if (personal.length === 0) {
      msg('Hiện tại chưa có tài khoản Facebook cá nhân nào để xóa.');
      return;
    }
    if (!confirm(`⚠️ CẢNH BÁO: Bạn có chắc chắn muốn xóa TOÀN BỘ ${personal.length} tài khoản Facebook cá nhân khỏi máy này?\n\nSố lượng tài khoản trên hệ thống Supabase sẽ được đồng bộ ngay lập tức về 0.`)) {
      return;
    }
    const remaining = accs.filter(a => a.type === 'fanpage');
    await saveAccounts(remaining, { allowReduce: true });
    const { campaigns = {} } = await chrome.storage.local.get('campaigns');
    personal.forEach(p => { if (campaigns[p.id]) delete campaigns[p.id]; });
    await chrome.storage.local.set({ campaigns });
    msg('✅ Đã xóa toàn bộ nick Facebook cá nhân! Hệ thống đã cập nhật số lượng về 0.', 'ok');
    activeEditAccountId = null;
    render();
    await syncAccountsToCloudImmediately(remaining, { allowReduce: true });
  };
}

// Gắn sự kiện kiểm tra Proxy cho các form thêm tài khoản
handleProxyTestUi($('testPassProxyBtn'), $('fbProxy'), $('passProxyStatus'));
handleProxyTestUi($('testCookieProxyBtn'), $('accProxy'), $('cookieProxyStatus'));

async function syncExtensionRateLimitIntoLocal() {
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (!isWebPlatform || !window.chrome?.runtime?.sendToExtension) return false;
  try {
    const extState = await window.chrome.runtime.sendToExtension({ type: 'GET_STATE', probe: true, timeoutMs: 2500 });
    if (!extState?.ok || !Array.isArray(extState.accounts) || extState.accounts.length === 0) return false;
    const { accounts = [], accountGroupsList = [], deletedAccounts = {} } = await chrome.storage.local.get(['accounts', 'accountGroupsList', 'deletedAccounts']);
    const mergedWithExt = applyAccountDeletionTombstones(
      mergeAccountLists(accounts, extState.accounts, false),
      deletedAccounts
    );
    const { changed: rlChanged, accounts: mergedAccounts } = mergeIsolatedAccountsFromSource(mergedWithExt, extState.accounts);
    const changed = rlChanged || mergedAccounts.length !== accounts.length || JSON.stringify(mergedAccounts) !== JSON.stringify(accounts);
    if (!changed) return false;
    const cleanGroups = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
    if (mergedAccounts.some(a => a?.accountGroup === 'Acc nuôi') && !cleanGroups.includes('Acc nuôi')) cleanGroups.push('Acc nuôi');
    if (mergedAccounts.some(a => a?.accountGroup === RELOGIN_ACCOUNT_GROUP || isAccountReloginRequired(a)) && !cleanGroups.includes(RELOGIN_ACCOUNT_GROUP)) {
      cleanGroups.push(RELOGIN_ACCOUNT_GROUP);
    }
    await chrome.storage.local.set({ accounts: mergedAccounts, accountGroupsList: cleanGroups });
    syncAccountsToCloudImmediately(mergedAccounts, { allowReduce: false }).catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

// ── Init (Tối ưu hiệu năng: Debounce & Lọc sự kiện thay đổi liên quan) ────────
render();

$('accList')?.addEventListener('focusout', () => {
  if (!_deferredPassiveRender) return;
  if (_focusOutFlushTimer) clearTimeout(_focusOutFlushTimer);
  _focusOutFlushTimer = setTimeout(() => {
    const listEl = $('accList');
    if (_deferredPassiveRender && !isUserTypingInsideEditBox(listEl)) {
      _deferredPassiveRender = false;
      render({ passive: true });
    }
  }, 150);
});

let _accRenderDebounce = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.accounts || changes.dailyPostStats || changes.campaigns)) {
    if (_accRenderDebounce) clearTimeout(_accRenderDebounce);
    _accRenderDebounce = setTimeout(() => render({ passive: true }), 150);
  }
});

// Tự động quét cookie & đồng bộ tài khoản đa thiết bị ngay khi mở trang
chrome.runtime.sendMessage({ type: 'SYNC_COOKIES_NOW' }).catch(() => {});
(async () => {
  try {
    // Kiểm tra phiên bản Extension trên Chrome: nếu đang chạy bản cũ (< 0.6.9) dễ gây nhảy nhóm acc khi đồng bộ
    const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
    if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
      window.chrome.runtime.sendToExtension({ type: 'PING', timeoutMs: 2500 }).then((pingRes) => {
        const ver = String(pingRes?.version || '').trim();
        const parts = ver.split('.').map(n => parseInt(n, 10) || 0);
        const isOutdated = Boolean(ver && (parts[0] === 0 && (parts[1] < 6 || (parts[1] === 6 && parts[2] < 11))));
        if (isOutdated && typeof document !== 'undefined' && !document.getElementById('ntdOutdatedExtBanner')) {
          const banner = document.createElement('div');
          banner.id = 'ntdOutdatedExtBanner';
          banner.style.cssText = 'margin:10px 0 14px 0;padding:10px 14px;border-radius:10px;background:#fffbeb;border:1.5px solid #f59e0b;color:#92400e;font-size:12.5px;line-height:1.5;display:flex;align-items:center;justify-content:space-between;gap:10px';
          banner.innerHTML = `<span>⚠️ <b>Extension NTD Agency trên Chrome của bạn đang ở bản cũ (v${ver})</b>. Hãy cập nhật &amp; bấm <b>Tải lại (↻)</b> trong <code>chrome://extensions</code> lên bản <b>0.6.11</b> để tránh bị nhảy nhóm acc và hiện đầy đủ thông báo lỗi Proxy khi bấm Đăng nhập FB.</span>`;
          const dismiss = document.createElement('button');
          dismiss.type = 'button';
          dismiss.textContent = 'Đóng';
          dismiss.style.cssText = 'background:#fef3c7;border:1px solid #f59e0b;color:#92400e;border-radius:6px;padding:4px 10px;font-size:11.5px;font-weight:700;cursor:pointer;flex-shrink:0';
          dismiss.onclick = () => banner.remove();
          banner.appendChild(dismiss);
          const msgEl = $('msg');
          if (msgEl && msgEl.parentNode) msgEl.parentNode.insertBefore(banner, msgEl);
        }
      }).catch(() => {});
    }
    // 1. Kéo dữ liệu mới nhất từ Cloud Supabase TRƯỚC (để các phân nhóm mới nhất không bị bản cũ trên Extension đè mất)
    const { getActiveSyncUsername, hydrateLocalFromSupabase } = await import('./supabase.js?v=20270102_1125');
    const username = await getActiveSyncUsername();
    let cloudChanged = false;
    if (username) {
      const hRes = await hydrateLocalFromSupabase(username, { force: false });
      const updKeys = Array.isArray(hRes?.updatedKeys) ? hRes.updatedKeys : [];
      cloudChanged = updKeys.some(k => k === 'accounts' || k === 'accountGroupsList' || k === 'deletedAccounts' || k === 'deletedAccountGroups' || k === 'accountGroupsUpdatedAt');
    }
    // 2. Sau đó mới gộp trạng thái cách ly/cookie mới từ Extension vào bản Web đã hydrate
    const extUpdated = await syncExtensionRateLimitIntoLocal();
    // 3. Luôn đồng bộ ngược bản mới nhất xuống Extension storage để Extension không giữ nhóm cũ cho ngày hôm sau
    await pushHydratedAccountsToExtension();
    if (extUpdated || cloudChanged) await render({ passive: true });
  } catch (_) {}
})();

// Nút Quét & Đồng bộ ngay trên banner (Quét cookie Chrome + Đồng bộ Cloud Supabase 2 chiều)
const forceSyncBtn = $('forceSyncAllBtn');
if (forceSyncBtn) {
  forceSyncBtn.onclick = async () => {
    forceSyncBtn.disabled = true;
    forceSyncBtn.textContent = '⏳ Đang quét & đồng bộ...';
    try {
      // 1. Quét cookies từ Chrome & kéo trạng thái Acc nuôi từ Extension
      const res = await chrome.runtime.sendMessage({ type: 'SYNC_COOKIES_NOW' }).catch(() => null);
      await syncExtensionRateLimitIntoLocal();

      // 2. Kéo và gộp tài khoản từ Supabase Cloud về máy (force: true)
      let cloudRes = null;
      try {
        const { getActiveSyncUsername, hydrateLocalFromSupabase } = await import('./supabase.js?v=20270102_1125');
        const username = await getActiveSyncUsername();
        if (username) {
          cloudRes = await hydrateLocalFromSupabase(username, { force: true });
          await pushHydratedAccountsToExtension();
        }
      } catch (err) {
        console.warn('Lỗi đồng bộ Cloud:', err);
      }

      await render();
      if (res?.ok) {
        msg('✅ Đã quét cookie Chrome và đồng bộ tất cả tài khoản từ Cloud!', 'ok');
      } else {
        msg('✅ Đã đồng bộ tài khoản từ Cloud thành công!', 'ok');
      }
    } catch (e) {
      msg('Lỗi đồng bộ: ' + e.message, 'err');
    } finally {
      forceSyncBtn.disabled = false;
      forceSyncBtn.textContent = '🔄 Quét & Đồng bộ ngay';
    }
  };
}

// ── Nút Đăng xuất Facebook trên Chrome để thêm nick mới không bị dính nick cũ ────
async function logoutFacebookOnChrome() {
  const isWebPlatform = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  msg('⏳ Đang xóa phiên Facebook cũ trên Chrome...');
  try {
    if (isWebPlatform && window.chrome?.runtime?.sendToExtension) {
      await window.chrome.runtime.sendToExtension({
        type: 'CLEAR_FACEBOOK_SESSION',
        openLoginTab: true
      });
    } else {
      await chrome.runtime.sendMessage({
        type: 'CLEAR_FACEBOOK_SESSION',
        openLoginTab: true
      });
    }
    msg('✅ Đã đăng xuất Facebook trên Chrome! Tab đăng nhập mới đã mở để bạn thêm hoặc đăng nhập nick mới.', 'ok');
  } catch (err) {
    window.open('https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2F', '_blank');
    msg('✅ Đã mở trang đăng nhập Facebook mới.', 'ok');
  }
}

const logoutBtn = $('logoutFbBtn');
if (logoutBtn) logoutBtn.onclick = logoutFacebookOnChrome;
document.querySelectorAll('.logout-fb-quick-btn').forEach(btn => {
  btn.onclick = logoutFacebookOnChrome;
});

// ── Nút 1-click Tự cứu các nick bị out (ACC ĐĂNG NHẬP LẠI) & Tự động đăng nhập lại tất cả ──
const autoReloginExpiredBtn = $('autoReloginExpiredBtn');
const autoReloginAllBtn = $('autoReloginAllBtn');
const stopAutoReloginBtn = $('stopAutoReloginBtn');
let _batchReloginRunning = false;
let _batchReloginStopRequested = false;

function updateExpiredReloginButton(accounts = []) {
  if (!autoReloginExpiredBtn) return;
  if (_batchReloginRunning) return;
  const { totalExpired, eligible } = selectExpiredAccountsForBatchRelogin(accounts);
  const countSpan = $('autoReloginExpiredCount');
  if (countSpan) countSpan.textContent = String(totalExpired);
  if (totalExpired > 0) {
    autoReloginExpiredBtn.style.display = '';
    autoReloginExpiredBtn.title = `Chỉ tự động đăng nhập lại ${eligible.length}/${totalExpired} nick đang bị out (ACC ĐĂNG NHẬP LẠI) có lưu Mật khẩu, bỏ qua nhanh nick Checkpoint/Proxy lỗi và tự trả về nhóm cũ`;
  } else {
    autoReloginExpiredBtn.style.display = 'none';
  }
}

if (stopAutoReloginBtn) {
  stopAutoReloginBtn.onclick = () => {
    if (!_batchReloginRunning) return;
    _batchReloginStopRequested = true;
    stopAutoReloginBtn.disabled = true;
    stopAutoReloginBtn.textContent = '⏳ Đang dừng...';
    msg('⏹️ Đang dừng sau khi hoàn tất tài khoản hiện tại...', 'warn');
  };
}

async function waitInterruptibleGap(totalMs) {
  const stepMs = 400;
  let elapsed = 0;
  while (elapsed < totalMs && !_batchReloginStopRequested) {
    const chunk = Math.min(stepMs, totalMs - elapsed);
    await new Promise(r => setTimeout(r, chunk));
    elapsed += chunk;
  }
}

async function runBatchAutoRelogin({ mode = 'expired', triggerBtn = null } = {}) {
  if (_batchReloginRunning) {
    msg('⏳ Quá trình tự động đăng nhập lại đang chạy, vui lòng chờ hoặc bấm Dừng.', 'warn');
    return;
  }

  const accs = await loadAccounts();
  let eligible = [];
  let missingCredentials = [];

  if (mode === 'expired') {
    const sel = selectExpiredAccountsForBatchRelogin(accs);
    if (sel.totalExpired === 0) {
      msg('✅ Hiện không có tài khoản nào trong nhóm ACC ĐĂNG NHẬP LẠI.', 'ok');
      updateExpiredReloginButton(accs);
      return;
    }
    eligible = sel.eligible;
    missingCredentials = sel.missingCredentials;
    if (eligible.length === 0) {
      const names = missingCredentials.map(a => a.name || a.fbId || a.id).join(', ');
      alert(`Có ${sel.totalExpired} tài khoản đang bị out nhưng chưa lưu Mật khẩu (${names}).\n\nHãy bấm ⚙️ (Cài đặt) bổ sung Mật khẩu & Mã 2FA Secret Key hoặc dán Cookie mới.`);
      return;
    }
    const missNote = missingCredentials.length > 0
      ? `\n• Bỏ qua ${missingCredentials.length} nick thiếu Mật khẩu: ${missingCredentials.map(a => a.name).join(', ')}`
      : '';
    const ok = confirm(
      `🔑 Tự cứu ${eligible.length} nick đang bị out (ACC ĐĂNG NHẬP LẠI):\n` +
      `• Chạy ngầm lần lượt từng nick (giãn cách 5-8 giây/nick để an toàn chống 956/282).\n` +
      `• Tự giải mã 2FA, gặp Checkpoint/sai Pass/Proxy lỗi sẽ bỏ qua nhanh sang nick kế tiếp.\n` +
      `• Nick đăng nhập thành công sẽ tự trả về đúng nhóm cũ.${missNote}\n\n` +
      `Bắt đầu ngay?`
    );
    if (!ok) return;
  } else {
    const personal = accs.filter(a => a.type !== 'fanpage');
    if (personal.length === 0) {
      msg('Chưa có tài khoản Facebook nào trong danh sách.');
      return;
    }
    eligible = personal.filter(a => a.password && (a.email || a.fbId));
    if (eligible.length === 0) {
      alert('Không có tài khoản nào có lưu Mật khẩu để tự động đăng nhập!\n\nHãy bấm vào biểu tượng ⚙️ (Cài đặt) của từng nick để bổ sung Mật khẩu và Mã 2FA Secret Key (chuỗi 16-32 ký tự). Khi đó hệ thống sẽ tự động đăng nhập mà không cần nhập tay.');
      return;
    }
    const ok = confirm(`Hệ thống sẽ lần lượt tự động đăng nhập và cập nhật Cookie mới cho ${eligible.length} tài khoản có lưu Mật khẩu.\n\nTrong quá trình chạy, tab Facebook sẽ mở ngầm để tự điền thông tin và giải mã 2FA.\n\nBạn có muốn bắt đầu không?`);
    if (!ok) return;
  }

  _batchReloginRunning = true;
  _batchReloginStopRequested = false;
  if (autoReloginExpiredBtn) autoReloginExpiredBtn.disabled = true;
  if (autoReloginAllBtn) autoReloginAllBtn.disabled = true;
  if (stopAutoReloginBtn) {
    stopAutoReloginBtn.style.display = '';
    stopAutoReloginBtn.disabled = false;
    stopAutoReloginBtn.textContent = '⏹️ Dừng cứu nick';
  }
  const originalText = triggerBtn ? triggerBtn.innerHTML : '';

  let successCount = 0;
  let failCount = 0;
  const rescuedNames = [];
  const failedDetails = [];

  try {
    for (let i = 0; i < eligible.length; i++) {
      if (_batchReloginStopRequested) break;
      const acc = eligible[i];
      if (triggerBtn) {
        triggerBtn.innerHTML = `⏳ Đang cứu (${i + 1}/${eligible.length}): ${acc.name}...`;
      }
      msg(`⏳ [${i + 1}/${eligible.length}] Đang tự động đăng nhập lại cho "${acc.name}"...`, 'info');

      try {
        const isLast = (i === eligible.length - 1);
        const keepOpen = (mode === 'all') && isLast;
        const loginRes = await sendExtensionCommand({
          type: 'DO_LOGIN',
          email: acc.email || acc.fbId,
          password: acc.password,
          twoFactor: acc.twoFactor || null,
          proxy: acc.proxy || '',
          accountName: acc.name || '',
          existingAccountId: acc.id,
          openFacebookTab: keepOpen,
          keepSession: keepOpen,
          isBackground: !keepOpen,
          failFastOnChallenge: mode === 'expired',
          clearReloginCooldown: true
        });

        if (loginRes?.ok && loginRes.cookies) {
          const currentAccs = await loadAccounts();
          const target = currentAccs.find(a => a.id === acc.id);
          if (target && !isCUserOwnedByAnotherAccount(currentAccs, target.id, loginRes.cUser, target.email)) {
            const { restoredGroup } = restoreAccountAfterBatchRelogin(currentAccs, target.id, loginRes, Date.now());
            await saveAccounts(currentAccs);
            rescuedNames.push(restoredGroup ? `${acc.name} → ${restoredGroup}` : acc.name);
          } else {
            rescuedNames.push(acc.name);
          }
          successCount++;
          msg(`✅ [${i + 1}/${eligible.length}] Cứu thành công: "${acc.name}"!`, 'ok');
          await render();
        } else {
          failCount++;
          const reason = String(loginRes?.error || 'Lỗi đăng nhập').slice(0, 180);
          failedDetails.push(`• ${acc.name}: ${reason}`);
          const currentAccs = await loadAccounts();
          const target = currentAccs.find(a => a.id === acc.id);
          if (target && isAccountReloginRequired(target)) {
            target.reloginReason = reason;
            await saveAccounts(currentAccs);
          }
          msg(`⚠️ [${i + 1}/${eligible.length}] "${acc.name}": ${reason}`, 'err');
        }
      } catch (err) {
        failCount++;
        const reason = String(err?.message || 'Lỗi không xác định').slice(0, 180);
        failedDetails.push(`• ${acc.name}: ${reason}`);
        msg(`❌ [${i + 1}/${eligible.length}] Lỗi "${acc.name}": ${reason}`, 'err');
      }

      if (i < eligible.length - 1 && !_batchReloginStopRequested) {
        const gapMs = mode === 'expired'
          ? (5000 + Math.floor(Math.random() * 3000))
          : 1200;
        await waitInterruptibleGap(gapMs);
      }
    }
  } finally {
    const wasStopped = _batchReloginStopRequested;
    _batchReloginRunning = false;
    _batchReloginStopRequested = false;
    if (triggerBtn && originalText) triggerBtn.innerHTML = originalText;
    if (autoReloginExpiredBtn) autoReloginExpiredBtn.disabled = false;
    if (autoReloginAllBtn) autoReloginAllBtn.disabled = false;
    if (stopAutoReloginBtn) {
      stopAutoReloginBtn.style.display = 'none';
      stopAutoReloginBtn.disabled = false;
    }
    await render();

    const lines = [
      wasStopped ? '⏹️ Đã dừng tự cứu nick bị out:' : '🎉 Hoàn tất tự động đăng nhập lại:',
      `• Thành công & trả về nhóm cũ: ${successCount}/${eligible.length} tài khoản`,
      `• Cần kiểm tra tay: ${failCount} tài khoản`
    ];
    if (missingCredentials.length > 0) {
      lines.push(`• Thiếu Mật khẩu (bỏ qua): ${missingCredentials.length} tài khoản`);
    }
    if (failedDetails.length > 0) {
      lines.push('', 'Chi tiết nick cần kiểm tra:', ...failedDetails.slice(0, 10));
      if (failedDetails.length > 10) lines.push(`... và ${failedDetails.length - 10} nick khác.`);
    }
    alert(lines.join('\n'));
  }
}

if (autoReloginExpiredBtn) {
  autoReloginExpiredBtn.onclick = () => runBatchAutoRelogin({ mode: 'expired', triggerBtn: autoReloginExpiredBtn });
}
if (autoReloginAllBtn) {
  autoReloginAllBtn.onclick = () => runBatchAutoRelogin({ mode: 'all', triggerBtn: autoReloginAllBtn });
}

// Lắng nghe tiến trình đăng nhập thời gian thực và tự động cập nhật cookie từ worker
chrome.runtime.onMessage.addListener(async m => {
  if (m?.type === 'ACCOUNT_RATE_LIMIT_RESTRICTED' || m?.type === 'ACCOUNT_RELOGIN_REQUIRED') {
    const isRateLimit = m.type === 'ACCOUNT_RATE_LIMIT_RESTRICTED';
    try {
      const localSnap = await chrome.storage.local.get(['accounts', 'deletedAccounts', 'accountGroupsList', 'deletedAccountGroups', 'accountGroupsUpdatedAt']).catch(() => ({}));
      const localAccs = Array.isArray(localSnap.accounts) ? localSnap.accounts : [];
      const tombstones = localSnap.deletedAccounts || {};
      if (Array.isArray(m.accounts)) {
        // GỘP an toàn thay vì ghi đè trần m.accounts từ Extension (tránh Extension bản cũ kéo giật nhóm tài khoản về nhóm cũ!)
        const merged = deduplicateAccountList(
          applyAccountDeletionTombstones(
            mergeAccountLists(localAccs, m.accounts, false),
            tombstones
          )
        );
        await chrome.storage.local.set({ accounts: merged });
        syncAccountsToCloudImmediately(merged).catch(() => {});
        await pushHydratedAccountsToExtension();
      }
      if (Array.isArray(m.accountGroupsList)) {
        const sb = await import('./supabase.js?v=20270102_1125');
        const mergedGroups = typeof sb.mergeAccountGroupsLists === 'function'
          ? sb.mergeAccountGroupsLists(
              Array.isArray(localSnap.accountGroupsList) ? localSnap.accountGroupsList : [],
              m.accountGroupsList,
              localSnap.deletedAccountGroups || {},
              false,
              localSnap.accountGroupsUpdatedAt || {}
            )
          : m.accountGroupsList;
        await chrome.storage.local.set({ accountGroupsList: mergedGroups });
      }
    } catch (_) {}
    if (isRateLimit) {
      msg(`🛑 Tài khoản "${m.accountName}" bị cảnh báo Spam Rate Limit! Đã tự động đưa vào nhóm "Acc nuôi" để cách ly & nuôi dưỡng 3 ngày.`, 'warn');
    } else {
      msg(`🔑 Tài khoản "${m.accountName}" bị hết phiên đăng nhập! Đã tự động đưa vào nhóm "${RELOGIN_ACCOUNT_GROUP}" để kiểm tra & đăng nhập lại.`, 'warn');
    }
    await render();
    return;
  }
  if (m?.type === 'COOKIE_AUTO_SYNCED') {
    msg(`⚡ Đã tự động cập nhật cookie mới cho "${m.accountName}" (FB ID: ${m.fbId})!`, 'ok');
    render({ passive: true });
  }
  if (m.type === 'LOGIN_STEP' && m.step) {
    if (m.step === 'session_cleared') {
      if (_activeLoginFlowState) _activeLoginFlowState.sessionClearedSeen = true;
    }
    else if (m.step === 'step2') {
      if (_activeLoginFlowState) _activeLoginFlowState.sessionClearedSeen = true;
      setStep('step1', 'done'); setStep('step2', 'active');
    }
    else if (m.step === 'step3') {
      if (_activeLoginFlowState) _activeLoginFlowState.sessionClearedSeen = true;
      setStep('step2', 'done'); setStep('step3', 'active');
    }
    else if (m.step === 'step4') {
      if (_activeLoginFlowState) {
        _activeLoginFlowState.sessionClearedSeen = true;
        _activeLoginFlowState.loginSubmittedSeen = true;
      }
      setStep('step3', 'done'); setStep('step4', 'active');
    }
    else if (m.step === 'step_2fa') {
      if (_activeLoginFlowState) {
        _activeLoginFlowState.sessionClearedSeen = true;
        _activeLoginFlowState.loginSubmittedSeen = true;
      }
      const el = $('step_2fa');
      if (el) {
        el.style.display = 'flex';
        el.className = 'step-active';
      }
      $('progressTitle').textContent = '⚠️ Hãy nhập mã 2FA trên tab Facebook vừa mở...';
    }
    else if (m.step === 'step5') {
      if (_activeLoginFlowState) {
        _activeLoginFlowState.sessionClearedSeen = true;
        _activeLoginFlowState.loginSubmittedSeen = true;
      }
      const el = $('step_2fa');
      if (el && el.style.display !== 'none') el.className = 'step-done';
      setStep('step4', 'done');
      setStep('step5', 'active');
    }
  }
});

// ── Direct 1-Click JSON Backup & Restore ───────────────────────────────────────
$('accBackupBtn')?.addEventListener('click', async () => {
  try {
    const data = await exportJsonBackup();
    msg(`✅ Đã tải file sao lưu (${data.accounts.length} nick, ${data.groupCategories.length} nhóm)!`);
  } catch (e) {
    msg('❌ Lỗi sao lưu: ' + e.message, 'err');
  }
});

$('accRestoreBtn')?.addEventListener('click', () => {
  $('accRestoreInput')?.click();
});

$('accRestoreInput')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const data = await parseJsonFile(file);
    const res = await applyRestoredData(data);
    alert(`🎉 Khôi phục dữ liệu thành công!\n• ${res.accCount} tài khoản Facebook\n• ${res.catCount} danh mục nhóm.\n\nTrang sẽ tự động tải lại ngay.`);
    window.location.reload();
  } catch (err) {
    alert('❌ Lỗi nạp file sao lưu: ' + err.message);
  } finally {
    e.target.value = '';
  }
});

// ── Reset All Daily Post Counts ──────────────────────────────────────────────
$('resetAllDailyBtn')?.addEventListener('click', async () => {
  if (!confirm('Đặt lại số bài group đã đăng hôm nay của TẤT CẢ tài khoản về 0?')) return;
  try {
    const res = await sendExtensionCommand({ type: 'RESET_ALL_DAILY_COUNT' });
    if (res && res.ok === false) throw new Error(res.error || 'Không thể đặt lại.');
    const { dailyPostStats = {}, accounts = [] } = await chrome.storage.local.get(['dailyPostStats', 'accounts']);
    const fanpageIds = new Set((accounts || []).filter(a => a.type === 'fanpage').map(a => a.id));
    const nextStats = {};
    for (const [k, v] of Object.entries(dailyPostStats || {})) {
      if (fanpageIds.has(k)) nextStats[k] = v;
    }
    await chrome.storage.local.set({ dailyPostStats: nextStats });
    msg('✅ Đã đặt lại số bài hôm nay của tất cả tài khoản về 0.');
    render();
  } catch (e) { msg('Lỗi đặt lại: ' + e.message, 'err'); }
});

// ── Full Backup, Restore & 1-Touch Cloud Sync System ─────────────────────────
initSyncModal({
  triggerBtnId: 'openSyncModalBtn',
  defaultTab: 'restore',
  onRestoreSuccess: () => window.location.reload()
});

