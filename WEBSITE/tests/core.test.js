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
