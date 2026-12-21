import { checkCurrentLicense } from './license.js?v=20261218_1635';
import { normalizeUserRole, canRoleAccessPage } from './workspace_nav.js?v=20261221_1110';
import { downloadXlsx } from './maps_export.js';
import {
  clearDeadZaloConflict,
  checkDuplicateZaloPhones,
  checkDuplicateZaloSimPhones,
  createZaloAccounts,
  createZaloSim,
  DEFAULT_WORK_GROUPS,
  deleteZaloAccounts,
  deleteZaloSims,
  formatDateVN,
  getChotcareShortLabel,
  getDaysSinceDateVN,
  getOwnerWorkGroups,
  getStatusOptionsForMode,
  getTodayVN,
  getWorkGroupDisplayName,
  loadZaloState,
  LOCKED_ALERT_DAYS,
  normalizeVietnameseText,
  normalizeZaloPhone,
  parseChotcareText,
  parseFlexibleDate,
  parseSpreadsheetFile,
  parseWorkGroupText,
  resetZaloDemoData,
  saveZaloEmployeeGroups,
  updateZaloAccounts,
  updateZaloSim,
  ZALO_TABLES_SCHEMA_SQL
} from './zalo_supabase.js';

const root = document.getElementById('zaloAppRoot');
const modalRoot = document.getElementById('zaloModalRoot');
const popoverRoot = document.getElementById('zaloPopoverRoot');
const toastRoot = document.getElementById('zaloToastRoot');

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const state = {
  tab: 'live', // 'live' | 'dead' | 'sim' | 'mgmt'
  backendMode: 'demo',
  actor: '',
  isAdmin: false,
  demoActorOverride: '',
  accounts: [],
  simCards: [],
  employeeGroups: [],
  owners: [],
  filters: {
    search: '',
    owner: 'all',
    workGroup: 'all',
    chotcare: 'all',
    createdFrom: '',
    createdTo: '',
    lockedFrom: '',
    lockedTo: '',
    onlyThirtyDays: false
  },
  simFilters: {
    search: '',
    owner: 'all',
    simType: 'all'
  },
  mgmt: {
    owner: 'all',
    period: 'all', // 'all' | 'today' | '7d' | '30d'
    sortBy: 'total',
    search: '',
    expandedOwner: null
  },
  sortAsc: false,
  showAllPass: false,
  revealedIds: new Set(),
  selectedIds: new Set(),
  selectedSimIds: new Set(),
  dismissedThirtyBanner: false,
  activePopoverAccId: null
};

let toastTimer = null;
function showToast(text, type = 'success') {
  if (!toastRoot) return;
  toastRoot.innerHTML = `<div class="zalo-toast ${type}">${esc(text)}</div>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastRoot.innerHTML = ''; }, 4200);
}

function isLocalhost() {
  const h = window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1';
}

async function resolveSessionUser() {
  let lic = null;
  try {
    lic = JSON.parse(localStorage.getItem('ntd_store_license') || 'null');
  } catch (_) {}
  if (!lic) {
    try { lic = await checkCurrentLicense(false); } catch (_) {}
  }

  if (state.demoActorOverride && isLocalhost()) {
    const u = state.demoActorOverride.toLowerCase();
    const isAdminDemo = ['admin', 'admin_test', 'dng_duynt121', 'dng_rinnd2', 'dng_phucvhd'].includes(u) || u.startsWith('nguyentrucduy');
    return { username: u, isAdmin: isAdminDemo };
  }

  if (!lic || !lic.username) {
    if (isLocalhost()) {
      return { username: 'dng_duynt121', isAdmin: true, demoGuest: true };
    }
    window.location.href = chrome.runtime?.getURL ? chrome.runtime.getURL('activate.html') : 'activate.html';
    return null;
  }

  // Kiểm tra hạn sử dụng nếu có
  if (lic.expiry && new Date(lic.expiry) < new Date()) {
    window.location.replace(chrome.runtime?.getURL ? chrome.runtime.getURL('activate.html') : 'activate.html');
    return null;
  }

  // Kiểm tra phân quyền trang Zalo (chặn vai trò Thực tập sinh / intern)
  const resolvedRole = normalizeUserRole(lic.role, lic.username);
  if (!canRoleAccessPage(resolvedRole, 'zalo')) {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.style.display = 'none';
    }
    window.location.replace(chrome.runtime?.getURL ? chrome.runtime.getURL('panel.html') : 'panel.html');
    return null;
  }

  const u = String(lic.username).trim().toLowerCase();
  const isAdmin = resolvedRole === 'admin'
    || ['dng_duynt121', 'dng_rinnd2', 'dng_phucvhd'].includes(u);
  return { username: u, isAdmin };
}

async function refreshData() {
  const user = await resolveSessionUser();
  if (!user) return;
  state.actor = user.username;
  state.isAdmin = user.isAdmin;
  if (!state.isAdmin && state.tab === 'mgmt') state.tab = 'live';

  const res = await loadZaloState(state.actor, state.isAdmin);
  state.backendMode = res.backendMode;
  state.accounts = res.accounts || [];
  state.simCards = res.simCards || [];
  state.employeeGroups = res.employeeGroups || [];
  state.owners = res.owners || [];
  render();
}

function getFilteredAccounts(mode) {
  const todayVN = getTodayVN();
  const f = state.filters;
  const q = normalizeVietnameseText(f.search);

  let list = state.accounts.filter(a => a.account_status === mode);
  if (state.sortAsc) {
    list = [...list].sort((a, b) => String(a.created_date).localeCompare(String(b.created_date)) || Number(a.id) - Number(b.id));
  } else {
    list = [...list].sort((a, b) => String(b.created_date).localeCompare(String(a.created_date)) || Number(b.id) - Number(a.id));
  }

  return list.filter(acc => {
    if (state.isAdmin && f.owner !== 'all' && String(acc.owner_username || '').toLowerCase() !== f.owner) return false;
    if (mode === 'live' && f.workGroup !== 'all') {
      if (f.workGroup === 'unassigned') {
        if (acc.work_group) return false;
      } else if (acc.work_group !== f.workGroup) {
        return false;
      }
    }
    if (f.chotcare !== 'all' && acc.chotcare_status !== f.chotcare) return false;
    if (f.createdFrom && (acc.created_date || '') < f.createdFrom) return false;
    if (f.createdTo && (acc.created_date || '') > f.createdTo) return false;

    if (mode === 'dead') {
      if (f.lockedFrom && (!acc.locked_date || acc.locked_date < f.lockedFrom)) return false;
      if (f.lockedTo && (!acc.locked_date || acc.locked_date > f.lockedTo)) return false;
      if (f.onlyThirtyDays) {
        const d = getDaysSinceDateVN(acc.locked_date, todayVN);
        if (d === null || d < LOCKED_ALERT_DAYS) return false;
      }
    }

    if (q) {
      const ownerGroups = getOwnerWorkGroups(acc.owner_username, state.employeeGroups);
      const grpLabel = acc.work_group ? getWorkGroupDisplayName(acc.work_group, ownerGroups) : '';
      const hay = normalizeVietnameseText([
        acc.zalo_name,
        acc.phone,
        acc.cccd_verifier,
        acc.device,
        acc.note,
        acc.owner_username,
        grpLabel
      ].join(' '));
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function getWorkGroupCounts(mode) {
  const base = state.accounts.filter(a => {
    if (a.account_status !== mode) return false;
    if (state.isAdmin && state.filters.owner !== 'all' && String(a.owner_username || '').toLowerCase() !== state.filters.owner) return false;
    return true;
  });
  const targetOwner = state.isAdmin && state.filters.owner !== 'all' ? state.filters.owner : state.actor;
  const ownerGroups = getOwnerWorkGroups(targetOwner, state.employeeGroups);
  const counts = new Map();
  let unassigned = 0;
  base.forEach(a => {
    if (!a.work_group) unassigned++;
    else counts.set(a.work_group, (counts.get(a.work_group) || 0) + 1);
  });
  return { total: base.length, ownerGroups, counts, unassigned };
}

function renderTopHeader() {
  const liveCount = state.accounts.filter(a => a.account_status === 'live').length;
  const deadCount = state.accounts.filter(a => a.account_status === 'dead').length;
  const simCount = state.simCards.length;

  const ownerChoices = Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort();

  const banner = state.backendMode === 'demo'
    ? `
      <div class="zalo-demo-banner">
        <div>
          <strong>🧪 Chế độ Demo Local (Dữ liệu thật từ Zalo Hub):</strong>
          Hiển thị ${liveCount} Acc sống, ${deadCount} Acc chết, ${simCount} Sim Trắng. Mọi chỉnh sửa chỉ lưu tạm trên máy, chưa đẩy lên GitHub/Vercel chính thức.
        </div>
        <div class="zalo-demo-controls">
          <label style="font-size:12px;font-weight:700">Xem thử vai trò:
            <select id="demoRoleSelect" class="zalo-select">
              ${ownerChoices.map(u => {
                const isAdm = ['admin', 'admin_test', 'dng_duynt121', 'dng_rinnd2', 'dng_phucvhd'].includes(u);
                return `<option value="${esc(u)}" ${state.actor === u ? 'selected' : ''}>${esc(u)} (${isAdm ? 'Admin' : 'Member'})</option>`;
              }).join('')}
            </select>
          </label>
          <button type="button" class="zbtn sm" id="btnResetDemo">↻ Reset Demo</button>
        </div>
      </div>
    `
    : `
      <div class="zalo-demo-banner live-db">
        <div>
          <strong>☁️ Đã hợp nhất Database chính (NTD Agency):</strong>
          Đang đồng bộ trực tiếp bảng <code>zalo_accounts</code>, <code>zalo_sim_cards</code> theo phiên đăng nhập <strong>${esc(state.actor)}</strong> (${state.isAdmin ? 'Admin' : 'Thành viên'}).
        </div>
      </div>
    `;

  return `
    ${banner}
    <div class="zalo-topbar">
      <div class="zalo-brand">
        <div class="zalo-brand-icon">ZL</div>
        <div>
          <h1>Quản lý Zalo &amp; Sim Trắng</h1>
          <p>Hợp nhất quản lý Acc sống, Acc chết, Sim Trắng &amp; Thống kê hiệu suất Chotcare</p>
        </div>
      </div>
      <div class="zalo-tabs">
        <button type="button" class="zalo-tab-btn tab-live ${state.tab === 'live' ? 'active' : ''}" data-tab="live">
          ✅ Acc sống <span class="zalo-count-pill">${liveCount}</span>
        </button>
        <button type="button" class="zalo-tab-btn tab-dead ${state.tab === 'dead' ? 'active' : ''}" data-tab="dead">
          💀 Acc chết <span class="zalo-count-pill">${deadCount}</span>
        </button>
        <button type="button" class="zalo-tab-btn tab-sim ${state.tab === 'sim' ? 'active' : ''}" data-tab="sim">
          💳 Sim Trắng <span class="zalo-count-pill">${simCount}</span>
        </button>
        ${state.isAdmin ? `
          <button type="button" class="zalo-tab-btn ${state.tab === 'mgmt' ? 'active' : ''}" data-tab="mgmt">
            📊 Dashboard quản lý
          </button>
        ` : ''}
        <button type="button" class="zalo-tab-btn" id="btnOpenChotcareNotify" style="border-color:rgba(249,115,22,0.45);color:#fb923c" title="Mở trang Thông báo Chotcare (tự động quét tin chưa đọc)">
          🔔 Thông báo Chotcare
        </button>
      </div>
    </div>
  `;
}

function renderAccountsTab(mode) {
  const isDead = mode === 'dead';
  const todayVN = getTodayVN();
  const filtered = getFilteredAccounts(mode);
  const wgInfo = !isDead ? getWorkGroupCounts('live') : null;
  const f = state.filters;

  const todayCount = isDead
    ? filtered.filter(a => a.locked_date === todayVN).length
    : filtered.filter(a => a.created_date === todayVN).length;

  const uploaded = filtered.filter(a => a.chotcare_status === 'uploaded').length;
  const nurturing = filtered.filter(a => a.chotcare_status === 'nurturing').length;
  const sop = filtered.filter(a => a.chotcare_status === 'sop').length;
  const verifying = filtered.filter(a => a.chotcare_status === 'verifying').length;
  const ranDie = filtered.filter(a => a.chotcare_status === 'ran_die').length;
  const unrunDie = filtered.filter(a => a.chotcare_status === 'unrun_die').length;
  const thirtyDayAll = isDead ? state.accounts.filter(a => a.account_status === 'dead' && (getDaysSinceDateVN(a.locked_date, todayVN) ?? -1) >= LOCKED_ALERT_DAYS) : [];
  const thirtyDayFiltered = isDead ? filtered.filter(a => (getDaysSinceDateVN(a.locked_date, todayVN) ?? -1) >= LOCKED_ALERT_DAYS).length : 0;

  const statusOptions = getStatusOptionsForMode(mode);

  const kpiCards = isDead
    ? `
      <div class="zalo-kpi-grid">
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Tổng Acc chết (đang lọc)</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-red)">${filtered.length}</div>
          <div class="zalo-kpi-sub">Khóa hôm nay: ${todayCount}</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Đã chạy =&gt; Die</div>
          <div class="zalo-kpi-val" style="color:#6366f1">${ranDie}</div>
          <div class="zalo-kpi-sub">${filtered.length ? Math.round((ranDie / filtered.length) * 100) : 0}% tổng lọc</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Chưa chạy =&gt; Die</div>
          <div class="zalo-kpi-val" style="color:#ea580c">${unrunDie}</div>
          <div class="zalo-kpi-sub">${filtered.length ? Math.round((unrunDie / filtered.length) * 100) : 0}% tổng lọc</div>
        </div>
        <div class="zalo-kpi-card clickable" id="kpiFilter30Days" title="Bấm để lọc nhanh các tài khoản bị khóa >= 30 ngày">
          <div class="zalo-kpi-label">Khóa &gt;= ${LOCKED_ALERT_DAYS} ngày</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-amber)">${thirtyDayFiltered}</div>
          <div class="zalo-kpi-sub">${f.onlyThirtyDays ? 'Đang bật bộ lọc >= 30 ngày' : 'Bấm để lọc danh sách này'}</div>
        </div>
      </div>
    `
    : `
      <div class="zalo-kpi-grid">
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Tổng Acc sống (đang lọc)</div>
          <div class="zalo-kpi-val">${filtered.length}</div>
          <div class="zalo-kpi-sub">Tạo hôm nay: ${todayCount}</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Đã lên Chotcare</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-green)">${uploaded}</div>
          <div class="zalo-kpi-sub">${filtered.length ? Math.round((uploaded / filtered.length) * 100) : 0}% tổng lọc</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Đang nuôi</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-violet)">${nurturing}</div>
          <div class="zalo-kpi-sub">Tài khoản đang nuôi</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Đã đưa lên SOP</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-blue)">${sop}</div>
          <div class="zalo-kpi-sub">Đang chạy SOP</div>
        </div>
        <div class="zalo-kpi-card">
          <div class="zalo-kpi-label">Đợi xác thực</div>
          <div class="zalo-kpi-val" style="color:var(--zalo-cyan)">${verifying}</div>
          <div class="zalo-kpi-sub">Chờ xác thực CCCD</div>
        </div>
      </div>
    `;

  const thirtyBanner = (isDead && thirtyDayAll.length > 0 && !state.dismissedThirtyBanner)
    ? `
      <div class="zalo-alert-banner">
        <div>
          🔔 <strong>Cảnh báo:</strong> Có <strong>${thirtyDayAll.length}</strong> tài khoản đã bị khóa từ <strong>${LOCKED_ALERT_DAYS} ngày</strong> trở lên (tới hạn xử lý/kháng mở lại).
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="zbtn sm warn" id="btnToggle30DaysFilter">${f.onlyThirtyDays ? 'Xem tất cả Acc chết' : 'Lọc ngay >= 30 ngày'}</button>
          <button type="button" class="zbtn sm" id="btnDismiss30Banner">Ẩn</button>
        </div>
      </div>
    ` : '';

  const workGroupPanel = !isDead && wgInfo ? `
    <div class="zalo-panel">
      <div class="zalo-group-bar">
        <div class="zalo-pills">
          <span style="font-size:11.5px;font-weight:800;color:var(--zalo-muted);margin-right:4px">NHÓM CHẠY:</span>
          <button type="button" class="zalo-pill ${f.workGroup === 'all' ? 'active' : ''}" data-wg="all">Tất cả (${wgInfo.total})</button>
          ${wgInfo.ownerGroups.map(g => `
            <button type="button" class="zalo-pill ${f.workGroup === g.slot_key ? 'active' : ''}" data-wg="${esc(g.slot_key)}">
              ${esc(g.name)} (${wgInfo.counts.get(g.slot_key) || 0})
            </button>
          `).join('')}
          <button type="button" class="zalo-pill ${f.workGroup === 'unassigned' ? 'active' : ''}" data-wg="unassigned">
            Chưa chia nhóm (${wgInfo.unassigned})
          </button>
        </div>
        <button type="button" class="zbtn sm" id="btnGroupSettings">⚙️ Đổi tên nhóm</button>
      </div>
    </div>
  ` : '';

  const selectedCount = state.selectedIds.size;
  const bulkBar = selectedCount > 0 ? `
    <div class="zalo-bulk-bar">
      <div><strong>Đã chọn ${selectedCount} tài khoản</strong></div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        ${!isDead ? `
          <select id="bulkGroupSelect" class="zalo-select">
            <option value="">-- Chuyển nhóm --</option>
            <option value="__CLEAR__">Chưa chia nhóm</option>
            ${getOwnerWorkGroups(state.actor, state.employeeGroups).map(g => `<option value="${esc(g.slot_key)}">${esc(g.name)}</option>`).join('')}
          </select>
          <button type="button" class="zbtn sm" id="btnBulkApplyGroup">Áp dụng nhóm</button>
        ` : ''}
        ${statusOptions.map(o => `
          <button type="button" class="zbtn sm" data-bulk-status="${esc(o.value)}">${esc(o.shortLabel)}</button>
        `).join('')}
        ${isDead
          ? `<button type="button" class="zbtn sm success" id="btnBulkTransfer">↩️ Khôi phục về Acc sống</button>`
          : `<button type="button" class="zbtn sm warn" id="btnBulkTransfer">💀 Chuyển sang Acc chết</button>`
        }
        <button type="button" class="zbtn sm danger" id="btnBulkDelete">🗑️ Xóa (${selectedCount})</button>
        <button type="button" class="zbtn sm" id="btnBulkClear">Bỏ chọn</button>
      </div>
    </div>
  ` : '';

  const rowsHtml = filtered.map((acc, idx) => {
    const ownerGroups = getOwnerWorkGroups(acc.owner_username, state.employeeGroups);
    const isPassShown = state.showAllPass || state.revealedIds.has(acc.id);
    const passText = isPassShown ? (acc.password || '') : '••••••••';
    const daysLocked = isDead ? getDaysSinceDateVN(acc.locked_date, todayVN) : null;
    const isOver30 = daysLocked !== null && daysLocked >= LOCKED_ALERT_DAYS;

    return `
      <tr data-acc-id="${acc.id}">
        <td><input type="checkbox" class="acc-cb" data-id="${acc.id}" ${state.selectedIds.has(acc.id) ? 'checked' : ''}></td>
        <td style="font-weight:700;color:var(--zalo-muted)">${idx + 1}</td>
        ${state.isAdmin ? `<td><span class="zalo-badge-owner">${esc(acc.owner_username)}</span></td>` : ''}
        ${!isDead ? `
          <td>
            <select class="zalo-select row-group-select" data-id="${acc.id}" style="padding:4px 8px;font-size:12px">
              <option value="" ${!acc.work_group ? 'selected' : ''}>Chưa chia nhóm</option>
              ${ownerGroups.map(g => `<option value="${esc(g.slot_key)}" ${acc.work_group === g.slot_key ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
            </select>
          </td>
        ` : ''}
        <td>${formatDateVN(acc.created_date)}</td>
        ${isDead ? `
          <td>
            <div style="display:flex;align-items:center;gap:6px">
              <input type="date" class="zalo-input row-locked-date" data-id="${acc.id}" value="${esc(acc.locked_date || '')}" style="padding:3px 6px;font-size:12px">
              ${daysLocked !== null ? `<span class="zalo-status-tag ${isOver30 ? 'dead' : ''}" style="${isOver30 ? 'font-weight:800' : 'opacity:.75'}">${daysLocked} ngày</span>` : ''}
            </div>
          </td>
        ` : ''}
        <td style="font-weight:700">${esc(acc.zalo_name)}</td>
        <td class="zalo-mono">
          <div style="display:flex;align-items:center;gap:4px">
            <span>${esc(passText)}</span>
            <button type="button" class="zalo-icon-btn row-toggle-pass" data-id="${acc.id}" title="Hiện/Ẩn pass">${isPassShown ? '🙈' : '👁️'}</button>
            <button type="button" class="zalo-icon-btn row-copy" data-copy="${esc(acc.password || '')}" title="Copy pass">📋</button>
          </div>
        </td>
        <td>${esc(acc.cccd_verifier || '—')}</td>
        <td class="zalo-mono">
          <div style="display:flex;align-items:center;gap:4px">
            <span>${esc(acc.phone)}</span>
            <button type="button" class="zalo-icon-btn row-copy" data-copy="${esc(acc.phone || '')}" title="Copy SĐT">📋</button>
          </div>
        </td>
        <td>${esc(acc.device || '—')}</td>
        <td>
          <button type="button" class="zalo-status-pill st-${esc(acc.chotcare_status)} row-status-trigger" data-id="${acc.id}">
            ${esc(getChotcareShortLabel(acc.chotcare_status))} ▾
          </button>
        </td>
        <td>
          <input type="text" class="zalo-note-input row-note-input" data-id="${acc.id}" value="${esc(acc.note || '')}" placeholder="Điền ghi chú...">
        </td>
        <td style="white-space:nowrap">
          <button type="button" class="zbtn sm row-edit" data-id="${acc.id}" title="Chỉnh sửa">✏️</button>
          <button type="button" class="zbtn sm row-transfer" data-id="${acc.id}" title="${isDead ? 'Khôi phục về Acc sống' : 'Chuyển sang Acc chết'}">${isDead ? '↩️' : '💀'}</button>
          <button type="button" class="zbtn sm danger row-delete" data-id="${acc.id}" title="Xóa">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');

  return `
    <div class="zalo-page-head">
      <h2>
        ${isDead ? 'Trang 2: Quản lý Acc chết' : 'Trang 1: Quản lý Acc sống'}
        <span class="zalo-status-tag ${isDead ? 'dead' : 'live'}">${isDead ? 'Đã khóa / Die' : 'Đang hoạt động'}</span>
      </h2>
      <div class="zalo-actions">
        <button type="button" class="zbtn" id="btnToggleAllPass">${state.showAllPass ? '🙈 Ẩn Pass' : '👁️ Hiện Pass'}</button>
        <button type="button" class="zbtn" id="btnExportAccounts">⬇️ Xuất Excel</button>
        <button type="button" class="zbtn" id="btnImportAccounts">⬆️ Nhập Excel</button>
        <button type="button" class="zbtn ${isDead ? 'danger' : 'primary'}" id="btnAddAccount">+ Thêm ${isDead ? 'Acc chết' : 'Acc sống'}</button>
      </div>
    </div>

    ${kpiCards}
    ${thirtyBanner}
    ${workGroupPanel}

    <div class="zalo-panel">
      <div class="zalo-filter-row" style="margin-bottom:10px">
        <input type="text" id="filterSearch" class="zalo-input search" value="${esc(f.search)}" placeholder="🔍 Tìm nhanh tên, SĐT, CCCD, thiết bị, ghi chú...">
        ${state.isAdmin ? `
          <select id="filterOwner" class="zalo-select">
            <option value="all">Tất cả nhân viên</option>
            ${Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort().map(o =>
              `<option value="${esc(o)}" ${f.owner === o ? 'selected' : ''}>${esc(o)}</option>`
            ).join('')}
          </select>
        ` : ''}
        <div class="zalo-pills">
          <button type="button" class="zalo-pill ${f.chotcare === 'all' ? 'active' : ''}" data-st="all">Tất cả tình trạng</button>
          ${statusOptions.map(o => `
            <button type="button" class="zalo-pill ${f.chotcare === o.value ? 'active' : ''}" data-st="${esc(o.value)}">${esc(o.shortLabel)}</button>
          `).join('')}
        </div>
      </div>
      <div class="zalo-filter-row">
        <label style="font-size:12px;color:var(--zalo-muted)">Ngày tạo (Từ): <input type="date" id="filterCreatedFrom" class="zalo-input" value="${esc(f.createdFrom)}"></label>
        <label style="font-size:12px;color:var(--zalo-muted)">Ngày tạo (Đến): <input type="date" id="filterCreatedTo" class="zalo-input" value="${esc(f.createdTo)}"></label>
        ${isDead ? `
          <label style="font-size:12px;color:var(--zalo-muted)">Ngày khóa (Từ): <input type="date" id="filterLockedFrom" class="zalo-input" value="${esc(f.lockedFrom)}"></label>
          <label style="font-size:12px;color:var(--zalo-muted)">Ngày khóa (Đến): <input type="date" id="filterLockedTo" class="zalo-input" value="${esc(f.lockedTo)}"></label>
        ` : ''}
        <button type="button" class="zbtn sm" id="btnResetFilters">✖️ Xóa lọc</button>
      </div>
    </div>

    ${bulkBar}

    <div class="zalo-table-wrap">
      <table class="zalo-table">
        <thead>
          <tr>
            <th><input type="checkbox" id="cbSelectAll" ${filtered.length > 0 && filtered.every(a => state.selectedIds.has(a.id)) ? 'checked' : ''}></th>
            <th id="thSortStt" style="cursor:pointer" title="Đảo thứ tự">STT ${state.sortAsc ? '↑' : '↓'}</th>
            ${state.isAdmin ? '<th>Nhân viên</th>' : ''}
            ${!isDead ? '<th>Nhóm</th>' : ''}
            <th>Ngày tạo</th>
            ${isDead ? '<th>Ngày khóa</th>' : ''}
            <th>Tên Acc Zalo</th>
            <th>Pass</th>
            <th>CCCD người xác thực</th>
            <th>SĐT</th>
            <th>Điện thoại</th>
            <th>Tình trạng</th>
            <th>Ghi chú</th>
            <th>Thao tác</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml || `<tr><td colspan="14" style="text-align:center;padding:30px;color:var(--zalo-muted)">Chưa có tài khoản nào khớp bộ lọc hiện tại.</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
}

function renderSimTab() {
  const f = state.simFilters;
  const q = normalizeVietnameseText(f.search);
  const livePhoneSet = new Set(state.accounts.filter(a => a.account_status === 'live').map(a => normalizeZaloPhone(a.phone)));

  const filtered = state.simCards.filter(s => {
    if (state.isAdmin && f.owner !== 'all' && String(s.owner_username || '').toLowerCase() !== f.owner) return false;
    if (f.simType !== 'all' && s.sim_type !== f.simType) return false;
    if (q) {
      const hay = normalizeVietnameseText(`${s.phone} ${s.note} ${s.owner_username}`);
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const bizCount = filtered.filter(s => s.sim_type === 'doanh_nghiep').length;
  const personalCount = filtered.length - bizCount;

  const rowsHtml = filtered.map((sim, idx) => {
    const hasLive = livePhoneSet.has(normalizeZaloPhone(sim.phone));
    return `
      <tr>
        <td><input type="checkbox" class="sim-cb" data-id="${sim.id}" ${state.selectedSimIds.has(sim.id) ? 'checked' : ''}></td>
        <td style="font-weight:700;color:var(--zalo-muted)">${idx + 1}</td>
        ${state.isAdmin ? `<td><span class="zalo-badge-owner">${esc(sim.owner_username)}</span></td>` : ''}
        <td>
          <span class="zalo-status-tag ${sim.sim_type === 'doanh_nghiep' ? 'sim' : 'live'}">
            ${sim.sim_type === 'doanh_nghiep' ? '🏢 Sim doanh nghiệp' : '👤 Sim chính chủ'}
          </span>
        </td>
        <td class="zalo-mono">
          <div style="display:flex;align-items:center;gap:6px">
            <strong>${esc(sim.phone)}</strong>
            <button type="button" class="zalo-icon-btn row-copy" data-copy="${esc(sim.phone)}" title="Copy SĐT">📋</button>
            ${hasLive ? '<span class="zalo-status-tag live">Đã có Acc sống</span>' : ''}
          </div>
        </td>
        <td><input type="text" class="zalo-note-input sim-note-input" data-id="${sim.id}" value="${esc(sim.note || '')}" placeholder="Điền ghi chú..."></td>
        <td>${formatDateVN(sim.created_at)}</td>
        <td style="white-space:nowrap">
          <button type="button" class="zbtn sm primary sim-convert" data-id="${sim.id}" title="Lên Acc Zalo mới từ Sim này">⬆️ Lên Acc Zalo</button>
          <button type="button" class="zbtn sm sim-edit" data-id="${sim.id}">✏️</button>
          <button type="button" class="zbtn sm danger sim-delete" data-id="${sim.id}">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');

  return `
    <div class="zalo-page-head">
      <h2>Trang 3: Quản lý Sim Trắng <span class="zalo-status-tag sim">Kho Sim</span></h2>
      <div class="zalo-actions">
        ${state.selectedSimIds.size > 0 ? `<button type="button" class="zbtn danger" id="btnBulkDeleteSim">🗑️ Xóa (${state.selectedSimIds.size})</button>` : ''}
        <button type="button" class="zbtn" id="btnExportSim">⬇️ Xuất Excel</button>
        <button type="button" class="zbtn primary" id="btnAddSim">+ Thêm Sim Trắng</button>
      </div>
    </div>

    <div class="zalo-kpi-grid">
      <div class="zalo-kpi-card">
        <div class="zalo-kpi-label">Tổng Sim Trắng (đang lọc)</div>
        <div class="zalo-kpi-val">${filtered.length}</div>
        <div class="zalo-kpi-sub">Sẵn sàng tạo Acc Zalo</div>
      </div>
      <div class="zalo-kpi-card">
        <div class="zalo-kpi-label">Sim Doanh nghiệp</div>
        <div class="zalo-kpi-val" style="color:var(--zalo-blue)">${bizCount}</div>
        <div class="zalo-kpi-sub">${filtered.length ? Math.round((bizCount / filtered.length) * 100) : 0}% tổng lọc</div>
      </div>
      <div class="zalo-kpi-card">
        <div class="zalo-kpi-label">Sim Chính chủ</div>
        <div class="zalo-kpi-val" style="color:var(--zalo-green)">${personalCount}</div>
        <div class="zalo-kpi-sub">${filtered.length ? Math.round((personalCount / filtered.length) * 100) : 0}% tổng lọc</div>
      </div>
    </div>

    <div class="zalo-panel">
      <div class="zalo-filter-row">
        <input type="text" id="simFilterSearch" class="zalo-input search" value="${esc(f.search)}" placeholder="🔍 Tìm SĐT Sim, ghi chú, nhân viên...">
        ${state.isAdmin ? `
          <select id="simFilterOwner" class="zalo-select">
            <option value="all">Tất cả nhân viên</option>
            ${Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort().map(o =>
              `<option value="${esc(o)}" ${f.owner === o ? 'selected' : ''}>${esc(o)}</option>`
            ).join('')}
          </select>
        ` : ''}
        <div class="zalo-pills">
          <button type="button" class="zalo-pill ${f.simType === 'all' ? 'active' : ''}" data-sim-type="all">Tất cả</button>
          <button type="button" class="zalo-pill ${f.simType === 'doanh_nghiep' ? 'active' : ''}" data-sim-type="doanh_nghiep">Sim doanh nghiệp</button>
          <button type="button" class="zalo-pill ${f.simType === 'chinh_chu' ? 'active' : ''}" data-sim-type="chinh_chu">Sim chính chủ</button>
        </div>
      </div>
    </div>

    <div class="zalo-table-wrap">
      <table class="zalo-table">
        <thead>
          <tr>
            <th><input type="checkbox" id="cbSimAll" ${filtered.length > 0 && filtered.every(s => state.selectedSimIds.has(s.id)) ? 'checked' : ''}></th>
            <th>STT</th>
            ${state.isAdmin ? '<th>Nhân viên</th>' : ''}
            <th>Loại Sim</th>
            <th>SĐT Sim</th>
            <th>Ghi chú</th>
            <th>Ngày thêm</th>
            <th>Thao tác</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml || `<tr><td colspan="8" style="text-align:center;padding:30px;color:var(--zalo-muted)">Chưa có Sim nào.</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
}

function shiftIsoDate(isoDate, delta) {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function renderMgmtTab() {
  const todayVN = getTodayVN();
  const m = state.mgmt;
  const minDate = m.period === 'today' ? todayVN
    : (m.period === '7d' ? shiftIsoDate(todayVN, -6) : (m.period === '30d' ? shiftIsoDate(todayVN, -29) : ''));

  const filteredAccs = state.accounts.filter(a => {
    if (m.owner !== 'all' && String(a.owner_username || '').toLowerCase() !== m.owner) return false;
    if (minDate) {
      const refDate = a.account_status === 'dead' ? (a.locked_date || a.created_date) : a.created_date;
      if ((refDate || '') < minDate) return false;
    }
    return true;
  });

  const filteredSims = state.simCards.filter(s => {
    if (m.owner !== 'all' && String(s.owner_username || '').toLowerCase() !== m.owner) return false;
    if (minDate) {
      const d = String(s.created_at || '').slice(0, 10);
      if (d < minDate) return false;
    }
    return true;
  });

  const liveList = filteredAccs.filter(a => a.account_status === 'live');
  const deadList = filteredAccs.filter(a => a.account_status === 'dead');
  const totalAccs = liveList.length + deadList.length;
  const survivalRate = totalAccs > 0 ? Math.round((liveList.length / totalAccs) * 100) : 0;
  const thirtyCount = deadList.filter(a => (getDaysSinceDateVN(a.locked_date, todayVN) ?? -1) >= LOCKED_ALERT_DAYS).length;

  const liveUploaded = liveList.filter(a => a.chotcare_status === 'uploaded').length;
  const liveNurturing = liveList.filter(a => a.chotcare_status === 'nurturing').length;
  const liveSop = liveList.filter(a => a.chotcare_status === 'sop').length;
  const liveVerifying = liveList.filter(a => a.chotcare_status === 'verifying').length;

  // 14-day trend
  const trendDays = [];
  let maxTrend = 1;
  for (let i = 13; i >= 0; i--) {
    const iso = shiftIsoDate(todayVN, -i);
    const liveNew = state.accounts.filter(a => (m.owner === 'all' || String(a.owner_username || '').toLowerCase() === m.owner) && a.account_status === 'live' && a.created_date === iso).length;
    const deadNew = state.accounts.filter(a => (m.owner === 'all' || String(a.owner_username || '').toLowerCase() === m.owner) && a.account_status === 'dead' && a.locked_date === iso).length;
    maxTrend = Math.max(maxTrend, liveNew, deadNew);
    trendDays.push({ iso, label: iso.slice(8, 10) + '/' + iso.slice(5, 7), liveNew, deadNew });
  }

  // Per-employee stats
  const empQ = normalizeVietnameseText(m.search);
  const allOwners = Array.from(new Set([
    ...(state.owners || []),
    ...state.accounts.map(a => String(a.owner_username || '').toLowerCase()),
    ...state.simCards.map(s => String(s.owner_username || '').toLowerCase())
  ].filter(Boolean)));

  const empStats = allOwners
    .filter(o => !empQ || normalizeVietnameseText(o).includes(empQ))
    .map(owner => {
      const oLive = filteredAccs.filter(a => String(a.owner_username || '').toLowerCase() === owner && a.account_status === 'live');
      const oDead = filteredAccs.filter(a => String(a.owner_username || '').toLowerCase() === owner && a.account_status === 'dead');
      const oSim = filteredSims.filter(s => String(s.owner_username || '').toLowerCase() === owner);
      const total = oLive.length + oDead.length;
      const surv = total > 0 ? Math.round((oLive.length / total) * 100) : 0;
      const oUp = oLive.filter(a => a.chotcare_status === 'uploaded').length;
      return { owner, live: oLive.length, dead: oDead.length, sim: oSim.length, total, surv, uploaded: oUp, oLive };
    })
    .sort((a, b) => {
      if (m.sortBy === 'live') return b.live - a.live;
      if (m.sortBy === 'dead') return b.dead - a.dead;
      if (m.sortBy === 'sim') return b.sim - a.sim;
      if (m.sortBy === 'survivalRate') return b.surv - a.surv;
      return b.total - a.total;
    });

  return `
    <div class="zalo-page-head">
      <h2>Trang 4: Dashboard Quản lý tổng hợp <span class="zalo-status-tag admin">Admin</span></h2>
      <div class="zalo-actions">
        <select id="mgmtOwner" class="zalo-select">
          <option value="all">Tất cả nhân viên (${allOwners.length})</option>
          ${allOwners.sort().map(o => `<option value="${esc(o)}" ${m.owner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
        </select>
        <div class="zalo-pills">
          ${[['all', 'Tất cả'], ['today', 'Hôm nay'], ['7d', '7 ngày'], ['30d', '30 ngày']].map(([k, lbl]) => `
            <button type="button" class="zalo-pill ${m.period === k ? 'active' : ''}" data-mgmt-period="${k}">${lbl}</button>
          `).join('')}
        </div>
        <button type="button" class="zbtn" id="btnMgmtRefresh">↻ Làm mới</button>
      </div>
    </div>

    <div class="zalo-kpi-grid">
      <div class="zalo-kpi-card"><div class="zalo-kpi-label">Tổng tài sản Zalo</div><div class="zalo-kpi-val">${totalAccs + filteredSims.length}</div><div class="zalo-kpi-sub">Acc + Sim Trắng</div></div>
      <div class="zalo-kpi-card"><div class="zalo-kpi-label">Acc sống</div><div class="zalo-kpi-val" style="color:var(--zalo-green)">${liveList.length}</div><div class="zalo-kpi-sub">Tỷ lệ sống: ${survivalRate}%</div></div>
      <div class="zalo-kpi-card"><div class="zalo-kpi-label">Acc chết</div><div class="zalo-kpi-val" style="color:var(--zalo-red)">${deadList.length}</div><div class="zalo-kpi-sub">Cảnh báo >= 30 ngày: ${thirtyCount}</div></div>
      <div class="zalo-kpi-card"><div class="zalo-kpi-label">Sim Trắng</div><div class="zalo-kpi-val" style="color:var(--zalo-blue)">${filteredSims.length}</div><div class="zalo-kpi-sub">Kho dự phòng</div></div>
      <div class="zalo-kpi-card"><div class="zalo-kpi-label">Đã lên Chotcare</div><div class="zalo-kpi-val" style="color:var(--zalo-green)">${liveUploaded}</div><div class="zalo-kpi-sub">${liveList.length ? Math.round((liveUploaded / liveList.length) * 100) : 0}% Acc sống</div></div>
    </div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;margin-bottom:14px">
      <div class="zalo-panel" style="margin:0">
        <div style="font-weight:800;margin-bottom:10px">Cơ cấu tình trạng Acc sống (${liveList.length})</div>
        ${[
          ['Đã lên Chotcare', liveUploaded, '#10b981'],
          ['Đang nuôi', liveNurturing, '#7c3aed'],
          ['Đã đưa lên SOP', liveSop, '#2563eb'],
          ['Đợi xác thực', liveVerifying, '#0891b2']
        ].map(([label, cnt, color]) => {
          const pct = liveList.length ? Math.round((cnt / liveList.length) * 100) : 0;
          return `
            <div style="margin-bottom:10px">
              <div style="display:flex;justify-content:space-between;font-size:12px"><span>${label}</span><strong>${cnt} (${pct}%)</strong></div>
              <div class="zalo-progress-track"><div class="zalo-progress-fill" style="width:${pct}%;background:${color}"></div></div>
            </div>
          `;
        }).join('')}
      </div>

      <div class="zalo-panel" style="margin:0">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong>Xu hướng 14 ngày gần nhất</strong>
          <span style="font-size:11.5px;color:var(--zalo-muted)">🟢 Acc mới &nbsp; 🔴 Acc chết/khóa</span>
        </div>
        <div class="zalo-trend-grid">
          ${trendDays.map(d => {
            const hLive = Math.round((d.liveNew / maxTrend) * 100);
            const hDead = Math.round((d.deadNew / maxTrend) * 100);
            return `
              <div class="zalo-trend-col" title="${d.iso}: +${d.liveNew} sống / ${d.deadNew} chết">
                <div class="zalo-trend-bars">
                  <div class="zalo-bar-live" style="height:${Math.max(2, hLive)}px"></div>
                  <div class="zalo-bar-dead" style="height:${Math.max(2, hDead)}px"></div>
                </div>
                <span style="font-size:10px;color:var(--zalo-muted)">${d.label}</span>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    </div>

    <div class="zalo-panel">
      <div class="zalo-filter-row" style="justify-content:space-between">
        <strong>Thống kê theo từng Nhân viên (${empStats.length})</strong>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <input type="text" id="mgmtSearchEmp" class="zalo-input" value="${esc(m.search)}" placeholder="Tìm nhân viên...">
          <select id="mgmtSort" class="zalo-select">
            <option value="total" ${m.sortBy === 'total' ? 'selected' : ''}>Sắp xếp: Tổng Acc</option>
            <option value="live" ${m.sortBy === 'live' ? 'selected' : ''}>Acc sống</option>
            <option value="dead" ${m.sortBy === 'dead' ? 'selected' : ''}>Acc chết</option>
            <option value="sim" ${m.sortBy === 'sim' ? 'selected' : ''}>Sim Trắng</option>
            <option value="survivalRate" ${m.sortBy === 'survivalRate' ? 'selected' : ''}>% Tỷ lệ sống</option>
          </select>
        </div>
      </div>
    </div>

    <div class="zalo-table-wrap">
      <table class="zalo-table">
        <thead>
          <tr>
            <th>STT</th>
            <th>Nhân viên</th>
            <th>Tổng Acc</th>
            <th>Acc sống</th>
            <th>Đã lên Chotcare</th>
            <th>Acc chết</th>
            <th>Sim Trắng</th>
            <th>Tỷ lệ sống</th>
            <th>Thao tác</th>
          </tr>
        </thead>
        <tbody>
          ${empStats.map((st, i) => `
            <tr>
              <td>${i + 1}</td>
              <td><strong>${esc(st.owner)}</strong></td>
              <td><strong>${st.total}</strong></td>
              <td style="color:var(--zalo-green);font-weight:700">${st.live}</td>
              <td>${st.uploaded}</td>
              <td style="color:var(--zalo-red);font-weight:700">${st.dead}</td>
              <td style="color:var(--zalo-blue);font-weight:700">${st.sim}</td>
              <td><strong>${st.surv}%</strong></td>
              <td><button type="button" class="zbtn sm mgmt-jump-live" data-owner="${esc(st.owner)}">Xem Acc sống →</button></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function render() {
  if (!root) return;
  let body = '';
  if (state.tab === 'live') body = renderAccountsTab('live');
  else if (state.tab === 'dead') body = renderAccountsTab('dead');
  else if (state.tab === 'sim') body = renderSimTab();
  else if (state.tab === 'mgmt') body = renderMgmtTab();

  root.innerHTML = `${renderTopHeader()}${body}`;
  bindEvents();
}

function openModal(html) {
  modalRoot.innerHTML = `<div class="zalo-modal-backdrop" id="zaloModalBackdrop">${html}</div>`;
  document.getElementById('zaloModalBackdrop')?.addEventListener('click', (e) => {
    if (e.target?.id === 'zaloModalBackdrop') closeModal();
  });
}

function closeModal() {
  modalRoot.innerHTML = '';
}

function openAccountModal(mode, editingAcc = null, prefill = {}) {
  const isDead = mode === 'dead';
  const targetOwner = editingAcc?.owner_username || prefill.owner_username || (state.isAdmin && state.filters.owner !== 'all' ? state.filters.owner : state.actor);
  const ownerGroups = getOwnerWorkGroups(targetOwner, state.employeeGroups);
  const statuses = getStatusOptionsForMode(mode);
  const ownerChoices = Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort();

  openModal(`
    <div class="zalo-modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <h3 style="margin:0">${editingAcc ? 'Chỉnh sửa tài khoản Zalo' : (isDead ? 'Thêm Acc chết mới' : 'Thêm Acc sống mới')}</h3>
        <button type="button" class="zalo-icon-btn" id="closeAccountModal">✕</button>
      </div>
      <form id="zaloAccountForm">
        <div class="zalo-form-grid">
          ${state.isAdmin ? `
            <div class="zalo-field">
              <label>Nhân viên sở hữu</label>
              <select id="accFormOwner" class="zalo-select">
                ${ownerChoices.map(o => `<option value="${esc(o)}" ${targetOwner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
              </select>
            </div>
          ` : ''}
          ${!isDead ? `
            <div class="zalo-field">
              <label>Nhóm chạy</label>
              <select id="accFormGroup" class="zalo-select">
                <option value="">Chưa chia nhóm</option>
                ${ownerGroups.map(g => `<option value="${esc(g.slot_key)}" ${(editingAcc?.work_group || '') === g.slot_key ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
              </select>
            </div>
          ` : ''}
          <div class="zalo-field">
            <label>Tên Acc Zalo *</label>
            <input type="text" id="accFormName" class="zalo-input" required value="${esc(editingAcc?.zalo_name || '')}" placeholder="Nguyễn Văn A">
          </div>
          <div class="zalo-field">
            <label>Số điện thoại *</label>
            <input type="text" id="accFormPhone" class="zalo-input" required value="${esc(editingAcc?.phone || prefill.phone || '')}" placeholder="09xxxxxxxx">
          </div>
          <div class="zalo-field">
            <label>Mật khẩu</label>
            <input type="text" id="accFormPass" class="zalo-input" value="${esc(editingAcc?.password || 'tcdtdng@1234')}">
          </div>
          <div class="zalo-field">
            <label>Tình trạng</label>
            <select id="accFormStatus" class="zalo-select">
              ${statuses.map(s => `<option value="${esc(s.value)}" ${(editingAcc?.chotcare_status || (isDead ? 'unrun_die' : 'nurturing')) === s.value ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
            </select>
          </div>
          <div class="zalo-field">
            <label>CCCD người xác thực</label>
            <input type="text" id="accFormCccd" class="zalo-input" value="${esc(editingAcc?.cccd_verifier || '')}">
          </div>
          <div class="zalo-field">
            <label>Thiết bị (Điện thoại)</label>
            <input type="text" id="accFormDevice" class="zalo-input" value="${esc(editingAcc?.device || '')}">
          </div>
          <div class="zalo-field">
            <label>Ngày tạo</label>
            <input type="date" id="accFormCreated" class="zalo-input" value="${esc(editingAcc?.created_date || getTodayVN())}">
          </div>
          ${isDead ? `
            <div class="zalo-field">
              <label>Ngày khóa</label>
              <input type="date" id="accFormLocked" class="zalo-input" value="${esc(editingAcc?.locked_date || getTodayVN())}">
            </div>
          ` : ''}
          <div class="zalo-field full">
            <label>Ghi chú</label>
            <input type="text" id="accFormNote" class="zalo-input" value="${esc(editingAcc?.note || '')}">
          </div>
        </div>
        <div id="accFormDupWarning" style="margin-top:10px;color:#f87171;font-size:12.5px"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
          <button type="button" class="zbtn" id="cancelAccountModal">Hủy</button>
          <button type="submit" class="zbtn primary">💾 Lưu tài khoản</button>
        </div>
      </form>
    </div>
  `);

  document.getElementById('closeAccountModal').onclick = closeModal;
  document.getElementById('cancelAccountModal').onclick = closeModal;
  document.getElementById('zaloAccountForm').onsubmit = async (e) => {
    e.preventDefault();
    const warnEl = document.getElementById('accFormDupWarning');
    const phone = normalizeZaloPhone(document.getElementById('accFormPhone').value);
    const matches = await checkDuplicateZaloPhones([phone], editingAcc?.id || null, state.actor, state.isAdmin);
    if (matches.length > 0) {
      const m = matches[0];
      warnEl.innerHTML = `⚠️ SĐT <strong>${esc(phone)}</strong> đã tồn tại ở tài khoản <strong>${esc(m.zalo_name)}</strong> (${m.account_status === 'dead' ? 'Acc chết' : 'Acc sống'} - ${esc(m.owner_username)}).
        ${(!isDead && m.account_status === 'dead') ? `<button type="button" class="zbtn sm warn" id="btnClearDeadConflict" style="margin-left:8px">Xóa Acc chết cũ &amp; Lưu</button>` : ''}`;
      document.getElementById('btnClearDeadConflict')?.addEventListener('click', async () => {
        await clearDeadZaloConflict(m.id, phone, state.actor, state.isAdmin);
        await submitPayload();
      });
      return;
    }
    await submitPayload();

    async function submitPayload() {
      const payload = {
        owner_username: document.getElementById('accFormOwner')?.value || targetOwner,
        account_status: mode,
        zalo_name: document.getElementById('accFormName').value.trim(),
        phone,
        password: document.getElementById('accFormPass').value.trim() || 'tcdtdng@1234',
        chotcare_status: document.getElementById('accFormStatus').value,
        work_group: document.getElementById('accFormGroup')?.value || '',
        cccd_verifier: document.getElementById('accFormCccd').value.trim(),
        device: document.getElementById('accFormDevice').value.trim(),
        created_date: document.getElementById('accFormCreated').value || getTodayVN(),
        locked_date: isDead ? (document.getElementById('accFormLocked')?.value || getTodayVN()) : null,
        note: document.getElementById('accFormNote').value.trim()
      };
      if (editingAcc) {
        await updateZaloAccounts([editingAcc.id], payload, state.actor, state.isAdmin);
        showToast('Đã cập nhật tài khoản Zalo.');
      } else {
        await createZaloAccounts([payload], state.actor, state.isAdmin);
        showToast('Đã thêm tài khoản Zalo mới.');
      }
      closeModal();
      await refreshData();
    }
  };
}

function openSimModal(editingSim = null) {
  const targetOwner = editingSim?.owner_username || (state.isAdmin && state.simFilters.owner !== 'all' ? state.simFilters.owner : state.actor);
  const ownerChoices = Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort();
  openModal(`
    <div class="zalo-modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <h3 style="margin:0">${editingSim ? 'Chỉnh sửa Sim Trắng' : 'Thêm Sim Trắng mới'}</h3>
        <button type="button" class="zalo-icon-btn" id="closeSimModal">✕</button>
      </div>
      <form id="zaloSimForm">
        <div class="zalo-form-grid">
          ${state.isAdmin ? `
            <div class="zalo-field">
              <label>Nhân viên</label>
              <select id="simFormOwner" class="zalo-select">
                ${ownerChoices.map(o => `<option value="${esc(o)}" ${targetOwner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
              </select>
            </div>
          ` : ''}
          <div class="zalo-field">
            <label>Loại Sim</label>
            <select id="simFormType" class="zalo-select">
              <option value="chinh_chu" ${(editingSim?.sim_type || 'chinh_chu') === 'chinh_chu' ? 'selected' : ''}>Sim chính chủ</option>
              <option value="doanh_nghiep" ${editingSim?.sim_type === 'doanh_nghiep' ? 'selected' : ''}>Sim doanh nghiệp</option>
            </select>
          </div>
          <div class="zalo-field full">
            <label>Số điện thoại Sim *</label>
            <input type="text" id="simFormPhone" class="zalo-input" required value="${esc(editingSim?.phone || '')}" placeholder="09xxxxxxxx">
          </div>
          <div class="zalo-field full">
            <label>Ghi chú</label>
            <input type="text" id="simFormNote" class="zalo-input" value="${esc(editingSim?.note || '')}">
          </div>
        </div>
        <div id="simFormDupWarning" style="margin-top:8px;color:#f87171;font-size:12.5px"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
          <button type="button" class="zbtn" id="cancelSimModal">Hủy</button>
          <button type="submit" class="zbtn primary">💾 Lưu Sim</button>
        </div>
      </form>
    </div>
  `);
  document.getElementById('closeSimModal').onclick = closeModal;
  document.getElementById('cancelSimModal').onclick = closeModal;
  document.getElementById('zaloSimForm').onsubmit = async (e) => {
    e.preventDefault();
    const phone = normalizeZaloPhone(document.getElementById('simFormPhone').value);
    const matches = await checkDuplicateZaloSimPhones([phone], editingSim?.id || null, state.actor, state.isAdmin);
    if (matches.length > 0) {
      document.getElementById('simFormDupWarning').textContent = `⚠️ Sim ${phone} đã tồn tại (thuộc ${matches[0].owner_username}).`;
      return;
    }
    const payload = {
      owner_username: document.getElementById('simFormOwner')?.value || targetOwner,
      phone,
      sim_type: document.getElementById('simFormType').value,
      note: document.getElementById('simFormNote').value.trim()
    };
    if (editingSim) {
      await updateZaloSim(editingSim.id, payload, state.actor, state.isAdmin);
      showToast('Đã cập nhật Sim.');
    } else {
      await createZaloSim(payload, state.actor, state.isAdmin);
      showToast('Đã thêm Sim Trắng mới.');
    }
    closeModal();
    await refreshData();
  };
}

function openGroupSettingsModal() {
  const initialOwner = (state.isAdmin && state.filters.owner !== 'all') ? state.filters.owner : state.actor;
  const ownerChoices = Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort();
  let currentOwner = initialOwner;
  let drafts = getOwnerWorkGroups(currentOwner, state.employeeGroups);

  const renderModal = () => {
    openModal(`
      <div class="zalo-modal">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
          <h3 style="margin:0">Đổi tên nhóm chạy</h3>
          <button type="button" class="zalo-icon-btn" id="closeGrpModal">✕</button>
        </div>
        ${state.isAdmin ? `
          <div class="zalo-field" style="margin-bottom:12px">
            <label>Nhân viên</label>
            <select id="grpModalOwner" class="zalo-select">
              ${ownerChoices.map(o => `<option value="${esc(o)}" ${currentOwner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
            </select>
          </div>
        ` : ''}
        <div id="grpDraftList" style="display:flex;flex-direction:column;gap:8px">
          ${drafts.map((g, i) => `
            <div style="display:flex;gap:8px;align-items:center">
              <span class="zalo-mono" style="width:90px;font-size:11.5px;color:var(--zalo-muted)">${esc(g.slot_key)}</span>
              <input type="text" class="zalo-input grp-name-input" data-idx="${i}" value="${esc(g.name)}" style="flex:1">
            </div>
          `).join('')}
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:16px">
          <button type="button" class="zbtn sm" id="btnAddCustomGrp">+ Thêm nhóm mới</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="zbtn" id="cancelGrpModal">Hủy</button>
            <button type="button" class="zbtn primary" id="saveGrpModal">💾 Lưu nhóm</button>
          </div>
        </div>
      </div>
    `);
    document.getElementById('closeGrpModal').onclick = closeModal;
    document.getElementById('cancelGrpModal').onclick = closeModal;
    document.getElementById('grpModalOwner')?.addEventListener('change', (e) => {
      currentOwner = e.target.value;
      drafts = getOwnerWorkGroups(currentOwner, state.employeeGroups);
      renderModal();
    });
    document.getElementById('btnAddCustomGrp').onclick = () => {
      drafts.push({ slot_key: `custom_${Date.now().toString(36)}`, name: `Nhóm ${drafts.length + 1}`, sort_order: drafts.length + 1 });
      renderModal();
    };
    document.getElementById('saveGrpModal').onclick = async () => {
      const inputs = document.querySelectorAll('.grp-name-input');
      const cleaned = drafts.map((d, idx) => ({
        slot_key: d.slot_key,
        name: (inputs[idx]?.value || d.name).trim() || d.slot_key,
        sort_order: idx + 1
      }));
      await saveZaloEmployeeGroups(currentOwner, cleaned, state.actor, state.isAdmin);
      showToast('Đã lưu tên nhóm chạy.');
      closeModal();
      await refreshData();
    };
  };
  renderModal();
}

function openMoveDeadModal(ids) {
  openModal(`
    <div class="zalo-modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <h3 style="margin:0">Chuyển ${ids.length} tài khoản sang Acc chết</h3>
        <button type="button" class="zalo-icon-btn" id="closeMoveModal">✕</button>
      </div>
      <div class="zalo-form-grid">
        <div class="zalo-field">
          <label>Ngày khóa</label>
          <input type="date" id="moveLockedDate" class="zalo-input" value="${getTodayVN()}">
        </div>
        <div class="zalo-field">
          <label>Tình trạng Acc chết</label>
          <select id="moveDeadStatus" class="zalo-select">
            <option value="ran_die">Đã chạy =&gt; Die</option>
            <option value="unrun_die">Chưa chạy =&gt; Die</option>
          </select>
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button type="button" class="zbtn" id="cancelMoveModal">Hủy</button>
        <button type="button" class="zbtn danger" id="confirmMoveModal">Xác nhận chuyển</button>
      </div>
    </div>
  `);
  document.getElementById('closeMoveModal').onclick = closeModal;
  document.getElementById('cancelMoveModal').onclick = closeModal;
  document.getElementById('confirmMoveModal').onclick = async () => {
    const lockedDate = document.getElementById('moveLockedDate').value || getTodayVN();
    const deadStatus = document.getElementById('moveDeadStatus').value;
    await updateZaloAccounts(ids, { account_status: 'dead', locked_date: lockedDate, chotcare_status: deadStatus, work_group: '' }, state.actor, state.isAdmin);
    state.selectedIds.clear();
    showToast(`Đã chuyển ${ids.length} tài khoản sang Acc chết.`);
    closeModal();
    await refreshData();
  };
}

function openImportModal(mode) {
  const isDead = mode === 'dead';
  const ownerChoices = Array.from(new Set([state.actor, ...(state.owners || [])].filter(Boolean))).sort();
  let parsedRows = [];

  openModal(`
    <div class="zalo-modal wide">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <h3 style="margin:0">Nhập Excel / CSV (${isDead ? 'Acc chết' : 'Acc sống'})</h3>
        <button type="button" class="zalo-icon-btn" id="closeImportModal">✕</button>
      </div>
      <div class="zalo-form-grid" style="margin-bottom:12px">
        ${state.isAdmin ? `
          <div class="zalo-field">
            <label>Nhân viên nhận dữ liệu</label>
            <select id="impOwner" class="zalo-select">
              ${ownerChoices.map(o => `<option value="${esc(o)}" ${state.actor === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
            </select>
          </div>
        ` : ''}
        <div class="zalo-field">
          <label>Chọn file (.xlsx hoặc .csv)</label>
          <input type="file" id="impFile" accept=".xlsx,.csv,.txt" class="zalo-input">
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <span style="font-size:12px;color:var(--zalo-muted)">Cột mẫu: Ngày tạo | Tên acc Zalo | Pass | CCCD | SĐT | Điện thoại | Tình trạng | Nhóm | Ghi chú</span>
        <button type="button" class="zbtn sm" id="btnImpTemplate">⬇️ Tải file mẫu (.xlsx)</button>
      </div>
      <div id="impPreview" style="max-height:240px;overflow:auto;font-size:12px"></div>
      <div id="impError" style="margin-top:8px;color:#f87171;font-size:12.5px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button type="button" class="zbtn" id="cancelImportModal">Đóng</button>
        <button type="button" class="zbtn primary" id="btnConfirmImport" disabled>⬆️ Nhập dữ liệu</button>
      </div>
    </div>
  `);

  document.getElementById('closeImportModal').onclick = closeModal;
  document.getElementById('cancelImportModal').onclick = closeModal;
  document.getElementById('btnImpTemplate').onclick = () => {
    const sample = isDead
      ? [['Ngày khóa', 'Tên acc zalo', 'Pass', 'CCCD Người xác thực', 'SĐT', 'Điện thoại', 'Tình trạng', 'Ghi chú'], [getTodayVN(), 'Nguyễn Văn B', 'tcdtdng@1234', '', '0943413246', 'Máy 1', 'Chưa chạy => Die', '']]
      : [['Ngày tạo', 'Tên acc zalo', 'Pass', 'CCCD Người xác thực', 'SĐT', 'Điện thoại', 'Tình trạng', 'Nhóm', 'Ghi chú'], [getTodayVN(), 'Nguyễn Văn A', 'tcdtdng@1234', '', '0943413246', 'Máy 1', 'Đang nuôi', 'Nhóm 1', '']];
    downloadXlsx(`Mau-Nhap-Zalo-${mode}.xlsx`, sample);
  };

  document.getElementById('impFile').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const errEl = document.getElementById('impError');
    const prevEl = document.getElementById('impPreview');
    const btnOk = document.getElementById('btnConfirmImport');
    errEl.textContent = '';
    parsedRows = [];
    btnOk.disabled = true;

    try {
      const matrix = await parseSpreadsheetFile(file);
      if (matrix.length < 2) throw new Error('File không có dữ liệu (cần ít nhất dòng tiêu đề và 1 dòng dữ liệu).');
      const headers = matrix[0].map(normalizeVietnameseText);
      const findCol = (...keys) => headers.findIndex(h => keys.some(k => h.includes(k)));
      const cName = findCol('ten acc', 'ten zalo', 'zalo');
      const cPhone = findCol('sdt', 'so dien thoai', 'phone');
      const cPass = findCol('pass', 'mat khau');
      const cCccd = findCol('cccd', 'xac thuc');
      const cDev = findCol('dien thoai', 'thiet bi', 'device');
      const cStatus = findCol('tinh trang', 'trang thai', 'chotcare');
      const cGroup = findCol('nhom');
      const cNote = findCol('ghi chu', 'note');
      const cCreated = findCol('ngay tao');
      const cLocked = findCol('ngay khoa');

      const owner = document.getElementById('impOwner')?.value || state.actor;
      const ownerGroups = getOwnerWorkGroups(owner, state.employeeGroups);
      const items = [];
      for (let i = 1; i < matrix.length; i++) {
        const r = matrix[i];
        const phone = normalizeZaloPhone(r[cPhone >= 0 ? cPhone : 4] || '');
        const zalo_name = String(r[cName >= 0 ? cName : 1] || '').trim();
        if (!phone && !zalo_name) continue;
        items.push({
          owner_username: owner,
          account_status: mode,
          created_date: parseFlexibleDate(cCreated >= 0 ? r[cCreated] : ''),
          locked_date: isDead ? parseFlexibleDate(cLocked >= 0 ? r[cLocked] : '') : null,
          zalo_name: zalo_name || phone,
          phone,
          password: String(r[cPass >= 0 ? cPass : 2] || '').trim() || 'tcdtdng@1234',
          cccd_verifier: String(cCccd >= 0 ? (r[cCccd] || '') : '').trim(),
          device: String(cDev >= 0 ? (r[cDev] || '') : '').trim(),
          chotcare_status: parseChotcareText(cStatus >= 0 ? r[cStatus] : '', mode),
          work_group: isDead ? '' : parseWorkGroupText(cGroup >= 0 ? r[cGroup] : '', ownerGroups),
          note: String(cNote >= 0 ? (r[cNote] || '') : '').trim()
        });
      }
      if (!items.length) throw new Error('Không đọc được dòng tài khoản hợp lệ nào.');
      const matches = await checkDuplicateZaloPhones(items.map(x => x.phone).filter(Boolean), null, state.actor, state.isAdmin);
      if (matches.length > 0) {
        errEl.textContent = `⚠️ Phát hiện ${matches.length} SĐT đã tồn tại trong hệ thống (ví dụ: ${matches[0].phone} - ${matches[0].zalo_name}).`;
      }
      parsedRows = items;
      prevEl.innerHTML = `<strong>Đã đọc ${items.length} tài khoản (xem trước 5 dòng đầu):</strong>
        <table class="zalo-table" style="margin-top:6px">
          <thead><tr><th>Tên Zalo</th><th>SĐT</th><th>Tình trạng</th><th>Nhóm</th></tr></thead>
          <tbody>${items.slice(0, 5).map(x => `<tr><td>${esc(x.zalo_name)}</td><td>${esc(x.phone)}</td><td>${esc(getChotcareShortLabel(x.chotcare_status))}</td><td>${esc(x.work_group)}</td></tr>`).join('')}</tbody>
        </table>`;
      btnOk.disabled = matches.length > 0;
    } catch (err) {
      errEl.textContent = err?.message || 'Lỗi đọc file Excel.';
    }
  };

  document.getElementById('btnConfirmImport').onclick = async () => {
    if (!parsedRows.length) return;
    await createZaloAccounts(parsedRows, state.actor, state.isAdmin);
    showToast(`Đã nhập thành công ${parsedRows.length} tài khoản.`);
    closeModal();
    await refreshData();
  };
}

function openStatusPopover(accId, triggerEl) {
  const acc = state.accounts.find(a => a.id === accId);
  if (!acc) return;
  const options = getStatusOptionsForMode(acc.account_status);
  const rect = triggerEl.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 180, rect.bottom + 4);
  const left = Math.min(window.innerWidth - 230, rect.left);

  popoverRoot.innerHTML = `
    <div class="zalo-popover" style="top:${top}px;left:${left}px">
      ${options.map(o => `
        <button type="button" class="zalo-popover-item" data-pick-status="${esc(o.value)}">
          <span>${esc(o.label)}</span>
          ${acc.chotcare_status === o.value ? '✓' : ''}
        </button>
      `).join('')}
    </div>
  `;

  popoverRoot.querySelectorAll('[data-pick-status]').forEach(btn => {
    btn.onclick = async () => {
      const nextSt = btn.dataset.pickStatus;
      popoverRoot.innerHTML = '';
      await updateZaloAccounts([accId], { chotcare_status: nextSt }, state.actor, state.isAdmin);
      showToast(`Đã đổi tình trạng thành "${getChotcareShortLabel(nextSt)}".`);
      await refreshData();
    };
  });
}

function exportCurrentAccounts(mode) {
  const rows = getFilteredAccounts(mode);
  const header = mode === 'dead'
    ? ['STT', 'Nhân viên', 'Ngày tạo', 'Ngày khóa', 'Tên acc Zalo', 'Pass', 'CCCD người xác thực', 'SĐT', 'Điện thoại', 'Tình trạng', 'Ghi chú']
    : ['STT', 'Nhân viên', 'Nhóm', 'Ngày tạo', 'Tên acc Zalo', 'Pass', 'CCCD người xác thực', 'SĐT', 'Điện thoại', 'Tình trạng', 'Ghi chú'];

  const body = rows.map((acc, i) => {
    const ownerGroups = getOwnerWorkGroups(acc.owner_username, state.employeeGroups);
    const stLabel = getChotcareShortLabel(acc.chotcare_status);
    return mode === 'dead'
      ? [i + 1, acc.owner_username, formatDateVN(acc.created_date), formatDateVN(acc.locked_date), acc.zalo_name, acc.password, acc.cccd_verifier, acc.phone, acc.device, stLabel, acc.note]
      : [i + 1, acc.owner_username, getWorkGroupDisplayName(acc.work_group, ownerGroups), formatDateVN(acc.created_date), acc.zalo_name, acc.password, acc.cccd_verifier, acc.phone, acc.device, stLabel, acc.note];
  });
  downloadXlsx(`NTD-Zalo-${mode === 'dead' ? 'Acc-chet' : 'Acc-song'}-${getTodayVN()}.xlsx`, [header, ...body]);
  showToast(`Đã xuất ${rows.length} dòng ra Excel (.xlsx).`);
}

function bindEvents() {
  document.getElementById('demoRoleSelect')?.addEventListener('change', async (e) => {
    state.demoActorOverride = e.target.value;
    state.selectedIds.clear();
    state.selectedSimIds.clear();
    await refreshData();
  });

  document.getElementById('btnResetDemo')?.addEventListener('click', async () => {
    await resetZaloDemoData(state.actor, state.isAdmin);
    showToast('Đã reset lại dữ liệu Demo ban đầu.');
    await refreshData();
  });

  root.querySelector('#btnOpenChotcareNotify')?.addEventListener('click', () => {
    const url = chrome.runtime?.getURL ? chrome.runtime.getURL('chotcare.html') : 'chotcare.html';
    window.location.href = url;
  });

  root.querySelectorAll('[data-tab]').forEach(btn => {
    btn.onclick = () => {
      state.tab = btn.dataset.tab;
      state.selectedIds.clear();
      state.selectedSimIds.clear();
      popoverRoot.innerHTML = '';
      render();
    };
  });

  // Accounts tab bindings
  root.querySelectorAll('[data-wg]').forEach(btn => {
    btn.onclick = () => { state.filters.workGroup = btn.dataset.wg; render(); };
  });
  root.querySelectorAll('[data-st]').forEach(btn => {
    btn.onclick = () => { state.filters.chotcare = btn.dataset.st; render(); };
  });
  document.getElementById('filterSearch')?.addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const el = document.getElementById('filterSearch');
    if (el) { el.focus(); el.setSelectionRange(pos, pos); }
  });
  document.getElementById('filterOwner')?.addEventListener('change', (e) => { state.filters.owner = e.target.value; render(); });
  document.getElementById('filterCreatedFrom')?.addEventListener('change', (e) => { state.filters.createdFrom = e.target.value; render(); });
  document.getElementById('filterCreatedTo')?.addEventListener('change', (e) => { state.filters.createdTo = e.target.value; render(); });
  document.getElementById('filterLockedFrom')?.addEventListener('change', (e) => { state.filters.lockedFrom = e.target.value; render(); });
  document.getElementById('filterLockedTo')?.addEventListener('change', (e) => { state.filters.lockedTo = e.target.value; render(); });
  document.getElementById('btnResetFilters')?.addEventListener('click', () => {
    state.filters = { search: '', owner: 'all', workGroup: 'all', chotcare: 'all', createdFrom: '', createdTo: '', lockedFrom: '', lockedTo: '', onlyThirtyDays: false };
    render();
  });
  document.getElementById('kpiFilter30Days')?.addEventListener('click', () => {
    state.filters.onlyThirtyDays = !state.filters.onlyThirtyDays;
    render();
  });
  document.getElementById('btnToggle30DaysFilter')?.addEventListener('click', () => {
    state.filters.onlyThirtyDays = !state.filters.onlyThirtyDays;
    render();
  });
  document.getElementById('btnDismiss30Banner')?.addEventListener('click', () => {
    state.dismissedThirtyBanner = true;
    render();
  });

  document.getElementById('thSortStt')?.addEventListener('click', () => { state.sortAsc = !state.sortAsc; render(); });
  document.getElementById('btnToggleAllPass')?.addEventListener('click', () => { state.showAllPass = !state.showAllPass; render(); });
  document.getElementById('btnGroupSettings')?.addEventListener('click', openGroupSettingsModal);
  document.getElementById('btnAddAccount')?.addEventListener('click', () => openAccountModal(state.tab === 'dead' ? 'dead' : 'live'));
  document.getElementById('btnExportAccounts')?.addEventListener('click', () => exportCurrentAccounts(state.tab === 'dead' ? 'dead' : 'live'));
  document.getElementById('btnImportAccounts')?.addEventListener('click', () => openImportModal(state.tab === 'dead' ? 'dead' : 'live'));

  document.getElementById('cbSelectAll')?.addEventListener('change', (e) => {
    const mode = state.tab === 'dead' ? 'dead' : 'live';
    const list = getFilteredAccounts(mode);
    if (e.target.checked) list.forEach(a => state.selectedIds.add(a.id));
    else state.selectedIds.clear();
    render();
  });

  root.querySelectorAll('.acc-cb').forEach(cb => {
    cb.onchange = () => {
      const id = Number(cb.dataset.id);
      if (cb.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      render();
    };
  });

  root.querySelectorAll('.row-group-select').forEach(sel => {
    sel.onchange = async () => {
      await updateZaloAccounts([Number(sel.dataset.id)], { work_group: sel.value }, state.actor, state.isAdmin);
      showToast('Đã cập nhật nhóm chạy.');
      await refreshData();
    };
  });

  root.querySelectorAll('.row-locked-date').forEach(inp => {
    inp.onchange = async () => {
      await updateZaloAccounts([Number(inp.dataset.id)], { locked_date: inp.value || null }, state.actor, state.isAdmin);
      showToast('Đã cập nhật ngày khóa.');
      await refreshData();
    };
  });

  root.querySelectorAll('.row-toggle-pass').forEach(btn => {
    btn.onclick = () => {
      const id = Number(btn.dataset.id);
      if (state.revealedIds.has(id)) state.revealedIds.delete(id);
      else state.revealedIds.add(id);
      render();
    };
  });

  root.querySelectorAll('.row-copy').forEach(btn => {
    btn.onclick = async () => {
      await navigator.clipboard?.writeText(btn.dataset.copy || '').catch(() => {});
      showToast('Đã sao chép vào Clipboard!');
    };
  });

  root.querySelectorAll('.row-status-trigger').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      openStatusPopover(Number(btn.dataset.id), btn);
    };
  });

  root.querySelectorAll('.row-note-input').forEach(inp => {
    const save = async () => {
      const id = Number(inp.dataset.id);
      const acc = state.accounts.find(a => a.id === id);
      if (!acc || acc.note === inp.value) return;
      await updateZaloAccounts([id], { note: inp.value }, state.actor, state.isAdmin);
      showToast('Đã lưu ghi chú.');
    };
    inp.onblur = save;
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
  });

  root.querySelectorAll('.row-edit').forEach(btn => {
    btn.onclick = () => {
      const acc = state.accounts.find(a => a.id === Number(btn.dataset.id));
      if (acc) openAccountModal(acc.account_status, acc);
    };
  });

  root.querySelectorAll('.row-transfer').forEach(btn => {
    btn.onclick = async () => {
      const id = Number(btn.dataset.id);
      const acc = state.accounts.find(a => a.id === id);
      if (!acc) return;
      if (acc.account_status === 'live') {
        openMoveDeadModal([id]);
      } else {
        await updateZaloAccounts([id], { account_status: 'live', locked_date: null, chotcare_status: 'nurturing' }, state.actor, state.isAdmin);
        showToast('Đã khôi phục về Acc sống.');
        await refreshData();
      }
    };
  });

  root.querySelectorAll('.row-delete').forEach(btn => {
    btn.onclick = async () => {
      const id = Number(btn.dataset.id);
      if (!confirm('Xóa tài khoản Zalo này?')) return;
      await deleteZaloAccounts([id], state.actor, state.isAdmin);
      state.selectedIds.delete(id);
      showToast('Đã xóa tài khoản.');
      await refreshData();
    };
  });

  // Bulk handlers
  document.getElementById('btnBulkClear')?.addEventListener('click', () => { state.selectedIds.clear(); render(); });
  document.getElementById('btnBulkApplyGroup')?.addEventListener('click', async () => {
    const val = document.getElementById('bulkGroupSelect')?.value;
    if (!val) return;
    await updateZaloAccounts([...state.selectedIds], { work_group: val === '__CLEAR__' ? '' : val }, state.actor, state.isAdmin);
    state.selectedIds.clear();
    showToast('Đã chuyển nhóm hàng loạt.');
    await refreshData();
  });
  root.querySelectorAll('[data-bulk-status]').forEach(btn => {
    btn.onclick = async () => {
      await updateZaloAccounts([...state.selectedIds], { chotcare_status: btn.dataset.bulkStatus }, state.actor, state.isAdmin);
      state.selectedIds.clear();
      showToast('Đã cập nhật tình trạng hàng loạt.');
      await refreshData();
    };
  });
  document.getElementById('btnBulkTransfer')?.addEventListener('click', async () => {
    const ids = [...state.selectedIds];
    if (state.tab === 'dead') {
      await updateZaloAccounts(ids, { account_status: 'live', locked_date: null, chotcare_status: 'nurturing' }, state.actor, state.isAdmin);
      state.selectedIds.clear();
      showToast(`Đã khôi phục ${ids.length} tài khoản về Acc sống.`);
      await refreshData();
    } else {
      openMoveDeadModal(ids);
    }
  });
  document.getElementById('btnBulkDelete')?.addEventListener('click', async () => {
    const ids = [...state.selectedIds];
    if (!confirm(`Xóa vĩnh viễn ${ids.length} tài khoản đã chọn?`)) return;
    await deleteZaloAccounts(ids, state.actor, state.isAdmin);
    state.selectedIds.clear();
    showToast(`Đã xóa ${ids.length} tài khoản.`);
    await refreshData();
  });

  // Sim tab bindings
  document.getElementById('btnAddSim')?.addEventListener('click', () => openSimModal());
  document.getElementById('btnExportSim')?.addEventListener('click', () => {
    const header = ['STT', 'Nhân viên', 'Loại Sim', 'SĐT Sim', 'Ghi chú', 'Ngày thêm'];
    const body = state.simCards.map((s, i) => [i + 1, s.owner_username, s.sim_type === 'doanh_nghiep' ? 'Sim doanh nghiệp' : 'Sim chính chủ', s.phone, s.note, formatDateVN(s.created_at)]);
    downloadXlsx(`NTD-Zalo-Sim-Trang-${getTodayVN()}.xlsx`, [header, ...body]);
    showToast('Đã xuất danh sách Sim Trắng (.xlsx).');
  });
  document.getElementById('simFilterSearch')?.addEventListener('input', (e) => {
    state.simFilters.search = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const el = document.getElementById('simFilterSearch');
    if (el) { el.focus(); el.setSelectionRange(pos, pos); }
  });
  document.getElementById('simFilterOwner')?.addEventListener('change', (e) => { state.simFilters.owner = e.target.value; render(); });
  root.querySelectorAll('[data-sim-type]').forEach(btn => {
    btn.onclick = () => { state.simFilters.simType = btn.dataset.simType; render(); };
  });
  document.getElementById('cbSimAll')?.addEventListener('change', (e) => {
    if (e.target.checked) state.simCards.forEach(s => state.selectedSimIds.add(s.id));
    else state.selectedSimIds.clear();
    render();
  });
  root.querySelectorAll('.sim-cb').forEach(cb => {
    cb.onchange = () => {
      const id = Number(cb.dataset.id);
      if (cb.checked) state.selectedSimIds.add(id);
      else state.selectedSimIds.delete(id);
      render();
    };
  });
  root.querySelectorAll('.sim-note-input').forEach(inp => {
    const save = async () => {
      const id = Number(inp.dataset.id);
      const sim = state.simCards.find(s => s.id === id);
      if (!sim || sim.note === inp.value) return;
      await updateZaloSim(id, { note: inp.value }, state.actor, state.isAdmin);
      showToast('Đã lưu ghi chú Sim.');
    };
    inp.onblur = save;
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
  });
  root.querySelectorAll('.sim-convert').forEach(btn => {
    btn.onclick = () => {
      const sim = state.simCards.find(s => s.id === Number(btn.dataset.id));
      if (sim) openAccountModal('live', null, { phone: sim.phone, owner_username: sim.owner_username });
    };
  });
  root.querySelectorAll('.sim-edit').forEach(btn => {
    btn.onclick = () => {
      const sim = state.simCards.find(s => s.id === Number(btn.dataset.id));
      if (sim) openSimModal(sim);
    };
  });
  root.querySelectorAll('.sim-delete').forEach(btn => {
    btn.onclick = async () => {
      const id = Number(btn.dataset.id);
      if (!confirm('Xóa Sim Trắng này?')) return;
      await deleteZaloSims([id], state.actor, state.isAdmin);
      state.selectedSimIds.delete(id);
      showToast('Đã xóa Sim Trắng.');
      await refreshData();
    };
  });
  document.getElementById('btnBulkDeleteSim')?.addEventListener('click', async () => {
    const ids = [...state.selectedSimIds];
    if (!confirm(`Xóa ${ids.length} Sim đã chọn?`)) return;
    await deleteZaloSims(ids, state.actor, state.isAdmin);
    state.selectedSimIds.clear();
    showToast(`Đã xóa ${ids.length} Sim.`);
    await refreshData();
  });

  // Management tab bindings
  document.getElementById('mgmtOwner')?.addEventListener('change', (e) => { state.mgmt.owner = e.target.value; render(); });
  root.querySelectorAll('[data-mgmt-period]').forEach(btn => {
    btn.onclick = () => { state.mgmt.period = btn.dataset.mgmtPeriod; render(); };
  });
  document.getElementById('btnMgmtRefresh')?.addEventListener('click', refreshData);
  document.getElementById('mgmtSearchEmp')?.addEventListener('input', (e) => {
    state.mgmt.search = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const el = document.getElementById('mgmtSearchEmp');
    if (el) { el.focus(); el.setSelectionRange(pos, pos); }
  });
  document.getElementById('mgmtSort')?.addEventListener('change', (e) => { state.mgmt.sortBy = e.target.value; render(); });
  root.querySelectorAll('.mgmt-jump-live').forEach(btn => {
    btn.onclick = () => {
      state.filters.owner = btn.dataset.owner;
      state.tab = 'live';
      render();
    };
  });
}

document.addEventListener('click', (e) => {
  if (!e.target?.closest?.('.row-status-trigger') && !e.target?.closest?.('.zalo-popover')) {
    popoverRoot.innerHTML = '';
  }
});

refreshData().catch(err => {
  if (!root) return;
  const errMsg = String(err?.message || err || '');
  const needTables = errMsg.includes('chưa được tạo') || errMsg.includes('zalo_accounts') || errMsg.includes('PGRST205');
  if (needTables) {
    root.innerHTML = `
      <div class="zalo-panel" style="padding:24px;max-width:860px;margin:24px auto">
        <h2 style="margin-top:0">🛠️ Hoàn tất khởi tạo bảng Quản lý Zalo trên Supabase chính</h2>
        <p style="color:var(--zalo-muted);line-height:1.55">
          Giao diện <strong>Quản lý Zalo</strong> đã được cập nhật thành công lên WebApp. Hiện Supabase chính (<code>textwlxfxksdtnbzzzok</code>) chưa có 3 bảng <code>zalo_accounts</code>, <code>zalo_sim_cards</code>, <code>zalo_employee_groups</code>.
          Hãy mở <strong>Supabase SQL Editor</strong> của dự án chính và chạy script khởi tạo (hoặc chạy file <code>zalo_full_migration.sql</code> để nạp luôn 349 Acc &amp; 41 Sim cũ), sau đó bấm <strong>Kiểm tra lại</strong>.
        </p>
        <pre style="background:var(--zalo-surface-2);border:1px solid var(--zalo-border);padding:12px;border-radius:10px;max-height:260px;overflow:auto;font-size:11.5px">${esc(ZALO_TABLES_SCHEMA_SQL)}</pre>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
          <button type="button" class="zbtn primary" id="btnCopyZaloSql">📋 Copy SQL tạo bảng</button>
          <button type="button" class="zbtn success" id="btnRetryZaloInit">🔄 Kiểm tra kết nối lại</button>
        </div>
      </div>
    `;
    document.getElementById('btnCopyZaloSql')?.addEventListener('click', async () => {
      await navigator.clipboard?.writeText(ZALO_TABLES_SCHEMA_SQL).catch(() => {});
      showToast('Đã copy SQL tạo bảng Quản lý Zalo!');
    });
    document.getElementById('btnRetryZaloInit')?.addEventListener('click', () => {
      window.location.reload();
    });
    return;
  }
  root.innerHTML = `<div class="zalo-panel" style="color:#ef4444;padding:24px">❌ Lỗi tải module Quản lý Zalo: ${esc(errMsg)}</div>`;
});
