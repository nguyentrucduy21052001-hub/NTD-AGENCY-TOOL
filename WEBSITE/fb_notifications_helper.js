/**
 * NTD Agency - Facebook Notifications & Interactions Helper (fb_notifications_helper.js)
 * Chuẩn hóa, chống trùng, lọc theo từng nick và định dạng cảnh báo Zalo Bot
 * cho tin nhắn (Messenger) & bình luận (Comment) từ các tài khoản Facebook.
 */

export const MAX_FB_NOTIFICATIONS = 300;
export const NOTIFICATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const NOTIFICATION_AUTO_DELETE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Tạm dừng & ẩn phần quét tin nhắn Messenger (giữ nguyên toàn bộ source code; đổi thành true khi cần bật lại)
export const ENABLE_FB_MESSENGER_SCAN = false;

export function extractPhonesFromText(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const matches = raw.match(/(?:\+?84|0)(?:[\s.\-]*\d){8,10}\b/g) || [];
  const out = [];
  const seen = new Set();
  for (const m of matches) {
    let digits = m.replace(/[^\d+]/g, '');
    if (digits.startsWith('+84')) digits = '0' + digits.slice(3);
    else if (digits.startsWith('84') && digits.length >= 10 && digits.length <= 12) digits = '0' + digits.slice(2);
    digits = digits.replace(/\+/g, '');
    if (/^0\d{9,10}$/.test(digits) && !seen.has(digits)) {
      seen.add(digits);
      out.push(digits);
    }
  }
  return out;
}

export function normalizeFacebookTargetUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://www.facebook.com' + (s.startsWith('/') ? s : '/' + s));
    if (!/(?:^|\.)(?:facebook\.com|fb\.com|messenger\.com)$/i.test(u.hostname)) return '';
    // Bỏ qua các query theo dõi thừa để chống trùng nhưng giữ ?comment_id= hoặc thread path
    const keepParams = new URLSearchParams();
    for (const key of ['comment_id', 'reply_comment_id', 'notif_id', 'story_fbid', 'id']) {
      if (u.searchParams.has(key)) keepParams.set(key, u.searchParams.get(key));
    }
    const qs = keepParams.toString();
    return `${u.origin}${u.pathname}${qs ? '?' + qs : ''}`;
  } catch (_) {
    return '';
  }
}

export function extractPostIdentityFromUrl(url = '') {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://www.facebook.com' + (s.startsWith('/') ? s : '/' + s));
    const path = u.pathname || '';
    const mPath = path.match(/\/(?:posts|permalink|videos|reel)\/([^/?#]+)/i);
    if (mPath && mPath[1]) return mPath[1].toLowerCase();
    const mPhoto = path.match(/\/photo(?:\/|\.php)/i);
    if (mPhoto) {
      const fbid = u.searchParams.get('fbid') || u.searchParams.get('set') || '';
      if (fbid) return fbid.toLowerCase();
    }
    const storyFbid = u.searchParams.get('story_fbid');
    if (storyFbid) return storyFbid.toLowerCase();
    const multiPerma = u.searchParams.get('multi_permalinks');
    if (multiPerma) return multiPerma.split(',')[0].trim().toLowerCase();
    const pfbid = s.match(/\b(pfbid[a-z0-9]+)\b/i);
    if (pfbid && pfbid[1]) return pfbid[1].toLowerCase();
  } catch (_) {}
  return '';
}

const NOTIF_HARD_REJECT_RE = /(@mọi người|@everyone|nhắc đến mọi người|mentioned everyone|mentioned @everyone|cùng bình luận|cũng đã bình luận|also commented|bài viết bạn theo dõi|bài viết mà bạn theo dõi|post you follow|đã duyệt bài viết|approved your post|đã bày tỏ cảm xúc|reacted to|đã thích bài|liked your|đã chia sẻ bài|shared your|lời mời kết bạn|sinh nhật|kỷ niệm|gợi ý kết bạn)/i;
const OWN_POST_VI_RE = /(?:(?:bình luận về (?:bài viết|ảnh|hình ảnh|video|thước phim|reels?|livestream|trạng thái|liên kết|bài đăng)|trả lời (?:một )?bình luận (?:trên|về|trong) (?:bài viết|ảnh|video|bài đăng)|nhắc đến bạn trong (?:một )?bình luận (?:trên|về|trong) (?:bài viết|ảnh|video|bài đăng)|viết lên dòng thời gian|đăng trên dòng thời gian)\s+của bạn|trả lời (?:một )?bình luận (?:của bạn|mà bạn (?:đã )?(?:đưa ra|viết|đăng)))/i;
const OWN_POST_EN_RE = /(?:commented on your (?:post|photo|picture|video|reel|live video|status|link)|replied to a comment on your (?:post|photo|video)|replied to your comment|replied to a comment you (?:made|left|posted)|mentioned you in a comment on your (?:post|photo|video)|posted on your timeline)/i;
const MESSENGER_SYSTEM_NOISE_RE = /(?:bảo mật bằng tính năng mã hóa đầu cuối|mã hóa đầu cuối|end-to-end encrypt|cuộc gọi nhỡ|missed a call|missed your call|đã bật tin nhắn tự hủy|turned on disappearing messages|đã đặt biệt danh|changed the nickname|đã đổi chủ đề|changed the theme|bắt đầu cuộc trò chuyện|created this group|đã thêm bạn vào nhóm|added you to the group|đã rời khỏi nhóm|left the group|sent an attachment\.)/i;
const GROUP_CHAT_NAME_RE = /(?:,\s*others\s*$|,\s*\d+\s*người khác\s*$|\bvà\s+\d+\s+người khác\s*$)/i;

const BAD_GROUP_NAME_RE = /^(?:facebook|thông báo|notifications|trang chủ|home|bài viết|post|đoạn chat|chats?|tin nhắn|messages?|messenger|nhóm|groups?|video|watch|reels?|marketplace|menu|tất cả bình luận|all comments|phù hợp nhất|most relevant|mới nhất|newest|bình luận|comments?)$/i;
const POST_TITLE_PREFIX_RE = /^(?:bài viết của|post by|video của|ảnh của|photo by)\b/i;

export function isInvalidNotificationGroupName(name = '') {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  return BAD_GROUP_NAME_RE.test(clean) || POST_TITLE_PREFIX_RE.test(clean);
}

export function sanitizeNotificationGroupName(name = '') {
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!clean || isInvalidNotificationGroupName(clean)) return '';
  return clean;
}

export function extractGroupNameFromNotifText(text = '') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const mVi = raw.match(/(?:bài viết|ảnh|hình ảnh|video|thước phim|reels?|livestream|trạng thái|liên kết|bài đăng)\s+của\s+(?:bạn|[^.\n]{1,60}?)\s+trong\s+([^.\n:]{3,110}?)(?:[.!:]|\s+\d+\s*(?:phút|giờ|ngày|tuần|giây)(?![a-z\u00C0-\u1EF9])|$)/i);
  if (mVi && mVi[1]) {
    const clean = sanitizeNotificationGroupName(mVi[1]);
    if (clean) return clean;
  }
  const mEn = raw.match(/(?:commented|replied)\s+on\s+(?:your|[^.\n]{1,60}?'s)\s+(?:post|photo|picture|video|reel|live video|status|link)\s+in\s+([^.\n:]{3,110}?)(?:[.!:]|\s+\d+\s*(?:min|mins|hr|hrs|h|m|d|day|days)\b|$)/i);
  if (mEn && mEn[1]) {
    const clean = sanitizeNotificationGroupName(mEn[1]);
    if (clean) return clean;
  }
  return '';
}

function foldSimple(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replaceAll('đ', 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractCommentBodyFromNotifText(text = '') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  // Facebook notifications thường dạng: `<Tên> đã bình luận về bài viết của bạn: "<nội dung>"` hoặc `... của bạn: <nội dung>`
  const quoted = raw.match(/(?:bài viết|ảnh|hình ảnh|video|thước phim|reels?|livestream|trạng thái|liên kết|bài đăng|dòng thời gian|post|photo|picture|video|reel|timeline)[^:]{0,60}:\s*[“"']?(.+?)[”"']?\s*$/i);
  if (quoted && quoted[1]) {
    const cleaned = quoted[1].replace(/\s*(?:\d+\s*(?:phút|giờ|ngày|tuần|giây|min|mins|hr|hrs|h|m|d)\s*(?:trước)?|vừa xong|just now)\s*$/i, '').trim();
    if (cleaned.length >= 2) return cleaned;
  }
  return '';
}

export function hasGenericNotificationPreviewOnly(itemOrSnippet = '') {
  const isObj = itemOrSnippet && typeof itemOrSnippet === 'object';
  const type = isObj ? itemOrSnippet.type : '';
  let snippet = isObj ? String(itemOrSnippet.snippet || '') : String(itemOrSnippet || '');
  snippet = snippet.replace(/\s+/g, ' ').trim();
  if (!snippet) return true;
  if (/^(?:\(không có nội dung xem trước\)|\[tin nhắn đang chờ\]\s*(?:tin nhắn chưa đọc|unread message)?|tin nhắn chưa đọc|unread message|bạn có tin nhắn mới|new message|chưa có nội dung xem trước)$/i.test(snippet)) {
    return true;
  }
  if (type === 'comment' || (!isObj && (OWN_POST_VI_RE.test(snippet) || OWN_POST_EN_RE.test(snippet)))) {
    const withoutTime = snippet
      .replace(/\s*(?:·\s*)?(?:\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w)\s*(?:trước)?|vừa xong|just now|hôm nay|today)\s*$/i, '')
      .trim();
    const body = extractCommentBodyFromNotifText(withoutTime);
    if (body && body.length >= 2) return false;
    if (/^.{2,90}(?:đã\s+(?:bình luận|trả lời|nhắc đến bạn)|commented|replied|mentioned you)[^:]{0,120}\.?$/i.test(withoutTime)) {
      return true;
    }
  }
  return false;
}

export function isOwnPostCommentText(text = '', accountName = '', accountType = 'personal') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (NOTIF_HARD_REJECT_RE.test(raw)) return false;
  if (OWN_POST_VI_RE.test(raw) || OWN_POST_EN_RE.test(raw)) return true;

  if (accountType === 'fanpage' && accountName) {
    const pageFold = foldSimple(accountName);
    const textFold = foldSimple(raw);
    if (pageFold.length >= 3) {
      if (textFold.includes(`binh luan ve bai viet cua ${pageFold}`)) return true;
      if (textFold.includes(`commented on ${pageFold}'s post`)) return true;
    }
  }
  return false;
}

export function isNoisySystemMessage(item = {}) {
  if (!item || item.type !== 'message') return false;
  const sender = String(item.senderName || '').trim();
  const snippet = String(item.snippet || '').trim();
  if (/^(?:active now|đang hoạt động)$/i.test(sender)) return true;
  if (GROUP_CHAT_NAME_RE.test(sender) || (sender.split(',').length >= 3)) return true;
  if (MESSENGER_SYSTEM_NOISE_RE.test(snippet)) {
    // Nếu trong snippet vẫn có SĐT thật của khách hàng thì giữ lại phòng trường hợp gắn kèm chữ lạ
    if (extractPhonesFromText(snippet).length === 0) return true;
  }
  return false;
}

export function isNotificationRelevantToOwnPosts(item = {}, options = {}) {
  if (!item || typeof item !== 'object') return false;
  if (item.type === 'pin') return true;
  if (item.type === 'message') {
    return !isNoisySystemMessage(item);
  }
  // Comment notification: chỉ giữ bình luận trên bài viết do chính nick/page đó đăng
  const textCombined = `${item.snippet || ''}`;
  if (NOTIF_HARD_REJECT_RE.test(textCombined)) return false;
  if (item.ownPostVerified === true) return true;
  if (isOwnPostCommentText(textCombined, item.accountName, item.accountType)) return true;

  const trackedMap = options.trackedPostIdsByAccount;
  if (trackedMap) {
    const postId = extractPostIdentityFromUrl(item.postUrl || item.targetUrl || '');
    if (postId) {
      const accSet = trackedMap instanceof Map
        ? trackedMap.get(item.accountId)
        : trackedMap[item.accountId];
      if (accSet && ((accSet instanceof Set && accSet.has(postId)) || (Array.isArray(accSet) && accSet.includes(postId)))) {
        return true;
      }
    }
  }
  return false;
}

function parseSingleNotificationTimeSegmentAgeMs(seg = '', now = Date.now()) {
  const s = String(seg || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return null;

  if (/^(?:vừa xong|vua xong|just now|now|vừa kiểm tra|vua kiem tra)$/i.test(s)) return 0;
  if (/^(?:hôm nay|hom nay|today)(?:$|\s|,|·)/i.test(s)) return 60 * 1000;
  if (/^(?:hôm qua|hom qua|yesterday)(?:$|\s|,|·)/i.test(s)) return 25 * 60 * 60 * 1000;

  // Bare clock HH:MM (today on Facebook Messenger)
  if (/^\d{1,2}:\d{2}$/.test(s)) return 60 * 1000;

  // Explicit calendar dates (DD tháng MM, DD/MM) must run BEFORE weekday & "N tháng" duration matching!
  const calM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d{1,2})\s*(?:tháng|thang|thg|\/|-)\s*(\d{1,2})(?:\s*(?:năm|nam|\/|-|,)\s*(\d{2,4}))?(?![a-z\u00C0-\u1EF9\d])/i);
  if (calM) {
    const day = Number(calM[1]);
    const month = Number(calM[2]);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      const ref = new Date(now + 7 * 3600 * 1000);
      let year = calM[3] ? Number(calM[3].length === 2 ? `20${calM[3]}` : calM[3]) : ref.getUTCFullYear();
      let candidateMs = Date.UTC(year, month - 1, day) - 7 * 3600 * 1000;
      if (!calM[3] && candidateMs > now + 2 * 86400_000) {
        year -= 1;
        candidateMs = Date.UTC(year, month - 1, day) - 7 * 3600 * 1000;
      }
      return Math.max(48 * 60 * 60 * 1000, now - candidateMs);
    }
    return 48 * 60 * 60 * 1000;
  }

  // English calendar dates ("Dec 15", "December 15, 2025", "15 Dec", "May 10 at 2:30 PM")
  const EN_MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };
  const enCal1 = s.match(/^(?:on\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?(?:\b|$)/i);
  const enCal2 = !enCal1 && s.match(/^(?:on\s+)?(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s*,?\s*(\d{4}))?(?:\b|$)/i);
  if (enCal1 || enCal2) {
    const month = EN_MONTHS[(enCal1 ? enCal1[1] : enCal2[2]).toLowerCase()];
    const day = Number(enCal1 ? enCal1[2] : enCal2[1]);
    const yearStr = enCal1 ? enCal1[3] : enCal2[3];
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      const ref = new Date(now + 7 * 3600 * 1000);
      let year = yearStr ? Number(yearStr) : ref.getUTCFullYear();
      let candidateMs = Date.UTC(year, month - 1, day) - 7 * 3600 * 1000;
      if (!yearStr && candidateMs > now + 2 * 86400_000) {
        year -= 1;
        candidateMs = Date.UTC(year, month - 1, day) - 7 * 3600 * 1000;
      }
      return Math.max(48 * 60 * 60 * 1000, now - candidateMs);
    }
    return 48 * 60 * 60 * 1000;
  }

  // Weekdays (bao gồm cả "Thứ 7 lúc 14:20", "Thứ bảy", "Saturday at 2 PM")
  if (/^(?:t[2-7]|cn|th[ứu]\s*(?:hai|ba|tư|tu|năm|nam|sáu|sau|bảy|bay|[2-7])|chủ nhật|chu nhat|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)(?:$|\s|,|·)/i.test(s)) {
    return 48 * 60 * 60 * 1000;
  }

  // English singular relative phrases ("about an hour ago", "a day ago", "a week ago", ...)
  if (/\b(?:about\s+)?(?:a|an)\s+(?:sec|second)\b/i.test(s)) return 1000;
  if (/\b(?:about\s+)?(?:a|an)\s+(?:min|minute)\b/i.test(s)) return 60 * 1000;
  if (/\b(?:about\s+)?(?:a|an)\s+(?:hr|hour)\b/i.test(s)) return 60 * 60 * 1000;
  if (/\b(?:about\s+)?a\s+day\b/i.test(s)) return 24 * 60 * 60 * 1000;
  if (/\b(?:about\s+)?a\s+week\b/i.test(s)) return 7 * 24 * 60 * 60 * 1000;
  if (/\b(?:about\s+)?a\s+month\b/i.test(s)) return 30 * 24 * 60 * 60 * 1000;
  if (/\b(?:about\s+)?a\s+year\b/i.test(s)) return 365 * 24 * 60 * 60 * 1000;

  const secM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:giây|giay|secs?|seconds?|s)(?![a-z\u00C0-\u1EF9\d])/i);
  if (secM) return Number(secM[1]) * 1000;

  const minM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:phút|phut|mins?|minutes?|m)(?![a-z\u00C0-\u1EF9\d])/i);
  if (minM) return Number(minM[1]) * 60 * 1000;

  const hrM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:giờ|gio|tiếng|tieng|hrs?|hours?|h)(?![a-z\u00C0-\u1EF9\d])/i);
  if (hrM) return Number(hrM[1]) * 60 * 60 * 1000;

  const dayM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:ngày|ngay|days?|d)(?![a-z\u00C0-\u1EF9\d])/i);
  if (dayM) return Number(dayM[1]) * 24 * 60 * 60 * 1000;

  const weekM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:tuần|tuan|weeks?|wks?|w)(?![a-z\u00C0-\u1EF9\d])/i);
  if (weekM) return Number(weekM[1]) * 7 * 24 * 60 * 60 * 1000;

  const monthM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:tháng|thang|months?|mos?|mo)(?![a-z\u00C0-\u1EF9\d])/i);
  if (monthM) return Number(monthM[1]) * 30 * 24 * 60 * 60 * 1000;

  const yearM = s.match(/(?<![a-z\u00C0-\u1EF9\d])(\d+)\s*(?:năm|nam|years?|yrs?|y)(?![a-z\u00C0-\u1EF9\d])/i);
  if (yearM) return Number(yearM[1]) * 365 * 24 * 60 * 60 * 1000;

  return null;
}

export function parseNotificationTimeLabelAgeMs(timeLabel = '', now = Date.now()) {
  const raw = String(timeLabel || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  // Tách phần thời gian trước dấu "·" / "•" (VD: "27 phút · May 10" hoặc "27 phút · Shop 12/12") để tên Page không làm sai ngày
  const segments = raw.split(/\s*[·•]\s*/).map(p => p.trim()).filter(Boolean);
  for (const seg of segments) {
    const parsed = parseSingleNotificationTimeSegmentAgeMs(seg, now);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Suy ra thời điểm phát sinh sự kiện thực tế (`eventAt` ms) của một thông báo:
 * - Ưu tiên `item.eventAt` nếu đã tính sẵn lúc quét.
 * - Với dữ liệu cũ chỉ lưu `timeLabel` tĩnh (VD "1 giờ") + `createdAt` (lúc quét hồi Thứ 7 tuần trước):
 *   tính ngược `createdAt - parseNotificationTimeLabelAgeMs(timeLabel, createdAt)` để tuổi thật luôn cộng dồn theo thời gian thực,
 *   KHÔNG bị đánh lừa bởi `updatedAt` (khi bấm Đã xử lý) hay `timeLabel` tĩnh đóng băng.
 */
export function resolveNotificationEventTimestamp(item = {}, now = Date.now()) {
  if (!item || typeof item !== 'object') return 0;
  const explicitEventAt = Number(item.eventAt || 0);
  if (Number.isFinite(explicitEventAt) && explicitEventAt > 0) {
    return explicitEventAt;
  }
  const rawLabel = String(item.timeLabel || '').trim();
  const createdTs = Number(item.createdAt || 0);
  const updatedTs = Number(item.updatedAt || 0);
  const capturedAt = createdTs > 0 ? createdTs : now;
  const labelAgeMs = parseNotificationTimeLabelAgeMs(rawLabel, capturedAt);
  if (labelAgeMs !== null) {
    return Math.max(0, capturedAt - labelAgeMs);
  }
  if (createdTs > 0 && updatedTs > 0) return Math.min(createdTs, updatedTs);
  if (createdTs > 0) return createdTs;
  if (updatedTs > 0) return updatedTs;
  return 0;
}

export function formatNotificationRelativeTime(itemOrTs, now = Date.now(), legacyTimeLabel = '') {
  const isObj = itemOrTs && typeof itemOrTs === 'object';
  const eventTs = isObj
    ? resolveNotificationEventTimestamp(itemOrTs, now)
    : (Number(itemOrTs) || 0);
  if (eventTs > 0) {
    const diffMs = Math.max(0, now - eventTs);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'Vừa xong';
    if (diffMin < 60) return `${diffMin} phút trước`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} giờ trước`;
    const diffDays = Math.floor(diffHr / 24);
    const dateStr = new Date(eventTs).toLocaleString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    if (diffDays === 1) return `Hôm qua · ${dateStr}`;
    if (diffDays < 7) return `${diffDays} ngày trước · ${dateStr}`;
    return dateStr;
  }
  const fallbackLabel = String(isObj ? (itemOrTs.timeLabel || '') : legacyTimeLabel).trim();
  return fallbackLabel || '--';
}

export function isNotificationWithinLast24Hours(item = {}, now = Date.now(), maxAgeMs = NOTIFICATION_MAX_AGE_MS) {
  if (!item || typeof item !== 'object') return false;
  const rawLabel = String(item.timeLabel || '').trim();
  const capturedAt = Number(item.createdAt || 0) > 0 ? Number(item.createdAt) : now;
  const labelAgeMs = parseNotificationTimeLabelAgeMs(rawLabel, capturedAt);
  if (labelAgeMs !== null) {
    if (labelAgeMs >= maxAgeMs && /^(?:\d+\s*(?:ngày|ngay|d|tuần|tuan|w|tháng|thang|mo|năm|nam|y)|hôm qua|hom qua|yesterday)/i.test(rawLabel)) {
      return false;
    }
    if (labelAgeMs > maxAgeMs) return false;
  }
  const eventTs = resolveNotificationEventTimestamp(item, now);
  if (eventTs > 0) {
    return Math.max(0, now - eventTs) <= maxAgeMs;
  }
  return false;
}

export function isNotificationOlderThanRetention(item = {}, now = Date.now(), retentionMs = NOTIFICATION_AUTO_DELETE_AGE_MS) {
  if (!item || typeof item !== 'object' || item.deleted) return false;
  const rawLabel = String(item.timeLabel || '').trim();
  const capturedAt = Number(item.createdAt || 0) > 0 ? Number(item.createdAt) : now;
  const labelAgeMs = parseNotificationTimeLabelAgeMs(rawLabel, capturedAt);
  if (labelAgeMs !== null && labelAgeMs > retentionMs) {
    return true;
  }
  const eventTs = resolveNotificationEventTimestamp(item, now);
  if (eventTs > 0 && (now - eventTs) > retentionMs) {
    return true;
  }
  return false;
}

export function pruneExpiredNotifications(list = [], now = Date.now(), retentionMs = NOTIFICATION_AUTO_DELETE_AGE_MS) {
  const arr = Array.isArray(list) ? list : [];
  let prunedCount = 0;
  let expiredTombstonesRemoved = 0;
  const nextList = [];

  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    if (item.deleted) {
      const delTs = Number(item.deletedAt || item.updatedAt || item.createdAt || now);
      if ((now - delTs) > DELETED_NOTIFICATION_TTL_MS) {
        expiredTombstonesRemoved++;
        continue;
      }
      nextList.push(item);
      continue;
    }
    if (isNotificationOlderThanRetention(item, now, retentionMs)) {
      prunedCount++;
      nextList.push({
        id: item.id,
        ownerUsername: normalizeNotificationOwner(item.ownerUsername),
        type: item.type || 'comment',
        accountId: item.accountId || '',
        deleted: true,
        deletedAt: now,
        updatedAt: now
      });
      continue;
    }
    nextList.push(item);
  }

  return { list: nextList, prunedCount, expiredTombstonesRemoved };
}

export function buildNotificationKey(item = {}) {
  const accId = String(item.accountId || item.accountFbId || '').trim();
  const type = item.type === 'message' ? 'message' : (item.type === 'pin' ? 'pin' : 'comment');
  const cleanTarget = normalizeFacebookTargetUrl(item.targetUrl || item.postUrl || '');
  const sender = String(item.senderName || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const snippetNorm = String(item.snippet || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 90);
  if (type === 'pin') {
    const pinKind = String(item.pinStatus || 'missing_pin').trim();
    return `pin|${accId}|${pinKind}`;
  }
  if (cleanTarget) {
    return `${type}|${accId}|url:${cleanTarget}|${sender}|${snippetNorm.slice(0, 40)}`;
  }
  return `${type}|${accId}|${sender}|${snippetNorm}`;
}

export function normalizeNotificationOwner(owner = '') {
  return String(owner || '').trim().toLowerCase();
}

export function isAdminNotificationActor(actor = {}) {
  if (!actor || typeof actor !== 'object') return false;
  if (actor.isAdmin === true) return true;
  if (String(actor.role || '').trim().toLowerCase() === 'admin') return true;
  const u = normalizeNotificationOwner(actor.username || actor.ownerUsername);
  return Boolean(u && (u.startsWith('nguyentrucduy') || u === 'admin' || u === 'admin_test'));
}

export function buildNotificationCompositeKey(item = {}) {
  const owner = normalizeNotificationOwner(item?.ownerUsername);
  const id = String(item?.id || '').trim();
  return `${owner}|${id}`;
}

export function normalizeNotificationItem(raw = {}, now = Date.now()) {
  const type = raw.type === 'message' ? 'message' : (raw.type === 'pin' ? 'pin' : 'comment');
  const snippet = String(raw.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const rawGroupRaw = String(raw.groupName || '').replace(/\s+/g, ' ').trim();
  const safeGroupName = sanitizeNotificationGroupName(rawGroupRaw);
  const hadPoisonedGroup = Boolean(rawGroupRaw) && !safeGroupName;
  const groupName = safeGroupName || (type === 'comment' ? extractGroupNameFromNotifText(snippet) : '');
  const postSnippet = hadPoisonedGroup
    ? ''
    : String(raw.postSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const targetUrl = normalizeFacebookTargetUrl(raw.targetUrl || raw.postUrl || '');
  const postUrl = normalizeFacebookTargetUrl(raw.postUrl || '');
  const phones = Array.isArray(raw.phones) && raw.phones.length > 0
    ? raw.phones
    : (type === 'pin' ? [] : extractPhonesFromText(`${raw.senderName || ''} ${snippet}`));

  const cleanTimeLabel = String(raw.timeLabel || '').trim().slice(0, 60);
  const createdAtVal = Number(raw.createdAt) || now;
  const updatedAtVal = Number(raw.updatedAt) || now;
  const explicitEventAt = Number(raw.eventAt || 0);
  const computedEventAt = (Number.isFinite(explicitEventAt) && explicitEventAt > 0)
    ? explicitEventAt
    : (() => {
        const labelAgeMs = parseNotificationTimeLabelAgeMs(cleanTimeLabel, createdAtVal);
        if (labelAgeMs !== null) return Math.max(0, createdAtVal - labelAgeMs);
        return Number(raw.createdAt) || Number(raw.updatedAt) || now;
      })();

  const item = {
    id: String(raw.id || '').trim() || buildNotificationKey({ ...raw, type, targetUrl, postUrl, snippet }),
    ownerUsername: normalizeNotificationOwner(raw.ownerUsername),
    type,
    pinStatus: String(raw.pinStatus || '').trim(),
    accountId: String(raw.accountId || '').trim(),
    accountName: String(raw.accountName || 'Tài khoản Facebook').trim(),
    accountType: raw.accountType === 'fanpage' ? 'fanpage' : 'personal',
    accountFbId: String(raw.accountFbId || '').trim(),
    senderName: String(raw.senderName || 'Khách hàng Facebook').trim().slice(0, 120),
    snippet,
    postSnippet,
    groupName,
    ownPostVerified: Boolean(raw.ownPostVerified),
    targetUrl: targetUrl || postUrl || ((type === 'message' || type === 'pin') ? 'https://www.facebook.com/messages/' : 'https://www.facebook.com/notifications/'),
    postUrl,
    timeLabel: cleanTimeLabel,
    eventAt: computedEventAt,
    phones,
    hasPhone: phones.length > 0,
    status: raw.status === 'handled' ? 'handled' : 'unread',
    deleted: Boolean(raw.deleted),
    deletedAt: raw.deleted ? (Number(raw.deletedAt) || now) : null,
    createdAt: createdAtVal,
    updatedAt: updatedAtVal,
    zaloNotifiedAt: raw.zaloNotifiedAt ? Number(raw.zaloNotifiedAt) : null
  };
  return item;
}

export function formatNotificationLocalDateKey(ts = Date.now(), tzOffsetMinutes = 420) {
  const n = Number(ts);
  const safeTs = Number.isFinite(n) && n > 0 ? n : Date.now();
  const d = new Date(safeTs + tzOffsetMinutes * 60_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function extractMessengerThreadIdFromUrl(url = '') {
  const s = String(url || '').trim();
  if (!s) return '';
  const m = s.match(/\/messages\/(?:e2ee\/|requests\/)?t\/([^/?#]+)/i) || s.match(/\/e2ee\/t\/([^/?#]+)/i);
  return m && m[1] ? m[1].toLowerCase() : '';
}

export function extractCommentIdFromUrl(url = '') {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://www.facebook.com' + (s.startsWith('/') ? s : '/' + s));
    return String(u.searchParams.get('reply_comment_id') || u.searchParams.get('comment_id') || '').trim().toLowerCase();
  } catch (_) {
    const m = s.match(/[?&](?:reply_comment_id|comment_id)=([^&#]+)/i);
    return m && m[1] ? m[1].trim().toLowerCase() : '';
  }
}

export function stripVolatileNotifParams(url = '') {
  const clean = normalizeFacebookTargetUrl(url);
  if (!clean) return '';
  try {
    const u = new URL(clean);
    u.searchParams.delete('notif_id');
    const qs = u.searchParams.toString();
    return `${u.origin}${u.pathname}${qs ? '?' + qs : ''}`;
  } catch (_) {
    return clean;
  }
}

export function normalizeSnippetForDedupe(snippet = '') {
  return String(snippet || '')
    .replace(/^\[tin nhắn đang chờ\]\s*/i, '')
    .replace(/\s*(?:·\s*)?(?:\d+\s*(?:phút|giờ|ngày|tuần|tháng|năm|giây|min|mins|hr|hrs|h|m|d|w)\s*(?:trước)?|vừa xong|just now|hôm nay|today)\s*$/i, '')
    .replace(/[“”"'.,!?;:()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

export function extractNotificationCanonicalMeta(item = {}, tzOffsetMinutes = 420) {
  const type = item.type === 'message' ? 'message' : (item.type === 'pin' ? 'pin' : 'comment');
  const url = item.targetUrl || item.postUrl || '';
  const ts = item.deleted ? (item.deletedAt || item.updatedAt || item.createdAt) : (item.createdAt || item.updatedAt);
  const phones = Array.isArray(item.phones) && item.phones.length
    ? item.phones
    : (type === 'pin' ? [] : extractPhonesFromText(`${item.senderName || ''} ${item.snippet || ''}`));
  return {
    owner: normalizeNotificationOwner(item.ownerUsername),
    accountId: String(item.accountId || '').trim().toLowerCase(),
    accountFbId: String(item.accountFbId || '').trim().toLowerCase(),
    accountName: String(item.accountName || '').trim().toLowerCase(),
    type,
    senderKey: String(item.senderName || '').trim().toLowerCase().replace(/\s+/g, ' '),
    commentId: extractCommentIdFromUrl(url),
    threadId: extractMessengerThreadIdFromUrl(url),
    postId: extractPostIdentityFromUrl(item.postUrl || url),
    urlCore: stripVolatileNotifParams(url),
    snippetCore: normalizeSnippetForDedupe(item.snippet || ''),
    dayKey: formatNotificationLocalDateKey(ts, tzOffsetMinutes),
    phones
  };
}

function hasBrandNewPhone(basePhones = [], incomingPhones = []) {
  if (!incomingPhones.length) return false;
  const baseSet = new Set(basePhones);
  return incomingPhones.some(p => !baseSet.has(p));
}

export function isSameDayNotificationDuplicate(a, b, options = {}) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  const tzOffset = Number.isFinite(Number(options.tzOffsetMinutes)) ? Number(options.tzOffsetMinutes) : 420;
  const ma = extractNotificationCanonicalMeta(a, tzOffset);
  const mb = extractNotificationCanonicalMeta(b, tzOffset);
  if (ma.type !== mb.type || ma.type === 'pin') return false;
  if (ma.owner !== mb.owner) return false;

  const sameAccount =
    (ma.accountId && mb.accountId && ma.accountId === mb.accountId) ||
    (ma.accountFbId && mb.accountFbId && ma.accountFbId === mb.accountFbId) ||
    (!ma.accountId && !mb.accountId && ma.accountName && ma.accountName === mb.accountName);
  if (!sameAccount) return false;

  // Luôn coi là trùng nếu trùng chính xác comment_id trên bài viết của nick
  if (ma.commentId && mb.commentId && ma.commentId === mb.commentId) return true;

  // Ngoài trường hợp trùng comment_id tuyệt đối, bộ lọc trùng trong ngày chỉ gộp cùng ngày quét
  if (ma.dayKey !== mb.dayKey) return false;

  const aGeneric = hasGenericNotificationPreviewOnly(a);
  const bGeneric = hasGenericNotificationPreviewOnly(b);
  const newPhoneAdded = hasBrandNewPhone(ma.phones, mb.phones);

  if (ma.type === 'comment') {
    if (ma.urlCore && mb.urlCore && ma.urlCore === mb.urlCore && ma.senderKey === mb.senderKey && !newPhoneAdded) {
      return true;
    }
    if (ma.postId && mb.postId && ma.postId === mb.postId && ma.senderKey === mb.senderKey) {
      if (ma.commentId && mb.commentId && ma.commentId !== mb.commentId) return false;
      if (!newPhoneAdded && (aGeneric || bGeneric || ma.snippetCore === mb.snippetCore || !ma.snippetCore || !mb.snippetCore)) {
        return true;
      }
      if (!newPhoneAdded && ma.snippetCore.length >= 8 && mb.snippetCore.length >= 8 &&
          (ma.snippetCore.includes(mb.snippetCore) || mb.snippetCore.includes(ma.snippetCore))) {
        return true;
      }
      // Cùng 1 khách bình luận nhiều lần/quét lại cùng bài trong ngày (không phát sinh SĐT mới) -> gộp 1 lần
      if (!newPhoneAdded) return true;
    }
    if (ma.senderKey && ma.senderKey === mb.senderKey && ma.snippetCore && ma.snippetCore === mb.snippetCore) {
      return true;
    }
    return false;
  }

  // Messenger / tin nhắn
  if (ma.threadId && mb.threadId && ma.threadId === mb.threadId) {
    if (!newPhoneAdded) return true;
  }
  if (ma.urlCore && mb.urlCore && ma.urlCore === mb.urlCore && ma.senderKey === mb.senderKey && !newPhoneAdded) {
    return true;
  }
  if (ma.senderKey && ma.senderKey === mb.senderKey && !newPhoneAdded) {
    if (aGeneric || bGeneric || (ma.snippetCore && ma.snippetCore === mb.snippetCore)) return true;
    if (ma.snippetCore.length >= 6 && mb.snippetCore.length >= 6 &&
        (ma.snippetCore.includes(mb.snippetCore) || mb.snippetCore.includes(ma.snippetCore))) {
      return true;
    }
  }
  return false;
}

export function dedupeDailyNotifications(list = [], options = {}) {
  const arr = Array.isArray(list) ? list.filter(Boolean) : [];
  if (arr.length <= 1) return { list: arr, removedCount: 0 };

  // Ưu tiên giữ mục có SĐT, có nội dung thật (không rỗng/generic), đã xử lý, hoặc mới nhất
  const score = (x) => {
    let s = 0;
    if (x.deleted) s -= 10000;
    if (!hasGenericNotificationPreviewOnly(x)) s += 100;
    if (x.hasPhone || (Array.isArray(x.phones) && x.phones.length > 0)) s += 50;
    if (x.postSnippet || x.groupName) s += 20;
    if (x.status === 'handled') s += 10;
    return s;
  };
  const sorted = [...arr].sort((a, b) => {
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0);
  });

  const kept = [];
  let removedCount = 0;
  for (const item of sorted) {
    if (item.deleted) {
      kept.push(item);
      continue;
    }
    const dup = kept.find(k => !k.deleted && isSameDayNotificationDuplicate(k, item, options));
    if (dup) {
      removedCount++;
      continue;
    }
    kept.push(item);
  }
  kept.sort((a, b) => (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0));
  return { list: kept, removedCount };
}

export function markNotificationsDeleted(list = [], predicateOrIds) {
  const arr = Array.isArray(list) ? list : [];
  const now = Date.now();
  const isTarget = typeof predicateOrIds === 'function'
    ? predicateOrIds
    : (item) => (Array.isArray(predicateOrIds) ? predicateOrIds.includes(item?.id) : item?.id === predicateOrIds);

  return arr.map(item => {
    if (!item || !isTarget(item)) return item;
    return {
      id: item.id,
      ownerUsername: normalizeNotificationOwner(item.ownerUsername),
      type: item.type || 'comment',
      accountId: item.accountId || '',
      accountFbId: item.accountFbId || '',
      accountName: item.accountName || '',
      senderName: item.senderName || '',
      snippet: String(item.snippet || '').slice(0, 140),
      targetUrl: item.targetUrl || '',
      postUrl: item.postUrl || '',
      deleted: true,
      deletedAt: item.deletedAt || now,
      updatedAt: now
    };
  });
}

const DELETED_NOTIFICATION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Gộp danh sách thông báo mới thu thập với danh sách đã lưu:
 * - Chống trùng theo `id` và bộ lọc trùng trong ngày (`dedupeDaily = true`)
 * - Nếu bản cũ đã `handled` hoặc `deleted`, giữ nguyên trạng thái để không tự mở lại hoặc báo trùng Zalo
 * - Giữ tombstone `deleted: true` (tối đa 14 ngày) để các lần quét/đồng bộ sau không hồi sinh mục đã xóa
 */
export function mergeFacebookNotifications(existingList = [], incomingList = [], optionsOrMax = MAX_FB_NOTIFICATIONS) {
  const isOptsObj = optionsOrMax && typeof optionsOrMax === 'object';
  const maxItems = isOptsObj ? (Number(optionsOrMax.maxItems) || MAX_FB_NOTIFICATIONS) : (Number(optionsOrMax) || MAX_FB_NOTIFICATIONS);
  const dedupeDaily = isOptsObj ? (optionsOrMax.dedupeDaily !== false) : true;
  const tzOffsetMinutes = isOptsObj && Number.isFinite(Number(optionsOrMax.tzOffsetMinutes)) ? Number(optionsOrMax.tzOffsetMinutes) : 420;

  const existingArr = Array.isArray(existingList) ? existingList : [];
  const incomingArr = Array.isArray(incomingList) ? incomingList : [];
  const map = new Map();
  const newlyAdded = [];
  let skippedDuplicates = 0;
  const now = Date.now();

  for (const raw of existingArr) {
    if (!raw || typeof raw !== 'object') continue;
    const item = normalizeNotificationItem(raw, now);
    map.set(item.id, item);
  }

  for (const raw of incomingArr) {
    if (!raw || typeof raw !== 'object') continue;
    const item = normalizeNotificationItem(raw, now);
    let prev = map.get(item.id);
    // Nếu chưa khớp exact id: kiểm tra trùng trong ngày (với cả mục đang hoạt động lẫn mục đã xóa trong ngày)
    if (!prev && !item.deleted && dedupeDaily) {
      for (const cand of map.values()) {
        if (!cand) continue;
        if (isSameDayNotificationDuplicate(cand, item, { tzOffsetMinutes })) {
          prev = cand;
          break;
        }
      }
    }
    // Luôn nâng cấp tại chỗ nếu trước đó có một thẻ trống/chung "(Không có nội dung xem trước)" cho cùng targetUrl + sender
    if (!prev && !item.deleted && !hasGenericNotificationPreviewOnly(item)) {
      const targetNorm = stripVolatileNotifParams(item.targetUrl || item.postUrl || '');
      const senderNorm = String(item.senderName || '').trim().toLowerCase();
      for (const cand of map.values()) {
        if (!cand || cand.deleted) continue;
        if (cand.type !== item.type || cand.accountId !== item.accountId) continue;
        if (normalizeNotificationOwner(cand.ownerUsername) !== normalizeNotificationOwner(item.ownerUsername)) continue;
        if (String(cand.senderName || '').trim().toLowerCase() !== senderNorm) continue;
        const candTarget = stripVolatileNotifParams(cand.targetUrl || cand.postUrl || '');
        if (!targetNorm || !candTarget || candTarget !== targetNorm) continue;
        if (hasGenericNotificationPreviewOnly(cand)) {
          prev = cand;
          break;
        }
      }
    }
    if (!prev) {
      map.set(item.id, item);
      if (!item.deleted) newlyAdded.push(item);
    } else {
      const nextDeleted = (prev.deleted && !raw.forceRestore) ? true : Boolean(item.deleted);
      const isPlaceholderUpgrade = !prev.deleted && hasGenericNotificationPreviewOnly(prev) && !hasGenericNotificationPreviewOnly(item);
      if (dedupeDaily && !item.deleted && (prev.deleted || !isPlaceholderUpgrade)) {
        skippedDuplicates++;
      }
      const nextSnippet = (!hasGenericNotificationPreviewOnly(item) && item.snippet)
        ? item.snippet
        : (prev.snippet || item.snippet);
      const nextPhones = item.phones.length
        ? (prev.phones.length ? [...new Set([...prev.phones, ...item.phones])] : item.phones)
        : (prev.phones.length ? prev.phones : (item.type === 'pin' ? [] : extractPhonesFromText(`${item.senderName || prev.senderName || ''} ${nextSnippet}`)));
      const nextPostSnippet = (raw.detailFetched && !hasGenericNotificationPreviewOnly(item))
        ? (item.postSnippet || '')
        : (item.postSnippet || (isInvalidNotificationGroupName(prev.groupName) ? '' : prev.postSnippet) || '');
      const nextGroupName = sanitizeNotificationGroupName(item.groupName) || sanitizeNotificationGroupName(prev.groupName) || extractGroupNameFromNotifText(item.snippet || prev.snippet) || '';
      const merged = {
        ...prev,
        id: prev.id,
        ownerUsername: item.ownerUsername || prev.ownerUsername || '',
        accountName: item.accountName || prev.accountName,
        accountType: item.accountType || prev.accountType,
        accountFbId: item.accountFbId || prev.accountFbId,
        senderName: item.senderName || prev.senderName,
        snippet: nextSnippet,
        postSnippet: nextPostSnippet,
        groupName: nextGroupName,
        ownPostVerified: Boolean(prev.ownPostVerified || item.ownPostVerified),
        targetUrl: item.targetUrl || prev.targetUrl,
        postUrl: item.postUrl || prev.postUrl,
        timeLabel: item.timeLabel || prev.timeLabel,
        eventAt: (prev.eventAt > 0 && item.eventAt > 0) ? Math.min(prev.eventAt, item.eventAt) : (prev.eventAt || item.eventAt || Math.min(prev.createdAt, item.createdAt)),
        phones: nextPhones,
        hasPhone: nextPhones.length > 0,
        status: prev.status === 'handled' ? 'handled' : item.status,
        deleted: nextDeleted,
        deletedAt: nextDeleted ? (prev.deletedAt || item.deletedAt || now) : null,
        createdAt: Math.min(prev.createdAt, item.createdAt),
        updatedAt: Math.max(prev.updatedAt, item.updatedAt),
        zaloNotifiedAt: prev.zaloNotifiedAt || item.zaloNotifiedAt || null
      };
      map.set(merged.id, merged);
    }
  }

  const allValues = Array.from(map.values());
  const activeItems = allValues
    .filter(x => !x.deleted)
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    .slice(0, maxItems);

  const tombstones = allValues
    .filter(x => x.deleted && (now - (x.deletedAt || x.updatedAt || x.createdAt || now)) <= DELETED_NOTIFICATION_TTL_MS)
    .sort((a, b) => (b.deletedAt || b.updatedAt || 0) - (a.deletedAt || a.updatedAt || 0))
    .slice(0, maxItems)
    .map(x => ({
      id: x.id,
      ownerUsername: normalizeNotificationOwner(x.ownerUsername),
      type: x.type,
      accountId: x.accountId,
      accountFbId: x.accountFbId || '',
      accountName: x.accountName || '',
      senderName: x.senderName || '',
      snippet: String(x.snippet || '').slice(0, 140),
      targetUrl: x.targetUrl || '',
      postUrl: x.postUrl || '',
      deleted: true,
      deletedAt: x.deletedAt || x.updatedAt || now,
      updatedAt: x.updatedAt || now
    }));

  return { merged: [...activeItems, ...tombstones], newlyAdded, skippedDuplicates };
}

export function filterNotificationsByViewerAccess(list = [], actor = {}, options = {}) {
  const arr = Array.isArray(list) ? list : [];
  if (isAdminNotificationActor(actor)) {
    return arr.filter(Boolean);
  }
  const viewer = normalizeNotificationOwner(actor?.username || actor?.ownerUsername);
  if (!viewer) return [];
  const allowUnownedLegacy = Boolean(options.allowUnownedLegacy);

  return arr.filter(item => {
    if (!item || typeof item !== 'object') return false;
    const itemOwner = normalizeNotificationOwner(item.ownerUsername);
    if (itemOwner) return itemOwner === viewer;
    return allowUnownedLegacy;
  });
}

export function mergeNotificationsAcrossOwners(ownerEntries = [], maxTotal = 1200) {
  const map = new Map();
  const now = Date.now();

  for (const entry of (Array.isArray(ownerEntries) ? ownerEntries : [])) {
    if (!entry) continue;
    const owner = normalizeNotificationOwner(entry.ownerUsername || entry.owner_username || '');
    const items = Array.isArray(entry.items || entry.payload) ? (entry.items || entry.payload) : [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const item = normalizeNotificationItem({
        ...raw,
        ownerUsername: raw.ownerUsername || owner
      }, now);
      if (item.deleted) continue;
      const key = buildNotificationCompositeKey(item);
      const prev = map.get(key);
      if (!prev || (item.updatedAt || 0) >= (prev.updatedAt || 0)) {
        map.set(key, prev ? {
          ...prev,
          ...item,
          snippet: (!hasGenericNotificationPreviewOnly(item) && item.snippet) ? item.snippet : (prev.snippet || item.snippet),
          postSnippet: item.postSnippet || prev.postSnippet || '',
          groupName: sanitizeNotificationGroupName(item.groupName) || sanitizeNotificationGroupName(prev.groupName) || extractGroupNameFromNotifText(item.snippet || prev.snippet) || '',
          ownPostVerified: Boolean(prev.ownPostVerified || item.ownPostVerified),
          status: (prev.status === 'handled' || item.status === 'handled')
            ? ((item.updatedAt || 0) >= (prev.updatedAt || 0) ? item.status : prev.status)
            : 'unread',
          zaloNotifiedAt: prev.zaloNotifiedAt || item.zaloNotifiedAt || null
        } : item);
      }
    }
  }

  return Array.from(map.values())
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    .slice(0, maxTotal);
}

export function countUnreadNotifications(list = []) {
  if (!Array.isArray(list)) return 0;
  return list.filter(x => x && !x.deleted && x.status !== 'handled').length;
}

export function filterFacebookNotifications(list = [], filters = {}) {
  const base = filters.viewerActor
    ? filterNotificationsByViewerAccess(list, filters.viewerActor, { allowUnownedLegacy: filters.allowUnownedLegacy })
    : (Array.isArray(list) ? list : []);
  const accountId = String(filters.accountId || 'all');
  const ownerFilter = normalizeNotificationOwner(filters.ownerUsername || 'all');
  const type = String(filters.type || 'all');
  const status = String(filters.status || 'all');
  const phoneOnly = Boolean(filters.phoneOnly);
  const ownPostsOnly = Boolean(filters.ownPostsOnly);
  const within24h = Boolean(filters.within24h);
  const nowTs = Number(filters.now) || Date.now();
  const trackedPostIdsByAccount = filters.trackedPostIdsByAccount || null;
  const dedupeDaily = Boolean(filters.dedupeDaily);
  const query = String(filters.query || '').trim().toLowerCase();

  const filtered = base.filter(item => {
    if (!item || item.deleted) return false;
    if (ownPostsOnly && !isNotificationRelevantToOwnPosts(item, { trackedPostIdsByAccount })) return false;
    if (within24h && !isNotificationWithinLast24Hours(item, nowTs)) return false;
    if (ownerFilter && ownerFilter !== 'all' && normalizeNotificationOwner(item.ownerUsername) !== ownerFilter) return false;
    if (accountId !== 'all') {
      const accComposite = `${normalizeNotificationOwner(item.ownerUsername)}|${item.accountId}`;
      if (item.accountId !== accountId && accComposite !== accountId) return false;
    }
    if (type !== 'all' && item.type !== type) return false;
    if (status === 'unread' && item.status === 'handled') return false;
    if (status === 'handled' && item.status !== 'handled') return false;
    if (phoneOnly && !item.hasPhone) return false;
    if (query) {
      const hay = `${item.ownerUsername || ''} ${item.accountName} ${item.senderName} ${item.snippet} ${item.postSnippet || ''} ${item.groupName || ''} ${(item.phones || []).join(' ')} ${item.targetUrl}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  return dedupeDaily ? dedupeDailyNotifications(filtered).list : filtered;
}

export function buildNotificationOwnerSummaries(list = []) {
  const map = new Map();
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item || item.deleted) continue;
    const owner = normalizeNotificationOwner(item.ownerUsername) || '(chưa gắn user)';
    if (!map.has(owner)) {
      map.set(owner, {
        ownerUsername: owner,
        total: 0,
        unread: 0,
        messages: 0,
        comments: 0,
        pinAlerts: 0
      });
    }
    const entry = map.get(owner);
    entry.total++;
    if (item.status !== 'handled') entry.unread++;
    if (item.type === 'message') entry.messages++;
    else if (item.type === 'comment') entry.comments++;
    else entry.pinAlerts++;
  }
  return Array.from(map.values())
    .sort((a, b) => {
      const aUnowned = a.ownerUsername === '(chưa gắn user)' ? 1 : 0;
      const bUnowned = b.ownerUsername === '(chưa gắn user)' ? 1 : 0;
      if (aUnowned !== bUnowned) return aUnowned - bUnowned;
      return (b.unread - a.unread) || (b.total - a.total) || a.ownerUsername.localeCompare(b.ownerUsername, 'vi');
    });
}

export function buildNotificationAccountSummaries(list = [], accounts = [], options = {}) {
  const accMap = new Map();
  const isAdmin = Boolean(options.isAdmin);
  const viewerOwner = normalizeNotificationOwner(options.viewerUsername || '');

  for (const a of (Array.isArray(accounts) ? accounts : [])) {
    if (!a?.id) continue;
    const owner = normalizeNotificationOwner(a.ownerUsername || viewerOwner);
    const key = isAdmin && owner ? `${owner}|${a.id}` : a.id;
    accMap.set(key, {
      key,
      accountId: a.id,
      ownerUsername: owner,
      accountName: a.name || 'Tài khoản',
      accountType: a.type === 'fanpage' ? 'fanpage' : 'personal',
      total: 0,
      unread: 0,
      messages: 0,
      comments: 0
    });
  }

  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item || item.deleted) continue;
    const owner = normalizeNotificationOwner(item.ownerUsername || viewerOwner);
    const rawAccId = item.accountId || `acc_${item.accountName}`;
    const key = (isAdmin && owner) ? `${owner}|${rawAccId}` : rawAccId;
    if (!accMap.has(key)) {
      accMap.set(key, {
        key,
        accountId: item.accountId || rawAccId,
        ownerUsername: owner,
        accountName: item.accountName || 'Tài khoản Facebook',
        accountType: item.accountType === 'fanpage' ? 'fanpage' : 'personal',
        total: 0,
        unread: 0,
        messages: 0,
        comments: 0
      });
    }
    const entry = accMap.get(key);
    entry.total++;
    if (item.status !== 'handled') entry.unread++;
    if (item.type === 'message') entry.messages++;
    else if (item.type === 'comment') entry.comments++;
    else entry.pinAlerts = (entry.pinAlerts || 0) + 1;
  }

  return Array.from(accMap.values())
    .filter(x => x.total > 0)
    .sort((a, b) => (b.unread - a.unread) || (b.total - a.total) || a.accountName.localeCompare(b.accountName, 'vi'));
}

export function formatInteractionZaloMessage(items = []) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return '';

  const msgCount = list.filter(i => i.type === 'message').length;
  const cmtCount = list.filter(i => i.type === 'comment').length;
  const pinCount = list.filter(i => i.type === 'pin').length;
  const parts = [];
  if (msgCount > 0) parts.push(`${msgCount} tin nhắn`);
  if (cmtCount > 0) parts.push(`${cmtCount} bình luận`);
  if (pinCount > 0) parts.push(`${pinCount} cảnh báo Mã PIN`);

  const lines = [
    `🔔 NTD AGENCY — CÓ ${parts.join(' & ').toUpperCase()} MỚI TỪ FACEBOOK`,
    ''
  ];

  const previewItems = list.slice(0, 6);
  for (const it of previewItems) {
    const icon = it.type === 'message' ? '💬 Tin nhắn' : (it.type === 'pin' ? '🔐 Kẹt Mã PIN' : '💭 Bình luận');
    const typeTag = it.accountType === 'fanpage' ? 'Page' : 'Nick';
    lines.push(`${icon} • ${typeTag}: ${it.accountName}`);
    lines.push(`👤 ${it.type === 'pin' ? 'Trạng thái' : 'Khách'}: ${it.senderName}`);
    if (it.snippet) {
      lines.push(`📝 "${it.snippet.slice(0, 140)}${it.snippet.length > 140 ? '...' : ''}"`);
    } else if (it.type === 'message') {
      lines.push('📝 "(Tin nhắn mã hóa đầu cuối — bấm link bên dưới để mở xem trực tiếp)"');
    }
    const cleanGroup = sanitizeNotificationGroupName(it.groupName);
    if (cleanGroup || it.postSnippet) {
      const ctxParts = [cleanGroup, it.postSnippet ? `"${it.postSnippet.slice(0, 80)}${it.postSnippet.length > 80 ? '...' : ''}"` : ''].filter(Boolean);
      lines.push(`📌 Bài viết: ${ctxParts.join(' — ')}`);
    }
    if (it.phones?.length) {
      lines.push(`📞 SĐT phát hiện: ${it.phones.join(', ')}`);
    }
    if (it.targetUrl) {
      lines.push(`🔗 ${it.targetUrl.slice(0, 220)}`);
    }
    lines.push('');
  }

  if (list.length > previewItems.length) {
    lines.push(`... và ${list.length - previewItems.length} thông báo khác. Mở mục "Thông báo" trên Webapp để xem & trả lời ngay!`);
  } else {
    lines.push('👉 Vào mục Thông báo trên Webapp và bấm "Mở nick trả lời" để phản hồi ngay.');
  }

  return lines.join('\n').slice(0, 1950);
}
