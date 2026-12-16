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
