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
    'https://www.facebook.com/100015892123822/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false&should_load_landing_page=true'
  );
  assert.equal(
    buildFacebookActivityGroupPostsUrl(''),
    'https://www.facebook.com/me/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false&should_load_landing_page=true'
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
