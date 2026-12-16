import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WORKSPACES,
  resolveActivePageKey,
  resolveWorkspaceForPage,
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
  assert.deepEqual(zaloAdmin.primaryKeys, ['zalo']);
  assert.deepEqual(zaloAdmin.systemKeys, ['settings', 'manage']);

  const dataAdmin = getVisibleNavItems('data', true);
  assert.deepEqual(dataAdmin.primaryKeys, ['maps', 'contacts']);
  assert.deepEqual(dataAdmin.systemKeys, ['settings', 'manage']);

  const fbMember = getVisibleNavItems('facebook', false);
  assert.deepEqual(fbMember.systemKeys, ['settings']);
});
