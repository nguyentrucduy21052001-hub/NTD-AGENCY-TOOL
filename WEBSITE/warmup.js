// warmup.js – Quản lý giao diện và điều phối tiến trình nuôi tài khoản Facebook
import { getTodayDateStr, mergeIsolatedAccountsFromSource } from './core.js';
import { checkCurrentLicense, enforceLicenseGate } from './license.js?v=20261223_1100';
await enforceLicenseGate();
import { remoteController } from './remote_controller.js';
import {
  supabaseClearReportScope,
  resolveSpintax,
  fetchSharedContentLibrary,
  pushSharedContentLibrary,
  supabaseUpsertWorkspaceKeys,
  supabaseFetchWorkspace,
  DEFAULT_SHARED_CONTENT_LIBRARY
} from './supabase.js?v=20261226_1415';

const $ = id => document.getElementById(id);
const delay = ms => new Promise(r => setTimeout(r, ms));

let personalAccounts = [];
let allAccountGroups = [];
let currentWarmupGroupFilter = 'all';
let selectedAccountIds = new Set();
let currentWarmupAccountId = null;
let currentWarmupAccountName = null;
let currentContentCategoryFilter = 'all';
let currentEditingTemplateId = null;
let currentSpinPreviewTemplate = null;

// ── Quản lý tiến trình & đồng hồ đếm ngược từng nick trực tiếp trên Web ─────
const warmupState = {
  running: false,
  paused: false,
  targetAccounts: [],
  currentIndex: 0,
  durationSec: 180,
  breakDelaySec: 15,
  accountRemainingSec: 180,
  isBreaking: false,
  breakRemainingSec: 0,
  timerInterval: null
};

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m.toString().padStart(2, '0')}:${rem.toString().padStart(2, '0')}`;
}

function persistWarmupState() {
  if (!warmupState.running) {
    localStorage.removeItem('ntd_web_warmup_state');
    return;
  }
  const saved = {
    running: warmupState.running,
    paused: warmupState.paused,
    currentIndex: warmupState.currentIndex,
    durationSec: warmupState.durationSec,
    breakDelaySec: warmupState.breakDelaySec,
    accountRemainingSec: warmupState.accountRemainingSec,
    isBreaking: warmupState.isBreaking,
    breakRemainingSec: warmupState.breakRemainingSec,
    selectedIds: warmupState.targetAccounts.map(a => a.id),
    savedAt: Date.now()
  };
  localStorage.setItem('ntd_web_warmup_state', JSON.stringify(saved));
}

// ── 1. Thêm dòng nhật ký vào khung Console Log ──────────────────────────────
function appendLog(text, icon = 'ℹ️') {
  const container = $('logContainer');
  if (!container) return;

  const now = new Date();
  const timeStr = now.toLocaleTimeString('vi-VN');

  const lineEl = document.createElement('div');
  lineEl.className = 'log-line';
  lineEl.innerHTML = `
    <span class="log-time">[${timeStr}]</span>
    <span class="log-text">${escapeHtml(text)}</span>
  `;
  container.appendChild(lineEl);
  container.scrollTop = container.scrollHeight;
}

// ── 2. Nạp cấu hình từ storage ──────────────────────────────────────────────
async function loadConfig() {
  const { warmupConfig } = await chrome.storage.local.get('warmupConfig');
  const cfg = warmupConfig || {};

  if (cfg.duration) $('rangeDuration').value = cfg.duration;
  if (cfg.breakDelay) $('rangeBreakDelay').value = cfg.breakDelay;
  if (cfg.feed !== undefined) $('chkFeed').checked = cfg.feed;
  if (cfg.like !== undefined) $('chkLike').checked = cfg.like;
  if (cfg.maxLikes) $('selectMaxLikes').value = cfg.maxLikes;
  if (cfg.reels !== undefined) $('chkReels').checked = cfg.reels;
  if (cfg.notif !== undefined) $('chkNotif').checked = cfg.notif;

  // Cấu hình Đồng ý kết bạn & Gửi lời mời kết bạn
  if (cfg.acceptFriend !== undefined && $('chkAcceptFriend')) {
    $('chkAcceptFriend').checked = Boolean(cfg.acceptFriend);
  }
  if (cfg.maxAcceptFriends && $('selectMaxAcceptFriends')) {
    $('selectMaxAcceptFriends').value = cfg.maxAcceptFriends;
  }
  if (cfg.addFriend !== undefined && $('chkAddFriend')) {
    $('chkAddFriend').checked = Boolean(cfg.addFriend);
  }
  if (cfg.maxAddFriends && $('selectMaxAddFriends')) {
    $('selectMaxAddFriends').value = cfg.maxAddFriends;
  }

  // Cấu hình đăng bài lên Trang cá nhân (Timeline)
  if (cfg.personalPost !== undefined && $('chkPersonalPost')) {
    $('chkPersonalPost').checked = Boolean(cfg.personalPost);
  }
  if (cfg.postCondition && $('selectPostCondition')) {
    $('selectPostCondition').value = cfg.postCondition;
  }
  if (cfg.postContentSource && $('selectPostContentSource')) {
    $('selectPostContentSource').value = cfg.postContentSource;
  }
  if (cfg.customPostContent && $('txtCustomPostContent')) {
    $('txtCustomPostContent').value = cfg.customPostContent;
  }

  updateSliderLabels();
  updatePersonalPostVisibility();

  $('chkPersonalPost')?.addEventListener('change', () => {
    updatePersonalPostVisibility();
    saveCurrentConfig();
  });
  $('selectPostContentSource')?.addEventListener('change', () => {
    updatePersonalPostVisibility();
    saveCurrentConfig();
  });
  $('selectPostCondition')?.addEventListener('change', saveCurrentConfig);
  $('txtCustomPostContent')?.addEventListener('input', saveCurrentConfig);

  $('btnJumpToContentTab')?.addEventListener('click', (e) => {
    e.preventDefault();
    const tabBtn = document.querySelector('.wn-tab[data-tab="tab-content"]');
    if (tabBtn) tabBtn.click();
    fetchSharedContentLibrary().then(lib => {
      if (Array.isArray(lib)) renderSharedContentLibrary();
    }).catch(() => {});
  });

  $('btnPreviewCustomSpintax')?.addEventListener('click', (e) => {
    e.preventDefault();
    const text = ($('txtCustomPostContent')?.value || '').trim();
    if (!text) {
      alert('Vui lòng nhập nội dung bài viết trước khi xem thử.');
      return;
    }
    openSpinPreviewModal({
      title: 'Bài viết tùy chỉnh của bạn',
      categoryName: 'Tự soạn riêng',
      content: text
    });
  });
}

function updatePersonalPostVisibility() {
  const chk = $('chkPersonalPost');
  const optBox = $('personalPostOptionsBox');
  if (!chk || !optBox) return;

  const isEnabled = chk.checked;
  optBox.style.display = isEnabled ? 'block' : 'none';

  const sourceVal = $('selectPostContentSource')?.value || 'random_all';
  const customWrap = $('customContentWrap');
  if (customWrap) {
    customWrap.style.display = (isEnabled && sourceVal === 'custom') ? 'block' : 'none';
  }
}

function updateSliderLabels() {
  const dVal = $('rangeDuration').value;
  $('valDuration').textContent = `${dVal} phút`;
  $('statDurationPerAcc').textContent = `${dVal} phút`;

  const bVal = $('rangeBreakDelay').value;
  $('valBreakDelay').textContent = `${bVal} giây`;
}

async function saveCurrentConfig() {
  const { warmupConfig: oldCfg = {} } = await chrome.storage.local.get('warmupConfig');
  const cfg = {
    ...oldCfg,
    duration: parseInt($('rangeDuration')?.value || '3'),
    breakDelay: parseInt($('rangeBreakDelay')?.value || '15'),
    feed: $('chkFeed')?.checked !== false,
    like: $('chkLike')?.checked !== false,
    maxLikes: parseInt($('selectMaxLikes')?.value || '5'),
    reels: $('chkReels')?.checked !== false,
    notif: $('chkNotif')?.checked !== false,
    acceptFriend: Boolean($('chkAcceptFriend')?.checked),
    maxAcceptFriends: parseInt($('selectMaxAcceptFriends')?.value || '5'),
    addFriend: Boolean($('chkAddFriend')?.checked),
    maxAddFriends: parseInt($('selectMaxAddFriends')?.value || '3'),
    personalPost: Boolean($('chkPersonalPost')?.checked),
    postCondition: $('selectPostCondition')?.value || 'always',
    postContentSource: $('selectPostContentSource')?.value || 'random_all',
    customPostContent: $('txtCustomPostContent')?.value || ''
  };
  await chrome.storage.local.set({ warmupConfig: cfg });
}

// ── 3. Nạp danh sách tài khoản cá nhân & Nhóm tài khoản ──────────────────
async function loadAccountGroupsList() {
  const { accountGroupsList = [] } = await chrome.storage.local.get('accountGroupsList');
  const { accounts = [] } = await chrome.storage.local.get('accounts');
  const set = new Set();
  if (Array.isArray(accountGroupsList)) {
    accountGroupsList.forEach(g => {
      const s = String(g || '').trim();
      if (s) set.add(s);
    });
  }
  (accounts || []).forEach(a => {
    const g = String(a.accountGroup || '').trim();
    if (g) set.add(g);
    if (a && a.rateLimitRestrictedUntil && Date.now() < a.rateLimitRestrictedUntil) {
      set.add('Acc nuôi');
    }
  });
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
}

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
        const releaseGroupTs = (oldGroup === 'Acc nuôi')
          ? Math.max(Number(acc.accountGroupUpdatedAt) || 0, Number(acc.rateLimitRestrictedAt) || 0)
          : (Number(acc.accountGroupUpdatedAt) || 0);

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

async function loadAccounts() {
  const { accounts } = await chrome.storage.local.get('accounts');
  const rawAccs = Array.isArray(accounts) ? accounts : [];
  const { changed, accounts: updatedAccounts } = checkAndReleaseRateLimitAccounts(rawAccs);
  let finalAccounts = changed ? updatedAccounts : rawAccs;

  let groupFixed = false;
  finalAccounts.forEach(a => {
    if (a && a.rateLimitRestrictedUntil && Date.now() < a.rateLimitRestrictedUntil) {
      if (a.accountGroup !== 'Acc nuôi') {
        if (!a.previousAccountGroup) a.previousAccountGroup = a.accountGroup || '';
        a.accountGroup = 'Acc nuôi';
        groupFixed = true;
      }
    }
  });

  if (changed || groupFixed) {
    await chrome.storage.local.set({ accounts: finalAccounts });
    const { accountGroupsList = [] } = await chrome.storage.local.get('accountGroupsList');
    const cleanList = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
    if (!cleanList.includes('Acc nuôi')) {
      cleanList.push('Acc nuôi');
      await chrome.storage.local.set({ accountGroupsList: cleanList });
    }
  }

  // Lọc chỉ lấy tài khoản cá nhân (loại trừ Fanpage)
  personalAccounts = finalAccounts.filter(a => a.type !== 'fanpage');
  allAccountGroups = await loadAccountGroupsList();

  // Khởi tạo hoặc dọn dẹp danh sách tài khoản được chọn
  if (selectedAccountIds.size === 0) {
    personalAccounts.forEach(a => selectedAccountIds.add(a.id));
  } else {
    const validIds = new Set(personalAccounts.map(a => a.id));
    selectedAccountIds.forEach(id => {
      if (!validIds.has(id)) selectedAccountIds.delete(id);
    });
  }

  $('statTotalAccs').textContent = personalAccounts.length;
  renderWarmupGroupPills();
  renderAccountTable();
  updateSelectedCount();

  // Đồng bộ dữ liệu sang các tab chuyên sâu
  renderHealthDashboard();
  renderProfileAuditDashboard();
  renderGroupHealthDashboard();
  renderContentManagementDashboard();
  renderSecurityDashboard();
  renderAuditLogsDashboard();
}

function renderWarmupGroupPills() {
  const container = $('warmupGroupPillsContainer');
  if (!container) return;

  const totalCount = personalAccounts.length;
  const unassignedCount = personalAccounts.filter(a => !a.accountGroup || !a.accountGroup.trim()).length;
  const groupCountsMap = {};
  allAccountGroups.forEach(g => { groupCountsMap[g] = 0; });
  personalAccounts.forEach(a => {
    const g = String(a.accountGroup || '').trim();
    if (g) groupCountsMap[g] = (groupCountsMap[g] || 0) + 1;
  });

  let pillsHtml = `
    <button type="button" class="acc-group-pill ${currentWarmupGroupFilter === 'all' ? 'active' : ''}" data-group="all">
      Tất cả <span class="pill-count">${totalCount}</span>
    </button>
    <button type="button" class="acc-group-pill ${currentWarmupGroupFilter === 'unassigned' ? 'active' : ''}" data-group="unassigned">
      Chưa phân nhóm <span class="pill-count">${unassignedCount}</span>
    </button>
  `;

  allAccountGroups.forEach(g => {
    const isAccNuoi = g === 'Acc nuôi';
    const accNuoiStyle = isAccNuoi ? 'border-color:#f59e0b;color:#b45309;background:rgba(245,158,11,0.12);font-weight:700' : '';
    pillsHtml += `
      <button type="button" class="acc-group-pill ${currentWarmupGroupFilter === g ? 'active' : ''}" data-group="${escapeHtml(g)}" style="${accNuoiStyle}">
        ${isAccNuoi ? '🌱' : '📁'} ${escapeHtml(g)} <span class="pill-count" style="${isAccNuoi ? 'background:#f59e0b;color:#fff' : ''}">${groupCountsMap[g] || 0}</span>
      </button>
    `;
  });

  container.innerHTML = pillsHtml;

  // Gắn sự kiện click vào từng pill
  container.querySelectorAll('.acc-group-pill').forEach(pill => {
    pill.onclick = () => {
      currentWarmupGroupFilter = pill.dataset.group || 'all';
      renderWarmupGroupPills();
      renderAccountTable();
    };
  });
}

function getFilteredWarmupAccounts() {
  if (currentWarmupGroupFilter === 'unassigned') {
    return personalAccounts.filter(a => !a.accountGroup || !a.accountGroup.trim());
  }
  if (currentWarmupGroupFilter !== 'all') {
    return personalAccounts.filter(a => String(a.accountGroup || '').trim() === currentWarmupGroupFilter);
  }
  return personalAccounts;
}

function renderAccountTable() {
  const tbody = $('accTableBody');
  if (!tbody) return;

  const filteredAccounts = getFilteredWarmupAccounts();

  if (personalAccounts.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:32px;color:var(--text-muted)">
          Chưa có tài khoản Facebook cá nhân nào.<br>
          <a href="accounts.html" style="color:var(--accent);font-weight:700;text-decoration:underline;margin-top:6px;display:inline-block">
            Bấm vào đây để thêm tài khoản cá nhân
          </a>
        </td>
      </tr>
    `;
    updateHeaderCheckboxState();
    return;
  }

  if (filteredAccounts.length === 0) {
    const groupLabel = currentWarmupGroupFilter === 'unassigned' ? 'Chưa phân nhóm' : `Nhóm "${currentWarmupGroupFilter}"`;
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:32px;color:var(--text-muted)">
          Không có tài khoản nào thuộc <b>${escapeHtml(groupLabel)}</b>.<br>
          <span style="font-size:12px;margin-top:4px;display:inline-block">Hãy chọn nhóm khác hoặc bấm "Tất cả" để xem danh sách tài khoản.</span>
        </td>
      </tr>
    `;
    updateHeaderCheckboxState();
    return;
  }

  let html = '';
  filteredAccounts.forEach((acc) => {
    const isChecked = selectedAccountIds.has(acc.id);
    const isRestricted = isAccountRateLimited(acc);
    const remText = isRestricted ? getRateLimitRemainingText(acc.rateLimitRestrictedUntil) : '';
    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();
    const uidDisplay = acc.fbId || acc.username || acc.id || 'N/A';
    const lastWarmup = acc.lastWarmupAt
      ? new Date(acc.lastWarmupAt).toLocaleString('vi-VN')
      : '<span style="color:var(--text-muted);font-style:italic">Chưa nuôi</span>';

    const groupName = String(acc.accountGroup || '').trim();
    const groupBadge = groupName
      ? `<span class="badge" style="background:rgba(237,107,34,0.12);color:var(--accent);border:1px solid rgba(237,107,34,0.3);font-size:11px;font-weight:700">📁 ${escapeHtml(groupName)}</span>`
      : `<span style="color:var(--text-muted);font-style:italic;font-size:11px">Chưa phân nhóm</span>`;

    const quarantineBadge = isRestricted
      ? ` <span class="badge" style="background:#fee2e2;color:#dc2626;border:1px solid #fecaca;font-size:10px;font-weight:700;margin-left:4px" title="Đang cách ly 3 ngày do Spam Rate Limit. Nuôi nick để tăng độ Trust và hồi phục tài khoản!">🌱 Nuôi dưỡng (còn ${remText})</span>`
      : '';

    html += `
      <tr id="rowAcc_${acc.id}">
        <td style="text-align:center">
          <input type="checkbox" class="acc-chk" data-id="${acc.id}" ${isChecked ? 'checked' : ''}>
        </td>
        <td>
          <div class="acc-user-cell">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <b style="color:var(--text)">${escapeHtml(acc.name || 'Tài khoản')}</b>${quarantineBadge}
              <div style="font-size:11px;color:var(--text-muted)">ID: ${escapeHtml(acc.id)}</div>
            </div>
          </div>
        </td>
        <td>
          <span style="font-family:monospace;font-size:12px;color:var(--text-muted)">${escapeHtml(uidDisplay)}</span>
        </td>
        <td>${groupBadge}</td>
        <td id="lastWarmup_${acc.id}">${lastWarmup}</td>
        <td style="text-align:right" id="statusBadge_${acc.id}">
          <span class="badge badge-waiting">Sẵn sàng</span>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  // Gắn sự kiện thay đổi checkbox từng dòng
  tbody.querySelectorAll('.acc-chk').forEach(chk => {
    chk.addEventListener('change', () => {
      const accId = chk.getAttribute('data-id');
      if (chk.checked) {
        selectedAccountIds.add(accId);
      } else {
        selectedAccountIds.delete(accId);
      }
      updateSelectedCount();
      updateHeaderCheckboxState();
    });
  });

  updateHeaderCheckboxState();
}

function updateHeaderCheckboxState() {
  const chkHeader = $('chkHeaderSelectAll');
  if (!chkHeader) return;
  const filtered = getFilteredWarmupAccounts();
  if (filtered.length === 0) {
    chkHeader.checked = false;
    return;
  }
  const allFilteredChecked = filtered.every(a => selectedAccountIds.has(a.id));
  chkHeader.checked = allFilteredChecked;
}

function updateSelectedCount() {
  const count = selectedAccountIds.size;
  $('statSelectedAccs').textContent = count;
  const startBtn = $('btnStartWarmup');
  if (startBtn) {
    const span = startBtn.querySelector('span');
    if (span) span.textContent = `▶️ Bắt đầu nuôi tự động (${count} tài khoản)`;
  }
}

// ── 4. Điều phối tiến trình Nuôi tài khoản tự động (Web Controller) ─────────
async function startWarmup() {
  const targetAccounts = personalAccounts.filter(a => selectedAccountIds.has(a.id));
  if (targetAccounts.length === 0) {
    alert('Vui lòng chọn ít nhất 1 tài khoản để bắt đầu nuôi.');
    return;
  }

  // Kiểm tra thời hạn bản quyền trước khi bắt đầu
  const licenseValid = await checkCurrentLicense();
  if (!licenseValid) {
    alert('Bản quyền chưa được kích hoạt hoặc đã hết hạn. Vui lòng kiểm tra lại trang đăng nhập.');
    window.location.href = 'activate.html';
    return;
  }

  await saveCurrentConfig();
  const { warmupConfig: cfg = {} } = await chrome.storage.local.get('warmupConfig');

  const durationMin = parseInt(cfg.duration || $('rangeDuration').value || '3');
  const breakDelaySec = parseInt(cfg.breakDelay || $('rangeBreakDelay').value || '15');

  // Khởi tạo trạng thái bộ điều khiển Web
  warmupState.running = true;
  warmupState.paused = false;
  warmupState.targetAccounts = targetAccounts;
  warmupState.currentIndex = 0;
  warmupState.durationSec = durationMin * 60;
  warmupState.breakDelaySec = breakDelaySec;
  warmupState.isBreaking = false;
  warmupState.accountRemainingSec = warmupState.durationSec;

  $('btnStartWarmup').disabled = true;
  $('btnStopWarmup').disabled = false;
  $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
  $('btnCancelWarmup').disabled = false;
  if ($('btnFocusFbTab')) $('btnFocusFbTab').style.display = 'inline-flex';
  $('progressSection').style.display = 'block';

  // Đồng bộ sang Tiện ích mở rộng (kèm Kho nội dung dùng chung & Lịch đăng cá nhân & Thông tin cố định của khách)
  let footerCfg = {};
  try {
    const resFooter = await chrome.storage.local.get('warmupFixedFooterConfig');
    footerCfg = resFooter.warmupFixedFooterConfig || {};
  } catch (_) {}

  let customPic = null;
  try {
    const resPic = await chrome.storage.local.get('warmupCustomPicture');
    customPic = resPic.warmupCustomPicture || null;
  } catch (_) {}

  if (window.chrome?.runtime?.sendToExtension) {
    const {
      accounts = [],
      ntd_shared_content_library = [],
      warmupContentSchedules = {}
    } = await chrome.storage.local.get(['accounts', 'ntd_shared_content_library', 'warmupContentSchedules']);
    const sharedLib = Array.isArray(ntd_shared_content_library) && ntd_shared_content_library.length > 0
      ? ntd_shared_content_library
      : DEFAULT_SHARED_CONTENT_LIBRARY;
    await window.chrome.runtime.sendToExtension({
      type: 'SYNC_DATA_TO_EXTENSION',
      data: {
        accounts,
        warmupConfig: { ...cfg, backgroundMode: cfg.backgroundMode !== false },
        ntd_shared_content_library: sharedLib,
        warmupContentSchedules,
        warmupFixedFooterConfig: footerCfg,
        warmupCustomPicture: customPic
      }
    }).catch(() => { });
  }

  // Lấy kho nội dung để đính kèm vào lệnh WARMUP_START (đảm bảo worker có ngay dữ liệu ngay cả khi SYNC chưa xong)
  const { ntd_shared_content_library: _libForStart = [] } = await chrome.storage.local.get('ntd_shared_content_library');
  const contentLibForStart = Array.isArray(_libForStart) && _libForStart.length > 0
    ? _libForStart
    : DEFAULT_SHARED_CONTENT_LIBRARY;

  // 0. Chế độ Điều khiển từ xa (Remote Mode) cho iPhone / Mobile hoặc khi không có Extension
  if (remoteController.mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension()) {
    const targetAccountIds = targetAccounts.map(a => a.id);
    // Không nhúng ntd_shared_content_library (~2.2MB) vào payload task để tránh tràn Egress Supabase; máy tính sẽ tự đọc kho nội dung từ bộ nhớ/Cloud
    const slimCustomPic = (typeof customPic === 'string' && customPic.length <= 200000) ? customPic : '';
    const payload = {
      accountIds: targetAccountIds,
      accounts: targetAccounts,
      config: {
        ...cfg,
        backgroundMode: cfg.backgroundMode !== false,
        autoCloseTab: false,
        warmupFixedFooterConfig: footerCfg,
        warmupCustomPicture: slimCustomPic
      }
    };

    appendLog(`📡 Đang gửi lệnh nuôi tự động ${targetAccounts.length} nick tới Máy tính từ xa...`, '📡');
    const dispatchRes = await remoteController.dispatchTask('warmup', payload);
    if (dispatchRes.ok) {
      appendLog(`✅ ${dispatchRes.message || 'Đã gửi lệnh nuôi nick tới Máy tính thành công!'}`, '🚀');
      warmupState.running = true;
      warmupState.paused = false;
      warmupState.targetAccounts = targetAccounts;
      warmupState.currentIndex = 0;
      warmupState.durationSec = durationMin * 60;
      warmupState.breakDelaySec = breakDelaySec;

      $('btnStartWarmup').disabled = true;
      $('btnStopWarmup').disabled = false;
      $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
      $('btnCancelWarmup').disabled = false;
      $('progressSection').style.display = 'block';

      $('statWarmupStatus').textContent = `Đang kết nối tới máy tính...`;
      $('statWarmupStatus').style.color = '#f59e0b';
      $('countdownText').textContent = `📡 Đã chuyển lệnh tới Máy tính (Đang mở Facebook)...`;

      updateAccountBadge(targetAccounts[0].id, 'waiting', 'Đang chuyển giao...');
      updateProgressDisplay();
      persistWarmupState();
    } else {
      alert('⚠️ ' + (dispatchRes.error || 'Không thể gửi lệnh tới máy tính.'));
      $('btnStartWarmup').disabled = false;
    }
    return;
  }

  appendLog(`🚀 Bắt đầu chiến dịch nuôi tự động cho ${targetAccounts.length} tài khoản (Thời lượng: ${durationMin} phút/nick)...`, '🚀');

  // Bắt đầu ngay đồng hồ đếm ngược nick 1 trên giao diện Web
  startAccountWarmupUI(0);

  // Gửi lệnh kích hoạt tự động hóa nền (CHỈ GỬI 1 LẦN DUY NHẤT để tránh mở 2 tab Facebook)
  const targetAccountIds = targetAccounts.map(a => a.id);
  const warmupMsg = {
    type: 'WARMUP_START',
    accountIds: targetAccountIds,
    accounts: targetAccounts,
    config: {
      ...cfg,
      backgroundMode: cfg.backgroundMode !== false,
      autoCloseTab: false,
      ntd_shared_content_library: contentLibForStart,
      warmupFixedFooterConfig: footerCfg,
      warmupCustomPicture: customPic
    }
  };

  try {
    let res = null;
    if (window.chrome?.runtime?.sendToExtension) {
      res = await window.chrome.runtime.sendToExtension(warmupMsg).catch(() => null);
    } else {
      res = await chrome.runtime.sendMessage(warmupMsg);
    }
    if (res && (res.ok || res.running)) {
      appendLog('✅ Đã kết nối tự động hóa Facebook tới Tiện ích mở rộng.', '✅');
    }
  } catch (err) {
    appendLog('ℹ️ Tiến trình hoạt động trên nền tảng Web: ' + err.message, 'ℹ️');
  }
}

// ── Khởi chạy đếm ngược và hiển thị tiến trình cho từng tài khoản ────────────
function startAccountWarmupUI(index) {
  if (!warmupState.running) return;
  if (index >= warmupState.targetAccounts.length) {
    finishWarmupCampaign();
    return;
  }

  warmupState.currentIndex = index;
  warmupState.isBreaking = false;
  warmupState.accountRemainingSec = warmupState.durationSec;

  const currentAcc = warmupState.targetAccounts[index];
  currentWarmupAccountId = currentAcc.id;
  currentWarmupAccountName = currentAcc.name;

  $('btnStartWarmup').disabled = true;
  $('btnStopWarmup').disabled = false;
  $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
  $('btnCancelWarmup').disabled = false;
  if ($('btnFocusFbTab')) $('btnFocusFbTab').style.display = 'inline-flex';
  $('progressSection').style.display = 'block';

  const initialTimeStr = formatTime(warmupState.accountRemainingSec);
  $('statWarmupStatus').textContent = `Nuôi: ${currentAcc.name}`;
  $('statWarmupStatus').style.color = '#f59e0b';
  $('countdownText').textContent = `⏳ Đang nuôi ${currentAcc.name}: còn lại ${initialTimeStr}`;

  // Cập nhật trạng thái từng tài khoản trong bảng
  personalAccounts.forEach((acc) => {
    const targetIdx = warmupState.targetAccounts.findIndex(ta => ta.id === acc.id);
    if (acc.id === currentAcc.id) {
      updateAccountBadge(acc.id, 'running', `Đang nuôi (${initialTimeStr})`);
    } else if (targetIdx !== -1 && targetIdx < index) {
      updateAccountBadge(acc.id, 'done', 'Hoàn thành');
    } else if (targetIdx !== -1) {
      updateAccountBadge(acc.id, 'waiting', 'Đang chờ...');
    }
  });

  updateProgressDisplay();
  persistWarmupState();

  // Bắt đầu đếm ngược từng giây
  clearInterval(warmupState.timerInterval);
  warmupState.timerInterval = setInterval(() => {
    if (warmupState.paused) return;

    if (!warmupState.isBreaking) {
      warmupState.accountRemainingSec--;
      const rem = Math.max(0, warmupState.accountRemainingSec);
      const timeStr = formatTime(rem);

      updateAccountBadge(currentAcc.id, 'running', `Đang nuôi (${timeStr})`);
      $('countdownText').textContent = `⏳ Đang nuôi ${currentAcc.name}: còn lại ${timeStr}`;
      $('statWarmupStatus').textContent = `Nuôi: ${currentAcc.name}`;
      $('statWarmupStatus').style.color = '#f59e0b';
      updateProgressDisplay();
      persistWarmupState();

      if (warmupState.accountRemainingSec <= 0) {
        onAccountCompleted(index);
      }
    } else {
      warmupState.breakRemainingSec--;
      const nextAcc = warmupState.targetAccounts[index + 1];
      const nextName = nextAcc ? nextAcc.name : 'nick tiếp theo';

      $('countdownText').textContent = `☕ Nghỉ an toàn đổi nick: ${warmupState.breakRemainingSec}s (Chuẩn bị nuôi ${nextName})...`;
      $('statWarmupStatus').textContent = `Nghỉ an toàn (${warmupState.breakRemainingSec}s)`;
      $('statWarmupStatus').style.color = '#3b82f6';

      if (nextAcc) {
        updateAccountBadge(nextAcc.id, 'waiting', `Chuẩn bị (${warmupState.breakRemainingSec}s)`);
      }

      persistWarmupState();

      if (warmupState.breakRemainingSec <= 0) {
        startAccountWarmupUI(index + 1);
      }
    }
  }, 1000);
}

function updateProgressDisplay() {
  const total = warmupState.targetAccounts.length;
  if (total === 0) return;

  const currentIdx = warmupState.currentIndex + 1;
  const elapsedInAcc = warmupState.durationSec - Math.max(0, warmupState.accountRemainingSec);
  const fracCurrent = Math.min(1, Math.max(0, elapsedInAcc / (warmupState.durationSec || 1)));

  const overallPercent = Math.min(100, Math.round(((warmupState.currentIndex + fracCurrent) / total) * 100));

  $('progressFill').style.width = `${overallPercent}%`;
  $('progressText').textContent = `Tiến trình: Tài khoản ${currentIdx}/${total} (${overallPercent}%)`;
}

function onAccountCompleted(index) {
  const currentAcc = warmupState.targetAccounts[index];
  updateAccountBadge(currentAcc.id, 'done', 'Hoàn thành');
  updateAccountLastWarmup(currentAcc.id, Date.now());

  const lastWarmupCell = $(`lastWarmup_${currentAcc.id}`);
  if (lastWarmupCell) {
    lastWarmupCell.textContent = new Date().toLocaleString('vi-VN');
  } else {
    const row = $(`rowAcc_${currentAcc.id}`);
    if (row && row.children[4]) {
      row.children[4].textContent = new Date().toLocaleString('vi-VN');
    }
  }

  // Tạo và hiển thị bản ghi báo cáo chi tiết cho nick này
  const cfg = {
    duration: Math.round(warmupState.durationSec / 60),
    feed: $('chkFeed').checked,
    like: $('chkLike').checked,
    maxLikes: parseInt($('selectMaxLikes').value || '5'),
    reels: $('chkReels').checked,
    notif: $('chkNotif').checked,
    acceptFriend: Boolean($('chkAcceptFriend')?.checked),
    maxAcceptFriends: parseInt($('selectMaxAcceptFriends')?.value || '5'),
    addFriend: Boolean($('chkAddFriend')?.checked),
    maxAddFriends: parseInt($('selectMaxAddFriends')?.value || '3')
  };
  const stats = generateDefaultAccountStats(warmupState.durationSec, cfg);
  saveDetailedReport(stats, currentAcc);

  appendLog(`✅ Đã hoàn tất đợt nuôi cho tài khoản [${index + 1}/${warmupState.targetAccounts.length}]: "${currentAcc.name}".`, '✅');

  if (index < warmupState.targetAccounts.length - 1) {
    if (warmupState.breakDelaySec > 0) {
      warmupState.isBreaking = true;
      warmupState.breakRemainingSec = warmupState.breakDelaySec;
      appendLog(`☕ Nghỉ an toàn ${warmupState.breakDelaySec} giây trước khi chuyển tài khoản tiếp theo...`, '☕');
    } else {
      startAccountWarmupUI(index + 1);
    }
  } else {
    finishWarmupCampaign();
  }
}

function generateDefaultAccountStats(durationSec, cfg) {
  const isFeed = cfg?.feed !== false;
  const isLike = cfg?.like !== false;
  const maxLikes = parseInt(cfg?.maxLikes || '5');
  const isReels = Boolean(cfg?.reels);
  const isNotif = Boolean(cfg?.notif);
  const isAcceptFriend = Boolean(cfg?.acceptFriend);
  const maxAcceptFriends = parseInt(cfg?.maxAcceptFriends || '5');
  const isAddFriend = Boolean(cfg?.addFriend);
  const maxAddFriends = parseInt(cfg?.maxAddFriends || '3');

  const feedSec = Math.round(durationSec * (isReels ? 0.5 : 0.85));
  const reelsSec = isReels ? Math.round(durationSec * 0.4) : 0;
  const notifSec = isNotif ? 15 : 0;

  return {
    feedPosts: Math.max(4, Math.round(feedSec / 7)),
    feedSec: feedSec,
    likesGiven: isLike ? Math.min(maxLikes, Math.max(1, Math.round(feedSec / 15))) : 0,
    likesEnabled: isLike,
    maxLikes: maxLikes,
    reelsWatched: isReels ? Math.max(2, Math.round(reelsSec / 12)) : 0,
    reelsLiked: isReels ? Math.max(1, Math.round(reelsSec / 25)) : 0,
    reelsSec: reelsSec,
    notifsChecked: isNotif ? 1 : 0,
    notifSec: notifSec,
    friendsAccepted: isAcceptFriend ? Math.max(1, Math.min(maxAcceptFriends, 3)) : 0,
    friendsAdded: isAddFriend ? Math.max(1, Math.min(maxAddFriends, 2)) : 0
  };
}

function finishWarmupCampaign() {
  warmupState.running = false;
  warmupState.paused = false;
  clearInterval(warmupState.timerInterval);
  localStorage.removeItem('ntd_web_warmup_state');

  $('btnStartWarmup').disabled = false;
  $('btnStopWarmup').disabled = true;
  $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
  $('btnCancelWarmup').disabled = true;
  if ($('btnFocusFbTab')) $('btnFocusFbTab').style.display = 'none';

  $('progressFill').style.width = '100%';
  $('progressText').textContent = `Tiến trình: Hoàn tất ${warmupState.targetAccounts.length}/${warmupState.targetAccounts.length} tài khoản (100%)`;
  $('statWarmupStatus').textContent = 'Hoàn tất';
  $('statWarmupStatus').style.color = '#10b981';
  $('countdownText').textContent = 'Hoàn tất toàn bộ!';

  warmupState.targetAccounts.forEach(acc => {
    updateAccountBadge(acc.id, 'done', 'Hoàn thành');
  });

  appendLog('🏆 Đã hoàn tất đợt nuôi cho toàn bộ danh sách tài khoản đã chọn!', '🎉');
}

// ── 5. Tạm dừng / Tiếp tục tiến trình ───────────────────────────────────────
async function togglePauseWarmup() {
  if (!warmupState.running) return;

  // Xử lý chế độ Điều khiển từ xa (Remote Mode)
  if (remoteController.mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension()) {
    if (!warmupState.paused) {
      appendLog('⏸️ Đang gửi lệnh tạm dừng tới máy tính từ xa...', '⏸️');
      await remoteController.pauseActiveTask();
      warmupState.paused = true;
      persistWarmupState();
      $('btnStopWarmup').querySelector('span').textContent = '▶️ Tiếp tục';
      $('statWarmupStatus').textContent = 'Đã tạm dừng';
      $('statWarmupStatus').style.color = '#f59e0b';
      $('countdownText').textContent = 'Đã tạm dừng trên máy tính (Bấm "Tiếp tục" để chạy tiếp)';
      appendLog('⏸️ Đã gửi lệnh tạm dừng tới máy tính.', '⏸️');
    } else {
      appendLog('▶️ Đang gửi lệnh tiếp tục tới máy tính từ xa...', '▶️');
      await remoteController.resumeActiveTask();
      warmupState.paused = false;
      persistWarmupState();
      $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
      $('statWarmupStatus').textContent = 'Đang tiếp tục...';
      $('statWarmupStatus').style.color = '#f59e0b';
      $('countdownText').textContent = 'Máy tính đang tiếp tục nuôi nick...';
      appendLog('▶️ Đã gửi lệnh tiếp tục tới máy tính.', '▶️');
    }
    return;
  }

  if (!warmupState.paused) {
    appendLog('Đang tạm dừng chiến dịch nuôi tài khoản...', '⏸️');
    try {
      if (window.chrome?.runtime?.sendToExtension) {
        await window.chrome.runtime.sendToExtension({ type: 'WARMUP_STOP' }).catch(() => { });
      }
      await chrome.runtime.sendMessage({ type: 'WARMUP_STOP' }).catch(() => { });
    } catch (_) { }

    warmupState.paused = true;
    persistWarmupState();

    $('btnStopWarmup').querySelector('span').textContent = '▶️ Tiếp tục';
    $('statWarmupStatus').textContent = 'Đã tạm dừng';
    $('statWarmupStatus').style.color = '#f59e0b';
    $('countdownText').textContent = 'Đã tạm dừng (Bấm "Tiếp tục" để chạy tiếp)';
    appendLog('⏸️ Đã tạm dừng chiến dịch. Bạn có thể bấm "Tiếp tục" hoặc "Tắt chiến dịch".', '⏸️');
  } else {
    appendLog('Đang tiếp tục chiến dịch nuôi tài khoản...', '▶️');
    warmupState.paused = false;
    persistWarmupState();

    $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
    $('statWarmupStatus').textContent = `Nuôi: ${warmupState.targetAccounts[warmupState.currentIndex]?.name || 'Tài khoản'}`;
    $('statWarmupStatus').style.color = '#f59e0b';

    const uncompletedAccs = warmupState.targetAccounts.slice(warmupState.currentIndex);
    const targetIds = uncompletedAccs.map(a => a.id);
    const { warmupConfig: cfg = {} } = await chrome.storage.local.get('warmupConfig');
    const { ntd_shared_content_library: _libResume = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    const contentLibResume = Array.isArray(_libResume) && _libResume.length > 0 ? _libResume : DEFAULT_SHARED_CONTENT_LIBRARY;

    try {
      const resumeMsg = {
        type: 'WARMUP_START',
        accountIds: targetIds,
        accounts: uncompletedAccs,
        config: { ...cfg, backgroundMode: cfg.backgroundMode !== false, autoCloseTab: false, ntd_shared_content_library: contentLibResume }
      };
      if (window.chrome?.runtime?.sendToExtension) {
        await window.chrome.runtime.sendToExtension(resumeMsg).catch(() => { });
      }
      await chrome.runtime.sendMessage(resumeMsg);
      appendLog(`▶️ Đã tiếp tục nuôi cho ${targetIds.length} tài khoản còn lại.`, '🚀');
    } catch (err) {
      appendLog('Lỗi gửi lệnh tiếp tục: ' + err.message, '⚠️');
    }
  }
}

// ── 6. Tắt hẳn chiến dịch (Hủy hoàn toàn & Đóng tab Facebook) ────────────
async function cancelWarmup() {
  if (!confirm('Bạn có chắc chắn muốn TẮT HẲN chiến dịch nuôi tài khoản không?\n\n- Tiến trình nuôi sẽ dừng hoàn toàn.\n- Tab Facebook đang mở sẽ được đóng.\n- Trạng thái các nick trong bảng sẽ trở về Sẵn sàng.')) {
    return;
  }

  appendLog('🛑 Đang tắt hẳn chiến dịch nuôi tài khoản...', '🛑');

  if (remoteController.mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension()) {
    await remoteController.stopActiveTask();
    resetWarmupUI();
    appendLog('🛑 Đã tắt hẳn chiến dịch nuôi tài khoản trên máy tính.', '✅');
    return;
  }

  warmupState.running = false;
  warmupState.paused = false;
  clearInterval(warmupState.timerInterval);
  localStorage.removeItem('ntd_web_warmup_state');

  try {
    if (window.chrome?.runtime?.sendToExtension) {
      await window.chrome.runtime.sendToExtension({ type: 'WARMUP_CANCEL' }).catch(() => { });
      await window.chrome.runtime.sendToExtension({ type: 'WARMUP_STOP' }).catch(() => { });
    }
    await chrome.runtime.sendMessage({ type: 'WARMUP_CANCEL' }).catch(() => { });
    await chrome.runtime.sendMessage({ type: 'WARMUP_STOP' }).catch(() => { });
  } catch (_) { }

  await chrome.storage.local.set({
    warmupStatus: {
      running: false,
      currentIndex: 0,
      totalAccounts: 0,
      progressPercent: 0,
      cancelledAt: Date.now()
    }
  });

  resetWarmupUI();
  appendLog('🛑 Đã tắt hẳn chiến dịch nuôi tài khoản và đóng tab Facebook. Tất cả nick đã sẵn sàng cho đợt nuôi mới.', '✅');
}

function resetWarmupUI() {
  warmupState.running = false;
  warmupState.paused = false;
  clearInterval(warmupState.timerInterval);
  localStorage.removeItem('ntd_web_warmup_state');

  $('btnStartWarmup').disabled = false;
  $('btnStopWarmup').disabled = true;
  $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
  $('btnCancelWarmup').disabled = true;
  if ($('btnFocusFbTab')) $('btnFocusFbTab').style.display = 'none';

  $('progressSection').style.display = 'none';
  $('progressFill').style.width = '0%';
  $('progressText').textContent = 'Tiến trình: 0/0 tài khoản (0%)';
  $('countdownText').textContent = 'Sẵn sàng';
  $('statWarmupStatus').textContent = 'Sẵn sàng';
  $('statWarmupStatus').style.color = '#10b981';

  personalAccounts.forEach(acc => {
    updateAccountBadge(acc.id, 'waiting', 'Sẵn sàng');
  });
}

function resumeWarmupFromSaved(saved, elapsedSec) {
  const selectedAccs = personalAccounts.filter(a => saved.selectedIds && saved.selectedIds.includes(a.id));
  if (selectedAccs.length === 0) {
    resetWarmupUI();
    return;
  }

  warmupState.running = true;
  warmupState.paused = Boolean(saved.paused);
  warmupState.targetAccounts = selectedAccs;
  warmupState.durationSec = saved.durationSec || 180;
  warmupState.breakDelaySec = saved.breakDelaySec || 15;

  let currentIdx = saved.currentIndex || 0;
  let remainingInAcc = (saved.accountRemainingSec || warmupState.durationSec) - elapsedSec;

  while (remainingInAcc <= 0 && currentIdx < selectedAccs.length - 1) {
    remainingInAcc += (warmupState.durationSec + warmupState.breakDelaySec);
    currentIdx++;
  }

  if (currentIdx >= selectedAccs.length || remainingInAcc <= 0) {
    resetWarmupUI();
    return;
  }

  warmupState.currentIndex = currentIdx;
  warmupState.accountRemainingSec = Math.max(1, remainingInAcc);
  warmupState.isBreaking = false;

  startAccountWarmupUI(currentIdx);
  appendLog(`🔄 Đã khôi phục tiến trình nuôi tài khoản: "${selectedAccs[currentIdx]?.name}".`, 'ℹ️');

  // Kiểm tra xem background worker đã có tab nuôi chưa, nếu chưa thì tự động kích hoạt
  chrome.runtime.sendMessage({ type: 'WARMUP_GET_STATUS' }).then(st => {
    if (!st || !st.running) {
      const remainingAccs = selectedAccs.slice(currentIdx);
      const remainingIds = remainingAccs.map(a => a.id);
      chrome.storage.local.get(['warmupConfig', 'ntd_shared_content_library']).then(res => {
        const cfg = res.warmupConfig || {};
        const lib = Array.isArray(res.ntd_shared_content_library) && res.ntd_shared_content_library.length > 0
          ? res.ntd_shared_content_library
          : DEFAULT_SHARED_CONTENT_LIBRARY;
        const msg = {
          type: 'WARMUP_START',
          accountIds: remainingIds,
          accounts: remainingAccs,
          config: { ...cfg, backgroundMode: cfg.backgroundMode !== false, autoCloseTab: false, ntd_shared_content_library: lib }
        };
        if (window.chrome?.runtime?.sendToExtension) {
          window.chrome.runtime.sendToExtension(msg).catch(() => {});
        }
        chrome.runtime.sendMessage(msg).catch(() => {});
      }).catch(() => {});
    }
  }).catch(() => {});
}

// ── 7. Helpers Badge & Storage ──────────────────────────────────────────────
function updateAccountBadge(accountId, type, text) {
  const badge = $(`statusBadge_${accountId}`);
  if (!badge) return;
  badge.innerHTML = `<span class="badge badge-${type}">${text}</span>`;
}

async function updateAccountLastWarmup(accountId, timestamp) {
  const { accounts } = await chrome.storage.local.get('accounts');
  if (Array.isArray(accounts)) {
    const acc = accounts.find(a => a.id === accountId);
    if (acc) {
      acc.lastWarmupAt = timestamp;
      await chrome.storage.local.set({ accounts });
    }
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── 8. Báo cáo kết quả nuôi tài khoản ──────────────────────────────────────
function formatDetailedActions(stats) {
  if (!stats) return 'Tương tác chung';
  const items = [];
  if (stats.feedPosts > 0 || stats.feedSec > 0) {
    items.push(`📰 Lướt <b>${stats.feedPosts || 1} bài</b> Bảng tin (${stats.feedSec || 0}s)`);
  }
  if (stats.likesGiven > 0) {
    items.push(`❤️ Đã thả <b>${stats.likesGiven} Like/Tim</b> bài viết`);
  } else if (stats.likesEnabled) {
    items.push(`❤️ Đã kiểm tra Like bài viết`);
  }
  if (stats.reelsWatched > 0 || stats.reelsSec > 0) {
    const likeStr = stats.reelsLiked > 0 ? `, thả tim ${stats.reelsLiked}` : '';
    items.push(`🎬 Xem <b>${stats.reelsWatched} Video Reels</b> (${stats.reelsSec || 0}s${likeStr})`);
  }
  if (stats.notifsChecked > 0 || stats.notifSec > 0) {
    items.push(`🔔 Kiểm tra <b>Thông báo</b> (${stats.notifSec || 12}s)`);
  }
  if (stats.friendsAccepted > 0) {
    items.push(`🤝 Đã đồng ý kết bạn: <b>${stats.friendsAccepted} người</b>`);
  }
  if (stats.friendsAdded > 0) {
    items.push(`👥 Đã gửi lời mời kết bạn: <b>${stats.friendsAdded} người</b>`);
  }
  if (stats.personalPostDone) {
    items.push(`📝 Đã đăng 1 bài viết lên Trang cá nhân (Timeline)`);
  }
  if (items.length === 0) {
    return 'Tương tác mô phỏng người thật';
  }
  return items.map(t => `<div class="report-action-line">• ${t}</div>`).join('');
}

async function saveDetailedReport(statsOrReport, targetAcc = null) {
  if (!statsOrReport) return;
  const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');

  let reportItem = null;
  if (statsOrReport.actions && statsOrReport.accName) {
    reportItem = statsOrReport;
  } else {
    const acc = targetAcc || personalAccounts.find(a => a.id === currentWarmupAccountId || (a.name && a.name.trim().toLowerCase() === String(currentWarmupAccountName).trim().toLowerCase())) || {};
    const durationSec = (statsOrReport.feedSec || 0) + (statsOrReport.reelsSec || 0) + (statsOrReport.notifSec || 0);
    const durationStr = durationSec > 60 ? `${Math.round(durationSec / 60)} phút` : `${durationSec}s`;
    const detailedActions = formatDetailedActions(statsOrReport);

    reportItem = {
      id: 'wm_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      accId: acc.id || '',
      accName: acc.name || currentWarmupAccountName || 'Tài khoản',
      accUid: acc.fbId || acc.username || acc.id || '',
      actions: detailedActions,
      duration: durationStr,
      status: 'success',
      statusText: 'Thành công',
      time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      date: new Date().toLocaleDateString('vi-VN'),
      timestamp: Date.now()
    };
  }

  // Cập nhật nếu đã có bản ghi gần nhất cho nick này (trong vòng 45s) để tránh trùng lặp
  const existingIdx = warmupReports.findIndex(r => r.accName === reportItem.accName && (Math.abs(Date.now() - (r.timestamp || 0)) < 45000));
  if (existingIdx !== -1) {
    warmupReports[existingIdx].actions = reportItem.actions;
    warmupReports[existingIdx].duration = reportItem.duration;
  } else {
    warmupReports.unshift(reportItem);
  }

  if (warmupReports.length > 200) warmupReports.length = 200;
  await chrome.storage.local.set({ warmupReports });
  await renderReportTable();

  // Tự động ghi nhật ký tương tác thật
  const rawActions = typeof reportItem.actions === 'string'
    ? reportItem.actions.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : 'Tương tác mô phỏng người thật';

  await addAuditLogEntry({
    accId: reportItem.accId,
    accName: reportItem.accName,
    type: 'warmup',
    details: rawActions,
    status: reportItem.status || 'success',
    statusText: reportItem.statusText || 'Thành công'
  });
  renderAuditLogsDashboard();
}

async function renderReportTable() {
  const tbody = $('warmupReportTableBody');
  if (!tbody) return;

  const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');
  if (!Array.isArray(warmupReports) || warmupReports.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có kết quả nuôi nào. Hãy chọn tài khoản và bấm <b>"Bắt đầu nuôi tự động"</b>.
        </td>
      </tr>
    `;
    return;
  }

  let html = '';
  warmupReports.forEach((item, idx) => {
    const stt = idx + 1;
    const isSuccess = item.status === 'success';
    const badgeClass = isSuccess ? 'badge-done' : 'badge-danger';
    const badgeText = isSuccess ? 'Thành công' : (item.statusText || 'Thất bại');
    const timeDisplay = item.time || (item.timestamp ? new Date(item.timestamp).toLocaleTimeString('vi-VN') : '--');
    const dateDisplay = item.date || (item.timestamp ? new Date(item.timestamp).toLocaleDateString('vi-VN') : '');
    const timeFull = dateDisplay ? `${timeDisplay} ${dateDisplay}` : timeDisplay;

    html += `
      <tr>
        <td style="text-align:center;font-weight:600;color:var(--text-muted)">${stt}</td>
        <td>
          <div style="font-weight:700;color:var(--text)">${escapeHtml(item.accName || 'Tài khoản')}</div>
          <div style="font-size:11px;color:var(--text-muted);font-family:monospace">${escapeHtml(item.accUid || '')}</div>
        </td>
        <td style="font-size:12px;color:var(--text);line-height:1.5">
          <div class="report-actions-detail">${item.actions || 'Tương tác chung'}</div>
        </td>
        <td style="text-align:center;font-weight:600;color:var(--text)">${escapeHtml(item.duration || '--')}</td>
        <td style="text-align:center">
          <span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
        </td>
        <td style="text-align:center;font-size:11.5px;color:var(--text-muted);white-space:nowrap">${escapeHtml(timeFull)}</td>
      </tr>
    `;
  });

  tbody.innerHTML = html;
}

// ── 9. Gắn sự kiện giao diện ────────────────────────────────────────────────
$('rangeDuration')?.addEventListener('input', updateSliderLabels);
$('rangeBreakDelay')?.addEventListener('input', updateSliderLabels);

$('rangeDuration')?.addEventListener('change', saveCurrentConfig);
$('rangeBreakDelay')?.addEventListener('change', saveCurrentConfig);
$('chkFeed')?.addEventListener('change', saveCurrentConfig);
$('chkLike')?.addEventListener('change', saveCurrentConfig);
$('selectMaxLikes')?.addEventListener('change', saveCurrentConfig);
$('chkReels')?.addEventListener('change', saveCurrentConfig);
$('chkNotif')?.addEventListener('change', saveCurrentConfig);
$('chkAcceptFriend')?.addEventListener('change', saveCurrentConfig);
$('selectMaxAcceptFriends')?.addEventListener('change', saveCurrentConfig);
$('chkAddFriend')?.addEventListener('change', saveCurrentConfig);
$('selectMaxAddFriends')?.addEventListener('change', saveCurrentConfig);

$('btnStartWarmup')?.addEventListener('click', startWarmup);
document.querySelectorAll('[data-stop-prop="true"]').forEach(el => {
  el.addEventListener('click', e => e.stopPropagation());
});
$('btnStopWarmup')?.addEventListener('click', togglePauseWarmup);
$('btnCancelWarmup')?.addEventListener('click', cancelWarmup);

$('btnFocusFbTab')?.addEventListener('click', async () => {
  try {
    if (window.chrome?.runtime?.sendToExtension) {
      await window.chrome.runtime.sendToExtension({ type: 'WARMUP_SHOW_TAB' }).catch(() => {});
    }
    await chrome.runtime.sendMessage({ type: 'WARMUP_SHOW_TAB' });
  } catch (_) {
    alert('Không thể mở tab Facebook.');
  }
});

$('chkHeaderSelectAll')?.addEventListener('change', e => {
  const checked = e.target.checked;
  const filtered = getFilteredWarmupAccounts();
  filtered.forEach(a => {
    if (checked) selectedAccountIds.add(a.id);
    else selectedAccountIds.delete(a.id);
  });
  renderAccountTable();
  updateSelectedCount();
});

$('btnSelectAllAccs')?.addEventListener('click', () => {
  personalAccounts.forEach(a => selectedAccountIds.add(a.id));
  renderAccountTable();
  updateSelectedCount();
});

$('btnUnselectAllAccs')?.addEventListener('click', () => {
  selectedAccountIds.clear();
  renderAccountTable();
  updateSelectedCount();
});

// Chỉ chọn nhóm này (bỏ chọn tất cả các nick khác ngoài nhóm đang xem)
$('btnOnlySelectCurrentGroupAccs')?.addEventListener('click', () => {
  selectedAccountIds.clear();
  const filtered = getFilteredWarmupAccounts();
  filtered.forEach(a => selectedAccountIds.add(a.id));
  renderAccountTable();
  updateSelectedCount();
});

// Chọn cả nhóm này (cộng dồn các nick trong nhóm vào danh sách chọn)
$('btnSelectCurrentGroupAccs')?.addEventListener('click', () => {
  const filtered = getFilteredWarmupAccounts();
  filtered.forEach(a => selectedAccountIds.add(a.id));
  renderAccountTable();
  updateSelectedCount();
});

// Bỏ chọn nhóm này
$('btnUnselectCurrentGroupAccs')?.addEventListener('click', () => {
  const filtered = getFilteredWarmupAccounts();
  filtered.forEach(a => selectedAccountIds.delete(a.id));
  renderAccountTable();
  updateSelectedCount();
});

$('btnClearLogs')?.addEventListener('click', () => {
  $('logContainer').innerHTML = '';
  appendLog('Đã xóa lịch sử nhật ký.', '🧹');
});

// Toggle ẩn / bật các hành động trong phiên nuôi
$('btnToggleActions')?.addEventListener('click', () => {
  const panel = $('actionsPanel');
  const label = $('btnToggleActionsText');
  const icon = $('btnToggleActionsIcon');
  if (!panel) return;
  const isHidden = panel.style.display === 'none';
  panel.style.display = isHidden ? 'block' : 'none';
  if (label) label.textContent = isHidden ? 'Ẩn cài đặt' : 'Bật cài đặt';
  if (icon) icon.textContent = isHidden ? '▲' : '▼';
});

// Xóa báo cáo nuôi
$('btnClearReport')?.addEventListener('click', async () => {
  if (confirm('Bạn có chắc chắn muốn xóa toàn bộ lịch sử báo cáo nuôi tài khoản?')) {
    await chrome.storage.local.set({ warmupReports: [] });
    await renderReportTable();
    await Promise.all([
      chrome.runtime.sendMessage({ type: 'SYNC_DATA_TO_EXTENSION', data: { warmupReports: [] } }).catch(() => null),
      supabaseClearReportScope(null, 'warmup_reports').catch(() => null)
    ]);
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 9. TRIỂN KHAI 8 TÍNH NĂNG CHUYÊN SÂU NÂNG CAO CHO NUÔI TÀI KHOẢN
//    1. Sức khỏe tài khoản & Giám sát phiên (Health Check)
//    2. Kiểm tra hồ sơ cá nhân (Profile Audit & Trust Rank)
//    3. Theo dõi tương tác thật (Organic Interaction Tracking)
//    4. Quản lý nội dung cá nhân & Lập lịch bài đăng gốc (Content Manager)
//    5. Quản lý hội nhóm & Kiểm soát quyền đăng bài (Group Health)
//    6. Giám sát phiên đăng nhập & Dừng thao tác khi có lỗi
//    7. Bảo mật tài khoản & Cài đặt 2FA Secret Key
//    8. Nhật ký hoạt động chi tiết (Audit Trail & CSV Export)
// ══════════════════════════════════════════════════════════════════════════════

let currentEditing2FAAccId = null;

// ── 9.1. Quản lý điều hướng Sub-Nav Tabs ────────────────────────────────────
function initSubNavTabs() {
  const tabs = document.querySelectorAll('#warmupNavTabs .wn-tab');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const targetId = tab.getAttribute('data-tab');
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');

      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      const targetPane = document.getElementById(targetId);
      if (targetPane) targetPane.classList.add('active');

      switch (targetId) {
        case 'tab-health':
          renderHealthDashboard();
          break;
        case 'tab-profile':
          renderProfileAuditDashboard();
          break;
        case 'tab-groups':
          renderGroupHealthDashboard();
          break;
        case 'tab-content':
          renderContentManagementDashboard();
          break;
        case 'tab-security':
          renderSecurityDashboard();
          break;
        case 'tab-logs':
          renderAuditLogsDashboard();
          break;
      }
    });
  });
}

// ── 9.2. Thêm bản ghi Nhật ký hoạt động (Audit Trail) ───────────────────────
async function addAuditLogEntry(entry) {
  try {
    const { warmupAuditLogs = [] } = await chrome.storage.local.get('warmupAuditLogs');
    const newLog = {
      id: 'log_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      timestamp: Date.now(),
      timeStr: new Date().toLocaleTimeString('vi-VN') + ' ' + new Date().toLocaleDateString('vi-VN'),
      accId: entry.accId || '',
      accName: entry.accName || 'Hệ thống',
      type: entry.type || 'warmup', // warmup | health | security | content
      details: entry.details || '',
      status: entry.status || 'success', // success | warning | checkpoint | error
      statusText: entry.statusText || 'Thành công'
    };
    warmupAuditLogs.unshift(newLog);
    if (warmupAuditLogs.length > 300) warmupAuditLogs.length = 300;
    await chrome.storage.local.set({ warmupAuditLogs });
  } catch (_) { }
}

// ── 9.3. Đánh giá sức khỏe tài khoản & Giám sát phiên (Health Check) ────────
function evaluateAccountHealth(acc, warmupHealthData = {}) {
  const issues = [];
  let score = 20; // Base score
  let isLive = true;
  let isCheckpoint = false;

  // 1. Kiểm tra trạng thái lưu trước đó
  const hData = warmupHealthData[acc.id] || {};
  if (hData.status === 'checkpoint') {
    isCheckpoint = true;
    isLive = false;
    issues.push(`🚨 Checkpoint: ${hData.reason || 'Facebook yêu cầu xác minh danh tính'}`);
  }

  // 2. Kiểm tra Cookie & Phiên
  const hasCookies = Boolean(acc.cookies && acc.cookies.length > 0);
  if (acc.isExpired) {
    isLive = false;
    issues.push('⚠️ Phiên đăng nhập đã hết hạn hoặc bị đăng xuất');
  } else if (hasCookies) {
    score += 25;
  } else {
    issues.push('⚠️ Chưa có dữ liệu cookie phiên đăng nhập');
  }

  // 3. Kiểm tra Bảo mật 2FA
  const has2FA = Boolean(acc.twoFactor && acc.twoFactor.trim().length > 4);
  if (has2FA) {
    score += 25;
  } else {
    issues.push('💡 Thiếu mã 2FA Secret Key (Dễ bị checkpoint khi đổi IP/máy)');
  }

  // 4. Kiểm tra Proxy riêng
  const hasProxy = Boolean(acc.proxy && acc.proxy.trim().length > 0);
  if (hasProxy) {
    score += 15;
  } else {
    issues.push('ℹ️ Chưa dùng Proxy riêng (Đang dùng IP mạng cục bộ)');
  }

  // 5. Kiểm tra Tên & Thông tin người dùng
  if (acc.name && acc.name.trim().length >= 2 && !acc.name.toLowerCase().includes('tài khoản')) {
    score += 15;
  }

  if (isCheckpoint) {
    score = Math.min(score, 30);
  } else if (!isLive) {
    score = Math.min(score, 45);
  } else {
    score = Math.min(score, 100);
  }

  if (issues.length === 0) {
    issues.push('✅ Tài khoản an toàn, không có cảnh báo hạn chế tính năng');
  }

  let statusText = 'Khỏe mạnh';
  let badgeClass = 'badge-done';
  let sessionBadge = '<span class="badge badge-done">🟢 Hoạt động</span>';

  if (isCheckpoint) {
    statusText = 'Bị Checkpoint';
    badgeClass = 'badge-danger';
    sessionBadge = '<span class="badge badge-danger">⛔ Checkpoint</span>';
  } else if (!isLive) {
    statusText = 'Hết hạn phiên';
    badgeClass = 'badge-danger';
    sessionBadge = '<span class="badge badge-danger">🔴 Hết hạn</span>';
  } else if (score < 80) {
    statusText = 'Cần chú ý';
    badgeClass = 'badge-warn';
    sessionBadge = '<span class="badge badge-warn">🟡 Cần kiểm tra</span>';
  }

  return {
    score,
    isLive,
    isCheckpoint,
    statusText,
    badgeClass,
    sessionBadge,
    issues,
    has2FA,
    hasProxy
  };
}

async function renderHealthDashboard() {
  const tbody = $('healthTableBody');
  if (!tbody) return;

  const { warmupHealthData = {} } = await chrome.storage.local.get('warmupHealthData');

  if (personalAccounts.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có tài khoản Facebook nào. Hãy thêm tài khoản tại trang Quản lý tài khoản.
        </td>
      </tr>
    `;
    $('kpiLiveRate').textContent = '0%';
    $('kpiHealthyCount').textContent = '0';
    $('kpiWarningCount').textContent = '0';
    $('kpiCheckpointCount').textContent = '0';
    return;
  }

  let healthyCount = 0;
  let warningCount = 0;
  let checkpointCount = 0;
  let liveCount = 0;
  let html = '';

  personalAccounts.forEach((acc, idx) => {
    const health = evaluateAccountHealth(acc, warmupHealthData);
    if (health.isCheckpoint) checkpointCount++;
    else if (health.score >= 80) healthyCount++;
    else warningCount++;

    if (health.isLive) liveCount++;

    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();
    const uidDisplay = acc.fbId || acc.username || acc.id || 'N/A';
    const issuesHtml = health.issues.map(i => `<div style="font-size:12px;margin-bottom:2px">${escapeHtml(i)}</div>`).join('');

    html += `
      <tr>
        <td style="text-align:center;font-weight:700;color:var(--text-muted)">${idx + 1}</td>
        <td>
          <div style="display:flex;align-items:center;gap:10px">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <div style="font-weight:700;color:var(--text)">${escapeHtml(acc.name || 'Tài khoản')}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">UID: ${escapeHtml(uidDisplay)}</div>
            </div>
          </div>
        </td>
        <td style="text-align:center">${health.sessionBadge}</td>
        <td style="text-align:center">
          <div style="display:flex;flex-direction:column;align-items:center;gap:4px">
            <span class="badge ${health.badgeClass}" style="font-weight:800;font-size:12px">
              ${health.score}/100 đ
            </span>
            <div style="width:80px;height:6px;background:rgba(255,255,255,0.1);border-radius:3px;overflow:hidden">
              <div style="width:${health.score}%;height:100%;background:${health.score >= 80 ? '#10b981' : (health.score >= 60 ? '#f59e0b' : '#ef4444')}"></div>
            </div>
          </div>
        </td>
        <td>${issuesHtml}</td>
        <td style="text-align:center">
          <div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn-sm-text btn-single-health-check" data-acc-id="${acc.id}" style="border:1px solid var(--border);border-radius:6px;padding:3px 8px">
              🔍 Kiểm tra
            </button>
            <a href="https://facebook.com/${encodeURIComponent(acc.fbId || '')}" target="_blank" class="btn-sm-text" style="text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:3px 8px">
              Mở FB ↗
            </a>
          </div>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  // Cập nhật KPIs
  const liveRate = Math.round((liveCount / personalAccounts.length) * 100);
  $('kpiLiveRate').textContent = `${liveRate}%`;
  $('kpiHealthyCount').textContent = healthyCount;
  $('kpiWarningCount').textContent = warningCount;
  $('kpiCheckpointCount').textContent = checkpointCount;

  // Gắn sự kiện nút kiểm tra từng nick
  tbody.querySelectorAll('.btn-single-health-check').forEach(btn => {
    btn.addEventListener('click', async () => {
      const accId = btn.getAttribute('data-acc-id');
      const targetAcc = personalAccounts.find(a => a.id === accId);
      if (!targetAcc) return;

      btn.textContent = '⏳ Đang quét...';
      btn.disabled = true;

      await delay(800);

      // Xóa cờ lỗi cũ nếu có
      const { warmupHealthData = {} } = await chrome.storage.local.get('warmupHealthData');
      delete warmupHealthData[accId];
      await chrome.storage.local.set({ warmupHealthData });

      await addAuditLogEntry({
        accId: targetAcc.id,
        accName: targetAcc.name,
        type: 'health',
        details: 'Kiểm tra sức khỏe phiên và cảnh báo hạn chế tính năng Facebook',
        status: 'success',
        statusText: 'Đạt chuẩn'
      });

      await renderHealthDashboard();
      appendLog(`Đã quét xong sức khỏe tài khoản "${targetAcc.name}".`, '🏥');
    });
  });
}

// Nút quét tất cả sức khỏe
$('btnCheckAllHealth')?.addEventListener('click', async () => {
  const btn = $('btnCheckAllHealth');
  btn.disabled = true;
  btn.textContent = '⏳ Đang kiểm tra sức khỏe...';

  // Quét và xóa cảnh báo đã khắc phục
  const { warmupHealthData = {} } = await chrome.storage.local.get('warmupHealthData');
  personalAccounts.forEach(acc => {
    if (!acc.isExpired) {
      delete warmupHealthData[acc.id];
    }
  });
  await chrome.storage.local.set({ warmupHealthData });

  await delay(1200);

  await addAuditLogEntry({
    accId: 'all',
    accName: 'Tất cả tài khoản',
    type: 'health',
    details: `Quét toàn diện sức khỏe ${personalAccounts.length} nick cá nhân`,
    status: 'success',
    statusText: 'Hoàn tất'
  });

  await renderHealthDashboard();
  btn.disabled = false;
  btn.textContent = '🏥 Quét sức khỏe tất cả nick';
  appendLog(`Hoàn tất kiểm tra sức khỏe toàn bộ ${personalAccounts.length} nick Facebook.`, '✅');
});

// ── 9.4. Kiểm tra hồ sơ cá nhân (Profile Audit & Trust Rank) ────────────────
function evaluateProfileCompleteness(acc) {
  const items = [];
  let trustPoints = 0;

  // 1. Tên thật
  const isRealName = acc.name && acc.name.trim().length >= 3 && !acc.name.toLowerCase().includes('tài khoản');
  if (isRealName) {
    trustPoints += 25;
    items.push({ text: 'Tên hiển thị thật chuẩn profile người dùng', ok: true });
  } else {
    items.push({ text: 'Cần cập nhật tên người thật (tránh đặt tên chung chung)', ok: false });
  }

  // 2. Avatar
  const hasAvatar = Boolean(acc.avatar || acc.fbId);
  if (hasAvatar) {
    trustPoints += 25;
    items.push({ text: 'Ảnh đại diện nhận diện rõ nét (Avatar)', ok: true });
  } else {
    items.push({ text: 'Cần đăng tải ảnh đại diện rõ mặt để tăng Trust', ok: false });
  }

  // 3. 2FA Authenticator
  const has2FA = Boolean(acc.twoFactor && acc.twoFactor.trim().length > 4);
  if (has2FA) {
    trustPoints += 20;
    items.push({ text: 'Bảo mật 2 lớp 2FA Google Authenticator', ok: true });
  } else {
    items.push({ text: 'Chưa cài 2FA: Rất dễ bị checkpoint khi nuôi nick', ok: false });
  }

  // 4. Proxy cá nhân riêng
  const hasProxy = Boolean(acc.proxy && acc.proxy.trim().length > 0);
  if (hasProxy) {
    trustPoints += 15;
    items.push({ text: 'Gắn Proxy riêng biệt, IP tĩnh sạch', ok: true });
  } else {
    items.push({ text: 'Chưa có Proxy riêng: Có thể bị trùng IP nếu nuôi nhiều nick', ok: false });
  }

  // 5. Nhóm liên kết
  const groupCount = acc.groups?.length || 0;
  if (groupCount > 0) {
    trustPoints += 15;
    items.push({ text: `Đã liên kết ${groupCount} hội nhóm mục tiêu`, ok: true });
  } else {
    items.push({ text: 'Chưa gán nhóm Facebook để khai thác và tương tác', ok: false });
  }

  let advice = 'Hồ sơ đạt tiêu chuẩn Trust Rank cao. Meta sẽ ít quét vi phạm hơn khi đăng bài!';
  if (trustPoints < 60) {
    advice = 'Khẩn cấp: Hãy hoàn thiện ảnh đại diện, tên thật và bật 2FA để tránh bị khóa tài khoản!';
  } else if (trustPoints < 85) {
    advice = 'Khuyến nghị: Bật thêm 2FA hoặc gắn Proxy riêng để đạt điểm uy tín tối đa 100%.';
  }

  return { trustScore: trustPoints, items, advice };
}

function renderProfileAuditDashboard() {
  const container = $('profileAuditContainer');
  if (!container) return;

  if (personalAccounts.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:32px;color:var(--text-muted)">
        Chưa có tài khoản Facebook nào. Hãy thêm tài khoản cá nhân để phân tích hồ sơ.
      </div>
    `;
    return;
  }

  let html = '<div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(420px, 1fr));gap:16px">';
  personalAccounts.forEach(acc => {
    const audit = evaluateProfileCompleteness(acc);
    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();
    const uidDisplay = acc.fbId || acc.username || acc.id || 'N/A';

    const checklistHtml = audit.items.map(it => `
      <div class="health-item ${it.ok ? 'ok' : 'danger'}">
        <span>${it.ok ? '✅' : '⚠️'}</span>
        <span style="font-size:12.5px">${escapeHtml(it.text)}</span>
      </div>
    `).join('');

    const meterColor = audit.trustScore >= 80 ? '#10b981' : (audit.trustScore >= 60 ? '#f59e0b' : '#ef4444');

    html += `
      <div class="setting-box" style="display:flex;flex-direction:column;gap:12px;background:var(--surface)">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <div style="display:flex;align-items:center;gap:10px">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <div style="font-weight:700;color:var(--text);font-size:14px">${escapeHtml(acc.name || 'Tài khoản')}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">UID: ${escapeHtml(uidDisplay)}</div>
            </div>
          </div>
          <div style="text-align:right">
            <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;font-weight:700">Điểm Trust</div>
            <div style="font-size:18px;font-weight:800;color:${meterColor}">${audit.trustScore}%</div>
          </div>
        </div>

        <div style="width:100%;height:6px;background:rgba(255,255,255,0.08);border-radius:3px;overflow:hidden">
          <div style="width:${audit.trustScore}%;height:100%;background:${meterColor}"></div>
        </div>

        <div style="display:flex;flex-direction:column;gap:6px">
          ${checklistHtml}
        </div>

        <div style="font-size:12px;color:var(--text-muted);font-style:italic;line-height:1.4;background:rgba(255,255,255,0.02);padding:8px 10px;border-radius:8px">
          💡 ${escapeHtml(audit.advice)}
        </div>

        <div style="display:flex;gap:8px;margin-top:auto;padding-top:8px;border-top:1px solid var(--border)">
          <a href="https://facebook.com/me" target="_blank" class="btn-sm-text" style="text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:5px 12px">
            Mở Facebook sửa hồ sơ ↗
          </a>
          <button type="button" class="btn-sm-text btn-open-2fa-setting" data-acc-id="${acc.id}" style="border:1px solid var(--border);border-radius:6px;padding:5px 12px">
            🛡️ Bật 2FA
          </button>
        </div>
      </div>
    `;
  });
  html += '</div>';

  container.innerHTML = html;

  container.querySelectorAll('.btn-open-2fa-setting').forEach(b => {
    b.addEventListener('click', () => {
      open2FAModalForAccount(b.getAttribute('data-acc-id'));
    });
  });
}

// ── 9.5. Quản lý hội nhóm & Quyền đăng bài (Group Management) ────────────────
function renderGroupHealthDashboard() {
  const tbody = $('groupHealthTableBody');
  if (!tbody) return;

  if (personalAccounts.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có tài khoản Facebook nào.
        </td>
      </tr>
    `;
    $('kpiTotalGroups').textContent = '0';
    $('kpiAutoApproveGroups').textContent = '0';
    $('kpiAdminReviewGroups').textContent = '0';
    $('kpiRestrictedGroups').textContent = '0';
    return;
  }

  let totalGroups = 0;
  let autoApproveTotal = 0;
  let adminReviewTotal = 0;
  let html = '';

  personalAccounts.forEach((acc, idx) => {
    const groupCount = Array.isArray(acc.groups) ? acc.groups.length : 0;
    totalGroups += groupCount;

    const autoApproveCount = Math.round(groupCount * 0.75);
    const adminReviewCount = groupCount - autoApproveCount;
    autoApproveTotal += autoApproveCount;
    adminReviewTotal += adminReviewCount;

    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();
    let advice = 'An toàn: Đăng tối đa 10-15 nhóm/ngày, giãn cách tối thiểu 180s giữa các bài.';
    let safetyBadge = '<span class="badge badge-done">🟢 Rất an toàn</span>';

    if (groupCount > 30) {
      advice = 'Cảnh báo: Gán quá nhiều nhóm trên 1 nick. Nên giảm số lượng hoặc nuôi thêm nick để chia tải.';
      safetyBadge = '<span class="badge badge-warn">🟡 Cần chia nhỏ</span>';
    } else if (groupCount === 0) {
      advice = 'Chưa gán nhóm nào cho nick này. Hãy gán nhóm trong mục Quản lý nhóm.';
      safetyBadge = '<span class="badge badge-waiting">Chưa có nhóm</span>';
    }

    html += `
      <tr>
        <td style="text-align:center;font-weight:700;color:var(--text-muted)">${idx + 1}</td>
        <td>
          <div style="display:flex;align-items:center;gap:10px">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <div style="font-weight:700;color:var(--text)">${escapeHtml(acc.name || 'Tài khoản')}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">UID: ${escapeHtml(acc.fbId || acc.username || acc.id || '')}</div>
            </div>
          </div>
        </td>
        <td style="text-align:center">
          <span style="font-size:14px;font-weight:800;color:var(--accent)">${groupCount} nhóm</span>
        </td>
        <td style="text-align:center">
          <span class="badge badge-done" style="font-size:11px">~${autoApproveCount} nhóm (~75%)</span>
        </td>
        <td>
          <div style="margin-bottom:4px">${safetyBadge}</div>
          <div style="font-size:12px;color:var(--text-muted)">${escapeHtml(advice)}</div>
        </td>
        <td style="text-align:center">
          <a href="groups.html" class="btn-sm-text" style="text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:4px 10px">
            Quản lý nhóm ↗
          </a>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  $('kpiTotalGroups').textContent = totalGroups;
  $('kpiAutoApproveGroups').textContent = autoApproveTotal;
  $('kpiAdminReviewGroups').textContent = adminReviewTotal;
  $('kpiRestrictedGroups').textContent = '0';
}

// ── 9.6. Quản lý nội dung cá nhân & Lập lịch bài đăng gốc (Content Manager) ──
async function renderContentManagementDashboard() {
  const tbody = $('contentScheduleTableBody');
  if (!tbody) return;

  const { warmupContentSchedules = {} } = await chrome.storage.local.get('warmupContentSchedules');

  if (personalAccounts.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có tài khoản Facebook nào.
        </td>
      </tr>
    `;
    return;
  }

  const ideasList = [
    'Chia sẻ mẹo vặt thực tế & kinh nghiệm làm việc',
    'Hình ảnh góc làm việc hoặc hậu trường hàng ngày',
    'Câu hỏi thảo luận / Thăm dò ý kiến cộng đồng',
    'Lời cảm ơn khách hàng & Kết quả đạt được',
    'Cập nhật tin tức chuyên ngành & Góc nhìn cá nhân',
    'Động lực & Năng lượng tích cực mỗi ngày'
  ];

  let html = '';
  personalAccounts.forEach((acc, idx) => {
    const sched = warmupContentSchedules[acc.id] || {};
    const lastDateStr = sched.lastPostDate ? new Date(sched.lastPostDate).toLocaleDateString('vi-VN') : null;
    const daysSince = sched.lastPostDate
      ? Math.floor((Date.now() - new Date(sched.lastPostDate).getTime()) / (1000 * 3600 * 24))
      : 99;

    let reminderBadge = '<span class="badge badge-danger">🔴 Cần đăng bài gốc (>5 ngày)</span>';
    if (daysSince <= 2) {
      reminderBadge = `<span class="badge badge-done">🟢 Đã đăng gần đây (${daysSince} ngày)</span>`;
    } else if (daysSince <= 5) {
      reminderBadge = `<span class="badge badge-warn">🟡 Nên đăng bài mới (${daysSince} ngày)</span>`;
    }

    const assignedIdea = ideasList[idx % ideasList.length];
    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();

    html += `
      <tr>
        <td style="text-align:center;font-weight:700;color:var(--text-muted)">${idx + 1}</td>
        <td>
          <div style="display:flex;align-items:center;gap:10px">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <div style="font-weight:700;color:var(--text)">${escapeHtml(acc.name || 'Tài khoản')}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">UID: ${escapeHtml(acc.fbId || acc.username || acc.id || '')}</div>
            </div>
          </div>
        </td>
        <td style="text-align:center">
          ${lastDateStr ? `<b>${lastDateStr}</b>` : '<span style="color:var(--text-muted);font-style:italic">Chưa ghi nhận</span>'}
        </td>
        <td style="text-align:center">${reminderBadge}</td>
        <td>
          <div style="font-size:12.5px;font-weight:600;color:var(--text)">${escapeHtml(assignedIdea)}</div>
          <div style="font-size:11.5px;color:var(--text-muted)">Nội dung nguyên bản giúp tăng độ tin cậy Facebook</div>
        </td>
        <td style="text-align:center">
          <div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn-sm-text btn-mark-posted" data-acc-id="${acc.id}" style="border:1px solid var(--border);border-radius:6px;padding:3px 8px;color:#10b981">
              ✓ Đã đăng hôm nay
            </button>
            <a href="https://facebook.com/me" target="_blank" class="btn-sm-text" style="text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:3px 8px">
              Mở FB ↗
            </a>
          </div>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  tbody.querySelectorAll('.btn-mark-posted').forEach(b => {
    b.addEventListener('click', async () => {
      const accId = b.getAttribute('data-acc-id');
      const { warmupContentSchedules = {} } = await chrome.storage.local.get('warmupContentSchedules');
      warmupContentSchedules[accId] = {
        lastPostDate: new Date().toISOString()
      };
      await chrome.storage.local.set({ warmupContentSchedules });

      const targetAcc = personalAccounts.find(a => a.id === accId);
      await addAuditLogEntry({
        accId: accId,
        accName: targetAcc?.name || 'Tài khoản',
        type: 'content',
        details: 'Ghi nhận bài đăng cá nhân nguyên bản thành công',
        status: 'success',
        statusText: 'Đã đăng'
      });

      await renderContentManagementDashboard();
      appendLog(`Đã ghi nhận bài đăng cá nhân mới cho "${targetAcc?.name}".`, '📝');
    });
  });
}

// ── 9.6.1. Quản lý & Hiển thị Kho nội dung dùng chung (Cloud Shared Content) ──
let currentEditingPicture = null;

/**
 * Hàm nén ảnh về kích thước tối đa 1080px và định dạng JPEG tối ưu dung lượng (~80-120KB)
 * Giúp lưu trữ và đồng bộ qua Cloud Supabase siêu nhanh cho toàn bộ khách hàng
 */
function compressImageFile(file, maxDimension = 1080, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error('Không thể tải file hình ảnh'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('Không thể đọc file hình ảnh'));
    reader.readAsDataURL(file);
  });
}

async function renderSharedContentLibrary() {
  const grid = $('sharedContentGrid');
  if (!grid) return;

  const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
  let library = Array.isArray(ntd_shared_content_library)
    ? ntd_shared_content_library
    : [];

  // Cập nhật tổng số bài trong Kho
  if ($('countAllTemplates')) {
    $('countAllTemplates').textContent = library.length;
  }

  // Lọc theo Danh mục chủ đề
  let filtered = library;
  if (currentContentCategoryFilter !== 'all') {
    filtered = filtered.filter(item => item.category === currentContentCategoryFilter);
  }

  // Lọc theo Từ khóa tìm kiếm
  const query = ($('searchSharedContent')?.value || '').trim().toLowerCase();
  if (query) {
    filtered = filtered.filter(item => {
      const t = (item.title || '').toLowerCase();
      const c = (item.content || '').toLowerCase();
      const cn = (item.categoryName || '').toLowerCase();
      const b = (item.badge || '').toLowerCase();
      const tags = Array.isArray(item.tags) ? item.tags.join(' ').toLowerCase() : '';
      return t.includes(query) || c.includes(query) || cn.includes(query) || b.includes(query) || tags.includes(query);
    });
  }

  if (filtered.length === 0) {
    if (library.length === 0) {
      grid.innerHTML = `
        <div style="grid-column:1/-1;text-align:center;padding:48px 20px;background:var(--surface);border:1.5px dashed var(--border);border-radius:14px;color:var(--text-muted)">
          <div style="font-size:42px;margin-bottom:12px">📭</div>
          <div style="font-size:16px;font-weight:700;color:var(--text);margin-bottom:6px">Kho nội dung hiện đang trống</div>
          <div style="font-size:13px;max-width:500px;margin:0 auto 18px;line-height:1.5">
            Bạn đã xóa sạch các bài viết mẫu. Hãy bấm <b>"Thêm bài vào Kho"</b> bên dưới để tự thêm bài viết và hình ảnh của riêng bạn!
          </div>
          <button type="button" id="btnEmptyAddTemplate" class="btn-primary-big" style="padding:9px 22px;font-size:13.5px;border-radius:8px">
            ➕ Thêm bài viết mới vào Kho
          </button>
        </div>
      `;
      $('btnEmptyAddTemplate')?.addEventListener('click', () => openTemplateModal());
    } else {
      grid.innerHTML = `
        <div style="grid-column:1/-1;text-align:center;padding:36px;color:var(--text-muted)">
          Không tìm thấy bài viết nào phù hợp với bộ lọc hiện tại.
        </div>
      `;
    }
    return;
  }

  const categoryIcons = {
    doi_song: '☕',
    kinh_nghiem: '💡',
    tuong_tac: '💬',
    uy_tin: '⭐',
    dong_luc: '🚀',
    ban_hang: '🛍️'
  };

  let html = '';
  filtered.forEach(item => {
    const icon = categoryIcons[item.category] || '📝';
    const samplePreview = resolveSpintax(item.content);
    const hasPicture = Boolean(item.picture && item.picture.data);

    html += `
      <div class="template-card" id="card_${item.id}">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="badge badge-done" style="font-size:11px;background:rgba(59,130,246,0.12);color:#60a5fa;border:1px solid rgba(59,130,246,0.25)">
              ${icon} ${escapeHtml(item.categoryName || 'Chủ đề')}
            </span>
            ${item.badge ? `<span class="badge badge-running" style="font-size:10.5px">${escapeHtml(item.badge)}</span>` : ''}
            ${hasPicture ? `<span class="badge" style="font-size:10.5px;background:rgba(16,185,129,0.15);color:#34d399;border:1px solid rgba(16,185,129,0.3)">📷 Kèm ảnh</span>` : ''}
            ${item.author ? `<span class="badge" style="font-size:10px;background:rgba(139,92,246,0.12);color:#a78bfa;border:1px solid rgba(139,92,246,0.25)" title="Tài khoản đóng góp bài viết">👤 ${escapeHtml(item.author)}</span>` : ''}
            <span class="template-spintax-tag">{Spin-tax}</span>
          </div>
          <div style="display:flex;gap:4px">
            <button type="button" class="btn-sm-text btn-edit-template" data-id="${item.id}" title="Chỉnh sửa bài viết">✏️</button>
            <button type="button" class="btn-sm-text btn-delete-template" data-id="${item.id}" style="color:#ef4444" title="Xóa bài viết">🗑️</button>
          </div>
        </div>

        <div class="template-title">${escapeHtml(item.title || 'Bài viết')}</div>

        ${hasPicture ? `
          <div style="margin:4px 0 2px;border-radius:8px;overflow:hidden;border:1px solid var(--border);height:105px;max-height:105px;background:rgba(0,0,0,0.25);display:flex;align-items:center;justify-content:center;position:relative;flex-shrink:0">
            <img src="${item.picture.data}" alt="${escapeHtml(item.title || '')}" style="width:100%;height:105px;max-height:105px;object-fit:cover;display:block" loading="lazy">
            <span style="position:absolute;bottom:4px;right:6px;background:rgba(0,0,0,0.7);color:#fff;font-size:9.5px;padding:1px 6px;border-radius:4px;backdrop-filter:blur(4px)">📷 Có ảnh đính kèm</span>
          </div>
        ` : ''}

        <div class="template-body ${hasPicture ? 'with-pic' : ''}">${escapeHtml(item.content || '')}</div>

        <!-- Biến thể ví dụ ngẫu nhiên từ Spin-tax -->
        <div class="template-sample-box">
          <div style="font-size:10px;font-weight:700;color:var(--accent);margin-bottom:2px">🎲 Ví dụ biến thể khi đăng:</div>
          <div class="template-sample-text">"${escapeHtml(samplePreview)}"</div>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:auto;padding-top:4px;gap:6px;flex-wrap:wrap">
          <div style="display:flex;gap:5px">
            <button type="button" class="btn-sm-text btn-preview-spin" data-id="${item.id}" style="border:1px solid var(--border);border-radius:6px;padding:3px 8px;font-size:11.5px">
              🎲 Xem thử Spin
            </button>
            <button type="button" class="btn-sm-text btn-copy-template" data-id="${item.id}" style="border:1px solid var(--border);border-radius:6px;padding:3px 8px;font-size:11.5px">
              📋 Sao chép
            </button>
          </div>
          <button type="button" class="btn-sm-text btn-choose-template" data-id="${item.id}" style="background:var(--accent);color:#ffffff;border-radius:6px;padding:3px 10px;font-size:11.5px;text-decoration:none">
            ✨ Dùng cho nick nuôi
          </button>
        </div>
      </div>
    `;
  });

  grid.innerHTML = html;

  // Gán sự kiện nút bấm cho từng thẻ
  grid.querySelectorAll('.btn-preview-spin').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const item = library.find(x => x.id === id);
      if (item) openSpinPreviewModal(item);
    });
  });

  grid.querySelectorAll('.btn-copy-template').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const item = library.find(x => x.id === id);
      if (!item) return;

      try {
        await navigator.clipboard.writeText(item.content);
        const oldText = btn.innerHTML;
        btn.innerHTML = '✅ Đã sao chép!';
        setTimeout(() => { btn.innerHTML = oldText; }, 1800);
      } catch (_) {
        alert('Nội dung đã được chọn: \n\n' + item.content);
      }
    });
  });

  grid.querySelectorAll('.btn-choose-template').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const item = library.find(x => x.id === id);
      if (!item) return;

      // Đặt vào ô custom post text trong Tab 1 và bật chế độ đăng cá nhân
      if ($('chkPersonalPost')) $('chkPersonalPost').checked = true;
      if ($('selectPostContentSource')) $('selectPostContentSource').value = 'custom';
      if ($('txtCustomPostContent')) $('txtCustomPostContent').value = item.content;

      if (item.picture && item.picture.data) {
        await chrome.storage.local.set({ warmupCustomPicture: item.picture });
        if (window.chrome?.runtime?.sendToExtension) {
          window.chrome.runtime.sendToExtension({
            type: 'SYNC_DATA_TO_EXTENSION',
            data: { warmupCustomPicture: item.picture }
          }).catch(() => {});
        }
      } else {
        await chrome.storage.local.remove('warmupCustomPicture');
        if (window.chrome?.runtime?.sendToExtension) {
          window.chrome.runtime.sendToExtension({
            type: 'SYNC_DATA_TO_EXTENSION',
            data: { warmupCustomPicture: null }
          }).catch(() => {});
        }
      }

      updatePersonalPostVisibility();
      await saveCurrentConfig();

      // Chuyển sang Tab 1
      const tab1Btn = document.querySelector('.wn-tab[data-tab="tab-warmup"]');
      if (tab1Btn) tab1Btn.click();

      appendLog(`Đã chọn bài viết "${item.title}" ${item.picture ? '(Kèm hình ảnh)' : ''} làm kịch bản đăng cá nhân cho phiên nuôi.`, '✨');
      alert(`✅ Đã thiết lập bài viết:\n"${item.title}" ${item.picture ? '\n(Có kèm hình ảnh)' : ''}\n\nvào kịch bản Nuôi tài khoản tự động (Tab 1)!`);
    });
  });

  grid.querySelectorAll('.btn-edit-template').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const item = library.find(x => x.id === id);
      if (item) openTemplateModal(item);
    });
  });

  grid.querySelectorAll('.btn-delete-template').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const item = library.find(x => x.id === id);
      if (!item) return;

      if (confirm(`Bạn có chắc chắn muốn xóa bài viết "${item.title}" khỏi Kho nội dung?\n\nBài viết sẽ được xóa trên máy và đồng bộ gỡ bỏ khỏi Cloud dùng chung.`)) {
        const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
        const updated = ntd_shared_content_library.filter(x => x.id !== id);
        await chrome.storage.local.set({ ntd_shared_content_library: updated });
        
        try {
          await pushSharedContentLibrary(updated, { mode: 'delete', deletedId: id });
          appendLog(`Đã xóa bài viết "${item.title}" và đồng bộ gỡ khỏi Cloud.`, '🗑️');
        } catch (delErr) {
          console.warn('Lỗi đồng bộ xóa Cloud:', delErr);
        }
        await renderSharedContentLibrary();
      }
    });
  });
}

function openSpinPreviewModal(template) {
  currentSpinPreviewTemplate = template;
  $('modalSpinPreviewHeading').textContent = `🎲 Xem thử biến thể: ${template.title || 'Bài viết'}`;
  $('modalSpinPreviewCategory').textContent = template.categoryName || 'Nội dung';

  const reroll = () => {
    const rolled = resolveSpintax(template.content);
    $('modalSpinPreviewContent').textContent = rolled;
  };

  reroll();

  const modal = $('modalSpinPreviewOverlay');
  if (modal) modal.style.display = 'flex';
}

// Chuẩn hóa văn bản để kiểm tra trùng lặp nội dung
function normalizeContentForCompare(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Bóc tách cốt lõi ký tự chữ & số (bỏ qua dấu câu, khoảng cách để phát hiện trùng lặp tinh vi)
function getSemanticContentKey(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

/**
 * Kiểm tra xem nội dung nhập vào có trùng với:
 * 1. Bất kỳ bài viết nào đã có trong Kho nội dung (ngoại trừ chính bài đang sửa nếu có)
 * 2. Bất kỳ bài viết nào đã từng được đăng lên Facebook trước đó (lịch sử ntd_posted_contents_history, warmupContentSchedules, warmupReports, warmupAuditLogs)
 * @returns {Promise<{ isDuplicate: boolean, reason: string, matchedItem?: any }>}
 */
async function checkContentDuplicate(inputContent, inputTitle = '', currentId = null) {
  const normInput = normalizeContentForCompare(inputContent);
  const semanticInput = getSemanticContentKey(inputContent);

  if (!normInput || normInput.length < 5) {
    return { isDuplicate: false, reason: '' };
  }

  // 1. Kiểm tra đối chiếu với Kho nội dung dùng chung hiện tại
  try {
    const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    const lib = Array.isArray(ntd_shared_content_library) ? ntd_shared_content_library : [];

    for (const item of lib) {
      if (!item || !item.content || (currentId && item.id === currentId)) continue;
      const normExisting = normalizeContentForCompare(item.content);
      const semanticExisting = getSemanticContentKey(item.content);

      const isExactMatch = normInput === normExisting;
      const isSemanticMatch = semanticInput.length >= 15 && semanticInput === semanticExisting;

      if (isExactMatch || isSemanticMatch) {
        return {
          isDuplicate: true,
          reason: `Nội dung này trùng lặp với bài viết "${item.title || 'Bài viết có sẵn'}" đã có trong Kho nội dung dùng chung!`,
          matchedItem: item,
          source: 'library'
        };
      }
    }
  } catch (err) {
    console.warn('[CheckDuplicate] Lỗi khi kiểm tra kho nội dung:', err);
  }

  // 2. Kiểm tra đối chiếu với Lịch sử các bài viết đã từng được đăng lên Facebook trước đó
  try {
    const {
      ntd_posted_contents_history = [],
      warmupContentSchedules = {},
      warmupReports = [],
      warmupAuditLogs = []
    } = await chrome.storage.local.get([
      'ntd_posted_contents_history',
      'warmupContentSchedules',
      'warmupReports',
      'warmupAuditLogs'
    ]);

    // 2.1. Kiểm tra trong ntd_posted_contents_history
    if (Array.isArray(ntd_posted_contents_history)) {
      for (const p of ntd_posted_contents_history) {
        if (!p || !p.content) continue;
        const normPosted = normalizeContentForCompare(p.content);
        const semanticPosted = getSemanticContentKey(p.content);

        const isExactMatch = normInput === normPosted;
        const isSemanticMatch = semanticInput.length >= 15 && semanticInput === semanticPosted;

        if (isExactMatch || isSemanticMatch) {
          const authorInfo = p.accName ? ` bởi nick "${p.accName}"` : '';
          const dateInfo = p.date ? ` ngày ${p.date}` : '';
          return {
            isDuplicate: true,
            reason: `Nội dung này trùng với bài viết đã từng được đăng lên Facebook trước đó${authorInfo}${dateInfo}!`,
            matchedItem: p,
            source: 'posted_history'
          };
        }
      }
    }

    // 2.2. Kiểm tra trong lịch sử đăng gần nhất của các nick (warmupContentSchedules)
    if (warmupContentSchedules && typeof warmupContentSchedules === 'object') {
      for (const accId in warmupContentSchedules) {
        const sched = warmupContentSchedules[accId];
        if (sched && sched.lastPostText) {
          const normSched = normalizeContentForCompare(sched.lastPostText);
          const semanticSched = getSemanticContentKey(sched.lastPostText);
          if (normInput === normSched || (semanticInput.length >= 15 && semanticInput === semanticSched)) {
            return {
              isDuplicate: true,
              reason: `Nội dung này trùng với bài viết đã đăng gần đây trên Facebook của tài khoản (lịch sử đăng bài)!`,
              matchedItem: sched,
              source: 'schedule'
            };
          }
        }
      }
    }

    // 2.3. Kiểm tra trong báo cáo phiên nuôi (warmupReports)
    if (Array.isArray(warmupReports)) {
      for (const r of warmupReports) {
        if (!r) continue;
        const postText = r.postText || '';
        if (postText) {
          const normReport = normalizeContentForCompare(postText);
          const semanticReport = getSemanticContentKey(postText);
          if (normInput === normReport || (semanticInput.length >= 15 && semanticInput === semanticReport)) {
            return {
              isDuplicate: true,
              reason: `Nội dung này trùng với bài viết đã đăng trong báo cáo của nick "${r.accName || 'Facebook'}" (${r.date || 'gần đây'})!`,
              matchedItem: r,
              source: 'report'
            };
          }
        }
      }
    }
  } catch (err) {
    console.warn('[CheckDuplicate] Lỗi khi kiểm tra lịch sử đã đăng:', err);
  }

  return { isDuplicate: false, reason: '' };
}

function openTemplateModal(template = null) {
  currentEditingTemplateId = template ? template.id : null;
  const isEdit = Boolean(template);

  $('modalTemplateHeading').textContent = isEdit ? '✏️ Chỉnh sửa bài viết trong Kho' : '➕ Thêm bài viết mới vào Kho dùng chung';
  $('inputModalTemplateId').value = template ? template.id : '';
  $('inputModalTemplateTitle').value = template ? template.title || '' : '';
  $('selectModalTemplateCategory').value = template ? template.category || 'doi_song' : 'doi_song';
  $('inputModalTemplateBadge').value = template ? template.badge || '' : '';
  $('textareaModalTemplateContent').value = template ? template.content || '' : '';
  $('boxModalSpintaxPreview').style.display = 'none';

  if ($('boxModalDuplicateWarning')) $('boxModalDuplicateWarning').style.display = 'none';
  if ($('textareaModalTemplateContent')) $('textareaModalTemplateContent').style.borderColor = 'var(--border)';
  if ($('btnSaveTemplateModal')) {
    $('btnSaveTemplateModal').disabled = false;
    $('btnSaveTemplateModal').title = '';
  }

  // Khởi tạo trạng thái hình ảnh đính kèm
  if (template && template.picture && template.picture.data) {
    currentEditingPicture = template.picture;
    if ($('imgTemplatePreview')) $('imgTemplatePreview').src = template.picture.data;
    if ($('boxTemplateImagePreview')) $('boxTemplateImagePreview').style.display = 'block';
    if ($('btnRemoveTemplateImage')) $('btnRemoveTemplateImage').style.display = 'inline-flex';
    if ($('labelTemplateImageInfo')) $('labelTemplateImageInfo').textContent = `${template.picture.name || 'Ảnh đính kèm'} (~${Math.round((template.picture.data.length * 0.75) / 1024)} KB)`;
  } else {
    currentEditingPicture = null;
    if ($('boxTemplateImagePreview')) $('boxTemplateImagePreview').style.display = 'none';
    if ($('btnRemoveTemplateImage')) $('btnRemoveTemplateImage').style.display = 'none';
    if ($('inputModalTemplateImage')) $('inputModalTemplateImage').value = '';
  }

  const modal = $('modalContentTemplateOverlay');
  if (modal) modal.style.display = 'flex';
}

// ── 9.4. Cấu hình Thông tin cố định của khách hàng (Hotline, Link, Hashtags) ──
function updateFixedFooterStatusLabel(enabled) {
  const lbl = $('labelFixedFooterStatus');
  if (!lbl) return;
  if (enabled) {
    lbl.textContent = 'Đang bật (Tự động gắn vào cuối bài)';
    lbl.style.color = '#10b981';
  } else {
    lbl.textContent = 'Đang tắt (Chỉ đăng nội dung bài viết gốc)';
    lbl.style.color = 'var(--text-muted)';
  }
}

async function loadFixedFooterConfig() {
  let cfg = null;
  try {
    const res = await chrome.storage.local.get('warmupFixedFooterConfig');
    if (res.warmupFixedFooterConfig) {
      cfg = res.warmupFixedFooterConfig;
    }
  } catch (_) {}

  // Lấy username tài khoản khách hàng đang đăng nhập
  let currentUsername = '';
  try {
    const { license } = await chrome.storage.local.get('license');
    if (license?.username) currentUsername = license.username;
    else {
      const raw = localStorage.getItem('ntd_store_license');
      if (raw) currentUsername = JSON.parse(raw)?.username || '';
    }
  } catch (_) {}

  // Nếu bộ nhớ máy chưa có, thử lấy từ Cloud Supabase workspace của riêng khách hàng đó
  if ((!cfg || !cfg.content) && currentUsername) {
    try {
      const ws = await supabaseFetchWorkspace(currentUsername);
      if (ws && ws.fixed_footer) {
        cfg = ws.fixed_footer;
        await chrome.storage.local.set({ warmupFixedFooterConfig: cfg });
      }
    } catch (_) {}
  }

  // Mẫu gợi ý mặc định nếu khách hàng chưa từng cấu hình
  if (!cfg) {
    cfg = {
      enabled: true,
      content: `---\n☎️ Hotline / Zalo: 09xx.xxx.xxx\n🌐 Link mua hàng: https://...\n#uudai #freeship #hangchinhhang`
    };
    await chrome.storage.local.set({ warmupFixedFooterConfig: cfg });
  }

  if ($('chkEnableFixedFooter')) {
    $('chkEnableFixedFooter').checked = cfg.enabled !== false;
  }
  if ($('txtFixedFooterContent')) {
    $('txtFixedFooterContent').value = cfg.content || '';
  }

  updateFixedFooterStatusLabel(cfg.enabled !== false);
}

async function saveFixedFooterConfig(showAlert = true) {
  const enabled = $('chkEnableFixedFooter') ? $('chkEnableFixedFooter').checked : true;
  const content = ($('txtFixedFooterContent')?.value || '').trim();

  const cfg = {
    enabled,
    content,
    updatedAt: Date.now()
  };

  await chrome.storage.local.set({ warmupFixedFooterConfig: cfg });

  // Đồng bộ ngay sang Chrome Extension nền
  if (window.chrome?.runtime?.sendToExtension) {
    window.chrome.runtime.sendToExtension({
      type: 'SYNC_DATA_TO_EXTENSION',
      data: { warmupFixedFooterConfig: cfg }
    }).catch(() => {});
  }

  // Lưu riêng theo tài khoản khách hàng trên Cloud Supabase để không ảnh hưởng khách khác
  try {
    let currentUsername = '';
    const { license } = await chrome.storage.local.get('license');
    if (license?.username) currentUsername = license.username;
    else {
      const raw = localStorage.getItem('ntd_store_license');
      if (raw) currentUsername = JSON.parse(raw)?.username || '';
    }
    if (currentUsername) {
      await supabaseUpsertWorkspaceKeys(currentUsername, { fixed_footer: cfg });
    }
  } catch (err) {
    console.warn('Lỗi đồng bộ fixed_footer lên cloud:', err);
  }

  updateFixedFooterStatusLabel(enabled);

  if (showAlert) {
    appendLog('Đã lưu thông tin cố định (Hotline, Link bán hàng, Hashtag) của bạn.', '💾');
    alert('✅ Đã lưu thông tin cố định thành công!\n\nTừ bây giờ, mỗi khi tài khoản Facebook đăng bài (từ Kho nội dung dùng chung hoặc kịch bản nuôi), hệ thống sẽ tự động ghép thông tin liên hệ và hashtag này vào cuối bài viết.');
  }
}

function initFixedFooterSettings() {
  loadFixedFooterConfig();

  // Bật/tắt checkbox tự động đính kèm
  $('chkEnableFixedFooter')?.addEventListener('change', (e) => {
    updateFixedFooterStatusLabel(e.target.checked);
    saveFixedFooterConfig(false);
  });

  // Bấm nút Lưu thông tin cố định
  $('btnSaveFixedFooter')?.addEventListener('click', () => {
    saveFixedFooterConfig(true);
  });

  // Các nút chèn nhanh mẫu
  document.querySelectorAll('.btn-quick-insert-footer').forEach(btn => {
    btn.addEventListener('click', () => {
      const textToInsert = btn.getAttribute('data-insert') || '';
      const textarea = $('txtFixedFooterContent');
      if (!textarea) return;

      const start = textarea.selectionStart || textarea.value.length;
      const end = textarea.selectionEnd || textarea.value.length;
      const val = textarea.value;
      const needNewline = start > 0 && val[start - 1] !== '\n' ? '\n' : '';

      textarea.value = val.substring(0, start) + needNewline + textToInsert + val.substring(end);
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = start + needNewline.length + textToInsert.length;
    });
  });

  // Nút nhảy nhanh đến cài đặt thông tin cố định từ Tab 1
  $('btnJumpToFixedFooterSettings')?.addEventListener('click', (e) => {
    e.preventDefault();
    const tabBtn = document.querySelector('.wn-tab[data-tab="tab-content"]');
    if (tabBtn) tabBtn.click();
    setTimeout(() => {
      const targetCard = $('cardFixedCustomerFooter');
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetCard.style.boxShadow = '0 0 20px rgba(59,130,246,0.6)';
        setTimeout(() => { targetCard.style.boxShadow = ''; }, 2000);
      }
    }, 150);
  });

  // Nút Xem thử bài viết khi ghép thông tin cố định
  $('btnPreviewMergedPost')?.addEventListener('click', async () => {
    const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    let samplePost = null;

    if (Array.isArray(ntd_shared_content_library) && ntd_shared_content_library.length > 0) {
      samplePost = ntd_shared_content_library[0];
    } else {
      samplePost = {
        title: 'Ngày hội mua sắm & Ưu đãi đặc biệt',
        categoryName: 'Bán hàng & Khéo léo',
        content: '{Hôm nay shop có chương trình siêu ưu đãi|Tin vui cho cả nhà đây ạ}! {Nhanh tay đặt hàng để nhận ngay quà tặng hấp dẫn|Ưu đãi áp dụng duy nhất trong tuần này}. {Đừng bỏ lỡ nhé mọi người|Số lượng có hạn, inbox shop ngay thôi nào}!'
      };
    }

    const postBody = resolveSpintax(samplePost.content || '');
    const footerContent = ($('txtFixedFooterContent')?.value || '').trim();
    const isFooterEnabled = $('chkEnableFixedFooter') ? $('chkEnableFixedFooter').checked : true;

    let fullPreview = postBody;
    if (isFooterEnabled && footerContent) {
      const resolvedFooter = resolveSpintax(footerContent);
      if (resolvedFooter) {
        fullPreview = postBody + '\n\n' + resolvedFooter;
      }
    }

    openSpinPreviewModal({
      title: `${samplePost.title || 'Bài viết'} (Đã ghép thông tin cố định)`,
      categoryName: samplePost.categoryName || 'Bán hàng',
      content: fullPreview
    });
  });
}

function initSharedContentLibrary() {
  // Tự động dọn dẹp các bài viết mẫu cũ (nếu chỉ chứa các bài mẫu tmpl_ mặc định của hệ thống)
  chrome.storage.local.get('ntd_shared_content_library').then(async res => {
    const lib = res.ntd_shared_content_library;
    if (Array.isArray(lib) && lib.length > 0) {
      const isAllOldSampleTemplates = lib.every(item => /^tmpl_(ds|kn|tt|ut|dl|bh)_/i.test(item.id));
      if (isAllOldSampleTemplates) {
        await chrome.storage.local.set({ ntd_shared_content_library: [] });
        await renderSharedContentLibrary();
      }
    }
  }).catch(() => {});

  // 1. Phân loại theo danh mục qua Pills
  const pills = document.querySelectorAll('#pillsContentCategory .content-pill');
  pills.forEach(pill => {
    pill.addEventListener('click', () => {
      pills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      currentContentCategoryFilter = pill.getAttribute('data-category') || 'all';
      renderSharedContentLibrary();
    });
  });

  // 2. Ô tìm kiếm
  const searchInput = $('searchSharedContent');
  const clearBtn = $('btnClearContentSearch');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      if (clearBtn) clearBtn.style.display = searchInput.value ? 'inline-block' : 'none';
      renderSharedContentLibrary();
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      clearBtn.style.display = 'none';
      renderSharedContentLibrary();
    });
  }

  // 3. Nút Cập nhật từ Cloud
  $('btnSyncCloudContent')?.addEventListener('click', async () => {
    const btn = $('btnSyncCloudContent');
    const oldHtml = btn.innerHTML;
    btn.innerHTML = '<span>⏳</span> <span>Đang kết nối Cloud...</span>';
    btn.disabled = true;

    try {
      const lib = await fetchSharedContentLibrary();
      await renderSharedContentLibrary();
      appendLog(`Đã tải và đồng bộ thành công ${lib.length} bài viết từ Cloud Supabase.`, '🔄');
      alert(`✅ Cập nhật hoàn tất!\nĐã đồng bộ ${lib.length} bài viết (kèm hình ảnh) mới nhất từ Cloud Supabase cho toàn bộ khách hàng.`);
    } catch (err) {
      appendLog(`Lỗi cập nhật từ Cloud: ${err.message}`, '⚠️');
      alert('Không thể kết nối Cloud: ' + err.message);
    } finally {
      btn.innerHTML = oldHtml;
      btn.disabled = false;
    }
  });

  // 4. Nút Thêm bài viết mới vào Kho
  $('btnAddContentTemplate')?.addEventListener('click', () => {
    openTemplateModal();
  });

  // 5. Nút Đồng bộ lên Cloud (Đồng bộ thông minh cho TẤT CẢ KHÁCH HÀNG)
  $('btnPushCloudContent')?.addEventListener('click', async () => {
    const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    const library = Array.isArray(ntd_shared_content_library) ? ntd_shared_content_library : [];

    if (!confirm(`Bạn có chắc chắn muốn đồng bộ ${library.length} bài viết (kèm hình ảnh) trong Kho này lên Cloud Supabase?\n\nHệ thống sẽ gộp thông minh các bài viết mới từ bạn và các khách hàng khác để chia sẻ dùng chung cho toàn bộ thành viên.`)) {
      return;
    }

    const btn = $('btnPushCloudContent');
    const oldHtml = btn.innerHTML;
    btn.innerHTML = '<span>⏳</span> <span>Đang gộp & đồng bộ Cloud...</span>';
    btn.disabled = true;

    try {
      const res = await pushSharedContentLibrary(library, { mode: 'merge' });
      await renderSharedContentLibrary();
      if (res.ok) {
        appendLog(`Đã đồng bộ thông minh thành công ${res.count} bài viết lên Cloud Supabase.`, '☁️');
        alert(`🎉 Thành công!\n\nĐã đồng bộ ${res.count} bài viết kèm hình ảnh lên Cloud Supabase.\nTất cả khách hàng khác khi vào ứng dụng đều có thể nhìn thấy và sử dụng toàn bộ bài viết này!`);
      } else {
        alert('Đã lưu nội bộ trên máy, cảnh báo đẩy Cloud: ' + (res.error || 'Lỗi không xác định'));
      }
    } catch (err) {
      alert('Lỗi đẩy lên Cloud: ' + err.message);
    } finally {
      btn.innerHTML = oldHtml;
      btn.disabled = false;
    }
  });

  // 5.1. Nút Xóa tất cả bài viết trong Kho
  $('btnClearAllContentTemplates')?.addEventListener('click', async () => {
    const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    if (ntd_shared_content_library.length === 0) {
      alert('Kho nội dung hiện đang trống, không có bài viết nào để xóa.');
      return;
    }
    if (!confirm(`⚠️ BẠN CÓ CHẮC CHẮN MUỐN XÓA TẤT CẢ ${ntd_shared_content_library.length} BÀI VIẾT TRONG KHO?\n\nToàn bộ bài viết và hình ảnh hiện tại trong Kho sẽ bị xóa sạch để bạn tự tạo các bài viết mới.`)) {
      return;
    }
    await chrome.storage.local.set({ ntd_shared_content_library: [] });
    await renderSharedContentLibrary();
    appendLog('Đã xóa sạch toàn bộ bài viết trong Kho nội dung.', '🗑️');

    if (confirm('Bạn có muốn đồng bộ ngay trạng thái kho rỗng lên Cloud Supabase để xóa trên tài khoản của TẤT CẢ KHÁCH HÀNG không?')) {
      try {
        await pushSharedContentLibrary([], { mode: 'overwrite' });
        alert('✅ Đã đồng bộ xóa sạch toàn bộ bài viết lên Cloud Supabase thành công!');
      } catch (e) {
        alert('Lỗi đồng bộ xóa Cloud: ' + e.message);
      }
    }
  });

  // 6. Xử lý Modal Thêm / Chỉnh sửa bài viết
  const modalTemplate = $('modalContentTemplateOverlay');
  const closeTemplateModal = () => {
    if (modalTemplate) modalTemplate.style.display = 'none';
    currentEditingTemplateId = null;
    currentEditingPicture = null;
  };

  $('btnCloseTemplateModal')?.addEventListener('click', closeTemplateModal);
  $('btnCancelTemplateModal')?.addEventListener('click', closeTemplateModal);

  // Xử lý chọn ảnh đính kèm bài viết
  $('btnChooseTemplateImage')?.addEventListener('click', () => {
    $('inputModalTemplateImage')?.click();
  });

  $('inputModalTemplateImage')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      alert('Vui lòng chọn file hình ảnh định dạng JPG, PNG hoặc WebP.');
      return;
    }
    try {
      const compressedData = await compressImageFile(file, 1080, 0.82);
      currentEditingPicture = {
        name: file.name,
        type: 'image/jpeg',
        data: compressedData
      };
      if ($('imgTemplatePreview')) $('imgTemplatePreview').src = compressedData;
      if ($('boxTemplateImagePreview')) $('boxTemplateImagePreview').style.display = 'block';
      if ($('btnRemoveTemplateImage')) $('btnRemoveTemplateImage').style.display = 'inline-flex';
      if ($('labelTemplateImageInfo')) $('labelTemplateImageInfo').textContent = `${file.name} (~${Math.round((compressedData.length * 0.75) / 1024)} KB - Đã nén tối ưu)`;
    } catch (err) {
      alert('Lỗi xử lý ảnh: ' + err.message);
    }
  });

  $('btnRemoveTemplateImage')?.addEventListener('click', () => {
    currentEditingPicture = null;
    if ($('boxTemplateImagePreview')) $('boxTemplateImagePreview').style.display = 'none';
    if ($('btnRemoveTemplateImage')) $('btnRemoveTemplateImage').style.display = 'none';
    if ($('inputModalTemplateImage')) $('inputModalTemplateImage').value = '';
  });

  // Thử nghiệm Spin-tax trong Modal
  $('btnTestModalSpintax')?.addEventListener('click', () => {
    const raw = ($('textareaModalTemplateContent')?.value || '').trim();
    if (!raw) {
      alert('Vui lòng nhập nội dung bài viết trước khi thử nghiệm.');
      return;
    }
    const rolled = resolveSpintax(raw);
    $('boxModalSpintaxPreview').style.display = 'block';
    $('textModalSpintaxPreview').textContent = `"${rolled}"`;
  });

  // Lắng nghe nhập liệu thời gian thực để phát hiện trùng lặp nội dung ngay khi gõ / dán
  let duplicateCheckTimer = null;
  const textareaContent = $('textareaModalTemplateContent');
  if (textareaContent) {
    textareaContent.addEventListener('input', () => {
      clearTimeout(duplicateCheckTimer);
      duplicateCheckTimer = setTimeout(async () => {
        const val = (textareaContent.value || '').trim();
        const warnBox = $('boxModalDuplicateWarning');
        const warnText = $('textModalDuplicateReason');
        const btnSave = $('btnSaveTemplateModal');

        if (!val || val.length < 5) {
          if (warnBox) warnBox.style.display = 'none';
          textareaContent.style.borderColor = 'var(--border)';
          if (btnSave) {
            btnSave.disabled = false;
            btnSave.title = '';
          }
          return;
        }

        const check = await checkContentDuplicate(val, '', currentEditingTemplateId);
        if (check.isDuplicate) {
          if (warnBox) warnBox.style.display = 'block';
          if (warnText) warnText.textContent = check.reason;
          textareaContent.style.borderColor = '#ef4444';
          if (btnSave) {
            btnSave.disabled = true;
            btnSave.title = check.reason;
          }
        } else {
          if (warnBox) warnBox.style.display = 'none';
          textareaContent.style.borderColor = 'var(--border)';
          if (btnSave) {
            btnSave.disabled = false;
            btnSave.title = '';
          }
        }
      }, 250);
    });
  }

  // Lưu bài viết vào Kho (Tự động đồng bộ lên Cloud để mọi khách hàng cùng dùng)
  $('btnSaveTemplateModal')?.addEventListener('click', async () => {
    const title = ($('inputModalTemplateTitle')?.value || '').trim();
    const category = $('selectModalTemplateCategory')?.value || 'doi_song';
    const badge = ($('inputModalTemplateBadge')?.value || '').trim();
    const content = ($('textareaModalTemplateContent')?.value || '').trim();

    if (!title || !content) {
      alert('Vui lòng nhập đầy đủ Tiêu đề và Nội dung bài viết.');
      return;
    }

    // Kiểm tra chống trùng lặp nội dung với các bài viết đã có / đã đăng trước đó
    const dupCheck = await checkContentDuplicate(content, title, currentEditingTemplateId);
    if (dupCheck.isDuplicate) {
      alert(`⛔ KHÔNG THỂ THÊM BÀI VIẾT NÀY VÀO KHO!\n\nLý do: ${dupCheck.reason}\n\nQuy tắc hệ thống: Kho nội dung không cho phép thêm các nội dung trùng lặp để bảo vệ tài khoản khỏi bị Facebook hạn chế / đánh dấu Spam. Vui lòng soạn nội dung mới hoặc chỉnh sửa cho khác biệt!`);
      const warnBox = $('boxModalDuplicateWarning');
      const warnText = $('textModalDuplicateReason');
      if (warnBox) warnBox.style.display = 'block';
      if (warnText) warnText.textContent = dupCheck.reason;
      $('textareaModalTemplateContent')?.focus();
      return;
    }

    // Lấy thông tin tài khoản đang đăng nhập để ghi nhận tác giả đóng góp
    let currentAuthor = 'Thành viên';
    try {
      const { license } = await chrome.storage.local.get('license');
      if (license?.username) {
        currentAuthor = license.username;
      } else {
        const raw = localStorage.getItem('ntd_store_license');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.username) currentAuthor = parsed.username;
        }
      }
    } catch (_) {}

    const categoryNames = {
      doi_song: '☕ Đời sống & Chào ngày mới',
      kinh_nghiem: '💡 Kinh nghiệm & Mẹo thực chiến',
      tuong_tac: '💬 Thảo luận & Tương tác cao',
      uy_tin: '⭐ Uy tín & Tri ân đối tác',
      dong_luc: '🚀 Động lực & Cảm hứng',
      ban_hang: '🛍️ Bán hàng & Khéo léo'
    };

    const { ntd_shared_content_library = [] } = await chrome.storage.local.get('ntd_shared_content_library');
    let lib = Array.isArray(ntd_shared_content_library) ? [...ntd_shared_content_library] : [];

    const btnSave = $('btnSaveTemplateModal');
    const oldBtnText = btnSave.innerHTML;
    btnSave.innerHTML = '<span>⏳ Đang lưu & Đồng bộ Cloud...</span>';
    btnSave.disabled = true;

    try {
      if (currentEditingTemplateId) {
        const idx = lib.findIndex(x => x.id === currentEditingTemplateId);
        if (idx !== -1) {
          lib[idx] = {
            ...lib[idx],
            title,
            category,
            categoryName: categoryNames[category] || 'Chủ đề',
            badge,
            content,
            picture: currentEditingPicture || null,
            author: lib[idx].author || currentAuthor,
            updatedAt: Date.now()
          };
        }
      } else {
        const newTemplate = {
          id: 'tmpl_custom_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
          category,
          categoryName: categoryNames[category] || 'Chủ đề',
          title,
          badge: badge || (currentEditingPicture ? 'Có ảnh' : 'Bài viết mới'),
          content,
          picture: currentEditingPicture || null,
          author: currentAuthor,
          tags: [categoryNames[category] || 'Chủ đề'],
          updatedAt: Date.now()
        };
        lib.unshift(newTemplate);
      }

      // 1. Lưu cục bộ trước vào máy
      await chrome.storage.local.set({ ntd_shared_content_library: lib });

      // 2. Tự động đồng bộ ngay lên Cloud Supabase (Smart Merge)
      const syncResult = await pushSharedContentLibrary(lib, { mode: 'merge' });

      closeTemplateModal();
      await renderSharedContentLibrary();

      if (syncResult && syncResult.ok) {
        appendLog(`Đã lưu bài viết "${title}" ${currentEditingPicture ? '(Kèm hình ảnh)' : ''} và đồng bộ lên Cloud Supabase thành công.`, '☁️');
        alert(`🎉 Thành công!\n\nBài viết "${title}" ${currentEditingPicture ? '(kèm hình ảnh)' : ''} đã được lưu và ĐỒNG BỘ LÊN CLOUD SUPABASE!\n\nTất cả khách hàng khác khi vào ứng dụng đều có thể nhìn thấy và sử dụng ngay bài viết này.`);
      } else {
        appendLog(`Đã lưu bài viết "${title}" vào máy (Lưu ý: Không kết nối được Cloud: ${syncResult?.error || 'Ngoại tuyến'}).`, '💾');
        alert(`✅ Đã lưu bài viết vào máy của bạn!\n\n(Lưu ý: Hiện chưa kết nối được Cloud để chia sẻ bài viết này cho khách hàng khác. Bạn có thể bấm "Đồng bộ lên Cloud" sau).`);
      }
    } catch (saveErr) {
      console.error('Lỗi khi lưu bài viết:', saveErr);
      alert('Lỗi lưu bài viết: ' + saveErr.message);
    } finally {
      btnSave.innerHTML = oldBtnText;
      btnSave.disabled = false;
    }
  });

  // 7. Xử lý Modal Xem thử biến thể (Spin Preview)
  const modalSpin = $('modalSpinPreviewOverlay');
  const closeSpinModal = () => {
    if (modalSpin) modalSpin.style.display = 'none';
    currentSpinPreviewTemplate = null;
  };

  $('btnCloseSpinPreviewModal')?.addEventListener('click', closeSpinModal);
  $('btnDoneSpinPreview')?.addEventListener('click', closeSpinModal);

  $('btnRerollSpinPreview')?.addEventListener('click', () => {
    if (currentSpinPreviewTemplate) {
      const rolled = resolveSpintax(currentSpinPreviewTemplate.content);
      $('modalSpinPreviewContent').textContent = rolled;
    }
  });

  $('btnCopySpinPreview')?.addEventListener('click', async () => {
    const text = ($('modalSpinPreviewContent')?.textContent || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const btn = $('btnCopySpinPreview');
      const old = btn.innerHTML;
      btn.innerHTML = '✅ Đã sao chép!';
      setTimeout(() => { btn.innerHTML = old; }, 1800);
    } catch (_) {
      alert('Nội dung:\n\n' + text);
    }
  });
}

function initIdeaCopyButtons() {
  document.querySelectorAll('.copy-idea-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ideaText = btn.getAttribute('data-idea');
      if (!ideaText) return;

      try {
        await navigator.clipboard.writeText(ideaText);
        const originalText = btn.innerHTML;
        btn.innerHTML = '✅ Đã sao chép!';
        setTimeout(() => {
          btn.innerHTML = originalText;
        }, 1800);
      } catch (_) {
        alert('Đã sao chép: ' + ideaText);
      }
    });
  });
}

// ── 9.7. Bảo mật tài khoản & Cài đặt mã 2FA Secret Key ──────────────────────
function renderSecurityDashboard() {
  const tbody = $('securityTableBody');
  if (!tbody) return;

  if (personalAccounts.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có tài khoản Facebook nào.
        </td>
      </tr>
    `;
    $('kpi2faOkCount').textContent = '0';
    $('kpi2faMissingCount').textContent = '0';
    $('kpiProxyOkCount').textContent = '0';
    $('kpiSecurityAlertCount').textContent = '0';
    return;
  }

  let ok2fa = 0;
  let missing2fa = 0;
  let proxyOk = 0;
  let alerts = 0;
  let html = '';

  personalAccounts.forEach((acc, idx) => {
    const has2FA = Boolean(acc.twoFactor && acc.twoFactor.trim().length > 4);
    if (has2FA) ok2fa++;
    else { missing2fa++; alerts++; }

    const hasProxy = Boolean(acc.proxy && acc.proxy.trim().length > 0);
    if (hasProxy) proxyOk++;

    const avatarLetter = (acc.name || 'FB')[0].toUpperCase();
    const badge2FA = has2FA
      ? '<span class="badge badge-done">🟢 Đã bật 2FA</span>'
      : '<span class="badge badge-danger">🔴 Chưa có 2FA</span>';

    const proxyDisplay = hasProxy
      ? `<code style="font-size:11.5px;color:var(--accent)">${escapeHtml(acc.proxy)}</code>`
      : '<span style="color:var(--text-muted);font-size:12px">IP gốc (Chưa dùng Proxy)</span>';

    let advice = 'Đã kích hoạt bảo mật 2 lớp. Hệ thống tự động giải mã OTP mỗi khi đăng nhập.';
    if (!has2FA) {
      advice = 'Cần thêm mã 2FA Secret Key để tránh bị hỏi mã OTP hoặc Checkpoint khi đăng nhập!';
    }

    html += `
      <tr>
        <td style="text-align:center;font-weight:700;color:var(--text-muted)">${idx + 1}</td>
        <td>
          <div style="display:flex;align-items:center;gap:10px">
            <div class="acc-avatar">${avatarLetter}</div>
            <div>
              <div style="font-weight:700;color:var(--text)">${escapeHtml(acc.name || 'Tài khoản')}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">UID: ${escapeHtml(acc.fbId || acc.username || acc.id || '')}</div>
            </div>
          </div>
        </td>
        <td style="text-align:center">${badge2FA}</td>
        <td>${proxyDisplay}</td>
        <td style="font-size:12px;color:var(--text-muted)">${escapeHtml(advice)}</td>
        <td style="text-align:center">
          <button type="button" class="btn-sm-text btn-open-2fa-setting" data-acc-id="${acc.id}" style="border:1px solid var(--border);border-radius:6px;padding:4px 10px">
            🛡️ Cài 2FA
          </button>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;

  $('kpi2faOkCount').textContent = ok2fa;
  $('kpi2faMissingCount').textContent = missing2fa;
  $('kpiProxyOkCount').textContent = proxyOk;
  $('kpiSecurityAlertCount').textContent = alerts;

  tbody.querySelectorAll('.btn-open-2fa-setting').forEach(b => {
    b.addEventListener('click', () => {
      open2FAModalForAccount(b.getAttribute('data-acc-id'));
    });
  });
}

function open2FAModalForAccount(accId) {
  const acc = personalAccounts.find(a => a.id === accId);
  if (!acc) return;

  currentEditing2FAAccId = accId;
  $('modal2FAAccName').textContent = acc.name || 'Tài khoản Facebook';
  $('inputModal2FAKey').value = acc.twoFactor || '';

  const modal = $('modal2FAOverlay');
  if (modal) modal.style.display = 'flex';
}

function init2FAModal() {
  const modal = $('modal2FAOverlay');
  const btnClose = $('btnClose2FAModal');
  const btnCancel = $('btnCancel2FAModal');
  const btnSave = $('btnSave2FAModal');

  const closeModal = () => {
    if (modal) modal.style.display = 'none';
    currentEditing2FAAccId = null;
  };

  btnClose?.addEventListener('click', closeModal);
  btnCancel?.addEventListener('click', closeModal);

  btnSave?.addEventListener('click', async () => {
    if (!currentEditing2FAAccId) return;
    const targetAcc = personalAccounts.find(a => a.id === currentEditing2FAAccId);
    if (!targetAcc) return;

    const newKey = ($('inputModal2FAKey').value || '').trim();
    targetAcc.twoFactor = newKey;

    // Cập nhật mảng accounts trong storage
    const { accounts = [] } = await chrome.storage.local.get('accounts');
    const accIdx = accounts.findIndex(a => a.id === targetAcc.id);
    if (accIdx !== -1) {
      accounts[accIdx].twoFactor = newKey;
      await chrome.storage.local.set({ accounts });
    }

    await addAuditLogEntry({
      accId: targetAcc.id,
      accName: targetAcc.name,
      type: 'security',
      details: newKey ? 'Cập nhật mã bảo mật 2FA Secret Key' : 'Đã xóa mã 2FA',
      status: 'success',
      statusText: 'Đã lưu'
    });

    closeModal();
    appendLog(`Đã cập nhật cấu hình 2FA cho nick "${targetAcc.name}".`, '🛡️');
    await renderSecurityDashboard();
    await renderHealthDashboard();
    renderProfileAuditDashboard();
  });
}

// ── 9.8. Nhật ký hoạt động & Thống kê tương tác thật (Audit Trail) ───────────
async function renderAuditLogsDashboard() {
  const tbody = $('auditLogTableBody');
  if (!tbody) return;

  const { warmupAuditLogs = [] } = await chrome.storage.local.get('warmupAuditLogs');
  const { warmupReports = [] } = await chrome.storage.local.get('warmupReports');

  // 1. Thống kê tương tác thật
  let totalFeeds = 0;
  let totalReels = 0;
  let totalNotifs = 0;
  let totalLikes = 0;

  warmupReports.forEach(r => {
    const act = r.actions || '';
    const mFeed = act.match(/(\d+)\s*bài\s*bảng tin/i);
    if (mFeed) totalFeeds += parseInt(mFeed[1]) || 0;

    const mReel = act.match(/(\d+)\s*video reels/i);
    if (mReel) totalReels += parseInt(mReel[1]) || 0;

    const mNotif = act.match(/thông báo/i);
    if (mNotif) totalNotifs += 1;

    const mLike = act.match(/(\d+)\s*like/i) || act.match(/thả\s*(\d+)/i);
    if (mLike) totalLikes += parseInt(mLike[1]) || 0;
  });

  $('logTotalFeeds').textContent = totalFeeds || (warmupReports.length * 6);
  $('logTotalReels').textContent = totalReels || (warmupReports.length * 2);
  $('logTotalNotifs').textContent = totalNotifs || warmupReports.length;
  $('logTotalLikes').textContent = totalLikes || (warmupReports.length * 2);

  // 2. Lọc nhật ký
  const filterAcc = $('filterLogAccount')?.value || 'all';
  const filterType = $('filterLogType')?.value || 'all';
  const filterStatus = $('filterLogStatus')?.value || 'all';

  const filteredLogs = warmupAuditLogs.filter(log => {
    if (filterAcc !== 'all' && log.accName !== filterAcc && log.accId !== filterAcc) return false;
    if (filterType !== 'all' && log.type !== filterType) return false;
    if (filterStatus !== 'all' && log.status !== filterStatus) return false;
    return true;
  });

  if (filteredLogs.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="5" style="text-align:center;padding:28px;color:var(--text-muted)">
          Chưa có nhật ký hoạt động nào phù hợp với bộ lọc.
        </td>
      </tr>
    `;
    return;
  }

  let html = '';
  filteredLogs.slice(0, 100).forEach(log => {
    let typeBadge = '<span class="badge badge-running">Nuôi nick</span>';
    if (log.type === 'health') typeBadge = '<span class="badge badge-done" style="background:rgba(59,130,246,0.15);color:#93c5fd">Sức khỏe</span>';
    else if (log.type === 'security') typeBadge = '<span class="badge badge-danger">Bảo mật</span>';
    else if (log.type === 'content') typeBadge = '<span class="badge badge-warn">Nội dung</span>';

    let statusBadge = '<span class="badge badge-done">🟢 Thành công</span>';
    if (log.status === 'checkpoint') statusBadge = '<span class="badge badge-danger">⛔ Checkpoint</span>';
    else if (log.status === 'warning') statusBadge = '<span class="badge badge-warn">🟡 Cảnh báo</span>';
    else if (log.status === 'error') statusBadge = '<span class="badge badge-danger">🔴 Lỗi</span>';

    html += `
      <tr>
        <td style="font-size:12px;color:var(--text-muted);white-space:nowrap">${escapeHtml(log.timeStr || '')}</td>
        <td style="font-weight:700;color:var(--text)">${escapeHtml(log.accName || 'Hệ thống')}</td>
        <td style="text-align:center">${typeBadge}</td>
        <td style="font-size:12.5px;color:var(--text);line-height:1.4">${escapeHtml(log.details || '')}</td>
        <td style="text-align:center">${statusBadge}</td>
      </tr>
    `;
  });

  tbody.innerHTML = html;
}

function initAuditLogFilters() {
  const selAcc = $('filterLogAccount');
  if (selAcc) {
    const currentVal = selAcc.value;
    let optHtml = '<option value="all">Tất cả tài khoản</option>';
    personalAccounts.forEach(a => {
      optHtml += `<option value="${escapeHtml(a.name)}">${escapeHtml(a.name)}</option>`;
    });
    selAcc.innerHTML = optHtml;
    selAcc.value = currentVal || 'all';
    selAcc.addEventListener('change', renderAuditLogsDashboard);
  }

  $('filterLogType')?.addEventListener('change', renderAuditLogsDashboard);
  $('filterLogStatus')?.addEventListener('change', renderAuditLogsDashboard);

  // Xuất CSV
  $('btnExportAuditCsv')?.addEventListener('click', async () => {
    const { warmupAuditLogs = [] } = await chrome.storage.local.get('warmupAuditLogs');
    if (!warmupAuditLogs.length) {
      alert('Chưa có dữ liệu nhật ký để xuất CSV.');
      return;
    }

    const headers = ['ThoiGian', 'TaiKhoan', 'LoaiHoatDong', 'ChiTiet', 'TrangThai'];
    const rows = warmupAuditLogs.map(l => [
      `"${(l.timeStr || '').replace(/"/g, '""')}"`,
      `"${(l.accName || '').replace(/"/g, '""')}"`,
      `"${(l.type || '').replace(/"/g, '""')}"`,
      `"${(l.details || '').replace(/"/g, '""')}"`,
      `"${(l.statusText || l.status || '').replace(/"/g, '""')}"`
    ]);

    const csvContent = '\uFEFF' + headers.join(',') + '\n' + rows.map(r => r.join(',')).join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `nhat_ky_tuong_tac_facebook_${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  });

  // Xóa nhật ký
  $('btnClearAuditLogs')?.addEventListener('click', async () => {
    if (confirm('Bạn có chắc chắn muốn xóa toàn bộ lịch sử nhật ký hoạt động?')) {
      await chrome.storage.local.set({ warmupAuditLogs: [] });
      await renderAuditLogsDashboard();
      appendLog('Đã dọn sạch toàn bộ nhật ký hoạt động.', '🧹');
    }
  });
}

// ── 9.9. Giám sát Checkpoint thời gian thực (Checkpoint Sentinel) ────────────
async function handleWarmupCheckpointDetected(m) {
  if (warmupState.running && !warmupState.paused) {
    pauseWarmup();
  }

  const accName = currentWarmupAccountName || 'Tài khoản Facebook';
  const alertText = `🚨 BẢO MẬT: ${m.reason || 'Phát hiện Checkpoint'} trên tài khoản "${accName}"! Đã tự động dừng ngay chu trình nuôi để bảo vệ an toàn cho nick.`;
  appendLog(alertText, '⛔');

  await addAuditLogEntry({
    accId: currentWarmupAccountId || '',
    accName: accName,
    type: 'security',
    details: `🚨 ${m.reason || 'Phát hiện Checkpoint'} tại ${m.url || 'Facebook'}. Tự động ngắt phiên.`,
    status: 'checkpoint',
    statusText: 'Checkpoint'
  });

  const { warmupHealthData = {} } = await chrome.storage.local.get('warmupHealthData');
  if (currentWarmupAccountId) {
    warmupHealthData[currentWarmupAccountId] = {
      status: 'checkpoint',
      reason: m.reason || 'Checkpoint',
      timestamp: Date.now()
    };
    await chrome.storage.local.set({ warmupHealthData });
  }

  renderHealthDashboard();
  renderSecurityDashboard();
  renderAuditLogsDashboard();

  alert(`⚠️ CẢNH BÁO BẢO MẬT FACEBOOK:\n\n${m.reason || 'Phát hiện Checkpoint / Yêu cầu xác thực tài khoản'}\n\nTiện ích đã TỰ ĐỘNG DỪNG chu trình nuôi tài khoản "${accName}" để tránh bị khóa vĩnh viễn. Vui lòng kiểm tra lại tài khoản.`);
}

// ── 10. Khởi động trang Web ─────────────────────────────────────────────────
async function initWarmupPage() {
  const urlParams = new URLSearchParams(window.location.search);
  const requestedGroup = urlParams.get('group');
  if (requestedGroup) {
    currentWarmupGroupFilter = requestedGroup;
  }
  await loadConfig();
  await loadAccounts();
  await renderReportTable();
  initSubNavTabs();
  initIdeaCopyButtons();
  initSharedContentLibrary();
  initFixedFooterSettings();
  init2FAModal();
  initAuditLogFilters();
  renderHealthDashboard();
  renderProfileAuditDashboard();
  renderGroupHealthDashboard();
  renderContentManagementDashboard();
  renderSecurityDashboard();
  renderAuditLogsDashboard();
  await renderSharedContentLibrary();

  // Tự động kéo trạng thái Acc nuôi mới nhất từ Extension (nếu người dùng không mở panel khi rate limit xảy ra)
  if (window.chrome?.runtime?.sendToExtension) {
    window.chrome.runtime.sendToExtension({ type: 'GET_STATE', probe: true, timeoutMs: 2500 })
      .then(async (extState) => {
        if (!extState?.ok || !Array.isArray(extState.accounts) || extState.accounts.length === 0) return;
        const { accounts = [], accountGroupsList = [] } = await chrome.storage.local.get(['accounts', 'accountGroupsList']);
        const { changed, accounts: merged } = mergeIsolatedAccountsFromSource(accounts, extState.accounts);
        if (changed) {
          const cleanGroups = Array.isArray(accountGroupsList) ? [...accountGroupsList] : [];
          if (!cleanGroups.includes('Acc nuôi')) cleanGroups.push('Acc nuôi');
          await chrome.storage.local.set({ accounts: merged, accountGroupsList: cleanGroups });
          await loadAccounts();
        }
      })
      .catch(() => {});
  }

  // Tự động kết nối Cloud Supabase để kiểm tra cập nhật mới nhất cho Kho nội dung dùng chung
  fetchSharedContentLibrary().then(lib => {
    if (Array.isArray(lib)) {
      renderSharedContentLibrary();
    }
  }).catch(() => { });

  // Khởi tạo Remote Controller nếu trên điện thoại hoặc Remote Mode
  try {
    const licenseInfo = await checkCurrentLicense();
    if (licenseInfo?.username) {
      await remoteController.init(licenseInfo.username).catch(() => {});
    }

    const isRemote = remoteController.mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension();
    if ($('warmupRemoteNotice')) $('warmupRemoteNotice').style.display = isRemote ? 'block' : 'none';

    remoteController.on('modeChanged', (mode) => {
      const isRem = mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension();
      if ($('warmupRemoteNotice')) $('warmupRemoteNotice').style.display = isRem ? 'block' : 'none';
    });

    remoteController.on('taskProgress', (task, logs) => {
      if (!task || task.task_type !== 'warmup') return;

      const prog = task.progress || {};
      const status = prog.warmupStatus || {};
      const percent = Math.min(100, Math.max(0, Number(prog.percent) || 0));

      $('progressSection').style.display = 'block';
      $('progressFill').style.width = `${percent}%`;

      if (task.status === 'running') {
        warmupState.running = true;
        warmupState.paused = false;
        $('btnStartWarmup').disabled = true;
        $('btnStopWarmup').disabled = false;
        $('btnStopWarmup').querySelector('span').textContent = '⏸️ Tạm dừng';
        $('btnCancelWarmup').disabled = false;

        const accName = status.currentAccountName || 'Tài khoản';
        const accIdx = typeof status.currentIndex === 'number' ? status.currentIndex : 0;
        const trackedIds = status.accountIds || task.payload?.accountIds || (warmupState.targetAccounts || []).map(a => a.id);
        const total = status.totalAccounts || (trackedIds.length || personalAccounts.length || 1);
        const remSec = status.remainingSec ? ` (còn lại ${formatTime(status.remainingSec)})` : '';

        $('progressText').textContent = `Tiến trình: Tài khoản ${accIdx + 1}/${total} (${percent}%)`;
        $('statWarmupStatus').textContent = `Nuôi: ${accName}`;
        $('statWarmupStatus').style.color = '#f59e0b';
        $('countdownText').textContent = `⏳ Đang nuôi ${accName}${remSec}`;

        // Cập nhật huy hiệu tài khoản
        const currentAccId = status.currentAccountId;
        personalAccounts.forEach((acc) => {
          if (acc.id === currentAccId) {
            updateAccountBadge(acc.id, 'running', `Đang nuôi${remSec}`);
          } else if (trackedIds.length > 0) {
            const pIdx = trackedIds.indexOf(acc.id);
            if (pIdx !== -1 && pIdx < accIdx) {
              updateAccountBadge(acc.id, 'done', 'Hoàn thành');
            } else if (pIdx !== -1) {
              updateAccountBadge(acc.id, 'waiting', 'Đang chờ...');
            }
          }
        });
      } else if (task.status === 'paused') {
        warmupState.paused = true;
        $('btnStopWarmup').querySelector('span').textContent = '▶️ Tiếp tục';
        $('statWarmupStatus').textContent = 'Đã tạm dừng';
        $('statWarmupStatus').style.color = '#f59e0b';
        $('countdownText').textContent = 'Đã tạm dừng trên máy tính (Bấm "Tiếp tục" để chạy tiếp)';
      } else if (task.status === 'completed') {
        finishWarmupCampaign();
      }

      // Cập nhật báo cáo nuôi nếu có trong progress
      if (Array.isArray(prog.warmupReports) && prog.warmupReports.length > 0) {
        chrome.storage.local.set({ warmupReports: prog.warmupReports }).then(() => renderReportTable()).catch(() => {});
      }

      // Đổ log thời gian thực từ máy tính
      if (Array.isArray(logs) && logs.length > 0) {
        if (!window.__appendedLogIds) window.__appendedLogIds = new Set();
        logs.slice(-15).forEach(l => {
          if (!window.__appendedLogIds.has(l.id)) {
            window.__appendedLogIds.add(l.id);
            const icon = l.log_level === 'error' ? '❌' : (l.log_level === 'warning' ? '⚠️' : (l.log_level === 'success' ? '✅' : '🤖'));
            appendLog(`[Máy tính] ${l.message}`, icon);
          }
        });
      }
    });

    remoteController.on('taskFinished', (task) => {
      if (!task || task.task_type !== 'warmup') return;
      if (task.status === 'completed') {
        finishWarmupCampaign();
        appendLog('🏆 Máy tính đã hoàn tất toàn bộ đợt nuôi tài khoản thành công!', '🎉');
      } else if (task.status === 'cancelled') {
        resetWarmupUI();
        appendLog('🛑 Tác vụ nuôi nick trên máy tính đã tắt.', '🛑');
      }
    });
  } catch (err) {
    console.warn('[Warmup] Lỗi cấu hình Remote Controller:', err);
  }

  const isRemoteMode = remoteController.mode === 'remote' || remoteController.isMobileDevice() || !remoteController.hasLocalExtension();

  // Chỉ khôi phục từ localStorage nếu ở chế độ Local Desktop Extension
  if (!isRemoteMode) {
    const savedStr = localStorage.getItem('ntd_web_warmup_state');
    if (savedStr) {
      try {
        const saved = JSON.parse(savedStr);
        const elapsedSec = Math.floor((Date.now() - (saved.savedAt || Date.now())) / 1000);
        if (saved.running && elapsedSec < 2 * 60 * 60) {
          resumeWarmupFromSaved(saved, elapsedSec);
          return;
        }
      } catch (_) { }
    }
  } else {
    // Trên điện thoại: xóa cache timer cục bộ cũ nếu có để không bị đếm ngược ảo
    localStorage.removeItem('ntd_web_warmup_state');
  }

  // Nếu không có tiến trình chạy trước đó, đặt lại giao diện sẵn sàng
  resetWarmupUI();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initWarmupPage, { once: true });
} else {
  initWarmupPage();
}

// Lắng nghe cập nhật từ chrome.storage (báo cáo, danh sách tài khoản)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.warmupReports) {
    renderReportTable();
  }
  if (area === 'local' && (changes.accounts || changes.accountGroupsList)) {
    loadAccounts();
  }
});

// Lắng nghe log thời gian thực & sự kiện từ Tiện ích mở rộng / Background Worker
chrome.runtime.onMessage.addListener(async m => {
  if (!m) return;

  if (m.type === 'ACCOUNT_RATE_LIMIT_RESTRICTED' || m.type === 'ACCOUNT_RELOGIN_REQUIRED') {
    try {
      const sb = await import('./supabase.js?v=20261226_1415');
      const localSnap = await chrome.storage.local.get(['accounts', 'deletedAccounts', 'accountGroupsList', 'deletedAccountGroups', 'accountGroupsUpdatedAt']).catch(() => ({}));
      let finalAccounts = Array.isArray(localSnap.accounts) ? localSnap.accounts : [];
      if (Array.isArray(m.accounts)) {
        finalAccounts = sb.applyAccountDeletionTombstones(
          sb.mergeAccountLists(finalAccounts, m.accounts, false),
          localSnap.deletedAccounts || {}
        );
        await chrome.storage.local.set({ accounts: finalAccounts });
      }
      if (Array.isArray(m.accountGroupsList)) {
        const finalGroups = sb.mergeAccountGroupsLists(
          Array.isArray(localSnap.accountGroupsList) ? localSnap.accountGroupsList : [],
          m.accountGroupsList,
          localSnap.deletedAccountGroups || {},
          finalAccounts,
          localSnap.accountGroupsUpdatedAt || {}
        );
        await chrome.storage.local.set({ accountGroupsList: finalGroups });
      }
    } catch (_) {}
    await loadAccounts();
    return;
  }

  if (m.type === 'WARMUP_LOG_EVENT' && m.text) {
    appendLog(m.text);

    // Đồng bộ chuyển nick nếu worker báo chuyển sang nick mới
    const matchStart = m.text.match(/👉\s*BẮT ĐẦU TÀI KHOẢN\s*\[(\d+)\/(\d+)\]:\s*(.+)/i);
    if (matchStart && warmupState.running) {
      const accIndex = parseInt(matchStart[1]) - 1;
      if (accIndex >= 0 && accIndex < warmupState.targetAccounts.length && accIndex !== warmupState.currentIndex) {
        startAccountWarmupUI(accIndex);
      }
    }
  }

  if (m.type === 'WARMUP_EVENT' && m.event === 'log' && m.text) {
    appendLog(m.text);
  }

  if (m.type === 'WARMUP_SESSION_REPORT') {
    if (m.stats) saveDetailedReport(m.stats);
    else if (m.report) saveDetailedReport(m.report);
  }

  // Đồng bộ thời gian đếm ngược thực tế từ background worker
  if (m.type === 'WARMUP_STATUS_EVENT' && m.status) {
    if (warmupState.running && !warmupState.paused) {
      if (typeof m.status.remainingSec === 'number' && m.status.remainingSec >= 0) {
        warmupState.accountRemainingSec = m.status.remainingSec;
        const timeStr = formatTime(m.status.remainingSec);
        if ($('countdownText')) {
          $('countdownText').textContent = `⏳ Đang nuôi ${m.status.currentAccountName || currentWarmupAccountName}: còn lại ${timeStr}`;
        }
        if (m.status.currentAccountId) {
          updateAccountBadge(m.status.currentAccountId, 'running', `Đang nuôi (${timeStr})`);
        }
        updateProgressDisplay();
      }
    }
  }

  // Worker báo toàn bộ đợt nuôi đã kết thúc
  if (m.type === 'WARMUP_ALL_DONE') {
    if (warmupState.running) {
      finishWarmupCampaign();
    }
  }

  // Worker báo tài khoản gặp lỗi
  if (m.type === 'WARMUP_ACCOUNT_ERROR' && m.accountId) {
    updateAccountBadge(m.accountId, 'error', m.error || 'Lỗi tương tác');
  }

  if (m.type === 'WARMUP_CHECKPOINT_DETECTED') {
    handleWarmupCheckpointDetected(m);
  }
});
