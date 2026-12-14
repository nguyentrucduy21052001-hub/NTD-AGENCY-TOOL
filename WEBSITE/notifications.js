/**
 * NTD Agency - Facebook Notifications & Interactions Hub (notifications.js)
 * Tổng hợp tin nhắn Messenger & bình luận bài viết theo từng nick Facebook,
 * đồng bộ Zalo Bot và mở đúng phiên nick để trả lời chỉ bằng 1 bấm.
 */
import { enforceLicenseGate } from './license.js';
await enforceLicenseGate();

import {
  countUnreadNotifications,
  filterFacebookNotifications,
  buildNotificationAccountSummaries,
  mergeFacebookNotifications,
  markNotificationsDeleted
} from './fb_notifications_helper.js?v=20261214_2110';

const $ = id => document.getElementById(id);

let notifications = [];
let accounts = [];
let selectedAccountId = 'all';
let toastTimer = null;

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

async function persistNotificationsUpdate(nextList) {
  notifications = nextList;
  await chrome.storage.local.set({ fbNotifications: nextList });
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    window.chrome.runtime.sendToExtension({
      type: 'SYNC_DATA_TO_EXTENSION',
      data: { fbNotifications: nextList }
    }).catch(() => {});
  }
  try {
    const { getActiveSyncUsername, pushLocalChangesToSupabase } = await import('./supabase.js?v=20261214_2110');
    const username = await getActiveSyncUsername();
    if (username) {
      pushLocalChangesToSupabase(username, ['fbNotifications'], { allowReduce: true, fbNotifications: nextList }).catch(() => {});
    }
  } catch (_) {}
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

function renderKPIs() {
  const active = notifications.filter(x => x && !x.deleted);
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
}

function renderAccountChips() {
  const wrap = $('nfAccountChips');
  if (!wrap) return;
  const active = notifications.filter(x => x && !x.deleted);
  const summaries = buildNotificationAccountSummaries(active, accounts);
  const totalUnread = countUnreadNotifications(active);

  if (selectedAccountId !== 'all' && !summaries.some(s => s.accountId === selectedAccountId)) {
    selectedAccountId = 'all';
  }

  const chips = [
    `<button type="button" class="nf-acc-chip ${selectedAccountId === 'all' ? 'active' : ''}" data-acc-id="all">
      <span>Tất cả nick (${active.length})</span>
      ${totalUnread > 0 ? `<span class="nf-acc-unread">${totalUnread} mới</span>` : ''}
    </button>`,
    ...summaries.map(s => `
      <button type="button" class="nf-acc-chip ${selectedAccountId === s.accountId ? 'active' : ''}" data-acc-id="${escapeHtml(s.accountId)}">
        <span>${s.accountType === 'fanpage' ? '📢' : '👤'} ${escapeHtml(s.accountName)} (${s.total})</span>
        ${s.unread > 0 ? `<span class="nf-acc-unread">${s.unread}</span>` : ''}
      </button>
    `)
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
    accountId: selectedAccountId,
    type: $('nfTypeFilter')?.value || 'all',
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
    listEl.hidden = true;
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;
  listEl.hidden = false;

  listEl.innerHTML = filtered.map(item => {
    const isUnread = item.status !== 'handled';
    const isMsg = item.type === 'message';
    const isPin = item.type === 'pin';
    const typeLabel = isMsg ? '💬 Tin nhắn' : (isPin ? (item.pinStatus === 'wrong_pin' ? '🔐 Sai Mã PIN' : '🔐 Cần Mã PIN') : '💭 Bình luận');
    const typeCls = isMsg ? 'msg' : (isPin ? 'pin' : 'cmt');
    const typeEmoji = isMsg ? '💬' : (isPin ? '🔐' : '💭');
    const phoneBadge = item.hasPhone
      ? `<button type="button" class="nf-badge phone" data-copy-phone="${escapeHtml(item.phones[0])}" title="Bấm để copy SĐT">📞 ${escapeHtml(item.phones.join(', '))}</button>`
      : '';

    return `
      <article class="nf-item ${isUnread ? 'unread' : 'handled'}" data-id="${escapeHtml(item.id)}">
        <div class="nf-type-icon ${typeCls}">${typeEmoji}</div>

        <div class="nf-item-body">
          <div class="nf-item-top">
            <span class="nf-sender">${escapeHtml(item.senderName)}</span>
            <span class="nf-badge acc">${item.accountType === 'fanpage' ? '📢' : '👤'} ${escapeHtml(item.accountName)}</span>
            <span class="nf-badge ${typeCls}">${typeLabel}</span>
            ${isUnread ? '<span class="nf-badge unread-dot">Chưa xử lý</span>' : '<span class="nf-badge">✓ Đã xử lý</span>'}
            ${phoneBadge}
            ${item.zaloNotifiedAt ? '<span class="nf-badge zalo-sent" title="Đã báo về Zalo Bot">📲 Đã báo Zalo</span>' : ''}
          </div>
          <div class="nf-snippet">${escapeHtml(item.snippet || '(Không có nội dung xem trước)')}</div>
          <div class="nf-meta-line">
            <span>🕒 ${escapeHtml(formatTimeAgo(item.updatedAt || item.createdAt, item.timeLabel))}</span>
            ${item.targetUrl ? `<span style="opacity:0.8">${escapeHtml(item.targetUrl.slice(0, 75))}${item.targetUrl.length > 75 ? '...' : ''}</span>` : ''}
          </div>
        </div>

        <div class="nf-item-actions">
          <button type="button" class="nf-btn primary" data-reply-id="${escapeHtml(item.id)}" title="Tự nạp Cookie nick này và mở thẳng trang chat/bình luận để trả lời">⚡ Mở nick trả lời</button>
          <button type="button" class="nf-btn" data-toggle-id="${escapeHtml(item.id)}">${isUnread ? '✓ Đã xử lý' : '↩️ Mở lại'}</button>
          <button type="button" class="nf-btn danger" data-delete-id="${escapeHtml(item.id)}" title="Xóa thông báo này">🗑️</button>
        </div>
      </article>
    `;
  }).join('');

  listEl.querySelectorAll('[data-reply-id]').forEach(btn => {
    btn.addEventListener('click', () => handleReplyItem(btn.getAttribute('data-reply-id'), btn));
  });
  listEl.querySelectorAll('[data-toggle-id]').forEach(btn => {
    btn.addEventListener('click', () => handleToggleStatus(btn.getAttribute('data-toggle-id')));
  });
  listEl.querySelectorAll('[data-delete-id]').forEach(btn => {
    btn.addEventListener('click', () => handleDeleteItem(btn.getAttribute('data-delete-id')));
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

function updateScanUI(status) {
  const banner = $('nfProgressBanner');
  const scanBtn = $('nfScanBtn');
  const stopBtn = $('nfStopScanBtn');
  const isRunning = Boolean(status?.running);

  if (scanBtn) scanBtn.style.display = isRunning ? 'none' : 'inline-flex';
  if (stopBtn) stopBtn.style.display = isRunning ? 'inline-flex' : 'none';
  if (banner) banner.hidden = !isRunning;

  if (isRunning && status) {
    const total = Math.max(1, Number(status.totalAccounts) || 1);
    const cur = Math.min(total, Number(status.currentIndex) || 0);
    const pct = Math.round((cur / total) * 100);
    if ($('nfProgressLabel')) $('nfProgressLabel').textContent = `⏳ Đang quét nick: ${status.currentAccountName || '...'} (Tìm thấy ${status.foundCount || 0} mục mới)`;
    if ($('nfProgressCount')) $('nfProgressCount').textContent = `${cur}/${total} nick`;
    if ($('nfProgressFill')) $('nfProgressFill').style.width = `${pct}%`;
  }
}

async function handleReplyItem(id, btn) {
  const item = notifications.find(x => x.id === id);
  if (!item) return;
  const acc = accounts.find(a => a.id === item.accountId);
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
        const next = notifications.map(x => x.id === id ? { ...x, status: 'handled', updatedAt: Date.now() } : x);
        await persistNotificationsUpdate(next);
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

async function handleToggleStatus(id) {
  const next = notifications.map(x => {
    if (x.id !== id) return x;
    return { ...x, status: x.status === 'handled' ? 'unread' : 'handled', updatedAt: Date.now() };
  });
  await persistNotificationsUpdate(next);
  renderAll();
}

async function handleDeleteItem(id) {
  const next = markNotificationsDeleted(notifications, [id]);
  await persistNotificationsUpdate(next);
  renderAll();
  showToast('🗑️ Đã xóa thông báo.');
}

async function loadStateAndRender() {
  const st = await chrome.storage.local.get(['fbNotifications', 'accounts', 'fbNotifyScanStatus']);
  notifications = Array.isArray(st.fbNotifications) ? st.fbNotifications : [];
  accounts = Array.isArray(st.accounts) ? st.accounts : [];
  renderScanTargetDropdown();
  updateScanUI(st.fbNotifyScanStatus || null);

  // Kéo thêm từ Extension (gộp cả fbNotifications lẫn accounts & status quét live) nếu đang ở Webapp
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    try {
      const extState = await window.chrome.runtime.sendToExtension({ type: 'GET_STATE', probe: true, timeoutMs: 2500 });
      if (extState?.ok) {
        if (Array.isArray(extState.fbNotifications) && extState.fbNotifications.length > 0) {
          const { merged } = mergeFacebookNotifications(notifications, extState.fbNotifications);
          if (JSON.stringify(merged) !== JSON.stringify(notifications)) {
            notifications = merged;
            await chrome.storage.local.set({ fbNotifications: notifications });
          }
        }
        if (Array.isArray(extState.accounts) && extState.accounts.length > 0) {
          const { mergeAccountLists, applyAccountDeletionTombstones } = await import('./supabase.js?v=20261214_2110');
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
      }
    } catch (_) {}
  }

  // Đồng bộ ngầm từ Supabase Cloud nếu có
  try {
    const { getActiveSyncUsername, hydrateLocalFromSupabase } = await import('./supabase.js?v=20261214_2110');
    const username = await getActiveSyncUsername();
    if (username) {
      const hRes = await hydrateLocalFromSupabase(username, { force: false });
      if (hRes?.changed) {
        const latest = await chrome.storage.local.get(['fbNotifications', 'accounts']);
        if (Array.isArray(latest.fbNotifications)) notifications = latest.fbNotifications;
        if (Array.isArray(latest.accounts)) accounts = latest.accounts;
        renderScanTargetDropdown();
      }
    }
  } catch (_) {}

  renderAll();
}

function renderAll() {
  renderKPIs();
  renderAccountChips();
  renderList();
}

// Button handlers
$('nfScanBtn')?.addEventListener('click', async () => {
  const targetVal = $('nfScanTargetSelect')?.value || 'all';
  const accountIds = targetVal === 'all' ? [] : [targetVal];
  try {
    const res = await sendExtCommand({ type: 'FB_NOTIFY_SCAN_START', accountIds, accounts });
    if (res?.ok) {
      showToast(`🚀 Đã bắt đầu quét tin nhắn & bình luận (${res.totalAccounts || 0} nick)...`);
      updateScanUI({ running: true, currentIndex: 0, totalAccounts: res.totalAccounts || 1, foundCount: 0 });
    } else {
      alert(res?.error || 'Không thể khởi động quét. Hãy chắc chắn đã nạp Extension NTD Agency bản mới nhất.');
    }
  } catch (e) {
    alert('❌ Lỗi kết nối Extension: ' + (e?.message || e));
  }
});

$('nfStopScanBtn')?.addEventListener('click', async () => {
  await sendExtCommand({ type: 'FB_NOTIFY_SCAN_STOP' }).catch(() => {});
  updateScanUI({ running: false });
  showToast('⏹️ Đã dừng quét.');
});

$('nfMarkAllReadBtn')?.addEventListener('click', async () => {
  const hasUnread = notifications.some(x => x && !x.deleted && x.status !== 'handled');
  if (!hasUnread) return;
  const now = Date.now();
  const next = notifications.map(x => (!x || x.deleted) ? x : { ...x, status: 'handled', updatedAt: now });
  await persistNotificationsUpdate(next);
  renderAll();
  showToast('✅ Đã đánh dấu tất cả thông báo là đã xử lý.');
});

$('nfClearHandledBtn')?.addEventListener('click', async () => {
  const hasHandled = notifications.some(x => x && !x.deleted && x.status === 'handled');
  if (!hasHandled) {
    showToast('ℹ️ Không có mục nào đã xử lý để dọn.');
    return;
  }
  const next = markNotificationsDeleted(notifications, x => !x.deleted && x.status === 'handled');
  await persistNotificationsUpdate(next);
  renderAll();
  showToast('🧹 Đã dọn các thông báo đã xử lý.');
});

['nfSearchInput', 'nfTypeFilter', 'nfStatusFilter', 'nfPhoneOnlyCheck'].forEach(id => {
  $(id)?.addEventListener(id === 'nfSearchInput' ? 'input' : 'change', renderList);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.fbNotifications) {
    notifications = Array.isArray(changes.fbNotifications.newValue) ? changes.fbNotifications.newValue : [];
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
});

chrome.runtime?.onMessage?.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'FB_NOTIFICATIONS_UPDATED' && Array.isArray(msg.fbNotifications)) {
    notifications = msg.fbNotifications;
    chrome.storage.local.set({ fbNotifications: notifications }).catch(() => {});
    renderAll();
  }
  if (msg.type === 'FB_NOTIFY_SCAN_PROGRESS' && msg.status) {
    updateScanUI(msg.status);
  }
  if (msg.type === 'FB_NOTIFY_SCAN_DONE' && msg.status) {
    updateScanUI(msg.status);
    showToast(`🎉 Đã quét xong! Phát hiện ${msg.status.foundCount || 0} tin nhắn/bình luận mới.`);
  }
});

loadStateAndRender();
