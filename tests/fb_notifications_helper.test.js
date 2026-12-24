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
  buildNotificationOwnerSummaries,
  buildNotificationCompositeKey,
  filterNotificationsByViewerAccess,
  mergeNotificationsAcrossOwners,
  isAdminNotificationActor,
  extractPostIdentityFromUrl,
  isOwnPostCommentText,
  isNoisySystemMessage,
  isNotificationRelevantToOwnPosts,
  parseNotificationTimeLabelAgeMs,
  resolveNotificationEventTimestamp,
  formatNotificationRelativeTime,
  isNotificationWithinLast24Hours,
  isNotificationOlderThanRetention,
  pruneExpiredNotifications,
  extractCommentBodyFromNotifText,
  hasGenericNotificationPreviewOnly,
  isSameDayNotificationDuplicate,
  dedupeDailyNotifications,
  sanitizeNotificationGroupName,
  extractGroupNameFromNotifText,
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

test('RBAC: Admin sees all owners notifications while Member only sees their own', () => {
  const nUserA = normalizeNotificationItem({
    id: 'msg_shared_id',
    ownerUsername: 'dng_linhpna',
    type: 'message',
    accountId: 'acc_1',
    accountName: 'Nick Linh',
    senderName: 'Khách A',
    snippet: 'Tư vấn gói mạng 0911222333',
    status: 'unread',
    updatedAt: 5000
  });
  const nUserB = normalizeNotificationItem({
    id: 'msg_shared_id',
    ownerUsername: 'dng_hongdta3',
    type: 'comment',
    accountId: 'acc_1',
    accountName: 'Nick Hồng',
    senderName: 'Khách B',
    snippet: 'Giá bao nhiêu shop',
    status: 'handled',
    updatedAt: 4000
  });
  const nLegacy = normalizeNotificationItem({
    id: 'legacy_1',
    type: 'message',
    accountId: 'acc_legacy',
    accountName: 'Nick Cũ',
    senderName: 'Khách Cũ',
    snippet: 'Hello',
    updatedAt: 3000
  });
  const nDeleted = normalizeNotificationItem({
    id: 'del_1',
    ownerUsername: 'dng_linhpna',
    deleted: true,
    updatedAt: 6000
  });

  assert.equal(isAdminNotificationActor({ role: 'admin', username: 'dng_duynt121' }), true);
  assert.equal(isAdminNotificationActor({ role: 'member', username: 'dng_linhpna' }), false);

  // Combine via mergeNotificationsAcrossOwners — same id under two owners must NOT collide
  const aggregated = mergeNotificationsAcrossOwners([
    { ownerUsername: 'dng_linhpna', items: [nUserA, nDeleted] },
    { ownerUsername: 'dng_hongdta3', items: [nUserB] },
    { ownerUsername: '', items: [nLegacy] }
  ]);
  assert.equal(aggregated.length, 3);
  assert.equal(buildNotificationCompositeKey(nUserA), 'dng_linhpna|msg_shared_id');
  assert.equal(buildNotificationCompositeKey(nUserB), 'dng_hongdta3|msg_shared_id');

  // Member only sees own notifications (no cross-user leak and no unowned when disabled)
  const linhOnly = filterFacebookNotifications([nUserA, nUserB, nLegacy], {
    viewerActor: { username: 'DNG_LinhPNA', role: 'member' },
    allowUnownedLegacy: false
  });
  assert.deepEqual(linhOnly.map(x => x.ownerUsername), ['dng_linhpna']);

  // Member cannot bypass filter via ownerUsername filter param
  const linhHack = filterFacebookNotifications([nUserA, nUserB], {
    viewerActor: { username: 'dng_linhpna', role: 'member' },
    ownerUsername: 'dng_hongdta3'
  });
  assert.equal(linhHack.length, 0);

  // Admin sees all owners and can filter by ownerUsername or composite account key
  const adminAll = filterFacebookNotifications(aggregated, {
    viewerActor: { username: 'dng_duynt121', role: 'admin' }
  });
  assert.equal(adminAll.length, 3);

  const adminFilterHong = filterFacebookNotifications(aggregated, {
    viewerActor: { username: 'dng_duynt121', role: 'admin' },
    ownerUsername: 'dng_hongdta3'
  });
  assert.equal(adminFilterHong.length, 1);
  assert.equal(adminFilterHong[0].senderName, 'Khách B');

  const adminFilterCompositeAcc = filterFacebookNotifications(aggregated, {
    viewerActor: { username: 'dng_duynt121', role: 'admin' },
    accountId: 'dng_linhpna|acc_1'
  });
  assert.equal(adminFilterCompositeAcc.length, 1);
  assert.equal(adminFilterCompositeAcc[0].senderName, 'Khách A');

  // Owner summaries & Admin per-account summaries
  const ownerSummaries = buildNotificationOwnerSummaries(aggregated);
  assert.equal(ownerSummaries[0].ownerUsername, 'dng_linhpna');
  assert.equal(ownerSummaries[0].unread, 1);

  const accSummaries = buildNotificationAccountSummaries([nUserA, nUserB], [], { isAdmin: true });
  assert.equal(accSummaries.length, 2);
  assert.equal(new Set(accSummaries.map(s => s.key)).size, 2);

  // Strictly block empty/missing viewer actor for non-admin
  assert.deepEqual(filterNotificationsByViewerAccess([nUserA], { username: '', role: 'member' }), []);
});

test('own-post comment filter and system Messenger noise filter strip irrelevant alerts', () => {
  // Own post comment phrasing (VI + EN + Fanpage + direct reply to your own comment)
  assert.equal(isOwnPostCommentText('Hoàng Nam đã bình luận về bài viết của bạn: Tư vấn giúp mình'), true);
  assert.equal(isOwnPostCommentText('Lắp Đặt Internet Đà Nẵng đã trả lời bình luận mà bạn đưa ra cho thước phim của họ. 4 giờ'), true);
  assert.equal(isOwnPostCommentText('Khách B đã trả lời bình luận của bạn: Ib mình với'), true);
  assert.equal(isOwnPostCommentText('John commented on your post: Price?'), true);
  assert.equal(isOwnPostCommentText('Jane replied to your comment: Check inbox'), true);
  assert.equal(isOwnPostCommentText('Minh Anh đã bình luận về bài viết của FPT Telecom - CN An Giang', 'FPT Telecom - CN An Giang', 'fanpage'), true);

  // Foreign posts, @everyone bulk tags, approvals, reactions must be rejected
  assert.equal(isOwnPostCommentText('Hoàng Nam đã bình luận về bài viết của Trần Bảo trong Hội Thuê Nhà'), false);
  assert.equal(isOwnPostCommentText('Hoàng Nam đã bình luận về một bài viết trong Hội Cho Thuê'), false);
  assert.equal(isOwnPostCommentText('Quản trị viên đã nhắc đến mọi người (@everyone) trong một bình luận'), false);
  assert.equal(isOwnPostCommentText('Quản trị viên đã duyệt bài viết của bạn'), false);
  assert.equal(isOwnPostCommentText('Lan Anh đã bày tỏ cảm xúc về bài viết của bạn'), false);

  // Tracked post ID fallback matches even if snippet wording is generic
  const trackedPostIdsByAccount = new Map([['acc_1', new Set(['999888777'])]]);
  const pid = extractPostIdentityFromUrl('https://www.facebook.com/groups/12345/posts/999888777/?comment_id=55');
  assert.equal(pid, '999888777');

  const ownCmt = normalizeNotificationItem({
    id: 'cmt_own',
    type: 'comment',
    accountId: 'acc_1',
    accountName: 'Quân Minh',
    senderName: 'Khách A',
    snippet: 'Khách A đã bình luận về bài viết của bạn: Cho hỏi gói cước',
    targetUrl: 'https://www.facebook.com/groups/1/posts/111/?comment_id=1'
  });
  const trackedCmt = normalizeNotificationItem({
    id: 'cmt_tracked',
    type: 'comment',
    accountId: 'acc_1',
    accountName: 'Quân Minh',
    senderName: 'Khách Tracked',
    snippet: 'Khách Tracked đã bình luận: Inbox giá',
    targetUrl: 'https://www.facebook.com/groups/12345/posts/999888777/?comment_id=55'
  });
  const foreignCmt = normalizeNotificationItem({
    id: 'cmt_foreign',
    type: 'comment',
    accountId: 'acc_1',
    accountName: 'Quân Minh',
    senderName: 'Khách Lạ',
    snippet: 'Khách Lạ đã bình luận về bài viết của Trần Bình trong nhóm ABC',
    targetUrl: 'https://www.facebook.com/groups/1/posts/222/?comment_id=2'
  });

  // Messenger E2EE system banners, large group chats, and "Active now" artifacts
  const e2eeMsg = normalizeNotificationItem({
    id: 'msg_e2ee',
    type: 'message',
    accountId: 'acc_1',
    senderName: 'Quang Minh',
    snippet: 'Tin nhắn chưa đọc: Tin nhắn và cuộc gọi được bảo mật bằng tính năng mã hóa đầu cuối.'
  });
  const groupChatMsg = normalizeNotificationItem({
    id: 'msg_grp',
    type: 'message',
    accountId: 'acc_1',
    senderName: 'Lâm Võ, Phan Hằng, Diên Nguyên Diên, Sơn Giang, others',
    snippet: 'Unread message: Út sent an attachment.'
  });
  const activeNowMsg = normalizeNotificationItem({
    id: 'msg_active',
    type: 'message',
    accountId: 'acc_1',
    senderName: 'Active now',
    snippet: 'Pv Chung'
  });
  const realCustomerMsg = normalizeNotificationItem({
    id: 'msg_real',
    type: 'message',
    accountId: 'acc_1',
    senderName: 'Anh Minh',
    snippet: 'Mình cần lắp wifi ở Long Xuyên 0912345678'
  });

  assert.equal(isNoisySystemMessage(e2eeMsg), true);
  assert.equal(isNoisySystemMessage(groupChatMsg), true);
  assert.equal(isNoisySystemMessage(activeNowMsg), true);
  assert.equal(isNoisySystemMessage(realCustomerMsg), false);

  assert.equal(isNotificationRelevantToOwnPosts(ownCmt, { trackedPostIdsByAccount }), true);
  assert.equal(isNotificationRelevantToOwnPosts(trackedCmt, { trackedPostIdsByAccount }), true);
  assert.equal(isNotificationRelevantToOwnPosts(foreignCmt, { trackedPostIdsByAccount }), false);

  const filtered = filterFacebookNotifications(
    [ownCmt, trackedCmt, foreignCmt, e2eeMsg, groupChatMsg, activeNowMsg, realCustomerMsg],
    { ownPostsOnly: true, trackedPostIdsByAccount }
  );
  assert.deepEqual(filtered.map(x => x.id), ['cmt_own', 'cmt_tracked', 'msg_real']);
});

test('24-hour notification age filter excludes older items based on timeLabel and timestamp', () => {
  const now = 1_800_000_000_000;
  const freshMin = normalizeNotificationItem({ id: 'f1', timeLabel: '11 phút trước', updatedAt: now - 600_000 }, now);
  const freshHr = normalizeNotificationItem({ id: 'f2', timeLabel: '23 giờ', updatedAt: now - 23 * 3600_000 }, now);
  const freshClock = normalizeNotificationItem({ id: 'f3', timeLabel: '17:05', updatedAt: now - 3600_000 }, now);
  const freshTs = normalizeNotificationItem({ id: 'f4', timeLabel: '', updatedAt: now - 2 * 3600_000 }, now);

  const oldDay = normalizeNotificationItem({ id: 'o1', timeLabel: '1 ngày', updatedAt: now }, now);
  const old5d = normalizeNotificationItem({ id: 'o2', timeLabel: '5d', updatedAt: now }, now);
  const old5w = normalizeNotificationItem({ id: 'o3', timeLabel: '5 tuần', updatedAt: now }, now);
  const oldYesterday = normalizeNotificationItem({ id: 'o4', timeLabel: 'Hôm qua', updatedAt: now }, now);
  const oldWeekday = normalizeNotificationItem({ id: 'o5', timeLabel: 'Thứ Ba', updatedAt: now }, now);
  const oldDate = normalizeNotificationItem({ id: 'o6', timeLabel: '12 tháng 12', updatedAt: now }, now);
  const oldTs = normalizeNotificationItem({ id: 'o7', timeLabel: '', updatedAt: now - 25 * 3600_000 }, now);

  assert.equal(parseNotificationTimeLabelAgeMs('Vừa xong'), 0);
  assert.equal(parseNotificationTimeLabelAgeMs('40m'), 40 * 60_000);
  assert.equal(parseNotificationTimeLabelAgeMs('4 giờ'), 4 * 3600_000);
  assert.equal(parseNotificationTimeLabelAgeMs('23 giờ'), 23 * 3600_000);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: '4 giờ' }, now), true);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: '25 giờ' }, now), false);
  assert.equal(isNotificationWithinLast24Hours(freshMin, now), true);
  assert.equal(isNotificationWithinLast24Hours(freshHr, now), true);
  assert.equal(isNotificationWithinLast24Hours(freshClock, now), true);
  assert.equal(isNotificationWithinLast24Hours(freshTs, now), true);

  assert.equal(isNotificationWithinLast24Hours(oldDay, now), false);
  assert.equal(isNotificationWithinLast24Hours(old5d, now), false);
  assert.equal(isNotificationWithinLast24Hours(old5w, now), false);
  assert.equal(isNotificationWithinLast24Hours(oldYesterday, now), false);
  assert.equal(isNotificationWithinLast24Hours(oldWeekday, now), false);
  assert.equal(isNotificationWithinLast24Hours(oldDate, now), false);
  assert.equal(isNotificationWithinLast24Hours(oldTs, now), false);

  const only24h = filterFacebookNotifications(
    [freshMin, freshHr, freshClock, freshTs, oldDay, old5d, old5w, oldYesterday, oldWeekday, oldDate, oldTs],
    { within24h: true, now }
  );
  assert.deepEqual(only24h.map(x => x.id), ['f1', 'f2', 'f3', 'f4']);

  // Regression: Thông báo lưu từ Thứ 7 tuần trước với timeLabel tĩnh "1 giờ" + vừa bấm "Đã xử lý" (updatedAt = now)
  // PHẢI bị lọc khỏi "Trong 24h" và hiển thị đúng thời gian thực thay vì đóng băng "1 giờ"
  const satCreatedAt = now - 50 * 3600_000;
  const staleSatItem = {
    id: 'sat_vinh_quang',
    type: 'comment',
    senderName: 'Vinh Quang',
    snippet: 'Có lắp khu đô thị Tây Bắc ko',
    timeLabel: '1 giờ',
    createdAt: satCreatedAt,
    updatedAt: now, // giả lập vừa bấm Đã xử lý hôm nay
    status: 'handled'
  };
  assert.equal(resolveNotificationEventTimestamp(staleSatItem, now), satCreatedAt - 3600_000);
  assert.equal(isNotificationWithinLast24Hours(staleSatItem, now), false);
  const satDisplay = formatNotificationRelativeTime(staleSatItem, now);
  assert.ok(!/^1 giờ$/i.test(satDisplay) && satDisplay.includes('ngày trước'), `Expected dynamic age in days, got: ${satDisplay}`);

  // Thông báo lưu cách đây 2 giờ với timeLabel "1 giờ" -> phải tính động thành "3 giờ trước" và vẫn trong 24h
  const tickingItem = {
    id: 'tick_3h',
    type: 'comment',
    timeLabel: '1 giờ',
    createdAt: now - 2 * 3600_000,
    updatedAt: now
  };
  assert.equal(isNotificationWithinLast24Hours(tickingItem, now), true);
  assert.equal(formatNotificationRelativeTime(tickingItem, now), '3 giờ trước');

  // Parse chuẩn các dạng "Thứ 7 lúc 14:20", "Hôm qua lúc 20:15", "Thứ 7, 12 tháng 12"
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'Thứ 7 lúc 14:20' }, now), false);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'Hôm qua lúc 20:15' }, now), false);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'Thứ bảy, 12 tháng 12' }, now), false);
});

test('7-day retention auto-deletes expired notifications and cleans stale tombstones', () => {
  const now = Date.UTC(2026, 11, 16, 3, 0, 0); // 16/12/2026 10:00 VN
  const keepToday = normalizeNotificationItem({ id: 'k1', ownerUsername: 'dng_linhpna', timeLabel: '2 giờ', updatedAt: now - 2 * 3600_000 }, now);
  const keep5d = normalizeNotificationItem({ id: 'k2', ownerUsername: 'dng_linhpna', timeLabel: '5d', updatedAt: now - 5 * 86400_000 }, now);
  const keepCal4d = normalizeNotificationItem({ id: 'k3', ownerUsername: 'dng_linhpna', timeLabel: '12 tháng 12', updatedAt: now - 4 * 86400_000 }, now);

  const expire8dLabel = normalizeNotificationItem({ id: 'e1', ownerUsername: 'dng_linhpna', timeLabel: '8 ngày', updatedAt: now }, now);
  const expire5wLabel = normalizeNotificationItem({ id: 'e2', ownerUsername: 'dng_linhpna', timeLabel: '5 tuần', updatedAt: now }, now);
  const expireCal15d = normalizeNotificationItem({ id: 'e3', ownerUsername: 'dng_linhpna', timeLabel: '01 tháng 12', updatedAt: now }, now);
  const expireOldTs = normalizeNotificationItem({ id: 'e4', ownerUsername: 'dng_linhpna', timeLabel: '', updatedAt: now - 8 * 86400_000 }, now);
  const staleTombstone = { id: 't_old', ownerUsername: 'dng_linhpna', deleted: true, deletedAt: now - 15 * 86400_000, updatedAt: now - 15 * 86400_000 };

  assert.equal(isNotificationOlderThanRetention(keepToday, now), false);
  assert.equal(isNotificationOlderThanRetention(keep5d, now), false);
  assert.equal(isNotificationOlderThanRetention(keepCal4d, now), false);
  assert.equal(isNotificationOlderThanRetention(expire8dLabel, now), true);
  assert.equal(isNotificationOlderThanRetention(expire5wLabel, now), true);
  assert.equal(isNotificationOlderThanRetention(expireCal15d, now), true);
  assert.equal(isNotificationOlderThanRetention(expireOldTs, now), true);

  const res = pruneExpiredNotifications(
    [keepToday, keep5d, keepCal4d, expire8dLabel, expire5wLabel, expireCal15d, expireOldTs, staleTombstone],
    now
  );
  assert.equal(res.prunedCount, 4);
  assert.equal(res.expiredTombstonesRemoved, 1);

  const activeAfter = res.list.filter(x => !x.deleted);
  assert.deepEqual(activeAfter.map(x => x.id), ['k1', 'k2', 'k3']);
  assert.equal(res.list.some(x => x.id === 'e1' && x.deleted === true), true);
  assert.equal(res.list.some(x => x.id === 't_old'), false);
});

test('extractCommentBodyFromNotifText & hasGenericNotificationPreviewOnly detect bare vs real previews', () => {
  assert.equal(
    extractCommentBodyFromNotifText('Nguyễn Văn A đã bình luận về bài viết của bạn: "Em xin giá wifi 0912345678"'),
    'Em xin giá wifi 0912345678'
  );
  assert.equal(
    extractCommentBodyFromNotifText('Nguyễn Văn A đã bình luận về bài viết của bạn.'),
    ''
  );
  assert.equal(hasGenericNotificationPreviewOnly({ type: 'message', snippet: '' }), true);
  assert.equal(hasGenericNotificationPreviewOnly({ type: 'message', snippet: 'Tin nhắn chưa đọc' }), true);
  assert.equal(hasGenericNotificationPreviewOnly({ type: 'message', snippet: 'Ib em tư vấn lắp mạng nhé' }), false);
  assert.equal(hasGenericNotificationPreviewOnly({ type: 'comment', snippet: 'Khách A đã bình luận về bài viết của bạn.' }), true);
  assert.equal(hasGenericNotificationPreviewOnly({ type: 'comment', snippet: 'Khách A đã bình luận về bài viết của bạn: "Ib giá"' }), false);
});

test('mergeFacebookNotifications upgrades blank E2EE/comment placeholder with fetched real content & keeps post context', () => {
  const placeholder = normalizeNotificationItem({
    ownerUsername: 'dng_chiltk15',
    type: 'message',
    accountId: 'acc_ht',
    accountName: 'FB ( Huyền Trân ) 18/11',
    senderName: 'Khánh Nhỏ',
    snippet: '',
    targetUrl: 'https://www.facebook.com/messages/e2ee/t/2321290868723225/',
    createdAt: 1000,
    updatedAt: 1000
  });

  const fetchedRealMsg = {
    ownerUsername: 'dng_chiltk15',
    type: 'message',
    accountId: 'acc_ht',
    accountName: 'FB ( Huyền Trân ) 18/11',
    senderName: 'Khánh Nhỏ',
    snippet: 'Bên mình có gói lắp wifi 180k không ạ? Gọi 0987654321 giúp em',
    targetUrl: 'https://www.facebook.com/messages/e2ee/t/2321290868723225/',
    updatedAt: 2000
  };

  const { merged } = mergeFacebookNotifications([placeholder], [fetchedRealMsg]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].snippet, 'Bên mình có gói lắp wifi 180k không ạ? Gọi 0987654321 giúp em');
  assert.deepEqual(merged[0].phones, ['0987654321']);

  const commentItem = normalizeNotificationItem({
    ownerUsername: 'dng_chiltk15',
    type: 'comment',
    accountId: 'acc_ht',
    accountName: 'FB ( Huyền Trân ) 18/11',
    senderName: 'Trần Minh',
    snippet: 'Ib gói cước Đà Nẵng cho mình nhé 0905111222',
    postSnippet: 'Lắp đặt WiFi FPT miễn phí hòa mạng tháng 12...',
    groupName: 'Hội Cư Dân Đà Nẵng',
    ownPostVerified: true,
    targetUrl: 'https://www.facebook.com/groups/123/posts/456/?comment_id=789'
  });

  assert.equal(isNotificationRelevantToOwnPosts(commentItem), true);
  const zaloTxt = formatInteractionZaloMessage([commentItem]);
  assert.match(zaloTxt, /Ib gói cước Đà Nẵng/);
  assert.match(zaloTxt, /Hội Cư Dân Đà Nẵng/);
  assert.match(zaloTxt, /Lắp đặt WiFi FPT/);
  assert.match(zaloTxt, /0905111222/);
});

test('daily duplicate filter skips repeated same-day scans across volatile notif_ids, snippets, and deleted tombstones', () => {
  const day1Morning = Date.UTC(2026, 11, 16, 2, 0, 0); // 09:00 VN
  const day1Afternoon = Date.UTC(2026, 11, 16, 8, 0, 0); // 15:00 VN

  const existingCmt = normalizeNotificationItem({
    ownerUsername: 'dng_linhpna',
    type: 'comment',
    accountId: 'acc1',
    accountName: 'Linh Page',
    senderName: 'Khách An',
    snippet: 'Ib gói wifi gia đình ạ',
    targetUrl: 'https://www.facebook.com/groups/111/posts/222/?comment_id=333&notif_id=999111',
    ownPostVerified: true,
    createdAt: day1Morning,
    updatedAt: day1Morning
  }, day1Morning);

  const existingMsg = normalizeNotificationItem({
    ownerUsername: 'dng_linhpna',
    type: 'message',
    accountId: 'acc1',
    accountName: 'Linh Page',
    senderName: 'Khách Bình',
    snippet: 'Bên mình có lắp ở Hải Châu không ạ',
    targetUrl: 'https://www.facebook.com/messages/e2ee/t/444555666/',
    createdAt: day1Morning,
    updatedAt: day1Morning
  }, day1Morning);

  // Lượt quét buổi chiều cùng ngày: notif_id thay đổi + snippet hơi khác / rỗng hơn -> phải bị lọc trùng tự động bỏ qua
  const afternoonRescanCmt = {
    ownerUsername: 'dng_linhpna',
    type: 'comment',
    accountId: 'acc1',
    accountName: 'Linh Page',
    senderName: 'Khách An',
    snippet: 'Ib gói wifi gia đình ạ 6 giờ',
    targetUrl: 'https://www.facebook.com/groups/111/posts/222/?comment_id=333',
    ownPostVerified: true,
    createdAt: day1Afternoon,
    updatedAt: day1Afternoon
  };
  const afternoonRescanMsg = {
    ownerUsername: 'dng_linhpna',
    type: 'message',
    accountId: 'acc1',
    accountName: 'Linh Page',
    senderName: 'Khách Bình',
    snippet: 'Bên mình có lắp ở Hải Châu không ạ · 6 giờ trước',
    targetUrl: 'https://www.facebook.com/messages/e2ee/t/444555666/',
    createdAt: day1Afternoon,
    updatedAt: day1Afternoon
  };
  const genuineNewCustomer = {
    ownerUsername: 'dng_linhpna',
    type: 'message',
    accountId: 'acc1',
    accountName: 'Linh Page',
    senderName: 'Khách Mới',
    snippet: 'Gọi cho mình 0912000111',
    targetUrl: 'https://www.facebook.com/messages/e2ee/t/777888999/',
    createdAt: day1Afternoon,
    updatedAt: day1Afternoon
  };

  assert.equal(isSameDayNotificationDuplicate(existingCmt, afternoonRescanCmt), true);
  assert.equal(isSameDayNotificationDuplicate(existingMsg, afternoonRescanMsg), true);
  assert.equal(isSameDayNotificationDuplicate(existingMsg, genuineNewCustomer), false);

  const mergeRes = mergeFacebookNotifications(
    [existingCmt, existingMsg],
    [afternoonRescanCmt, afternoonRescanMsg, genuineNewCustomer],
    { dedupeDaily: true }
  );
  assert.equal(mergeRes.newlyAdded.length, 1);
  assert.equal(mergeRes.newlyAdded[0].senderName, 'Khách Mới');
  assert.equal(mergeRes.skippedDuplicates, 2);

  // Nếu người dùng đã xóa thông báo buổi sáng, quét lại buổi chiều cùng ngày (dù đổi notif_id) vẫn bị bỏ qua
  const deletedList = markNotificationsDeleted([existingCmt], [existingCmt.id]);
  const rescanAfterDelete = mergeFacebookNotifications(deletedList, [afternoonRescanCmt], { dedupeDaily: true });
  assert.equal(rescanAfterDelete.newlyAdded.length, 0);
  assert.equal(rescanAfterDelete.skippedDuplicates, 1);
  assert.equal(rescanAfterDelete.merged.filter(x => !x.deleted).length, 0);

  // filterFacebookNotifications với dedupeDaily gộp các bản trùng cũ trong cùng 1 ngày
  const dupList = [
    existingMsg,
    normalizeNotificationItem({ ...afternoonRescanMsg, id: 'old_dup_1' }, day1Afternoon),
    normalizeNotificationItem({ ...existingMsg, id: 'old_dup_with_phone', snippet: 'SĐT em 0933444555', updatedAt: day1Afternoon }, day1Afternoon)
  ];
  const filtered = filterFacebookNotifications(dupList, { dedupeDaily: true });
  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0].phones, ['0933444555']);
  const dedupeStats = dedupeDailyNotifications(dupList);
  assert.equal(dedupeStats.removedCount, 2);
});

test('sanitizeNotificationGroupName strips UI chrome like "Đoạn chat", extracts real group from notif text, and cleans poisoned items', () => {
  assert.equal(sanitizeNotificationGroupName('Đoạn chat'), '');
  assert.equal(sanitizeNotificationGroupName('Chats'), '');
  assert.equal(sanitizeNotificationGroupName('Bài viết của Ánh'), '');
  assert.equal(sanitizeNotificationGroupName('Hội Cá Chép Phi Tần Đà Nẵng'), 'Hội Cá Chép Phi Tần Đà Nẵng');

  assert.equal(
    extractGroupNameFromNotifText('Chưa đọc Thanh Luu đã bình luận về video của bạn trong Hội Cá Chép Phi Tần Đà Nẵng. 25 phút'),
    'Hội Cá Chép Phi Tần Đà Nẵng'
  );

  // Poisoned legacy item with groupName="Đoạn chat" and wrong background postSnippet gets healed automatically
  const poisoned = normalizeNotificationItem({
    id: 'cmt_thanh_luu',
    type: 'comment',
    accountId: 'acc_anhtu',
    accountName: 'Ánh Tú',
    senderName: 'Thanh Luu',
    snippet: 'Chưa đọc Thanh Luu đã bình luận về video của bạn trong Hội Cá Chép Phi Tần Đà Nẵng. 25 phút',
    groupName: 'Đoạn chat',
    postSnippet: 'Cuối năm rồi AE nào cần công việc apply nào hẹ hẹ',
    targetUrl: 'https://www.facebook.com/groups/772207231098261/?comment_id=148027125362518'
  });
  assert.equal(poisoned.groupName, 'Hội Cá Chép Phi Tần Đà Nẵng');
  assert.equal(poisoned.postSnippet, '');

  // Merging fresh detail fetch replaces generic preview with actual comment "Ib ad"
  const upgraded = mergeFacebookNotifications([poisoned], [{
    id: 'cmt_thanh_luu',
    type: 'comment',
    accountId: 'acc_anhtu',
    accountName: 'Ánh Tú',
    senderName: 'Thanh Luu',
    snippet: 'Ib ad',
    groupName: 'Hội Cá Chép Phi Tần Đà Nẵng',
    postSnippet: '',
    detailFetched: true,
    targetUrl: 'https://www.facebook.com/groups/772207231098261/?comment_id=148027125362518'
  }]);
  assert.equal(upgraded.merged[0].snippet, 'Ib ad');
  assert.equal(upgraded.merged[0].groupName, 'Hội Cá Chép Phi Tần Đà Nẵng');
  assert.equal(upgraded.merged[0].postSnippet, '');

  const zaloMsg = formatInteractionZaloMessage(upgraded.merged);
  assert.ok(zaloMsg.includes('Ib ad'));
  assert.ok(zaloMsg.includes('Hội Cá Chép Phi Tần Đà Nẵng'));
  assert.equal(zaloMsg.includes('Đoạn chat'), false);
  assert.equal(zaloMsg.includes('Cuối năm rồi'), false);
});

test('parseNotificationTimeLabelAgeMs and 24h filter reject English calendar dates and English singular relative labels > 24h', () => {
  const now = Date.UTC(2026, 11, 23, 4, 0, 0); // Dec 23, 2026 11:00 VN
  assert.ok(parseNotificationTimeLabelAgeMs('Dec 15', now) >= 48 * 3600 * 1000);
  assert.ok(parseNotificationTimeLabelAgeMs('15 Dec', now) >= 48 * 3600 * 1000);
  assert.ok(parseNotificationTimeLabelAgeMs('May 10 at 2:30 PM', now) >= 48 * 3600 * 1000);
  assert.ok(parseNotificationTimeLabelAgeMs('December 10, 2025', now) >= 48 * 3600 * 1000);

  assert.equal(parseNotificationTimeLabelAgeMs('about an hour ago', now), 3600 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('a minute ago', now), 60 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('a day ago', now), 24 * 3600 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('a week ago', now), 7 * 24 * 3600 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('a month ago', now), 30 * 24 * 3600 * 1000);

  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'Dec 15', createdAt: now }, now), false);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'a week ago', createdAt: now }, now), false);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: 'about an hour ago', createdAt: now }, now), true);

  // Page names containing English months or dates after "·" must NOT hijack leading relative time!
  assert.equal(parseNotificationTimeLabelAgeMs('27 phút · May 10', now), 27 * 60 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('27 phút · Shop 12/12', now), 27 * 60 * 1000);
  assert.equal(parseNotificationTimeLabelAgeMs('Shop ABC · 27 phút', now), 27 * 60 * 1000);
  assert.ok(parseNotificationTimeLabelAgeMs('May 10 at 2:30 PM · Page Name', now) >= 48 * 3600 * 1000);
  assert.equal(isNotificationWithinLast24Hours({ timeLabel: '27 phút · May 10', createdAt: now }, now), true);
});
