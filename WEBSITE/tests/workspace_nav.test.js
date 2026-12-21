import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WORKSPACES,
  normalizeUserRole,
  getUserRoleDisplay,
  getAvailableWorkspaces,
  canRoleAccessPage,
  resolveActivePageKey,
  resolveWorkspaceForPage,
  resolveWorkspaceForRole,
  getVisibleNavItems
} from '../workspace_nav.js';

test('WORKSPACES defines Facebook, Zalo, Data in order', () => {
  assert.deepEqual(WORKSPACES.map(w => w.id), ['facebook', 'zalo', 'data']);
  assert.deepEqual(WORKSPACES.map(w => w.label), ['Facebook', 'Zalo', 'Data']);
});

test('resolveActivePageKey maps HTML routes cleanly', () => {
  assert.equal(resolveActivePageKey('/panel.html'), 'panel');
  assert.equal(resolveActivePageKey('/comments.html'), 'comments');
  assert.equal(resolveActivePageKey('/'), 'panel');
  assert.equal(resolveActivePageKey('/accounts.html'), 'accounts');
  assert.equal(resolveActivePageKey('/warmup.html'), 'warmup');
  assert.equal(resolveActivePageKey('/fanpages.html'), 'fanpages');
  assert.equal(resolveActivePageKey('/groups.html'), 'groups');
  assert.equal(resolveActivePageKey('/zalo.html'), 'zalo');
  assert.equal(resolveActivePageKey('/chotcare.html'), 'chotcare');
  assert.equal(resolveActivePageKey('/maps.html'), 'maps');
  assert.equal(resolveActivePageKey('/contacts.html'), 'contacts');
  assert.equal(resolveActivePageKey('/settings.html'), 'settings');
  assert.equal(resolveActivePageKey('/devices.html'), 'devices');
  assert.equal(resolveActivePageKey('/manage.html'), 'manage');
});

test('resolveWorkspaceForPage binds module pages and preserves stored workspace on shared pages', () => {
  assert.equal(resolveWorkspaceForPage('panel', 'zalo'), 'facebook');
  assert.equal(resolveWorkspaceForPage('comments', 'data'), 'facebook');
  assert.equal(resolveWorkspaceForPage('groups', 'data'), 'facebook');
  assert.equal(resolveWorkspaceForPage('zalo', 'facebook'), 'zalo');
  assert.equal(resolveWorkspaceForPage('chotcare', 'facebook'), 'zalo');
  assert.equal(resolveWorkspaceForPage('maps', 'facebook'), 'data');
  assert.equal(resolveWorkspaceForPage('contacts', 'facebook'), 'data');

  assert.equal(resolveWorkspaceForPage('settings', 'zalo'), 'zalo');
  assert.equal(resolveWorkspaceForPage('devices', 'zalo'), 'zalo');
  assert.equal(resolveWorkspaceForPage('manage', 'data'), 'data');
  assert.equal(resolveWorkspaceForPage('manage', 'invalid'), 'facebook');
});

test('getVisibleNavItems filters per workspace and keeps manage visible to admin across all 3 workspaces', () => {
  const fbAdmin = getVisibleNavItems('facebook', true);
  assert.deepEqual(fbAdmin.primaryKeys, ['panel', 'comments', 'accounts', 'warmup', 'fanpages', 'groups', 'notifications']);
  assert.equal(fbAdmin.primaryKeys.includes('devices'), false);
  assert.deepEqual(fbAdmin.systemKeys, ['settings', 'manage']);

  const zaloAdmin = getVisibleNavItems('zalo', true);
  assert.deepEqual(zaloAdmin.primaryKeys, ['zalo', 'chotcare']);
  assert.deepEqual(zaloAdmin.systemKeys, ['settings', 'manage']);

  const dataAdmin = getVisibleNavItems('data', true);
  assert.deepEqual(dataAdmin.primaryKeys, ['maps', 'contacts']);
  assert.deepEqual(dataAdmin.systemKeys, ['settings', 'manage']);

  const zaloMember = getVisibleNavItems('zalo', false);
  assert.deepEqual(zaloMember.primaryKeys, ['zalo']);
  assert.equal(zaloMember.primaryKeys.includes('chotcare'), false);

  const fbMember = getVisibleNavItems('facebook', false);
  assert.deepEqual(fbMember.primaryKeys, ['panel', 'accounts', 'warmup', 'fanpages', 'groups', 'notifications']);
  assert.equal(fbMember.primaryKeys.includes('comments'), false);
  assert.deepEqual(fbMember.systemKeys, ['settings']);
});

test('intern role (Thực tập sinh) exposes only allowed Facebook & Data items and hides everything else', () => {
  assert.equal(normalizeUserRole('intern', 'tts_01'), 'intern');
  assert.equal(normalizeUserRole('Thực tập sinh', 'tts_01'), 'intern');
  assert.equal(normalizeUserRole('intern', 'admin'), 'admin');
  assert.equal(getUserRoleDisplay('intern').shortLabel, 'Thực tập sinh');

  // Available workspaces exclude Zalo completely
  assert.deepEqual(getAvailableWorkspaces('intern').map(w => w.id), ['facebook', 'data']);
  assert.deepEqual(getAvailableWorkspaces('member').map(w => w.id), ['facebook', 'zalo', 'data']);

  // Facebook workspace for intern: only Đăng bài, Quản lý tài khoản, Nuôi tài khoản, Quản lý Fanpage, Quản lý nhóm
  const fbIntern = getVisibleNavItems('facebook', 'intern');
  assert.deepEqual(fbIntern.primaryKeys, ['panel', 'accounts', 'warmup', 'fanpages', 'groups']);
  assert.equal(fbIntern.primaryKeys.includes('comments'), false);
  assert.equal(fbIntern.primaryKeys.includes('notifications'), false);
  assert.deepEqual(fbIntern.systemKeys, []);

  // Data workspace for intern: only Quét data (maps), no Danh bạ (contacts), no Settings/Manage
  const dataIntern = getVisibleNavItems('data', 'intern');
  assert.deepEqual(dataIntern.primaryKeys, ['maps']);
  assert.equal(dataIntern.primaryKeys.includes('contacts'), false);
  assert.deepEqual(dataIntern.systemKeys, []);

  // Attempting to select Zalo workspace coerces back to Facebook allowed items
  assert.equal(resolveWorkspaceForRole('intern', 'zalo', 'zalo'), 'facebook');
  const zaloFallbackIntern = getVisibleNavItems('zalo', 'intern');
  assert.equal(zaloFallbackIntern.workspace.id, 'facebook');
  assert.deepEqual(zaloFallbackIntern.primaryKeys, ['panel', 'accounts', 'warmup', 'fanpages', 'groups']);

  // Direct URL access guards
  for (const allowed of ['panel', 'accounts', 'warmup', 'fanpages', 'groups', 'maps']) {
    assert.equal(canRoleAccessPage('intern', allowed), true, `Expected intern access to ${allowed}`);
  }
  for (const blocked of ['comments', 'notifications', 'zalo', 'chotcare', 'contacts', 'settings', 'devices', 'manage']) {
    assert.equal(canRoleAccessPage('intern', blocked), false, `Expected intern blocked from ${blocked}`);
  }
  assert.equal(canRoleAccessPage('member', 'zalo'), true);
  assert.equal(canRoleAccessPage('member', 'chotcare'), false);
  assert.equal(canRoleAccessPage('member', 'manage'), false);
  assert.equal(canRoleAccessPage('member', 'comments'), false);
  assert.equal(canRoleAccessPage('member', 'dashboard'), false);
  assert.equal(canRoleAccessPage('admin', 'manage'), true);
  assert.equal(canRoleAccessPage('admin', 'comments'), true);
  assert.equal(canRoleAccessPage('admin', 'dashboard'), true);
  assert.equal(canRoleAccessPage('admin', 'chotcare'), true);
});
