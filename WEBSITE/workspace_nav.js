/**
 * NTD Agency - Workspace Navigation Registry (workspace_nav.js)
 * Quản lý 3 phân hệ chính (Facebook, Zalo, Data) và nhóm Hệ thống (Cài đặt, Quản trị & Phân quyền).
 */

export const WORKSPACES = [
  {
    id: 'facebook',
    label: 'Facebook',
    description: 'Đăng bài, Nick, Fanpage, Nhóm',
    sectionTitle: 'FACEBOOK AUTOMATION',
    defaultPage: 'panel.html',
    itemKeys: ['panel', 'comments', 'accounts', 'warmup', 'fanpages', 'groups', 'notifications']
  },
  {
    id: 'zalo',
    label: 'Zalo',
    description: 'Quản lý tài khoản, Sim Trắng & Thông báo Chotcare',
    sectionTitle: 'HỆ SINH THÁI ZALO',
    defaultPage: 'zalo.html',
    itemKeys: ['zalo', 'chotcare']
  },
  {
    id: 'data',
    label: 'Data',
    description: 'Quét data & Danh bạ Google Sheet',
    sectionTitle: 'KHAI THÁC DỮ LIỆU',
    defaultPage: 'maps.html',
    itemKeys: ['maps', 'contacts']
  }
];

export const VALID_WORKSPACE_IDS = WORKSPACES.map(w => w.id);

export const SYSTEM_ITEM_KEYS = ['settings', 'manage'];

export const ADMIN_ONLY_ITEM_KEYS = ['manage', 'comments', 'dashboard', 'chotcare'];

export const INTERN_ALLOWED_ITEM_KEYS = ['panel', 'accounts', 'warmup', 'fanpages', 'groups', 'maps'];
export const INTERN_ALLOWED_WORKSPACES = ['facebook', 'data'];

export function normalizeUserRole(role = '', username = '') {
  const r = String(role || '').trim().toLowerCase();
  const u = String(username || '').trim().toLowerCase();
  if (r === 'admin' || u.startsWith('nguyentrucduy') || ['admin', 'admin_test'].includes(u)) {
    return 'admin';
  }
  if (r === 'intern' || r === 'thuc_tap_sinh' || r === 'thực tập sinh') {
    return 'intern';
  }
  return 'member';
}

export function resolveRoleArg(roleOrIsAdmin = false, username = '') {
  if (typeof roleOrIsAdmin === 'boolean') {
    return roleOrIsAdmin ? 'admin' : 'member';
  }
  return normalizeUserRole(roleOrIsAdmin, username);
}

export function getUserRoleDisplay(role = 'member') {
  const normalized = normalizeUserRole(role);
  if (normalized === 'admin') {
    return { role: 'admin', label: 'Quản trị viên (Admin)', shortLabel: 'Admin', icon: '👑' };
  }
  if (normalized === 'intern') {
    return { role: 'intern', label: 'Thực tập sinh', shortLabel: 'Thực tập sinh', icon: '🎓' };
  }
  return { role: 'member', label: 'Thành viên (Member)', shortLabel: 'Thành viên', icon: '👤' };
}

export function getWorkspaceConfig(workspaceId) {
  return WORKSPACES.find(w => w.id === workspaceId) || WORKSPACES[0];
}

export function getAvailableWorkspaces(roleOrIsAdmin = false) {
  const role = resolveRoleArg(roleOrIsAdmin);
  if (role === 'intern') {
    return WORKSPACES.filter(w => INTERN_ALLOWED_WORKSPACES.includes(w.id));
  }
  return WORKSPACES;
}

export function canRoleAccessPage(roleOrIsAdmin = false, activeKey = 'panel') {
  const role = resolveRoleArg(roleOrIsAdmin);
  if (role === 'admin') return true;
  if (ADMIN_ONLY_ITEM_KEYS.includes(activeKey)) return false;
  if (role === 'intern') return INTERN_ALLOWED_ITEM_KEYS.includes(activeKey);
  return true;
}

export function resolveActivePageKey(pathname = '') {
  const path = String(pathname || '').toLowerCase();
  if (path.includes('comment')) return 'comments';
  if (path.includes('notif')) return 'notifications';
  if (path.includes('group')) return 'groups';
  if (path.includes('warmup')) return 'warmup';
  if (path.includes('fanpage')) return 'fanpages';
  if (path.includes('account')) return 'accounts';
  if (path.includes('map')) return 'maps';
  if (path.includes('contact')) return 'contacts';
  if (path.includes('chotcare')) return 'chotcare';
  if (path.includes('zalo')) return 'zalo';
  if (path.includes('setting')) return 'settings';
  if (path.includes('manage')) return 'manage';
  if (path.includes('dashboard')) return 'dashboard';
  if (path.includes('device')) return 'devices';
  return 'panel';
}

export function resolveWorkspaceForPage(activeKey, storedWorkspace = 'facebook') {
  const fallback = VALID_WORKSPACE_IDS.includes(storedWorkspace) ? storedWorkspace : 'facebook';
  for (const ws of WORKSPACES) {
    if (ws.itemKeys.includes(activeKey)) {
      return ws.id;
    }
  }
  return fallback;
}

export function resolveWorkspaceForRole(roleOrIsAdmin = false, activeKey = 'panel', storedWorkspace = 'facebook') {
  const role = resolveRoleArg(roleOrIsAdmin);
  const resolved = resolveWorkspaceForPage(activeKey, storedWorkspace);
  if (role === 'intern' && !INTERN_ALLOWED_WORKSPACES.includes(resolved)) {
    return 'facebook';
  }
  return resolved;
}

export function getVisibleNavItems(workspaceId, roleOrIsAdmin = false) {
  const role = resolveRoleArg(roleOrIsAdmin);
  const safeWsId = (role === 'intern' && !INTERN_ALLOWED_WORKSPACES.includes(workspaceId))
    ? 'facebook'
    : workspaceId;
  const ws = getWorkspaceConfig(safeWsId);
  if (role === 'intern') {
    return {
      workspace: ws,
      primaryKeys: ws.itemKeys.filter(k => INTERN_ALLOWED_ITEM_KEYS.includes(k) && !ADMIN_ONLY_ITEM_KEYS.includes(k)),
      systemKeys: []
    };
  }
  return {
    workspace: ws,
    primaryKeys: role === 'admin'
      ? [...ws.itemKeys]
      : ws.itemKeys.filter(k => !ADMIN_ONLY_ITEM_KEYS.includes(k)),
    systemKeys: role === 'admin' ? ['settings', 'manage'] : ['settings']
  };
}
