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
  return `https://www.facebook.com/${encodeURIComponent(pid)}/allactivity/?activity_history=false&category_key=GROUPPOSTS&manage_mode=false&should_load_landing_page=true`;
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
    const cleanPath = p.replace(/\/+$/, '').toLowerCase();
    return cleanPath ? `${u.origin.toLowerCase()}${cleanPath}` : '';
  } catch (_) {
    return '';
  }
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

export function normalizePostCommentConfig(raw = {}) {
  const gapMinRaw = Math.max(5, Number(raw.gapMin) || 30);
  const gapMaxRaw = Math.max(gapMinRaw, Number(raw.gapMax) || Math.max(gapMinRaw, 60));
  const postCount = Math.min(200, Math.max(1, Number(raw.postCountPerAccount) || 10));
  const multiSampleMode = raw.multiSampleMode === 'per_line' ? 'per_line' : 'spintax_block';
  return {
    commentText: String(raw.commentText || '').trim(),
    postCountPerAccount: postCount,
    gapMin: gapMinRaw,
    gapMax: gapMaxRaw,
    multiSampleMode,
    skipAlreadyCommented: Boolean(raw.skipAlreadyCommented)
  };
}
