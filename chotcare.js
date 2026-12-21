/**
 * NTD Agency - Thông báo Chotcare Controller (chotcare.js)
 * Điều khiển luồng 2 bước: Đăng nhập care.chotnhanh.vn/login -> Quét tự động bằng Extension (RIN-CARE 0.3.1).
 */
import { enforceLicenseGate } from './license.js?v=20261218_1635';
import { normalizeUserRole } from './workspace_nav.js?v=20261221_1135';
const activeLicense = await enforceLicenseGate();
const isAdminUser = Boolean(activeLicense && normalizeUserRole(activeLicense.role, activeLicense.username) === 'admin');
if (!isAdminUser) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.style.display = 'none';
  }
  if (typeof window !== 'undefined') {
    const fallbackUrl = window.chrome?.runtime?.getURL ? window.chrome.runtime.getURL('panel.html') : 'panel.html';
    window.location.replace(fallbackUrl);
  }
}

const $ = id => document.getElementById(id);

let activeTab = 'alerts';
let pollTimer = null;
let pairingActive = false;
let lastState = null;

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(msg) {
  const el = $('ccToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 3400);
}

async function sendExtCommand(payload) {
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    return await window.chrome.runtime.sendToExtension(payload);
  }
  if (window.chrome?.runtime?.sendMessage) {
    return await window.chrome.runtime.sendMessage(payload);
  }
  return { ok: false, error: 'Chưa phát hiện Extension NTD Agency trên trình duyệt.' };
}

function renderAlerts(alerts = []) {
  const listEl = $('ccAlertsList');
  if ($('ccAlertsCount')) $('ccAlertsCount').textContent = String(alerts.length);
  if (!listEl) return;

  if (!alerts.length) {
    listEl.innerHTML = `<div class="cc-empty">Chưa có thông báo Chotcare nào. Đăng nhập Chốt Care ở Bước 1 và bật quét ở Bước 2 để tự động phát hiện hội thoại chưa đọc.</div>`;
    return;
  }

  listEl.innerHTML = alerts.map(a => {
    const items = Array.isArray(a.items) ? a.items : [];
    const rowsHtml = items.length
      ? `<ul class="cc-alert-rows">${items.map(it =>
          `<li><b>${esc(it.name || 'Khách hàng')}</b>${it.preview ? ` — <span style="color:var(--cc-muted)">${esc(it.preview)}</span>` : ''}</li>`
        ).join('')}</ul>`
      : `<div style="font-size:12.5px;white-space:pre-wrap">${esc(a.text || '')}</div>`;

    return `
      <article class="cc-alert-item ${a.handled ? '' : 'unread'}">
        <div class="cc-alert-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="cc-alert-nick">👤 ${esc(a.accountName || 'Nick Chốt Care')}</span>
            <span class="cc-alert-count">${Number(a.count || items.length || 0)} chưa đọc</span>
            ${a.label ? `<span style="font-size:11.5px;color:var(--cc-muted)">· ${esc(a.label)}</span>` : ''}
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="cc-btn" data-open-work="1" style="padding:5px 10px;font-size:11.5px">💬 Mở Chốt Care</button>
            <button type="button" class="cc-btn" data-toggle-handled="${esc(a.id)}" style="padding:5px 10px;font-size:11.5px">${a.handled ? '↩️ Mở lại' : '✓ Đã xem'}</button>
          </div>
        </div>
        ${rowsHtml}
        <div class="cc-alert-meta">
          <span>🕒 ${esc(a.time || '')}</span>
          <span>${a.handled ? '✅ Đã xem' : '🔴 Mới phát hiện'}</span>
        </div>
      </article>
    `;
  }).join('');

  listEl.querySelectorAll('[data-open-work]').forEach(btn => {
    btn.addEventListener('click', () => {
      sendExtCommand({ type: 'CHOTCARE_OPEN_WORK' }).catch(() => {});
    });
  });

  listEl.querySelectorAll('[data-toggle-handled]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-toggle-handled');
      await sendExtCommand({ type: 'CHOTCARE_TOGGLE_ALERT_HANDLED', id }).catch(() => {});
      refreshState(false);
    });
  });
}

function renderLogs(logs = []) {
  const listEl = $('ccLogsList');
  if ($('ccLogsCount')) $('ccLogsCount').textContent = String(logs.length);
  if (!listEl) return;

  if (!logs.length) {
    listEl.innerHTML = `<div class="cc-empty">Chưa có nhật ký gửi Zalo Bot nào.</div>`;
    return;
  }

  listEl.innerHTML = logs.map(item => {
    const isOk = String(item.status || '').includes('Đã gửi');
    return `
      <div class="cc-log-item">
        <div class="cc-log-head">
          <span class="cc-log-badge ${isOk ? 'ok' : 'retry'}">${isOk ? '✅' : '⏳'} ${esc(item.status || 'Log')}</span>
          <span style="font-size:11.5px;color:var(--cc-muted)">${esc(item.time || '')}</span>
        </div>
        <div>${esc(item.text || '')}</div>
      </div>
    `;
  }).join('');
}

function applyStateToUI(st, hydrateInputs = false) {
  if (!st) return;
  lastState = st;
  const enabled = Boolean(st.enabled);

  if ($('ccEnabledToggle')) $('ccEnabledToggle').checked = enabled;
  if ($('ccModeLabel')) $('ccModeLabel').textContent = enabled ? 'Đang bật quét tự động' : 'Đang tắt tự quét';
  if ($('ccStatusPill')) {
    $('ccStatusPill').textContent = enabled ? '🟢 Đang quét tự động' : '⏸️ Đang tắt';
    $('ccStatusPill').classList.toggle('running', enabled);
  }
  if ($('ccStartBtn')) $('ccStartBtn').disabled = enabled;
  if ($('ccStopBtn')) $('ccStopBtn').disabled = !enabled;

  const outboxLen = Array.isArray(st.outbox) ? st.outbox.length : 0;
  if ($('ccOutboxBadge')) {
    $('ccOutboxBadge').textContent = outboxLen > 0 ? `⏳ Chờ gửi Zalo: ${outboxLen}` : '';
  }

  const statusText = (st.scanStatus || 'Chưa bật tự quét. Hãy đăng nhập Chốt Care ở Bước 1 rồi bật ở Bước 2.')
    + (outboxLen > 0 ? `\n⏳ Hàng đợi đang chờ gửi Zalo Bot: ${outboxLen} thông báo.` : '');
  if ($('ccLiveStatusText')) $('ccLiveStatusText').textContent = statusText;

  if (hydrateInputs) {
    if ($('ccBotToken')) $('ccBotToken').value = st.token || '';
    if ($('ccChatId')) $('ccChatId').value = st.chatId || '';
  }

  if ($('ccBotSourceTag')) {
    if (st.token && st.chatId) {
      $('ccBotSourceTag').textContent = '✓ Bot riêng Chotcare';
      $('ccBotSourceTag').style.color = '#34d399';
    } else if (st.sharedZaloConfigured) {
      $('ccBotSourceTag').textContent = '✓ Đang dùng chung Zalo Bot ở Cài đặt';
      $('ccBotSourceTag').style.color = '#60a5fa';
    } else {
      $('ccBotSourceTag').textContent = '⚠️ Chưa gắn Zalo Bot (chỉ hiện tại trang)';
      $('ccBotSourceTag').style.color = '#fbbf24';
    }
  }

  renderAlerts(Array.isArray(st.alerts) ? st.alerts : []);
  renderLogs(Array.isArray(st.logs) ? st.logs : []);
}

function isOutdatedExtensionError(errMsg = '') {
  return /lệnh không hợp lệ|invalid command/i.test(String(errMsg || ''));
}

function formatChotcareExtError(errMsg = '', fallback = 'Không thực hiện được lệnh. Hãy chắc chắn bạn đã bật Extension NTD Agency bản mới nhất.') {
  if (isOutdatedExtensionError(errMsg)) {
    return '⚠️ Extension NTD Agency trên trình duyệt đang là phiên bản cũ (chưa có module Thông báo Chotcare).\n\nCách khắc phục:\n1. Mở tab mới gõ: chrome://extensions\n2. Tìm NTD Agency → bấm nút Reload (🔄) và kiểm tra đúng phiên bản v0.6.4 trở lên (trỏ đúng thư mục code mới nhất).\n3. Quay lại trang này bấm Ctrl + Shift + R rồi bật lại Bước 2.';
  }
  return String(errMsg || '').trim() || fallback;
}

async function refreshState(hydrateInputs = false) {
  let outdatedExt = false;
  try {
    const res = await sendExtCommand({ type: 'CHOTCARE_GET_STATE' });
    if (res?.ok) {
      applyStateToUI(res, hydrateInputs);
      return;
    }
    if (isOutdatedExtensionError(res?.error)) {
      outdatedExt = true;
    }
  } catch (_) {}

  // Fallback đọc từ storage cục bộ nếu Extension tạm chưa phản hồi
  try {
    const c = await chrome.storage.local.get([
      'chotcareEnabled', 'chotcareScanStatus', 'chotcareOutbox',
      'chotcareLogs', 'chotcareAlerts', 'chotcareToken', 'chotcareChatId', 'rinZalo'
    ]);
    applyStateToUI({
      enabled: Boolean(c.chotcareEnabled),
      scanStatus: outdatedExt
        ? '⚠️ Extension NTD Agency trên Chrome đang là bản cũ (chưa hỗ trợ Chotcare). Hãy vào chrome://extensions bấm Reload lên v0.6.4+ rồi tải lại trang này (Ctrl+Shift+R).'
        : (c.chotcareScanStatus || ''),
      outbox: c.chotcareOutbox || [],
      logs: c.chotcareLogs || [],
      alerts: c.chotcareAlerts || [],
      token: c.chotcareToken || '',
      chatId: c.chotcareChatId || '',
      sharedZaloConfigured: Boolean(c.rinZalo?.token && c.rinZalo?.chat)
    }, hydrateInputs);
  } catch (_) {}
}

async function saveBotConfig(silent = false) {
  const token = $('ccBotToken')?.value?.trim() || '';
  const chatId = $('ccChatId')?.value?.trim() || '';
  const res = await sendExtCommand({ type: 'CHOTCARE_SAVE_CONFIG', token, chatId });
  await chrome.storage.local.set({ chotcareToken: token, chotcareChatId: chatId }).catch(() => {});
  if (!silent) {
    if (res?.ok) showToast('💾 Đã lưu cấu hình Zalo Bot Chotcare.');
    else showToast('⚠️ ' + (isOutdatedExtensionError(res?.error) ? 'Extension đang là bản cũ — hãy Reload NTD Agency lên v0.6.4+ trong chrome://extensions.' : (res?.error || 'Đã lưu cục bộ (kiểm tra lại Extension).')));
  }
  await refreshState(false);
}

async function setScanningEnabled(shouldEnable) {
  if (!isAdminUser) {
    alert('⛔ Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin.');
    return;
  }
  await saveBotConfig(true);
  const res = await sendExtCommand({ type: shouldEnable ? 'CHOTCARE_LAUNCH' : 'CHOTCARE_STOP' });
  if (res?.ok) {
    showToast(shouldEnable
      ? '🚀 Đã bật quét Chốt Care! Đang mở tab quét nền và tab làm việc.'
      : '⏹️ Đã dừng quét Chốt Care (hai tab được giữ nguyên).');
  } else {
    alert(formatChotcareExtError(res?.error));
  }
  await refreshState(false);
}

// Event bindings
const openLoginHandler = async () => {
  const res = await sendExtCommand({ type: 'CHOTCARE_OPEN_LOGIN' }).catch(() => null);
  if (!res?.ok) {
    window.open('https://care.chotnhanh.vn/login', '_blank', 'noopener');
  } else {
    showToast('🔑 Đã mở trang đăng nhập Chốt Care.');
  }
};
$('ccOpenLoginBtn')?.addEventListener('click', openLoginHandler);
$('ccOpenLoginTopBtn')?.addEventListener('click', openLoginHandler);

$('ccOpenWorkTabBtn')?.addEventListener('click', async () => {
  const res = await sendExtCommand({ type: 'CHOTCARE_OPEN_WORK' }).catch(() => null);
  if (!res?.ok) {
    window.open('https://care.chotnhanh.vn/homechat', '_blank', 'noopener');
  }
});

$('ccOpenMonitorBtn')?.addEventListener('click', async () => {
  const res = await sendExtCommand({ type: 'CHOTCARE_OPEN_MONITOR' }).catch(() => null);
  if (!res?.ok) {
    showToast('⚠️ ' + (res?.error || 'Chưa có tab quét. Hãy bật quét ở Bước 2 để mở.'));
  }
});

$('ccStartBtn')?.addEventListener('click', () => setScanningEnabled(true));
$('ccStopBtn')?.addEventListener('click', () => setScanningEnabled(false));
$('ccEnabledToggle')?.addEventListener('change', (e) => {
  setScanningEnabled(Boolean(e.target.checked));
});

$('ccSaveBotBtn')?.addEventListener('click', () => saveBotConfig(false));

$('ccTestBotBtn')?.addEventListener('click', async () => {
  const btn = $('ccTestBotBtn');
  if (btn) btn.disabled = true;
  try {
    await saveBotConfig(true);
    const res = await sendExtCommand({
      type: 'CHOTCARE_TEST_BOT',
      text: 'RIN CARE (NTD Agency): Kết nối Zalo Bot cho Thông báo Chotcare thành công!'
    });
    if (res?.ok) showToast('✅ Đã gửi thông báo thử! Hãy kiểm tra tin nhắn Zalo.');
    else alert('❌ ' + (res?.error || 'Không gửi được thông báo thử. Kiểm tra lại Bot Token & Chat ID.'));
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('ccAutoPairBtn')?.addEventListener('click', async () => {
  const token = $('ccBotToken')?.value?.trim() || '';
  if (!token) {
    alert('Vui lòng nhập Bot Token vào ô phía trên trước khi lấy Chat ID.');
    $('ccBotToken')?.focus();
    return;
  }
  if (pairingActive) return;

  const code = 'RIN-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  const panel = $('ccPairPanel');
  if (panel) panel.hidden = false;
  if ($('ccPairCode')) $('ccPairCode').textContent = code;
  if ($('ccPairStatus')) $('ccPairStatus').textContent = `⏳ Đang chờ tối đa 2 phút... Hãy gửi đúng mã "${code}" cho Bot trên Zalo cá nhân.`;

  pairingActive = true;
  if ($('ccAutoPairBtn')) $('ccAutoPairBtn').disabled = true;

  try {
    const res = await sendExtCommand({
      type: 'CHOTCARE_PAIR_CHAT_ID',
      token,
      code,
      timeoutMs: 130000
    });
    if (res?.ok && res.chatId) {
      if ($('ccChatId')) $('ccChatId').value = res.chatId;
      if ($('ccPairStatus')) {
        $('ccPairStatus').textContent = `✅ Đã lấy & lưu Chat ID: ${res.chatId} (${res.displayName || 'Zalo cá nhân'}). Hãy bấm "Gửi thông báo thử" để kiểm tra.`;
      }
      showToast(`🎉 Đã lấy thành công Chat ID: ${res.chatId}`);
      await refreshState(false);
    } else {
      if ($('ccPairStatus')) {
        $('ccPairStatus').textContent = '⚠️ ' + (res?.error || 'Hết thời gian chờ hoặc đã dừng.');
      }
    }
  } finally {
    pairingActive = false;
    if ($('ccAutoPairBtn')) $('ccAutoPairBtn').disabled = false;
  }
});

$('ccCopyPairCodeBtn')?.addEventListener('click', async () => {
  const code = $('ccPairCode')?.textContent?.trim() || '';
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    showToast(`📋 Đã copy mã: ${code}`);
  } catch (_) {}
});

$('ccStopPairBtn')?.addEventListener('click', async () => {
  await sendExtCommand({ type: 'CHOTCARE_PAIR_STOP' }).catch(() => {});
  if ($('ccPairStatus')) $('ccPairStatus').textContent = '⏹️ Đã dừng chờ lấy Chat ID.';
  pairingActive = false;
  if ($('ccAutoPairBtn')) $('ccAutoPairBtn').disabled = false;
});

document.querySelectorAll('[data-cc-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    activeTab = btn.getAttribute('data-cc-tab') || 'alerts';
    document.querySelectorAll('[data-cc-tab]').forEach(b => b.classList.toggle('active', b === btn));
    if ($('ccAlertsPane')) $('ccAlertsPane').hidden = activeTab !== 'alerts';
    if ($('ccLogsPane')) $('ccLogsPane').hidden = activeTab !== 'logs';
  });
});

$('ccRefreshBtn')?.addEventListener('click', () => {
  refreshState(false);
  showToast('🔄 Đã làm mới trạng thái Chotcare.');
});

$('ccClearLogsBtn')?.addEventListener('click', async () => {
  if (!confirm('Xóa toàn bộ danh sách hội thoại chưa đọc hiển thị và nhật ký gửi Zalo Chotcare?')) return;
  await sendExtCommand({ type: 'CHOTCARE_CLEAR_LOGS' }).catch(() => {});
  await refreshState(false);
  showToast('🧹 Đã xóa danh sách & nhật ký Chotcare.');
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (
    changes.chotcareEnabled ||
    changes.chotcareScanStatus ||
    changes.chotcareOutbox ||
    changes.chotcareLogs ||
    changes.chotcareAlerts
  ) {
    refreshState(false);
  }
});

if (isAdminUser) {
  refreshState(true);
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (lastState?.enabled) refreshState(false);
  }, 3000);
}
window.addEventListener('pagehide', () => {
  if (pollTimer) clearInterval(pollTimer);
});
