/**
 * NTD Agency - Facebook Notifications & Interactions Hub (notifications.js)
 * Tổng hợp tin nhắn Messenger & bình luận bài viết theo từng nick Facebook,
 * đồng bộ Zalo Bot và mở đúng phiên nick để trả lời chỉ bằng 1 bấm.
 */
import { enforceLicenseGate } from './license.js?v=20261218_1635';
const activeLicenseInfo = await enforceLicenseGate();

import {
  ENABLE_FB_MESSENGER_SCAN,
  countUnreadNotifications,
  filterFacebookNotifications,
  filterNotificationsByViewerAccess,
  buildNotificationAccountSummaries,
  buildNotificationOwnerSummaries,
  buildNotificationCompositeKey,
  mergeFacebookNotifications,
  mergeNotificationsAcrossOwners,
  markNotificationsDeleted,
  isAdminNotificationActor,
  normalizeNotificationOwner,
  extractPostIdentityFromUrl,
  sanitizeNotificationGroupName,
  extractGroupNameFromNotifText,
  isNotificationRelevantToOwnPosts,
  isNotificationWithinLast24Hours,
  dedupeDailyNotifications,
  pruneExpiredNotifications
} from './fb_notifications_helper.js?v=20261218_1635';

const $ = id => document.getElementById(id);

let ownNotifications = [];
let storedNotificationsOwner = '';
let cloudRowsByOwner = new Map();
let cloudAccountsByOwner = new Map();
let trackedPostIdsByAccount = new Map();
let notifications = [];
let accounts = [];
let selectedAccountId = 'all';
let selectedOwner = 'all';
let toastTimer = null;

function resolveViewerActor() {
  let lic = activeLicenseInfo;
  if (!lic) {
    try {
      const raw = localStorage.getItem('ntd_store_license') || localStorage.getItem('dg_license_cache');
      if (raw) lic = JSON.parse(raw);
    } catch (_) {}
  }
  const username = normalizeNotificationOwner(lic?.username);
  const role = String(lic?.role || 'member').trim().toLowerCase();
  const isAdmin = isAdminNotificationActor({ username, role });
  return { username, role: isAdmin ? 'admin' : 'member', isAdmin };
}

const viewerActor = resolveViewerActor();

function canAdoptLegacyUnowned() {
  if (!viewerActor.username) return false;
  return !storedNotificationsOwner || storedNotificationsOwner === viewerActor.username;
}

function getScopedOwnNotifications() {
  if (!viewerActor.username && !viewerActor.isAdmin) return [];
  const allowLegacy = canAdoptLegacyUnowned();
  return filterNotificationsByViewerAccess(
    ownNotifications,
    { username: viewerActor.username, role: 'member' },
    { allowUnownedLegacy: allowLegacy }
  ).map(x => ({
    ...x,
    ownerUsername: normalizeNotificationOwner(x.ownerUsername) || viewerActor.username
  }));
}

function recomputeVisibleNotifications() {
  const scopedOwn = getScopedOwnNotifications();
  if (!viewerActor.isAdmin) {
    notifications = scopedOwn.filter(x => x && !x.deleted);
    return notifications;
  }

  const ownerEntries = [];
  const ownUser = viewerActor.username;
  for (const [owner, list] of cloudRowsByOwner.entries()) {
    if (ownUser && owner === ownUser) {
      const { merged } = mergeFacebookNotifications(list, scopedOwn);
      ownerEntries.push({ ownerUsername: owner, items: merged });
    } else {
      ownerEntries.push({ ownerUsername: owner, items: list });
    }
  }
  if (ownUser && !cloudRowsByOwner.has(ownUser) && scopedOwn.length > 0) {
    ownerEntries.push({ ownerUsername: ownUser, items: scopedOwn });
  } else if (!ownUser && scopedOwn.length > 0) {
    ownerEntries.push({ ownerUsername: '', items: scopedOwn });
  }

  notifications = mergeNotificationsAcrossOwners(ownerEntries);
  return notifications;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = $('nfToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function formatTimeAgo(ts, timeLabel = '') {
  if (timeLabel) return timeLabel;
  if (!ts) return '--';
  const diffMin = Math.floor((Date.now() - Number(ts)) / 60000);
  if (diffMin < 1) return 'Vừa xong';
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} giờ trước`;
  return new Date(Number(ts)).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

async function sendExtCommand(message) {
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    return await window.chrome.runtime.sendToExtension(message);
  }
  return await chrome.runtime.sendMessage(message);
}

async function persistOwnNotifications(nextOwnList) {
  const cleanOwn = (Array.isArray(nextOwnList) ? nextOwnList : [])
    .filter(x => x && typeof x === 'object')
    .map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || viewerActor.username }));
  ownNotifications = cleanOwn;
  if (viewerActor.username) storedNotificationsOwner = viewerActor.username;
  const storageObj = { fbNotifications: cleanOwn };
  if (viewerActor.username) storageObj.fbNotificationsOwner = viewerActor.username;
  await chrome.storage.local.set(storageObj);

  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    window.chrome.runtime.sendToExtension({
      type: 'SYNC_DATA_TO_EXTENSION',
      data: storageObj
    }).catch(() => {});
  }
  try {
    const { getActiveSyncUsername, pushLocalChangesToSupabase } = await import('./supabase.js?v=20261218_1635');
    const username = viewerActor.username || (await getActiveSyncUsername());
    if (username) {
      await pushLocalChangesToSupabase(username, ['fbNotifications'], { allowReduce: true, fbNotifications: cleanOwn }).catch(() => {});
    }
  } catch (_) {}
}

async function applyOwnerUpdatesMap(ownerUpdates) {
  const { supabasePushUserNotifications } = await import('./supabase.js?v=20261218_1635');
  const tasks = [];
  for (const [owner, nextList] of ownerUpdates.entries()) {
    const normOwner = normalizeNotificationOwner(owner);
    if (!normOwner || normOwner === viewerActor.username) {
      if (viewerActor.isAdmin && normOwner && cloudRowsByOwner.has(normOwner)) {
        cloudRowsByOwner.set(normOwner, nextList);
      }
      tasks.push(persistOwnNotifications(nextList));
    } else if (viewerActor.isAdmin) {
      cloudRowsByOwner.set(normOwner, nextList);
      tasks.push(supabasePushUserNotifications(normOwner, nextList).catch(() => {}));
    }
  }
  await Promise.all(tasks);
  recomputeVisibleNotifications();
}

function renderScanTargetDropdown() {
  const sel = $('nfScanTargetSelect');
  if (!sel) return;
  const prev = sel.value || 'all';
  const eligible = accounts.filter(a => {
    if (!a) return false;
    if (a.type === 'fanpage') return true;
    return Boolean(a.cookies && a.cookies.trim());
  });
  sel.innerHTML = `<option value="all">🤖 Quét tất cả nick (${eligible.length})</option>` +
    eligible.map(a => `<option value="${escapeHtml(a.id)}">${a.type === 'fanpage' ? '📢' : '👤'} ${escapeHtml(a.name)}</option>`).join('');
  sel.value = eligible.some(a => a.id === prev) ? prev : 'all';
}

function renderRoleHeader() {
  const badge = $('nfRoleBadge');
  if (!badge) return;
  if (viewerActor.isAdmin) {
    badge.textContent = '👑 Admin · Xem tất cả nhân viên';
    badge.className = 'nf-role-pill admin';
  } else {
    badge.textContent = `🔒 Chỉ dữ liệu của ${viewerActor.username || 'bạn'}`;
    badge.className = 'nf-role-pill';
  }
  badge.hidden = false;
}

function rebuildTrackedPostIdsMap(records = [], campaigns = {}) {
  const map = new Map();
  const add = (accId, pid) => {
    if (!accId || !pid) return;
    if (!map.has(accId)) map.set(accId, new Set());
    map.get(accId).add(String(pid).toLowerCase());
  };
  for (const r of (Array.isArray(records) ? records : [])) {
    if (!r?.accountId) continue;
    const pid = r.postId || extractPostIdentityFromUrl(r.postUrl || '');
    if (pid) add(r.accountId, pid);
  }
  if (campaigns && typeof campaigns === 'object') {
    for (const [accId, camp] of Object.entries(campaigns)) {
      for (const j of (camp?.jobs || [])) {
        if (j?.postUrl && !/\/your_posts\/?$/i.test(j.postUrl)) {
          add(accId, extractPostIdentityFromUrl(j.postUrl));
        }
      }
    }
  }
  trackedPostIdsByAccount = map;
}

function isOwnPostsFilterEnabled() {
  const el = $('nfOwnPostsOnlyCheck');
  return el ? Boolean(el.checked) : true;
}

function isLast24hFilterEnabled() {
  const el = $('nfLast24hCheck');
  return el ? Boolean(el.checked) : true;
}

function isDedupeDailyEnabled() {
  const el = $('nfDedupeDailyCheck');
  return el ? Boolean(el.checked) : true;
}

function getRelevantBaseNotifications() {
  let active = notifications.filter(x => x && !x.deleted);
  if (!ENABLE_FB_MESSENGER_SCAN) {
    active = active.filter(x => x.type !== 'message' && x.type !== 'pin');
  }
  if (isLast24hFilterEnabled()) {
    const now = Date.now();
    active = active.filter(x => isNotificationWithinLast24Hours(x, now));
  }
  if (isOwnPostsFilterEnabled()) {
    active = active.filter(x => isNotificationRelevantToOwnPosts(x, { trackedPostIdsByAccount }));
  }
  if (isDedupeDailyEnabled()) {
    active = dedupeDailyNotifications(active).list;
  }
  return active;
}

function getOwnerScopedNotifications() {
  const active = getRelevantBaseNotifications();
  if (!viewerActor.isAdmin || selectedOwner === 'all') return active;
  return active.filter(x => (normalizeNotificationOwner(x.ownerUsername) || '(chưa gắn user)') === selectedOwner);
}

function renderOwnerChips() {
  const wrap = $('nfOwnerChips');
  if (!wrap) return;
  if (!viewerActor.isAdmin) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }

  const active = getRelevantBaseNotifications();
  const summaries = buildNotificationOwnerSummaries(active);
  const totalUnread = countUnreadNotifications(active);

  if (selectedOwner !== 'all' && !summaries.some(s => s.ownerUsername === selectedOwner)) {
    selectedOwner = 'all';
  }

  wrap.hidden = false;
  const chips = [
    `<button type="button" class="nf-acc-chip nf-owner-chip ${selectedOwner === 'all' ? 'active' : ''}" data-owner="all">
      <span>Tất cả nhân viên (${active.length})</span>
      ${totalUnread > 0 ? `<span class="nf-acc-unread">${totalUnread} mới</span>` : ''}
    </button>`,
    ...summaries.map(s => `
      <button type="button" class="nf-acc-chip nf-owner-chip ${selectedOwner === s.ownerUsername ? 'active' : ''}" data-owner="${escapeHtml(s.ownerUsername)}">
        <span>👤 ${escapeHtml(s.ownerUsername)} (${s.total})</span>
        ${s.unread > 0 ? `<span class="nf-acc-unread">${s.unread}</span>` : ''}
      </button>
    `)
  ];

  wrap.innerHTML = `<span class="nf-chips-label">Theo nhân viên:</span>${chips.join('')}`;
  wrap.querySelectorAll('.nf-owner-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedOwner = btn.getAttribute('data-owner') || 'all';
      selectedAccountId = 'all';
      renderAll();
    });
  });
}

function renderKPIs() {
  const active = getOwnerScopedNotifications();
  const unread = countUnreadNotifications(active);
  const msgs = active.filter(x => x.type === 'message');
  const cmts = active.filter(x => x.type === 'comment');
  const withPhone = active.filter(x => x.hasPhone);

  if ($('nfKpiUnread')) $('nfKpiUnread').textContent = unread.toLocaleString('vi-VN');
  if ($('nfKpiTotalSub')) $('nfKpiTotalSub').textContent = `Tổng ${active.length.toLocaleString('vi-VN')} thông báo đã lưu`;
  if ($('nfKpiMessages')) $('nfKpiMessages').textContent = msgs.length.toLocaleString('vi-VN');
  if ($('nfKpiMessagesSub')) $('nfKpiMessagesSub').textContent = `${msgs.filter(x => x.status !== 'handled').length} chưa xử lý`;
  if ($('nfKpiComments')) $('nfKpiComments').textContent = cmts.length.toLocaleString('vi-VN');
  if ($('nfKpiCommentsSub')) $('nfKpiCommentsSub').textContent = `${cmts.filter(x => x.status !== 'handled').length} chưa xử lý`;
  if ($('nfKpiPhones')) $('nfKpiPhones').textContent = withPhone.length.toLocaleString('vi-VN');
  syncKpiFilterActiveUI();
}

function syncKpiFilterActiveUI() {
  const statusVal = $('nfStatusFilter')?.value || 'all';
  const typeVal = ENABLE_FB_MESSENGER_SCAN ? ($('nfTypeFilter')?.value || 'all') : 'comment';
  const phoneOnly = Boolean($('nfPhoneOnlyCheck')?.checked);

  const setActive = (id, isActive) => {
    const el = $(id);
    if (!el) return;
    el.classList.toggle('active', Boolean(isActive));
    el.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  };

  setActive('nfKpiUnreadCard', statusVal === 'unread');
  setActive('nfKpiMessagesCard', ENABLE_FB_MESSENGER_SCAN && typeVal === 'message');
  setActive('nfKpiCommentsCard', ENABLE_FB_MESSENGER_SCAN
    ? typeVal === 'comment'
    : (statusVal === 'all' && !phoneOnly));
  setActive('nfKpiPhonesCard', phoneOnly);
}

function handleKpiFilterClick(filterKind) {
  const statusEl = $('nfStatusFilter');
  const typeEl = $('nfTypeFilter');
  const phoneEl = $('nfPhoneOnlyCheck');

  if (filterKind === 'unread') {
    const nextUnread = (statusEl?.value || 'all') !== 'unread';
    if (statusEl) statusEl.value = nextUnread ? 'unread' : 'all';
    if (nextUnread && phoneEl) phoneEl.checked = false;
  } else if (filterKind === 'message') {
    if (!ENABLE_FB_MESSENGER_SCAN) return;
    const nextMsg = (typeEl?.value || 'all') !== 'message';
    if (typeEl) typeEl.value = nextMsg ? 'message' : 'all';
    if (nextMsg && statusEl) statusEl.value = 'all';
    if (nextMsg && phoneEl) phoneEl.checked = false;
  } else if (filterKind === 'comment') {
    if (ENABLE_FB_MESSENGER_SCAN) {
      const nextCmt = (typeEl?.value || 'all') !== 'comment';
      if (typeEl) typeEl.value = nextCmt ? 'comment' : 'all';
      if (nextCmt && statusEl) statusEl.value = 'all';
      if (nextCmt && phoneEl) phoneEl.checked = false;
    } else {
      if (statusEl) statusEl.value = 'all';
      if (phoneEl) phoneEl.checked = false;
    }
  } else if (filterKind === 'phone') {
    const nextPhone = !Boolean(phoneEl?.checked);
    if (phoneEl) phoneEl.checked = nextPhone;
    if (nextPhone && statusEl) statusEl.value = 'all';
  }

  syncKpiFilterActiveUI();
  renderList();
}

function renderAccountChips() {
  const wrap = $('nfAccountChips');
  if (!wrap) return;
  const active = getOwnerScopedNotifications();
  const visibleAccounts = (!viewerActor.isAdmin || selectedOwner === 'all' || selectedOwner === viewerActor.username)
    ? accounts
    : (cloudAccountsByOwner.get(selectedOwner) || []);
  const summaries = buildNotificationAccountSummaries(active, visibleAccounts, {
    isAdmin: viewerActor.isAdmin,
    viewerUsername: viewerActor.username
  });
  const totalUnread = countUnreadNotifications(active);

  if (selectedAccountId !== 'all' && !summaries.some(s => (s.key || s.accountId) === selectedAccountId || s.accountId === selectedAccountId)) {
    selectedAccountId = 'all';
  }

  const chips = [
    `<button type="button" class="nf-acc-chip ${selectedAccountId === 'all' ? 'active' : ''}" data-acc-id="all">
      <span>Tất cả nick (${active.length})</span>
      ${totalUnread > 0 ? `<span class="nf-acc-unread">${totalUnread} mới</span>` : ''}
    </button>`,
    ...summaries.map(s => {
      const chipKey = s.key || s.accountId;
      const ownerSuffix = (viewerActor.isAdmin && selectedOwner === 'all' && s.ownerUsername && s.ownerUsername !== viewerActor.username)
        ? ` · ${s.ownerUsername}`
        : '';
      return `
      <button type="button" class="nf-acc-chip ${selectedAccountId === chipKey ? 'active' : ''}" data-acc-id="${escapeHtml(chipKey)}">
        <span>${s.accountType === 'fanpage' ? '📢' : '👤'} ${escapeHtml(s.accountName + ownerSuffix)} (${s.total})</span>
        ${s.unread > 0 ? `<span class="nf-acc-unread">${s.unread}</span>` : ''}
      </button>
    `;
    })
  ];

  wrap.innerHTML = `<span class="nf-chips-label">Theo từng nick:</span>${chips.join('')}`;
  wrap.querySelectorAll('.nf-acc-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedAccountId = btn.getAttribute('data-acc-id') || 'all';
      renderList();
      renderAccountChips();
    });
  });
}

function getCurrentFilters() {
  return {
    viewerActor,
    allowUnownedLegacy: canAdoptLegacyUnowned(),
    ownPostsOnly: isOwnPostsFilterEnabled(),
    within24h: isLast24hFilterEnabled(),
    dedupeDaily: isDedupeDailyEnabled(),
    trackedPostIdsByAccount,
    ownerUsername: viewerActor.isAdmin ? selectedOwner : 'all',
    accountId: selectedAccountId,
    type: ENABLE_FB_MESSENGER_SCAN ? ($('nfTypeFilter')?.value || 'all') : 'comment',
    status: $('nfStatusFilter')?.value || 'all',
    phoneOnly: Boolean($('nfPhoneOnlyCheck')?.checked),
    query: $('nfSearchInput')?.value || ''
  };
}

function renderList() {
  const listEl = $('nfListView');
  const emptyEl = $('nfEmptyState');
  if (!listEl || !emptyEl) return;

  const filtered = filterFacebookNotifications(notifications, getCurrentFilters());
  if (filtered.length === 0) {
    listEl.innerHTML = '';
    listEl.hidden = true;
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;
  listEl.hidden = false;

  listEl.innerHTML = filtered.map(item => {
    const itemKey = buildNotificationCompositeKey(item);
    const isUnread = item.status !== 'handled';
    const isMsg = item.type === 'message';
    const isPin = item.type === 'pin';
    const typeLabel = isMsg ? '💬 Tin nhắn' : (isPin ? (item.pinStatus === 'wrong_pin' ? '🔐 Sai Mã PIN' : (item.pinStatus === 'pin_fill_failed' ? '🔐 Lỗi tự điền PIN' : '🔐 Cần Mã PIN')) : '💭 Bình luận');
    const typeCls = isMsg ? 'msg' : (isPin ? 'pin' : 'cmt');
    const typeEmoji = isMsg ? '💬' : (isPin ? '🔐' : '💭');
    const phoneBadge = item.hasPhone
      ? `<button type="button" class="nf-badge phone" data-copy-phone="${escapeHtml(item.phones[0])}" title="Bấm để copy SĐT">📞 ${escapeHtml(item.phones.join(', '))}</button>`
      : '';
    const ownerBadge = viewerActor.isAdmin
      ? `<span class="nf-badge owner" title="Nhân viên / tài khoản hệ thống sở hữu">${escapeHtml('🧑 ' + (item.ownerUsername || viewerActor.username || 'n/a'))}</span>`
      : '';

    const rawSnippet = String(item.snippet || '').trim();
    const isE2eeLink = /\/messages\/e2ee\//i.test(item.targetUrl || '');
    const displaySnippet = rawSnippet || (isMsg
      ? (isE2eeLink
          ? '🔐 Tin nhắn mã hóa đầu cuối (E2EE) — bấm "Quét tin nhắn & bình luận" để tự mở đọc nội dung hoặc bấm "Mở nick trả lời".'
          : '(Chưa lấy được nội dung xem trước — bấm "Mở nick trả lời" để xem trực tiếp)')
      : '(Chưa lấy được nội dung bình luận — bấm "Mở nick trả lời" để xem trực tiếp)');
    const safeGroupName = sanitizeNotificationGroupName(item.groupName) || (item.type === 'comment' ? extractGroupNameFromNotifText(rawSnippet) : '');
    const hadPoisonedGroup = Boolean(String(item.groupName || '').trim()) && !sanitizeNotificationGroupName(item.groupName);
    const safePostSnippet = hadPoisonedGroup ? '' : String(item.postSnippet || '').trim();
    const postContextHtml = (safeGroupName || safePostSnippet)
      ? `<div class="nf-post-context">${safeGroupName ? `<span class="nf-post-group">📌 ${escapeHtml(safeGroupName)}</span>` : ''}${safePostSnippet ? `<span class="nf-post-excerpt" title="${escapeHtml(safePostSnippet)}">📝 Bài viết: "${escapeHtml(safePostSnippet.slice(0, 120))}${safePostSnippet.length > 120 ? '...' : ''}"</span>` : ''}</div>`
      : '';

    return `
      <article class="nf-item ${isUnread ? 'unread' : 'handled'}" data-id="${escapeHtml(item.id)}" data-item-key="${escapeHtml(itemKey)}">
        <div class="nf-type-icon ${typeCls}">${typeEmoji}</div>

        <div class="nf-item-body">
          <div class="nf-item-top">
            <span class="nf-sender">${escapeHtml(item.senderName)}</span>
            ${ownerBadge}
            <span class="nf-badge acc">${item.accountType === 'fanpage' ? '📢' : '👤'} ${escapeHtml(item.accountName)}</span>
            <span class="nf-badge ${typeCls}">${typeLabel}</span>
            ${isUnread ? '<span class="nf-badge unread-dot">Chưa xử lý</span>' : '<span class="nf-badge">✓ Đã xử lý</span>'}
            ${phoneBadge}
            ${item.zaloNotifiedAt ? '<span class="nf-badge zalo-sent" title="Đã báo về Zalo Bot">📲 Đã báo Zalo</span>' : ''}
          </div>
          <div class="nf-snippet">${escapeHtml(displaySnippet)}</div>
          ${postContextHtml}
          <div class="nf-meta-line">
            <span>🕒 ${escapeHtml(formatTimeAgo(item.updatedAt || item.createdAt, item.timeLabel))}</span>
            ${item.targetUrl ? `<span style="opacity:0.8">${escapeHtml(item.targetUrl.slice(0, 75))}${item.targetUrl.length > 75 ? '...' : ''}</span>` : ''}
          </div>
        </div>

        <div class="nf-item-actions">
          <button type="button" class="nf-btn primary" data-reply-key="${escapeHtml(itemKey)}" title="Tự nạp Cookie nick này và mở thẳng trang chat/bình luận để trả lời">⚡ Mở nick trả lời</button>
          <button type="button" class="nf-btn" data-toggle-key="${escapeHtml(itemKey)}">${isUnread ? '✓ Đã xử lý' : '↩️ Mở lại'}</button>
          <button type="button" class="nf-btn danger" data-delete-key="${escapeHtml(itemKey)}" title="Xóa thông báo này">🗑️</button>
        </div>
      </article>
    `;
  }).join('');

  listEl.querySelectorAll('[data-reply-key]').forEach(btn => {
    btn.addEventListener('click', () => handleReplyItem(btn.getAttribute('data-reply-key'), btn));
  });
  listEl.querySelectorAll('[data-toggle-key]').forEach(btn => {
    btn.addEventListener('click', () => handleToggleStatus(btn.getAttribute('data-toggle-key')));
  });
  listEl.querySelectorAll('[data-delete-key]').forEach(btn => {
    btn.addEventListener('click', () => handleDeleteItem(btn.getAttribute('data-delete-key')));
  });
  listEl.querySelectorAll('[data-copy-phone]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const p = btn.getAttribute('data-copy-phone');
      try {
        await navigator.clipboard.writeText(p);
        showToast(`✅ Đã copy SĐT: ${p}`);
      } catch (_) {}
    });
  });
}

let liveScanPollTimer = null;

function stopLiveScanPoll() {
  if (liveScanPollTimer) {
    clearInterval(liveScanPollTimer);
    liveScanPollTimer = null;
  }
}

function startLiveScanPoll() {
  if (liveScanPollTimer) return;
  liveScanPollTimer = setInterval(async () => {
    try {
      const stRes = await sendExtCommand({ type: 'FB_NOTIFY_SCAN_GET_STATUS' }).catch(() => null);
      if (!stRes?.ok) return;
      updateScanUI(stRes.status || { running: Boolean(stRes.running) });
      if (!stRes.running && !stRes.status?.running) {
        stopLiveScanPoll();
      }
    } catch (_) {}
  }, 2500);
}

function updateScanUI(status) {
  const banner = $('nfProgressBanner');
  const scanBtn = $('nfScanBtn');
  const stopBtn = $('nfStopScanBtn');
  const isRunning = Boolean(status?.running);

  if (scanBtn) {
    scanBtn.style.display = 'inline-flex';
    scanBtn.disabled = isRunning;
    scanBtn.textContent = isRunning
      ? '⏳ Đang quét...'
      : (ENABLE_FB_MESSENGER_SCAN ? '🔄 Quét tin nhắn & bình luận' : '🔄 Quét thông báo');
  }
  if (stopBtn) {
    stopBtn.style.display = 'inline-flex';
    stopBtn.classList.toggle('is-active', isRunning);
  }
  if (banner) banner.hidden = !isRunning;

  if (isRunning) {
    startLiveScanPoll();
  } else {
    stopLiveScanPoll();
  }

  if (isRunning && status) {
    const total = Math.max(1, Number(status.totalAccounts) || 1);
    const cur = Math.min(total, Number(status.currentIndex) || 0);
    const pct = Math.round((cur / total) * 100);
    const skipPart = (status.skippedCount || 0) > 0 ? ` · Bỏ qua ${status.skippedCount} trùng` : '';
    const prefix = status.isAuto ? '⏰ Tự động quét 1h' : '⏳ Đang quét nick';
    if ($('nfProgressLabel')) $('nfProgressLabel').textContent = `${prefix}: ${status.currentAccountName || '...'} (Thêm ${status.foundCount || 0} mới${skipPart})`;
    if ($('nfProgressCount')) $('nfProgressCount').textContent = `${cur}/${total} nick`;
    if ($('nfProgressFill')) $('nfProgressFill').style.width = `${pct}%`;
  }
}

function renderAutoScanStatusUI(autoStatus = {}) {
  const chk = $('nfAutoScan1hCheck');
  const pill = $('nfAutoScanPill');
  const enabled = autoStatus?.enabled !== false;
  if (chk) chk.checked = enabled;
  if (!pill) return;

  if (!enabled) {
    pill.textContent = '⏸️ Tự quét 1h: Đang tắt';
    pill.title = 'Tự động quét sau mỗi 1 giờ đang tắt. Tích chọn "⏰ Tự động quét 1h" bên dưới để bật lại.';
    return;
  }

  if (autoStatus?.deferred && autoStatus?.skipReason) {
    pill.textContent = '⏳ Tự quét 1h: Đang nhường FB';
    pill.title = `Tạm hoãn tự quét vì: ${autoStatus.skipReason}. Hệ thống sẽ tự chạy ngay khi không còn tiến trình Facebook nào hoạt động.`;
    return;
  }

  const lastAt = Number(autoStatus?.lastRunAt) || 0;
  if (lastAt > 0) {
    const dt = new Date(lastAt);
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    pill.textContent = `⏰ Tự quét 1h: Bật (${hh}:${mm})`;
    pill.title = `Lần tự quét gần nhất: ${hh}:${mm}. Chỉ chạy khi không có tiến trình Facebook nào khác đang hoạt động.`;
  } else {
    pill.textContent = '⏰ Tự quét 1h: Bật';
    pill.title = 'Tự động quét sau mỗi 1 giờ (chỉ chạy khi không có Đăng bài, Nuôi nick, Quét nhóm hay Đăng nhập Facebook nào đang chạy).';
  }
}

function resolveAccountForNotification(item) {
  if (!item) return null;
  const itemOwner = normalizeNotificationOwner(item.ownerUsername);
  if (!itemOwner || itemOwner === viewerActor.username) {
    const localMatch = accounts.find(a => a && a.id === item.accountId);
    if (localMatch) return localMatch;
  }
  if (viewerActor.isAdmin && itemOwner) {
    const ownerAccs = cloudAccountsByOwner.get(itemOwner) || [];
    const cloudMatch = ownerAccs.find(a => a && a.id === item.accountId);
    if (cloudMatch) return cloudMatch;
    if (itemOwner === viewerActor.username) return null;
    // Fallback tìm trong tài khoản local nếu admin có dùng chung nick
    return accounts.find(a => a && a.id === item.accountId) || null;
  }
  return null;
}

function getSourceListForOwner(owner) {
  const norm = normalizeNotificationOwner(owner);
  if (!norm || norm === viewerActor.username) {
    const scopedOwn = getScopedOwnNotifications();
    if (viewerActor.isAdmin && norm && cloudRowsByOwner.has(norm)) {
      return mergeFacebookNotifications(cloudRowsByOwner.get(norm), scopedOwn).merged;
    }
    return scopedOwn;
  }
  return Array.isArray(cloudRowsByOwner.get(norm)) ? cloudRowsByOwner.get(norm) : [];
}

async function handleReplyItem(itemKey, btn) {
  const item = notifications.find(x => buildNotificationCompositeKey(x) === itemKey);
  if (!item) return;
  const acc = resolveAccountForNotification(item);
  if (!acc) {
    showToast('⚠️ Không tìm thấy tài khoản này trong danh sách hiện tại.');
    return;
  }

  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Đang mở nick...';
  try {
    const res = await sendExtCommand({
      type: 'ACTIVATE_ACCOUNT_SESSION',
      accountId: acc.id,
      accountData: acc,
      openFacebookTab: true,
      targetUrl: item.targetUrl || 'https://www.facebook.com/notifications/'
    });
    if (res && res.ok) {
      showToast(`✅ Đã chuyển sang "${acc.name}" và mở trang trả lời!`);
      if (item.status !== 'handled') {
        const owner = normalizeNotificationOwner(item.ownerUsername) || viewerActor.username;
        const srcList = getSourceListForOwner(owner);
        const now = Date.now();
        const nextList = srcList.map(x => buildNotificationCompositeKey(x) === itemKey ? { ...x, status: 'handled', updatedAt: now } : x);
        await applyOwnerUpdatesMap(new Map([[owner, nextList]]));
        renderAll();
      }
    } else {
      showToast(`❌ Không mở được phiên nick: ${res?.error || 'Kiểm tra lại Extension hoặc Cookie'}`);
    }
  } catch (e) {
    showToast(`❌ Lỗi: ${e?.message || e}`);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}

async function handleToggleStatus(itemKey) {
  const item = notifications.find(x => buildNotificationCompositeKey(x) === itemKey);
  if (!item) return;
  const owner = normalizeNotificationOwner(item.ownerUsername) || viewerActor.username;
  if (!viewerActor.isAdmin && owner !== viewerActor.username) return;
  const srcList = getSourceListForOwner(owner);
  const now = Date.now();
  const nextStatus = item.status === 'handled' ? 'unread' : 'handled';
  const nextList = srcList.map(x => buildNotificationCompositeKey(x) === itemKey ? { ...x, status: nextStatus, updatedAt: now } : x);
  await applyOwnerUpdatesMap(new Map([[owner, nextList]]));
  renderAll();
}

async function handleDeleteItem(itemKey) {
  const item = notifications.find(x => buildNotificationCompositeKey(x) === itemKey);
  if (!item) return;
  const owner = normalizeNotificationOwner(item.ownerUsername) || viewerActor.username;
  if (!viewerActor.isAdmin && owner !== viewerActor.username) return;
  const srcList = getSourceListForOwner(owner);
  const nextList = markNotificationsDeleted(srcList, x => buildNotificationCompositeKey(x) === itemKey);
  await applyOwnerUpdatesMap(new Map([[owner, nextList]]));
  renderAll();
  showToast('🗑️ Đã xóa thông báo.');
}

async function loadStateAndRender() {
  renderRoleHeader();
  const st = await chrome.storage.local.get([
    'fbNotifications',
    'fbNotificationsOwner',
    'accounts',
    'fbNotifyScanStatus',
    'fbNotifyDedupeDaily',
    'fbNotifyAutoScanEnabled',
    'fbNotifyAutoScanLastRunAt',
    'fbNotifyAutoScanNextAt',
    'fbNotifyAutoScanDeferred',
    'fbNotifyAutoScanSkipReason',
    'postedPostRecords',
    'campaigns'
  ]);
  if ($('nfDedupeDailyCheck') && typeof st.fbNotifyDedupeDaily === 'boolean') {
    $('nfDedupeDailyCheck').checked = st.fbNotifyDedupeDaily;
  }
  renderAutoScanStatusUI({
    enabled: st.fbNotifyAutoScanEnabled !== false,
    lastRunAt: st.fbNotifyAutoScanLastRunAt || 0,
    nextAt: st.fbNotifyAutoScanNextAt || null,
    deferred: Boolean(st.fbNotifyAutoScanDeferred),
    skipReason: st.fbNotifyAutoScanSkipReason || ''
  });
  ownNotifications = Array.isArray(st.fbNotifications) ? st.fbNotifications : [];
  storedNotificationsOwner = normalizeNotificationOwner(st.fbNotificationsOwner);
  accounts = Array.isArray(st.accounts) ? st.accounts : [];
  rebuildTrackedPostIdsMap(st.postedPostRecords, st.campaigns);
  recomputeVisibleNotifications();
  renderScanTargetDropdown();
  updateScanUI(st.fbNotifyScanStatus || null);

  // Kéo thêm từ Extension (gộp cả fbNotifications lẫn accounts & status quét live) nếu đang ở Webapp
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    try {
      const extState = await window.chrome.runtime.sendToExtension({ type: 'GET_STATE', probe: true, timeoutMs: 2500 });
      if (extState?.ok) {
        if (Array.isArray(extState.fbNotifications) && extState.fbNotifications.length > 0) {
          const allowLegacy = canAdoptLegacyUnowned();
          const scopedIncoming = viewerActor.username
            ? filterNotificationsByViewerAccess(
                extState.fbNotifications,
                { username: viewerActor.username, role: 'member' },
                { allowUnownedLegacy: allowLegacy }
              ).map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || viewerActor.username }))
            : [];
          const scopedLocal = getScopedOwnNotifications();
          const { merged } = mergeFacebookNotifications(scopedLocal, scopedIncoming);
          if (JSON.stringify(merged) !== JSON.stringify(ownNotifications)) {
            ownNotifications = merged;
            if (viewerActor.username) storedNotificationsOwner = viewerActor.username;
            await chrome.storage.local.set({
              fbNotifications: ownNotifications,
              ...(viewerActor.username ? { fbNotificationsOwner: viewerActor.username } : {})
            });
          }
        }
        if (Array.isArray(extState.accounts) && extState.accounts.length > 0) {
          const { mergeAccountLists, applyAccountDeletionTombstones } = await import('./supabase.js?v=20261218_1635');
          const { deletedAccounts = {} } = await chrome.storage.local.get('deletedAccounts').catch(() => ({}));
          const mergedAccs = applyAccountDeletionTombstones(
            mergeAccountLists(accounts, extState.accounts, false),
            deletedAccounts
          );
          if (mergedAccs.length !== accounts.length || JSON.stringify(mergedAccs) !== JSON.stringify(accounts)) {
            accounts = mergedAccs;
            await chrome.storage.local.set({ accounts });
            renderScanTargetDropdown();
          }
        }
        if (extState.fbNotifyScanStatus) updateScanUI(extState.fbNotifyScanStatus);
        if (extState.fbNotifyAutoScanStatus) renderAutoScanStatusUI(extState.fbNotifyAutoScanStatus);
      }
    } catch (_) {}
  }

  // Đồng bộ ngầm từ Supabase Cloud: Admin tải tất cả user, Member chỉ tải của chính mình
  try {
    const {
      getActiveSyncUsername,
      hydrateLocalFromSupabase,
      supabaseFetchAllUserNotifications
    } = await import('./supabase.js?v=20261218_1635');
    const username = viewerActor.username || (await getActiveSyncUsername());
    if (username) {
      const hRes = await hydrateLocalFromSupabase(username, { force: false });
      if (hRes?.changed) {
        const latest = await chrome.storage.local.get(['fbNotifications', 'fbNotificationsOwner', 'accounts']);
        if (Array.isArray(latest.fbNotifications)) ownNotifications = latest.fbNotifications;
        if (latest.fbNotificationsOwner !== undefined) storedNotificationsOwner = normalizeNotificationOwner(latest.fbNotificationsOwner);
        if (Array.isArray(latest.accounts)) accounts = latest.accounts;
        renderScanTargetDropdown();
      }
    }
    if (viewerActor.isAdmin) {
      const adminRes = await supabaseFetchAllUserNotifications();
      if (adminRes?.ok) {
        cloudRowsByOwner = new Map((adminRes.ownerRows || []).map(r => [r.ownerUsername, r.items]));
        cloudAccountsByOwner = new Map(Object.entries(adminRes.accountsByOwner || {}));
      }
    }
  } catch (_) {}

  await autoPruneExpiredNotificationsOver7Days();
  recomputeVisibleNotifications();
  renderAll();
}

async function autoPruneExpiredNotificationsOver7Days() {
  try {
    const now = Date.now();
    const updates = new Map();
    let totalPruned = 0;

    const scopedOwn = getScopedOwnNotifications();
    const ownRes = pruneExpiredNotifications(scopedOwn, now);
    if (ownRes.prunedCount > 0 || ownRes.expiredTombstonesRemoved > 0) {
      totalPruned += ownRes.prunedCount;
      updates.set(viewerActor.username || '', ownRes.list);
    }

    if (viewerActor.isAdmin) {
      for (const [owner, list] of cloudRowsByOwner.entries()) {
        if (owner === viewerActor.username && updates.has(owner)) continue;
        const res = pruneExpiredNotifications(list, now);
        if (res.prunedCount > 0 || res.expiredTombstonesRemoved > 0) {
          totalPruned += res.prunedCount;
          updates.set(owner, res.list);
        }
      }
    }

    if (updates.size > 0) {
      await applyOwnerUpdatesMap(updates);
      if (totalPruned > 0) {
        showToast(`🧹 Đã tự động xóa ${totalPruned} thông báo cũ quá 7 ngày.`);
      }
    }
  } catch (_) {}
}

function renderAll() {
  renderOwnerChips();
  renderKPIs();
  renderAccountChips();
  renderList();
}

// Button handlers
let scanStartPending = false;
$('nfScanBtn')?.addEventListener('click', async () => {
  const btn = $('nfScanBtn');
  if (scanStartPending || btn?.disabled) return;
  scanStartPending = true;
  if (btn) btn.disabled = true;
  const targetVal = $('nfScanTargetSelect')?.value || 'all';
  const accountIds = targetVal === 'all' ? [] : [targetVal];
  try {
    const res = await sendExtCommand({
      type: 'FB_NOTIFY_SCAN_START',
      accountIds,
      accounts,
      dedupeDaily: isDedupeDailyEnabled()
    });
    if (res?.ok) {
      const scanNoun = ENABLE_FB_MESSENGER_SCAN ? 'tin nhắn & bình luận' : 'thông báo bình luận';
      showToast(`🚀 Đã bắt đầu quét ${scanNoun} (${res.totalAccounts || 0} nick)...`);
      updateScanUI({ running: true, currentIndex: 0, totalAccounts: res.totalAccounts || 1, foundCount: 0, skippedCount: 0 });
    } else {
      if (btn) btn.disabled = false;
      alert(res?.error || 'Không thể khởi động quét. Hãy chắc chắn đã nạp Extension NTD Agency bản mới nhất.');
    }
  } catch (e) {
    if (btn) btn.disabled = false;
    alert('❌ Lỗi kết nối Extension: ' + (e?.message || e));
  } finally {
    scanStartPending = false;
  }
});

$('nfStopScanBtn')?.addEventListener('click', async () => {
  const stopBtn = $('nfStopScanBtn');
  if (stopBtn) stopBtn.disabled = true;
  try {
    const res = await sendExtCommand({ type: 'FB_NOTIFY_SCAN_STOP' }).catch(() => null);
    updateScanUI({ running: false });
    if (res?.ok && res?.wasRunning === false) {
      showToast('ℹ️ Hiện không có lượt quét thông báo nào đang chạy.');
    } else if (res?.ok) {
      showToast('⏹️ Đã dừng lượt quét thông báo bình luận này và đóng tab Facebook đang quét.');
    } else {
      showToast('⏹️ Đã gửi lệnh dừng lượt quét thông báo.');
    }
  } finally {
    if (stopBtn) stopBtn.disabled = false;
  }
});

$('nfMarkAllReadBtn')?.addEventListener('click', async () => {
  const scopeItems = getOwnerScopedNotifications().filter(x => x && !x.deleted && x.status !== 'handled');
  if (!scopeItems.length) return;
  const now = Date.now();
  const targetKeys = new Set(scopeItems.map(buildNotificationCompositeKey));
  const ownersToUpdate = new Set(scopeItems.map(x => normalizeNotificationOwner(x.ownerUsername) || viewerActor.username));
  const updates = new Map();
  for (const owner of ownersToUpdate) {
    const srcList = getSourceListForOwner(owner);
    const nextList = srcList.map(x => (!x || x.deleted || !targetKeys.has(buildNotificationCompositeKey(x)))
      ? x
      : { ...x, status: 'handled', updatedAt: now });
    updates.set(owner, nextList);
  }
  await applyOwnerUpdatesMap(updates);
  renderAll();
  showToast('✅ Đã đánh dấu tất cả thông báo là đã xử lý.');
});

$('nfClearHandledBtn')?.addEventListener('click', async () => {
  const scopeHandled = getOwnerScopedNotifications().filter(x => x && !x.deleted && x.status === 'handled');
  if (!scopeHandled.length) {
    showToast('ℹ️ Không có mục nào đã xử lý để dọn.');
    return;
  }
  const targetKeys = new Set(scopeHandled.map(buildNotificationCompositeKey));
  const ownersToUpdate = new Set(scopeHandled.map(x => normalizeNotificationOwner(x.ownerUsername) || viewerActor.username));
  const updates = new Map();
  for (const owner of ownersToUpdate) {
    const srcList = getSourceListForOwner(owner);
    const nextList = markNotificationsDeleted(srcList, x => x && !x.deleted && targetKeys.has(buildNotificationCompositeKey(x)));
    updates.set(owner, nextList);
  }
  await applyOwnerUpdatesMap(updates);
  renderAll();
  showToast('🧹 Đã dọn các thông báo đã xử lý.');
});

$('nfPruneNoiseBtn')?.addEventListener('click', async () => {
  const allActive = notifications.filter(x => {
    if (!x || x.deleted) return false;
    if (viewerActor.isAdmin && selectedOwner !== 'all') {
      return (normalizeNotificationOwner(x.ownerUsername) || '(chưa gắn user)') === selectedOwner;
    }
    return true;
  });
  const now = Date.now();
  const noisyItems = allActive.filter(x =>
    !isNotificationRelevantToOwnPosts(x, { trackedPostIdsByAccount }) ||
    !isNotificationWithinLast24Hours(x, now)
  );
  if (!noisyItems.length) {
    showToast('✨ Không có thông báo quá 24h hoặc tin rác nào cần xóa.');
    return;
  }
  if (!confirm(`Xóa vĩnh viễn ${noisyItems.length} thông báo quá 24h / CMT không thuộc bài nick đăng / tin hệ thống cũ?\n\nHành động này sẽ đồng bộ lên Cloud và chỉ giữ lại tin nhắn & CMT đúng bài trong vòng 24h.`)) {
    return;
  }
  const targetKeys = new Set(noisyItems.map(buildNotificationCompositeKey));
  const ownersToUpdate = new Set(noisyItems.map(x => normalizeNotificationOwner(x.ownerUsername) || viewerActor.username));
  const updates = new Map();
  for (const owner of ownersToUpdate) {
    const srcList = getSourceListForOwner(owner);
    const nextList = markNotificationsDeleted(srcList, x => x && !x.deleted && targetKeys.has(buildNotificationCompositeKey(x)));
    updates.set(owner, nextList);
  }
  await applyOwnerUpdatesMap(updates);
  renderAll();
  showToast(`🗑️ Đã dọn xóa ${noisyItems.length} thông báo quá 24h / tin rác.`);
});

['nfSearchInput', 'nfTypeFilter', 'nfStatusFilter', 'nfPhoneOnlyCheck'].forEach(id => {
  $(id)?.addEventListener(id === 'nfSearchInput' ? 'input' : 'change', () => {
    syncKpiFilterActiveUI();
    renderList();
  });
});
document.querySelectorAll('.nf-kpi-card[data-kpi-filter]').forEach(card => {
  const trigger = () => {
    const kind = card.getAttribute('data-kpi-filter');
    if (kind) handleKpiFilterClick(kind);
  };
  card.addEventListener('click', trigger);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      trigger();
    }
  });
});
$('nfOwnPostsOnlyCheck')?.addEventListener('change', renderAll);
$('nfLast24hCheck')?.addEventListener('change', renderAll);
$('nfDedupeDailyCheck')?.addEventListener('change', () => {
  chrome.storage.local.set({ fbNotifyDedupeDaily: isDedupeDailyEnabled() }).catch(() => {});
  renderAll();
});
$('nfAutoScan1hCheck')?.addEventListener('change', async () => {
  const enabled = Boolean($('nfAutoScan1hCheck')?.checked);
  await chrome.storage.local.set({ fbNotifyAutoScanEnabled: enabled }).catch(() => {});
  renderAutoScanStatusUI({ enabled });
  try {
    const res = await sendExtCommand({ type: 'FB_NOTIFY_SET_AUTO_SCAN', enabled });
    if (res?.ok) renderAutoScanStatusUI(res);
  } catch (_) {}
  showToast(enabled
    ? '⏰ Đã BẬT tự động quét tin nhắn & bình luận mỗi 1 giờ (chỉ chạy khi Facebook không bận).'
    : '⏸️ Đã TẮT chế độ tự động quét mỗi 1 giờ.');
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.fbNotifications || changes.fbNotificationsOwner) {
    if (changes.fbNotifications) {
      ownNotifications = Array.isArray(changes.fbNotifications.newValue) ? changes.fbNotifications.newValue : [];
    }
    if (changes.fbNotificationsOwner) {
      storedNotificationsOwner = normalizeNotificationOwner(changes.fbNotificationsOwner.newValue);
    }
    recomputeVisibleNotifications();
    renderAll();
  }
  if (changes.accounts) {
    accounts = Array.isArray(changes.accounts.newValue) ? changes.accounts.newValue : [];
    renderScanTargetDropdown();
    renderAccountChips();
  }
  if (changes.fbNotifyScanStatus) {
    updateScanUI(changes.fbNotifyScanStatus.newValue || null);
  }
  if (
    changes.fbNotifyAutoScanEnabled ||
    changes.fbNotifyAutoScanLastRunAt ||
    changes.fbNotifyAutoScanDeferred ||
    changes.fbNotifyAutoScanSkipReason
  ) {
    chrome.storage.local.get([
      'fbNotifyAutoScanEnabled',
      'fbNotifyAutoScanLastRunAt',
      'fbNotifyAutoScanNextAt',
      'fbNotifyAutoScanDeferred',
      'fbNotifyAutoScanSkipReason'
    ]).then(cur => renderAutoScanStatusUI({
      enabled: cur.fbNotifyAutoScanEnabled !== false,
      lastRunAt: cur.fbNotifyAutoScanLastRunAt || 0,
      nextAt: cur.fbNotifyAutoScanNextAt || null,
      deferred: Boolean(cur.fbNotifyAutoScanDeferred),
      skipReason: cur.fbNotifyAutoScanSkipReason || ''
    })).catch(() => {});
  }
});

chrome.runtime?.onMessage?.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'FB_NOTIFICATIONS_UPDATED' && Array.isArray(msg.fbNotifications)) {
    const allowLegacy = canAdoptLegacyUnowned();
    ownNotifications = viewerActor.username
      ? filterNotificationsByViewerAccess(
          msg.fbNotifications,
          { username: viewerActor.username, role: 'member' },
          { allowUnownedLegacy: allowLegacy }
        ).map(x => ({ ...x, ownerUsername: normalizeNotificationOwner(x.ownerUsername) || viewerActor.username }))
      : [];
    chrome.storage.local.set({ fbNotifications: ownNotifications }).catch(() => {});
    recomputeVisibleNotifications();
    renderAll();
  }
  if (msg.type === 'FB_NOTIFY_SCAN_PROGRESS' && msg.status) {
    updateScanUI(msg.status);
  }
  if (msg.type === 'FB_NOTIFY_AUTO_SCAN_STATUS' && msg.status) {
    renderAutoScanStatusUI(msg.status);
  }
  if (msg.type === 'FB_NOTIFY_SCAN_DONE' && msg.status) {
    updateScanUI(msg.status);
    if (msg.status.stoppedByUser) return;
    const found = msg.status.foundCount || 0;
    const skipped = msg.status.skippedCount || 0;
    const expired = Array.isArray(msg.status.expiredAccounts) ? msg.status.expiredAccounts : [];
    const expiredSuffix = expired.length > 0 ? ` · ⚠️ ${expired.length} nick hết hạn Cookie (${expired.slice(0, 3).join(', ')}${expired.length > 3 ? '...' : ''})` : '';
    showToast((skipped > 0
      ? `🎉 Đã quét xong! Thêm ${found} thông báo mới (tự động bỏ qua ${skipped} mục trùng).`
      : (ENABLE_FB_MESSENGER_SCAN
        ? `🎉 Đã quét xong! Phát hiện ${found} tin nhắn/bình luận mới.`
        : `🎉 Đã quét xong! Phát hiện ${found} thông báo bình luận mới.`)) + expiredSuffix);
  }
});

function syncMessengerFeatureVisibilityUI() {
  const showMsg = Boolean(ENABLE_FB_MESSENGER_SCAN);
  const kpiGrid = $('nfKpiGrid');
  const msgCard = $('nfKpiMessagesCard');
  const typeSel = $('nfTypeFilter');
  if (msgCard) msgCard.hidden = !showMsg;
  if (typeSel) typeSel.hidden = !showMsg;
  if (kpiGrid) kpiGrid.classList.toggle('cols-3', !showMsg);
  if ($('nfPageHeading')) {
    $('nfPageHeading').textContent = showMsg ? 'Thông báo Tin nhắn & Bình luận' : 'Thông báo Bình luận';
  }
  if ($('nfScanBtn')) {
    $('nfScanBtn').textContent = showMsg ? '🔄 Quét tin nhắn & bình luận' : '🔄 Quét thông báo';
  }
  if ($('nfSearchInput')) {
    $('nfSearchInput').placeholder = showMsg
      ? '🔍 Tìm tên khách, tên nick FB, SĐT, nội dung bình luận/tin nhắn...'
      : '🔍 Tìm tên khách, tên nick FB, SĐT, nội dung bình luận...';
  }
  if ($('nfEmptyTitle')) {
    $('nfEmptyTitle').textContent = showMsg
      ? 'Chưa có thông báo tin nhắn hoặc bình luận nào'
      : 'Chưa có thông báo bình luận nào';
  }
  if ($('nfEmptyDesc')) {
    $('nfEmptyDesc').innerHTML = showMsg
      ? 'Hệ thống tự kiểm tra cuối mỗi đợt Đăng bài / Nuôi nick, hoặc bạn có thể bấm <b>🔄 Quét tin nhắn &amp; bình luận</b> để thu thập ngay.'
      : 'Hệ thống tự kiểm tra cuối mỗi đợt Đăng bài / Nuôi nick, hoặc bạn có thể bấm <b>🔄 Quét thông báo</b> để thu thập ngay.';
  }
}

syncMessengerFeatureVisibilityUI();
loadStateAndRender();
