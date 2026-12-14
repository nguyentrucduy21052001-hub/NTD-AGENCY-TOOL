import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPhonesFromText,
  normalizeFacebookTargetUrl,
  buildNotificationKey,
  normalizeNotificationItem,
  markNotificationsDeleted,
  mergeFacebookNotifications,
  countUnreadNotifications,
  filterFacebookNotifications,
  buildNotificationAccountSummaries,
  formatInteractionZaloMessage
} from '../fb_notifications_helper.js';

test('extractPhonesFromText extracts +84, 0xxx and spaced/dotted Vietnamese phone numbers', () => {
  const phones = extractPhonesFromText('Ib tư vấn giúp mình +84 912 345 678 hoặc 0943.413.246, gọi 0338-016-253');
  assert.deepEqual(phones, ['0912345678', '0943413246', '0338016253']);
  assert.deepEqual(extractPhonesFromText('Không có số'), []);
});

test('normalizeFacebookTargetUrl strips tracking params while preserving comment/notif/story ids', () => {
  const cleaned = normalizeFacebookTargetUrl('https://www.facebook.com/groups/123/posts/456/?comment_id=789&__cft__[0]=abc&ref=notif');
  assert.equal(cleaned, 'https://www.facebook.com/groups/123/posts/456/?comment_id=789');

  const rel = normalizeFacebookTargetUrl('/messages/t/100012345/?ref=bookmarks');
  assert.equal(rel, 'https://www.facebook.com/messages/t/100012345/');

  assert.equal(normalizeFacebookTargetUrl('https://evil.example.com/phish'), '');
});

test('mergeFacebookNotifications dedupes, preserves handled/zaloNotifiedAt and filters deleted items', () => {
  const existing = [
    normalizeNotificationItem({
      id: 'n1',
      type: 'comment',
      accountId: 'acc1',
      accountName: 'Nick A',
      senderName: 'Khách A',
      snippet: 'Giá sao shop 0912345678',
      status: 'handled',
      zaloNotifiedAt: 1700000000000,
      createdAt: 1000,
      updatedAt: 1000
    }),
    normalizeNotificationItem({
      id: 'n_del',
      type: 'message',
      accountId: 'acc1',
      accountName: 'Nick A',
      senderName: 'Khách X',
      snippet: 'Spam',
      deleted: true,
      createdAt: 900,
      updatedAt: 900
    })
  ];

  const incoming = [
    {
      id: 'n1',
      type: 'comment',
      accountId: 'acc1',
      accountName: 'Nick A',
      senderName: 'Khách A',
      snippet: 'Giá sao shop 0912345678',
      status: 'unread',
      createdAt: 2000,
      updatedAt: 2000
    },
    {
      id: 'n_del',
      type: 'message',
      accountId: 'acc1',
      accountName: 'Nick A',
      senderName: 'Khách X',
      snippet: 'Spam',
      createdAt: 2100,
      updatedAt: 2100
    },
    {
      type: 'message',
      accountId: 'acc2',
      accountName: 'Nick B',
      senderName: 'Minh Tâm',
      snippet: 'Cho mình lắp wifi ở Đà Nẵng 0987654321',
      targetUrl: 'https://www.facebook.com/messages/t/999',
      createdAt: 3000,
      updatedAt: 3000
    }
  ];

  const { merged, newlyAdded } = mergeFacebookNotifications(existing, incoming);
  assert.equal(newlyAdded.length, 1);
  assert.equal(newlyAdded[0].accountId, 'acc2');
  assert.deepEqual(newlyAdded[0].phones, ['0987654321']);

  const activeMerged = merged.filter(x => !x.deleted);
  assert.equal(activeMerged.length, 2);
  const kept = activeMerged.find(x => x.id === 'n1');
  assert.ok(kept);
  assert.equal(kept.status, 'handled');
  assert.equal(kept.zaloNotifiedAt, 1700000000000);
  const tomb = merged.find(x => x.id === 'n_del');
  assert.ok(tomb && tomb.deleted === true);

  // Rescan with the same deleted n_del must neither resurrect nor re-trigger Zalo Bot
  const rescan = mergeFacebookNotifications(merged, [{
    id: 'n_del',
    type: 'message',
    accountId: 'acc1',
    accountName: 'Nick A',
    senderName: 'Khách X',
    snippet: 'Spam',
    createdAt: 4000,
    updatedAt: 4000
  }]);
  assert.equal(rescan.newlyAdded.length, 0);
  assert.equal(filterFacebookNotifications(rescan.merged).some(x => x.id === 'n_del'), false);

  const afterClear = markNotificationsDeleted(activeMerged, x => x.status === 'handled');
  assert.equal(afterClear.find(x => x.id === 'n1')?.deleted, true);
  assert.equal(filterFacebookNotifications(afterClear).length, 1);
});

test('filterFacebookNotifications, countUnreadNotifications and buildNotificationAccountSummaries work per nick', () => {
  const items = [
    normalizeNotificationItem({
      id: '1',
      type: 'message',
      accountId: 'a1',
      accountName: 'Nguyễn Văn A',
      senderName: 'Linh',
      snippet: 'Tư vấn giúp em 0905111222',
      status: 'unread',
      createdAt: 100
    }),
    normalizeNotificationItem({
      id: '2',
      type: 'comment',
      accountId: 'a1',
      accountName: 'Nguyễn Văn A',
      senderName: 'Hùng',
      snippet: 'Ib giá ạ',
      status: 'handled',
      createdAt: 90
    }),
    normalizeNotificationItem({
      id: '3',
      type: 'comment',
      accountId: 'a2',
      accountName: 'Page Wifi',
      accountType: 'fanpage',
      senderName: 'Trang',
      snippet: 'Lắp đặt khu vực nào?',
      status: 'unread',
      createdAt: 80
    })
  ];

  assert.equal(countUnreadNotifications(items), 2);
  assert.equal(filterFacebookNotifications(items, { accountId: 'a1' }).length, 2);
  assert.equal(filterFacebookNotifications(items, { accountId: 'a1', phoneOnly: true }).length, 1);
  assert.equal(filterFacebookNotifications(items, { type: 'comment', status: 'unread' }).length, 1);
  assert.equal(filterFacebookNotifications(items, { query: '0905111222' }).length, 1);

  const summaries = buildNotificationAccountSummaries(items);
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].accountId, 'a1');
  assert.equal(summaries[0].unread, 1);
  assert.equal(summaries[0].messages, 1);
  assert.equal(summaries[0].comments, 1);
  assert.equal(summaries[1].accountType, 'fanpage');
});

test('buildNotificationKey creates stable fallback key and formatInteractionZaloMessage formats cleanly', () => {
  const k1 = buildNotificationKey({
    type: 'comment',
    accountId: 'acc1',
    targetUrl: 'https://www.facebook.com/groups/1/posts/2/?comment_id=3&__cft__[0]=xyz',
    senderName: 'Lan',
    snippet: 'Bao nhiêu?'
  });
  const k2 = buildNotificationKey({
    type: 'comment',
    accountId: 'acc1',
    targetUrl: 'https://www.facebook.com/groups/1/posts/2/?comment_id=3&__cft__[0]=different',
    senderName: 'Lan',
    snippet: 'Bao nhiêu?'
  });
  assert.equal(k1, k2);

  const msg = formatInteractionZaloMessage([
    normalizeNotificationItem({
      id: 'm1',
      type: 'message',
      accountId: 'a1',
      accountName: 'Nick A',
      senderName: 'Khách 1',
      snippet: 'Liên hệ 0912345678',
      targetUrl: 'https://www.facebook.com/messages/t/111'
    }),
    normalizeNotificationItem({
      id: 'c1',
      type: 'comment',
      accountId: 'a2',
      accountName: 'Page B',
      accountType: 'fanpage',
      senderName: 'Khách 2',
      snippet: 'Ib ạ',
      targetUrl: 'https://www.facebook.com/posts/222'
    })
  ]);
  assert.match(msg, /1 TIN NHẮN & 1 BÌNH LUẬN MỚI/);
  assert.match(msg, /Nick: Nick A/);
  assert.match(msg, /Page: Page B/);
  assert.match(msg, /0912345678/);

  const pinItem = normalizeNotificationItem({
    type: 'pin',
    pinStatus: 'missing_pin',
    accountId: 'acc_pin_1',
    accountName: 'Nick E2EE',
    senderName: 'Messenger yêu cầu Mã PIN',
    snippet: 'Vào Quản lý tài khoản để lưu Mã PIN 6 số.'
  });
  assert.equal(pinItem.id, 'pin|acc_pin_1|missing_pin');
  assert.equal(pinItem.type, 'pin');
  assert.equal(pinItem.targetUrl, 'https://www.facebook.com/messages/');
  const pinSummary = buildNotificationAccountSummaries([pinItem]);
  assert.equal(pinSummary[0].pinAlerts, 1);
  assert.equal(pinSummary[0].messages, 0);
  const pinZaloMsg = formatInteractionZaloMessage([pinItem]);
  assert.match(pinZaloMsg, /1 CẢNH BÁO MÃ PIN MỚI/);
  assert.match(pinZaloMsg, /Kẹt Mã PIN/);
  assert.match(pinZaloMsg, /Nick E2EE/);
});
