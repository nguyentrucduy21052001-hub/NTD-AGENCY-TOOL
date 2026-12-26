/**
 * NTD Agency - Right Navigation Sidebar Component
 * Cung cấp thanh menu bên phải cố định, chuyển đổi đồng bộ giữa 4 phần:
 * 1. Đăng bài (panel.html)
 * 2. Quản lý tài khoản cá nhân (accounts.html)
 * 3. Quản lý Fanpage (fanpages.html)
 * 4. Quản lý danh sách nhóm (groups.html)
 */
import { logoutAccount, checkCurrentLicense } from './license.js?v=20261223_1100';
import { applyTheme, mountThemeToggle, getCurrentTheme } from './theme_toggle.js';
import { initSyncModal } from './sync_helper.js';
import { filterNotificationsByViewerAccess, normalizeNotificationOwner, isNotificationRelevantToOwnPosts, isNotificationWithinLast24Hours } from './fb_notifications_helper.js?v=20261223_1100';
import {
  WORKSPACES,
  getWorkspaceConfig,
  getAvailableWorkspaces,
  canRoleAccessPage,
  normalizeUserRole,
  getUserRoleDisplay,
  resolveActivePageKey,
  resolveWorkspaceForPage,
  resolveWorkspaceForRole,
  getVisibleNavItems
} from './workspace_nav.js?v=20261221_1135';

// 0. Khởi tạo Chế độ Ban đêm / Ban ngày & Nút chuyển đổi góc trên bên phải NGAY TỨC THÌ
applyTheme(getCurrentTheme());
mountThemeToggle();

// Kiểm tra thông tin tài khoản an toàn tuyệt đối, đồng bộ tức thì không bao giờ làm trễ hay crash giao diện
let activeLicense = null;
try {
  activeLicense = JSON.parse(localStorage.getItem('ntd_store_license') || 'null');
} catch (_) { }
if (!activeLicense) {
  try {
    const rawLic = localStorage.getItem('dg_license_cache');
    if (rawLic) activeLicense = JSON.parse(rawLic);
  } catch (_) { }
}

(() => {
  // Cập nhật lại theme với đầy đủ các phần tử DOM sau khi DOM đã sẵn sàng
  applyTheme(localStorage.getItem('ntd_theme') || 'dark');

  if (chrome?.storage?.local) {
    chrome.storage.local.get(['ntdDarkMode'], (res) => {
      if (res.ntdDarkMode !== undefined) {
        const t = res.ntdDarkMode ? 'dark' : 'light';
        localStorage.setItem('ntd_theme', t);
        applyTheme(t);
      }
    });
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'ntd_theme') {
      applyTheme(e.newValue);
    }
  });

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.ntdDarkMode !== undefined) {
        const t = changes.ntdDarkMode.newValue ? 'dark' : 'light';
        localStorage.setItem('ntd_theme', t);
        applyTheme(t);
      }
    });
  }

  // 1. Kiểm tra trạng thái thu gọn đã lưu từ trước
  const isCollapsed = localStorage.getItem('ntd_sidebar_collapsed') === 'true';
  document.body.classList.add('has-sidebar');
  document.body.classList.add('has-left-sidebar');
  document.body.classList.add('has-right-sidebar');
  if (isCollapsed) {
    document.body.classList.add('sidebar-collapsed');
  }

  // 2. Xác định trang hiện tại, quyền truy cập & phân hệ (Workspace) đang hoạt động
  const currentPath = window.location.pathname.toLowerCase();
  const activeKey = resolveActivePageKey(currentPath);
  let userRole = normalizeUserRole(activeLicense?.role, activeLicense?.username);
  let isAdmin = userRole === 'admin';

  if (activeLicense && !canRoleAccessPage(userRole, activeKey)) {
    const fallbackUrl = chrome.runtime?.getURL ? chrome.runtime.getURL('panel.html') : 'panel.html';
    window.location.replace(fallbackUrl);
    return;
  }

  const storedWorkspace = localStorage.getItem('ntd_active_workspace') || 'facebook';
  let currentWorkspaceId = resolveWorkspaceForRole(userRole, activeKey, storedWorkspace);
  try {
    localStorage.setItem('ntd_active_workspace', currentWorkspaceId);
  } catch (_) { }
  const activeWorkspace = getWorkspaceConfig(currentWorkspaceId);

  // 3. URLs tương ứng của các mục
  const urlHome = chrome.runtime?.getURL ? chrome.runtime.getURL('panel.html') : 'panel.html';
  const urlPanel = chrome.runtime?.getURL ? chrome.runtime.getURL('panel.html') : 'panel.html';
  const urlComments = chrome.runtime?.getURL ? chrome.runtime.getURL('comments.html') : 'comments.html';
  const urlGroups = chrome.runtime?.getURL ? chrome.runtime.getURL('groups.html') : 'groups.html';
  const urlAccounts = chrome.runtime?.getURL ? chrome.runtime.getURL('accounts.html') : 'accounts.html';
  const urlWarmup = chrome.runtime?.getURL ? chrome.runtime.getURL('warmup.html') : 'warmup.html';
  const urlFanpages = chrome.runtime?.getURL ? chrome.runtime.getURL('fanpages.html') : 'fanpages.html';
  const urlMaps = chrome.runtime?.getURL ? chrome.runtime.getURL('maps.html') : 'maps.html';
  const urlContacts = chrome.runtime?.getURL ? chrome.runtime.getURL('contacts.html') : 'contacts.html';
  const urlNotifications = chrome.runtime?.getURL ? chrome.runtime.getURL('notifications.html') : 'notifications.html';
  const urlZalo = chrome.runtime?.getURL ? chrome.runtime.getURL('zalo.html') : 'zalo.html';
  const urlChotcare = chrome.runtime?.getURL ? chrome.runtime.getURL('chotcare.html') : 'chotcare.html';
  const urlSettings = chrome.runtime?.getURL ? chrome.runtime.getURL('settings.html') : 'settings.html';
  const urlManage = chrome.runtime?.getURL ? chrome.runtime.getURL('manage.html') : 'manage.html';

  // 4. Kiểm tra quyền & Giao diện Dark / Light để áp dụng style hòa hợp
  const currentThemeMode = localStorage.getItem('ntd_theme') || 'dark';
  const isDarkPage = currentThemeMode === 'dark' ||
    document.documentElement.classList.contains('ntd-dark-theme') ||
    (document.body && document.body.classList.contains('ntd-dark-theme'));

  // 4b. Thông tin tài khoản & Bản quyền để ghim cố định ở góc dưới thanh menu
  const username = activeLicense?.username || 'Tài khoản';
  const expDateObj = activeLicense?.expiry ? new Date(activeLicense.expiry) : null;
  const expiryFormatted = activeLicense?.expiryFormatted || (expDateObj ? expDateObj.toLocaleDateString('vi-VN') : '--/--/----');
  const daysLeft = activeLicense?.daysLeft !== undefined ? activeLicense.daysLeft : (expDateObj ? Math.ceil((expDateObj - new Date()) / 86400000) : 0);
  const daysText = daysLeft > 0 ? `còn ${daysLeft} ngày` : 'Hết hạn';

  // 4c. Cấu hình hiển thị ban đầu theo phân hệ & vai trò đang chọn
  const initialNavPlan = getVisibleNavItems(currentWorkspaceId, userRole);
  const isItemVisible = (key) => initialNavPlan.primaryKeys.includes(key);
  const isSysVisible = (key) => initialNavPlan.systemKeys.includes(key);
  const hasSystemSection = initialNavPlan.systemKeys.length > 0;
  const buildWorkspacePopoverHtml = (roleVal, selectedWsId) => getAvailableWorkspaces(roleVal).map(ws => `
    <button type="button" class="ntd-ws-option ${ws.id === selectedWsId ? 'active' : ''}" data-ws-id="${ws.id}" role="menuitemradio" aria-checked="${ws.id === selectedWsId ? 'true' : 'false'}">
      <div class="ntd-ws-opt-main">
        <span class="ntd-ws-opt-title">${ws.label}</span>
        <span class="ntd-ws-opt-desc">${ws.description}</span>
      </div>
      <span class="ntd-ws-opt-check" aria-hidden="true">✓</span>
    </button>
  `).join('');
  const workspacePopoverItemsHtml = buildWorkspacePopoverHtml(userRole, currentWorkspaceId);
  const renderRoleBadgeHtml = (roleVal) => {
    const info = getUserRoleDisplay(roleVal);
    return `<span class="ntd-sb-role-tag ${info.role}">${info.shortLabel}</span>`;
  };

  // 5. Template HTML của Sidebar
  const sidebarHtml = `
  <aside id="ntdRightSidebar" class="${isDarkPage ? 'theme-dark' : ''}" aria-label="Thanh điều hướng chính">
    <!-- Header -->
    <div class="ntd-sb-header">
      <a href="${urlHome}" data-page="panel.html" class="ntd-sb-brand" data-tooltip="NTD Agency – Bảng điều khiển">
        <div class="ntd-sb-logo">NTD</div>
        <div class="ntd-sb-brand-info">
          <span class="ntd-sb-brand-name">NTD Agency</span>
          <span class="ntd-sb-brand-tag">Hệ thống điều hành</span>
        </div>
      </a>
      <button type="button" class="ntd-sb-toggle-btn" id="ntdSbToggleBtn" data-tooltip="${isCollapsed ? 'Mở rộng menu' : 'Thu gọn menu'}" aria-label="Thu gọn hoặc mở rộng menu">
        <svg class="ntd-sb-toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="15 18 9 12 15 6"></polyline>
        </svg>
      </button>
    </div>

    <!-- Navigation List (Hiển thị theo Phân hệ đang chọn + Hệ thống cố định) -->
    <nav class="ntd-sb-nav" role="navigation">
      <!-- Nhóm 1: Tính năng theo Phân hệ (Facebook / Zalo / Data) -->
      <div class="ntd-sb-section-label" id="ntdSbWorkspaceLabel">${activeWorkspace.sectionTitle}</div>

      <!-- [Facebook] Đăng bài -->
      <a href="${urlPanel}" data-page="panel.html" data-nav-key="panel" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'panel' ? 'active' : ''} ${isItemVisible('panel') ? '' : 'ntd-sb-hidden'}" id="sbItemPanel" data-tooltip="Đăng bài" ${isItemVisible('panel') ? '' : 'hidden'} style="display:${isItemVisible('panel') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="22" y1="2" x2="11" y2="13"></line>
            <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Đăng bài</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgePanel" style="display:none"></span>
      </a>

      <!-- [Facebook] CMT bài viết đã đăng (ADMIN) -->
      <a href="${urlComments}" data-page="comments.html" data-nav-key="comments" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'comments' ? 'active' : ''} ${isItemVisible('comments') ? '' : 'ntd-sb-hidden'}" id="sbItemComments" data-tooltip="CMT bài viết (Chỉ dành cho Admin)" ${isItemVisible('comments') ? '' : 'hidden'} style="display:${isItemVisible('comments') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#38bdf8">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">CMT bài viết</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeComments" style="background:#ea580c;color:#fff;display:inline-block;font-size:10px;padding:2px 6px;border-radius:4px;font-weight:700">Admin</span>
      </a>

      <!-- [Facebook] Quản lý tài khoản -->
      <a href="${urlAccounts}" data-page="accounts.html" data-nav-key="accounts" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'accounts' ? 'active' : ''} ${isItemVisible('accounts') ? '' : 'ntd-sb-hidden'}" id="sbItemAccounts" data-tooltip="Quản lý tài khoản" ${isItemVisible('accounts') ? '' : 'hidden'} style="display:${isItemVisible('accounts') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
            <circle cx="12" cy="7" r="4"></circle>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quản lý tài khoản</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeAccounts" style="display:none">0</span>
      </a>

      <!-- [Facebook] Nuôi tài khoản -->
      <a href="${urlWarmup}" data-page="warmup.html" data-nav-key="warmup" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'warmup' ? 'active' : ''} ${isItemVisible('warmup') ? '' : 'ntd-sb-hidden'}" id="sbItemWarmup" data-tooltip="Nuôi tài khoản Facebook" ${isItemVisible('warmup') ? '' : 'hidden'} style="display:${isItemVisible('warmup') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Nuôi tài khoản</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeWarmup" style="display:none">Auto</span>
      </a>

      <!-- [Facebook] Quản lý Fanpage -->
      <a href="${urlFanpages}" data-page="fanpages.html" data-nav-key="fanpages" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'fanpages' ? 'active' : ''} ${isItemVisible('fanpages') ? '' : 'ntd-sb-hidden'}" id="sbItemFanpages" data-tooltip="Quản lý Fanpage" ${isItemVisible('fanpages') ? '' : 'hidden'} style="display:${isItemVisible('fanpages') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"></path>
            <line x1="4" y1="22" x2="4" y2="15"></line>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quản lý Fanpage</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeFanpages" style="display:none">0</span>
      </a>

      <!-- [Facebook] Quản lý nhóm -->
      <a href="${urlGroups}" data-page="groups.html" data-nav-key="groups" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'groups' ? 'active' : ''} ${isItemVisible('groups') ? '' : 'ntd-sb-hidden'}" id="sbItemGroups" data-tooltip="Quản lý nhóm" ${isItemVisible('groups') ? '' : 'hidden'} style="display:${isItemVisible('groups') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
            <line x1="12" y1="11" x2="12" y2="17"></line>
            <line x1="9" y1="14" x2="15" y2="14"></line>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quản lý nhóm</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeGroups" style="display:none">0</span>
      </a>

      <!-- [Facebook] Thông báo (Tin nhắn & Bình luận đa nick) -->
      <a href="${urlNotifications}" data-page="notifications.html" data-nav-key="notifications" data-workspace="facebook" class="ntd-sb-item ${activeKey === 'notifications' ? 'active' : ''} ${isItemVisible('notifications') ? '' : 'ntd-sb-hidden'}" id="sbItemNotifications" data-tooltip="Thông báo tin nhắn &amp; bình luận" ${isItemVisible('notifications') ? '' : 'hidden'} style="display:${isItemVisible('notifications') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#f59e0b">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
            <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Thông báo</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeNotifications" style="display:none;background:#ef4444;color:#fff">0</span>
      </a>

      <!-- [Zalo] Quản lý Zalo -->
      <a href="${urlZalo}" data-page="zalo.html" data-nav-key="zalo" data-workspace="zalo" class="ntd-sb-item ${activeKey === 'zalo' ? 'active' : ''} ${isItemVisible('zalo') ? '' : 'ntd-sb-hidden'}" id="sbItemZalo" data-tooltip="Quản lý Zalo &amp; Sim Trắng" ${isItemVisible('zalo') ? '' : 'hidden'} style="display:${isItemVisible('zalo') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#0068ff">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
            <path d="M8 9h8l-8 6h8"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quản lý Zalo</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeZalo" style="display:inline-flex;background:rgba(0,104,255,0.16);color:#3b82f6;border:1px solid rgba(59,130,246,0.35)">Hub</span>
      </a>

      <!-- [Zalo] Thông báo Chotcare (ADMIN - RIN CARE 0.3.1) -->
      <a href="${urlChotcare}" data-page="chotcare.html" data-nav-key="chotcare" data-workspace="zalo" class="ntd-sb-item ${activeKey === 'chotcare' ? 'active' : ''} ${isItemVisible('chotcare') ? '' : 'ntd-sb-hidden'}" id="sbItemChotcare" data-tooltip="Thông báo Chotcare (Chỉ dành cho Admin)" ${isItemVisible('chotcare') ? '' : 'hidden'} style="display:${isItemVisible('chotcare') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#f97316">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
            <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Thông báo Chotcare</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeChotcare" style="background:#ea580c;color:#fff;display:inline-block;font-size:10px;padding:2px 6px;border-radius:4px;font-weight:700">Admin</span>
      </a>

      <!-- [Data] Quét data -->
      <a href="${urlMaps}" data-page="maps.html" data-nav-key="maps" data-workspace="data" class="ntd-sb-item ${activeKey === 'maps' ? 'active' : ''} ${isItemVisible('maps') ? '' : 'ntd-sb-hidden'}" id="sbItemMaps" data-tooltip="Quét data" ${isItemVisible('maps') ? '' : 'hidden'} style="display:${isItemVisible('maps') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quét data</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeMaps" style="display:none">0</span>
      </a>

      <!-- [Data] Danh bạ (Google Sheet Realtime) -->
      <a href="${urlContacts}" data-page="contacts.html" data-nav-key="contacts" data-workspace="data" class="ntd-sb-item ${activeKey === 'contacts' ? 'active' : ''} ${isItemVisible('contacts') ? '' : 'ntd-sb-hidden'}" id="sbItemContacts" data-tooltip="Danh bạ (Google Sheet Realtime)" ${isItemVisible('contacts') ? '' : 'hidden'} style="display:${isItemVisible('contacts') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#10b981">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>
            <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>
            <circle cx="12" cy="9" r="2"></circle>
            <path d="M9.5 14c0-1.2 1.1-2 2.5-2s2.5.8 2.5 2"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Danh bạ</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeContacts" style="display:inline-flex;background:rgba(16,185,129,0.16);color:#10b981;border:1px solid rgba(16,185,129,0.35)">Live</span>
      </a>

      <!-- Nhóm 2: Hệ thống (Ẩn hoàn toàn với tài khoản Thực tập sinh) -->
      <div class="ntd-sb-section-divider ${hasSystemSection ? '' : 'ntd-sb-hidden'}" id="ntdSbSystemDivider" ${hasSystemSection ? '' : 'hidden'} style="display:${hasSystemSection ? 'block' : 'none'}"></div>
      <div class="ntd-sb-section-label ${hasSystemSection ? '' : 'ntd-sb-hidden'}" id="ntdSbSystemLabel" ${hasSystemSection ? '' : 'hidden'} style="display:${hasSystemSection ? 'block' : 'none'}">HỆ THỐNG</div>

      <!-- Cài đặt (Bao gồm Cài đặt hệ thống & Quản lý thiết bị) -->
      <a href="${urlSettings}" data-page="settings.html" data-nav-key="settings" class="ntd-sb-item ${(activeKey === 'settings' || activeKey === 'devices') ? 'active' : ''} ${isSysVisible('settings') ? '' : 'ntd-sb-hidden'}" id="sbItemSettings" data-tooltip="Cài đặt &amp; Quản lý thiết bị" ${isSysVisible('settings') ? '' : 'hidden'} style="display:${isSysVisible('settings') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Cài đặt</span>
        </div>
        <span class="ntd-sb-item-badge" id="sbBadgeSettings" style="display:none"></span>
      </a>

      <!-- Quản trị & Phân quyền (ADMIN - Xuất hiện đồng thời ở tất cả các phân hệ) -->
      <a href="${urlManage}" data-page="manage.html" data-nav-key="manage" class="ntd-sb-item ${activeKey === 'manage' ? 'active' : ''} ${isSysVisible('manage') ? '' : 'ntd-sb-hidden'}" id="sbItemManage" data-tooltip="Quản trị &amp; Phân quyền" ${isSysVisible('manage') ? '' : 'hidden'} style="display:${isSysVisible('manage') ? 'flex' : 'none'}">
        <div class="ntd-sb-item-icon" style="color:#f97316">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
          </svg>
        </div>
        <div class="ntd-sb-item-content">
          <span class="ntd-sb-item-title">Quản trị &amp; Phân quyền</span>
        </div>
        <span class="ntd-sb-item-badge" style="background:#ea580c;color:#fff;display:inline-block;font-size:10px;padding:2px 6px;border-radius:4px;font-weight:700">Admin</span>
      </a>
    </nav>

    <!-- Account, Workspace Switcher Popover & Bottom Controls -->
    <div class="ntd-sb-account-box" id="ntdSbAccountBox">
      <!-- Popover chuyển đổi phân hệ (Mở lên phía trên nút chuyển phân hệ) -->
      <div class="ntd-ws-popover" id="ntdWorkspacePopover" role="menu" aria-label="Chọn phân hệ làm việc">
        ${workspacePopoverItemsHtml}
      </div>

      <!-- 1. Tên tài khoản & Hạn sử dụng -->
      <div class="ntd-sb-user-card" id="ntdSbUserCard" data-tooltip="Tài khoản: ${username} • Hạn dùng: ${expiryFormatted} (${daysText})">
        <div class="ntd-sb-user-avatar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
            <circle cx="12" cy="7" r="4"></circle>
          </svg>
        </div>
        <div class="ntd-sb-user-info">
          <div class="ntd-sb-user-name" id="ntdSbUsername" title="${username}">
            <span class="ntd-sb-uname-text">${username}</span>
            ${renderRoleBadgeHtml(userRole)}
          </div>
          <div class="ntd-sb-user-expiry" id="ntdSbExpiry">
            <span class="ntd-sb-expiry-date">Hạn: ${expiryFormatted}</span>
            <span class="ntd-sb-days-pill ${daysLeft <= 7 ? 'warning' : ''}">${daysLeft > 0 ? `${daysLeft} ngày` : 'Hết hạn'}</span>
          </div>
        </div>
      </div>

      <!-- 2. Hàng thao tác dưới cùng: Thoát + Nút chuyển phân hệ (Facebook / Zalo / Data) -->
      <div class="ntd-sb-bottom-actions">
        <button type="button" class="ntd-sb-logout-btn" id="ntdSbLogoutBtn" data-tooltip="Đăng xuất tài khoản">
          <svg class="ntd-sb-logout-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
            <polyline points="16 17 21 12 16 7"></polyline>
            <line x1="21" y1="12" x2="9" y2="12"></line>
          </svg>
          <span class="ntd-sb-logout-text">Thoát</span>
        </button>

        <button type="button" class="ntd-ws-switcher-btn" id="ntdWorkspaceBtn" aria-haspopup="menu" aria-expanded="false" data-tooltip="Chuyển phân hệ (${activeWorkspace.label})">
          <svg class="ntd-ws-chevrons" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="7 15 12 20 17 15"></polyline>
            <polyline points="7 9 12 4 17 9"></polyline>
          </svg>
          <span class="ntd-ws-btn-label" id="ntdWorkspaceBtnLabel">${activeWorkspace.label}</span>
        </button>
      </div>
    </div>

    <!-- Footer -->
    <div class="ntd-sb-footer">
      <span class="ntd-sb-version">NTD Agency</span>
      <div class="ntd-sb-status-indicator" title="Hệ thống sẵn sàng hoạt động">
        <span class="ntd-sb-pulse-dot"></span>
        <span class="ntd-sb-status-text">Online</span>
      </div>
    </div>
  </aside>
  `;

  // 6. Chèn vào DOM
  function mountSidebar() {
    if (document.getElementById('ntdRightSidebar') || document.getElementById('ntdSidebar')) return;

    // Chèn container vào cuối body
    const wrapper = document.createElement('div');
    wrapper.innerHTML = sidebarHtml;
    const sidebarEl = wrapper.firstElementChild;
    document.body.appendChild(sidebarEl);

    // Kích hoạt theme chuẩn xác ngay lập tức cho sidebar khi vừa xuất hiện
    applyTheme(localStorage.getItem('ntd_theme') || 'dark');
    mountThemeToggle();

    // Xử lý sự kiện bấm nút thu gọn / mở rộng
    const toggleBtn = document.getElementById('ntdSbToggleBtn');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        const nowCollapsed = document.body.classList.toggle('sidebar-collapsed');
        localStorage.setItem('ntd_sidebar_collapsed', nowCollapsed ? 'true' : 'false');
        const tipText = nowCollapsed ? 'Mở rộng menu' : 'Thu gọn menu';
        toggleBtn.setAttribute('data-tooltip', tipText);
        toggleBtn.title = tipText;
        const tooltip = document.getElementById('ntdSbFloatingTooltip');
        if (tooltip) tooltip.classList.remove('visible');
      });
    }

    // Khởi tạo tooltips khi rê chuột vào các nút
    initFloatingTooltips();

    // ── Xử lý chuyển trang trên cùng 1 tab mượt mà (không nhảy tab mới) ────────
    const navLinks = sidebarEl.querySelectorAll('a[data-page]');
    navLinks.forEach(link => {
      link.addEventListener('click', async (e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;

        // BẮT BUỘC: Gọi e.preventDefault() đồng bộ ngay lập tức tại đầu hàm
        // để trình duyệt không kích hoạt điều hướng mặc định và không gây cảnh báo beforeunload
        e.preventDefault();

        const targetPage = link.getAttribute('data-page');
        if (!targetPage) return;

        const currentPath = window.location.pathname.toLowerCase();
        // 1. Nếu đang ở chính trang đó thì không làm gì (tránh reload làm gián đoạn việc đang chạy)
        const targetClean = targetPage.replace(/\.html$/i, '');
        if (currentPath.includes(targetPage.toLowerCase()) ||
          currentPath.endsWith('/' + targetClean) ||
          (targetClean === 'panel' && (currentPath === '/' || currentPath === '' || currentPath.endsWith('/panel')))) {
          return;
        }

        const targetUrl = chrome.runtime?.getURL ? chrome.runtime.getURL(targetPage) : targetPage;

        // Kiểm tra xem hiện tại có đang quét nhóm hay không (cả biến window cùng trang lẫn storage)
        const isScanningHere = Boolean(window.__ntdGroupScanning);
        const { isGroupScanning } = await chrome.storage.local.get('isGroupScanning').catch(() => ({}));
        const scanningActive = isScanningHere || Boolean(isGroupScanning);

        // TRƯỜNG HỢP 1: Trang hiện tại là groups.html VÀ đang có tiến trình quét nhóm chạy:
        // -> Giữ nguyên tab groups.html tiếp tục quét ngầm, chuyển sang tab mới (hoặc tab đã mở) để làm việc song song!
        if (currentPath.includes('groups.html') && scanningActive) {
          const allTabs = await chrome.tabs.query({}).catch(() => []);
          const existingTab = allTabs.find(t => t.url && t.url.includes(targetPage.toLowerCase()));
          if (existingTab) {
            await chrome.tabs.update(existingTab.id, { active: true });
            if (existingTab.windowId) {
              await chrome.windows.update(existingTab.windowId, { focused: true }).catch(() => { });
            }
          } else {
            await chrome.tabs.create({ url: targetUrl, active: true });
          }
          return;
        }

        // TRƯỜNG HỢP 2: Chuyển từ trang khác sang groups.html và groups.html đang quét ở một tab khác:
        // -> Chuyển focus đến đúng tab groups.html đó thay vì mở đè làm gián đoạn
        if (targetPage.toLowerCase().includes('groups.html') && scanningActive) {
          const allTabs = await chrome.tabs.query({}).catch(() => []);
          const existingGroupsTab = allTabs.find(t => t.url && t.url.includes('groups.html'));
          if (existingGroupsTab) {
            await chrome.tabs.update(existingGroupsTab.id, { active: true });
            if (existingGroupsTab.windowId) {
              await chrome.windows.update(existingGroupsTab.windowId, { focused: true }).catch(() => { });
            }
            return;
          }
        }

        // Cập nhật trạng thái active ngay trên menu để phản hồi thị giác tức thì
        navLinks.forEach(l => l.classList.remove('active'));
        link.classList.add('active');

        // TRƯỜNG HỢP 3: Bình thường không quét: Chuyển trang trực tiếp trên cùng tab này
        window.location.href = targetUrl;
      });
    });

    // ── Xử lý chuyển đổi Phân hệ (Facebook / Zalo / Data) ở góc dưới sidebar ──
    const wsBtn = sidebarEl.querySelector('#ntdWorkspaceBtn');
    const wsBtnLabel = sidebarEl.querySelector('#ntdWorkspaceBtnLabel');
    const wsPopover = sidebarEl.querySelector('#ntdWorkspacePopover');
    const wsLabelEl = sidebarEl.querySelector('#ntdSbWorkspaceLabel');

    function closeWorkspacePopover() {
      if (!wsPopover || !wsBtn) return;
      wsPopover.classList.remove('open');
      wsBtn.setAttribute('aria-expanded', 'false');
    }

    function applyWorkspaceSelection(nextWsId) {
      const safeId = resolveWorkspaceForRole(userRole, 'settings', nextWsId);
      const wsCfg = getWorkspaceConfig(safeId);
      currentWorkspaceId = wsCfg.id;
      try {
        localStorage.setItem('ntd_active_workspace', wsCfg.id);
      } catch (_) { }

      if (wsLabelEl) wsLabelEl.textContent = wsCfg.sectionTitle;
      if (wsBtnLabel) wsBtnLabel.textContent = wsCfg.label;
      if (wsBtn) wsBtn.setAttribute('data-tooltip', `Chuyển phân hệ (${wsCfg.label})`);

      const plan = getVisibleNavItems(wsCfg.id, userRole);
      sidebarEl.querySelectorAll('.ntd-sb-item[data-workspace]').forEach(el => {
        const key = el.getAttribute('data-nav-key');
        const visible = plan.primaryKeys.includes(key);
        el.classList.toggle('ntd-sb-hidden', !visible);
        if (visible) {
          el.removeAttribute('hidden');
        } else {
          el.setAttribute('hidden', '');
        }
        el.style.display = visible ? 'flex' : 'none';
      });

      const hasSys = plan.systemKeys.length > 0;
      const sysDiv = document.getElementById('ntdSbSystemDivider');
      const sysLbl = document.getElementById('ntdSbSystemLabel');
      [sysDiv, sysLbl].forEach(node => {
        if (!node) return;
        node.classList.toggle('ntd-sb-hidden', !hasSys);
        if (hasSys) node.removeAttribute('hidden');
        else node.setAttribute('hidden', '');
        node.style.display = hasSys ? 'block' : 'none';
      });
      [
        { id: 'sbItemSettings', key: 'settings' },
        { id: 'sbItemManage', key: 'manage' }
      ].forEach(({ id, key }) => {
        const el = document.getElementById(id);
        if (!el) return;
        const vis = plan.systemKeys.includes(key);
        el.classList.toggle('ntd-sb-hidden', !vis);
        if (vis) el.removeAttribute('hidden');
        else el.setAttribute('hidden', '');
        el.style.display = vis ? 'flex' : 'none';
      });

      if (wsPopover) {
        wsPopover.querySelectorAll('.ntd-ws-option').forEach(opt => {
          const isMatch = opt.getAttribute('data-ws-id') === wsCfg.id;
          opt.classList.toggle('active', isMatch);
          opt.setAttribute('aria-checked', isMatch ? 'true' : 'false');
        });
      }
      return wsCfg;
    }

    function bindWorkspaceOptionEvents() {
      if (!wsPopover) return;
      wsPopover.querySelectorAll('.ntd-ws-option').forEach(opt => {
        opt.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const chosenId = opt.getAttribute('data-ws-id');
          const wsCfg = applyWorkspaceSelection(chosenId);
          closeWorkspacePopover();

          const currentClean = window.location.pathname.toLowerCase();
          const targetDefault = wsCfg.defaultPage;
          const targetClean = targetDefault.replace(/\.html$/i, '');
          const alreadyOnTargetWorkspace = wsCfg.itemKeys.some(k => {
            if (k === 'panel' && (currentClean === '/' || currentClean === '' || currentClean.endsWith('/panel') || currentClean.includes('panel.html'))) return true;
            return currentClean.includes(k);
          });

          if (!alreadyOnTargetWorkspace && !currentClean.includes(targetClean)) {
            const targetUrl = chrome.runtime?.getURL ? chrome.runtime.getURL(targetDefault) : targetDefault;
            window.location.href = targetUrl;
          }
        });
      });
    }

    if (wsBtn && wsPopover) {
      wsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const willOpen = !wsPopover.classList.contains('open');
        wsPopover.classList.toggle('open', willOpen);
        wsBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      });

      bindWorkspaceOptionEvents();

      document.addEventListener('click', (e) => {
        if (!wsPopover.classList.contains('open')) return;
        if (!wsPopover.contains(e.target) && !wsBtn.contains(e.target)) {
          closeWorkspacePopover();
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && wsPopover.classList.contains('open')) {
          closeWorkspacePopover();
        }
      });
    }

    // ── Xử lý Đăng xuất tài khoản từ thanh menu ──────────────────────────────
    const logoutBtn = sidebarEl.querySelector('#ntdSbLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!confirm(`Bạn có chắc muốn đăng xuất tài khoản "${username}" khỏi thiết bị này?\nBạn sẽ cần nhập lại tài khoản & mật khẩu để sử dụng.`)) {
          return;
        }
        await logoutAccount();
        window.location.href = chrome.runtime?.getURL ? chrome.runtime.getURL('activate.html') : 'activate.html';
      });
    }

    function applyRoleUpdateToSidebar(lic) {
      const nextRole = normalizeUserRole(lic?.role, lic?.username);
      if (!canRoleAccessPage(nextRole, activeKey)) {
        const fallbackUrl = chrome.runtime?.getURL ? chrome.runtime.getURL('panel.html') : 'panel.html';
        window.location.replace(fallbackUrl);
        return;
      }
      const roleChanged = nextRole !== userRole;
      userRole = nextRole;
      isAdmin = nextRole === 'admin';
      if (roleChanged && wsPopover) {
        wsPopover.innerHTML = buildWorkspacePopoverHtml(userRole, currentWorkspaceId);
        bindWorkspaceOptionEvents();
      }
      applyWorkspaceSelection(currentWorkspaceId);
    }

    function renderLicenseInfo(lic) {
      if (!lic || !lic.username) return;
      const uEl = document.getElementById('ntdSbUsername');
      const eEl = document.getElementById('ntdSbExpiry');
      const cardEl = document.getElementById('ntdSbUserCard');
      const expDate = new Date(lic.expiry);
      const days = lic.daysLeft !== undefined ? lic.daysLeft : Math.ceil((expDate - new Date()) / 86400000);
      const formatted = lic.expiryFormatted || expDate.toLocaleDateString('vi-VN');
      const dText = days > 0 ? `còn ${days} ngày` : 'Hết hạn';
      const licRole = normalizeUserRole(lic.role, lic.username);
      if (uEl) {
        uEl.innerHTML = `<span class="ntd-sb-uname-text"></span>${renderRoleBadgeHtml(licRole)}`;
        const nameSpan = uEl.querySelector('.ntd-sb-uname-text');
        if (nameSpan) nameSpan.textContent = lic.username;
        uEl.title = lic.username;
      }
      if (eEl) {
        eEl.innerHTML = `<span class="ntd-sb-expiry-date">Hạn: ${formatted}</span><span class="ntd-sb-days-pill ${days <= 7 ? 'warning' : ''}">${days > 0 ? `${days} ngày` : 'Hết hạn'}</span>`;
      }
      if (cardEl) {
        cardEl.setAttribute('data-tooltip', `Tài khoản: ${lic.username} • Hạn dùng: ${formatted} (${dText})`);
      }
      applyRoleUpdateToSidebar(lic);
    }

    // Lắng nghe cập nhật thông tin license theo thời gian thực
    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes.license && changes.license.newValue) {
          renderLicenseInfo(changes.license.newValue);
        }
      });
    }

    // Tự động kiểm tra bản quyền & phân quyền trong background mà không bao giờ chặn UI
    try {
      checkCurrentLicense(false).then(lic => {
        if (lic) {
          renderLicenseInfo(lic);
        }
      }).catch(() => { });
    } catch (_) { }

    // Xử lý bấm vào card tài khoản để đồng bộ trực tiếp hạn dùng mới từ Google Sheets
    const userCard = sidebarEl.querySelector('#ntdSbUserCard');
    let isSyncingLicense = false;
    if (userCard) {
      userCard.style.cursor = 'pointer';
      userCard.title = 'Bấm để đồng bộ hạn dùng mới nhất từ Google Sheets';
      userCard.addEventListener('click', async () => {
        if (isSyncingLicense) return;
        const eEl = document.getElementById('ntdSbExpiry');
        if (!eEl) return;
        isSyncingLicense = true;
        const oldHtml = eEl.innerHTML;
        eEl.innerHTML = '<span style="font-size:11px;color:#f97316;font-weight:600">⏳ Đang đồng bộ...</span>';
        try {
          const updated = await checkCurrentLicense(true);
          if (updated && updated.expiry) {
            renderLicenseInfo(updated);
          } else {
            eEl.innerHTML = oldHtml;
          }
        } catch (_) {
          eEl.innerHTML = oldHtml;
        } finally {
          isSyncingLicense = false;
        }
      });
    }

    // Tự động kiểm tra và đồng bộ ngầm hạn dùng mới nhất từ Google Sheets ngay sau 500ms khi mở trang
    setTimeout(async () => {
      try {
        const updated = await checkCurrentLicense(false);
        if (updated && updated.expiry) {
          renderLicenseInfo(updated);
        }
      } catch (err) {
        console.warn('Lỗi kiểm tra license ngầm:', err);
      }
    }, 500);

    // Cập nhật số liệu badge ban đầu & lắng nghe thay đổi
    updateSidebarBadges();
  }

  // 7. Khởi tạo Floating Tooltip cho các nút trên menu
  function initFloatingTooltips() {
    let tooltip = document.getElementById('ntdSbFloatingTooltip');
    if (!tooltip) {
      tooltip = document.createElement('div');
      tooltip.id = 'ntdSbFloatingTooltip';
      tooltip.className = 'ntd-sb-floating-tooltip';
      document.body.appendChild(tooltip);
    }

    const targets = document.querySelectorAll('#ntdRightSidebar [data-tooltip], #ntdSidebar [data-tooltip]');
    targets.forEach(el => {
      el.addEventListener('mouseenter', () => {
        const text = el.getAttribute('data-tooltip');
        if (!text) return;

        tooltip.textContent = text;
        const rect = el.getBoundingClientRect();
        const top = rect.top + rect.height / 2;
        const left = rect.right + 10;

        tooltip.style.top = `${top}px`;
        tooltip.style.left = `${left}px`;
        tooltip.classList.add('visible');
      });

      el.addEventListener('mouseleave', () => {
        tooltip.classList.remove('visible');
      });

      el.addEventListener('click', () => {
        tooltip.classList.remove('visible');
      });
    });

    window.addEventListener('scroll', () => {
      if (tooltip) tooltip.classList.remove('visible');
    }, { passive: true });
  }

  // 8. Cập nhật các badge số lượng tài khoản cá nhân, Fanpage, nhóm và tiến trình đang chạy theo thời gian thực (Tối ưu hiệu năng cao với Debounce)
  let _badgeDebounceTimer = null;
  let _isUpdatingBadges = false;

  async function updateSidebarBadges() {
    if (!chrome?.storage?.local || _isUpdatingBadges) return;
    _isUpdatingBadges = true;

    try {
      const data = await chrome.storage.local.get([
        'accounts',
        'groupCategories',
        'campaigns',
        'coordinator',
        'rinMaps',
        'rinZalo',
        'warmupStatus',
        'postCommentStatus',
        'isGroupScanning',
        'fbNotifications',
        'fbNotificationsOwner',
        'chotcareEnabled',
        'chotcareAlerts',
        'license'
      ]);

      const allAccs = Array.isArray(data.accounts) ? data.accounts : [];
      const personalAccs = allAccs.filter(a => a.type !== 'fanpage');
      const fanpageAccs = allAccs.filter(a => a.type === 'fanpage');

      // Badge tài khoản cá nhân
      const badgeAccounts = document.getElementById('sbBadgeAccounts');
      if (badgeAccounts) {
        if (personalAccs.length > 0) {
          badgeAccounts.textContent = personalAccs.length;
          badgeAccounts.title = `${personalAccs.length} tài khoản cá nhân đã thêm`;
          badgeAccounts.style.display = 'inline-flex';
        } else {
          badgeAccounts.style.display = 'none';
        }
      }

      // Badge Nuôi tài khoản
      const badgeWarmup = document.getElementById('sbBadgeWarmup');
      if (badgeWarmup) {
        const isWarmupRunning = Boolean(data.warmupStatus?.running);
        if (isWarmupRunning) {
          badgeWarmup.innerHTML = '<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span> Nuôi';
          badgeWarmup.title = 'Đang nuôi tài khoản tự động trong nền';
          badgeWarmup.style.display = 'inline-flex';
          badgeWarmup.style.background = '#fef3c7';
          badgeWarmup.style.color = '#b45309';
        } else if (personalAccs.length > 0) {
          badgeWarmup.textContent = 'Auto';
          badgeWarmup.title = `${personalAccs.length} tài khoản cá nhân sẵn sàng nuôi tương tác`;
          badgeWarmup.style.display = 'inline-flex';
          badgeWarmup.style.background = '';
          badgeWarmup.style.color = '';
        } else {
          badgeWarmup.style.display = 'none';
        }
      }

      // Badge CMT bài viết (Chỉ dành cho Admin)
      const badgeComments = document.getElementById('sbBadgeComments');
      if (badgeComments) {
        if (data.postCommentStatus?.running) {
          badgeComments.innerHTML = '<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span> CMT';
          badgeComments.title = 'Đang chạy CMT lại bài viết đã đăng';
          badgeComments.style.display = 'inline-flex';
          badgeComments.style.background = 'rgba(56, 189, 248, 0.2)';
          badgeComments.style.color = '#38bdf8';
        } else {
          badgeComments.textContent = 'Admin';
          badgeComments.title = 'Tính năng chỉ dành riêng cho tài khoản Admin';
          badgeComments.style.display = 'inline-block';
          badgeComments.style.background = '#ea580c';
          badgeComments.style.color = '#fff';
        }
      }

      // Badge Fanpage
      const badgeFanpages = document.getElementById('sbBadgeFanpages');
      if (badgeFanpages) {
        if (fanpageAccs.length > 0) {
          badgeFanpages.textContent = fanpageAccs.length;
          badgeFanpages.title = `${fanpageAccs.length} Fanpage đã thêm (tối đa 5 bài/ngày)`;
          badgeFanpages.style.display = 'inline-flex';
        } else {
          badgeFanpages.style.display = 'none';
        }
      }

      // Badge nhóm / danh mục
      const badgeGroups = document.getElementById('sbBadgeGroups');
      if (badgeGroups) {
        if (data.isGroupScanning) {
          badgeGroups.innerHTML = `<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span> Quét`;
          badgeGroups.title = 'Đang quét link nhóm song song trong hệ thống';
          badgeGroups.style.display = 'inline-flex';
          badgeGroups.style.background = '#fef3c7';
          badgeGroups.style.color = '#b45309';
        } else {
          const cats = Array.isArray(data.groupCategories) ? data.groupCategories : [];
          let totalGroups = 0;
          cats.forEach(c => {
            if (Array.isArray(c.groups)) totalGroups += c.groups.length;
          });

          if (cats.length > 0) {
            badgeGroups.textContent = `${cats.length} mục`;
            badgeGroups.title = `${cats.length} danh mục (${totalGroups} link nhóm)`;
            badgeGroups.style.display = 'inline-flex';
            badgeGroups.style.background = '';
            badgeGroups.style.color = '';
          } else {
            badgeGroups.style.display = 'none';
          }
        }
      }

      // Badge Thông báo Chotcare
      const badgeChotcare = document.getElementById('sbBadgeChotcare');
      if (badgeChotcare) {
        const unreadCc = Array.isArray(data.chotcareAlerts)
          ? data.chotcareAlerts.filter(a => a && !a.handled).length
          : 0;
        if (data.chotcareEnabled) {
          badgeChotcare.innerHTML = `<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span>${unreadCc > 0 ? unreadCc : 'ON'}`;
          badgeChotcare.title = unreadCc > 0
            ? `Đang quét Chotcare · ${unreadCc} thông báo chưa xem`
            : 'Đang tự động quét thông báo Chotcare';
          badgeChotcare.style.display = 'inline-flex';
          badgeChotcare.style.background = 'rgba(16, 185, 129, 0.2)';
          badgeChotcare.style.color = '#34d399';
        } else if (unreadCc > 0) {
          badgeChotcare.textContent = unreadCc > 99 ? '99+' : String(unreadCc);
          badgeChotcare.title = `${unreadCc} thông báo Chotcare chưa xem`;
          badgeChotcare.style.display = 'inline-flex';
          badgeChotcare.style.background = '#ea580c';
          badgeChotcare.style.color = '#fff';
        } else {
          badgeChotcare.textContent = 'Admin';
          badgeChotcare.title = 'Tính năng Thông báo Chotcare chỉ dành riêng cho tài khoản Admin';
          badgeChotcare.style.display = 'inline-block';
          badgeChotcare.style.background = '#ea580c';
          badgeChotcare.style.color = '#fff';
        }
      }

      // Badge Danh bạ (Google Sheet)
      const badgeContacts = document.getElementById('sbBadgeContacts');
      if (badgeContacts) {
        const cachedCnt = Number(localStorage.getItem('ntd_contacts_cache_count') || 0);
        if (cachedCnt > 0) {
          badgeContacts.textContent = `${cachedCnt}`;
          badgeContacts.title = `${cachedCnt} liên hệ trong Danh bạ Google Sheet`;
        } else {
          badgeContacts.textContent = 'Live';
        }
        badgeContacts.style.display = 'inline-flex';
      }

      // Badge quét số Google Maps
      const badgeMaps = document.getElementById('sbBadgeMaps');
      if (badgeMaps) {
        const mapRows = Array.isArray(data.rinMaps?.rows) ? data.rinMaps.rows : [];
        const phoneCount = mapRows.filter(r => r.phone && r.phone.trim()).length;
        const isMapsScanning = Boolean(data.rinMaps?.isScanning || data.rinMaps?.job);

        if (isMapsScanning) {
          badgeMaps.innerHTML = `<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span> ${phoneCount > 0 ? phoneCount : 'Quét'}`;
          badgeMaps.title = `Đang quét song song: ${phoneCount} SĐT (${mapRows.length} cơ sở)`;
          badgeMaps.style.display = 'inline-flex';
          badgeMaps.style.background = '#fef3c7';
          badgeMaps.style.color = '#b45309';
        } else if (mapRows.length > 0) {
          badgeMaps.textContent = phoneCount > 0 ? `${phoneCount} SĐT` : `${mapRows.length}`;
          badgeMaps.title = `${mapRows.length} cơ sở đã quét (${phoneCount} có số điện thoại)`;
          badgeMaps.style.display = 'inline-flex';
          badgeMaps.style.background = '';
          badgeMaps.style.color = '';
        } else {
          badgeMaps.style.display = 'none';
        }
      }

      // Badge chiến dịch đăng bài (hiển thị trạng thái đang chạy)
      const badgePanel = document.getElementById('sbBadgePanel');
      if (badgePanel) {
        let isRunning = false;
        if (data.coordinator && data.coordinator.status === 'running') {
          isRunning = true;
        } else if (data.campaigns) {
          for (const key of Object.keys(data.campaigns)) {
            if (data.campaigns[key]?.state === 'running') {
              isRunning = true;
              break;
            }
          }
        }

        if (isRunning) {
          badgePanel.innerHTML = '<span class="ntd-sb-pulse-dot" style="margin-right:2px"></span> Chạy';
          badgePanel.style.display = 'inline-flex';
          badgePanel.style.background = '#dcfce7';
          badgePanel.style.color = '#15803d';
        } else {
          badgePanel.style.display = 'none';
        }
      }

      // Badge Thông báo (Tin nhắn & bình luận chưa xử lý — cách ly theo quyền Admin/Member)
      const badgeNotifs = document.getElementById('sbBadgeNotifications');
      if (badgeNotifs) {
        const lic = data.license || activeLicense || {};
        const actorUser = normalizeNotificationOwner(lic?.username);
        const actorIsAdmin = String(lic?.role || '').toLowerCase() === 'admin' ||
          actorUser.startsWith('nguyentrucduy') ||
          ['admin', 'admin_test'].includes(actorUser);
        const storedNotifOwner = normalizeNotificationOwner(data.fbNotificationsOwner);
        const canAdoptUnowned = Boolean(actorUser && (!storedNotifOwner || storedNotifOwner === actorUser));
        const rawNotifs = Array.isArray(data.fbNotifications) ? data.fbNotifications : [];
        const visibleNotifs = filterNotificationsByViewerAccess(
          rawNotifs,
          { username: actorUser, role: actorIsAdmin ? 'admin' : 'member', isAdmin: actorIsAdmin },
          { allowUnownedLegacy: canAdoptUnowned }
        );
        const nowBadgeTs = Date.now();
        const unreadNotifs = visibleNotifs.filter(n => n && !n.deleted && n.status !== 'handled' && isNotificationRelevantToOwnPosts(n) && isNotificationWithinLast24Hours(n, nowBadgeTs)).length;
        if (unreadNotifs > 0) {
          badgeNotifs.textContent = unreadNotifs > 99 ? '99+' : String(unreadNotifs);
          badgeNotifs.title = `${unreadNotifs} tin nhắn / bình luận chưa xử lý`;
          badgeNotifs.style.display = 'inline-flex';
          badgeNotifs.style.background = '#ef4444';
          badgeNotifs.style.color = '#fff';
        } else {
          badgeNotifs.style.display = 'none';
        }
      }

      // Badge cài đặt (Zalo đang bật)
      const badgeSettings = document.getElementById('sbBadgeSettings');
      if (badgeSettings) {
        if (data.rinZalo?.enabled && data.rinZalo?.chat) {
          const isDark = document.body.classList.contains('ntd-dark-theme');
          badgeSettings.textContent = 'Zalo ON';
          badgeSettings.title = 'Đang bật nhận thông báo Zalo cá nhân';
          badgeSettings.style.display = 'inline-flex';
          badgeSettings.style.background = isDark ? 'rgba(37, 99, 235, 0.22)' : '#eff6ff';
          badgeSettings.style.color = isDark ? '#93c5fd' : '#1d4ed8';
          badgeSettings.style.borderColor = isDark ? 'rgba(59, 130, 246, 0.4)' : '#bfdbfe';
        } else {
          badgeSettings.style.display = 'none';
        }
      }
    } catch (err) {
      console.warn('Lỗi cập nhật badge sidebar:', err);
    } finally {
      _isUpdatingBadges = false;
    }
  }

  // Lắng nghe thay đổi dữ liệu từ extension để cập nhật badge ngay lập tức (Debounced 300ms)
  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local') {
        if (changes.accounts || changes.groupCategories || changes.campaigns || changes.coordinator || changes.rinMaps || changes.rinZalo || changes.warmupStatus || changes.isGroupScanning || changes.fbNotifications) {
          if (_badgeDebounceTimer) clearTimeout(_badgeDebounceTimer);
          _badgeDebounceTimer = setTimeout(updateSidebarBadges, 300);
        }
      }
    });
  }

  // Giữ Background Service Worker luôn hoạt động liên tục khi có bất kỳ trang nào của tiện ích đang mở
  function maintainWorkerKeepAlive() {
    let port = null;
    let pingInterval = null;
    function connect() {
      try {
        if (!chrome?.runtime?.connect) return;
        if (pingInterval) clearInterval(pingInterval);
        port = chrome.runtime.connect({ name: 'keepAliveWorker' });
        port.onDisconnect.addListener(() => {
          if (pingInterval) clearInterval(pingInterval);
          setTimeout(connect, 1500);
        });
        pingInterval = setInterval(() => {
          try { port?.postMessage({ type: 'PING' }); } catch (_) { }
        }, 25000);
      } catch (_) { }
    }
    connect();
  }
  maintainWorkerKeepAlive();

  // ── 9. [TELEMETRY] Tự động đồng bộ số liệu hoạt động lên Supabase cho Admin Dashboard ──
  let _lastTelemetryReport = 0;
  let _pendingTelemetryTimer = null;
  let _licenseSyncedToExt = false;

  async function detectExtensionBridgeActive() {
    if (typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.id !== 'ntd-agency-webapp') {
      return false; // Đây chính là trang nội bộ của Extension, không phải Web bridge
    }
    if (typeof document !== 'undefined' && (document.documentElement?.dataset?.ntdExtensionConnected === 'true' || window.__ntdExtensionActive)) {
      return true;
    }
    if (typeof window !== 'undefined' && window.chrome?.runtime?.sendToExtension) {
      try {
        const pong = await window.chrome.runtime.sendToExtension({ type: 'PING', probe: true });
        if (pong && pong.ok) {
          if (document.documentElement) document.documentElement.dataset.ntdExtensionConnected = 'true';
          return true;
        }
      } catch (_) { }
    }
    return false;
  }

  async function reportUserActivity(force = false, opts = {}) {
    try {
      const now = Date.now();
      // Giới hạn tần suất: Tối đa 1 lần mỗi 6 giây để không gây nghẽn mạng nhưng không bỏ sót số liệu
      if (!force && (now - _lastTelemetryReport < 6000)) {
        if (!_pendingTelemetryTimer) {
          _pendingTelemetryTimer = setTimeout(() => {
            _pendingTelemetryTimer = null;
            reportUserActivity(true, opts).catch(() => { });
          }, 6000 - (now - _lastTelemetryReport));
        }
        return;
      }
      if (_pendingTelemetryTimer) {
        clearTimeout(_pendingTelemetryTimer);
        _pendingTelemetryTimer = null;
      }
      _lastTelemetryReport = now;

      // 1. Nếu đang mở trang nội bộ của Chrome Extension: ủy quyền toàn bộ cho Service Worker (worker.js)
      // để mọi tab Extension chia sẻ 1 luồng đồng bộ duy nhất, tuyệt đối không đẩy trùng.
      const isExtensionInternalTab = Boolean(
        typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.id !== 'ntd-agency-webapp'
      );
      if (isExtensionInternalTab) {
        try {
          await chrome.runtime.sendMessage({ type: 'FLUSH_TELEMETRY' });
        } catch (_) { }
        return;
      }

      let lic = activeLicense;
      if (!lic?.username) {
        try {
          lic = JSON.parse(localStorage.getItem('ntd_store_license') || 'null');
        } catch (_) { }
      }
      if (!lic?.username && chrome?.storage?.local) {
        try {
          const st = await chrome.storage.local.get('license');
          lic = st?.license || null;
        } catch (_) { }
      }
      const username = (lic?.username || '').trim().toLowerCase();
      if (!username) return;

      const extBridged = await detectExtensionBridgeActive();
      if (extBridged && window.chrome?.runtime?.sendToExtension) {
        // Đảm bảo Extension Worker luôn biết username đang đăng nhập trên Web trước khi đẩy telemetry
        if (!_licenseSyncedToExt && lic?.username) {
          _licenseSyncedToExt = true;
          await window.chrome.runtime.sendToExtension({
            type: 'SYNC_DATA_TO_EXTENSION',
            data: { license: lic }
          }).catch(() => { _licenseSyncedToExt = false; });
        }
        window.chrome.runtime.sendToExtension({ type: 'FLUSH_TELEMETRY' }).catch(() => { });
      }

      // 2. Đồng bộ an toàn theo cơ chế sổ cái cộng dồn CAS trên Supabase
      try {
        const sb = await import('./supabase.js?v=20261226_1415');
        if (typeof sb.syncLocalTelemetryToSupabase === 'function') {
          await sb.syncLocalTelemetryToSupabase(username, {
            isWebExtensionBridged: extBridged,
            skipAccountCountsIfEmpty: !opts.allowZeroAccountCounts
          });
        }
      } catch (e) {
        console.warn('Telemetry Supabase error:', e);
      }
    } catch (err) {
      // Bỏ qua lỗi âm thầm để không ảnh hưởng luồng công việc của khách hàng
      console.warn('Telemetry update ignored:', err);
    }
  }

  // ── 10. [CLOUD DATA SYNC] Tự động đồng bộ 2 chiều dữ liệu nghiệp vụ lên Supabase ──
  let _applyingRemoteSupabaseSync = false;
  let _cloudPushTimer = null;
  let _pendingAllowReduceAccounts = false;
  const _pendingCloudSyncKeys = new Set();

  function getActiveUsernameForSync() {
    const lic = activeLicense || (() => {
      try { return JSON.parse(localStorage.getItem('ntd_store_license') || 'null'); } catch (_) { return null; }
    })();
    return (lic?.username || '').trim().toLowerCase();
  }

  async function flushPendingCloudSync() {
    const username = getActiveUsernameForSync();
    if (!username || _pendingCloudSyncKeys.size === 0) return;
    const keys = Array.from(_pendingCloudSyncKeys);
    const allowReduce = _pendingAllowReduceAccounts;
    _pendingCloudSyncKeys.clear();
    _pendingAllowReduceAccounts = false;
    try {
      const sb = await import('./supabase.js?v=20261226_1415');
      if (typeof sb.pushLocalChangesToSupabase === 'function') {
        await sb.pushLocalChangesToSupabase(username, keys, { allowReduce });
      }
    } catch (e) {
      console.warn('Cloud push sync ignored:', e?.message || e);
    }
  }

  async function runInitialCloudWorkspaceSync() {
    const username = getActiveUsernameForSync();
    if (!username) return;
    // Giảm băng thông Egress trên Supabase: không tải lại toàn bộ workspace/nhóm/SĐT nếu đã đồng bộ trong vòng 90 giây ở tab hiện tại
    const hydrateTsKey = `ntd_sb_last_hydrate_${username}`;
    try {
      const lastHydrate = Number(sessionStorage.getItem(hydrateTsKey) || 0);
      if (lastHydrate && (Date.now() - lastHydrate) < 90000) {
        return;
      }
    } catch (_) { }

    try {
      const sb = await import('./supabase.js?v=20261226_1415');
      if (typeof sb.hydrateLocalFromSupabase !== 'function') return;

      _applyingRemoteSupabaseSync = true;
      let hydrateRes = null;
      try {
        hydrateRes = await sb.hydrateLocalFromSupabase(username, { force: false });
        if (hydrateRes && hydrateRes.ok) {
          try { sessionStorage.setItem(hydrateTsKey, String(Date.now())); } catch (_) { }
          if (window.chrome?.runtime?.sendToExtension && Array.isArray(hydrateRes.updatedKeys)) {
            const syncPayload = {};
            const syncAccountKeys = ['accounts', 'deletedAccounts', 'accountGroupsList', 'deletedAccountGroups', 'accountGroupsUpdatedAt'];
            const needAccSync = hydrateRes.updatedKeys.some(k => syncAccountKeys.includes(k));
            const needZaloSync = hydrateRes.updatedKeys.includes('rinZalo');
            if (needAccSync || needZaloSync) {
              const keysToRead = [
                ...(needAccSync ? syncAccountKeys : []),
                ...(needZaloSync ? ['rinZalo'] : [])
              ];
              const stHydrated = await chrome.storage.local.get(keysToRead).catch(() => ({}));
              if (needAccSync) {
                if (Array.isArray(stHydrated.accounts)) syncPayload.accounts = stHydrated.accounts;
                if (stHydrated.deletedAccounts && typeof stHydrated.deletedAccounts === 'object') syncPayload.deletedAccounts = stHydrated.deletedAccounts;
                if (Array.isArray(stHydrated.accountGroupsList)) syncPayload.accountGroupsList = stHydrated.accountGroupsList;
                if (stHydrated.deletedAccountGroups && typeof stHydrated.deletedAccountGroups === 'object') syncPayload.deletedAccountGroups = stHydrated.deletedAccountGroups;
                if (stHydrated.accountGroupsUpdatedAt && typeof stHydrated.accountGroupsUpdatedAt === 'object') syncPayload.accountGroupsUpdatedAt = stHydrated.accountGroupsUpdatedAt;
              }
              if (needZaloSync && stHydrated?.rinZalo && typeof stHydrated.rinZalo === 'object') {
                syncPayload.rinZalo = stHydrated.rinZalo;
              }
              if (Object.keys(syncPayload).length > 0) {
                window.chrome.runtime.sendToExtension({
                  type: 'SYNC_DATA_TO_EXTENSION',
                  allowReduce: false,
                  data: syncPayload
                }).catch(() => { });
              }
            }
          }
        }
      } finally {
        setTimeout(() => { _applyingRemoteSupabaseSync = false; }, 400);
      }

      // Đẩy toàn bộ dữ liệu hiện có trên máy lên Supabase 1 lần/phiên trình duyệt để backup tập trung
      const syncFlagKey = `ntd_sb_init_sync_${username}`;
      const alreadyInitPushed = sessionStorage.getItem(syncFlagKey) === '1';
      if (!alreadyInitPushed && hydrateRes && hydrateRes.ok && typeof sb.pushLocalChangesToSupabase === 'function') {
        const pushRes = await sb.pushLocalChangesToSupabase(username);
        if (pushRes && pushRes.ok && !pushRes.needTables) {
          sessionStorage.setItem(syncFlagKey, '1');
        }
      }
    } catch (e) {
      _applyingRemoteSupabaseSync = false;
      console.warn('Initial Supabase workspace sync ignored:', e?.message || e);
    }
  }

  // Tự động đồng bộ Cloud trước, sau đó mới gửi telemetry để đảm bảo dữ liệu tài khoản đầy đủ
  setTimeout(() => {
    runInitialCloudWorkspaceSync()
      .catch(() => { })
      .finally(() => {
        reportUserActivity().catch(() => { });
      });
  }, 1500);

  // Lắng nghe thay đổi dữ liệu để gửi telemetry + đẩy ngầm thay đổi lên Supabase
  if (chrome?.storage?.onChanged) {
    let _telemetryTimer = null;
    const watchedSyncKeys = new Set([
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
      'dailyScanStats',
      'warmupConfig',
      'warmupReports',
      'rinZalo',
      'postedGroupHistory',
      'scannedGroupHistory',
      'lastScannedGroups',
      'lastSelectedCategory',
      'rinMaps',
      'rinMapsJob',
      'rinFbGroup',
      'fbNotifications'
    ]);

    // Lắng nghe sự kiện force telemetry từ các trang chức năng
    if (typeof window !== 'undefined') {
      window.ntdForceReportActivity = () => reportUserActivity(true, { allowZeroAccountCounts: false });
      window.addEventListener('ntd_force_telemetry', () => {
        reportUserActivity(true, { allowZeroAccountCounts: false }).catch(() => { });
        flushPendingCloudSync().catch(() => { });
      });
    }

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;

      if (changes.accounts || changes.dailyPostStats || changes.dailyScanStats || changes.dailyUserTelemetryLedger || changes.rinFbGroup || changes.rinMaps) {
        const newAccs = Array.isArray(changes.accounts?.newValue) ? changes.accounts.newValue : null;
        const oldAccs = Array.isArray(changes.accounts?.oldValue) ? changes.accounts.oldValue : null;
        // Nếu số lượng tài khoản giảm về 0 hoặc ít hơn trước, gửi telemetry ngay lập tức (không delay)
        const isAccountReduced = changes.accounts && (
          (newAccs && newAccs.length === 0) ||
          (oldAccs && newAccs && newAccs.length < oldAccs.length)
        );

        const hasNewDeletedTombstones = Boolean(
          changes.deletedAccounts &&
          Object.keys(changes.deletedAccounts.newValue || {}).length > Object.keys(changes.deletedAccounts.oldValue || {}).length
        );
        if (isAccountReduced) {
          if (_telemetryTimer) clearTimeout(_telemetryTimer);
          reportUserActivity(true, { allowZeroAccountCounts: hasNewDeletedTombstones || (newAccs && newAccs.length === 0 && hasNewDeletedTombstones) }).catch(() => { });
          if (!_applyingRemoteSupabaseSync && hasNewDeletedTombstones) {
            _pendingAllowReduceAccounts = true;
            _pendingCloudSyncKeys.add('accounts');
            _pendingCloudSyncKeys.add('deletedAccounts');
            if (_cloudPushTimer) clearTimeout(_cloudPushTimer);
            _cloudPushTimer = setTimeout(() => {
              flushPendingCloudSync().catch(() => { });
            }, 2500);
          }
        } else {
          if (_telemetryTimer) clearTimeout(_telemetryTimer);
          _telemetryTimer = setTimeout(() => {
            reportUserActivity().catch(() => { });
          }, 2500);
        }
      }

      if (_applyingRemoteSupabaseSync) return;
      let hasSyncChange = false;
      for (const key of Object.keys(changes)) {
        if (watchedSyncKeys.has(key)) {
          _pendingCloudSyncKeys.add(key);
          hasSyncChange = true;
        }
      }
      if (hasSyncChange) {
        if (_cloudPushTimer) clearTimeout(_cloudPushTimer);
        _cloudPushTimer = setTimeout(() => {
          flushPendingCloudSync().catch(() => { });
        }, 2500);
      }
    });
  }

  // Khởi động khi DOM sẵn sàng
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountSidebar);
  } else {
    mountSidebar();
  }
})();
