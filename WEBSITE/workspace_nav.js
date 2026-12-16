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
    description: 'Quản lý tài khoản & Sim Trắng',
    sectionTitle: 'HỆ SINH THÁI ZALO',
    defaultPage: 'zalo.html',
    itemKeys: ['zalo']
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

export function getWorkspaceConfig(workspaceId) {
  return WORKSPACES.find(w => w.id === workspaceId) || WORKSPACES[0];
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

export function getVisibleNavItems(workspaceId, isAdmin = false) {
  const ws = getWorkspaceConfig(workspaceId);
  return {
    workspace: ws,
    primaryKeys: [...ws.itemKeys],
    systemKeys: isAdmin ? ['settings', 'manage'] : ['settings']
  };
}
