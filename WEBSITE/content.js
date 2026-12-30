(()=>{
 if(globalThis.__duyPoster)return;globalThis.__duyPoster=true;

 // Đảm bảo trang luôn được Facebook coi là đang mở trực tiếp (visible & focused)
 // ngay cả khi người dùng chuyển sang cửa sổ Chrome khác hoặc thu nhỏ (minimize) trình duyệt.
 try {
  Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
  Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
  document.hasFocus = () => true;
  window.hasFocus = () => true;
 } catch (_) {}

 // Tiêm script dự phòng vào DOM trang web (MAIN WORLD) để React Scheduler & Lexical không bị tạm dừng khi Chrome thu nhỏ,
 // đồng thời hook fetch & XMLHttpRequest để bắt trực tiếp permalink bài viết từ phản hồi GraphQL của Facebook
 try {
  const sc = document.createElement('script');
  sc.textContent = `
   try {
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
    Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
    document.hasFocus = () => true;
    window.hasFocus = () => true;
    const stopEvt = e => { if (e) try { e.stopImmediatePropagation(); } catch (_) {} };
    window.addEventListener('visibilitychange', stopEvt, true);
    document.addEventListener('visibilitychange', stopEvt, true);
    window.addEventListener('blur', stopEvt, true);
   } catch (_) {}

   (function() {
    if (window.__ntd_graphql_hooked) return;
    window.__ntd_graphql_hooked = true;

    const RATE_LIMIT_CODES = new Set([368, 1376025, 1376021, 1675004, 1404078, 1404102, 2069019, 2069032]);
    const RATE_LIMIT_MSG_RE = /(we limit how often|limit how often|protect the community from spam|we restrict how often|to prevent misuse|temporarily blocked|temporarily restricted|you can.?t use this feature|you cannot use this feature|you can.?t post right now|you cannot post right now|action blocked|this action was blocked|going too fast|too many requests|slow down|try again later|giới hạn tần suất|hạn chế tần suất|bảo vệ cộng đồng khỏi thư rác|ngăn chặn hành vi lạm dụng|tạm thời bị chặn|bị chặn tạm thời|tạm thời bị hạn chế|tài khoản(?: của bạn)?(?: hiện| đang)? bị hạn chế|không thể (?:dùng|sử dụng) tính năng này|không thể đăng(?: bài)?(?: ngay)? lúc này|hành động(?: này)?(?: đã)? bị chặn|thao tác quá nhanh|quá nhiều yêu cầu|thử lại sau)/i;

    function checkGraphQLForPostCreated(txt, reqBody, reqUrl) {
     if (!txt || typeof txt !== 'string') return;
     try {
      // BẮT BUỘC: Chỉ kiểm tra nếu đây là mutation tạo bài viết (reject các query tải feed, comment, notification...)
      const isCreateReq = (reqBody && /CometGroupPostCreateMutation|CometGroupPendingPostCreateMutation|ComposerStoryCreateMutation|group_post_create|pending_post_create|CreateGroupPost/i.test(reqBody)) ||
                          (reqUrl && /CometGroupPostCreateMutation|CometGroupPendingPostCreateMutation|ComposerStoryCreateMutation/i.test(reqUrl));
      const isCreateRes = /"group_post_create"|"pending_post_create"|"CometGroupPostCreateMutation"/i.test(txt);

      const unescaped = txt.replace(/\\u00253A/g, ':').replace(/\\u00252F/g, '/').replace(/\\u002F/g, '/').replace(/\\\//g, '/');

      // Kiểm tra lỗi GraphQL (kể cả khi response kèm code 368 / 1376025 hoặc thông báo rate limit trong mutation)
      if (isCreateReq || isCreateRes || /"errors"\s*:|error_code|errorCode|errorSummary|errorDescription/i.test(unescaped)) {
       const codeMatch = unescaped.match(/"(?:code|error_code|errorCode)"\s*:\s*(\d+)/);
       const errCode = codeMatch ? Number(codeMatch[1]) : 0;
       const summaryMatch = unescaped.match(/"(?:description|errorDescription|summary|errorSummary|message)"\s*:\s*"([^"]{3,400})"/i);
       const errText = summaryMatch ? summaryMatch[1] : '';
       const hasErrorEnvelope = /"errors"\s*:\s*\[/i.test(unescaped) || errCode > 0;
       if (hasErrorEnvelope && (RATE_LIMIT_CODES.has(errCode) || ((isCreateReq || isCreateRes) && RATE_LIMIT_MSG_RE.test(unescaped)))) {
        const reasonMsg = errText || ('Facebook GraphQL từ chối đăng bài (Spam Rate Limit' + (errCode ? ', mã ' + errCode : '') + ').');
        try {
         document.documentElement.dataset.ntdCapturedPostError = reasonMsg;
         document.documentElement.dataset.ntdCapturedPostErrorCode = errCode ? String(errCode) : '';
        } catch (_) {}
        window.dispatchEvent(new CustomEvent('__ntd_fb_post_error', {
         detail: { message: reasonMsg, code: errCode || null, rateLimited: true }
        }));
        return;
       }
      }

      if (!isCreateReq && !isCreateRes) return;
      let full = '';
      let isPending = /pending approval|chờ phê duyệt|chờ duyệt|"pending_post_create"|"pending_post"/i.test(unescaped);

      // Ưu tiên 1: Lấy URL từ story hoặc pending_post bên trong mutation kết quả
      const storyMatch = unescaped.match(/"(?:story|pending_post|post)":\s*\{[^}]*?"url":\s*"([^"]+)"/i) ||
                         unescaped.match(/"group_post_create"[^}]+?"url":\s*"([^"]+)"/i) ||
                         unescaped.match(/"url"\s*:\s*"(https?:\/\/[a-z0-9.]*facebook\.com\/groups\/[^"]+\/(?:posts|permalink|pending_posts)\/[^"]+)"/i);

      if (storyMatch && storyMatch[1]) {
       full = storyMatch[1];
      } else {
       const m = unescaped.match(/(https?:\\/\\/[a-z0-9.]*facebook\\.com)?(\\/groups\\/[^/\\"\\'\\s<>]+\\/(?:posts|permalink|pending_posts)\\/[a-zA-Z0-9_.-]+)/i);
       if (m && m[2]) full = m[2];
      }

      if (full) {
       if (!full.startsWith('http')) full = 'https://www.facebook.com' + full;
       if (!full.endsWith('/')) full += '/';
       if (full.includes('/pending_posts/')) isPending = true;

       try {
        document.documentElement.dataset.ntdCapturedPostUrl = full;
        document.documentElement.dataset.ntdCapturedIsPending = isPending ? 'true' : 'false';
       } catch (_) {}

       window.dispatchEvent(new CustomEvent('__ntd_fb_post_created', {
        detail: { url: full, isPending: isPending }
       }));
      }
     } catch (_) {}
    }

    if (typeof window.fetch === 'function') {
     const origFetch = window.fetch;
     window.fetch = async function(...args) {
      const res = await origFetch.apply(this, args);
      try {
       const url = (args[0] && typeof args[0] === 'string') ? args[0] : (args[0]?.url || '');
       if (url.includes('/api/graphql/') || url.includes('/graphql')) {
        let reqBody = '';
        if (args[1] && args[1].body) {
         const b = args[1].body;
         if (typeof b === 'string') {
          reqBody = b;
         } else if (b instanceof FormData) {
          try { reqBody = b.get('fb_api_req_friendly_name') || ''; } catch (_) {}
         } else if (b instanceof URLSearchParams) {
          reqBody = b.toString();
         }
        }
        res.clone().text().then(txt => checkGraphQLForPostCreated(txt, reqBody, url)).catch(() => {});
       }
      } catch (_) {}
      return res;
     };
    }

    if (typeof window.XMLHttpRequest === 'function') {
     const origOpen = XMLHttpRequest.prototype.open;
     const origSend = XMLHttpRequest.prototype.send;
     XMLHttpRequest.prototype.open = function(method, url) {
      this.__ntd_url = url;
      return origOpen.apply(this, arguments);
     };
     XMLHttpRequest.prototype.send = function(body) {
      const reqBody = (body && typeof body === 'string') ? body : '';
      this.addEventListener('load', function() {
       try {
        if (this.__ntd_url && (this.__ntd_url.includes('/api/graphql/') || this.__ntd_url.includes('/graphql'))) {
         checkGraphQLForPostCreated(this.responseText, reqBody, this.__ntd_url);
        }
       } catch (_) {}
      });
      return origSend.apply(this, arguments);
     };
    }
   })();
  `;
  (document.head || document.documentElement).appendChild(sc);
  sc.remove();
 } catch (_) {}

 // Lắng nghe link bài viết & lỗi Spam Rate Limit được bắt trực tiếp từ GraphQL của Facebook
 let networkCapturedPostUrl = '';
 let networkCapturedIsPending = false;
 let networkCapturedPostError = '';
 let networkCapturedPostErrorCode = null;
 const SPAM_RATE_LIMIT_RE = /(we limit how often you can|limit how often|protect the community from spam|we restrict how often|to prevent misuse|you can.?t use this feature|you cannot use this feature|this feature is temporarily blocked|you.?re temporarily restricted|you.?re temporarily blocked|you are temporarily restricted|you are temporarily blocked|you.?re currently restricted|temporarily restricted|temporarily blocked|blocked from posting|restricted from posting|you can.?t post right now|you cannot post right now|action blocked|this action was blocked|going too fast|too many requests|slow down|misusing this feature|giới hạn tần suất|hạn chế tần suất|chúng tôi hạn chế|bảo vệ cộng đồng khỏi thư rác|ngăn chặn hành vi lạm dụng|thao tác quá nhanh|đăng quá nhanh|đăng bài quá nhanh|quá nhiều yêu cầu|tạm thời bị chặn|bị chặn tạm thời|bạn đã bị chặn|tạm thời bị hạn chế|tạm thời hạn chế|chặn tạm thời|tạm chặn tính năng|tính năng này tạm thời bị khóa|tính năng này hiện không khả dụng|hạn chế tính năng|tài khoản(?: của bạn)?(?: hiện| đang)? bị hạn chế|bạn(?: hiện| tạm thời)? không thể (?:dùng|sử dụng) tính năng này|không thể (?:dùng|sử dụng) tính năng này|bạn(?: hiện| tạm thời)? không thể đăng bài|không thể đăng(?: bài)?(?: ngay)? lúc này|hạn chế đăng bài|bị chặn đăng bài|hành động(?: này)?(?: đã)? bị chặn|dùng nhầm tính năng|facebook cảnh báo spam|facebook giới hạn đăng bài|spam rate limit|rate limit)/i;
 const SPAM_ALERT_SOFT_RE = /(try again later|thử lại sau|vui lòng thử lại sau|misuse|violation)/i;
 const RATE_LIMIT_GRAPHQL_CODES = new Set([368, 1376025, 1376021, 1675004, 1404078, 1404102, 2069019, 2069032]);

 function getNetworkCapturedRateLimitError() {
  const errMsg = networkCapturedPostError || document.documentElement?.dataset?.ntdCapturedPostError || '';
  const errCodeRaw = networkCapturedPostErrorCode || document.documentElement?.dataset?.ntdCapturedPostErrorCode || '';
  const errCode = errCodeRaw ? Number(errCodeRaw) : 0;
  if (!errMsg && !errCode) return null;
  if (RATE_LIMIT_GRAPHQL_CODES.has(errCode) || SPAM_RATE_LIMIT_RE.test(errMsg) || SPAM_ALERT_SOFT_RE.test(errMsg)) {
   return {
    isBlocked: true,
    errorCode: errCode || undefined,
    reason: '🛑 Facebook giới hạn đăng bài (Spam Rate Limit): ' + (errMsg || ('Mã lỗi ' + errCode)) + ' Đã dừng chiến dịch để bảo vệ tài khoản.'
   };
  }
  return null;
 }

 try {
  window.addEventListener('__ntd_fb_post_created', (e) => {
   if (e.detail?.url) {
    networkCapturedPostUrl = e.detail.url;
    if (e.detail.isPending) networkCapturedIsPending = true;
   }
  });
  window.addEventListener('__ntd_fb_post_error', (e) => {
   if (e.detail?.rateLimited || e.detail?.message || e.detail?.code) {
    networkCapturedPostError = String(e.detail.message || 'Facebook chặn đăng bài (Spam Rate Limit)');
    if (e.detail.code) networkCapturedPostErrorCode = Number(e.detail.code);
   }
  });
 } catch (_) {}

 const seenJobs=new Set();
 const delay=ms=>new Promise(r=>setTimeout(r,ms));

 const visible = e => {
  if (!e || !e.isConnected) return false;
  try {
   if (e.hidden || e.getAttribute('aria-hidden') === 'true') return false;
   if (e.closest('[hidden], [aria-hidden="true"]')) return false;

   const s = getComputedStyle(e);
   if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;

   const rects = e.getClientRects();
   if (rects.length > 0 && (rects[0].width > 0 || rects[0].height > 0)) return true;
   if (e.offsetWidth > 0 || e.offsetHeight > 0 || e.offsetParent !== null) return true;

   // Khi cửa sổ Chrome bị thu nhỏ (minimize) hoặc chạy nền, Chromium không render layout
   // nên offsetWidth / rects có thể bằng 0. Nếu phần tử không bị CSS ẩn thì coi là hiển thị hợp lệ.
   if (typeof e.checkVisibility === 'function') {
    try {
     return e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    } catch (_) {}
   }
   return true;
  } catch (_) {
   return false;
  }
 };

 const label = e => {
  if (!e) return '';
  return (
   e.getAttribute('aria-label') ||
   e.placeholder ||
   e.getAttribute('data-placeholder') ||
   e.getAttribute('aria-placeholder') ||
   e.getAttribute('title') ||
   e.innerText ||
   e.textContent ||
   ''
  ).trim();
 };

 const buttons = root => [...root.querySelectorAll('[role="button"],button')].filter(visible);
 const one = (arr, what) => {
  if (!arr || arr.length === 0) throw Error('Không tìm thấy ' + what + '.');
  return arr[0];
 };

 function cleanFacebookPostUrl(url) {
  if (!url || typeof url !== 'string') return '';
  try {
   let raw = url.trim();
   if (raw.startsWith('/')) {
    raw = 'https://www.facebook.com' + raw;
   }
   const u = new URL(raw);
   if (!u.hostname.includes('facebook.com')) return '';

   // 1. Dạng link nhóm chuẩn: /groups/<name_or_id>/posts/<postId>/ hoặc /permalink/<postId>/
   // Hỗ trợ cả post ID dạng pfbid... (alphanumeric) lẫn dãy số numeric truyền thống
   const m = u.pathname.match(/\/groups\/([^/]+)\/(posts|permalink)\/([a-zA-Z0-9_.-]+)/i);
   if (m) {
    return `https://www.facebook.com/groups/${m[1]}/posts/${m[3]}/`;
   }

   // 2. Dạng query params: /permalink.php?story_fbid=<postId>&id=<groupId>
   const fbid = u.searchParams.get('story_fbid') || u.searchParams.get('fbid') || u.searchParams.get('post_id');
   const gid = u.searchParams.get('id');
   if (fbid && gid) {
    return `https://www.facebook.com/groups/${gid}/posts/${fbid}/`;
   }

   // 3. Dạng bài viết chờ duyệt: /groups/<name_or_id>/pending_posts/<postId>/
   const pMatch = u.pathname.match(/\/groups\/([^/]+)\/pending_posts\/([a-zA-Z0-9_.-]+)/i);
   if (pMatch) {
    return `https://www.facebook.com/groups/${pMatch[1]}/pending_posts/${pMatch[2]}/`;
   }

   // 4. Dạng bài viết của bạn trong nhóm: /groups/<name_or_id>/your_posts/
   const yMatch = u.pathname.match(/\/groups\/([^/]+)\/your_posts/i);
   if (yMatch) {
    return `https://www.facebook.com/groups/${yMatch[1]}/your_posts/`;
   }

   // 5. Dạng bài viết trên user / page: /<id>/posts/<postId>
   const upMatch = u.pathname.match(/\/([a-zA-Z0-9_.-]+)\/posts\/([a-zA-Z0-9_.-]+)/i);
   if (upMatch && !['groups', 'stories', 'watch', 'events', 'marketplace', 'gaming'].includes(upMatch[1].toLowerCase())) {
    return `https://www.facebook.com/${upMatch[1]}/posts/${upMatch[2]}/`;
   }

   // 6. Query param story_fbid độc lập
   if (fbid) {
    return `https://www.facebook.com/permalink.php?story_fbid=${fbid}`;
   }

   // 7. Link bài viết nhóm có chứa /posts/ hoặc /permalink/
   if (u.pathname.includes('/groups/') && (u.pathname.includes('/posts/') || u.pathname.includes('/permalink/'))) {
    u.search = '';
    u.hash = '';
    return u.toString();
   }
   return '';
  } catch (_) {
   return '';
  }
 }

 const NON_GROUP_ROUTE_SLUGS = new Set([
  'feed', 'discover', 'joins', 'create', 'search', 'notifications',
  'marketplace', 'categories', 'your_groups', 'manage', 'browse'
 ]);

 function isRealGroupSlug(slug) {
  const s = String(slug || '').trim().toLowerCase();
  return Boolean(s && !NON_GROUP_ROUTE_SLUGS.has(s));
 }

 function extractGroupId(url) {
  if (!url || typeof url !== 'string') return '';
  try {
   const clean = url.trim();
   const m = clean.match(/\/groups\/([^/?#]+)/i);
   if (m && m[1]) return decodeURIComponent(m[1]).toLowerCase();
   if (clean.includes('id=')) {
    const u = new URL(clean.startsWith('http') ? clean : 'https://www.facebook.com/' + clean);
    const gid = u.searchParams.get('id');
    if (gid) return gid.toLowerCase();
   }
   if (!clean.includes('/') && !clean.includes('.')) {
    return clean.toLowerCase();
   }
  } catch (_) {}
  return '';
 }

 function doesPageDomReferenceGroupId(targetGid) {
  const cleanTarget = String(targetGid || '').trim().toLowerCase();
  if (!cleanTarget) return false;
  try {
   const metaNodes = document.querySelectorAll?.('meta[property="al:android:url"], meta[property="al:ios:url"], link[rel="canonical"]') || [];
   for (const node of metaNodes) {
    const val = String(node.getAttribute?.('content') || node.getAttribute?.('href') || '').toLowerCase();
    if (val && (val.includes('fb://group/' + cleanTarget) || val.includes('/groups/' + cleanTarget))) {
     return true;
    }
   }
   const groupLinks = document.querySelectorAll?.(`a[href*="/groups/${cleanTarget}"]`) || [];
   if (groupLinks.length > 0) return true;
   const html = String(document.documentElement?.innerHTML || '');
   if (html) {
    const escaped = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:"(?:groupID|group_id|entity_id)"\\s*:\\s*"${escaped}"|fb:\\/\\/group\\/${escaped}|\\/groups\\/${escaped}(?:[/?#"']|$))`, 'i');
    if (re.test(html)) return true;
   }
  } catch (_) {}
  return false;
 }

 function isCurrentPageMatchingTargetGroup(job) {
  const curHref = String(location.href || (location.origin + location.pathname) || '');
  const curGid = extractGroupId(curHref);
  const targetGid = extractGroupId(job?.url || '');
  const resolvedGid = extractGroupId(job?.resolvedGroupUrl || '');

  // 1. Khớp trực tiếp Group ID/Slug (bỏ qua khác biệt www./m./web./facebook.com, ?ref=..., /buy_sell_discussion, /about...)
  if (targetGid && curGid && curGid === targetGid) {
   return true;
  }

  // 2. Khớp với slug/ID nhóm mà Worker vừa nhận ngay sau khi Facebook tự redirect từ job.url (vd: /groups/487905509774865 -> /groups/tennhom/)
  if (resolvedGid && isRealGroupSlug(resolvedGid) && curGid && curGid === resolvedGid) {
   return true;
  }

  // 3. Khớp qua slug đã được xác nhận trong phiên chạy hoặc xác minh trực tiếp qua DOM/meta/HTML Facebook (ID số <-> vanity slug)
  if (curGid && isRealGroupSlug(curGid) && targetGid && isRealGroupSlug(targetGid)) {
   if (job?._acceptedGroupSlug && curGid === job._acceptedGroupSlug) {
    return true;
   }
   if (doesPageDomReferenceGroupId(targetGid)) {
    if (job && typeof job === 'object') job._acceptedGroupSlug = curGid;
    return true;
   }
  }

  // 4. Fallback chuẩn hóa URL bỏ subdomain facebook và query string
  const normUrl = (u) => String(u || '')
   .trim()
   .replace(/[?#].*$/, '')
   .replace(/^https?:\/\/(?:www\.|m\.|web\.|mbasic\.)?facebook\.com/i, 'https://www.facebook.com')
   .replace(/\/+$/, '')
   .toLowerCase();
  const currentNorm = normUrl(location.origin + location.pathname);
  const targetNorm = normUrl(job?.url || '');
  return Boolean(currentNorm && targetNorm && (currentNorm === targetNorm || currentNorm.startsWith(targetNorm + '/') || targetNorm.startsWith(currentNorm + '/')));
 }

 function isPostUrlMatchingGroup(postUrl, groupUrl) {
  if (!postUrl) return false;
  const targetGid = extractGroupId(groupUrl);
  const currentGid = extractGroupId(location.href || (location.origin + location.pathname));
  const acceptedGids = new Set([targetGid, isRealGroupSlug(currentGid) ? currentGid : ''].filter(Boolean));
  if (acceptedGids.size === 0) return true;
  const postGid = extractGroupId(postUrl);
  if (postGid && acceptedGids.has(postGid)) {
   return true;
  }
  const lowerPost = postUrl.toLowerCase();
  for (const gid of acceptedGids) {
   if (lowerPost.includes('/' + gid + '/')) return true;
  }
  return false;
 }

 async function wait(fn, ms = 30000, errorMsg = 'Giao diện Facebook chưa sẵn sàng hoặc đã thay đổi.') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
   const v = fn();
   if (v) return v;
   await delay(400);
  }
  throw Error(errorMsg);
 }

 /**
  * Tự động tạo mã xác thực 2FA 6 số (RFC 6238 TOTP) từ mã 2FA Secret Key (chuẩn như 2fa.live)
  */
 async function generate2FACode(secret) {
  if (!secret) return null;
  const clean = String(secret).replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{6}$/.test(clean)) return clean;

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (let i = 0; i < clean.length; i++) {
    const val = alphabet.indexOf(clean[i]);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const byteLen = Math.floor(bits.length / 8);
  if (byteLen === 0) return null;

  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = parseInt(bits.substring(i * 8, (i + 1) * 8), 2);
  }

  const epoch = Math.floor(Date.now() / 1000);
  const time = Math.floor(epoch / 30);
  const timeBuffer = new ArrayBuffer(8);
  const view = new DataView(timeBuffer);
  view.setBigUint64(0, BigInt(time));

  try {
    const cryptoSubtle = (window.crypto || crypto)?.subtle;
    if (!cryptoSubtle) return null;
    const cryptoKey = await cryptoSubtle.importKey(
      'raw',
      bytes,
      { name: 'HMAC', hash: { name: 'SHA-1' } },
      false,
      ['sign']
    );
    const signature = await cryptoSubtle.sign('HMAC', cryptoKey, timeBuffer);
    const sigBytes = new Uint8Array(signature);
    const offset = sigBytes[sigBytes.length - 1] & 0x0f;
    const binary =
      ((sigBytes[offset] & 0x7f) << 24) |
      ((sigBytes[offset + 1] & 0xff) << 16) |
      ((sigBytes[offset + 2] & 0xff) << 8) |
      (sigBytes[offset + 3] & 0xff);
    return (binary % 1000000).toString().padStart(6, '0');
  } catch (err) {
    console.warn('[2FA] Lỗi tạo mã TOTP:', err);
    return null;
  }
 }

 function findTwoFactorInput() {
  const direct = [...document.querySelectorAll(
    '#approvals_code, input[name="approvals_code"], input[autocomplete="one-time-code"], input[placeholder*="mã" i], input[placeholder*="code" i], input[placeholder*="kode" i], input[placeholder*="código" i], input[aria-label*="mã" i], input[aria-label*="code" i], input[aria-label*="kode" i], input[aria-label*="código" i], input[data-testid*="code" i], input[data-testid*="2fa" i]'
  )].filter(visible)[0];
  if (direct) return direct;

  const inputs = [...document.querySelectorAll('input[type="text"], input[type="number"], input[type="tel"], input:not([type])')].filter(visible);
  for (const el of inputs) {
    const desc = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.toLowerCase();
    if (/code|approv|mã|xác thực|otp|totp|digit|chữ số|kode|código|codigo|รหัส|โค้ด|验证码|驗證碼|コード|코드|код|رمز/i.test(desc)) {
      return el;
    }
  }
  if (/checkpoint|two_step|two_factor|2fa|approvals|auth_platform/i.test(location.pathname) && inputs.length === 1) {
    return inputs[0];
  }
  return null;
 }

 function findTwoFactorSubmitButton() {
  const direct = [...document.querySelectorAll(
    '#checkpointSubmitButton, button[name="submit[Continue]"], button[type="submit"], input[type="submit"]'
  )].filter(visible)[0];
  if (direct) return direct;

  const btns = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
  const textMatch = btns.find(b => {
    const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || b.value || '').trim();
    return /^(Tiếp tục|Continue|Xác nhận|Confirm|Gửi mã|Gửi|Submit|Tiếp|Next|Lanjutkan|Berikutnya|Siguiente|Continuar|Continuer|Weiter|Susunod|ดำเนินการต่อ|ส่ง|繼續|继续|確定|确定|次へ|계속|확인|Продолжить|Отправить|متابعة|إرسال|जारी रखें)$/i.test(t);
  });
  if (textMatch) return textMatch;

  const mainRoot = document.querySelector('[role="main"], form') || document.body;
  return btns.find(b => {
    if (mainRoot && !mainRoot.contains(b)) return false;
    const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim();
    if (!t || t.length > 32 || /hủy|cancel|batal|cancelar|annuler|ยกเลิก|取消|thử cách khác|another way/i.test(t)) return false;
    const bg = typeof getComputedStyle === 'function' ? getComputedStyle(b).backgroundColor : '';
    const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    return Boolean(m && Number(m[3]) >= 180 && Number(m[1]) <= 80);
  }) || null;
 }

 async function handleTwoFactorFollowupScreens(maxAttempts = 8) {
  for (let i = 0; i < maxAttempts; i++) {
    await delay(1200);

    // Nếu cookie c_user đã có và không còn ở URL checkpoint -> Đã hoàn tất!
    if (hasCUserCookie() && !/checkpoint|two_step|auth_platform/i.test(location.pathname)) {
      return true;
    }

    // Chọn radio "Lưu trình duyệt" nếu có
    const saveRadio = [...document.querySelectorAll('input[type="radio"], [role="radio"]')].find(r => {
      const parentTxt = (r.closest('label, div')?.innerText || '').toLowerCase();
      return /lưu trình duyệt|save browser|tin cậy|trust|simpan browser|percayai|guardar navegador|confiar|enregistrer|faire confiance|vertrauen|บันทึกเบราว์เซอร์|เชื่อถือ|儲存瀏覽器|信任|ブラウザを保存|신뢰|сохранить браузер|доверять|حفظ المتصفح|الوثوق/i.test(parentTxt);
    });
    if (saveRadio && !saveRadio.checked) {
      try { saveRadio.click(); } catch (_) {}
      await delay(400);
    }

    // Tìm và bấm các nút tiếp tục
    const followupBtn = [...document.querySelectorAll(
      '#checkpointSubmitButton, button[name="submit[Continue]"], button[name="submit[This was me]"], button[type="submit"], input[type="submit"], button, [role="button"]'
    )].filter(visible).find(b => {
      const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || b.value || '').trim();
      return /^(Tiếp tục|Continue|Đây là tôi|This was me|Tin cậy thiết bị này|Trust this device|Lưu trình duyệt|Save browser|Luôn xác nhận|Always confirm|Đồng ý|I agree|Bỏ qua|Skip|Lúc khác|Not now|Lanjutkan|Ini saya|Percayai perangkat ini|Simpan browser|Lain kali|Lewati|Continuar|Fui yo|Confiar en este dispositivo|Guardar navegador|Omitir|Continuer|C'était moi|Faire confiance|Enregistrer|Ignorer|ดำเนินการต่อ|นี่คือฉัน|เชื่อถืออุปกรณ์นี้|บันทึกเบราว์เซอร์|ข้าม|繼續|这是我|這是我|信任此設備|信任此设备|儲存瀏覽器|保存浏览器|跳過|跳过|次へ|계속|Продолжить|Это был я|متابعة|هذا أنا)$/i.test(t);
    });

    if (followupBtn) {
      console.log('[2FA] Bấm bước phụ checkpoint:', followupBtn.innerText || followupBtn.value || 'Continue');
      try { followupBtn.click(); } catch (_) {}
      await delay(1500);
    } else {
      if (hasCUserCookie()) return true;
    }
  }
  return hasCUserCookie();
 }

 async function resolveTwoFactorCheckpointIfPresent(job) {
  const is2FaUrl = Boolean(location.pathname && /checkpoint|two_step|two_factor|2fa|approvals|auth_platform/i.test(location.pathname));
  let input = findTwoFactorInput();
  const pageText = (document.body ? document.body.innerText : '') || '';
  const has2FaText = /xác thực hai yếu tố|two-factor|mã đăng nhập|login code|approvals code|mã xác nhận|xác nhận danh tính|confirm your identity/i.test(pageText);

  // Nếu không ở URL 2FA, không có ô nhập 2FA và không có text 2FA -> Không phải thử thách 2FA
  if (!is2FaUrl && !input && !has2FaText) {
    return { isChallenge: false };
  }

  // Nếu đang ở màn hình chọn phương thức xác nhận ("Thử cách khác" / "Ứng dụng xác thực")
  if (!input) {
    const switchBtn = [...document.querySelectorAll('button, [role="button"], a')].filter(visible).find(el => {
      const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().trim();
      return /thử cách khác|try another way|cách khác để xác thực|another way to authenticate|ứng dụng xác thực|authentication app|trình tạo mã|code generator/i.test(t);
    });
    if (switchBtn) {
      try { switchBtn.click(); } catch (_) {}
      await delay(800);
      input = findTwoFactorInput();
    }
  }

  // Nếu là Checkpoint thông thường không đòi mã 2FA (chỉ có nút "Tiếp tục" / "Lưu trình duyệt" / "Đây là tôi"):
  if (!input) {
    const directContinue = findTwoFactorSubmitButton();
    if (directContinue && is2FaUrl) {
      try { directContinue.click(); } catch (_) {}
      await delay(1200);
      await handleTwoFactorFollowupScreens(5);
      if (hasCUserCookie()) {
        chrome.runtime.sendMessage({ type: 'UPDATE_COOKIES', accountId: job.accountId }).catch(() => {});
        return { isChallenge: true, resolved: true, needsReload: is2FaUrl };
      }
    }
    // Nếu vẫn không có ô 2FA và không bấm được nút tiếp tục:
    if (!is2FaUrl && !has2FaText) {
      return { isChallenge: false };
    }
  }

  // Đây thực sự là thử thách xác minh 2FA!
  console.log('[2FA] Phát hiện yêu cầu xác minh 2FA / Checkpoint từ Facebook!');
  if (!job.twoFactor) {
    return {
      isChallenge: true,
      resolved: false,
      error: '❌ Facebook yêu cầu xác minh 2FA nhưng tài khoản chưa được cài đặt mã 2FA Secret Key.'
    };
  }

  // Tự động phân tích và tạo mã OTP 6 số từ mã 2FA Secret Key
  const otp = await generate2FACode(job.twoFactor);
  if (!otp) {
    return {
      isChallenge: true,
      resolved: false,
      error: '❌ Không thể giải mã 2FA từ Secret Key đã cài đặt cho tài khoản.'
    };
  }

  console.log(`[2FA] Đang tự động điền mã xác thực 2FA (${otp})...`);

  // Chờ và tìm ô input nếu đang render
  for (let attempt = 0; attempt < 8; attempt++) {
    input = findTwoFactorInput();
    if (input) break;
    await delay(500);
  }

  if (!input) {
    return {
      isChallenge: true,
      resolved: false,
      error: '❌ Không tìm thấy ô nhập mã 2FA trên trang xác minh Facebook.'
    };
  }

  setInputValue(input, otp);
  await delay(350);

  // Tìm nút gửi 2FA
  const submitBtn = findTwoFactorSubmitButton();
  if (submitBtn) {
    try {
      submitBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      submitBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      submitBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
      submitBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    } catch (_) {}
    submitBtn.click();
    await delay(1500);

    // Tự động vượt qua các bước phụ "Lưu trình duyệt", "Đây là tôi", "Tin cậy thiết bị"
    await handleTwoFactorFollowupScreens(8);

    // Đồng bộ lại cookie phiên mới nhất về background
    await chrome.runtime.sendMessage({
      type: 'UPDATE_COOKIES',
      accountId: job.accountId
    }).catch(() => {});

    console.log('[2FA] Đã hoàn tất xác minh 2FA tự động!');
    const needsReload = Boolean(is2FaUrl || location.pathname.includes('/checkpoint') || location.origin + location.pathname !== job.url);
    return {
      isChallenge: true,
      resolved: true,
      needsReload
    };
  }

  return {
    isChallenge: true,
    resolved: false,
    error: '❌ Không tìm thấy nút gửi mã 2FA trên trang Facebook.'
  };
 }

 async function check(job) {
  const r = await chrome.runtime.sendMessage({type: 'CHECK', token: job.token, accountId: job.accountId});
  if (!r?.ok) throw Error('Chiến dịch đã dừng.');

  // Kiểm tra nếu trang đang ở Checkpoint 2FA
  const is2FaPath = /checkpoint|two_step|two_factor|2fa|approvals|auth_platform/i.test(location.pathname);
  if (is2FaPath || findTwoFactorInput()) {
    const twoFa = await resolveTwoFactorCheckpointIfPresent(job);
    if (twoFa.isChallenge && twoFa.resolved) {
      throw Error('TWO_FACTOR_RESOLVED_NEED_RELOAD');
    }
    if (twoFa.isChallenge && !twoFa.resolved) {
      throw Error(twoFa.error || 'Facebook yêu cầu xác minh 2FA nhưng tài khoản chưa có 2FA Secret Key.');
    }
  }

  // Kiểm tra sớm nếu Facebook đẩy sang trang đăng nhập / checkpoint trước khi kiểm tra URL nhóm
  if (/\/(?:login|checkpoint|recover|two_step|two_factor|auth_platform)\b/i.test(location.pathname)) {
    const twoFaEarly = await resolveTwoFactorCheckpointIfPresent(job);
    if (twoFaEarly.isChallenge && twoFaEarly.resolved) {
      throw Error('TWO_FACTOR_RESOLVED_NEED_RELOAD');
    }
    throw Error('Tài khoản Facebook chưa đăng nhập hoặc yêu cầu xác minh danh tính / checkpoint.');
  }

  if (!isCurrentPageMatchingTargetGroup(job)) {
    const curPath = String(location.pathname || '').toLowerCase();
    const curGid = extractGroupId(location.href || (location.origin + location.pathname));
    const isFeedOrRedirectLanding = curPath === '/' || curPath === '/groups' || curPath === '/groups/' || curPath.includes('/home') || (curPath.includes('/groups/') && (!curGid || NON_GROUP_ROUTE_SLUGS.has(curGid)));
    if (isFeedOrRedirectLanding) {
      console.log('[Content] Bị chuyển hướng sang feed/trang chủ, yêu cầu worker điều hướng lại về nhóm:', job.url);
      throw Error('NEED_NAV_GROUP_URL:' + job.url);
    }
    throw Error(`Trang không còn đúng nhóm đã chọn (đang ở: ${location.pathname || location.href}).`);
  }
  const netSpamPre = getNetworkCapturedRateLimitError();
  if (netSpamPre?.isBlocked) {
   throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: ' + netSpamPre.reason);
  }
  const alerts = [
   ...document.querySelectorAll('[role="alert"], [role="status"], div[aria-live="assertive"], div[aria-live="polite"]'),
   ...[...document.querySelectorAll('[role="dialog"]')].filter(d => !d.querySelector?.('[contenteditable="true"]'))
  ].filter(visible).map(x => x.innerText || x.textContent || '').join(' ');
  if (SPAM_RATE_LIMIT_RE.test(alerts) || SPAM_ALERT_SOFT_RE.test(alerts)) {
   throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: Facebook cảnh báo spam hoặc tạm thời hạn chế tài khoản.');
  }
  if (/captcha/i.test(alerts)) {
   throw Error('Facebook cảnh báo spam hoặc tạm thời hạn chế tài khoản.');
  }
  if (/confirm your identity|xác nhận danh tính/i.test(alerts) || /checkpoint|login/.test(location.pathname)) {
   const twoFa = await resolveTwoFactorCheckpointIfPresent(job);
   if (twoFa.isChallenge && twoFa.resolved) {
     throw Error('TWO_FACTOR_RESOLVED_NEED_RELOAD');
   }
   throw Error('Facebook yêu cầu xác minh danh tính / checkpoint.');
  }
 }

 // ── TEXT SPIN ENGINE ─────────────────────────────────────────────────────────
 function spinText(text){
  if(!text)return text;
  let prev='',result=text,maxIter=20;
  while(result!==prev&&maxIter-->0){
   prev=result;
   result=result.replace(/\{\{([^{}]+)\}\}/g,(_,opts)=>{
    const arr=opts.split('|');
    return arr[Math.floor(Math.random()*arr.length)];
   });
  }
  result=result.replace(/\(\(([^()]*)\)\)/g,(_,inner)=>Math.random()>0.5?inner:'');
  result=result.replace(/[ \t]{2,}/g,' ').replace(/\n{3,}/g,'\n\n').trim();
  return result;
 }

 const OPENER_RE = /Bạn viết gì đi|Viết gì đó|Viết gì đi|Bạn đang nghĩ gì|Bạn muốn chia sẻ|Chia sẻ điều gì đó|Bắt đầu thảo luận|Tạo bài viết|Tạo bài|Viết bài|Write something|What's on your mind|Share something|Start a discussion|Create a post|Create public post|Tulis sesuatu|Apa yang Anda pikirkan|Buat postingan|Mulai diskusi|Magsulat ng kahit ano|Sumulat ng isang bagay|Gumawa ng post|Escribe algo|Crea una publicación|Crear publicación|¿Qué estás pensando|Escreva algo|Criar publicação|No que você está pensando|Exprimez-vous|Écrire quelque chose|Créer une publication|Schreib etwas|Beitrag erstellen|Was machst du gerade|เขียนอะไรสักหน่อย|สร้างโพสต์|คุณกำลังคิดอะไรอยู่|写点什么|寫些什麼|發佈貼文|发布帖子|分享新鮮事|分享新鲜事|何か書く|投稿を作成|무슨 생각을|게시물 만들기|글 쓰기|Напишите что-нибудь|Создать публикацию|اكتب شيئا|إنشاء منشور|कुछ लिखें|पोस्ट बनाएं|কিছু লিখুন/i;
 const SELL_ONLY_TRIGGER_RE = /^(?:bán gì đó|sell something|tạo bài niêm yết|create(?: a)? listing|jual sesuatu|vender algo|vendre quelque chose|etwas verkaufen|ขายอะไรสักอย่าง|ออกขายบางสิ่ง|出賣商品|出售商品|出品する|물건 팔기|продать что-нибудь|بيع شيء ما)(?:\.{0,3})?$/i;
 const DISCUSSION_TAB_RE = /^(Thảo luận|Discussion|Diskusi|Diskusyon|Debate|Discussão|Discussões|Thảo luận nhóm|พูดคุย|การพูดคุย|討論|讨论|ディスカッション|토론|Обсуждение|المناقشة)$/i;

 function findStructuralComposerOpener() {
  const mainEl = document.querySelector?.('[role="main"]') || (typeof document.body?.querySelectorAll === 'function' ? document.body : document);
  if (!mainEl || typeof mainEl.querySelectorAll !== 'function') return null;
  const candidates = [...mainEl.querySelectorAll('[role="button"][tabindex="0"], div[role="button"], button')].filter(visible);
  for (const btn of candidates) {
    if (btn.closest('nav, header, [role="banner"], [role="navigation"], [role="article"], [role="tablist"], [role="dialog"]')) continue;
    const rawTxt = (btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (!rawTxt || rawTxt.length > 70 || SELL_ONLY_TRIGGER_RE.test(rawTxt)) continue;
    if (/^(tham gia|join|gabung|unirse|participar|rejoindre|เข้าร่วม|加入|mời|invite|chia sẻ|share|tìm kiếm|search|thêm|more|giới thiệu|about|mọi người|people|members|file|sự kiện|events|media|ảnh|video|reels|thích|like|bình luận|comment)$/i.test(rawTxt)) continue;

    const rect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
    if (!rect || rect.width < 180 || rect.height < 26 || rect.height > 90) continue;
    if (rect.top < 60 || rect.top > 950) continue;

    let container = btn.parentElement;
    let looksLikeComposerBox = false;
    for (let depth = 0; depth < 4 && container && container !== mainEl; depth++) {
      if (container.closest('[role="article"]')) break;
      const siblingButtons = [...container.querySelectorAll('[role="button"], button')].filter(visible);
      const hasFileInput = Boolean(container.querySelector('input[type="file"]'));
      const hasProfileLink = Boolean(container.querySelector('a[href*="/user/"], a[href*="/profile.php"], svg[aria-hidden="true"], image'));
      if (siblingButtons.length >= 3 && (hasFileInput || hasProfileLink)) {
        looksLikeComposerBox = true;
        break;
      }
      container = container.parentElement;
    }
    if (looksLikeComposerBox) return btn;
  }
  return null;
 }

 function findOpener() {
  const clickable = [...document.querySelectorAll('[role="button"], button, [role="combobox"], [tabindex="0"]')].filter(visible);
  for (const el of clickable) {
   if (el.closest('nav, header, [role="banner"], [role="navigation"], [role="article"]')) continue;
   const lbl = label(el) || el.getAttribute('aria-placeholder') || el.getAttribute('placeholder') || '';
   if (OPENER_RE.test(lbl)) {
    if (DISCUSSION_TAB_RE.test(lbl.trim()) && el.tagName === 'A') continue;
    return el;
   }
  }

  const textEls = [...document.querySelectorAll('span, div')].filter(visible);
  for (const el of textEls) {
   const txt = (el.innerText || el.getAttribute('aria-placeholder') || '').trim();
   if (txt && OPENER_RE.test(txt) && txt.length < 80) {
    if (el.closest('nav, header, [role="banner"], [role="navigation"], [role="article"]')) continue;
    const btn = el.closest('[role="button"], button, [tabindex="0"]') || el;
    if (visible(btn)) return btn;
   }
  }

  const structuralOpener = findStructuralComposerOpener();
  if (structuralOpener) return structuralOpener;

  const discTab = [...document.querySelectorAll('[role="tab"], a, [role="button"]')].filter(visible).find(e => {
   const t = label(e);
   return DISCUSSION_TAB_RE.test(t) && !e.closest('header, nav, [role="banner"]');
  });
  if (discTab && !discTab.dataset.__duyClicked) {
   discTab.dataset.__duyClicked = 'true';
   try { discTab.click(); } catch (_) {}
   try { if (typeof globalThis.scrollTo === 'function') globalThis.scrollTo({ top: 0, behavior: 'instant' }); } catch (_) {}
  }

  return null;
 }

 function setInputValue(input, value) {
  if (!input || value === undefined || value === null) return;
  input.focus();
  const prevValue = input.value;
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (nativeSetter) nativeSetter.call(input, value);
  else input.value = value;
  const tracker = input._valueTracker;
  if (tracker) {
   try { tracker.setValue(prevValue === value ? '' : prevValue); } catch (_) {}
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
 }

 function hasCUserCookie() {
  try {
   return Boolean(document.cookie && /(?:^|;\s*)c_user=\d+/.test(document.cookie));
  } catch (_) {
   return false;
  }
 }

 function findLoginInputs() {
  const passInput =
   document.querySelector('#pass, input[name="pass"], input[type="password"], input[autocomplete="current-password"], input[placeholder*="Mật khẩu" i], input[placeholder*="Password" i], input[placeholder*="Sandi" i], input[placeholder*="Contraseña" i], input[placeholder*="Senha" i], input[placeholder*="Mot de passe" i], input[placeholder*="รหัสผ่าน" i], input[placeholder*="密码" i], input[placeholder*="密碼" i], input[aria-label*="Mật khẩu" i], input[aria-label*="Password" i]') ||
   null;
  let emailInput =
   document.querySelector('#email, input[name="email"], input[type="email"], input[autocomplete*="username"], input[placeholder*="Email" i], input[placeholder*="di động" i], input[placeholder*="mobile" i], input[placeholder*="ponsel" i], input[placeholder*="teléfono" i], input[placeholder*="número" i], input[placeholder*="อีเมล" i], input[placeholder*="手机" i], input[placeholder*="電話" i], input[aria-label*="Email" i], input[aria-label*="di động" i]') ||
   null;
  if (!emailInput && passInput) {
   let container = passInput.closest('form') || passInput.parentElement;
   for (let depth = 0; depth < 6 && container && !emailInput; depth++) {
    const candidates = [...container.querySelectorAll('input')].filter(el => {
     if (el === passInput) return false;
     const t = String(el.type || 'text').toLowerCase();
     return ['text', 'email', 'tel', 'search', ''].includes(t) && visible(el);
    });
    if (candidates.length > 0) emailInput = candidates[0];
    container = container.parentElement;
   }
  }
  return { emailInput, passInput };
 }

 function findVisibleLoginDialog() {
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
  return dialogs.find(d => {
   if (d.querySelector('[contenteditable="true"][role="textbox"]')) return false;
   if (d.querySelector('input[type="password"], input[name="pass"], button[name="login"], [data-testid="royal_login_button"]')) return true;
   const text = (d.innerText || '').toLowerCase();
   return (
    text.includes('xem thêm trên facebook') ||
    text.includes('see more on facebook') ||
    text.includes('đăng nhập vào facebook') ||
    text.includes('log in to facebook') ||
    text.includes('khám phá những điều bạn yêu thích') ||
    text.includes('bạn chưa đăng nhập') ||
    text.includes('masuk ke facebook') ||
    text.includes('inicia sesión en facebook') ||
    text.includes('entre no facebook') ||
    text.includes('connectez-vous à facebook') ||
    text.includes('เข้าสู่ระบบ facebook') ||
    text.includes('登录 facebook') ||
    text.includes('登入 facebook')
   );
  }) || null;
 }

 function detectLoggedOutFacebookState() {
  const isLoginUrl = /\/login|\/checkpoint|login\.php|\/auth/i.test(location.pathname || '');
  const { emailInput, passInput } = findLoginInputs();
  const hasCUser = hasCUserCookie();
  const hasVisiblePass = Boolean(passInput && visible(passInput));
  const hasVisibleEmail = Boolean(emailInput && visible(emailInput));
  const hasVisibleAuthInputs = hasCUser ? hasVisiblePass : Boolean(hasVisibleEmail || hasVisiblePass);
  const loginDialog = findVisibleLoginDialog();
  const pageText = (document.body ? document.body.innerText : '') || '';
  const hasLoginBanner = !hasCUser && (
   hasVisibleAuthInputs ||
   Boolean(loginDialog) ||
   /Khám phá những điều bạn yêu thích|Đăng nhập vào Facebook|Log into Facebook|Bạn chưa đăng nhập|Hãy đăng nhập để tiếp tục|Đăng nhập hoặc đăng ký|Log in or sign up|You must log in to continue|Xem thêm trên Facebook|See more on Facebook|Masuk ke Facebook|Inicia sesión en Facebook|Entre no Facebook|Connectez-vous à Facebook|เข้าสู่ระบบ Facebook|登录 Facebook|登入 Facebook|로그인|Войдите в Facebook|تسجيل الدخول إلى فيسبوك/i.test(pageText) ||
   [...document.querySelectorAll('a, button, [role="button"]')].filter(visible).some(el => {
    const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
    return /^(Tạo tài khoản mới|Create new account|Quên mật khẩu\??|Forgotten password\??|Forgotten account\??|Buat akun baru|Lupa kata sandi\??|Crear cuenta nueva|¿Olvidaste tu contraseña\??|Criar nova conta|Créer nouveau compte|สมัครบัญชีใหม่|ลืมรหัสผ่าน|新建账户|建立新帳號|Создать новый аккаунт|إنشاء حساب جديد)$/i.test(t);
   })
  );

  return {
   isLoggedOut: Boolean(isLoginUrl || hasVisibleAuthInputs || loginDialog || hasLoginBanner),
   isLoginUrl,
   emailInput,
   passInput,
   loginDialog,
   hasCUser
  };
 }

 function collectNonEditorDialogText(dialogEl) {
  if (!dialogEl) return '';
  const parts = [];
  const alertsInside = [...(dialogEl.querySelectorAll?.('[role="alert"], [role="status"]') || [])].filter(visible);
  for (const a of alertsInside) {
   const t = a.innerText || a.textContent || '';
   if (t) parts.push(t);
  }
  const hasEditor = Boolean(dialogEl.querySelector?.('[contenteditable="true"]'));
  if (hasEditor) {
   const editorEls = [...(dialogEl.querySelectorAll?.('[contenteditable="true"]') || [])];
   const blocks = [...(dialogEl.querySelectorAll?.('div, span, p, h1, h2, h3, li') || [])].filter(el => {
    if (!visible(el)) return false;
    return !editorEls.some(ed => ed === el || ed.contains(el) || el.contains(ed));
   });
   for (const el of blocks) {
    const t = el.innerText || el.textContent || '';
    if (t) parts.push(t);
   }
   return parts.join(' \n ');
  }
  const dialogText = dialogEl.innerText || dialogEl.textContent || '';
  if (dialogText) parts.push(dialogText);
  return parts.join(' \n ');
 }

 function detectFacebookSpamRateLimit(dialogEl) {
  const netSpam = getNetworkCapturedRateLimitError();
  if (netSpam?.isBlocked) return netSpam;

  const textsToCheck = [];
  const alertOnlyTexts = [];
  if (dialogEl) {
   const dialogText = collectNonEditorDialogText(dialogEl);
   if (dialogText) textsToCheck.push(dialogText);
   const dialogAlerts = [...(dialogEl.querySelectorAll?.('[role="alert"], [role="status"]') || [])].filter(visible).map(a => a.innerText || a.textContent || '').filter(Boolean);
   if (dialogAlerts.length) alertOnlyTexts.push(dialogAlerts.join(' \n '));
  }
  const alerts = document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], div[data-pagelet*="Toast"], div[aria-live="polite"], div[aria-live="assertive"]');
  for (const a of alerts) {
   if (!visible(a) || a === dialogEl) continue;
   if (a.getAttribute?.('role') === 'dialog' || a.querySelector?.('[contenteditable="true"]')) {
    const txt = collectNonEditorDialogText(a);
    if (txt) {
     textsToCheck.push(txt);
     if (!a.querySelector?.('[contenteditable="true"]')) alertOnlyTexts.push(txt);
    }
   } else {
    const t = a.innerText || a.textContent || '';
    if (t) {
     textsToCheck.push(t);
     alertOnlyTexts.push(t);
    }
   }
  }
  // Kiểm tra banner cảnh báo trực tiếp trong [role="main"] bên ngoài feed/bài viết/ô soạn thảo
  try {
   const mainContainers = document.querySelectorAll?.('[role="main"]') || [];
   for (const mainEl of mainContainers) {
    if (!visible(mainEl)) continue;
    const noticeEls = [...(mainEl.querySelectorAll?.('h1, h2, h3, [role="heading"], [role="banner"], div[role="region"], span, p') || [])].filter(el => {
     if (!visible(el)) return false;
     if (el.closest?.('div[role="feed"], [role="article"], [contenteditable="true"]')) return false;
     return (el.innerText || '').trim().length > 0 && (el.innerText || '').trim().length < 500;
    });
    if (noticeEls.length > 0) {
     textsToCheck.push(noticeEls.map(e => e.innerText || e.textContent || '').join(' \n '));
    }
   }
  } catch (_) {}

  const fullText = textsToCheck.join(' \n ');
  const alertText = alertOnlyTexts.join(' \n ');

  if (SPAM_RATE_LIMIT_RE.test(fullText) || SPAM_ALERT_SOFT_RE.test(alertText)) {
   return {
    isBlocked: true,
    reason: '🛑 Facebook giới hạn đăng bài (Spam Rate Limit): "We limit how often you can post...". Đã dừng chiến dịch để bảo vệ tài khoản.'
   };
  }
  return { isBlocked: false };
 }

 async function handleLoginIfLoggedOut(job) {
  let state = detectLoggedOutFacebookState();
  let { emailInput, passInput, loginDialog, hasCUser } = state;

  // Chỉ đóng dialog "Xem thêm trên Facebook" nếu cookie c_user THỰC SỰ đã đăng nhập
  if (loginDialog && hasCUser) {
   const closeBtn = loginDialog.querySelector('[aria-label="Đóng"], [aria-label="Close"]') ||
                    [...loginDialog.querySelectorAll('[role="button"], button')].find(b => {
                     const l = (b.getAttribute('aria-label') || b.innerText || '').trim();
                     return /^(Đóng|Close|✕|×)$/i.test(l);
                    });
   if (closeBtn) {
    try { closeBtn.click(); } catch (_) {}
    await delay(600);
    if (!visible(loginDialog) && (hasCUserCookie() || findOpener())) {
     return { handled: false };
    }
    state = detectLoggedOutFacebookState();
    emailInput = state.emailInput;
    passInput = state.passInput;
    loginDialog = state.loginDialog;
    hasCUser = state.hasCUser;
   }
  }

  // 1. Kiểm tra trước nếu trang đang ở giao diện 2FA Checkpoint
  const twoFaCheck = await resolveTwoFactorCheckpointIfPresent(job);
  if (twoFaCheck.isChallenge) {
    if (twoFaCheck.resolved) {
      return { handled: true, success: true, twoFactorResolved: true, needsReload: twoFaCheck.needsReload };
    } else {
      return { handled: true, success: false, authExpired: true, reason: twoFaCheck.error };
    }
  }

  if (!state.isLoggedOut) {
   return { handled: false };
  }

  if (hasCUser && !state.isLoginUrl && !emailInput && !passInput && findOpener()) {
   return { handled: false };
  }

  const root = loginDialog || document;
  const loginForm = passInput?.closest?.('form') || emailInput?.closest?.('form') || null;
  const loginBtn = root.querySelector(
   '[name="login"], #loginbutton, [data-testid="royal_login_button"], [data-testid="royal-login-button"], button[type="submit"], [role="button"][aria-label*="Đăng nhập" i], [role="button"][aria-label*="Log in" i]'
  ) || [...root.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(visible).find(b =>
   /^(Đăng nhập|Log In|Log in|Sign In|Masuk|Iniciar sesión|Entrar|Se connecter|Anmelden|เข้าสู่ระบบ|登录|登入|ログイン|로그인|Войти|تسجيل الدخول|Mag-log in)$/i.test((b.innerText || b.value || b.getAttribute('aria-label') || '').trim())
  ) || (loginForm ? [...loginForm.querySelectorAll('[role="button"], button, input[type="submit"]')].filter(visible).find(b => {
   const t = (b.innerText || b.getAttribute('aria-label') || '').trim();
   return t.length > 0 && !/tạo tài khoản|create|quên|forgot|lupa/i.test(t);
  }) : null);

  let emailVal = '';
  let passVal = '';

  // Luôn ghi đè bằng đúng thông tin tài khoản của job (tránh Chrome autofill nhầm nick khác!)
  if (job.accountEmail && emailInput) {
   setInputValue(emailInput, job.accountEmail);
   emailVal = job.accountEmail;
   await delay(250);
  }
  if (job.accountPassword && passInput) {
   setInputValue(passInput, job.accountPassword);
   passVal = job.accountPassword;
   await delay(250);
  }

  // Nếu có thông tin đăng nhập thì thử đăng nhập nhanh inline
  if (emailInput && passInput && emailVal && passVal && loginBtn && job.accountPassword) {
   try {
    try {
     loginBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
     loginBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
     loginBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
     loginBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    } catch (_) {}
    loginBtn.click();
    const endWait = Date.now() + 10000;
    while (Date.now() < endWait) {
     await delay(600);
     // Kiểm tra nếu Facebook yêu cầu mã 2FA sau khi bấm đăng nhập
     const twoFaAfterSubmit = await resolveTwoFactorCheckpointIfPresent(job);
     if (twoFaAfterSubmit.isChallenge) {
       if (twoFaAfterSubmit.resolved) {
         return { handled: true, success: true, twoFactorResolved: true, needsReload: twoFaAfterSubmit.needsReload };
       } else {
         return { handled: true, success: false, authExpired: true, reason: twoFaAfterSubmit.error };
       }
     }
     const after = detectLoggedOutFacebookState();
     if (!after.isLoggedOut && hasCUserCookie()) {
      chrome.runtime.sendMessage({
       type: 'UPDATE_COOKIES',
       accountId: job.accountId
      }).catch(() => {});
      await delay(1500);
      if (location.pathname.includes('/login') || (location.origin + location.pathname !== job.url)) {
       return { handled: true, success: true, redirected: true, needsReload: true };
      }
      return { handled: true, success: true };
     }
    }
   } catch (_) {}
  }

  return {
   handled: true,
   success: false,
   authExpired: true,
   reason: 'Tài khoản Facebook chưa đăng nhập hoặc Cookie đã hết hạn (bị đăng xuất).'
  };
 }

  const JOIN_GROUP_BTN_RE = /^(Tham gia nhóm|Tham gia|Join group|Join|Gabung grup|Gabung|Unirse al grupo|Unirse|Participar do grupo|Participar|Rejoindre le groupe|Rejoindre|Gruppe beitreten|Beitreten|Sumali sa grupo|Sumali|เข้าร่วมกลุ่ม|เข้าร่วม|加入小组|加入社團|グループに参加|그룹 가입|Присоединиться|انضمام إلى المجموعة|انضمام)$/i;
  const PENDING_JOIN_BTN_RE = /Đã gửi yêu cầu|Hủy yêu cầu tham gia|Requested|Cancel request|Permintaan terkirim|Batalkan permintaan|Solicitud enviada|Cancelar solicitud|Demande envoyée|ส่งคำขอแล้ว|ยกเลิกคำขอ|已发送请求|已發送要求|요청됨/i;

  function findJoinGroupButton() {
   return [...document.querySelectorAll('[role="button"], button, a')].filter(visible).find(e => {
    if (e.closest('[role="article"]') || e.closest('[role="dialog"]')) return false;
    const t = label(e);
    return JOIN_GROUP_BTN_RE.test(t);
   }) || null;
  }

  function hasPendingJoinIndicator(pageText) {
   const pendingBtn = [...document.querySelectorAll('[role="button"], button')].filter(visible).find(e => {
    return PENDING_JOIN_BTN_RE.test(label(e));
   });
   if (pendingBtn) return true;
   return /yêu cầu tham gia của bạn đang chờ phê duyệt|your request to join is pending|permintaan bergabung anda sedang menunggu|tu solicitud para unirte está pendiente|คำขอเข้าร่วมของคุณกำลังรอ/i.test(pageText || '');
  }

  async function tryAutoJoinCurrentGroup(job) {
   const pageTextBefore = (document.body ? document.body.innerText : '') || '';
   if (job?.accountType === 'fanpage' && /Trang không thể tham gia|Trang không được phép|Chỉ dành cho trang cá nhân|Chỉ tài khoản cá nhân mới có thể tham gia|Pages aren't allowed to join|Only personal profiles can join/i.test(pageTextBefore)) {
    return { attempted: false, joined: false };
   }
   const joinBtn = findJoinGroupButton();
   if (!joinBtn) return { attempted: false, joined: false };

   try { joinBtn.click(); } catch (_) { return { attempted: false, joined: false }; }
   const waitUntil = Date.now() + 4000;
   while (Date.now() < waitUntil) {
    await delay(450);
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
    const questionDlg = dialogs.find(d => {
     if (d.querySelector('[contenteditable="true"][role="textbox"]')) return false;
     const txt = (d.innerText || '').trim();
     return /trả lời câu hỏi|câu hỏi dành cho thành viên|answer questions|membership questions|quy tắc nhóm|group rules/i.test(txt) ||
            Boolean(d.querySelector('textarea, input[type="radio"], input[type="checkbox"]'));
    });
    if (questionDlg) {
     const closeBtn = questionDlg.querySelector('[aria-label="Đóng"], [aria-label="Close"]') ||
       [...questionDlg.querySelectorAll('[role="button"], button')].filter(visible).find(b => /^(Đóng|Close|Hủy|Cancel|✕|×)$/i.test(label(b)));
     if (closeBtn) {
      try { closeBtn.click(); } catch (_) {}
      await delay(400);
     }
     return { attempted: true, joined: false, requiresQuestions: true };
    }

    const pageTextNow = (document.body ? document.body.innerText : '') || '';
    if (hasPendingJoinIndicator(pageTextNow)) {
     return { attempted: true, joined: true, pendingApproval: true };
    }
    if (!findJoinGroupButton()) {
     return { attempted: true, joined: true, pendingApproval: false };
    }
   }

   const pageTextFinal = (document.body ? document.body.innerText : '') || '';
   if (hasPendingJoinIndicator(pageTextFinal)) {
    return { attempted: true, joined: true, pendingApproval: true };
   }
   return { attempted: true, joined: !findJoinGroupButton(), pendingApproval: false };
  }

 function checkGroupEligibility(job = null) {
  const pageText = (document.body ? document.body.innerText : '') || '';

  // Nếu chưa đăng nhập Facebook: KHÔNG báo là "Chưa tham gia nhóm" hoặc "Không tìm thấy ô tạo bài"
  const authState = detectLoggedOutFacebookState();
  if (authState.isLoggedOut) {
   return 'AUTH_EXPIRED: Tài khoản Facebook chưa đăng nhập (bị đăng xuất). Hãy đăng nhập lại Facebook.';
  }

  if (job?.accountType === 'fanpage') {
   if (/Trang không thể tham gia|Trang không được phép|Chỉ dành cho trang cá nhân|Chỉ tài khoản cá nhân mới có thể tham gia|Pages aren't allowed to join|Only personal profiles can join/i.test(pageText)) {
    return 'Nhóm này không cho phép Trang/Fanpage tham gia hoặc đăng bài (chỉ dành cho tài khoản cá nhân).';
   }
  }

  const joinBtn = findJoinGroupButton();
  if (joinBtn || /Tham gia nhóm này để đăng bài|Tham gia nhóm để xem hoặc đăng|Join this group to post|Bergabung dengan grup ini untuk memposting|Únete a este grupo para publicar|เข้าร่วมกลุ่มนี้เพื่อโพสต์/i.test(pageText)) {
   return 'Chưa tham gia nhóm (cần tham gia nhóm trước khi đăng).';
  }

  const sellOnlyBtn = [...document.querySelectorAll('[role="button"], button, div[tabindex="0"], a')].filter(visible).find(e => {
   if (e.closest('[role="article"]')) return false;
   const t = (e.innerText || e.textContent || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
   return Boolean(t && t.length <= 55 && SELL_ONLY_TRIGGER_RE.test(t));
  });
  if (sellOnlyBtn && !findOpener()) {
   return 'Nhóm Mua & Bán (chỉ có nút "Bán gì đó", không hỗ trợ đăng bài thường).';
  }

  const pendingBtn = [...document.querySelectorAll('[role="button"], button')].filter(visible).find(e => {
   const t = label(e);
   return /Đã gửi yêu cầu|Hủy yêu cầu tham gia|Requested|Cancel request|Permintaan terkirim|Batalkan permintaan|Solicitud enviada|Cancelar solicitud|Demande envoyée|ส่งคำขอแล้ว|ยกเลิกคำขอ|已发送请求|已發送要求|요청됨/i.test(t);
  });
  if (pendingBtn || /yêu cầu tham gia của bạn đang chờ phê duyệt|your request to join is pending|permintaan bergabung anda sedang menunggu|tu solicitud para unirte está pendiente|คำขอเข้าร่วมของคุณกำลังรอ/i.test(pageText)) {
   return 'Yêu cầu tham gia nhóm đang chờ phê duyệt.';
  }

  if (/Chỉ quản trị viên mới có thể đăng bài|Chỉ quản trị viên và người kiểm duyệt|Only admins can post|Only admins and moderators can post|Hanya admin yang dapat memposting|Solo los administradores pueden publicar|Apenas administradores podem publicar|Seuls les administrateurs peuvent publier|เฉพาะผู้ดูแลระบบเท่านั้นที่สามารถโพสต์/i.test(pageText)) {
   return 'Chỉ quản trị viên mới có quyền đăng bài trong nhóm này.';
  }

  if (/Nhóm này đã được lưu trữ|Nhóm đã bị tạm dừng|This group is archived|Group is paused|Grup ini diarsipkan|Este grupo está archivado/i.test(pageText)) {
   return 'Nhóm này đã bị tạm dừng hoặc lưu trữ.';
  }

  if (/Trang này không khả dụng|Nội dung này hiện không khả dụng|This content isn't available|Page not found|Konten ini tidak tersedia|Halaman ini tidak tersedia|Este contenido no está disponible/i.test(pageText)) {
   return 'Trang nhóm không tồn tại, đã bị xóa hoặc đổi địa chỉ.';
  }

  if (/Bạn đã bị chặn đăng bài|Bạn tạm thời không thể đăng bài|Bạn không thể đăng bài ngay lúc này|Bạn hiện không thể sử dụng tính năng này/i.test(pageText)) {
   return 'FACEBOOK_RATE_LIMIT_BLOCKED: Tài khoản bị Facebook hạn chế đăng bài / Spam Rate Limit.';
  }
  if (/You cannot post|Anda tidak dapat memposting|No puedes publicar/i.test(pageText)) {
   return 'Tài khoản bị hạn chế đăng bài trong nhóm này.';
  }

  return null;
 }

  async function run(job) {
   const joinState = { joined: false, pendingApproval: false };
   const res = await runInner(job, joinState);
   if (joinState.joined && res && typeof res === 'object') {
    res.autoJoinedGroup = true;
    const curNote = String(res.note || '').trim();
    if (!/tự động.*tham gia nhóm/i.test(curNote)) {
     res.note = curNote ? `${curNote} · 🤝 Đã tự động tham gia nhóm.` : '🤝 Đã tự động tham gia nhóm.';
    }
   }
   return res;
  }

  async function runInner(job, joinState){let clicked=false;try{
  // 0. Kiểm tra và tự động giải quyết nếu trang đang ở Checkpoint 2FA
  const twoFaInitial = await resolveTwoFactorCheckpointIfPresent(job);
  if (twoFaInitial.isChallenge) {
    if (twoFaInitial.resolved) {
      return {
        status: 'queued',
        twoFactorResolved: true,
        note: '⚡ Đã tự động phân tích mã 2FA và đăng nhập thành công. Đang tải lại nhóm để đăng bài...'
      };
    } else {
      return {
        status: 'error',
        authExpired: true,
        note: twoFaInitial.error || '❌ Facebook yêu cầu xác minh 2FA nhưng tài khoản chưa được cài đặt mã 2FA Secret Key.'
      };
    }
  }

  // 1. Kiểm tra và tự động xử lý đăng nhập nếu Facebook đang bị đăng xuất
  const loginState = await handleLoginIfLoggedOut(job);
  if (loginState.handled) {
    if (loginState.twoFactorResolved || loginState.needsReload) {
      return {
        status: 'queued',
        twoFactorResolved: true,
        note: '⚡ Đã tự động phân tích mã 2FA và đăng nhập thành công. Đang mở lại nhóm để đăng bài...'
      };
    }
    if (!loginState.success) {
      return {
        status: 'error',
        authExpired: Boolean(loginState.authExpired),
        note: loginState.reason || '❌ Facebook chưa đăng nhập (bị đăng xuất). Hãy đăng nhập lại Facebook.'
      };
    }
  }

  await check(job);

  // Đóng các popup phụ (như quy tắc nhóm, thông báo) nhưng KHÔNG đóng popup đăng nhập khi chưa có session
  const activeLoginDialog = findVisibleLoginDialog();
  const existingDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
  for (const d of existingDialogs) {
   if (d === activeLoginDialog && !hasCUserCookie()) continue;
   if (!d.querySelector('[contenteditable="true"][role="textbox"]')) {
    const dismissBtn = [...d.querySelectorAll('[role="button"], button')].filter(visible).find(e => {
     const lbl = label(e);
     return /^(Đóng|Close|Tôi đồng ý|Đồng ý|Tiếp tục|Đã hiểu|Bỏ qua|Got it|I agree|Continue|Dismiss)$/i.test(lbl) || e.getAttribute('aria-label') === 'Đóng' || e.getAttribute('aria-label') === 'Close';
    });
    if (dismissBtn) {
     try { dismissBtn.click(); } catch (_) {}
     await delay(600);
    }
   }
  }

  if (typeof globalThis.scrollTo === 'function') {
   try { globalThis.scrollTo({top: 0, behavior: 'instant'}); } catch (_) {}
   await delay(300);
  }

   // Giả lập cuộn trang xem nhóm như người thật trước khi mở ô soạn
   if(job.humanBehavior && typeof globalThis.scrollBy === 'function'){
    try{
     const scrollDist=Math.floor(Math.random()*150)+200;
     globalThis.scrollBy({top:scrollDist,behavior:'smooth'});
     await delay(Math.floor(Math.random()*400)+700);
     if (typeof globalThis.scrollTo === 'function') {
      globalThis.scrollTo({top: 0, behavior: 'instant'});
     }
     await delay(500);
    }catch(_){}
   }

   // Tự động bấm Tham gia nhóm (khi bật tính năng & còn hạn mức theo tỉ lệ %)
   let autoJoinTried = false;
   if (job.autoJoinGroup) {
    const joinRes = await tryAutoJoinCurrentGroup(job);
    if (joinRes.attempted) {
     autoJoinTried = true;
     if (joinRes.joined) {
      joinState.joined = true;
      joinState.pendingApproval = Boolean(joinRes.pendingApproval);
      if (joinRes.pendingApproval && !findOpener()) {
       return {
        status: 'skipped',
        autoJoinedGroup: true,
        note: '🤝 Đã tự động bấm Tham gia nhóm (đang chờ quản trị viên phê duyệt — giữ lại nhóm trong danh sách).'
       };
      }
     }
    }
   }

  // ── XỬ LÝ DANH TÍNH FANPAGE & CHỐNG ĐĂNG BẰNG NICK CÁ NHÂN ─────────────────
  const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const targetNorm = norm(job.accountName);
  const targetIdStr = String(job.pageId || '').trim();

  // Kiểm tra danh tính hiện tại của tài khoản trên Facebook (worker.js đã chủ động chuyển trước khi mở tab)
  const isHeaderPageProfile = () => {
    if (!targetNorm) return true;
    // 1. Kiểm tra cookie i_user của Fanpage
    if (targetIdStr && typeof document.cookie === 'string' && document.cookie.includes('i_user=' + targetIdStr)) {
      return true;
    }
    // 2. Kiểm tra thông báo chuyển trang hoặc tiêu đề trang
    if (norm(document.title).includes(targetNorm)) return true;
    const alertEls = [...document.querySelectorAll('[role="alert"], [role="status"], [aria-live]')];
    if (alertEls.some(el => norm(el.innerText || '').includes(targetNorm))) return true;

    // 3. Kiểm tra banner / avatar Facebook
    const banner = document.querySelector('[role="banner"]');
    if (banner && norm(banner.innerText || '').includes(targetNorm)) return true;

    const avatar = document.querySelector('[role="banner"] [role="button"][aria-label*="cá nhân" i], [role="banner"] [role="button"][aria-label*="tài khoản" i], [role="banner"] [role="button"][aria-label*="account" i], [role="banner"] [role="button"][aria-label*="profile" i], [role="banner"] [role="button"][aria-label*="hồ sơ" i], div[role="button"][aria-label*="cá nhân" i], div[role="button"][aria-label*="tài khoản" i]');
    if (avatar) {
      const imgAlt = avatar.querySelector('img')?.getAttribute('alt') || '';
      const text = norm((avatar.getAttribute('aria-label') || '') + ' ' + (avatar.innerText || '') + ' ' + imgAlt);
      if (text.includes(targetNorm)) return true;
    }
    const topElements = [...document.querySelectorAll('div[role="button"], button, a')].filter(visible);
    const headerAvatar = topElements.find(b => {
      const l = norm(label(b));
      const r = b.getBoundingClientRect();
      return (r.top >= 0 && r.top <= 65 && r.right >= window.innerWidth - 220) ||
             /tài khoản|your profile|trang cá nhân|account|hồ sơ/i.test(l);
    });
    if (headerAvatar) {
      const l = norm(label(headerAvatar));
      if (l.includes(targetNorm)) return true;
    }
    if (norm(document.body?.innerText || '').includes(targetNorm)) return true;
    return false;
  };

  // Chờ tìm ô tạo bài và tự động kiểm tra tính hợp lệ của nhóm
  let opener = null;
  let bgWakeScrollTried = false;
  const openerStartTs = Date.now();
  const openerTimeout = openerStartTs + 35000;
  while (Date.now() < openerTimeout) {
   // Nếu Facebook bị chuyển hướng sang feed/discover/joins/home ngoài ý muốn, yêu cầu worker điều hướng lại về URL nhóm
   const waitPath = String(location.pathname || '').toLowerCase();
   const waitGid = extractGroupId(location.href || (location.origin + location.pathname));
   if (waitPath === '/' || waitPath === '/groups' || waitPath === '/groups/' || waitPath.includes('/home') || (waitPath.includes('/groups/') && (!waitGid || NON_GROUP_ROUTE_SLUGS.has(waitGid)))) {
     console.log('[Content] Bị đẩy sang feed/home trong lúc tìm ô đăng, yêu cầu worker điều hướng lại về nhóm:', job.url);
     return { status: 'queued', needsNavUrl: job.url };
   }

   opener = findOpener();
   if (opener) break;

   // Kích hoạt lại layout/hydration nếu tab chạy nền chưa render khung soạn bài sau 6 giây
   if (!bgWakeScrollTried && (Date.now() - openerStartTs) > 6000 && typeof globalThis.scrollBy === 'function') {
    bgWakeScrollTried = true;
    try {
     globalThis.scrollBy(0, 140);
     await delay(220);
     if (typeof globalThis.scrollTo === 'function') globalThis.scrollTo({ top: 0, behavior: 'instant' });
    } catch (_) {}
   }

   const spamBeforeOpener = detectFacebookSpamRateLimit(null);
   if (spamBeforeOpener.isBlocked) {
    return { status: 'blocked', note: spamBeforeOpener.reason, rateLimited: true, closeTab: true };
   }

   if (job.autoJoinGroup && !autoJoinTried && findJoinGroupButton()) {
    const lateJoinRes = await tryAutoJoinCurrentGroup(job);
    if (lateJoinRes.attempted) {
     autoJoinTried = true;
     if (lateJoinRes.joined) {
      joinState.joined = true;
      joinState.pendingApproval = Boolean(lateJoinRes.pendingApproval);
      if (lateJoinRes.pendingApproval && !findOpener()) {
       return {
        status: 'skipped',
        autoJoinedGroup: true,
        note: '🤝 Đã tự động bấm Tham gia nhóm (đang chờ quản trị viên phê duyệt — giữ lại nhóm trong danh sách).'
       };
      }
      await delay(500);
      continue;
     }
    }
   }

   if (Date.now() > openerTimeout - 25000) {
    const ineligibility = checkGroupEligibility(job);
    if (ineligibility) {
     if (ineligibility.startsWith('FACEBOOK_RATE_LIMIT_BLOCKED:')) {
      return { status: 'blocked', rateLimited: true, closeTab: true, note: ineligibility.replace(/^FACEBOOK_RATE_LIMIT_BLOCKED:\s*/, '') };
     }
     if (ineligibility.startsWith('AUTH_EXPIRED:')) {
      return { status: 'error', authExpired: true, note: ineligibility.replace(/^AUTH_EXPIRED:\s*/, '') };
     }
     return { status: 'skipped', note: 'Bỏ qua: ' + ineligibility };
    }
   }
   await delay(450);
  }

  if (!opener) {
   const spamNoOpener = detectFacebookSpamRateLimit(null);
   if (spamNoOpener.isBlocked) {
    return { status: 'blocked', note: spamNoOpener.reason, rateLimited: true, closeTab: true };
   }
   const finalReason = checkGroupEligibility(job);
   if (finalReason) {
    if (finalReason.startsWith('FACEBOOK_RATE_LIMIT_BLOCKED:')) {
     return { status: 'blocked', rateLimited: true, closeTab: true, note: finalReason.replace(/^FACEBOOK_RATE_LIMIT_BLOCKED:\s*/, '') };
    }
    if (finalReason.startsWith('AUTH_EXPIRED:')) {
     return { status: 'error', authExpired: true, note: finalReason.replace(/^AUTH_EXPIRED:\s*/, '') };
    }
    return { status: 'skipped', note: 'Bỏ qua: ' + finalReason };
   }
   if (detectLoggedOutFacebookState().isLoggedOut) {
    return { status: 'error', authExpired: true, note: 'Tài khoản Facebook chưa đăng nhập hoặc Cookie đã hết hạn (bị đăng xuất).' };
   }
   return { status: 'skipped', note: 'Đã bỏ qua: Không tìm thấy ô tạo bài (Giao diện nhóm khác biệt hoặc chưa sẵn sàng).' };
  }

  await check(job);
  try {
   opener.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
   opener.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
  } catch (_) {}
  opener.click();

  let dialog = null;
  try {
   dialog = await wait(() => {
    const spamWhileOpening = detectFacebookSpamRateLimit(null);
    if (spamWhileOpening.isBlocked) {
     throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: ' + spamWhileOpening.reason);
    }
    return [...document.querySelectorAll('[role="dialog"]')].find(e => visible(e) && e.querySelector('[contenteditable="true"][role="textbox"]'));
   }, 25000, 'Không mở được hộp thoại tạo bài viết.');
  } catch (openErr) {
   if (openErr?.message?.includes('FACEBOOK_RATE_LIMIT_BLOCKED')) {
    throw openErr;
   }
   const spamOnDialogFail = detectFacebookSpamRateLimit(null);
   if (spamOnDialogFail.isBlocked) {
    return { status: 'blocked', note: spamOnDialogFail.reason, rateLimited: true, closeTab: true };
   }
   const rulesDialog = [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(d => !d.querySelector('[contenteditable="true"]'));
   if (rulesDialog) {
    const agreeBtn = [...rulesDialog.querySelectorAll('[role="button"], button')].filter(visible).find(e => /Đồng ý|Tôi đồng ý|Tiếp tục|Chấp nhận|I agree|Agree|Accept|Continue|Saya setuju|Setuju|Aceptar|Aceitar|J'accepte|Akzeptieren|ฉันยอมรับ|ยอมรับ|ตกลง|同意|동의|Принять|أوافق/i.test(label(e)));
    if (agreeBtn) {
     try { agreeBtn.click(); } catch (_) {}
     await delay(1000);
     dialog = await wait(() => [...document.querySelectorAll('[role="dialog"]')].find(e => visible(e) && e.querySelector('[contenteditable="true"][role="textbox"]')), 15000).catch(() => null);
    }
   }
   if (!dialog) {
    const spamAfterRules = detectFacebookSpamRateLimit(null);
    if (spamAfterRules.isBlocked) {
     return { status: 'blocked', note: spamAfterRules.reason, rateLimited: true, closeTab: true };
    }
    const reason = checkGroupEligibility(job);
    if (reason && reason.startsWith('FACEBOOK_RATE_LIMIT_BLOCKED:')) {
     return { status: 'blocked', rateLimited: true, closeTab: true, note: reason.replace(/^FACEBOOK_RATE_LIMIT_BLOCKED:\s*/, '') };
    }
    return { status: 'skipped', note: reason ? ('Bỏ qua: ' + reason) : 'Đã bỏ qua: Không mở được hộp thoại tạo bài.' };
   }
  }

  const editorEl = dialog.querySelector('[contenteditable="true"]');
  const getDialogAuthorText = () => {
    const topEls = [...dialog.querySelectorAll('div, span, [role="button"], h2')].filter(el => {
      if (!visible(el)) return false;
      if (editorEl && editorEl.contains(el)) return false;
      if (editorEl && (el.compareDocumentPosition(editorEl) & Node.DOCUMENT_POSITION_PRECEDING)) return false;
      return true;
    });
    return norm(topEls.map(e => label(e)).join(' '));
  };

  // Nếu là Fanpage: kiểm tra dropdown người đăng trong modal tạo bài & thực hiện CHẶN AN TOÀN
  if (job.accountType === 'fanpage' && dialog) {
    let pageAuthorConfirmed = false;

    if (getDialogAuthorText().includes(targetNorm) || isHeaderPageProfile()) {
      pageAuthorConfirmed = true;
    }

    if (!pageAuthorConfirmed) {
      // Tìm các nút bấm có thể chọn tác giả đăng bài trong dialog (nằm phía trên editor)
      const authorCandidates = [...dialog.querySelectorAll('[role="button"], button, [aria-haspopup], [role="combobox"]')].filter(el => {
        if (!visible(el)) return false;
        if (editorEl && (editorEl.contains(el) || (el.compareDocumentPosition(editorEl) & Node.DOCUMENT_POSITION_PRECEDING))) return false;
        const l = label(el);
        return !/Đóng|Close|✕|×|Công khai|Bạn bè|Chỉ mình tôi|Public|Friends|Ẩn danh|Anonymous/i.test(l);
      });

      for (const btn of authorCandidates) {
        try { btn.click(); } catch (_) { continue; }
        await delay(800);

        const options = [...document.querySelectorAll('[role="listbox"] [role="option"], [role="dialog"] [role="button"], [role="menu"] [role="button"], [role="menuitem"]')].filter(visible);
        const pageOption = options.find(o => {
          const t = norm(label(o));
          return (targetNorm && t.includes(targetNorm)) || (targetIdStr && o.innerHTML && o.innerHTML.includes(targetIdStr));
        });

        if (pageOption) {
          try { pageOption.click(); } catch (_) {}
          await delay(1200);
          pageAuthorConfirmed = true;
          break;
        } else {
          // Bấm ra nền dialog để đóng nếu mở nhầm menu khác
          try { dialog.click(); } catch (_) {}
          await delay(300);
        }
      }
    }

    // Re-verify sau khi bấm chọn
    if (!pageAuthorConfirmed) {
      if (getDialogAuthorText().includes(targetNorm) || isHeaderPageProfile()) {
        pageAuthorConfirmed = true;
      }
    }

    // NẾU VẪN KHÔNG PHẢI LÀ FANPAGE: CHẶN TUYỆT ĐỐI KHÔNG ĐĂNG BẰNG NICK CÁ NHÂN!
    if (!pageAuthorConfirmed) {
      const closeBtn = dialog.querySelector('[aria-label="Đóng"], [aria-label="Close"]') ||
                       [...dialog.querySelectorAll('[role="button"], button')].find(b => /^(Đóng|Close|✕|×)$/i.test(label(b)));
      if (closeBtn) {
        try { closeBtn.click(); } catch (_) {}
        await delay(500);
      }
      return {
        status: 'skipped',
        note: `Bỏ qua: Không thể chuyển sang tư cách Fanpage "${job.accountName}" để đăng bài trong nhóm này (Nhóm chỉ cho phép tài khoản cá nhân hoặc Fanpage chưa tham gia nhóm). Đã tự động chặn để bảo vệ nick cá nhân quản trị.`
      };
    }
  }

  // ── KIỂM TRA KHỚP DANH TÍNH TÀI KHOẢN CÁ NHÂN (CHỐNG ĐĂNG NHẦM NICK KHI LỆCH PHIÊN) ──
  if (job.accountType !== 'fanpage' && dialog && (job.accountName || job.accountFbId)) {
    const authorText = getDialogAuthorText();
    const cleanJobName = norm(job.accountName);
    const isUiChrome = s => /^(tạo bài viết|tạo bài viết công khai|create post|create public post|buat postingan|buat postingan publik|crear publicación|criar publicação|créer une publication|beitrag erstellen|สร้างโพสต์|发布帖子|發佈貼文|投稿を作成|게시물 만들기|создать публикацию|إنشاء منشور|đăng ẩn danh|bài viết ẩn danh|post anonymously|anonymous post|posting anonim|nhóm công khai|public group|grup publik|grupo público|groupe public|กลุ่มสาธารณะ|nhóm riêng tư|private group|grup privat|grupo privado|กลุ่มส่วนตัว|công khai|public|publik|público|สาธารณะ|bạn bè|friends|teman|amigos|chỉ mình tôi|only me|hanya saya|đóng|close|tutup|cerrar|fermer|ปิด|关闭|關閉|閉じる|닫기|закрыть|إغلاق|✕|×|quản trị viên|người kiểm duyệt|người đóng góp|thành viên mới|admin|moderator|contributor|huy hiệu|đang tải|loading|memuat|bạn viết gì đi|write something|tulis sesuatu|escribe algo)$/i.test(String(s || '').trim());
    const topAuthorNodes = [...dialog.querySelectorAll('a, strong, span[dir="auto"], span')].filter(el => {
      if (!visible(el)) return false;
      if (el.tagName === 'H2' || el.closest('h2')) return false;
      if (editorEl && (editorEl.contains(el) || (el.compareDocumentPosition(editorEl) & Node.DOCUMENT_POSITION_PRECEDING))) return false;
      if (el.children.length > 0 && ![...el.children].every(ch => ch.tagName === 'SPAN' || ch.tagName === 'IMG' || ch.tagName === 'SVG')) return false;
      const t = (el.innerText || el.textContent || '').trim();
      return t.length >= 3 && t.length <= 45 && !isUiChrome(t);
    });
    const detectedAuthorRaw = topAuthorNodes[0] ? (topAuthorNodes[0].innerText || topAuthorNodes[0].textContent || '').trim() : '';
    const detectedAuthorNorm = norm(detectedAuthorRaw);

    const authorMatches = Boolean(
      cleanJobName && (
        (authorText && authorText.includes(cleanJobName)) ||
        (detectedAuthorNorm && detectedAuthorNorm.length >= 4 && cleanJobName.includes(detectedAuthorNorm))
      )
    );
    const hasExplicitAuthorMismatch = Boolean(
      detectedAuthorNorm && detectedAuthorNorm.length >= 4 &&
      cleanJobName && !authorMatches && !detectedAuthorNorm.includes(cleanJobName)
    );

    const cUserMatch = (document.cookie || '').match(/(?:^|;\s*)c_user=(\d+)/);
    const currentCUser = cUserMatch ? cUserMatch[1] : '';
    const expectedFbId = String(job.accountFbId || '').trim();
    const fbIdMatches = Boolean(expectedFbId && currentCUser && expectedFbId === currentCUser);
    const hasExplicitFbIdMismatch = Boolean(expectedFbId && currentCUser && expectedFbId !== currentCUser);

    // Chặn khi UID trình duyệt (c_user) khác với UID tài khoản, hoặc (chưa có UID xác minh) tên tác giả lệch hẳn
    if (hasExplicitFbIdMismatch || (!fbIdMatches && !currentCUser && !authorMatches && hasExplicitAuthorMismatch)) {
      const closeBtn = dialog.querySelector('[aria-label="Đóng"], [aria-label="Close"]') ||
                       [...dialog.querySelectorAll('[role="button"], button')].find(b => /^(Đóng|Close|✕|×)$/i.test(label(b)));
      if (closeBtn) {
        try { closeBtn.click(); } catch (_) {}
        await delay(500);
      }
      const fallbackAuthor = [...dialog.querySelectorAll('span, strong, h2')].find(el => {
        const t = (el.innerText || el.textContent || '').trim();
        return t && t.length >= 3 && t.length <= 40 && !isUiChrome(t) && !/^(Đăng|Thêm vào)/i.test(t);
      });
      const detectedName = (hasExplicitFbIdMismatch && currentCUser ? `UID ${currentCUser}` : '') || detectedAuthorRaw || (fallbackAuthor ? (fallbackAuthor.innerText || fallbackAuthor.textContent || '').trim() : '') || (currentCUser ? `UID ${currentCUser}` : 'nick khác');
      return {
        status: 'error',
        authExpired: true,
        accountMismatch: true,
        note: `⚠️ Lệch tài khoản Facebook: Trình duyệt đang đăng nhập "${detectedName}", trong khi lượt đăng này là của "${job.accountName || expectedFbId}". Đã tự động dừng nick này và chuyển lượt.`
      };
    }
  }

  const editorCandidates = [...dialog.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
  const editor = editorCandidates[0] || dialog.querySelector('[contenteditable="true"]');
  if (!editor) throw Error('Không tìm thấy ô soạn bài trong hộp thoại.');

  const existingEditorText = (editor.innerText || editor.textContent || '').trim();
  if (existingEditorText) throw Error('Ô soạn đã có nội dung; dừng để không ghi đè bản nháp.');
  await check(job);
  editor.focus();

  const canonical = s => s.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b\u200c\u200d\ufeff\u2060]/g, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/\n+$/,'').trim();

  // Apply text spin: resolve {{a|b}} and ((optional)) for THIS group
  let spunText = spinText(job.text.replace(/\r\n?/g, '\n'));

  // Chế độ đăng bài bằng link (Link Preview)
  const hasUrlInJob = /(https?:\/\/[^\s]+|www\.[^\s]+)/i.test(spunText);
  const isPureUrl = hasUrlInJob && spunText.trim().startsWith('http') && !spunText.trim().includes('\n');
  const isLinkMode = !job.picture && (Boolean(job.postLinkMode) || isPureUrl);
  let linkUrl = null;
  let remainingText = '';
  if (isLinkMode) {
    const urlMatch = spunText.match(/(https?:\/\/[^\s]+)/i);
    if (urlMatch) {
      linkUrl = urlMatch[0];
      remainingText = spunText.replace(linkUrl, '').trim();
    } else {
      const wwwMatch = spunText.match(/(www\.[^\s]+)/i);
      if (wwwMatch) {
        linkUrl = 'https://' + wwwMatch[0];
        remainingText = spunText.replace(wwwMatch[0], '').trim();
      }
    }
  }

  // Facebook post background: kiểm tra trạng thái bài viết nền màu
  const hasBg = Boolean(job.background && job.background !== 'none' && !job.picture && !isLinkMode);

  // Nếu là bài đăng nền màu Facebook: loại bỏ mọi ký tự xuống dòng (\n) trong nội dung
  // vì Facebook bắt buộc bài viết nền màu phải là văn bản liền mạch trên 1 đoạn duy nhất
  if (hasBg) {
    spunText = spunText.replace(/[\r\n]+/g, ' ').trim();
  }

  // Anti-duplicate: chèn mã ngẫu nhiên nếu được bật (không vượt quá 130 ký tự đối với bài nền màu)
  // ĐẶC BIỆT: Đối với bài nền màu, bỏ hoàn toàn khoảng cách cách 1 dòng (\n\n), chỉ cách 1 khoảng trắng
  if (job.randomTag) {
   const code = Math.random().toString(36).substring(2, 6).toUpperCase();
   const now = new Date();
   const timeStr = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
   if (isLinkMode) {
     if (remainingText.length > 0) {
       remainingText += ` [#${code} · ${timeStr}]`;
     }
   } else {
     const tag = hasBg ? ` [#${code} · ${timeStr}]` : `\n\n[#${code} · ${timeStr}]`;
     if (!hasBg || (spunText.length + tag.length <= 130)) {
       spunText += tag;
     }
   }
  }

  const expected = isLinkMode ? (linkUrl || spunText) : spunText;

  // Tính tỷ lệ khớp từ
  const calcRatio = (actual, wanted) => {
   const wWords = wanted.split(/\s+/).filter(Boolean);
   if (!wWords.length) return 1;
   const matchCount = wWords.filter(w => actual.includes(w)).length;
   return matchCount / wWords.length;
  };

  const escapeHtml = str => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const getEditorText = el => (el.innerText || el.textContent || '').trim();

  // Điền văn bản vào bộ soạn Lexical của Facebook ngay cả khi cửa sổ thu nhỏ (minimize)
  async function fillEditor(el, text) {
   el.focus();
   await delay(150);

   const sel = window.getSelection();
   if (sel) {
    try {
     sel.removeAllRanges();
     const range = document.createRange();
     range.selectNodeContents(el);
     range.collapse(false);
     sel.addRange(range);
    } catch (_) {}
   }

   let filled = false;

   // Cách 1: ClipboardEvent 'paste' (truyền cả text/plain và text/html theo cấu trúc node Lexical)
   try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const htmlLines = text.split('\n').map(line => {
     if (!line.trim()) return '<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><br></p>';
     return `<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><span data-lexical-text="true">${escapeHtml(line)}</span></p>`;
    }).join('');
    dt.setData('text/html', htmlLines);

    el.dispatchEvent(new ClipboardEvent('paste', {
     clipboardData: dt,
     bubbles: true,
     cancelable: true,
     composed: true
    }));
    await delay(1000);
    if (calcRatio(canonical(getEditorText(el)), canonical(text)) >= 0.8) filled = true;
   } catch (_) {}

   // Cách 2: InputEvent 'beforeinput' (chuẩn cơ chế Lexical Meta)
   if (!filled) {
    try {
     const dt = new DataTransfer();
     dt.setData('text/plain', text);
     try {
      el.dispatchEvent(new InputEvent('beforeinput', {
       inputType: 'insertFromPaste',
       dataTransfer: dt,
       data: text,
       bubbles: true,
       cancelable: true,
       composed: true
      }));
     } catch (_) {}

     try {
      el.dispatchEvent(new InputEvent('beforeinput', {
       inputType: 'insertText',
       data: text,
       bubbles: true,
       cancelable: true,
       composed: true
      }));
     } catch (_) {}

     await delay(800);
     if (calcRatio(canonical(getEditorText(el)), canonical(text)) >= 0.8) filled = true;
    } catch (_) {}
   }

   // Cách 3: document.execCommand('insertText')
   if (!filled) {
    try {
     el.focus();
     if (sel) {
      sel.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.addRange(range);
     }
     document.execCommand('insertText', false, text);
     await delay(800);
     if (calcRatio(canonical(getEditorText(el)), canonical(text)) >= 0.8) filled = true;
    } catch (_) {}
   }

   // Cách 4: Tạo cấu trúc đoạn DOM chuẩn của Lexical và kích hoạt chuỗi sự kiện đồng bộ
   if (!filled) {
    try {
     el.innerHTML = '';
     const lines = text.split('\n');
     for (const line of lines) {
      const p = document.createElement('p');
      p.className = 'xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8';
      if (line.trim().length > 0) {
       const span = document.createElement('span');
       span.setAttribute('data-lexical-text', 'true');
       span.textContent = line;
       p.appendChild(span);
      } else {
       p.appendChild(document.createElement('br'));
      }
      el.appendChild(p);
     }

     el.dispatchEvent(new Event('change', { bubbles: true }));
     el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, composed: true }));
     el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true }));
     el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true }));
     await delay(600);
     if (calcRatio(canonical(getEditorText(el)), canonical(text)) >= 0.8) filled = true;
    } catch (_) {}
   }

   // Cách 5: Fallback textContent
   if (!filled) {
    try {
     el.textContent = text;
     el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, composed: true }));
     await delay(500);
    } catch (_) {}
   }
  }

  function nudgeEditor(el, text) {
   if (!el) return;
   try {
    el.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount === 0) {
     const range = document.createRange();
     range.selectNodeContents(el);
     range.collapse(false);
     sel.addRange(range);
    }
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '', bubbles: true, composed: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
   } catch (_) {}
  }

  // Helper xóa sạch link trong ô soạn bài của Facebook sau khi đã tải xong khung xem trước
  async function clearLinkFromEditor(el, replacement = '') {
    if (!el) return;
    el.focus();
    await delay(150);

    const hasText = () => (el.innerText || el.textContent || '').trim().length > 0;

    // Bước A: Select toàn bộ nội dung trong ô soạn thảo
    try {
      el.focus();
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.addRange(range);
      }
    } catch (_) {}

    await delay(80);

    // Bước B: Mô phỏng thao tác chuẩn: Ctrl+A rồi bấm Backspace
    try {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, which: 65, ctrlKey: true, bubbles: true }));
      document.execCommand('selectAll', false, null);
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', code: 'KeyA', keyCode: 65, which: 65, ctrlKey: true, bubbles: true }));
      await delay(80);

      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8, bubbles: true, cancelable: true }));
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true }));
      document.execCommand('delete', false, null);
      el.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true, composed: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8, bubbles: true }));
    } catch (_) {}

    await delay(200);

    // Bước C: Nếu có nội dung mô tả kèm theo: điền nội dung mô tả
    if (replacement && replacement.trim().length > 0) {
      await fillEditor(el, replacement.trim());
      return;
    }

    // Bước D: Nếu chỉ có link và muốn xóa hoàn toàn:
    // Kiểm tra xem editor còn chữ không, nếu còn thì can thiệp trực tiếp vào cấu trúc DOM Lexical
    if (hasText()) {
      try {
        el.focus();
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.addRange(range);
        }
        document.execCommand('delete', false, null);
      } catch (_) {}

      try {
        // Cấu trúc đoạn rỗng chuẩn của Facebook Lexical
        el.innerHTML = '<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><br></p>';
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '', bubbles: true, composed: true }));
      } catch (_) {}
    }

    await delay(250);

    // Bước E: Vòng lặp đảm bảo ô soạn thảo đã sạch 100%
    for (let i = 0; i < 5; i++) {
      if (!hasText()) break;
      try {
        el.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
        el.innerHTML = '<p class="xdj266r x11i5rnm xat24cr x1mh8g0r x16tdsg8"><br></p>';
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      } catch (_) {}
      await delay(150);
    }
  }

  // Helper click an toàn: phát đúng 1 chuỗi sự kiện chuột chuẩn (mousedown -> mouseup -> click)
  // Tuyệt đối không click lặp lại để tránh các nút bật/tắt (toggle) như nút Aa bị mở rồi đóng ngay lập tức
  const clickOnce = (target) => {
    if (!target) return false;
    const el = target.closest('[role="button"], [role="checkbox"], [role="radio"], button') || target;
    try { el.focus(); } catch (_) {}
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}

    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 })); } catch (_) {}
    try { el.click(); } catch (_) {}
    return true;
  };

  // Áp dụng màu nền Facebook cho bài viết ngắn (<= 130 ký tự)
  async function applyFacebookPostBackground(dlg, bgId) {
   if (!bgId || bgId === 'none') return;
   try {
    const editor = dlg.querySelector('[contenteditable="true"]');
    const editorRect = editor ? editor.getBoundingClientRect() : null;

    // Xác định tọa độ thanh "Thêm vào bài viết của bạn"
    const getAddToPostTop = () => {
      const textEl = [...dlg.querySelectorAll('span, div')].find(e => {
        const t = (e.textContent || '').trim().toLowerCase();
        return (t === 'thêm vào bài viết của bạn' || t === 'add to your post') && e.children.length === 0;
      });
      if (textEl) return textEl.getBoundingClientRect().top;
      const card = dlg.querySelector('[aria-label*="thêm vào bài viết" i], [aria-label*="add to your post" i]');
      if (card) return card.getBoundingClientRect().top;
      const postBtn = [...dlg.querySelectorAll('[role="button"], button')].find(b => /^(đăng|post)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      if (postBtn) return postBtn.getBoundingClientRect().top - 60;
      return null;
    };

    const addTop = getAddToPostTop();

    // 1. Quét tìm khay màu đang hiển thị (hàng có từ 7 nút tròn trở lên nằm trên thanh "Thêm vào bài viết")
    const findSwatchesRow = () => {
      const allBtns = [...dlg.querySelectorAll('[role="button"], [role="checkbox"], [role="radio"], button')].filter(visible);
      const rowMap = new Map();
      for (const el of allBtns) {
        if (editor && editor.contains(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.width > 55 || r.height < 16 || r.height > 55) continue;
        if (addTop && r.top >= addTop - 5) continue; // Tuyệt đối không quét vào thanh "Thêm vào bài viết"
        const y = Math.round(r.top);
        let foundY = [...rowMap.keys()].find(k => Math.abs(k - y) <= 8);
        if (!foundY) { foundY = y; rowMap.set(foundY, []); }
        rowMap.get(foundY).push(el);
      }
      for (const items of rowMap.values()) {
        if (items.length >= 7) {
          const unique = [];
          for (const el of items) {
            const btn = el.closest('[role="button"], [role="checkbox"], [role="radio"], button') || el;
            if (!unique.includes(btn)) unique.push(btn);
          }
          if (unique.length >= 7) {
            unique.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
            return unique;
          }
        }
      }
      return null;
    };

    // Tìm nút Aa mở khay màu với 3 lớp định vị thông minh
    const findAaButton = () => {
      // Lớp 1: Quét theo nhãn aria-label, title hoặc text
      const candidates = [...dlg.querySelectorAll('[role="button"], button')].filter(btn => {
        if (editor && editor.contains(btn)) return false;
        const r = btn.getBoundingClientRect();
        if (r.width < 16 || r.width > 60 || r.height < 16 || r.height > 60) return false;
        if (addTop && r.top >= addTop - 5) return false;

        const label = (btn.getAttribute('aria-label') || '').toLowerCase();
        const title = (btn.getAttribute('title') || '').toLowerCase();
        const text = (btn.innerText || btn.textContent || '').trim();

        if (text === 'Aa' || text === 'aa') return true;
        if (label.includes('định dạng') || label.includes('format') || label.includes('màu nền') || label.includes('background')) return true;
        if (title.includes('định dạng') || title.includes('format') || title.includes('màu nền') || title.includes('background')) return true;

        const img = btn.querySelector('img');
        if (img) {
          const alt = (img.getAttribute('alt') || '').toLowerCase();
          if (alt.includes('aa') || alt.includes('màu') || alt.includes('format') || alt.includes('định dạng')) return true;
        }
        return false;
      });
      if (candidates.length > 0) return candidates[0];

      // Lớp 2: Quét phần tử có chữ "Aa" bất kỳ (span / div)
      const textEls = [...dlg.querySelectorAll('span, div')];
      const aaText = textEls.find(e => (e.innerText || '').trim() === 'Aa' && (!editor || !editor.contains(e)) && (!addTop || e.getBoundingClientRect().top < addTop - 5));
      if (aaText) {
        return aaText.closest('[role="button"], button') || aaText;
      }

      // Lớp 3: Định vị không gian (Spatial Detection) 100% chuẩn xác
      // Nút Aa luôn nằm ở góc trái, bên dưới nội dung soạn bài và bên trên thanh "Thêm vào bài viết"
      const dlgRect = dlg.getBoundingClientRect();
      const midX = dlgRect.left + dlgRect.width / 2;

      const rowBtns = [...dlg.querySelectorAll('[role="button"], button')].filter(btn => {
        if (editor && editor.contains(btn)) return false;
        const r = btn.getBoundingClientRect();
        if (r.width < 16 || r.width > 60 || r.height < 16 || r.height > 60) return false;
        if (addTop && r.bottom > addTop + 5) return false;
        if (editor && r.bottom <= editor.getBoundingClientRect().top + 10) return false;
        // Phải nằm ở nửa bên TRÁI (nửa bên phải là nút emoji mặt cười)
        if (r.left + r.width / 2 > midX) return false;
        return true;
      });

      if (rowBtns.length > 0) {
        rowBtns.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return rowBtns[0];
      }

      return null;
    };

    let swatchesRow = findSwatchesRow();

    // 2. Nếu khay màu CHƯA MỞ: bấm nút Aa đúng 1 lần duy nhất để mở khay màu
    if (!swatchesRow) {
      const aaBtn = findAaButton();
      if (aaBtn) {
        console.log('[NTD Background] Bấm nút Aa mở khay màu qua DOM:', aaBtn);
        clickOnce(aaBtn);
      } else if (addTop && editorRect) {
        // Fallback tọa độ nếu không tìm được DOM: nút Aa nằm ở góc trái, trên thanh "Thêm vào bài viết" ~25px
        const aaX = editorRect.left + 24;
        const aaY = addTop - 25;
        const elAtPoint = document.elementFromPoint(aaX, aaY);
        if (elAtPoint) {
          console.log('[NTD Background] Fallback bấm nút Aa theo tọa độ:', aaX, aaY, elAtPoint);
          clickOnce(elAtPoint);
        }
      }

      // Đợi khay màu bung ra (kiểm tra mỗi 200ms trong tối đa 2.5 giây)
      for (let i = 0; i < 12; i++) {
        await delay(200);
        swatchesRow = findSwatchesRow();
        if (swatchesRow) break;
      }
    }

    // 3. Khi khay màu đã mở: bấm chọn ô màu tương ứng
    const bgIndexMap = {
      'sunset': 3,      // Ô số 2 (Hoàng hôn cam đỏ)
      'ocean': 6,       // Ô số 5 (Đại dương)
      'galaxy': 9,      // Ô số 8 (Vũ trụ)
      'fire': 3,        // Ô số 2 (Lửa hồng)
      'emerald': 7,     // Ô số 6 (Ngọc lục)
      'midnight': 8,    // Ô số 7 (Bóng đêm)
      'sunshine': 7,    // Ô số 6 (Nắng mai)
      'candy': 5,       // Ô số 4 (Kẹo ngọt)
      'neon': 2,        // Ô số 1 (Neon tím)
      'solid_red': 4,   // Ô số 3 (Đỏ tươi)
      'solid_blue': 6   // Ô số 5 (Xanh dương)
    };
    const targetIdx = bgIndexMap[bgId] ?? 3;

    if (swatchesRow && swatchesRow.length >= 7) {
      const targetSwatch = swatchesRow[targetIdx] || swatchesRow[3] || swatchesRow[2];
      if (targetSwatch) {
        console.log('[NTD Background] Bấm chọn ô màu:', targetSwatch);
        clickOnce(targetSwatch);
        await delay(500);
        return;
      }
    }

    // 4. Fallback duy nhất khi khay màu không tìm thấy qua DOM
    if (!swatchesRow && addTop && editorRect) {
      const swatchOffsets = {
        'sunset': 116,
        'ocean': 212,
        'galaxy': 308,
        'fire': 116,
        'emerald': 244,
        'midnight': 276,
        'sunshine': 244,
        'candy': 180,
        'neon': 84,
        'solid_red': 148,
        'solid_blue': 212
      };
      const offsetX = swatchOffsets[bgId] || 116;
      const sX = editorRect.left + offsetX;
      const sY = addTop - 25;
      const swatchEl = document.elementFromPoint(sX, sY);
      if (swatchEl) {
        console.log('[NTD Background] Fallback bấm ô màu theo tọa độ:', sX, sY, swatchEl);
        clickOnce(swatchEl);
        await delay(500);
      }
    }
   } catch (err) {
    console.warn('Không thể tự động áp dụng màu nền Facebook:', err);
   }
  }

  // Đảm bảo không có ảnh đính kèm: nếu hộp thoại đang có ảnh nháp sót lại từ trước thì bấm gỡ bỏ
  if (!job.picture || hasBg || isLinkMode) {
    const removeImgBtns = [...dialog.querySelectorAll('[aria-label*="Gỡ" i], [aria-label*="Remove" i], [aria-label*="Xóa ảnh" i], [aria-label*="Gỡ ảnh" i]')];
    for (const btn of removeImgBtns) {
      try { btn.click(); await delay(300); } catch (_) {}
    }
  }

  if (isLinkMode && linkUrl) {
    console.log('[NTD Link Mode] Đang đăng bài bằng link:', linkUrl);

    // 1. Chụp danh sách ảnh và nút hiện có trong dialog trước khi dán link
    const beforeImages = new Set([...dialog.querySelectorAll('img')].map(e => e.src));
    const beforeBtnsCount = dialog.querySelectorAll('[role="button"], button').length;

    // 2. Dán đường link vào ô soạn bài
    console.log('[NTD Link Mode] Bước 1: Dán link vào ô soạn bài Facebook...');
    await fillEditor(editor, linkUrl);
    await delay(400);

    // Kích hoạt thêm phím cách / khoảng trắng để Link Scraper của Facebook nhận diện và quét liên kết
    try {
      editor.focus();
      document.execCommand('insertText', false, ' ');
      editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: ' ', bubbles: true, composed: true }));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true }));
    } catch (_) {}

    // 3. Đợi Facebook nạp xong khung bài viết xem trước (Link Preview Card)
    console.log('[NTD Link Mode] Bước 2: Đợi Facebook nạp khung bài viết xem trước...');
    const maxWaitMs = 20000;
    const startWait = Date.now();
    let previewReady = false;

    // Chờ tối thiểu 3.5 giây để Facebook gửi request quét link và bắt đầu render card
    await delay(3500);

    const isPreviewLoaded = () => {
      // Dấu hiệu 1: Xuất hiện nút "✕" (Gỡ bản xem trước) ở góc khung bài viết
      const removeBtns = [...dialog.querySelectorAll('[aria-label*="Gỡ" i], [aria-label*="Remove" i], [aria-label*="Xóa" i], [aria-label*="✕" i], [aria-label*="Đóng" i]')].filter(visible);
      if (removeBtns.length > 0) return true;

      // Dấu hiệu 2: Xuất hiện ảnh mới trong dialog (ảnh xem trước của bài viết / website)
      const newImgs = [...dialog.querySelectorAll('img')].filter(img => visible(img) && !beforeImages.has(img.src) && (img.naturalWidth >= 40 || img.clientWidth >= 40));
      if (newImgs.length > 0) return true;

      // Dấu hiệu 3: Xuất hiện card xem trước bên dưới editor
      const cards = [...dialog.querySelectorAll('[data-ad-preview], [role="article"], [role="region"], a[href*="facebook.com"], a[target="_blank"]')].filter(e => {
        if (!visible(e)) return false;
        if (editor.contains(e)) return false;
        const rect = e.getBoundingClientRect();
        const edRect = editor.getBoundingClientRect();
        return rect.top >= (edRect.top - 10) && rect.width > 180 && rect.height > 50;
      });
      if (cards.length > 0) {
        const textContent = cards.map(c => c.innerText || '').join(' ').trim();
        if (!textContent.includes('...') && textContent.length > 10) return true;
      }

      // Dấu hiệu 4: Đã tải xong (không còn progressbar / aria-busy) và số nút tăng lên sau ít nhất 5 giây
      const hasProgress = [...dialog.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(visible);
      if (!hasProgress && (Date.now() - startWait >= 5000)) {
        if (dialog.querySelectorAll('[role="button"], button').length > beforeBtnsCount) {
          return true;
        }
      }

      return false;
    };

    while (Date.now() - startWait < maxWaitMs) {
      if (isPreviewLoaded()) {
        previewReady = true;
        console.log('[NTD Link Mode] Đã phát hiện khung xem trước bài viết hoàn tất!');
        break;
      }
      await delay(800);
    }

    // Đợi thêm 1.5 giây để Facebook hoàn tất render khung bài viết ổn định
    await delay(1500);
    console.log('[NTD Link Mode] Trạng thái nạp khung bài viết:', previewReady ? 'Thành công' : 'Hoàn thành thời gian chờ');

    // 4. Xóa đường link trong ô soạn thảo, chỉ để lại khung xem trước bài viết (hoặc nội dung mô tả kèm theo nếu có)
    console.log('[NTD Link Mode] Bước 3: Xóa đường link khỏi ô soạn thảo...');
    try {
      const activeEditor = dialog.querySelector('[contenteditable="true"][role="textbox"]') || dialog.querySelector('[contenteditable="true"]') || editor;
      await clearLinkFromEditor(activeEditor, remainingText);
      await delay(800);
      const afterText = (activeEditor.innerText || activeEditor.textContent || '').trim();
      console.log('[NTD Link Mode] Nội dung ô soạn thảo sau khi xóa link:', afterText || '(Rỗng - chỉ giữ khung xem trước)');
    } catch (e) {
      console.warn('[NTD Link Mode] Lỗi khi xóa link:', e);
    }
    await delay(1000);
  } else {
    // Bước 1: Điền nội dung vào ô soạn thảo Facebook
    await fillEditor(editor, expected);
    await delay(400);

    // Bước 2: Tự động chọn màu nền Facebook nếu bài viết có cấu hình nền màu và <= 130 ký tự
    if (hasBg && expected.length <= 130) {
      await applyFacebookPostBackground(dialog, job.background);
      await delay(500);
    }
  }

  const currentEditor = dialog.querySelector('[contenteditable="true"]') || editor;
  const actualText = canonical(getEditorText(currentEditor)), wantedText = canonical(expected);
  const ratio = calcRatio(actualText, wantedText);
  if (!isLinkMode && ratio < 0.70) {
   throw Error('Dán bài chưa khớp đủ nội dung (' + Math.round(ratio * 100) + '%). Chưa gửi bài, chưa tải ảnh.');
  }

  if (job.picture && !hasBg && !isLinkMode) {
   const beforeImages = new Set([...dialog.querySelectorAll('img')].map(e => e.src));
   const acceptsImage = e => /image|\.jpe?g|\.png|\.webp/i.test(e.accept || '');
   let inputs = [...dialog.querySelectorAll('input[type="file"]')].filter(acceptsImage);
   if (!inputs.length) {
    const oldInputs = new Set(document.querySelectorAll('input[type="file"]'));
    let photoBtns = buttons(dialog).filter(e => /Ảnh|Photo|video|Foto|Gambar|Larawan|Hình|รูป|วิดีโอ|照片|相片|圖片|图片|動画|写真|사진|Фото|صورة|तस्वीर|छवि/i.test(label(e)));
    if (!photoBtns.length && editor) {
      const toolbarBtns = buttons(dialog).filter(e => {
        if (editor.contains(e) || !(editor.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        const r = e.getBoundingClientRect ? e.getBoundingClientRect() : null;
        return r && r.width >= 24 && r.width <= 68 && r.height >= 24 && r.height <= 68 && Boolean(e.querySelector('img'));
      });
      if (toolbarBtns.length) photoBtns = [toolbarBtns[0]];
    }
    const photo = one(photoBtns, 'nút thêm ảnh');
    await check(job);
    photo.click();
    await wait(() => {
     inputs = [...dialog.querySelectorAll('input[type="file"]')].filter(acceptsImage);
     if (!inputs.length) inputs = [...document.querySelectorAll('input[type="file"]')].filter(e => !oldInputs.has(e) && acceptsImage(e));
     return inputs.length;
    }, 20000, 'Không tìm thấy ô chọn ảnh sau khi bấm nút thêm ảnh.');
   }
   const input = one(inputs, 'ô tải ảnh');
   const [head, raw] = job.picture.data.split(',');
   if (!/^data:image\/(jpeg|png|webp);base64$/.test(head)) throw Error('Ảnh không hợp lệ.');
   const bytes = Uint8Array.from(atob(raw), x => x.charCodeAt(0));
   const dt = new DataTransfer();
   dt.items.add(new File([bytes], job.picture.name, { type: job.picture.type }));
   await check(job);
   input.files = dt.files;
   input.dispatchEvent(new Event('change', { bubbles: true }));
   try {
    await wait(() => [...dialog.querySelectorAll('img')].some(e => visible(e) && !beforeImages.has(e.src) && e.complete && e.naturalWidth >= 80 && e.naturalHeight >= 80), 30000);
   } catch {
    throw Error('Chưa xác nhận được ảnh xem trước trong ô tạo bài. Chưa bấm Đăng; hãy chụp phần ảnh và thông báo này.');
   }
   await delay(1000);
   if ([...dialog.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].some(visible)) {
    await wait(() => ![...dialog.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].some(visible), 30000);
   }
  }

  if (job.mode === 'preview') return { status: 'preview', note: 'Đã điền nội dung. Chưa bấm Đăng. Kiểm tra và tự đóng bản nháp trước khi tiếp tục.' };

  // Nếu có nút "Tiếp" (Next) trước khi Đăng
  const nextBtn = buttons(dialog).find(e => /^(Tiếp|Tiếp tục|Next|Berikutnya|Lanjut|Siguiente|Avançar|Próximo|Suivant|Weiter|Susunod|ถัดไป|ต่อไป|下一步|繼續|继续|次へ|다음|Далее|التالي|आगे)$/i.test(label(e)) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
  if (nextBtn) {
   try { nextBtn.click(); } catch (_) {}
   await delay(1000);
  }

  const POST_SUBMIT_RE = /^(Đăng|Post|Đăng bài|Đăng bài viết|Publish|Posting|Kirim|Siarkan|Hantar|I-post|Publicar|Publier|Posten|Veröffentlichen|โพสต์|เผยแพร่|發佈|发布|發貼|发帖|投稿|投稿する|게시|Опубликовать|Опубликовать пост|نشر|पब्लिश करें|पोस्ट करें|পোস্ট করুন)$/i;
  const findStructuralPostSubmitBtn = (dlg, ed) => {
   const dlgRect = dlg.getBoundingClientRect ? dlg.getBoundingClientRect() : { width: 500, height: 500, top: 0 };
   const candidates = [...dlg.querySelectorAll('[role="button"], button')].filter(visible).filter(e => {
    if (ed && (ed.contains(e) || !(ed.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING))) return false;
    if (e.getAttribute('aria-haspopup')) return false;
    const lbl = label(e);
    if (!lbl || lbl.length > 35) return false;
    if (/^(đóng|close|✕|×|quay lại|back|hủy|cancel|batal|cancelar|annuler|ยกเลิก|取消)$/i.test(lbl)) return false;
    const r = e.getBoundingClientRect ? e.getBoundingClientRect() : null;
    if (!r || r.height < 26 || r.height > 64) return false;
    const isWideFooterCta = r.width >= Math.max(160, (dlgRect.width || 400) * 0.45);
    const bg = typeof getComputedStyle === 'function' ? getComputedStyle(e).backgroundColor : '';
    const rgb = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    const isFbBlueCta = Boolean(rgb && Number(rgb[3]) >= 180 && Number(rgb[1]) <= 80);
    return isWideFooterCta || isFbBlueCta;
   });
   return candidates.length ? candidates[candidates.length - 1] : null;
  };

  const post = await wait(() => {
   const spamCheck = detectFacebookSpamRateLimit(dialog);
   if (spamCheck.isBlocked) {
    throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: ' + spamCheck.reason);
   }

   const allBtns = [...dialog.querySelectorAll('[role="button"], button')].filter(visible);
   const postBtns = allBtns.filter(e => {
    const lbl = label(e);
    return POST_SUBMIT_RE.test(lbl);
   });

   const btn = postBtns[0] || findStructuralPostSubmitBtn(dialog, editor);
   if (!btn) return null;

   const isDisabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true';
   if (!isDisabled) {
    return btn;
   }

   // Nút Đăng đang bị disabled (aria-disabled="true") do Facebook Lexical chưa kích hoạt re-render
   // Nudge editor để Facebook cập nhật lại trạng thái nút
   nudgeEditor(editor, isLinkMode ? (remainingText || '') : expected);
   return null;
  }, 35000, 'Nút Đăng chưa sẵn sàng hoặc bị vô hiệu hóa.');

  // Dừng vài giây giả lập người thật đọc/rà soát lại trước khi bấm Đăng
  if (job.humanBehavior) {
   await delay(Math.floor(Math.random() * 1500) + 2500);
  }

  // Kiểm tra lần nữa trước khi bấm Đăng
  const spamPreClick = detectFacebookSpamRateLimit(dialog);
  if (spamPreClick.isBlocked) {
   throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: ' + spamPreClick.reason);
  }

  // Reset biến bắt URL & lỗi từ mạng GraphQL trước khi bấm Đăng
  networkCapturedPostUrl = '';
  networkCapturedIsPending = false;
  networkCapturedPostError = '';
  networkCapturedPostErrorCode = null;
  try {
   delete document.documentElement.dataset.ntdCapturedPostUrl;
   delete document.documentElement.dataset.ntdCapturedIsPending;
   delete document.documentElement.dataset.ntdCapturedPostError;
   delete document.documentElement.dataset.ntdCapturedPostErrorCode;
  } catch (_) {}

  // Chụp nhanh danh sách các link bài viết đã có sẵn trên trang nhóm trước khi bấm Đăng
  const beforePostUrls = new Set();
  try {
   document.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="/pending_posts/"]').forEach(a => {
    const cl = cleanFacebookPostUrl(a.getAttribute('href') || a.href);
    if (cl) beforePostUrls.add(cl);
   });
  } catch (_) {}

  await check(job);
  clicked = true;
  chrome.runtime.sendMessage({
   type: 'JOB_POST_CLICKED',
   token: job.token,
   accountId: job.accountId
  }).catch(() => {});
  try {
   post.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
   post.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
  } catch (_) {}
  post.click();

  try {
   await wait(() => {
    if (!dialog.isConnected || !visible(dialog)) return true;
    const spamCheck = detectFacebookSpamRateLimit(dialog);
    if (spamCheck.isBlocked) {
     throw Error('FACEBOOK_RATE_LIMIT_BLOCKED: ' + spamCheck.reason);
    }
    return false;
   }, 30000);
  } catch (err) {
   if (err.message && err.message.includes('FACEBOOK_RATE_LIMIT_BLOCKED')) {
    throw err;
   }
  }

  // Kiểm tra ngay các cảnh báo lỗi hoặc chặn từ Facebook
  const spamAfterWait = detectFacebookSpamRateLimit(dialog);
  if (spamAfterWait.isBlocked) {
   return { status: 'blocked', note: spamAfterWait.reason, errorCode: spamAfterWait.errorCode, rateLimited: true, closeTab: true };
  }

  const getAlertsText = () => [...document.querySelectorAll('[role="alert"],[role="status"],div[data-pagelet*="Toast"],div[aria-live="assertive"],div[aria-live="polite"]')].filter(visible).map(e => e.innerText || e.textContent || '').join(' ');
  let alerts = getAlertsText();
  let genericPostErrorAlert = false;

  if (SPAM_RATE_LIMIT_RE.test(alerts) || SPAM_ALERT_SOFT_RE.test(alerts)) {
   return { status: 'blocked', note: '🛑 Facebook cảnh báo spam hoặc thao tác nhanh! Đã dừng chiến dịch để bảo vệ tài khoản.', rateLimited: true, closeTab: true };
  }
  if (/couldn.t post|could not post|unable to post|something went wrong|không thể đăng|đã xảy ra lỗi|tidak dapat memposting|terjadi kesalahan|no se pudo publicar|algo salió mal|impossible de publier|ไม่สามารถโพสต์|เกิดข้อผิดพลาด|无法发布|發佈失敗|게시할 수 없/i.test(alerts)) {
   const netErr = getNetworkCapturedRateLimitError();
   if (netErr?.isBlocked) {
    return { status: 'blocked', note: netErr.reason, errorCode: netErr.errorCode, rateLimited: true, closeTab: true };
   }
   return { status: 'unknown', note: 'Facebook báo lỗi sau khi gửi. Kiểm tra nhóm trước khi tiếp tục.' };
  }

  // Quét tìm link bài viết vừa đăng (thử trong tối đa 6 giây để chờ Facebook phản hồi GraphQL, render toast thông báo hoặc feed)
  let postUrl = '';
  let isPending = /pending approval|chờ phê duyệt|chờ duyệt|submitted for approval|menunggu persetujuan|pendiente de aprobación|รอการอนุมัติ|等待批准|승인 대기/i.test(alerts);
  const cleanExpected = (expected || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const textSnippet = cleanExpected.slice(0, 30);
  const targetAccName = (job.accountName || '').trim().toLowerCase();

  const findStart = Date.now();
  while (Date.now() - findStart < 6000) {
   // Ưu tiên 1: Link bắt được trực tiếp từ phản hồi GraphQL mutation tạo bài viết của Facebook
   const capturedUrl = networkCapturedPostUrl || document.documentElement.dataset.ntdCapturedPostUrl || '';
   const capturedPending = networkCapturedIsPending || document.documentElement.dataset.ntdCapturedIsPending === 'true';

   if (capturedUrl && isPostUrlMatchingGroup(capturedUrl, job.url)) {
    const cl = cleanFacebookPostUrl(capturedUrl);
    if (cl) {
     postUrl = cl;
     if (capturedPending || cl.includes('/pending_posts/')) isPending = true;
     break;
    }
   }

   // Ưu tiên 2: Tìm trong thông báo nổi / Toast xác nhận bài viết của Facebook
   const toastContainers = [...document.querySelectorAll('[role="alert"], [role="status"], div[data-pagelet*="Toast"], div[aria-live="polite"]')].filter(visible);
   for (const container of toastContainers) {
    const cText = (container.innerText || container.textContent || '').toLowerCase();
    const isPostConfirm = /bài viết của bạn|đã được chia sẻ|đã chia sẻ|chờ phê duyệt|chờ duyệt|đang chờ duyệt|bài viết đã được gửi|bài viết đã đăng|your post|published|shared|submitted for approval|pending approval|postingan anda|telah dibagikan|menunggu persetujuan|tu publicación|se compartió|pendiente de aprobación|โพสต์ของคุณ|รอการอนุมัติ/i.test(cText);

    if (isPostConfirm) {
     if (/chờ phê duyệt|chờ duyệt|pending approval|submitted|menunggu persetujuan|pendiente de aprobación|รอการอนุมัติ|等待批准|승인 대기/i.test(cText)) {
      isPending = true;
     }
     const anchors = container.querySelectorAll('a');
     for (const a of anchors) {
      const rawHref = a.getAttribute('href') || a.href || '';
      const clean = cleanFacebookPostUrl(rawHref);
      if (clean && isPostUrlMatchingGroup(clean, job.url)) {
       postUrl = clean;
       if (clean.includes('/pending_posts/')) isPending = true;
       break;
      }
     }
     if (postUrl) break;
    }
   }
   if (postUrl) break;

   // Ưu tiên 3: Tìm thẻ <a> có nhãn rõ ràng "Xem bài viết" / "View post"
   const viewAnchors = document.querySelectorAll('a');
   for (const a of viewAnchors) {
    const txt = (a.innerText || a.textContent || '').trim().toLowerCase();
    if (txt === 'xem bài viết' || txt === 'view post' || txt === 'xem bài' || txt === 'view') {
     const clean = cleanFacebookPostUrl(a.getAttribute('href') || a.href || '');
     if (clean && isPostUrlMatchingGroup(clean, job.url)) {
      postUrl = clean;
      if (clean.includes('/pending_posts/')) isPending = true;
      break;
     }
    }
   }
   if (postUrl) break;

   // Ưu tiên 4: Kiểm tra bài viết trong feed nhóm
   // CHỈ chấp nhận nếu không phải bài ghim (pinned) / bài gợi ý, và có nội dung bài hoặc tác giả khớp với nhãn vừa xong
   const feedArticles = document.querySelectorAll('div[role="feed"] div[role="article"]');
   for (let i = 0; i < Math.min(feedArticles.length, 3); i++) {
    const art = feedArticles[i];
    const artText = (art.innerText || art.textContent || '').toLowerCase();

    const isPinned = artText.includes('đáng chú ý') || artText.includes('bài viết được ghim') || artText.includes('pinned');
    const isSuggested = artText.includes('gợi ý cho bạn') || artText.includes('suggested for you') || artText.includes('được tài trợ') || artText.includes('sponsored');
    if (isPinned || isSuggested) continue;

    const hasJustNow = /vừa xong|just now|vài giây|a few seconds|1 phút|1 min/i.test(artText);
    const hasTextMatch = textSnippet && artText.includes(textSnippet);
    const hasAuthorMatch = targetAccName && artText.includes(targetAccName);

    if (hasTextMatch || (hasAuthorMatch && hasJustNow)) {
     const artAnchors = art.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="/pending_posts/"]');
     for (const a of artAnchors) {
      const clean = cleanFacebookPostUrl(a.getAttribute('href') || a.href);
      if (clean && isPostUrlMatchingGroup(clean, job.url)) {
       postUrl = clean;
       if (clean.includes('/pending_posts/') || /chờ phê duyệt|chờ duyệt|pending/i.test(artText)) isPending = true;
       break;
      }
     }
     if (postUrl) break;
    }
   }
   if (postUrl) break;

   // Ưu tiên 5: Link bài viết mới xuất hiện mà trước khi bấm Đăng chưa có
   // (BẮT BUỘC phải khớp với nhóm và chứa trong article có nội dung hoặc tác giả khớp)
   const curAnchors = document.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="/pending_posts/"]');
   for (const a of curAnchors) {
    const rawHref = a.getAttribute('href') || a.href || '';
    const clean = cleanFacebookPostUrl(rawHref);
    if (clean && !beforePostUrls.has(clean) && isPostUrlMatchingGroup(clean, job.url)) {
     const parentArt = a.closest('div[role="article"]');
     if (parentArt) {
      const pText = (parentArt.innerText || '').toLowerCase();
      const isPinned = pText.includes('đáng chú ý') || pText.includes('bài viết được ghim') || pText.includes('pinned');
      if (!isPinned && ((textSnippet && pText.includes(textSnippet)) || (targetAccName && pText.includes(targetAccName)))) {
       postUrl = clean;
       if (clean.includes('/pending_posts/')) isPending = true;
       break;
      }
     }
    }
   }
   if (postUrl) break;

   await delay(350);
   alerts = getAlertsText();
   const spamInLoop = detectFacebookSpamRateLimit(dialog);
   if (spamInLoop.isBlocked) {
    return { status: 'blocked', note: spamInLoop.reason, errorCode: spamInLoop.errorCode, rateLimited: true, closeTab: true };
   }
   if (/pending approval|chờ phê duyệt|chờ duyệt|submitted for approval/i.test(alerts)) isPending = true;
   if (SPAM_RATE_LIMIT_RE.test(alerts) || SPAM_ALERT_SOFT_RE.test(alerts)) {
    return { status: 'blocked', note: '🛑 Facebook cảnh báo spam hoặc thao tác nhanh! Đã dừng chiến dịch để bảo vệ tài khoản.', rateLimited: true, closeTab: true };
   }
   if (/couldn.t post|could not post|unable to post|something went wrong|không thể đăng|đã xảy ra lỗi/i.test(alerts)) {
    genericPostErrorAlert = true;
   }
  }

  const finalNetErr = getNetworkCapturedRateLimitError();
  if (finalNetErr?.isBlocked) {
   return { status: 'blocked', note: finalNetErr.reason, errorCode: finalNetErr.errorCode, rateLimited: true, closeTab: true };
  }
  if (genericPostErrorAlert && !postUrl) {
   return { status: 'unknown', note: 'Facebook báo lỗi sau khi gửi. Kiểm tra nhóm trước khi tiếp tục.' };
  }

  // Link dự phòng trực tiếp đến bài viết của người dùng trong nhóm này nếu không lấy được permalink tuyệt đối
  const cleanGroupUrl = (job.url || '').replace(/\/+$/, '');
  const fallbackYourPostsUrl = cleanGroupUrl ? `${cleanGroupUrl}/your_posts/` : '';

  if (isPending) {
   return {
    status: 'pending',
    note: postUrl ? 'Facebook thông báo bài viết đang chờ quản trị viên phê duyệt.' : 'Facebook thông báo bài viết đang chờ duyệt.',
    postUrl: postUrl || fallbackYourPostsUrl
   };
  }

  if (postUrl) {
   return {
    status: 'submitted',
    note: 'Đã đăng bài thành công (Đã lưu link bài viết).',
    postUrl
   };
  }

  if (/post (has been )?(published|shared)|đã đăng bài|bài viết đã được đăng|postingan.*dibagikan|publicación.*compartida|โพสต์.*เรียบร้อย/i.test(alerts)) {
   return {
    status: 'submitted',
    note: 'Facebook thông báo đã gửi bài viết thành công.',
    postUrl: fallbackYourPostsUrl
   };
  }

  return {
   status: 'submitted',
   note: 'Đã bấm Đăng và ô tạo bài đã đóng thành công.',
   postUrl: fallbackYourPostsUrl
  };
  }catch(e){
   const msg=e.message||'';
   if (msg === 'TWO_FACTOR_RESOLVED_NEED_RELOAD') {
    return {
      status: 'queued',
      twoFactorResolved: true,
      note: '⚡ Đã tự động phân tích mã 2FA và đăng nhập thành công. Đang mở lại nhóm để đăng bài...'
    };
   }
   if (msg.startsWith('NEED_NAV_GROUP_URL:')) {
    return {
      status: 'queued',
      needsNavUrl: msg.slice('NEED_NAV_GROUP_URL:'.length),
      note: '↪️ Facebook tự chuyển hướng về Bảng tin, đang điều hướng lại vào đúng nhóm...'
    };
   }
   if (/^Bỏ qua:|^Đã bỏ qua/i.test(msg)) {
    return {status: 'skipped', note: msg};
   }
   const isBlocked = /FACEBOOK_RATE_LIMIT_BLOCKED/i.test(msg) || SPAM_RATE_LIMIT_RE.test(msg) || SPAM_ALERT_SOFT_RE.test(msg);
   return {
    status: isBlocked ? 'blocked' : (clicked ? 'unknown' : 'error'),
    note: isBlocked ? (msg.replace(/^FACEBOOK_RATE_LIMIT_BLOCKED:\s*/, '') || '🛑 Facebook giới hạn đăng bài (Spam Rate Limit). Đã dừng hẳn chiến dịch để bảo vệ tài khoản.') : msg,
    errorCode: networkCapturedPostErrorCode || undefined,
    rateLimited: isBlocked,
    closeTab: isBlocked
   };
  }
 }

  chrome.runtime.onMessage.addListener((m, s, r) => {
    if (m?.type === 'PING_JOB') {
      r({ ok: true, alive: true, running: Boolean(m.token && seenJobs.has(m.token)) });
      return;
    }
    if (m.type !== 'RUN') return;
    if (!m.job?.token) { r({ error: 'Missing job token' }); return; }
    if (seenJobs.has(m.job.token)) { r({ ignored: true }); return; }
    seenJobs.add(m.job.token);

    // Phản hồi xác nhận nhận lệnh ngay lập tức để Chrome không ngắt kết nối (timeout port)
    r({ ok: true, started: true });

    // Tiến hành đăng bài không đồng bộ và gửi kết quả về background qua RESULT
    run(m.job).then(async result => {
      await chrome.runtime.sendMessage({
        type: 'RESULT',
        token: m.job.token,
        accountId: m.job.accountId,
        ...result
      }).catch(() => {});
    }).catch(async e => {
      const msg = e.message || '';
      if (msg === 'TWO_FACTOR_RESOLVED_NEED_RELOAD') {
        await chrome.runtime.sendMessage({
          type: 'RESULT',
          token: m.job.token,
          accountId: m.job.accountId,
          status: 'queued',
          twoFactorResolved: true,
          note: '⚡ Đã tự động phân tích mã 2FA và đăng nhập thành công. Đang mở lại nhóm để đăng bài...'
        }).catch(() => {});
        return;
      }
      if (msg.startsWith('NEED_NAV_GROUP_URL:')) {
        await chrome.runtime.sendMessage({
          type: 'RESULT',
          token: m.job.token,
          accountId: m.job.accountId,
          status: 'queued',
          needsNavUrl: msg.slice('NEED_NAV_GROUP_URL:'.length),
          note: '↪️ Facebook tự chuyển hướng về Bảng tin, đang điều hướng lại vào đúng nhóm...'
        }).catch(() => {});
        return;
      }
      const isBlocked = /FACEBOOK_RATE_LIMIT_BLOCKED/i.test(msg) || SPAM_RATE_LIMIT_RE.test(msg) || SPAM_ALERT_SOFT_RE.test(msg);
      await chrome.runtime.sendMessage({
        type: 'RESULT',
        token: m.job.token,
        accountId: m.job.accountId,
        status: isBlocked ? 'blocked' : 'error',
        note: isBlocked ? (msg.replace(/^FACEBOOK_RATE_LIMIT_BLOCKED:\s*/, '') || '🛑 Facebook giới hạn đăng bài (Spam Rate Limit). Đã dừng hẳn chiến dịch để bảo vệ tài khoản.') : (msg || 'Lỗi xử lý bài viết'),
        errorCode: networkCapturedPostErrorCode || undefined,
        rateLimited: isBlocked,
        closeTab: isBlocked
      }).catch(() => {});
    });
    return true;
  });
})();
