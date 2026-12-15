import {test} from 'node:test';import assert from 'node:assert/strict';import {groups,validate,snapshotOpenEditBox,restoreOpenEditBox} from '../core.js';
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
