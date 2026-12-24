/**
 * NTD Agency – Post Comment Bump Helper (comments_helper.js)
 * Hỗ trợ xây dựng URL Nhật ký hoạt động Facebook (Bài viết và bình luận trong nhóm),
 * nhận diện bài viết do tài khoản tự đăng, xoay vòng nội dung Spintax/nhiều mẫu và chuẩn hóa cấu hình.
 */

export function spinCommentText(text = '') {
  const raw = String(text || '');
  if (!raw) return '';
  let prev = '';
  let result = raw;
  let maxIter = 20;
  while (result !== prev && maxIter-- > 0) {
    prev = result;
    result = result.replace(/\{\{([^{}]+)\}\}/g, (_, opts) => {
      const arr = opts.split('|');
      return arr[Math.floor(Math.random() * arr.length)];
    });
  }
  result = result.replace(/\(\(([^()]*)\)\)/g, (_, inner) => (Math.random() > 0.5 ? inner : ''));
  return result.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildFacebookActivityGroupPostsUrl(profileId = 'me') {
  const pid = String(profileId || '').trim() || 'me';
  return `https://www.facebook.com/${encodeURIComponent(pid)}/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false`;
}

export function extractGroupPermalinkKey(url = '') {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://www.facebook.com' + (s.startsWith('/') ? s : '/' + s));
    if (!/(?:^|\.)(?:facebook\.com|fb\.com)$/i.test(u.hostname)) return '';
    const p = u.pathname || '';
    const mGroupPerma = p.match(/\/groups\/([^/?#]+)\/(?:permalink|posts)\/([^/?#]+)/i);
    if (mGroupPerma) {
      return `groups/${mGroupPerma[1].toLowerCase()}/permalink/${mGroupPerma[2].toLowerCase()}`;
    }
    const storyFbid = u.searchParams.get('story_fbid') || u.searchParams.get('multi_permalinks');
    const gid = u.searchParams.get('id');
    if (storyFbid && gid) {
      return `story/${gid.toLowerCase()}/${storyFbid.split(',')[0].trim().toLowerCase()}`;
    }
    const mPost = p.match(/^\/([^/?#]+)\/(?:posts|videos|photos)\/([^/?#]+)/i);
    if (mPost) {
      return `post/${mPost[1].toLowerCase()}/${mPost[2].toLowerCase()}`;
    }
    const fbid = u.searchParams.get('fbid') || u.searchParams.get('v');
    if (fbid) {
      return `fbid/${fbid.toLowerCase()}`;
    }
    const cleanPath = p.replace(/\/+$/, '').toLowerCase();
    return cleanPath ? `${u.origin.toLowerCase()}${cleanPath}` : '';
  } catch (_) {
    return '';
  }
}

export function normalizeVietnameseMatchText(text = '') {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseKeywordList(raw = '') {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[\r\n,;]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = normalizeVietnameseMatchText(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export const DEFAULT_KEYWORD_GROUPS = [
  {
    id: 'preset_khai_truong',
    name: '🎉 Khai trương / Mở quán',
    keywords: ['khai trương', 'grand opening', 'sắp khai trương', 'tưng bừng khai trương', 'mở quán', 'thuê mặt bằng']
  },
  {
    id: 'preset_nha_tro',
    name: '🏠 Nhà trọ / Sinh viên',
    keywords: ['tìm phòng trọ', 'cần thuê phòng trọ', 'nhà trọ sinh viên', 'thuê nhà nguyên căn', 'chuyển trọ', 'tìm người ở ghép']
  },
  {
    id: 'preset_chuyen_nha',
    name: '🚚 Chuyển nhà / Tân gia',
    keywords: ['chuyển nhà', 'về nhà mới', 'tân gia', 'nhận bàn giao nhà', 'dọn về nhà mới']
  },
  {
    id: 'preset_wifi_internet',
    name: '📶 Cần lắp Wifi / Internet',
    keywords: ['lắp internet', 'lắp wifi', 'cần lắp wifi', 'lắp mạng nào tốt', 'nên lắp wifi hãng nào', 'wifi bị lag', 'kéo mạng']
  },
  {
    id: 'preset_noi_that',
    name: '🛋️ Nội thất / Decor',
    keywords: ['nội thất', 'thi công nội thất', 'thiết kế nội thất', 'hoàn thiện nội thất', 'decor nhà']
  },
  {
    id: 'preset_smart_home',
    name: '🏡 Smart Home / Nhà thông minh',
    keywords: ['smart home', 'nhà thông minh', 'khóa thông minh', 'khóa vân tay', 'lắp camera']
  },
  {
    id: 'preset_dien_nuoc',
    name: '⚡ Điện nước / Điện lạnh',
    keywords: ['điện nước', 'thi công điện nước', 'sửa điện nước', 'lắp đặt điện nước', 'lắp điều hòa']
  }
];

export const KEYWORD_SYNONYM_GROUPS = [
  ['lắp internet', 'lắp inernet', 'lắp wifi', 'lắp wi fi', 'lắp mạng', 'kéo mạng', 'cần lắp wifi', 'cần lắp mạng', 'cần lắp internet', 'lắp mạng nào tốt', 'nên lắp wifi hãng nào', 'mạng wifi', 'wifi bị lag', 'mạng chậm', 'cáp quang'],
  ['khai trương', 'grand opening', 'sắp khai trương', 'tưng bừng khai trương', 'mở quán', 'mở shop', 'khai trương cửa hàng', 'mở cửa hàng', 'khai trương spa', 'khai trương quán'],
  ['chuyển nhà', 'về nhà mới', 'dọn về nhà mới', 'tân gia', 'nhận bàn giao nhà', 'xây nhà mới', 'nhà mới'],
  ['tìm phòng trọ', 'cần thuê phòng trọ', 'nhà trọ sinh viên', 'thuê phòng trọ', 'phòng trọ', 'chuyển trọ', 'tìm trọ', 'thuê nhà nguyên căn', 'cần thuê nhà', 'tìm người ở ghép'],
  ['thuê mặt bằng', 'tìm mặt bằng', 'sang nhượng mặt bằng', 'mở văn phòng', 'setup quán'],
  ['nội thất', 'thi công nội thất', 'thiết kế nội thất', 'làm nội thất', 'hoàn thiện nội thất', 'decor nhà', 'đồ nội thất', 'tủ bếp', 'rèm cửa', 'sofa', 'hoàn thiện nhà'],
  ['smart home', 'smarthome', 'nhà thông minh', 'thiết bị thông minh', 'khóa thông minh', 'khóa vân tay', 'công tắc thông minh', 'rèm tự động', 'lắp camera', 'camera an ninh', 'gắn cam'],
  ['điện nước', 'thi công điện nước', 'sửa điện nước', 'lắp đặt điện nước', 'đi dây điện', 'đi đường điện', 'thợ điện nước', 'điện lạnh', 'lắp điều hòa', 'lắp máy lạnh']
];

export function expandKeywordsWithSynonyms(keywordsRaw = '', { enabled = true, maxPerGroup = 12 } = {}) {
  const base = parseKeywordList(keywordsRaw);
  if (!enabled || !base.length) return base;

  const out = [];
  const seen = new Set();
  const pushUnique = (kw) => {
    const clean = String(kw || '').replace(/\s+/g, ' ').trim();
    const nk = normalizeVietnameseMatchText(clean);
    if (!nk || seen.has(nk)) return false;
    seen.add(nk);
    out.push(clean);
    return true;
  };

  for (const kw of base) pushUnique(kw);

  const limit = Math.max(1, Number(maxPerGroup) || 12);
  for (const kw of base) {
    const nk = normalizeVietnameseMatchText(kw);
    if (!nk) continue;
    for (const group of KEYWORD_SYNONYM_GROUPS) {
      const matched = group.some(item => {
        const ni = normalizeVietnameseMatchText(item);
        return ni && (nk === ni || nk.includes(ni) || ni.includes(nk));
      });
      if (!matched) continue;
      let added = 0;
      for (const syn of group) {
        if (added >= limit) break;
        if (pushUnique(syn)) added++;
      }
    }
  }
  return out;
}

export function buildKeywordSearchQueries(keywordsRaw = '', locationsRaw = '') {
  // Chỉ tạo truy vấn tìm kiếm từ đúng từ khóa người dùng nhập (quét nhanh, không nhân bản URL);
  // việc hiểu & khớp từ đồng nghĩa được áp dụng trực tiếp khi đọc bài trên trang kết quả!
  const keywords = parseKeywordList(keywordsRaw);
  const locations = parseKeywordList(locationsRaw);
  if (!keywords.length) return [];
  if (!locations.length) return keywords;
  const queries = [];
  const seen = new Set();
  for (const kw of keywords) {
    for (const loc of locations) {
      const q = `${kw} ${loc}`.replace(/\s+/g, ' ').trim();
      const k = normalizeVietnameseMatchText(q);
      if (k && !seen.has(k)) {
        seen.add(k);
        queries.push(q);
      }
    }
  }
  return queries;
}

export const FB_SEARCH_FILTER_RECENT_AND_PUBLIC =
  'eyJyZWNlbnRfcG9zdHM6MCI6IntcIm5hbWVcIjpcInJlY2VudF9wb3N0c1wiLFwiYXJnc1wiOlwiXCJ9IiwicnBfYXV0aG9yOjAiOiJ7XCJuYW1lXCI6XCJtZXJnZWRfcHVibGljX3Bvc3RzXCIsXCJhcmdzXCI6XCJcIn0ifQ%3D%3D';
export const FB_SEARCH_FILTER_PUBLIC_ONLY =
  'eyJycF9hdXRob3I6MCI6IntcIm5hbWVcIjpcIm1lcmdlZF9wdWJsaWNfcG9zdHNcIixcImFyZ3NcIjpcIlwifSJ9';
export const FB_SEARCH_FILTER_RECENT_ONLY =
  'eyJyZWNlbnRfcG9zdHM6MCI6IntcIm5hbWVcIjpcInJlY2VudF9wb3N0c1wiLFwiYXJnc1wiOlwiXCJ9In0%3D';

export function buildFacebookSearchPostsUrl(query = '', { recentOnly = false, publicOnly = false } = {}) {
  const q = String(query || '').trim();
  if (!q) return 'https://www.facebook.com/search/posts/';
  const encodedQ = encodeURIComponent(q);
  if (recentOnly && publicOnly) {
    return `https://www.facebook.com/search/top?q=${encodedQ}&filters=${FB_SEARCH_FILTER_RECENT_AND_PUBLIC}`;
  }
  if (publicOnly) {
    return `https://www.facebook.com/search/top?q=${encodedQ}&filters=${FB_SEARCH_FILTER_PUBLIC_ONLY}`;
  }
  if (recentOnly) {
    return `https://www.facebook.com/search/top?q=${encodedQ}&filters=${FB_SEARCH_FILTER_RECENT_ONLY}`;
  }
  return `https://www.facebook.com/search/posts/?q=${encodedQ}`;
}

export function matchesSearchPostFilters(postText = '', { keywords = [], excludeKeywords = [] } = {}) {
  const normText = normalizeVietnameseMatchText(postText);
  if (!normText || normText.length < 4) return false;

  const excl = parseKeywordList(excludeKeywords);
  for (const bad of excl) {
    const nb = normalizeVietnameseMatchText(bad);
    if (nb && normText.includes(nb)) return false;
  }

  const incl = parseKeywordList(keywords);
  if (!incl.length) return true;
  return incl.some(kw => {
    const nk = normalizeVietnameseMatchText(kw);
    return nk && normText.includes(nk);
  });
}

export function normalizeGroupPermalinkUrl(url = '') {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://www.facebook.com' + (s.startsWith('/') ? s : '/' + s));
    if (!/(?:^|\.)(?:facebook\.com|fb\.com)$/i.test(u.hostname)) return '';
    const m = u.pathname.match(/^\/groups\/([^/?#]+)\/(?:permalink|posts)\/([^/?#]+)/i);
    if (m) {
      return `https://www.facebook.com/groups/${m[1]}/permalink/${m[2]}/`;
    }
    const keep = new URLSearchParams();
    for (const k of ['story_fbid', 'id', 'fbid', 'set']) {
      if (u.searchParams.has(k)) keep.set(k, u.searchParams.get(k));
    }
    const qs = keep.toString();
    return `https://www.facebook.com${u.pathname}${qs ? '?' + qs : ''}`;
  } catch (_) {
    return '';
  }
}

/**
 * Kiểm tra dòng trong Nhật ký hoạt động "Bài viết và bình luận trong nhóm" (category_key=GROUPPOSTS)
 * có phải là bài viết do nick tự đăng (khác với dòng "đã bình luận về..." / "bày tỏ cảm xúc...").
 */
export function isActivityRowOwnedGroupPost(text = '') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length < 6) return false;

  const REJECT_RE = /(đã bình luận về|đã trả lời bình luận|cũng đã bình luận|bày tỏ cảm xúc|đã thích|commented on|replied to|reacted to|liked a post)/i;
  if (REJECT_RE.test(raw)) return false;

  const OWNED_POST_RE = /(đã đăng(?:\s+(?:một\s+)?(?:bài viết|ảnh|hình ảnh|video|liên kết))?\s+trong|đã chia sẻ\s+.{0,60}\s+trong|đã thêm\s+.{0,40}\s+(?:vào|trong)\s+nhóm|posted in|shared\s+.{0,60}\s+in|added\s+.{0,40}\s+in)/i;
  return OWNED_POST_RE.test(raw);
}

/**
 * Chọn & xoay vòng nội dung bình luận cho 1 bài viết từ template cài đặt.
 * - `multiSampleMode === 'per_line'`: mỗi dòng không rỗng là 1 mẫu câu CMT ngẫu nhiên (vẫn hỗ trợ Spintax).
 * - Mặc định (`'spintax_block'`): tách các mẫu phân cách bởi `---` trên 1 dòng riêng; mỗi mẫu hỗ trợ nhiều dòng & Spintax `{{A|B|C}}`.
 */
export function pickCommentTextForPost(rawTemplate = '', multiSampleMode = 'spintax_block', indexHint = null) {
  const raw = String(rawTemplate || '').trim();
  if (!raw) return '';

  let samples = [];
  if (multiSampleMode === 'per_line') {
    samples = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } else {
    samples = raw.split(/\r?\n\s*---+\s*\r?\n/).map(s => s.trim()).filter(Boolean);
  }

  if (!samples.length) return '';
  let chosen = '';
  if (typeof indexHint === 'number' && Number.isFinite(indexHint) && indexHint >= 0) {
    chosen = samples[Math.floor(indexHint) % samples.length];
  } else {
    chosen = samples[Math.floor(Math.random() * samples.length)];
  }
  return spinCommentText(chosen);
}

function parseSinglePostAgeSegmentDays(rawSeg = '', nowMs = Date.now()) {
  const raw = String(rawSeg || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const rawLower = raw.toLowerCase();
  const s = normalizeVietnameseMatchText(raw);
  if (!s) return null;

  const nowDate = new Date(nowMs);
  const nowUtcDay = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const computeCalDiff = (year, month1, day) => {
    if (month1 < 1 || month1 > 12 || day < 1 || day > 31) return null;
    let y = year;
    let targetUtcDay = Date.UTC(y, month1 - 1, day);
    if (!year) {
      y = nowDate.getFullYear();
      targetUtcDay = Date.UTC(y, month1 - 1, day);
      if (targetUtcDay - nowUtcDay > 2 * 86400000) {
        y -= 1;
        targetUtcDay = Date.UTC(y, month1 - 1, day);
      }
    }
    return Math.max(0, Math.round((nowUtcDay - targetUtcDay) / 86400000));
  };

  // 1. Ngày cụ thể phải kiểm tra TRƯỚC các đơn vị giờ/phút (tránh nhầm "10 tháng 12 lúc 14h" thành 14 giờ)
  // 1a. Ngày tiếng Việt: "16 thang 12", "16 thang 12, 2026", "16 thang 12 luc 14:30"
  const mViDate = s.match(/(\d{1,2})\s*(?:thang|thg)\s*(\d{1,2})(?:\s*,?\s*(?:nam\s*)?(\d{4}))?/i);
  if (mViDate) {
    return computeCalDiff(mViDate[3] ? Number(mViDate[3]) : 0, Number(mViDate[2]), Number(mViDate[1]));
  }

  // 1b. Ngày dạng DD/MM/YYYY hoặc DD-MM-YYYY
  const mSlash = s.match(/(?:^|\b)(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\b|$)/);
  if (mSlash) {
    return computeCalDiff(Number(mSlash[3]), Number(mSlash[2]), Number(mSlash[1]));
  }

  // 1c. Ngày tiếng Anh: "Dec 16", "December 15, 2026", "16 Dec"
  // So khớp trên rawLower (giữ dấu tiếng Việt) để không nhận nhầm "Máy 10" / "Mấy 2" thành tháng 5 ("May")
  const MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };
  const mEn1 = rawLower.match(/^(?:on\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?(?:\b|$)/i);
  if (mEn1) {
    return computeCalDiff(mEn1[3] ? Number(mEn1[3]) : 0, MONTHS[mEn1[1].toLowerCase()], Number(mEn1[2]));
  }
  const mEn2 = rawLower.match(/^(?:on\s+)?(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s*,?\s*(\d{4}))?(?:\b|$)/i);
  if (mEn2) {
    return computeCalDiff(mEn2[3] ? Number(mEn2[3]) : 0, MONTHS[mEn2[2].toLowerCase()], Number(mEn2[1]));
  }

  // 1d. Thứ trong tuần (VD: "Thu 7 luc 14:20", "Saturday at 2 PM")
  const WEEKDAY_MAP = {
    'chu nhat': 0, cn: 0, sunday: 0, sun: 0,
    'thu 2': 1, 'thu hai': 1, t2: 1, monday: 1, mon: 1,
    'thu 3': 2, 'thu ba': 2, t3: 2, tuesday: 2, tue: 2,
    'thu 4': 3, 'thu tu': 3, t4: 3, wednesday: 3, wed: 3,
    'thu 5': 4, 'thu nam': 4, t5: 4, thursday: 4, thu: 4,
    'thu 6': 5, 'thu sau': 5, t6: 5, friday: 5, fri: 5,
    'thu 7': 6, 'thu bay': 6, t7: 6, saturday: 6, sat: 6
  };
  const mWeekday = s.match(/^(chu nhat|cn|thu\s*(?:hai|ba|tu|nam|sau|bay|[2-7])|t[2-7]|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)(?:\b|$)/i);
  if (mWeekday) {
    const key = mWeekday[1].replace(/\s+/g, ' ').toLowerCase();
    const targetDow = WEEKDAY_MAP[key];
    if (targetDow !== undefined) {
      const todayDow = nowDate.getDay();
      const diff = (todayDow - targetDow + 7) % 7;
      return diff === 0 ? 7 : diff;
    }
  }

  // 1e. Cụm từ tương đối số ít tiếng Anh ("about an hour ago", "a day ago", "a week ago", ...)
  if (/\b(?:about\s+)?(?:a|an)\s+(?:sec|second|min|minute)\b/i.test(rawLower)) return 0;
  if (/\b(?:about\s+)?(?:a|an)\s+(?:hr|hour)\b/i.test(rawLower)) return 1 / 24;
  if (/\b(?:about\s+)?a\s+day\b/i.test(rawLower)) return 1;
  if (/\b(?:about\s+)?a\s+week\b/i.test(rawLower)) return 7;
  if (/\b(?:about\s+)?a\s+month\b/i.test(rawLower)) return 30;
  if (/\b(?:about\s+)?a\s+year\b/i.test(rawLower)) return 365;

  // 2. Vừa xong / vài giây / phút / giờ
  if (/(?:^|\b)(?:vua xong|just now|now|moi day)(?:\b|$)/i.test(s)) return 0;
  if (/(?:^|\b)\d+\s*(?:giay|sec|secs|second|seconds|s)(?:\b|$)/i.test(s)) return 0;
  if (/(?:^|\b)\d+\s*(?:phut|min|mins|minute|minutes|m)(?:\b|$)/i.test(s)) return 0;
  const mHour = s.match(/(?:^|\b)(\d+)\s*(?:gio|tieng|hr|hrs|hour|hours|h)(?:\b|$)/i);
  if (mHour) return Number(mHour[1]) / 24;

  // 3. Hôm nay / Hôm qua
  if (/(?:^|\b)(?:hom nay|today)(?:\b|$)/i.test(s)) return 0;
  if (/(?:^|\b)(?:hom qua|yesterday)(?:\b|$)/i.test(s)) return 1;

  // 4. X ngày / X tuần / X tháng / X năm
  const mDay = s.match(/(?:^|\b)(\d+)\s*(?:ngay|day|days|d)(?:\b|$)/i);
  if (mDay) return Number(mDay[1]);
  const mWeek = s.match(/(?:^|\b)(\d+)\s*(?:tuan|week|weeks|w)(?:\b|$)/i);
  if (mWeek) return Number(mWeek[1]) * 7;
  const mMonthRel = s.match(/(?:^|\b)(\d+)\s*(?:thang|month|months|mo)(?:\b|$)/i);
  if (mMonthRel && !/\d+\s*thang\s*\d+/.test(s)) return Number(mMonthRel[1]) * 30;
  const mYearRel = s.match(/(?:^|\b)(\d+)\s*(?:nam|year|years|yr|yrs|y)(?:\b|$)/i);
  if (mYearRel) return Number(mYearRel[1]) * 365;

  return null;
}

export function parseFacebookPostAgeDays(rawLabel = '', nowMs = Date.now()) {
  const raw = String(rawLabel || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const segments = raw.split(/\s*[·•]\s*/).map(p => p.trim()).filter(Boolean);
  for (const seg of segments) {
    const parsed = parseSinglePostAgeSegmentDays(seg, nowMs);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function isSearchPostWithinAgeDays(rawLabel = '', maxAgeDays = 2, nowMs = Date.now()) {
  const limit = Number(maxAgeDays);
  if (!Number.isFinite(limit) || limit <= 0) return true;
  const ageDays = parseFacebookPostAgeDays(rawLabel, nowMs);
  if (ageDays === null) return false;
  return ageDays <= limit;
}

export function normalizePostCommentConfig(raw = {}) {
  const mode = raw.mode === 'keyword_search' ? 'keyword_search' : 'own_posts';
  const gapMinRaw = Math.max(5, Number(raw.gapMin) || 30);
  const gapMaxRaw = Math.max(gapMinRaw, Number(raw.gapMax) || Math.max(gapMinRaw, 60));
  const postCount = Math.min(200, Math.max(1, Number(raw.postCountPerAccount) || 10));
  const multiSampleMode = raw.multiSampleMode === 'per_line' ? 'per_line' : 'spintax_block';
  const rawAge = raw.maxPostAgeDays === undefined || raw.maxPostAgeDays === null || raw.maxPostAgeDays === ''
    ? 2
    : Number(raw.maxPostAgeDays);
  const maxPostAgeDays = Number.isFinite(rawAge) ? Math.max(0, Math.min(30, Math.round(rawAge))) : 2;
  return {
    mode,
    commentText: String(raw.commentText || '').trim(),
    postCountPerAccount: postCount,
    gapMin: gapMinRaw,
    gapMax: gapMaxRaw,
    multiSampleMode,
    skipAlreadyCommented: Boolean(raw.skipAlreadyCommented),
    searchKeywords: String(raw.searchKeywords || '').trim(),
    searchLocations: String(raw.searchLocations || '').trim(),
    excludeKeywords: String(raw.excludeKeywords || '').trim(),
    expandSynonyms: raw.expandSynonyms !== undefined ? Boolean(raw.expandSynonyms) : true,
    recentOnly: raw.recentOnly !== undefined ? Boolean(raw.recentOnly) : true,
    maxPostAgeDays,
    dedupeAcrossAccounts: raw.dedupeAcrossAccounts !== undefined ? Boolean(raw.dedupeAcrossAccounts) : true
  };
}
