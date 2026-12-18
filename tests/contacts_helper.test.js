import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeContactPhone,
  formatPhoneDisplay,
  detectPhoneCarrier,
  extractProvinceFromAddress,
  parseGvizResponseText,
  buildContactsSummary,
  filterContacts,
  isSameOwnerAccount,
  filterContactsByPermission,
  canEditContact,
  canDeleteContact,
  canShareContact,
  getContactShareRecipients,
  isContactSharedWithUser,
  applyContactEdits,
  getContactStatusMeta,
  filterDeletedContacts,
  buildContactsGvizUrl,
  getContactAgeDays,
  isContactOverdue
} from '../contacts_helper.js';

const SAMPLE_GVIZ = `/*O_o*/
__ntdSheetCb_1({"version":"0.6","reqId":"0","status":"ok","sig":"1151686195","table":{"cols":[{"id":"A","label":"STT","type":"number"},{"id":"B","label":"Họ và tên","type":"string"},{"id":"C","label":"Số điện thoại","type":"string"},{"id":"D","label":"Mã lần lưu","type":"string"},{"id":"E","label":"Địa chỉ","type":"string"},{"id":"F","label":"Ngày nhập","type":"date"},{"id":"G","label":"Ngày nhập gốc","type":"string"},{"id":"H","label":"Người nhập","type":"string"}],"rows":[{"c":[{"v":1.0,"f":"1"},{"v":"Ng Trúc Duy"},{"v":"0905152331"},{"v":"b0deb38a-3a3c-4a7b-82f1-2aaaa11afaa2"},{"v":"121, Huỳnh Thúc Kháng, Phường Diên Hồng, Gia Lai"},{"v":"Date(2026,11,13)","f":"13/12/2026 · 1 liên hệ"},{"v":"2026-12-13"},{"v":"TRUC DUY"}]},{"c":[{"v":2.0,"f":"2"},{"v":"Trương Văn Hiểu"},{"v":"0905669919"},{"v":"0dda5515-ae1a-4009-a66d-7d4fe777a1dc"},{"v":"45, Ngo thì nhậm, Phường Hòa Khánh, Đà Nẵng"},{"v":"Date(2026,11,14)","f":"14/12/2026 · 1 liên hệ"},{"v":"2026-12-14"},{"v":"dng_rinnd2"}]}]}});`;

test('parseGvizResponseText extracts normalized contacts, carriers, and provinces', () => {
  const parsed = parseGvizResponseText(SAMPLE_GVIZ);
  assert.equal(parsed.sig, '1151686195');
  assert.equal(parsed.contacts.length, 2);

  assert.equal(parsed.contacts[0].name, 'Ng Trúc Duy');
  assert.equal(parsed.contacts[0].phone, '0905152331');
  assert.equal(parsed.contacts[0].phoneFormatted, '0905 152 331');
  assert.equal(parsed.contacts[0].carrier, 'MobiFone');
  assert.equal(parsed.contacts[0].province, 'Gia Lai');
  assert.equal(parsed.contacts[0].dateIso, '2026-12-13');
  assert.equal(parsed.contacts[0].dateDisplay, '13/12/2026');
  assert.equal(parsed.contacts[0].enteredBy, 'TRUC DUY');

  assert.equal(parsed.contacts[1].province, 'Đà Nẵng');
  assert.equal(parsed.contacts[1].enteredBy, 'dng_rinnd2');
});

test('phone helpers handle +84, missing leading zero, formatting, and carriers', () => {
  assert.equal(normalizeContactPhone('+84 905 152 331'), '0905152331');
  assert.equal(normalizeContactPhone('987654321'), '0987654321');
  assert.equal(formatPhoneDisplay('0987654321'), '0987 654 321');
  assert.equal(detectPhoneCarrier('0987654321'), 'Viettel');
  assert.equal(detectPhoneCarrier('0912345678'), 'VinaPhone');
  assert.equal(extractProvinceFromAddress('45 Lê Duẩn, TP. Đà Nẵng, Việt Nam'), 'Đà Nẵng');
});

test('buildContactsSummary and filterContacts compute accurate KPIs and slices', () => {
  const { contacts } = parseGvizResponseText(SAMPLE_GVIZ);
  const summary = buildContactsSummary(contacts, '2026-12-14');
  assert.equal(summary.totalContacts, 2);
  assert.equal(summary.todayCount, 1);
  assert.equal(summary.contributorCount, 2);
  assert.equal(summary.provinceCount, 2);

  const byOwner = filterContacts(contacts, { contributor: 'dng_rinnd2' });
  assert.equal(byOwner.length, 1);
  assert.equal(byOwner[0].name, 'Trương Văn Hiểu');

  const bySearch = filterContacts(contacts, { query: 'gia lai' });
  assert.equal(bySearch.length, 1);
  assert.equal(bySearch[0].name, 'Ng Trúc Duy');

  const sortedNewest = filterContacts(contacts, { sort: 'newest' });
  assert.equal(sortedNewest[0].dateIso, '2026-12-14');
});

test('buildContactsSummary and filterContacts support claim status and claimant filtering', () => {
  const { contacts } = parseGvizResponseText(SAMPLE_GVIZ);
  const claimsMap = {
    [contacts[0].key]: {
      contactKey: contacts[0].key,
      claimedBy: 'dng_rinnd2',
      claimedAt: '2026-12-14T03:50:00Z'
    }
  };

  const summary = buildContactsSummary(contacts, '2026-12-14', claimsMap);
  assert.equal(summary.claimedCount, 1);
  assert.equal(summary.unclaimedCount, 1);

  assert.equal(filterContacts(contacts, { claimStatus: 'claimed' }, claimsMap).length, 1);
  assert.equal(filterContacts(contacts, { claimStatus: 'unclaimed' }, claimsMap).length, 1);
  assert.equal(filterContacts(contacts, { claimStatus: 'mine', currentUser: 'dng_rinnd2' }, claimsMap).length, 1);
  assert.equal(filterContacts(contacts, { claimStatus: 'mine', currentUser: 'other_user' }, claimsMap).length, 0);
  assert.equal(filterContacts(contacts, { query: 'dng_rinnd2' }, claimsMap).length, 2);
});

test('permission and header-row filtering enforce admin-all, member-own, delete rights, and skip header row', () => {
  const gvizUrl = buildContactsGvizUrl();
  assert.ok(gvizUrl.includes('headers=1'));

  const headerOnlyGviz = `/*O_o*/
__cb({"version":"0.6","status":"ok","sig":"1","table":{"cols":[{"id":"A","label":""},{"id":"B","label":""},{"id":"C","label":""},{"id":"D","label":""},{"id":"E","label":""},{"id":"F","label":""},{"id":"G","label":""},{"id":"H","label":""}],"rows":[{"c":[{"v":"STT"},{"v":"Họ và tên"},{"v":"Số điện thoại"},{"v":"Mã lần lưu"},{"v":"Địa chỉ"},{"v":"Ngày nhập"},{"v":"Ngày nhập gốc"},{"v":"Người nhập"}]}]}});`;
  assert.equal(parseGvizResponseText(headerOnlyGviz).contacts.length, 0);

  const { contacts } = parseGvizResponseText(SAMPLE_GVIZ);
  assert.equal(isSameOwnerAccount('rinnd2', 'dng_rinnd2'), true);
  assert.equal(isSameOwnerAccount('dng_rinnd2', 'TRUC DUY'), false);

  // Admin sees everything and can delete everything
  const adminActor = { username: 'dng_duynt121', isAdmin: true };
  assert.equal(filterContactsByPermission(contacts, adminActor).length, 2);
  assert.equal(canDeleteContact(contacts[0], adminActor), true);
  assert.equal(canDeleteContact(contacts[1], adminActor), true);

  // Member sees and deletes only own entries (supports dng_ prefix tolerance)
  const memberActor = { username: 'rinnd2', isAdmin: false };
  const memberVisible = filterContactsByPermission(contacts, memberActor);
  assert.equal(memberVisible.length, 1);
  assert.equal(memberVisible[0].enteredBy, 'dng_rinnd2');
  assert.equal(canDeleteContact(contacts[0], memberActor), false);
  assert.equal(canDeleteContact(contacts[1], memberActor), true);

  // Soft-deleted contacts are excluded
  const afterDelete = filterDeletedContacts(contacts, { [contacts[1].key]: { deletedBy: 'dng_rinnd2' } });
  assert.equal(afterDelete.length, 1);
  assert.equal(afterDelete[0].enteredBy, 'TRUC DUY');

  // Column 9 Fanpage parsing, summary, and filtering
  const withFanpageGviz = `/*O_o*/
__cb({"version":"0.6","status":"ok","sig":"2","table":{"cols":[{"id":"A","label":"STT"},{"id":"B","label":"Họ và tên"},{"id":"C","label":"Số điện thoại"},{"id":"D","label":"Mã lần lưu"},{"id":"E","label":"Địa chỉ"},{"id":"F","label":"Ngày nhập"},{"id":"G","label":"Ngày nhập gốc"},{"id":"H","label":"Người nhập"},{"id":"I","label":"Fanpage"}],"rows":[{"c":[{"v":1},{"v":"My Lệ"},{"v":"0338016253"},{"v":"fp-1"},{"v":"Hòa Vang, Đà Nẵng"},{"v":"14/12/2026"},{"v":"2026-12-14"},{"v":"dng_duynt121"},{"v":"Lắp WIFI Đà Nẵng"}]},{"c":[{"v":2},{"v":"Ng Trúc Duy"},{"v":"0905152331"},{"v":"fp-2"},{"v":"Diên Hồng, Gia Lai"},{"v":"14/12/2026"},{"v":"2026-12-14"},{"v":"dng_duynt121"},{"v":"Lắp WIFI Gia Lai"}]}]}});`;
  const parsedFp = parseGvizResponseText(withFanpageGviz);
  assert.equal(parsedFp.contacts[0].fanpage, 'Lắp WIFI Đà Nẵng');
  assert.equal(parsedFp.contacts[1].fanpage, 'Lắp WIFI Gia Lai');
  const sumFp = buildContactsSummary(parsedFp.contacts, '2026-12-14');
  assert.equal(sumFp.fanpageCount, 2);
  assert.equal(sumFp.fanpageCounts['Lắp WIFI Đà Nẵng'], 1);
  assert.equal(filterContacts(parsedFp.contacts, { fanpage: 'Lắp WIFI Đà Nẵng' }).length, 1);
  assert.equal(filterContacts(parsedFp.contacts, { query: 'gia lai' }).length, 1);
});

test('getContactAgeDays, isContactOverdue, summary overdueCount, and overdue filter flag entries older than 3 days', () => {
  const todayIso = '2026-12-14';
  const datedContacts = [
    { key: 'd0', name: 'Hôm nay', phone: '0901000000', rawPhone: '0901000000', address: '', province: '', fanpage: '', enteredBy: 'a', batchId: 'd0', stt: 1, dateIso: '2026-12-14', dateDisplay: '14/12/2026' },
    { key: 'd3', name: 'Đúng 3 ngày', phone: '0902000000', rawPhone: '0902000000', address: '', province: '', fanpage: '', enteredBy: 'a', batchId: 'd3', stt: 2, dateIso: '2026-12-11', dateDisplay: '11/12/2026' },
    { key: 'd4', name: 'Quá 3 ngày (4d)', phone: '0903000000', rawPhone: '0903000000', address: '', province: '', fanpage: '', enteredBy: 'a', batchId: 'd4', stt: 3, dateIso: '2026-12-10', dateDisplay: '10/12/2026' },
    { key: 'd5', name: 'Quá 3 ngày (DMY)', phone: '0904000000', rawPhone: '0904000000', address: '', province: '', fanpage: '', enteredBy: 'a', batchId: 'd5', stt: 4, dateIso: '', dateDisplay: '09/12/2026' }
  ];

  assert.equal(getContactAgeDays(datedContacts[0], todayIso), 0);
  assert.equal(getContactAgeDays(datedContacts[1], todayIso), 3);
  assert.equal(getContactAgeDays(datedContacts[2], todayIso), 4);
  assert.equal(getContactAgeDays(datedContacts[3], todayIso), 5);

  assert.equal(isContactOverdue(datedContacts[0], todayIso), false);
  assert.equal(isContactOverdue(datedContacts[1], todayIso), false);
  assert.equal(isContactOverdue(datedContacts[2], todayIso), true);
  assert.equal(isContactOverdue(datedContacts[3], todayIso), true);

  const summary = buildContactsSummary(datedContacts, todayIso, {});
  assert.equal(summary.overdueCount, 2);

  const overdueList = filterContacts(datedContacts, { claimStatus: 'overdue', todayIso }, {});
  assert.deepEqual(overdueList.map(c => c.key), ['d4', 'd5']);
});

test('parseGvizResponseText extracts Ghi chú column and supports searching by note', () => {
  const withNoteGviz = `/*O_o*/
__cb({"version":"0.6","status":"ok","sig":"3","table":{"cols":[{"id":"A","label":"STT"},{"id":"B","label":"Họ và tên"},{"id":"C","label":"Số điện thoại"},{"id":"D","label":"Mã lần lưu"},{"id":"E","label":"Địa chỉ"},{"id":"F","label":"Ngày nhập"},{"id":"G","label":"Ngày nhập gốc"},{"id":"H","label":"Người nhập"},{"id":"I","label":"Fanpage"},{"id":"J","label":"Ghi chú"}],"rows":[{"c":[{"v":1},{"v":"Nguyễn Ngân"},{"v":"0962008617"},{"v":"n-1"},{"v":"5, ấp 2, Xã Mỹ Thành, Đồng Tháp"},{"v":"15/12/2026"},{"v":"2026-12-15"},{"v":"dng_linhpna"},{"v":"FPT Telecom - CN Đồng Tháp"},{"v":"LinhPNA (07/12/2026 14:16): kH chưa xây nhà xong"}]},{"c":[{"v":2},{"v":"Họ và tên"},{"v":"Số điện thoại"},{"v":"Mã lần lưu"},{"v":"Địa chỉ"},{"v":"Ngày nhập"},{"v":"Ngày nhập gốc"},{"v":"Người nhập"},{"v":"Fanpage"},{"v":"Ghi chú"}]}]}});`;

  const parsed = parseGvizResponseText(withNoteGviz);
  assert.equal(parsed.contacts.length, 1);
  assert.equal(parsed.contacts[0].name, 'Nguyễn Ngân');
  assert.equal(parsed.contacts[0].fanpage, 'FPT Telecom - CN Đồng Tháp');
  assert.equal(parsed.contacts[0].note, 'LinhPNA (07/12/2026 14:16): kH chưa xây nhà xong');

  assert.equal(filterContacts(parsed.contacts, { query: 'xây nhà xong' }).length, 1);
  assert.equal(filterContacts(parsed.contacts, { query: 'không khớp' }).length, 0);
});

test('canEditContact, applyContactEdits, status metadata, and status filtering work accurately', () => {
  const { contacts } = parseGvizResponseText(SAMPLE_GVIZ);
  const claimsMap = {
    [contacts[0].key]: {
      contactKey: contacts[0].key,
      claimedBy: 'dng_rinnd2',
      claimedAt: '2026-12-16T01:00:00Z'
    }
  };

  // Admin can edit all; Member can edit own-entered or claimed data, not unrelated data
  assert.equal(canEditContact(contacts[0], { username: 'dng_duynt121', isAdmin: true }, claimsMap[contacts[0].key]), true);
  assert.equal(canEditContact(contacts[0], { username: 'rinnd2', isAdmin: false }, claimsMap[contacts[0].key]), true);
  assert.equal(canEditContact(contacts[0], { username: 'dng_other', isAdmin: false }, claimsMap[contacts[0].key]), false);
  assert.equal(canEditContact(contacts[1], { username: 'rinnd2', isAdmin: false }, null), true);

  const edited = applyContactEdits(contacts, {
    [contacts[0].key]: {
      name: 'Nguyễn Trúc Duy',
      phone: '+84 988 111 222',
      address: '100 Lê Lợi, TP. Đà Nẵng',
      fanpage: 'FPT Telecom - CN Đà Nẵng',
      note: 'Đã gọi tư vấn gói Sky',
      leadStatus: 'Hẹn lịch lắp đặt',
      editedBy: 'dng_rinnd2',
      editedAt: '2026-12-16T02:00:00Z'
    }
  });

  assert.equal(edited[0].name, 'Nguyễn Trúc Duy');
  assert.equal(edited[0].phone, '0988111222');
  assert.equal(edited[0].carrier, 'Viettel');
  assert.equal(edited[0].province, 'Đà Nẵng');
  assert.equal(edited[0].fanpage, 'FPT Telecom - CN Đà Nẵng');
  assert.equal(edited[0].note, 'Đã gọi tư vấn gói Sky');
  assert.equal(edited[0].leadStatus, 'Hẹn lịch lắp đặt');
  assert.equal(edited[1].leadStatus, '');

  const sum = buildContactsSummary(edited, '2026-12-16', claimsMap);
  assert.equal(sum.statusCounts['Hẹn lịch lắp đặt'], 1);

  assert.equal(filterContacts(edited, { leadStatus: 'Hẹn lịch lắp đặt' }, claimsMap).length, 1);
  assert.equal(filterContacts(edited, { leadStatus: '__unset__' }, claimsMap).length, 1);
  assert.equal(filterContacts(edited, { query: 'hẹn lịch' }, claimsMap).length, 1);
  assert.equal(getContactStatusMeta('Đã chốt đơn').tone, 'won');
  assert.equal(getContactStatusMeta('').tone, 'unset');
});

test('contact sharing permissions, visibility, edit rights, and shared filters work accurately', () => {
  const { contacts } = parseGvizResponseText(SAMPLE_GVIZ);
  // contacts[0] enteredBy: 'TRUC DUY', contacts[1] enteredBy: 'dng_rinnd2'
  const sharesMap = {
    [contacts[1].key]: {
      contactKey: contacts[1].key,
      sharedWith: ['hoangdtm3'],
      sharedBy: 'dng_rinnd2',
      sharedAt: '2026-12-17T02:00:00Z'
    }
  };

  assert.deepEqual(getContactShareRecipients(sharesMap[contacts[1].key]), ['hoangdtm3']);
  assert.equal(isContactSharedWithUser(sharesMap[contacts[1].key], 'dng_hoangdtm3'), true);
  assert.equal(isContactSharedWithUser(sharesMap[contacts[1].key], 'other_user'), false);

  const recipientActor = { username: 'dng_hoangdtm3', isAdmin: false };
  const ownerActor = { username: 'rinnd2', isAdmin: false };
  const outsiderActor = { username: 'dng_other', isAdmin: false };
  const adminActor = { username: 'dng_duynt121', isAdmin: true };

  // Recipient sees shared contact; outsider sees none; owner sees own
  assert.deepEqual(filterContactsByPermission(contacts, recipientActor, sharesMap).map(c => c.key), [contacts[1].key]);
  assert.equal(filterContactsByPermission(contacts, outsiderActor, sharesMap).length, 0);
  assert.deepEqual(filterContactsByPermission(contacts, ownerActor, sharesMap).map(c => c.key), [contacts[1].key]);

  // Share authority belongs only to owner or admin
  assert.equal(canShareContact(contacts[1], ownerActor), true);
  assert.equal(canShareContact(contacts[1], adminActor), true);
  assert.equal(canShareContact(contacts[1], recipientActor), false);

  // Shared recipient can edit status/note, but cannot delete owner's data
  assert.equal(canEditContact(contacts[1], recipientActor, null, sharesMap[contacts[1].key]), true);
  assert.equal(canEditContact(contacts[1], outsiderActor, null, sharesMap[contacts[1].key]), false);
  assert.equal(canDeleteContact(contacts[1], recipientActor), false);

  // Filter shared_in, shared_out, and search by shared recipient name
  assert.deepEqual(
    filterContacts(contacts, { claimStatus: 'shared_in', currentUser: 'dng_hoangdtm3' }, {}, sharesMap).map(c => c.key),
    [contacts[1].key]
  );
  assert.equal(filterContacts(contacts, { claimStatus: 'shared_in', currentUser: 'dng_rinnd2' }, {}, sharesMap).length, 0);
  assert.deepEqual(
    filterContacts(contacts, { claimStatus: 'shared_out', currentUser: 'rinnd2' }, {}, sharesMap).map(c => c.key),
    [contacts[1].key]
  );
  assert.equal(filterContacts(contacts, { query: 'hoangdtm3' }, {}, sharesMap).length, 1);
});

test('parseGvizResponseText throws clear Vietnamese error when sheet returns HTML instead of JSON', () => {
  assert.throws(
    () => parseGvizResponseText('<!doctype html><html><body>Sign in</body></html>'),
    /Không đọc được dữ liệu Google Sheet/i
  );
});
