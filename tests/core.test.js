import {test} from 'node:test';import assert from 'node:assert/strict';import {groups,validate,snapshotOpenEditBox,restoreOpenEditBox,classifyGroupPostFailure,removeGroupUrlFromLines,removeGroupUrlFromCollectionData} from '../core.js';
test('chuẩn hóa, bỏ trùng và query',()=>assert.deepEqual(groups('https://facebook.com/groups/abc?ref=share\nhttps://www.facebook.com/groups/abc/'),['https://www.facebook.com/groups/abc/']));
test('từ chối host giả, link bài và nhóm hệ thống',()=>{for(const u of ['https://facebook.com.evil.com/groups/a','http://facebook.com/groups/a','https://www.facebook.com/groups/a/posts/123','https://www.facebook.com/groups/feed','javascript:alert(1)',''])assert.throws(()=>groups(u));});
test('kiểm tra nội dung, chế độ, khoảng cách',()=>{const d={links:'https://facebook.com/groups/a',text:'Xin chào',gap:180,mode:'preview'};assert.equal(validate(d).urls.length,1);for(const patch of [{text:''},{gap:NaN},{gap:0},{mode:'invalid'}])assert.throws(()=>validate({...d,...patch}));});

test('snapshotOpenEditBox and restoreOpenEditBox preserve open gear panel and unsaved edits across re-renders', () => {
  const makeField = (cls, value) => ({ classList: [cls], value });
  const oldBox = {
    id: 'editBox_acc1',
    style: { display: 'block' },
    fields: [
      makeField('edit-name', 'Truong Sang (dang sua)'),
      makeField('edit-proxy', '1.2.3.4:8080:u:p'),
      makeField('edit-messenger-pin', '654321')
    ],
    querySelectorAll: () => oldBox.fields
  };
  const oldList = {
    querySelector: s => (s === '#editBox_acc1' ? oldBox : null),
    querySelectorAll: s => (s === '.acc-edit-box' ? [oldBox] : [])
  };

  const snap = snapshotOpenEditBox(oldList, 'acc1');
  assert.equal(snap.id, 'acc1');
  assert.equal(snap.fields['edit-name'], 'Truong Sang (dang sua)');
  assert.equal(snap.fields['edit-messenger-pin'], '654321');

  const newFieldMap = {
    '.edit-name': makeField('edit-name', 'Truong Sang'),
    '.edit-proxy': makeField('edit-proxy', ''),
    '.edit-messenger-pin': makeField('edit-messenger-pin', '')
  };
  const newBox = {
    id: 'editBox_acc1',
    style: { display: 'none' },
    querySelector: s => newFieldMap[s] || null
  };
  const newList = {
    querySelector: s => (s === '#editBox_acc1' ? newBox : null)
  };

  assert.equal(restoreOpenEditBox(newList, snap), true);
  assert.equal(newBox.style.display, 'block');
  assert.equal(newFieldMap['.edit-name'].value, 'Truong Sang (dang sua)');
  assert.equal(newFieldMap['.edit-proxy'].value, '1.2.3.4:8080:u:p');
  assert.equal(newFieldMap['.edit-messenger-pin'].value, '654321');
});

test('classifyGroupPostFailure distinguishes group-level issues from account/session/rate-limit errors', () => {
  // Lỗi từ phía Group -> phải xóa
  assert.deepEqual(
    classifyGroupPostFailure({ status: 'skipped', note: 'Bỏ qua: Chỉ quản trị viên mới có quyền đăng bài trong nhóm này.' }),
    { shouldRemoveGroup: true, isGlobalGroupDefect: true, reasonCategory: 'global_group_defect' }
  );
  assert.deepEqual(
    classifyGroupPostFailure({ status: 'skipped', note: 'Bỏ qua: Nhóm Mua & Bán (chỉ có nút "Bán gì đó", không hỗ trợ đăng bài thường).' }),
    { shouldRemoveGroup: true, isGlobalGroupDefect: true, reasonCategory: 'global_group_defect' }
  );
  assert.deepEqual(
    classifyGroupPostFailure({ status: 'skipped', note: 'Bỏ qua: Chưa tham gia nhóm (cần tham gia nhóm trước khi đăng).' }),
    { shouldRemoveGroup: true, isGlobalGroupDefect: false, reasonCategory: 'per_account_group_restriction' }
  );
  assert.deepEqual(
    classifyGroupPostFailure({ status: 'error', note: 'Trang nhóm không tồn tại, đã bị xóa hoặc đổi địa chỉ.' }),
    { shouldRemoveGroup: true, isGlobalGroupDefect: true, reasonCategory: 'global_group_defect' }
  );

  // Lỗi từ tài khoản/Cookie/Rate limit/mất mạng -> tuyệt đối KHÔNG xóa group
  assert.equal(classifyGroupPostFailure({ status: 'blocked', note: 'We limit how often you can post', rateLimited: true }).shouldRemoveGroup, false);
  assert.equal(classifyGroupPostFailure({ status: 'error', authExpired: true, note: 'Tài khoản Facebook chưa đăng nhập' }).shouldRemoveGroup, false);
  assert.equal(classifyGroupPostFailure({ status: 'error', accountMismatch: true, note: 'Lệch tài khoản Facebook' }).shouldRemoveGroup, false);
  assert.equal(classifyGroupPostFailure({ status: 'unknown', note: 'Tab Facebook không phản hồi hoặc đã bị đóng khi quay lại nhóm.' }).shouldRemoveGroup, false);
});

test('removeGroupUrlFromCollectionData cleans accounts, categories, draft, and scheduled jobs cleanly', () => {
  const target = 'https://www.facebook.com/groups/deadgroup/';
  const keep = 'https://www.facebook.com/groups/goodgroup/';

  const res = removeGroupUrlFromCollectionData({
    groupUrl: 'https://facebook.com/groups/deadgroup?ref=share',
    accountId: 'acc1',
    isGlobalGroupDefect: true,
    accounts: [
      { id: 'acc1', name: 'Nick 1', categoryIds: ['cat1'], groups: `${target}\n${keep}` },
      { id: 'acc2', name: 'Nick 2', categoryIds: ['cat2'], groups: `${target}\n${keep}` }
    ],
    groupCategories: [
      { id: 'cat1', name: 'Danh mục 1', links: `${target}\n${keep}` },
      { id: 'cat2', name: 'Danh mục 2', links: `${target}` }
    ],
    draft: {
      links: `${target}\n${keep}`,
      groupSourceMode: 'shared',
      accountGroups: { acc1: `${target}\n${keep}` },
      slotAccountGroups: { acc1: target },
      posts: [{ id: 1, slotAccountGroups: { acc1: `${target}\n${keep}` } }]
    },
    scheduledPostJobs: [
      {
        id: 'sch1',
        completed: false,
        state: 'pending',
        payloadSnapshot: {
          links: `${target}\n${keep}`,
          accountGroups: { acc1: target }
        }
      }
    ]
  });

  assert.equal(res.removedAny, true);
  assert.equal(res.accounts[0].groups, keep);
  assert.equal(res.accounts[1].groups, keep);
  assert.equal(res.groupCategories[0].links, keep);
  assert.equal(res.groupCategories[1].links, '');
  assert.equal(res.draft.links, keep);
  assert.equal(res.draft.accountGroups.acc1, keep);
  assert.equal(res.draft.slotAccountGroups.acc1, '');
  assert.equal(res.draft.posts[0].slotAccountGroups.acc1, keep);
  assert.equal(res.scheduledPostJobs[0].payloadSnapshot.links, keep);
  assert.equal(res.scheduledPostJobs[0].payloadSnapshot.accountGroups.acc1, '');
  assert.equal(removeGroupUrlFromLines(`${keep}\n${target}`, target).nextText, keep);
});

test('RELOGIN helpers detect auth-expired notes and merge ACC ĐĂNG NHẬP LẠI isolation respecting resolves', async () => {
  const { RELOGIN_ACCOUNT_GROUP, isAuthExpiredFailureNote, isAccountReloginRequired, mergeIsolatedAccountsFromSource } = await import('../core.js');
  assert.equal(RELOGIN_ACCOUNT_GROUP, 'ACC ĐĂNG NHẬP LẠI');
  assert.equal(isAuthExpiredFailureNote('Tài khoản "Trương Quân" hết hạn phiên và tự động đăng nhập lại thất bại: Đăng nhập quá thời gian'), true);
  assert.equal(isAuthExpiredFailureNote('Hết thời gian chờ xác minh 2FA. Tab Facebook vẫn giữ mở'), true);
  assert.equal(isAuthExpiredFailureNote('', true), true);
  assert.equal(isAuthExpiredFailureNote('Nhóm yêu cầu duyệt bài'), false);
  assert.equal(isAuthExpiredFailureNote('Proxy lỗi 407 ERR_TUNNEL_CONNECTION_FAILED'), false);

  assert.equal(isAccountReloginRequired({ reloginRequired: true, reloginFlaggedAt: 100 }), true);
  assert.equal(isAccountReloginRequired({ reloginRequired: true, reloginFlaggedAt: 100, reloginResolvedAt: 200 }), false);

  const src = [{ id: 'a1', accountGroup: RELOGIN_ACCOUNT_GROUP, reloginRequired: true, reloginFlaggedAt: 1000, reloginReason: 'hết hạn phiên', previousReloginGroup: 'Đăng Bài' }];
  const merged = mergeIsolatedAccountsFromSource([{ id: 'a1', accountGroup: 'Đăng Bài' }], src, 5000);
  assert.equal(merged.changed, true);
  assert.equal(merged.accounts[0].accountGroup, RELOGIN_ACCOUNT_GROUP);
  assert.equal(merged.accounts[0].previousReloginGroup, 'Đăng Bài');
  assert.equal(merged.accounts[0].reloginRequired, true);

  const resolved = mergeIsolatedAccountsFromSource([{ id: 'a1', accountGroup: 'Đăng Bài', reloginResolvedAt: 2000 }], src, 5000);
  assert.equal(resolved.changed, false);
  assert.equal(resolved.accounts[0].accountGroup, 'Đăng Bài');
});

test('auto-join group helpers clamp 10%-100% rate, compute quota, and enforce campaign quota', async () => {
  const { normalizeAutoJoinGroupRate, computeAutoJoinQuota, shouldAllowAutoJoinOnJob } = await import('../core.js');
  assert.equal(normalizeAutoJoinGroupRate(undefined), 30);
  assert.equal(normalizeAutoJoinGroupRate(5), 10);
  assert.equal(normalizeAutoJoinGroupRate(150), 100);
  assert.equal(normalizeAutoJoinGroupRate(40), 40);

  assert.equal(computeAutoJoinQuota(0, 50), 0);
  assert.equal(computeAutoJoinQuota(20, 10), 2);
  assert.equal(computeAutoJoinQuota(20, 30), 6);
  assert.equal(computeAutoJoinQuota(20, 100), 20);
  assert.equal(computeAutoJoinQuota(3, 10), 1);

  assert.equal(shouldAllowAutoJoinOnJob({ autoJoinGroup: false, autoJoinGroupRate: 100, jobs: [{}, {}], autoJoinedCount: 0 }), false);
  assert.equal(shouldAllowAutoJoinOnJob({ autoJoinGroup: true, autoJoinGroupRate: 50, jobs: [{}, {}], autoJoinedCount: 0 }), true);
  assert.equal(shouldAllowAutoJoinOnJob({ autoJoinGroup: true, autoJoinGroupRate: 50, jobs: [{}, {}], autoJoinedCount: 1 }), false);
  assert.equal(shouldAllowAutoJoinOnJob({ autoJoinGroup: true, autoJoinGroupRate: 100, jobs: [{}, {}], autoJoinedCount: 1 }), true);
  assert.equal(shouldAllowAutoJoinOnJob({ autoJoinGroup: true, autoJoinGroupRate: 100, jobs: [{}, {}], autoJoinedCount: 2 }), false);
});

test('parseProxyString enforces strict ports and handles mixed colon+whitespace auth formats without dropping credentials', async () => {
  const { parseProxyString, normalizeProxyString } = await import('../core.js');

  // Mixed host:port + space + user pass (Excel/chat paste)
  const mixed1 = parseProxyString('160.250.59.145:30146 user1 pass1');
  assert.ok(mixed1);
  assert.equal(mixed1.host, '160.250.59.145');
  assert.equal(mixed1.port, 30146);
  assert.equal(mixed1.username, 'user1');
  assert.equal(mixed1.password, 'pass1');
  assert.equal(normalizeProxyString('160.250.59.145:30146 user1 pass1'), '160.250.59.145:30146:user1:pass1');

  // Mixed host:port + space + user:pass
  const mixed2 = parseProxyString('1.2.3.4:8080\tmyuser:mypass');
  assert.ok(mixed2);
  assert.equal(mixed2.host, '1.2.3.4');
  assert.equal(mixed2.port, 8080);
  assert.equal(mixed2.username, 'myuser');
  assert.equal(mixed2.password, 'mypass');

  // Mixed host:port + space + password containing "::" must NOT collapse "::"
  const mixedDoubleColon = parseProxyString('1.2.3.4:8080 user:p::ss');
  assert.ok(mixedDoubleColon);
  assert.equal(mixedDoubleColon.host, '1.2.3.4');
  assert.equal(mixedDoubleColon.port, 8080);
  assert.equal(mixedDoubleColon.username, 'user');
  assert.equal(mixedDoubleColon.password, 'p::ss');

  // Mixed host:port + space + user@mail.com + Pass@123
  const mixedWithAt = parseProxyString('1.2.3.4:8080 user@mail.com Pass@123');
  assert.ok(mixedWithAt);
  assert.equal(mixedWithAt.host, '1.2.3.4');
  assert.equal(mixedWithAt.port, 8080);
  assert.equal(mixedWithAt.username, 'user@mail.com');
  assert.equal(mixedWithAt.password, 'Pass@123');

  // Invalid trailing chars in port must be rejected (never silently parsed by parseInt)
  assert.equal(parseProxyString('1.2.3.4:8080abc'), null);
  assert.equal(parseProxyString('1.2.3.4:99999'), null);
  assert.equal(parseProxyString('1.2.3.4:0'), null);
  assert.equal(parseProxyString('user:pass@1.2.3.4:8080xyz'), null);
});

test('selectExpiredAccountsForBatchRelogin filters only ACC DANG NHAP LAI accounts, resolves fanpage parent, and splits missing credentials', async () => {
  const { selectExpiredAccountsForBatchRelogin, restoreAccountAfterBatchRelogin, RELOGIN_ACCOUNT_GROUP } = await import('../core.js');
  const accounts = [
    { id: 'healthy-1', name: 'Nick Khoe', type: 'personal', fbId: '1001', email: 'a@b.com', password: 'p1', accountGroup: 'Spam 1', reloginRequired: false },
    { id: 'exp-1', name: 'Quan Minh', type: 'personal', fbId: '1002', email: '036468', password: 'p2', twoFactor: '2FAKEY', accountGroup: RELOGIN_ACCOUNT_GROUP, previousReloginGroup: 'Spam 1', reloginRequired: true, reloginFlaggedAt: 1000 },
    { id: 'exp-nopass', name: 'Cookie Only', type: 'personal', fbId: '1003', email: '', password: '', accountGroup: RELOGIN_ACCOUNT_GROUP, reloginRequired: true, reloginFlaggedAt: 1000 },
    { id: 'parent-1', name: 'Anh Tu', type: 'personal', fbId: '1004', email: '093478', password: 'p4', accountGroup: 'Spam 1', reloginRequired: false },
    { id: 'fp-1', name: 'An Giang', type: 'fanpage', pageId: '9999', cookies: 'c_user=1004; xs=old', accountGroup: RELOGIN_ACCOUNT_GROUP, previousReloginGroup: 'Fanpage 1', reloginRequired: true, reloginFlaggedAt: 2000 }
  ];

  const sel = selectExpiredAccountsForBatchRelogin(accounts);
  assert.equal(sel.totalExpired, 3);
  assert.deepEqual(sel.eligible.map(a => a.id), ['exp-1', 'parent-1']);
  assert.deepEqual(sel.missingCredentials.map(a => a.id), ['exp-nopass']);

  // Restore personal account exp-1 -> returns to Spam 1, clears relogin flags, and does NOT fabricate a newer accountGroupUpdatedAt
  const r1 = restoreAccountAfterBatchRelogin(accounts, 'exp-1', { cookies: 'c_user=1002; xs=fresh1', cUser: '1002', token: 'EAAG_1' }, 5000);
  assert.equal(r1.updated, true);
  assert.equal(r1.restoredGroup, 'Spam 1');
  const exp1 = accounts.find(a => a.id === 'exp-1');
  assert.equal(exp1.accountGroup, 'Spam 1');
  assert.equal(exp1.reloginRequired, false);
  assert.equal(exp1.reloginResolvedAt, 5000);
  assert.equal(exp1.accountGroupUpdatedAt || 0, 0, 'Restoring previousReloginGroup must NOT stamp now onto accountGroupUpdatedAt');

  // Restore parent-1 -> also clears child fanpage fp-1 via cookie c_user match!
  const r2 = restoreAccountAfterBatchRelogin(accounts, 'parent-1', { cookies: 'c_user=1004; xs=fresh4', cUser: '1004' }, 6000);
  assert.equal(r2.updated, true);
  const fp1 = accounts.find(a => a.id === 'fp-1');
  assert.equal(fp1.accountGroup, 'Fanpage 1');
  assert.equal(fp1.reloginRequired, false);
  assert.equal(fp1.cookies, 'c_user=1004; xs=fresh4');
});

test('accounts.html and accounts.js wire 1-click expired-accounts relogin with Stop button and failFastOnChallenge', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../accounts.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../accounts.js', import.meta.url), 'utf8');

  assert.match(html, /id="autoReloginExpiredBtn"/);
  assert.match(html, /id="autoReloginExpiredCount"/);
  assert.match(html, /id="stopAutoReloginBtn"/);
  assert.match(js, /selectExpiredAccountsForBatchRelogin/);
  assert.match(js, /restoreAccountAfterBatchRelogin/);
  assert.match(js, /failFastOnChallenge:\s*mode === 'expired'/);
  assert.match(js, /clearReloginCooldown:\s*true/);
});
