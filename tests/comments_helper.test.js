import test from 'node:test';
import assert from 'node:assert/strict';

import {
  spinCommentText,
  buildFacebookActivityGroupPostsUrl,
  extractGroupPermalinkKey,
  normalizeGroupPermalinkUrl,
  isActivityRowOwnedGroupPost,
  pickCommentTextForPost,
  normalizePostCommentConfig
} from '../comments_helper.js';

test('buildFacebookActivityGroupPostsUrl builds GROUPPOSTS activity log URL matching workflow', () => {
  assert.equal(
    buildFacebookActivityGroupPostsUrl('100015892123822'),
    'https://www.facebook.com/100015892123822/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false'
  );
  assert.equal(
    buildFacebookActivityGroupPostsUrl(''),
    'https://www.facebook.com/me/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false'
  );
});

test('extractGroupPermalinkKey and normalizeGroupPermalinkUrl normalize group permalinks cleanly', () => {
  const url = 'https://www.facebook.com/groups/718894212997500/permalink/1411521417444399/?__cft__[0]=abc&ref=notif';
  assert.equal(extractGroupPermalinkKey(url), 'groups/718894212997500/permalink/1411521417444399');
  assert.equal(
    normalizeGroupPermalinkUrl(url),
    'https://www.facebook.com/groups/718894212997500/permalink/1411521417444399/'
  );
});

test('isActivityRowOwnedGroupPost keeps published group posts and filters out comments/reactions', () => {
  assert.equal(isActivityRowOwnedGroupPost('Nguyễn Tr Duy đã đăng trong Chợ ăn vặt Đà Nẵng Xem'), true);
  assert.equal(isActivityRowOwnedGroupPost('Nguyễn Tr Duy đã chia sẻ một bài viết trong Đồ Ăn Nhanh - Đà Nẵng'), true);
  assert.equal(isActivityRowOwnedGroupPost('Duy posted in Da Nang Community'), true);

  assert.equal(isActivityRowOwnedGroupPost('Nguyễn Tr Duy đã bình luận về bài viết của Minh'), false);
  assert.equal(isActivityRowOwnedGroupPost('Nguyễn Tr Duy đã bày tỏ cảm xúc về một bài viết'), false);
  assert.equal(isActivityRowOwnedGroupPost('Duy commented on a post in group'), false);
});

test('pickCommentTextForPost spins variants across --- blocks and per_line modes', () => {
  const blockTpl = '{{Up bài|Chấm nhẹ}}\n---\n{{Ib em tư vấn ạ|Nhắn em gửi báo giá}}';
  const r0 = pickCommentTextForPost(blockTpl, 'spintax_block', 0);
  const r1 = pickCommentTextForPost(blockTpl, 'spintax_block', 1);
  assert.ok(['Up bài', 'Chấm nhẹ'].includes(r0));
  assert.ok(['Ib em tư vấn ạ', 'Nhắn em gửi báo giá'].includes(r1));

  const lineTpl = 'Mẫu 1\nMẫu 2\nMẫu 3';
  assert.equal(pickCommentTextForPost(lineTpl, 'per_line', 0), 'Mẫu 1');
  assert.equal(pickCommentTextForPost(lineTpl, 'per_line', 2), 'Mẫu 3');

  const spun = spinCommentText('{{A|A}} ((B))');
  assert.ok(spun === 'A B' || spun === 'A');
});

test('normalizePostCommentConfig enforces sane postCount, gapMin/gapMax and defaults', () => {
  const cfg = normalizePostCommentConfig({ commentText: '  Up bài  ', postCountPerAccount: 15, gapMin: 20, gapMax: 10 });
  assert.equal(cfg.commentText, 'Up bài');
  assert.equal(cfg.postCountPerAccount, 15);
  assert.equal(cfg.gapMin, 20);
  assert.equal(cfg.gapMax, 20);
  assert.equal(cfg.multiSampleMode, 'spintax_block');
});

test('keyword_search helpers parse keywords, build nationwide/location queries, and filter posts accurately', async () => {
  const {
    parseKeywordList,
    buildKeywordSearchQueries,
    buildFacebookSearchPostsUrl,
    matchesSearchPostFilters,
    extractGroupPermalinkKey
  } = await import('../comments_helper.js');

  assert.deepEqual(parseKeywordList('khai trương\nchuyển nhà, Khai Trương; thuê mặt bằng'), ['khai trương', 'chuyển nhà', 'thuê mặt bằng']);
  assert.deepEqual(buildKeywordSearchQueries('khai trương\nchuyển nhà', ''), ['khai trương', 'chuyển nhà']);
  assert.deepEqual(
    buildKeywordSearchQueries('khai trương\nchuyển nhà', 'Đà Nẵng, Gia Lai'),
    ['khai trương Đà Nẵng', 'khai trương Gia Lai', 'chuyển nhà Đà Nẵng', 'chuyển nhà Gia Lai']
  );
  assert.equal(
    buildFacebookSearchPostsUrl('khai trương Đà Nẵng'),
    'https://www.facebook.com/search/posts/?q=khai%20tr%C6%B0%C6%A1ng%20%C4%90%C3%A0%20N%E1%BA%B5ng'
  );
  assert.equal(
    buildFacebookSearchPostsUrl('lắp wifi', { recentOnly: true, publicOnly: true }),
    'https://www.facebook.com/search/top?q=l%E1%BA%AFp%20wifi&filters=eyJyZWNlbnRfcG9zdHM6MCI6IntcIm5hbWVcIjpcInJlY2VudF9wb3N0c1wiLFwiYXJnc1wiOlwiXCJ9IiwicnBfYXV0aG9yOjAiOiJ7XCJuYW1lXCI6XCJtZXJnZWRfcHVibGljX3Bvc3RzXCIsXCJhcmdzXCI6XCJcIn0ifQ%3D%3D'
  );

  assert.equal(
    matchesSearchPostFilters('Nhà em chuẩn bị khai trương quán cà phê tuần sau ở Hải Châu!', {
      keywords: ['khai trương', 'chuyển nhà'],
      excludeKeywords: ['lắp wifi', 'viettel', 'fpt']
    }),
    true
  );
  assert.equal(
    matchesSearchPostFilters('Nhận lắp wifi FPT siêu tốc cho quán khai trương', {
      keywords: ['khai trương', 'chuyển nhà'],
      excludeKeywords: ['lắp wifi', 'viettel', 'fpt']
    }),
    false
  );
  assert.equal(
    matchesSearchPostFilters('Bán áo thun giá rẻ toàn quốc', {
      keywords: ['khai trương', 'chuyển nhà'],
      excludeKeywords: []
    }),
    false
  );

  assert.equal(
    extractGroupPermalinkKey('https://www.facebook.com/quancafeabc/posts/pfbid0123456789?ref=search'),
    'post/quancafeabc/pfbid0123456789'
  );

  const kwCfg = normalizePostCommentConfig({
    mode: 'keyword_search',
    commentText: 'Chúc mừng khai trương!',
    searchKeywords: 'khai trương\nchuyển nhà',
    searchLocations: 'Đà Nẵng',
    excludeKeywords: 'fpt, viettel',
    recentOnly: true,
    dedupeAcrossAccounts: true
  });
  assert.equal(kwCfg.mode, 'keyword_search');
  assert.equal(kwCfg.recentOnly, true);
  assert.equal(kwCfg.dedupeAcrossAccounts, true);
});

test('parseFacebookPostAgeDays and isSearchPostWithinAgeDays enforce 2-day post age limit accurately', async () => {
  const { parseFacebookPostAgeDays, isSearchPostWithinAgeDays } = await import('../comments_helper.js');
  const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0); // 17/12/2026

  assert.equal(parseFacebookPostAgeDays('Vừa xong', nowMs), 0);
  assert.equal(parseFacebookPostAgeDays('25 phút', nowMs), 0);
  assert.equal(parseFacebookPostAgeDays('12 giờ', nowMs), 0.5);
  assert.equal(parseFacebookPostAgeDays('Hôm qua lúc 18:30', nowMs), 1);
  assert.equal(parseFacebookPostAgeDays('2 ngày', nowMs), 2);
  assert.equal(parseFacebookPostAgeDays('3 ngày', nowMs), 3);
  assert.equal(parseFacebookPostAgeDays('1 tuần', nowMs), 7);
  assert.equal(parseFacebookPostAgeDays('16 tháng 12 lúc 09:00', nowMs), 1);
  assert.equal(parseFacebookPostAgeDays('15 tháng 12', nowMs), 2);
  assert.equal(parseFacebookPostAgeDays('14 tháng 12', nowMs), 3);
  assert.equal(parseFacebookPostAgeDays('Dec 15 at 8:00 PM', nowMs), 2);
  assert.equal(parseFacebookPostAgeDays('Dec 14', nowMs), 3);

  assert.equal(isSearchPostWithinAgeDays('12 giờ', 2, nowMs), true);
  assert.equal(isSearchPostWithinAgeDays('Hôm qua lúc 14:00', 2, nowMs), true);
  assert.equal(isSearchPostWithinAgeDays('15 tháng 12', 2, nowMs), true);
  assert.equal(isSearchPostWithinAgeDays('14 tháng 12', 2, nowMs), false);
  assert.equal(isSearchPostWithinAgeDays('3 ngày', 2, nowMs), false);
  assert.equal(isSearchPostWithinAgeDays('1 tuần', 2, nowMs), false);
  assert.equal(isSearchPostWithinAgeDays('', 2, nowMs), false);
  assert.equal(isSearchPostWithinAgeDays('1 tuần', 0, nowMs), true);

  assert.equal(normalizePostCommentConfig({ mode: 'keyword_search' }).maxPostAgeDays, 2);
});

test('expandKeywordsWithSynonyms and DEFAULT_KEYWORD_GROUPS expand "lắp internet" to wifi/mạng synonyms and respect enabled flag', async () => {
  const {
    DEFAULT_KEYWORD_GROUPS,
    expandKeywordsWithSynonyms,
    buildKeywordSearchQueries,
    normalizePostCommentConfig
  } = await import('../comments_helper.js');

  assert.ok(Array.isArray(DEFAULT_KEYWORD_GROUPS) && DEFAULT_KEYWORD_GROUPS.length >= 4);
  const expanded = expandKeywordsWithSynonyms('lắp internet', { enabled: true });
  assert.equal(expanded[0], 'lắp internet');
  assert.equal(expanded.includes('lắp wifi'), true);
  assert.equal(expanded.includes('lắp mạng'), true);
  assert.equal(expanded.includes('kéo mạng'), true);

  const disabled = expandKeywordsWithSynonyms('lắp internet', { enabled: false });
  assert.deepEqual(disabled, ['lắp internet']);

  // Typo resilience: "lắp inernet" still expands to wifi/mạng synonyms
  const typoExpanded = expandKeywordsWithSynonyms('lắp inernet', { enabled: true });
  assert.equal(typoExpanded.includes('lắp wifi'), true);
  assert.equal(typoExpanded.includes('lắp mạng'), true);

  // Search URLs stay fast (no URL multiplication); synonym matching happens on the search results page
  const fastQueries = buildKeywordSearchQueries('lắp internet', 'Quy Nhơn');
  assert.deepEqual(fastQueries, ['lắp internet Quy Nhơn']);

  // New clusters: Nội thất, Smart home, Điện nước
  const noiThatExp = expandKeywordsWithSynonyms('nội thất', { enabled: true });
  assert.equal(noiThatExp.includes('thi công nội thất'), true);
  assert.equal(noiThatExp.includes('decor nhà'), true);

  const smartHomeExp = expandKeywordsWithSynonyms('smart home', { enabled: true });
  assert.equal(smartHomeExp.includes('nhà thông minh'), true);
  assert.equal(smartHomeExp.includes('khóa vân tay'), true);

  const dienNuocExp = expandKeywordsWithSynonyms('điện nước', { enabled: true });
  assert.equal(dienNuocExp.includes('thi công điện nước'), true);
  assert.equal(dienNuocExp.includes('lắp điều hòa'), true);

  assert.equal(normalizePostCommentConfig({ mode: 'keyword_search' }).expandSynonyms, true);
  assert.equal(normalizePostCommentConfig({ mode: 'keyword_search', expandSynonyms: false }).expandSynonyms, false);
});

test('parseFacebookPostAgeDays prioritizes calendar dates over embedded hour tokens and handles weekdays accurately', async () => {
  const { parseFacebookPostAgeDays, isSearchPostWithinAgeDays } = await import('../comments_helper.js');
  // Dec 23, 2026 is a Wednesday
  const now = new Date(2026, 11, 23, 10, 0, 0).getTime();
  assert.equal(parseFacebookPostAgeDays('10 tháng 12 lúc 14h', now), 13);
  assert.equal(isSearchPostWithinAgeDays('10 tháng 12 lúc 14h', 2, now), false);
  assert.equal(parseFacebookPostAgeDays('Thứ 7 lúc 14:20', now), 4);
  assert.equal(isSearchPostWithinAgeDays('Thứ 7 lúc 14:20', 2, now), false);
  assert.equal(parseFacebookPostAgeDays('Saturday at 2 PM', now), 4);
  assert.equal(parseFacebookPostAgeDays('Thứ 2 lúc 08:00', now), 2);
  assert.equal(isSearchPostWithinAgeDays('Thứ 2 lúc 08:00', 2, now), true);

  // Vietnamese words like "Máy 10" or page names after "·" must NOT false-match English month "May", and singular EN phrases work
  assert.equal(parseFacebookPostAgeDays('2 giờ · Máy 10', now), 2 / 24);
  assert.equal(isSearchPostWithinAgeDays('2 giờ · Máy 10', 2, now), true);
  assert.equal(parseFacebookPostAgeDays('27 phút · May 10', now), 0);
  assert.equal(parseFacebookPostAgeDays('about an hour ago', now), 1 / 24);
  assert.equal(parseFacebookPostAgeDays('a day ago', now), 1);
  assert.equal(parseFacebookPostAgeDays('a week ago', now), 7);
  assert.equal(isSearchPostWithinAgeDays('a week ago', 2, now), false);
});
