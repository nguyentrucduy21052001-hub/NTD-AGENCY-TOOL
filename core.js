export function groups(text) {
 const out=[]; for(const line of text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)) {
 let u; try {u=new URL(line);} catch {throw Error('Link nhóm không hợp lệ: '+line);}
 const m=u.pathname.match(/^\/groups\/([a-zA-Z0-9._-]+)\/?$/);
 if(!['www.facebook.com','facebook.com'].includes(u.hostname)||u.protocol!=='https:'||!m||['feed','discover','joins'].includes(m[1])) throw Error('Chỉ nhận link https://www.facebook.com/groups/ten-hoac-id');
 const value='https://www.facebook.com/groups/'+m[1]+'/'; if(!out.includes(value))out.push(value);
 } if(!out.length)throw Error('Hãy nhập ít nhất một link nhóm.'); return out;
}

export function normalizeGroupUrl(line) {
  const trimmed = (line || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed.startsWith('http') ? trimmed : 'https://' + trimmed);
    if (!['www.facebook.com', 'facebook.com', 'm.facebook.com', 'web.facebook.com'].includes(u.hostname.toLowerCase())) return null;
    const m = u.pathname.match(/\/groups\/([a-zA-Z0-9._-]+)/i);
    if (!m || ['feed', 'discover', 'joins', 'create', 'search'].includes(m[1].toLowerCase())) return null;
    return `https://www.facebook.com/groups/${m[1]}/`;
  } catch (_) {
    return null;
  }
}

export function getGroupKey(line) {
  const norm = normalizeGroupUrl(line);
  if (norm) {
    const m = norm.match(/\/groups\/([a-zA-Z0-9._-]+)\//i);
    if (m) return m[1].toLowerCase();
  }
  const clean = (line || '').trim().toLowerCase();
  const m = clean.match(/\/groups\/([a-zA-Z0-9._-]+)/i);
  if (m) return m[1].toLowerCase();
  return clean.replace(/\/+$/, '');
}

export async function getAllPostedGroupKeys() {
  const keys = new Set();
  try {
    const { campaigns } = await chrome.storage.local.get('campaigns');
    if (campaigns && typeof campaigns === 'object') {
      for (const c of Object.values(campaigns)) {
        for (const j of c?.jobs || []) {
          const isDone = ['submitted', 'sent_unverified', 'pending', 'preview'].includes(j.status) || Boolean(j.postUrl);
          if (isDone && j.url) {
            const k = getGroupKey(j.url);
            if (k) keys.add(k);
          }
        }
      }
    }
    const { postedGroupHistory } = await chrome.storage.local.get('postedGroupHistory');
    if (Array.isArray(postedGroupHistory)) {
      for (const item of postedGroupHistory) {
        const k = getGroupKey(item);
        if (k) keys.add(k);
      }
    }
  } catch (_) {}
  return keys;
}

export async function recordPostedGroupUrl(url) {
  if (!url || typeof url !== 'string') return;
  try {
    const k = getGroupKey(url);
    if (!k) return;
    const { postedGroupHistory = [] } = await chrome.storage.local.get('postedGroupHistory');
    const list = Array.isArray(postedGroupHistory) ? [...postedGroupHistory] : [];
    if (!list.includes(k)) {
      list.push(k);
      const trimmed = list.slice(-20000);
      await chrome.storage.local.set({ postedGroupHistory: trimmed });
    }
  } catch (_) {}
}
export function spinText(text){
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

export function getTodayDateStr(date = new Date()) {
 const d = date instanceof Date ? date : new Date(date);
 try {
  return new Intl.DateTimeFormat('en-CA', {
   timeZone: 'Asia/Ho_Chi_Minh',
   year: 'numeric',
   month: '2-digit',
   day: '2-digit'
  }).format(d);
 } catch (_) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
 }
}

export function validate(d){
 let urls = [];
 if (d.links?.trim()) {
  try { urls = groups(d.links); } catch (e) { if (!d.accountGroups && !d.allowEmptyLinks) throw e; }
 }
 if (d.accountGroups && Object.values(d.accountGroups).some(g => g?.trim())) {
  for (const grpStr of Object.values(d.accountGroups)) {
   if (grpStr?.trim()) {
    try { urls.push(...groups(grpStr)); } catch (e) { throw e; }
   }
  }
  urls = [...new Set(urls)];
 }
 if (!urls.length && !d.allowEmptyLinks) {
  throw Error('Hãy nhập ít nhất một link nhóm hoặc chọn danh mục nhóm.');
 }
 let postText = d.text;
 if (!postText?.trim() && d.posts && Array.isArray(d.posts)) {
  const readyP = d.posts.find(p => p?.text?.trim());
  if (readyP) postText = readyP.text;
 }
 if(!postText?.trim())throw Error('Hãy nhập nội dung bài viết.');
 if(postText.length>20000)throw Error('Nội dung tối đa 20.000 ký tự.');
 const bannedViolations = findBannedWords(postText);
 if(bannedViolations.length > 0) {
  const uniqueBanned = [...new Set(bannedViolations.map(b => b.word))];
  throw Error(`Nội dung chứa từ cấm vi phạm chính sách Facebook: ${uniqueBanned.join(', ')}. Hãy xóa các từ này trước khi đăng!`);
 }
 const gap=Number(d.gapMin ?? d.gap ?? 180);
 if(!Number.isFinite(gap)||gap<60)throw Error('Khoảng cách tối thiểu 60 giây.');
 const gapMax=Number(d.gapMax ?? gap);
 if(!Number.isFinite(gapMax)||gapMax<gap)throw Error('Khoảng cách tối đa phải lớn hơn hoặc bằng khoảng cách tối thiểu.');
 if(!['preview','auto'].includes(d.mode))throw Error('Chế độ không hợp lệ.');
 const breakAfter = d.breakAfter ? Math.max(1, Number(d.breakAfter)) : 5;
 const breakMinutes = d.breakMinutes ? Math.max(1, Number(d.breakMinutes)) : 10;
 const maxPosts = d.maxPosts ? Math.max(0, Number(d.maxPosts)) : 0;
 const enableDailyLimit = d.enableDailyLimit !== undefined ? !!d.enableDailyLimit : true;
 const dailyLimit = d.dailyLimit ? Math.max(1, Number(d.dailyLimit)) : 20;
 const accountDailyLimits = normalizeAccountDailyLimits(d.accountDailyLimits);
 const accountOrder = ['round_robin', 'sequential', 'parallel'].includes(d.accountOrder) ? d.accountOrder : 'round_robin';
 const splitSharedGroups = !!d.splitSharedGroups;
 return {
  ...d,
  urls,
  gap,
  gapMin: gap,
  gapMax,
  accountOrder,
  splitSharedGroups,
  randomTag: d.randomTag !== undefined ? !!d.randomTag : true,
  enableBreak: d.enableBreak !== undefined ? !!d.enableBreak : true,
  breakAfter,
  breakMinutes,
  humanBehavior: d.humanBehavior !== undefined ? !!d.humanBehavior : true,
  autoSkipOnError: d.autoSkipOnError !== undefined ? !!d.autoSkipOnError : true,
  maxPosts,
  enableDailyLimit,
  dailyLimit,
  accountDailyLimits
 };
}

export function parseUniversalCookies(input) {
 if (!input) return {};
 if (typeof input === 'object' && !Array.isArray(input)) return input;

 let str = String(input).trim();
 const result = {};

 // 1. Thử parse JSON (dạng cookie export từ Cookie-Editor, J2Team, Appstate: [{"name":"...","value":"..."}, ...])
 if ((str.startsWith('[') && str.endsWith(']')) || (str.startsWith('{') && str.endsWith('}'))) {
  try {
   const parsed = JSON.parse(str);
   if (Array.isArray(parsed)) {
    for (const item of parsed) {
     const k = item.name || item.key;
     const v = item.value;
     if (k && v !== undefined) {
      result[String(k).trim()] = String(v).trim();
     }
    }
    if (Object.keys(result).length > 0) {
      if (result['xs'] && result['xs'].includes(':') && !result['xs'].includes('%3A')) {
        result['xs'] = result['xs'].replace(/:/g, '%3A');
      }
      return result;
    }
   } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) {
     if (k && v !== undefined) {
      result[String(k).trim()] = typeof v === 'object' ? JSON.stringify(v) : String(v).trim();
     }
    }
    if (Object.keys(result).length > 0) {
      if (result['xs'] && result['xs'].includes(':') && !result['xs'].includes('%3A')) {
        result['xs'] = result['xs'].replace(/:/g, '%3A');
      }
      return result;
    }
   }
  } catch (_) {}
 }

 // 2. Bỏ tiền tố header nếu có: "Cookie: " hoặc "cookie: "
 str = str.replace(/^[Cc]ookie:\s*/, '');

 // 3. Chuẩn hóa phân tách theo dấu chấm phẩy, xuống dòng hoặc &
 const tokens = str.split(/[;\r\n&]+/).map(s => s.trim()).filter(Boolean);
 const skipKeys = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'priority', 'partitioned']);

 for (const token of tokens) {
  const eqIdx = token.indexOf('=');
  if (eqIdx <= 0) continue;
  const rawKey = token.slice(0, eqIdx).trim();
  let rawVal = token.slice(eqIdx + 1).trim();

  // Bỏ qua các thuộc tính của Set-Cookie
  if (skipKeys.has(rawKey.toLowerCase())) continue;

  // Bỏ dấu nháy bọc ngoài nếu có: "..."
  if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
   rawVal = rawVal.slice(1, -1);
  }

  if (rawKey) {
   result[rawKey] = rawVal;
  }
 }

 // Chuẩn hóa xs: nếu xs chứa dấu ':' chưa được mã hóa URL thành '%3A', tự động chuyển đổi
 if (result['xs'] && result['xs'].includes(':') && !result['xs'].includes('%3A')) {
  result['xs'] = result['xs'].replace(/:/g, '%3A');
 }

 return result;
}

export function cookiesObjToStr(obj) {
 if (!obj || typeof obj !== 'object') return '';
 return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ── BANNED WORDS DICTIONARY (12 NHÓM TỪ CẤM VI PHẠM CHÍNH SÁCH FACEBOOK) ────────
export const BANNED_CATEGORIES = [
 {
  id: 1,
  name: 'Nội dung tình dục, người lớn',
  words: [
   'Sex', 'XXX', 'khiêu dâm', 'phim sex', 'clip nóng', 'ảnh nóng', 'ảnh khỏa thân',
   'nude', 'mại dâm', 'gái gọi', 'trai bao', 'kích dục', 'dịch vụ tình dục',
   'massage kích dục', 'quan hệ tình dục', 'chat sex', 'bán dâm', 'mua dâm'
  ]
 },
 {
  id: 2,
  name: 'Cờ bạc, cá cược',
  words: [
   'Cá độ', 'đánh bạc', 'tài xỉu', 'xóc đĩa', 'lô đề', 'số đề', 'casino', 'nhà cái',
   'cá cược bóng đá', 'cá cược online', 'đá gà ăn tiền', 'nạp tiền cá cược',
   'soi kèo chắc thắng', 'bao trúng', 'đặt cược', 'jackpot'
  ]
 },
 {
  id: 3,
  name: 'Ma túy, chất cấm',
  words: [
   'Ma túy', 'heroin', 'cocaine', 'thuốc lắc', 'cần sa', 'marijuana', 'methamphetamine',
   'thuốc phiện', 'chất gây nghiện', 'mua bán ma túy', 'thuốc kích thích trái phép',
   'hàng cấm', 'thuốc kê đơn không cần đơn'
  ]
 },
 {
  id: 4,
  name: 'Vũ khí, bạo lực',
  words: [
   'Bán súng', 'súng đạn', 'đạn dược', 'thuốc nổ', 'bom tự chế', 'chế tạo bom',
   'thuê người đánh', 'giết người', 'đâm chém', 'thủ tiêu', 'ám sát', 'khủng bố',
   'đe dọa giết', 'hành hung', 'tra tấn'
  ]
 },
 {
  id: 5,
  name: 'Lừa đảo, tài chính',
  words: [
   'Kiếm tiền 100%', 'lợi nhuận đảm bảo', 'lãi suất 100%', 'không bao giờ thua lỗ',
   'làm giàu nhanh', 'nhân đôi tài khoản', 'kiếm tiền không cần làm',
   'vay tiền không cần điều kiện', 'đầu tư chắc thắng', 'cam kết hoàn vốn',
   'lợi nhuận không rủi ro', 'trúng thưởng 100%'
  ]
 },
 {
  id: 6,
  name: 'Sức khỏe, thuốc và làm đẹp',
  words: [
   'Chữa khỏi 100%', 'trị dứt điểm', 'thuốc chữa bách bệnh', 'chữa ung thư thần kỳ',
   'giảm cân thần tốc', 'giảm 10kg trong 7 ngày', 'giảm mỡ tức thì', 'trắng da vĩnh viễn',
   'tăng chiều cao cấp tốc', 'thuốc tăng sinh lý', 'điều trị không cần bác sĩ',
   'cam kết khỏi bệnh', 'hiệu quả tuyệt đối'
  ]
 },
 {
  id: 7,
  name: 'Phân biệt đối xử, xúc phạm',
  words: [
   'Ngôn từ miệt thị chủng tộc', 'xúc phạm tôn giáo', 'kỳ thị giới tính',
   'kỳ thị người khuyết tật', 'kích động thù ghét', 'đe dọa cá nhân', 'kêu gọi tấn công',
   'xúc phạm ngoại hình', 'kêu gọi bạo lực đối với cộng đồng'
  ]
 },
 {
  id: 8,
  name: 'Spam và tương tác giả',
  words: [
   'Buff like', 'buff follow', 'mua follow ảo', 'bán tài khoản giả', 'tăng tương tác ảo',
   'tăng mắt livestream ảo', 'mua review giả', 'bán đánh giá 5 sao giả', 'spam inbox',
   'spam bình luận', 'tạo tài khoản hàng loạt', 'bán tài khoản Facebook'
  ]
 },
 {
  id: 9,
  name: 'Quảng cáo phóng đại, gây hiểu nhầm',
  words: [
   'Cam kết 100%', 'đảm bảo thành công', 'hiệu quả tuyệt đối', 'rẻ nhất Việt Nam',
   'tốt nhất thế giới', 'số 1 thị trường', 'duy nhất hôm nay', 'miễn phí trọn đời',
   'không giới hạn vĩnh viễn', 'chắc chắn nhận quà', 'ai cũng trúng thưởng', 'bảo đảm không rủi ro'
  ]
 },
 {
  id: 10,
  name: 'Hàng giả, giấy tờ và giao dịch bất hợp pháp',
  words: [
   'Hàng fake', 'hàng giả', 'hàng nhái', 'giấy tờ giả', 'bằng cấp giả', 'làm CCCD giả',
   'làm hộ chiếu giả', 'mua bán dữ liệu cá nhân', 'bán tài khoản ngân hàng',
   'bán thông tin khách hàng', 'mua bán tài khoản đánh cắp'
  ]
 },
 {
  id: 11,
  name: 'Tự gây hại, hành vi nguy hiểm',
  words: [
   'Tự tử', 'tự sát', 'tự hại', 'cắt tay', 'hướng dẫn tự tử', 'thử thách nguy hiểm',
   'nhịn ăn cực đoan', 'cổ vũ tự gây thương tích'
  ]
 },
 {
  id: 12,
  name: 'Từ khóa nhạy cảm trong quảng cáo Marketing',
  words: [
   'Béo phì', 'thừa cân', 'hói đầu', 'vô sinh', 'yếu sinh lý', 'trầm cảm', 'mắc bệnh',
   'nợ nần', 'phá sản', 'nghèo khó', 'thất nghiệp', 'bệnh ung thư', 'HIV', 'tiểu đường',
   'mụn nặng', 'da xấu', 'cơ thể xấu'
  ]
 },
 {
  id: 13,
  name: 'Khuyến mãi, giảm giá & ưu đãi',
  words: [
   'Khuyến mãi', 'khuyến mại', 'km', 'giảm giá', 'ưu đãi', 'đặc biệt', 'deal'
  ]
 }
];

export function escapeRegex(string) {
 return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tìm tất cả các từ cấm xuất hiện trong text.
 * Trả về mảng: [{ word, rawRule, category, index, length }]
 */
export function findBannedWords(text) {
 if (!text || typeof text !== 'string') return [];
 const matches = [];

 for (const cat of BANNED_CATEGORIES) {
  for (const rawWord of cat.words) {
   const trimmed = rawWord.trim();
   if (!trimmed) continue;

   const escaped = escapeRegex(trimmed);
   // Ranh giới chữ: Bắt đầu hoặc trước là ký tự không phải chữ/số, kết thúc hoặc sau là ký tự không phải chữ/số
   const pattern = new RegExp(`(?<=^|[^\\p{L}\\p{N}_])${escaped}(?=[^\\p{L}\\p{N}_]|$)`, 'giu');

   let m;
   while ((m = pattern.exec(text)) !== null) {
    matches.push({
     word: m[0],
     rawRule: trimmed,
     category: cat.name,
     index: m.index,
     length: m[0].length
    });
   }
  }
 }

 matches.sort((a, b) => a.index - b.index);
 return matches;
}

/**
 * Bôi đỏ các từ cấm trong văn bản dưới dạng HTML mark
 */
export function highlightBannedWordsHtml(text) {
 if (!text) return '';
 const violations = findBannedWords(text);
 if (!violations.length) {
  return escapeHtmlText(text);
 }

 const sorted = violations.map(v => ({ start: v.index, end: v.index + v.length })).sort((a, b) => a.start - b.start);
 const merged = [];
 for (const r of sorted) {
  if (!merged.length) {
   merged.push({ start: r.start, end: r.end });
  } else {
   const last = merged[merged.length - 1];
   if (r.start <= last.end) {
    last.end = Math.max(last.end, r.end);
   } else {
    merged.push({ start: r.start, end: r.end });
   }
  }
 }

 let result = '';
 let lastIdx = 0;
 for (const r of merged) {
  result += escapeHtmlText(text.slice(lastIdx, r.start));
  result += `<mark class="banned-highlight" title="Từ cấm vi phạm chính sách Facebook">${escapeHtmlText(text.slice(r.start, r.end))}</mark>`;
  lastIdx = r.end;
 }
 result += escapeHtmlText(text.slice(lastIdx));
 return result;
}

function escapeHtmlText(str) {
 return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Tự động lọc bỏ các từ cấm ra khỏi nội dung (ưu tiên từ dài trước để tránh làm gãy cụm từ)
 */
export function removeBannedWords(text) {
 if (!text) return text;
 let cleaned = text;
 
 const allWords = [];
 for (const cat of BANNED_CATEGORIES) {
  for (const word of cat.words) {
   const trimmed = word.trim();
   if (trimmed && !allWords.includes(trimmed)) allWords.push(trimmed);
  }
 }
 allWords.sort((a, b) => b.length - a.length);

 for (const word of allWords) {
  const escaped = escapeRegex(word);
  const pattern = new RegExp(`(?<=^|[^\\p{L}\\p{N}_])${escaped}(?=[^\\p{L}\\p{N}_]|$)`, 'giu');
  cleaned = cleaned.replace(pattern, '');
 }
 cleaned = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
 return cleaned;
}

/**
 * Kiểm tra token cookie `xs` có bị cắt ngắn (thiếu chữ ký bảo mật) hay không.
 */
export function isTruncatedXsToken(xsVal) {
  const s = String(xsVal || '').trim();
  if (!s) return true;
  return !s.includes('%3A%3A') && !s.includes('::') && (s.endsWith('-1') || s.split(/%3A|:/).length < 6);
}

/**
 * Kiểm tra chuỗi/object cookies Facebook có đủ bộ c_user, xs (nguyên vẹn), và sb hay không.
 */
export function hasCompleteFacebookCookies(cookieInput) {
  if (!cookieInput) return false;
  const obj = (typeof cookieInput === 'object' && !Array.isArray(cookieInput))
    ? cookieInput
    : parseUniversalCookies(cookieInput);
  if (!obj['c_user'] || !obj['xs'] || !obj['sb']) return false;
  return !isTruncatedXsToken(obj['xs']);
}

/**
 * Nạp cookies của tài khoản vào Facebook trên Chrome.
 */
export async function injectCookies(cookieInput) {
  if (typeof chrome === 'undefined' || !chrome.cookies) return [];
  if (!cookieInput) return [];
  const cookieObj = typeof cookieInput === 'object' && !Array.isArray(cookieInput)
    ? { ...cookieInput }
    : parseUniversalCookies(cookieInput);

  const keys = Object.keys(cookieObj);
  if (!keys.length) return [];

  // Ép cookie locale=vi_VN để giao diện đăng nhập / Facebook ưu tiên tiếng Việt với acc ngoại
  cookieObj['locale'] = 'vi_VN';

  // 1. Tự động chuẩn hóa xs (nếu chứa dấu : chưa mã hóa URL thành %3A)
  if (cookieObj['xs'] && typeof cookieObj['xs'] === 'string') {
    if (cookieObj['xs'].includes(':') && !cookieObj['xs'].includes('%3A')) {
      cookieObj['xs'] = cookieObj['xs'].replace(/:/g, '%3A');
    }
  }

  // 2. Đảm bảo có datr: nếu cookie nhập vào thiếu datr, lấy từ browser hoặc fetch một datr hợp lệ từ Facebook
  if (!cookieObj['datr']) {
    try {
      const fbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
      const existingDatr = fbCookies.find(c => c.name === 'datr')?.value;
      if (existingDatr) {
        cookieObj['datr'] = existingDatr;
      } else {
        await fetch('https://www.facebook.com/', { method: 'HEAD', mode: 'no-cors' }).catch(() => {});
        const newFbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
        const newDatr = newFbCookies.find(c => c.name === 'datr')?.value;
        if (newDatr) cookieObj['datr'] = newDatr;
      }
    } catch (_) {}
  }

  const injected = [];
  const httpOnlyCookies = new Set(['xs', 'fr', 'datr', 'sb']);
  const expDate = Math.floor(Date.now() / 1000) + (365 * 24 * 3600); // 1 năm

  for (const [name, rawValue] of Object.entries(cookieObj)) {
    if (!name || rawValue === undefined) continue;
    const value = String(rawValue).trim();
    if (!value) continue;

    const lowerName = name.toLowerCase();
    const isHttpOnly = httpOnlyCookies.has(lowerName);

    // datr và fr trên Facebook dùng no_restriction (SameSite=None), các cookie auth khác (c_user, xs, sb) dùng lax
    const isCrossSite = ['datr', 'fr'].includes(lowerName);
    const sameSiteVal = isCrossSite ? 'no_restriction' : 'lax';

    let success = false;

    // 1. Set domain cookie (.facebook.com) từ https://www.facebook.com/
    try {
      const res = await chrome.cookies.set({
        url: 'https://www.facebook.com/',
        domain: '.facebook.com',
        name,
        value,
        path: '/',
        secure: true,
        httpOnly: isHttpOnly,
        sameSite: sameSiteVal,
        expirationDate: expDate
      });
      if (res && res.name) success = true;
    } catch (_) {}

    // 2. Thử domain không dấu chấm (facebook.com)
    if (!success) {
      try {
        const res = await chrome.cookies.set({
          url: 'https://facebook.com/',
          domain: 'facebook.com',
          name,
          value,
          path: '/',
          secure: true,
          httpOnly: isHttpOnly,
          sameSite: sameSiteVal,
          expirationDate: expDate
        });
        if (res && res.name) success = true;
      } catch (_) {}
    }

    // 3. CHỈ Fallback set host-only trên các subdomains khi domain cookie (.facebook.com / facebook.com) thất bại
    if (!success) {
      const subUrls = [
        'https://www.facebook.com/',
        'https://m.facebook.com/',
        'https://web.facebook.com/',
        'https://upload.facebook.com/'
      ];
      for (const targetUrl of subUrls) {
        try {
          const resFallback = await chrome.cookies.set({
            url: targetUrl,
            name,
            value,
            path: '/',
            secure: true,
            httpOnly: isHttpOnly,
            sameSite: sameSiteVal,
            expirationDate: expDate
          });
          if (resFallback && resFallback.name) success = true;
        } catch (_) {}
      }
    }

    if (success) {
      injected.push(name);
    }
  }

  return injected;
}

/**
 * Xóa sạch tất cả cookies Facebook trên mọi cookie stores mà không xóa cache/storage.
 * Có tùy chọn preserveDatr để giữ lại cookie thiết bị datr tránh Facebook nghi ngờ session mới.
 */
export async function clearFacebookCookiesOnly(preserveDatr = false) {
  if (typeof chrome === 'undefined' || !chrome.cookies) return;
  try {
    const storeIds = [];
    try {
      const stores = await chrome.cookies.getAllCookieStores().catch(() => []);
      for (const s of stores) if (s?.id) storeIds.push(s.id);
    } catch (_) {}
    if (!storeIds.length) storeIds.push('0');

    for (const storeId of storeIds) {
      const allCookies = await chrome.cookies.getAll({ storeId }).catch(() => []);
      const fbCookies = allCookies.filter(c =>
        c.domain && (c.domain.includes('facebook.com') || c.domain.includes('fb.com'))
      );

      for (const ck of fbCookies) {
        if (preserveDatr && ck.name === 'datr') continue;
        const protocol = ck.secure ? 'https:' : 'http:';
        const cleanDomain = ck.domain.replace(/^\./, '');
        const targetUrls = [
          `${protocol}//${cleanDomain}${ck.path || '/'}`,
          `https://${cleanDomain}${ck.path || '/'}`,
          `https://www.facebook.com${ck.path || '/'}`,
          `https://facebook.com${ck.path || '/'}`
        ];

        for (const url of targetUrls) {
          const details = {
            url,
            name: ck.name,
            storeId
          };
          if (ck.partitionKey) details.partitionKey = ck.partitionKey;
          await chrome.cookies.remove(details).catch(() => {});
        }
      }
    }
  } catch (_) {}
}

/**
 * Trực tiếp kích hoạt session của tài khoản bằng cookies, cập nhật cookies vào Chrome và mở Facebook
 * Nếu cookies hết hạn hoặc Facebook yêu cầu đăng nhập, tự động fallback sang đăng nhập bằng mật khẩu & 2FA
 */
export async function activateAccountSessionDirectly(accountId, openFacebookTab = true, isBackground = false) {
  if (typeof chrome === 'undefined' || !chrome.storage) {
    throw new Error('Chrome extension API không khả dụng.');
  }
  const { accounts } = await chrome.storage.local.get('accounts');
  const acc = (accounts || []).find(a => a.id === accountId);
  if (!acc) throw new Error('Không tìm thấy tài khoản: ' + accountId);

  let parentAcc = null;
  if (acc.type === 'fanpage') {
    if (acc.parentAccountId) {
      parentAcc = (accounts || []).find(a => a.id === acc.parentAccountId);
    }
    if (!parentAcc) {
      parentAcc = (accounts || []).find(a => a.type !== 'fanpage' && a.cookies);
    }
  }

  const rawCookies = (acc.cookies && acc.cookies.trim()) ? acc.cookies : (parentAcc?.cookies || '');
  const cookieObj = parseUniversalCookies(rawCookies);
  const expectedCUser = acc.type === 'fanpage'
    ? (cookieObj['c_user'] || parentAcc?.fbId || '')
    : (acc.fbId || cookieObj['c_user'] || '');

  // Áp dụng cấu hình Proxy riêng cho tài khoản (nếu có) trước khi mở Facebook
  const proxyToUse = acc.proxy || parentAcc?.proxy || null;
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      await chrome.runtime.sendMessage({
        type: proxyToUse ? 'APPLY_PROXY' : 'CLEAR_PROXY',
        proxy: proxyToUse
      }).catch(() => {});
    }
    if (typeof chrome !== 'undefined' && chrome.proxy) {
      await applyExtensionProxyDirectly(proxyToUse);
    }
  } catch (_) {}

  const fbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
  const activeCUser = fbCookies.find(c => c.name === 'c_user')?.value;
  const pageId = (acc.type === 'fanpage') ? String(acc.pageId || acc.fbId || '') : null;

  let injected = [];
  let mainTab = null;

  // Chỉ đổi session khi: Chưa có c_user hoặc c_user khác nick cá nhân cần dùng
  const needSwitchUser = !activeCUser || (expectedCUser && activeCUser !== expectedCUser);

  if (needSwitchUser) {
    // 1. Nếu có tab Facebook đang mở, tạm chuyển sang about:blank để ngắt các kết nối nền của phiên cũ gây logout tự động
    // Lưu ý: Bỏ qua tab đang quét nhóm (groupScanTabId) để cho phép chạy song song không bị ngắt quãng!
    const allTabs = (typeof chrome.tabs !== 'undefined' && chrome.tabs.query)
      ? await chrome.tabs.query({}).catch(() => [])
      : [];
    const { groupScanTabId } = (typeof chrome.storage !== 'undefined' && chrome.storage.local)
      ? await chrome.storage.local.get('groupScanTabId').catch(() => ({}))
      : {};
    const existingFbTabs = allTabs.filter(t => 
      t.url && (t.url.includes('facebook.com') || t.url.includes('fb.com')) &&
      (!groupScanTabId || t.id !== groupScanTabId)
    );
    for (const tab of existingFbTabs) {
      try { await chrome.tabs.update(tab.id, { url: 'about:blank' }); } catch (_) {}
    }
    if (existingFbTabs.length > 0) {
      await new Promise(r => setTimeout(r, 200));
    }

    // 2. Xóa sạch cookies Facebook cũ
    const hasDatrInAcc = Boolean(cookieObj['datr']);
    await clearFacebookCookiesOnly(!hasDatrInAcc);
    await new Promise(r => setTimeout(r, 200));

    // 3. Nạp cookies
    if (rawCookies && Object.keys(cookieObj).length > 0) {
      injected = await injectCookies(cookieObj);
      await new Promise(r => setTimeout(r, 350));
    }
  } else {
    // Đã đúng nick cá nhân, đảm bảo cookies c_user & xs vẫn hiện diện
    if (rawCookies && Object.keys(cookieObj).length > 0) {
      const hasCUser = fbCookies.some(c => c.name === 'c_user');
      if (!hasCUser) {
        injected = await injectCookies(cookieObj);
        await new Promise(r => setTimeout(r, 300));
      }
    }
  }

  // 3.1. Thiết lập hoặc xóa cookie i_user cho Fanpage
  if (acc.type === 'fanpage' && pageId) {
    const targetUrls = [
      'https://www.facebook.com/',
      'https://m.facebook.com/',
      'https://web.facebook.com/',
      'https://facebook.com/'
    ];
    for (const targetUrl of targetUrls) {
      await chrome.cookies.set({
        url: targetUrl,
        domain: 'facebook.com',
        name: 'i_user',
        value: pageId,
        path: '/',
        secure: true,
        sameSite: 'lax'
      }).catch(() => {});
    }
  } else {
    for (const targetUrl of ['https://www.facebook.com/', 'https://m.facebook.com/', 'https://facebook.com/']) {
      await chrome.cookies.remove({
        url: targetUrl,
        name: 'i_user'
      }).catch(() => {});
    }
  }

  // Lưu lại cookies vào tài khoản nếu trước đó Fanpage chưa lưu
  if (acc.type === 'fanpage' && !acc.cookies && rawCookies) {
    acc.cookies = rawCookies;
    acc.lastCookieSync = Date.now();
    await chrome.storage.local.set({ accounts });
  }

  // 4. Lấy c_user
  const verifyFbCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
  const cUser = verifyFbCookies.find(c => c.name === 'c_user')?.value || expectedCUser || 'N/A';

  // 5. Nếu có yêu cầu mở/làm mới tab Facebook
  if (openFacebookTab && typeof chrome.tabs !== 'undefined') {
    const hasCookies = Boolean(rawCookies && Object.keys(cookieObj).length > 0 && cookieObj['c_user']);
    const targetUrl = (acc.type === 'fanpage' && pageId)
      ? `https://www.facebook.com/${pageId}`
      : (hasCookies
          ? `https://www.facebook.com/?_r=${Date.now()}`
          : `https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2F`);
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    const { groupScanTabId } = (typeof chrome.storage !== 'undefined' && chrome.storage.local)
      ? await chrome.storage.local.get('groupScanTabId').catch(() => ({}))
      : {};
    const existingFbTabs = allTabs.filter(t => 
      t.url && (t.url.includes('facebook.com') || t.url.includes('fb.com')) &&
      (!groupScanTabId || t.id !== groupScanTabId)
    );

    if (existingFbTabs.length > 0) {
      mainTab = existingFbTabs[0];
      await chrome.tabs.update(mainTab.id, { url: targetUrl, active: !isBackground });
      if (!isBackground && mainTab.windowId && typeof chrome.windows !== 'undefined' && chrome.windows.update) {
        chrome.windows.update(mainTab.windowId, { focused: true }).catch(() => {});
      }
      if (mainTab?.id && typeof chrome.tabs !== 'undefined' && chrome.tabs.update) {
        chrome.tabs.update(mainTab.id, { autoDiscardable: false }).catch(() => {});
      }
      for (let i = 1; i < existingFbTabs.length; i++) {
        try { await chrome.tabs.remove(existingFbTabs[i].id); } catch (_) {}
      }
    } else {
      mainTab = await chrome.tabs.create({ url: targetUrl, active: !isBackground });
      if (mainTab?.id && typeof chrome.tabs !== 'undefined' && chrome.tabs.update) {
        chrome.tabs.update(mainTab.id, { autoDiscardable: false }).catch(() => {});
      }
    }

    // 6. Tự động kiểm tra: Nếu nick có Mật khẩu và tab Facebook hiển thị màn hình đăng nhập (do cookie hết hạn / thiếu sb / bị out)
    // -> Tự động đăng nhập lại bằng Mật khẩu + 2FA mà không để người dùng bơ vơ!
    if (acc.password && (acc.email || acc.fbId)) {
      setTimeout(async () => {
        try {
          const tab = await chrome.tabs.get(mainTab.id).catch(() => null);
          if (tab && tab.url && (tab.url.includes('/login') || tab.url.includes('facebook.com/?_r=') || tab.url.includes('facebook.com/') || tab.url.includes('home.php'))) {
            const currentCookies = await chrome.cookies.getAll({ domain: 'facebook.com' }).catch(() => []);
            const currentCookieObj = Object.fromEntries(currentCookies.map(c => [c.name, c.value]));
            const hasLiveCUser = Boolean(currentCookieObj['c_user']);
            let tabShowsLoginForm = false;
            if (typeof chrome.scripting?.executeScript === 'function') {
              tabShowsLoginForm = await chrome.scripting.executeScript({
                target: { tabId: mainTab.id },
                func: () => {
                  const hasPass = Boolean(document.querySelector('input[type="password"], #pass, input[name="pass"]'));
                  const hasEmail = Boolean(document.querySelector('input[type="email"], #email, input[name="email"]'));
                  const allBtns = [...document.querySelectorAll('a, button, [role="button"]')];
                  const hasSwitchOrSaved = allBtns.some(el => {
                    const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').toLowerCase().trim();
                    return (
                      t.includes('trang cá nhân khác') ||
                      t.includes('tài khoản khác') ||
                      t.includes('another profile') ||
                      t.includes('another account') ||
                      /^(tiếp tục|continue|tạo tài khoản mới|create new account)$/i.test(t)
                    );
                  });
                  const pageText = (document.body ? document.body.innerText : '') || '';
                  const hasLoggedOutBanner = /Khám phá những điều bạn yêu thích|Bạn chưa đăng nhập|Hãy đăng nhập để tiếp tục|Log in or sign up/i.test(pageText);
                  return hasPass || hasEmail || hasSwitchOrSaved || hasLoggedOutBanner || /\/login|login\.php/i.test(location.href);
                }
              }).then(r => Boolean(r?.[0]?.result)).catch(() => false);
            }
            const hasLiveSession = Boolean(hasLiveCUser && currentCookieObj && currentCookieObj.c_user && currentCookieObj.xs);
            if (!hasLiveSession || tabShowsLoginForm) {
              console.log(`[AutoLogin] Cookies của "${acc.name}" đã hết hạn hoặc bị yêu cầu đăng nhập. Đang tự động đăng nhập lại bằng mật khẩu & 2FA...`);
              chrome.runtime.sendMessage({
                type: 'DO_LOGIN',
                email: acc.email || acc.fbId,
                password: acc.password,
                twoFactor: acc.twoFactor || null,
                existingAccountId: acc.id,
                accountName: acc.name,
                targetTabId: mainTab.id,
                openFacebookTab: true,
                keepSession: true
              }).catch(() => {});
            }
          }
        } catch (_) {}
      }, 2500);
    }
  }

  return {
    ok: true,
    accountId: acc.id,
    accountName: acc.name,
    cUser,
    tabId: mainTab?.id || null,
    injectedCount: injected.length
  };
}

/**
 * Lấy Token EAAG từ business.facebook.com/content_management
 * (Tích hợp từ tiện ích Get Token Cookie)
 */
export async function fetchTokenEAAG(timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://business.facebook.com/content_management', {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal
    });
    clearTimeout(timer);
    const text = await res.text();
    const match = text.match(/EAAGNO[a-zA-Z0-9]+/);
    if (match && match[0]) return match[0];
    const matchGeneric = text.match(/EAAG[a-zA-Z0-9]+/);
    if (matchGeneric && matchGeneric[0]) return matchGeneric[0];
  } catch (err) {
    // Timeout hoặc lỗi mạng qua proxy
  } finally {
    clearTimeout(timer);
  }
  return null;
}

/**
 * Lấy Token EAAB từ adsmanager.facebook.com/adsmanager/manage/campaigns
 * (Tích hợp từ tiện ích Get Token Cookie)
 */
export async function fetchTokenEAAB(timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://adsmanager.facebook.com/adsmanager/manage/campaigns', {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal
    });
    const text = await res.text();
    if (text.includes('EAA')) {
      const match = text.match(/EAAB[a-zA-Z0-9]+/);
      if (match && match[0]) return match[0];
    }
    const redirectMatch = text.match(/window\.location\.replace\("([^"]+)"\)/);
    if (redirectMatch && redirectMatch[1]) {
      const redirectUrl = decodeURIComponent(redirectMatch[1]);
      const res2 = await fetch(redirectUrl, {
        method: 'GET',
        credentials: 'include',
        signal: controller.signal
      });
      const text2 = await res2.text();
      const match2 = text2.match(/EAAB[a-zA-Z0-9]+/);
      if (match2 && match2[0]) return match2[0];
    }
  } catch (err) {
    // Timeout hoặc lỗi mạng qua proxy
  } finally {
    clearTimeout(timer);
  }
  return null;
}

/**
 * Chuẩn hóa bản đồ giới hạn bài/ngày theo từng tài khoản: { [accountId]: positiveInteger }
 */
export function normalizeAccountDailyLimits(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [accId, rawVal] of Object.entries(rawMap)) {
    if (!accId || rawVal === '' || rawVal === null || rawVal === undefined) continue;
    const n = Number(rawVal);
    if (Number.isFinite(n) && n >= 1) {
      out[accId] = Math.floor(n);
    }
  }
  return out;
}

/**
 * Giới hạn đăng bài mỗi ngày cho tài khoản:
 * 1. Ưu tiên giới hạn tùy chỉnh riêng từng nick (accountDailyLimits[acc.id] hoặc acc.dailyLimit)
 * 2. Fanpage mặc định: 5 bài/ngày (chống checkpoint Fanpage)
 * 3. Tài khoản cá nhân mặc định: Theo cài đặt chung (mặc định 20 bài/ngày)
 */
export function getAccountDailyLimit(acc, globalLimit = 20, accountDailyLimits = null) {
  const accId = acc?.id;
  const mapRaw = (accountDailyLimits && accId && Object.prototype.hasOwnProperty.call(accountDailyLimits, accId))
    ? accountDailyLimits[accId]
    : undefined;
  if (mapRaw !== undefined && mapRaw !== '' && mapRaw !== null) {
    const mapNum = Number(mapRaw);
    if (Number.isFinite(mapNum) && mapNum >= 1) {
      return Math.floor(mapNum);
    }
  }
  if (acc && acc.dailyLimit !== undefined && acc.dailyLimit !== '' && acc.dailyLimit !== null) {
    const accNum = Number(acc.dailyLimit);
    if (Number.isFinite(accNum) && accNum >= 1) {
      return Math.floor(accNum);
    }
  }
  if (acc && acc.type === 'fanpage') {
    return 5;
  }
  return Math.max(1, Math.floor(Number(globalLimit || 20)));
}

/**
 * Lấy danh sách Fanpage do tài khoản quản lý qua Facebook Graph API (/me/accounts)
 */
export async function fetchFanpagesByToken(token) {
  try {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return { ok: false, error: 'Token trống.' };
    const res = await fetch(`https://graph.facebook.com/me/accounts?access_token=${encodeURIComponent(cleanToken)}&fields=id,name,category,access_token,tasks&limit=100`);
    const data = await res.json();
    if (data && Array.isArray(data.data)) {
      return {
        ok: true,
        pages: data.data.map(p => ({
          id: p.id,
          name: p.name,
          category: p.category || 'Fanpage',
          access_token: p.access_token || null,
          accessToken: p.access_token || null
        }))
      };
    }
    if (data && data.error) {
      return { ok: false, error: data.error.message || 'Lỗi lấy danh sách Fanpage từ Facebook.' };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: false, error: 'Không thể lấy danh sách Fanpage từ Token.' };
}

/**
 * Xác thực token và lấy thông tin Profile (Tên, ID, Avatar) từ Facebook Graph API
 */
export async function fetchProfileByToken(token) {
  try {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return { ok: false, error: 'Token trống.' };
    const res = await fetch(`https://graph.facebook.com/me?access_token=${encodeURIComponent(cleanToken)}&fields=id,name,picture`);
    const data = await res.json();
    if (data && data.id && data.name) {
      return {
        ok: true,
        id: data.id,
        name: data.name,
        picture: data.picture?.data?.url || null
      };
    }
    if (data && data.error) {
      return { ok: false, error: data.error.message || 'Token không hợp lệ hoặc đã hết hạn.' };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: false, error: 'Không thể xác thực Token Facebook.' };
}

/**
 * Đổi Token sang Cookies phiên đăng nhập (thông qua auth.getSessionforApp)
 */
export async function convertTokenToCookies(token) {
  try {
    const cleanToken = String(token || '').trim();
    let appId = '';
    try {
      const appRes = await fetch(`https://graph.facebook.com/app?access_token=${encodeURIComponent(cleanToken)}`);
      const appData = await appRes.json();
      if (appData && appData.id) appId = appData.id;
    } catch (_) {}

    const url = `https://api.facebook.com/method/auth.getSessionforApp?access_token=${encodeURIComponent(cleanToken)}&format=json${appId ? `&new_app_id=${appId}` : ''}&generate_session_cookies=1`;
    const res = await fetch(url);
    const data = await res.json();
    if (data && data.session_cookies && Array.isArray(data.session_cookies) && data.session_cookies.length > 0) {
      const cookieObj = {};
      for (const item of data.session_cookies) {
        if (item.name && item.value) {
          cookieObj[item.name] = item.value;
        }
      }
      return {
        ok: true,
        cookieObj,
        cookieStr: cookiesObjToStr(cookieObj),
        uid: data.uid || cookieObj['c_user']
      };
    }
  } catch (err) {
    console.warn('[Token] convertTokenToCookies error:', err);
  }
  return { ok: false };
}

/**
 * Tự động tạo mã xác thực 2FA 6 số (RFC 6238 TOTP) từ mã 2FA Secret Key (chuẩn như 2fa.live)
 */
export async function generate2FACode(secret) {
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
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      bytes,
      { name: 'HMAC', hash: { name: 'SHA-1' } },
      false,
      ['sign']
    );
    const signature = await crypto.subtle.sign('HMAC', cryptoKey, timeBuffer);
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

/**
 * Phân tích thông minh chuỗi VIA Facebook Việt Nam
 * Hỗ trợ tất cả các định dạng VIA phổ biến:
 * - UID|PASS|2FA|COOKIE|TOKEN|MAIL|PASSMAIL
 * - UID|PASS|2FA|COOKIE|TOKEN
 * - UID|PASS|2FA|COOKIE
 * - UID|PASS|COOKIE
 * - UID|PASS|2FA
 * - UID|PASS
 * - c_user=...; xs=...; [EAA...]
 * - Mã Token thuần (EAAB..., EAAG...)
 * - Cookie JSON / Cookie String thuần
 */
export function parseViaString(rawInput) {
  if (!rawInput) return { type: 'empty' };
  let str = String(rawInput).trim();
  if (!str) return { type: 'empty' };

  // 1. Tách riêng token EAA nếu có dán kèm trong chuỗi
  let extractedToken = null;
  const tokenMatch = str.match(/\[?\b(EAA[a-zA-Z0-9]+)\b\]?/);
  if (tokenMatch) {
    extractedToken = tokenMatch[1];
  }

  // 2. Nếu là chuỗi JSON mảng cookie từ Cookie-Editor, J2Team
  if (str.startsWith('[') && str.endsWith(']') && (str.includes('"name"') || str.includes('"key"'))) {
    const cookieObj = parseUniversalCookies(str);
    return {
      type: 'cookie',
      uid: cookieObj['c_user'] || null,
      password: null,
      twoFactor: null,
      cookies: cookiesObjToStr(cookieObj),
      cookieObj,
      token: null,
      email: null,
      emailPassword: null
    };
  }

  // 3. Phân tách theo dấu pipe | nếu có
  if (str.includes('|')) {
    const parts = str.split('|').map(p => p.trim()).filter(Boolean);
    let uid = null;
    let password = null;
    let twoFactor = null;
    let cookieStr = null;
    let email = null;
    let emailPassword = null;
    let token = extractedToken;
    let proxy = null;

    for (let i = 0; i < parts.length; i++) {
      let p = parts[i];

      // A. Nếu phần này chứa cookie (c_user=, xs=, hoặc cặp cookie phụ kèm dấu ;)
      if (p.includes('c_user=') || p.includes('xs=') || (p.includes(';') && (p.includes('datr=') || p.includes('sb=') || p.includes('fr=')))) {
        // Loại bỏ token bị dính vào cookie nếu có (ví dụ: ; [EAAAU...)
        const cleaned = p.replace(/\[?EAA[a-zA-Z0-9]+\]?/g, '').trim().replace(/;\s*;+/g, ';').replace(/^[;\s]+|[;\s]+$/g, '');
        cookieStr = cleaned;
        continue;
      }

      // B. Nếu phần này là token độc lập
      if (/^EAA[a-zA-Z0-9]+$/.test(p)) {
        token = p;
        continue;
      }

      // C. Nếu phần này là email (chứa @ và .)
      if (p.includes('@') && p.includes('.') && !p.includes('=')) {
        email = p;
        if (i + 1 < parts.length && !parts[i + 1].includes(';') && !parts[i + 1].includes('=')) {
          emailPassword = parts[i + 1];
        }
        continue;
      }

      // D. Vị trí 0 thường là UID
      if (i === 0 && (/^\d{8,25}$/.test(p) || p.includes('@'))) {
        uid = p;
        continue;
      }

      // E. Vị trí 1 thường là Password
      if (i === 1 && !password && !p.includes('=')) {
        password = p;
        continue;
      }

      // F. Vị trí 2 thường là 2FA Secret Key (chuỗi Base32 hoặc mã 6 số)
      if (i === 2 && !twoFactor && (/^[A-Za-z0-9\s]{16,64}$/.test(p) || /^\d{6}$/.test(p)) && !p.includes('=')) {
        twoFactor = p.replace(/\s+/g, '');
        continue;
      }

      // G. Kiểm tra 2FA ở vị trí bất kỳ nếu chưa có
      if (!twoFactor && (/^[A-Z2-7]{16,32}$/i.test(p) || /^\d{6}$/.test(p)) && !p.includes('=')) {
        twoFactor = p.replace(/\s+/g, '');
        continue;
      }

      // H. Nhận diện Proxy nếu có trong chuỗi VIA (IP:Port, IP:Port:User:Pass, socks5, http...)
      if (!proxy && (i >= 3 || p.includes('@') || /^(https?|socks[45]):\/\//i.test(p) || /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}/.test(p))) {
        const parsedPrx = parseProxyString(p);
        if (parsedPrx && !p.includes('c_user=') && !p.includes('xs=') && !p.startsWith('EAA')) {
          proxy = normalizeProxyString(parsedPrx);
          continue;
        }
      }
    }

    const cookieObj = cookieStr ? parseUniversalCookies(cookieStr) : {};
    if (!uid && cookieObj['c_user']) uid = cookieObj['c_user'];

    return {
      type: 'via',
      uid,
      password,
      twoFactor,
      cookies: cookieStr,
      cookieObj,
      token,
      email,
      emailPassword,
      proxy
    };
  }

  // 4. Nếu là Token thuần
  if (/^EAA[a-zA-Z0-9]+$/.test(str) || (str.startsWith('EAA') && !str.includes(';') && !str.includes('='))) {
    return {
      type: 'token',
      uid: null,
      password: null,
      twoFactor: null,
      cookies: null,
      cookieObj: {},
      token: str,
      email: null,
      emailPassword: null,
      proxy: null
    };
  }

  // 5. Nếu là Cookies thuần
  if (str.includes('c_user=') || str.includes('xs=')) {
    const cleaned = str.replace(/\[?EAA[a-zA-Z0-9]+\]?/g, '').trim().replace(/^[;\s]+|[;\s]+$/g, '');
    const cookieObj = parseUniversalCookies(cleaned);
    return {
      type: extractedToken ? 'via' : 'cookie',
      uid: cookieObj['c_user'] || null,
      password: null,
      twoFactor: null,
      cookies: cleaned,
      cookieObj,
      token: extractedToken,
      email: null,
      emailPassword: null,
      proxy: null
    };
  }

  return {
    type: 'unknown',
    uid: null,
    password: null,
    twoFactor: null,
    cookies: null,
    cookieObj: {},
    token: extractedToken,
    email: null,
    emailPassword: null,
    proxy: null
  };
}

/**
 * Phân tích đầu vào: VIA, Token (EAAB, EAAG, EAAAA...), hoặc Cookies
 */
export function parseTokenOrCookieInput(rawInput) {
  const via = parseViaString(rawInput);
  return {
    type: via.type,
    token: via.token,
    cookieStr: via.cookies,
    cookieObj: via.cookieObj,
    uid: via.uid,
    password: via.password,
    twoFactor: via.twoFactor,
    email: via.email,
    emailPassword: via.emailPassword,
    proxy: via.proxy || null
  };
}

function getPostArraySlotIndex(allPosts, postObj, fallbackIdx = 0) {
  if (!postObj) return fallbackIdx;
  if (Number.isFinite(Number(postObj.idx))) return Number(postObj.idx);
  if (Number.isFinite(Number(postObj.id)) && Number(postObj.id) >= 1) return Number(postObj.id) - 1;
  const arrIdx = Array.isArray(allPosts) ? allPosts.indexOf(postObj) : -1;
  return arrIdx >= 0 ? arrIdx : fallbackIdx;
}

/**
 * Resolve the exact post configuration (text, picture, background, postLinkMode)
 * assigned to a given account without leaking postLinkMode or wrong pictures across Bài 1/2/3.
 */
export function resolveAssignedPostForAccount(allPosts, accountPostMap, accountId, fallback = {}) {
  const list = Array.isArray(allPosts) ? allPosts : [];
  const rawIdx = (accountPostMap && accountPostMap[accountId] !== undefined)
    ? Number(accountPostMap[accountId])
    : 0;
  const requestedPostIdx = Number.isFinite(rawIdx) && rawIdx >= 0 ? rawIdx : 0;
  const hasContent = p => Boolean(p && ((typeof p.text === 'string' && p.text.trim()) || p.picture?.data || p.picture?.name));

  const exactByMeta = list.find(p => p && (p.idx === requestedPostIdx || p.id === (requestedPostIdx + 1)));
  const exactByIndex = (!exactByMeta && list[requestedPostIdx] && (list[requestedPostIdx].idx === undefined || list[requestedPostIdx].idx === requestedPostIdx))
    ? list[requestedPostIdx]
    : null;
  const requestedSlot = exactByMeta || exactByIndex || null;

  let assignedPost = hasContent(requestedSlot) ? requestedSlot : null;
  let effectivePostIdx = requestedPostIdx;

  if (!assignedPost && list.length > 0) {
    const firstWithContent = list.find(hasContent);
    if (firstWithContent) {
      assignedPost = firstWithContent;
      effectivePostIdx = getPostArraySlotIndex(list, firstWithContent, 0);
    } else if (requestedSlot) {
      assignedPost = requestedSlot;
    } else if (list[0]) {
      assignedPost = list[0];
      effectivePostIdx = getPostArraySlotIndex(list, list[0], 0);
    }
  }

  const usedFallbackOnly = !assignedPost;
  if (!assignedPost) {
    assignedPost = {
      text: fallback.text || '',
      picture: fallback.picture !== undefined ? fallback.picture : null,
      background: fallback.background || null,
      postLinkMode: !!fallback.postLinkMode
    };
  }

  const postText = (typeof assignedPost.text === 'string' && assignedPost.text.trim())
    ? assignedPost.text
    : (usedFallbackOnly ? (fallback.text || '') : '');
  const postBg = assignedPost.background || null;
  const rawPic = assignedPost.picture !== undefined ? assignedPost.picture : (usedFallbackOnly ? fallback.picture : null);
  const postPic = (!postBg || postBg === 'none') ? (rawPic || null) : null;

  const hasUrlInPost = /(https?:\/\/[^\s]+|www\.[^\s]+)/i.test(postText);
  const perPostLinkMode = assignedPost.postLinkMode !== undefined
    ? !!assignedPost.postLinkMode
    : (usedFallbackOnly ? !!fallback.postLinkMode : false);
  const postLinkMode = !postPic && (
    perPostLinkMode ||
    (hasUrlInPost && postText.trim().startsWith('http') && !postText.trim().includes('\n'))
  );

  return {
    requestedPostIdx,
    effectivePostIdx,
    assignedPost,
    postText,
    postBg,
    postPic,
    postLinkMode
  };
}

/**
 * Determine whether switching session requires clearing Chrome cookies and/or auto-relogin via credentials.
 */
export function shouldAttemptSessionRelogin({ cookieObj, hasCredentials, activeCUser, expectedCUser, activeXs, forceRelogin = false }) {
  const hasUsableCookies = Boolean(cookieObj && cookieObj.c_user && cookieObj.xs);
  const hasCompleteCookies = hasCompleteFacebookCookies(cookieObj || {});
  const needSwitchUser = Boolean(
    !activeCUser ||
    !activeXs ||
    !hasUsableCookies ||
    (expectedCUser && String(activeCUser) !== String(expectedCUser))
  );
  // CHỈ tự động đăng nhập lại bằng Mật khẩu khi:
  // 1. forceRelogin = true (khi đăng bài bị Facebook văng phiên thực sự).
  // 2. HOẶC tài khoản chưa có Cookies dùng được (!hasUsableCookies - tức thiếu c_user hoặc xs).
  // Tuyệt đối KHÔNG ép relogin khi tài khoản đã có c_user và xs, nhằm bảo vệ phiên khi chạy qua Proxy!
  const needRelogin = Boolean(
    hasCredentials && (
      forceRelogin ||
      !hasUsableCookies
    )
  );
  return {
    hasUsableCookies,
    hasCompleteCookies,
    needSwitchUser,
    needRelogin
  };
}

/**
 * Phân tích chuỗi proxy (IP:Port, IP:Port:User:Pass, User:Pass@IP:Port, http/socks5)
 * Trả về object { scheme, host, port, username, password, raw } hoặc null nếu không hợp lệ
 */
export function parseProxyString(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  let str = rawInput.trim().replace(/^[,;\s]+|[,;\s]+$/g, '');
  if (!str) return null;

  let scheme = 'http';
  let host = '';
  let port = 0;
  let username = null;
  let password = null;

  // Bóc tách giao thức scheme (http://, https://, socks5://, socks5h://, socks4://, hoặc http:/socks5: không có //)
  const schemeMatch = str.match(/^(https?|socks5h?|socks4):\/\//i);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase() === 'socks5h' ? 'socks5' : schemeMatch[1].toLowerCase();
    str = str.slice(schemeMatch[0].length);
  } else {
    const bareSchemeMatch = str.match(/^(https?|socks5h?|socks4):(?![0-9]{1,5}(?:$|:|@|\|))/i);
    if (bareSchemeMatch) {
      scheme = bareSchemeMatch[1].toLowerCase() === 'socks5h' ? 'socks5' : bareSchemeMatch[1].toLowerCase();
      str = str.slice(bareSchemeMatch[0].length);
    }
  }

  // Cắt bỏ phần path sau dấu gạch chéo nếu có (ví dụ 1.2.3.4:8080/)
  str = str.split('/')[0].trim();

  // Chuẩn hóa ký tự phân cách gạch đứng '|' hoặc khoảng trắng/tab (VD: "ip port user pass", "ip:port user pass", "ip:port user@mail.com Pass@123") thành ':'
  if (str.includes('|')) {
    str = str.replace(/\|+/g, ':');
  }
  if (/\s+/.test(str)) {
    const wsTokens = str.split(/\s+/).filter(Boolean);
    const firstIsHostPort = wsTokens.length >= 2 && /^[^@\s:]+:\d{1,5}$/.test(wsTokens[0]);
    if (!str.includes(':')) {
      str = wsTokens.join(':');
    } else if (firstIsHostPort || !str.includes('@')) {
      // Hỗ trợ dạng "ip:port user pass", "ip:port user:p::ss", "ip:port user@mail.com Pass@123" mà không làm hỏng "::" trong mật khẩu
      str = wsTokens.map(t => t.replace(/^:+|:+$/g, '')).filter(Boolean).join(':');
    }
  }

  const parseStrictPort = (n) => {
    const s = String(n ?? '').trim();
    if (!/^\d{1,5}$/.test(s)) return NaN;
    const num = Number(s);
    return (Number.isInteger(num) && num > 0 && num <= 65535) ? num : NaN;
  };
  const isPortNum = (n) => Number.isInteger(parseStrictPort(n));

  // Kiểm tra sớm dạng host:port:user:pass (tránh nhầm khi user hoặc password chứa ký tự '@', VD: Pass@123 hay user@mail.com)
  const colonPartsPre = str.includes(':') ? str.split(':').map(p => p.trim()) : [];
  const isHostPortUserPass = colonPartsPre.length >= 4 && !colonPartsPre[0].includes('@') && isPortNum(colonPartsPre[1]);

  if (isHostPortUserPass) {
    host = colonPartsPre[0];
    port = parseStrictPort(colonPartsPre[1]);
    username = colonPartsPre[2] || null;
    password = colonPartsPre.slice(3).join(':') || null;
  } else if (str.includes('@')) {
    // Trường hợp 1: Chứa ký tự @ (username:password@host:port hoặc host:port@username:password)
    const atIdx = str.lastIndexOf('@');
    const partA = str.slice(0, atIdx).trim();
    const partB = str.slice(atIdx + 1).trim();

    let hostPart = partB;
    let authPart = partA;

    // Nếu partA chứa port hợp lệ (ví dụ 160.250.59.145:30146@user:pass)
    if (partA.includes(':')) {
      const subA = partA.split(':').map(s => s.trim());
      if (subA.length === 2 && isPortNum(subA[1])) {
        hostPart = partA;
        authPart = partB;
      }
    }

    if (authPart.includes(':')) {
      const colonIdx = authPart.indexOf(':');
      username = authPart.slice(0, colonIdx).trim() || null;
      password = authPart.slice(colonIdx + 1).trim() || null;
    } else {
      username = authPart || null;
    }

    if (hostPart.includes(':')) {
      const [h, p] = hostPart.split(':');
      host = h.trim();
      port = parseStrictPort(p);
    } else {
      host = hostPart.trim();
      port = scheme === 'https' ? 443 : (scheme.startsWith('socks') ? 1080 : 80);
    }
  } else if (str.includes(':')) {
    // Trường hợp 2: Phân tách bằng dấu hai chấm
    const parts = str.split(':').map(p => p.trim());
    if (parts.length === 2) {
      // host:port
      host = parts[0];
      port = parseStrictPort(parts[1]);
    } else if (parts.length === 4) {
      // Tự động nhận diện host:port:username:password hoặc username:password:host:port
      if (isPortNum(parts[1])) {
        // host:port:username:password (chuẩn phổ biến nhất)
        host = parts[0];
        port = parseStrictPort(parts[1]);
        username = parts[2] || null;
        password = parts[3] || null;
      } else if (isPortNum(parts[3])) {
        // username:password:host:port
        username = parts[0] || null;
        password = parts[1] || null;
        host = parts[2];
        port = parseStrictPort(parts[3]);
      } else {
        host = parts[0];
        port = parseStrictPort(parts[1]);
        username = parts[2] || null;
        password = parts[3] || null;
      }
    } else if (parts.length === 3) {
      host = parts[0];
      port = parseStrictPort(parts[1]);
      username = parts[2] || null;
    } else if (parts.length > 4) {
      if (isPortNum(parts[1])) {
        host = parts[0];
        port = parseStrictPort(parts[1]);
        username = parts[2] || null;
        password = parts.slice(3).join(':') || null;
      } else if (isPortNum(parts[parts.length - 1])) {
        host = parts[parts.length - 2];
        port = parseStrictPort(parts[parts.length - 1]);
        username = parts[0] || null;
        password = parts.slice(1, parts.length - 2).join(':') || null;
      }
    }
  } else {
    return null;
  }

  if (!host || isNaN(port) || port <= 0 || port > 65535) {
    return null;
  }

  // Host không được chứa ký tự c_user, query hay khoảng trắng
  if (host.includes('=') || host.includes(';') || host.includes('?') || /\s/.test(host)) {
    return null;
  }

  return {
    scheme,
    host,
    port,
    username,
    password,
    raw: rawInput.trim()
  };
}

/**
 * Định dạng chuỗi proxy hiển thị ngắn gọn trên giao diện (ẩn mật khẩu)
 */
export function formatProxyDisplay(proxyInput) {
  if (!proxyInput) return '';
  const parsed = typeof proxyInput === 'object' ? proxyInput : parseProxyString(proxyInput);
  if (!parsed) return String(proxyInput);
  const schemePrefix = (parsed.scheme && parsed.scheme !== 'http') ? `${parsed.scheme}://` : '';
  const hostPort = `${parsed.host}:${parsed.port}`;
  if (parsed.username) {
    return `${schemePrefix}${hostPort} (Khóa xác thực: ${parsed.username})`;
  }
  return `${schemePrefix}${hostPort}`;
}

/**
 * Chuẩn hóa chuỗi proxy thành chuỗi chuẩn host:port[:user:pass]
 */
export function normalizeProxyString(proxyInput) {
  const parsed = typeof proxyInput === 'object' ? proxyInput : parseProxyString(proxyInput);
  if (!parsed) return '';
  let res = '';
  if (parsed.scheme && parsed.scheme !== 'http') {
    res += `${parsed.scheme}://`;
  }
  if (parsed.username && parsed.password) {
    res += `${parsed.host}:${parsed.port}:${parsed.username}:${parsed.password}`;
  } else if (parsed.username) {
    res += `${parsed.username}@${parsed.host}:${parsed.port}`;
  } else {
    res += `${parsed.host}:${parsed.port}`;
  }
  return res;
}

/**
 * Trực tiếp cấu hình proxy vào Chrome (nếu có quyền chrome.proxy)
 */
export async function applyExtensionProxyDirectly(proxyStr) {
  if (typeof chrome === 'undefined' || !chrome.proxy) {
    return { ok: false, reason: 'no_proxy_api' };
  }
  if (!proxyStr) {
    if (typeof chrome.storage !== 'undefined' && chrome.storage.local) {
      await chrome.storage.local.remove(['activeProxyConfig', 'activeProxyAuth', 'activeProxyRaw']).catch(() => {});
    }
    return new Promise(resolve => {
      chrome.proxy.settings.clear({ scope: 'regular' }, () => resolve({ ok: true, direct: true }));
    });
  }
  const parsed = parseProxyString(proxyStr);
  if (!parsed) return { ok: false, reason: 'invalid_proxy' };

  const config = {
    mode: 'fixed_servers',
    rules: {
      singleProxy: {
        scheme: parsed.scheme || 'http',
        host: parsed.host,
        port: parsed.port
      },
      bypassList: [
        '<local>',
        '*.supabase.co',
        '*.supabase.in',
        '*.vercel.app',
        '*.github.io',
        '*.zaloplatforms.com',
        'localhost',
        '127.0.0.1'
      ]
    }
  };

  const authObj = (parsed.username && parsed.password) ? {
    host: parsed.host,
    port: parsed.port,
    username: parsed.username,
    password: parsed.password
  } : null;

  if (typeof chrome.storage !== 'undefined' && chrome.storage.local) {
    await chrome.storage.local.set({
      activeProxyConfig: config,
      activeProxyAuth: authObj,
      activeProxyRaw: proxyStr
    }).catch(() => {});
  }

  return new Promise(resolve => {
    chrome.proxy.settings.set({ value: config, scope: 'regular' }, () => {
      resolve({ ok: !chrome.runtime?.lastError, error: chrome.runtime?.lastError?.message });
    });
  });
}

// ── Shared Spam Rate Limit detection & "Acc nuôi" isolation helpers ──────────
export const FACEBOOK_RATE_LIMIT_ERROR_CODES = new Set([
  368,
  1376025,
  1376021,
  1675004,
  1404078,
  1404102,
  2069019,
  2069032
]);

export const FACEBOOK_RATE_LIMIT_NOTE_RE = /(we limit how often you can|limit how often|protect the community from spam|we restrict how often|to prevent misuse|you can.?t use this feature|you cannot use this feature|this feature is temporarily blocked|you.?re temporarily restricted|you.?re temporarily blocked|you are temporarily restricted|you are temporarily blocked|you.?re currently restricted|temporarily restricted|temporarily blocked|blocked from posting|restricted from posting|you can.?t post right now|you cannot post right now|action blocked|this action was blocked|going too fast|too fast|too many requests|slow down|misusing this feature|try again later|giới hạn tần suất|hạn chế tần suất|chúng tôi hạn chế|bảo vệ cộng đồng khỏi thư rác|ngăn chặn hành vi lạm dụng|thao tác quá nhanh|đăng quá nhanh|đăng bài quá nhanh|quá nhiều yêu cầu|tạm thời bị chặn|bị chặn tạm thời|bạn đã bị chặn|tạm thời bị hạn chế|tạm thời hạn chế|chặn tạm thời|tạm chặn tính năng|tính năng này tạm thời bị khóa|tính năng này hiện không khả dụng|hạn chế tính năng|tài khoản(?: của bạn)?(?: hiện| đang)? bị hạn chế|bạn(?: hiện| tạm thời)? không thể (?:dùng|sử dụng) tính năng này|không thể (?:dùng|sử dụng) tính năng này|bạn(?: hiện| tạm thời)? không thể đăng bài|không thể đăng(?: bài)?(?: ngay)? lúc này|hạn chế đăng bài|bị chặn đăng bài|hành động(?: này)?(?: đã)? bị chặn|dùng nhầm tính năng|cảnh báo spam|giới hạn đăng bài|spam rate limit|rate limit|vui lòng thử lại sau|thử lại sau)/i;

export function isRateLimitErrorPayload(status, note = '', rateLimited = false, errorCode = null) {
  if (rateLimited) return true;
  if (errorCode && FACEBOOK_RATE_LIMIT_ERROR_CODES.has(Number(errorCode))) return true;
  if (status === 'blocked') return true;
  if (status === 'error' || status === 'unknown' || status === 'skipped') {
    return FACEBOOK_RATE_LIMIT_NOTE_RE.test(String(note || ''));
  }
  return false;
}

export const RELOGIN_ACCOUNT_GROUP = 'ACC ĐĂNG NHẬP LẠI';

export function normalizeAutoJoinGroupRate(rate, fallback = 30) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(10, Math.min(100, Math.round(n)));
}

export function computeAutoJoinQuota(totalJobs, ratePercent = 30) {
  const total = Math.max(0, Math.floor(Number(totalJobs) || 0));
  if (total <= 0) return 0;
  const pct = normalizeAutoJoinGroupRate(ratePercent, 30);
  if (pct >= 100) return total;
  return Math.min(total, Math.max(1, Math.round((total * pct) / 100)));
}

export function shouldAllowAutoJoinOnJob(campaign) {
  if (!campaign || !campaign.autoJoinGroup) return false;
  const totalJobs = Array.isArray(campaign.jobs) ? campaign.jobs.length : Number(campaign.totalJobs) || 0;
  const quota = computeAutoJoinQuota(totalJobs, campaign.autoJoinGroupRate);
  if (quota <= 0) return false;
  const alreadyJoined = Math.max(0, Math.floor(Number(campaign.autoJoinedCount) || 0));
  return alreadyJoined < quota;
}

export const FACEBOOK_AUTH_EXPIRED_RE = /(?:hết hạn phiên|phiên đăng nhập(?: facebook)?(?: đã)? hết hạn|chưa đăng nhập|chưa có đủ cookie|hết hạn.*cookie|cookie.*hết hạn|bị đăng xuất|tự động đăng nhập lại thất bại|không tìm thấy.*cookie|xác minh 2fa|hết thời gian chờ xác minh 2fa|checkpoint|đăng nhập lại|session.*expired|logged.?out)/i;

export function isAuthExpiredFailureNote(note = '', authExpired = false) {
  if (authExpired) return true;
  const text = String(note || '');
  if (!text) return false;
  if (/proxy|407|err_proxy|err_tunnel|err_too_many_retries/i.test(text) && !FACEBOOK_AUTH_EXPIRED_RE.test(text)) {
    return false;
  }
  return FACEBOOK_AUTH_EXPIRED_RE.test(text);
}

export function isAccountReloginRequired(acc) {
  if (!acc || typeof acc !== 'object') return false;
  const flaggedAt = Number(acc.reloginFlaggedAt) || 0;
  const resolvedAt = Number(acc.reloginResolvedAt) || 0;
  if (resolvedAt > 0 && resolvedAt >= flaggedAt) return false;
  return acc.reloginRequired === true || acc.accountGroup === RELOGIN_ACCOUNT_GROUP;
}

/**
 * Chọn lọc danh sách nick cá nhân đang bị out (ACC ĐĂNG NHẬP LẠI) để tự động đăng nhập lại hàng loạt.
 * - Tự động gom cả nick mẹ của các Fanpage đang bị out (khớp parentAccountId -> cookie c_user -> email).
 * - Tách rõ nick đủ điều kiện (có email/UID + mật khẩu) và nick thiếu mật khẩu.
 */
export function selectExpiredAccountsForBatchRelogin(accounts = []) {
  const list = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
  const personal = list.filter(a => a.type !== 'fanpage');
  const seenIds = new Set();
  const expiredTargets = [];
  let totalFlaggedRecords = 0;

  const findParentForFanpage = (fp) => {
    if (fp.parentAccountId) {
      const byId = personal.find(p => p.id === fp.parentAccountId);
      if (byId) return byId;
    }
    const fpCookieUid = typeof fp.cookies === 'string'
      ? ((fp.cookies.match(/(?:^|;\s*)c_user=(\d+)/) || [])[1] || '')
      : '';
    if (fpCookieUid) {
      const byUid = personal.find(p => {
        const pUid = String(p.fbId || '').trim() || ((typeof p.cookies === 'string' && (p.cookies.match(/(?:^|;\s*)c_user=(\d+)/) || [])[1]) || '');
        return pUid === fpCookieUid;
      });
      if (byUid) return byUid;
    }
    const fpEmail = String(fp.email || '').trim().toLowerCase();
    if (fpEmail) {
      const byEmail = personal.find(p => String(p.email || '').trim().toLowerCase() === fpEmail);
      if (byEmail) return byEmail;
    }
    return null;
  };

  for (const acc of list) {
    if (!isAccountReloginRequired(acc)) continue;
    totalFlaggedRecords++;
    const resolved = acc.type === 'fanpage' ? findParentForFanpage(acc) : acc;
    if (resolved && resolved.id && !seenIds.has(resolved.id)) {
      seenIds.add(resolved.id);
      expiredTargets.push(resolved);
    }
  }

  const eligible = [];
  const missingCredentials = [];
  for (const acc of expiredTargets) {
    const hasCreds = Boolean(String(acc.password || '').trim() && (String(acc.email || '').trim() || String(acc.fbId || '').trim()));
    if (hasCreds) eligible.push(acc);
    else missingCredentials.push(acc);
  }

  return {
    totalExpired: totalFlaggedRecords,
    targets: expiredTargets,
    eligible,
    missingCredentials
  };
}

/**
 * Cập nhật cookie mới, gỡ cờ ACC ĐĂNG NHẬP LẠI và trả nick (cùng Fanpage con nếu có) về đúng nhóm cũ sau khi cứu thành công.
 */
export function restoreAccountAfterBatchRelogin(accounts = [], targetId = '', loginRes = {}, now = Date.now()) {
  if (!Array.isArray(accounts) || !targetId || !loginRes?.cookies) return { updated: false, restoredGroup: '' };
  const target = accounts.find(a => a && a.id === targetId);
  if (!target) return { updated: false, restoredGroup: '' };

  const cleanCUser = String(loginRes.cUser || '').trim();
  const clearAndRestoreOne = (acc) => {
    let restoredGroup = acc.accountGroup || '';
    if (isAccountReloginRequired(acc) || acc.accountGroup === RELOGIN_ACCOUNT_GROUP) {
      if (acc.accountGroup === RELOGIN_ACCOUNT_GROUP) {
        restoredGroup = (acc.previousReloginGroup && acc.previousReloginGroup !== RELOGIN_ACCOUNT_GROUP && acc.previousReloginGroup !== 'Acc nuôi')
          ? acc.previousReloginGroup
          : '';
        acc.accountGroup = restoredGroup;
        // TUYỆT ĐỐI KHÔNG tự đóng dấu now/reloginFlaggedAt lên accountGroupUpdatedAt khi chỉ khôi phục nhóm cũ
        // (giữ nguyên mốc chỉnh tay gốc để không đè mất phân nhóm mới hơn từ Cloud/thiết bị khác)
      }
      acc.reloginRequired = false;
      acc.reloginResolvedAt = now;
      delete acc.reloginFlaggedAt;
      delete acc.reloginReason;
      delete acc.previousReloginGroup;
    }
    return restoredGroup;
  };

  target.cookies = loginRes.cookies;
  if (loginRes.token) target.token = loginRes.token;
  if (cleanCUser) target.fbId = cleanCUser;
  target.lastCookieSync = now;
  target.status = 'active';
  target.errorMsg = null;
  const restoredGroup = clearAndRestoreOne(target);

  for (const acc of accounts) {
    if (!acc || acc.type !== 'fanpage') continue;
    const fpCookieUid = typeof acc.cookies === 'string'
      ? ((acc.cookies.match(/(?:^|;\s*)c_user=(\d+)/) || [])[1] || '')
      : '';
    const isChild = acc.parentAccountId === target.id || (cleanCUser && fpCookieUid === cleanCUser);
    if (isChild) {
      acc.cookies = loginRes.cookies;
      acc.lastCookieSync = now;
      clearAndRestoreOne(acc);
    }
  }

  return { updated: true, restoredGroup };
}

export function isAccountRateLimitActive(acc, now = Date.now()) {
  if (!acc || typeof acc !== 'object') return false;
  const restrictedAt = Number(acc.rateLimitRestrictedAt) || 0;
  const releasedAt = Number(acc.rateLimitReleasedAt) || 0;
  if (releasedAt > 0 && releasedAt >= restrictedAt) return false;
  const until = Number(acc.rateLimitRestrictedUntil) || 0;
  if (until > 0) return now < until;
  return acc.rateLimitRestricted === true;
}

/**
 * Merge active rate-limit ("Acc nuôi") and session-expired ("ACC ĐĂNG NHẬP LẠI") isolation
 * from Extension/Worker state into Web accounts list while respecting newer manual/auto releases.
 */
export function mergeIsolatedAccountsFromSource(targetAccounts, sourceAccounts, now = Date.now()) {
  const targetList = Array.isArray(targetAccounts) ? targetAccounts.map(a => ({ ...a })) : [];
  const sourceList = Array.isArray(sourceAccounts) ? sourceAccounts : [];
  if (!targetList.length || !sourceList.length) return { changed: false, accounts: targetList };

  let changed = false;
  const findTarget = (srcAcc) => targetList.find(a =>
    (srcAcc.id && a.id === srcAcc.id) ||
    (srcAcc.fbId && a.fbId && String(srcAcc.fbId) === String(a.fbId) && (srcAcc.type || 'personal') === (a.type || 'personal'))
  );

  for (const srcAcc of sourceList) {
    if (!srcAcc || typeof srcAcc !== 'object') continue;
    const target = findTarget(srcAcc);
    if (!target) continue;

    // 1. Merge active Spam Rate Limit ("Acc nuôi") isolation
    const srcRestrictedAt = Number(srcAcc.rateLimitRestrictedAt) || 0;
    const srcActive = isAccountRateLimitActive(srcAcc, now);
    if (srcActive || srcAcc.accountGroup === 'Acc nuôi') {
      const targetManualGroupAt = (target.accountGroup !== 'Acc nuôi' && target.accountGroup !== RELOGIN_ACCOUNT_GROUP)
        ? (Number(target.accountGroupUpdatedAt) || 0)
        : 0;
      const targetReleasedAt = Math.max(Number(target.rateLimitReleasedAt) || 0, targetManualGroupAt);
      if (!(targetReleasedAt > 0 && targetReleasedAt >= srcRestrictedAt)) {
        const needGroup = target.accountGroup !== 'Acc nuôi';
        const needFlags = srcActive && (!target.rateLimitRestricted || Number(target.rateLimitRestrictedUntil || 0) < Number(srcAcc.rateLimitRestrictedUntil || 0));
        if (needGroup || needFlags) {
          if (target.accountGroup !== 'Acc nuôi' && target.accountGroup !== RELOGIN_ACCOUNT_GROUP) {
            target.previousAccountGroup = target.accountGroup || '';
          } else if (!target.previousAccountGroup && srcAcc.previousAccountGroup && srcAcc.previousAccountGroup !== 'Acc nuôi' && srcAcc.previousAccountGroup !== RELOGIN_ACCOUNT_GROUP) {
            target.previousAccountGroup = srcAcc.previousAccountGroup;
          }
          target.accountGroup = 'Acc nuôi';
          if (srcActive) {
            target.rateLimitRestricted = true;
            target.rateLimitRestrictedAt = srcRestrictedAt || target.rateLimitRestrictedAt || now;
            target.rateLimitRestrictedUntil = Math.max(Number(target.rateLimitRestrictedUntil || 0), Number(srcAcc.rateLimitRestrictedUntil || 0)) || (now + 3 * 24 * 60 * 60 * 1000);
            target.rateLimitReason = srcAcc.rateLimitReason || target.rateLimitReason || 'Facebook cảnh báo Spam Rate Limit khi đăng bài';
            delete target.rateLimitReleasedAt;
          }
          changed = true;
        }
      }
      continue;
    }

    // 2. Merge active Relogin-required ("ACC ĐĂNG NHẬP LẠI") isolation when not rate-limited
    const srcReloginActive = isAccountReloginRequired(srcAcc);
    if (srcReloginActive && !isAccountRateLimitActive(target, now) && target.accountGroup !== 'Acc nuôi') {
      const srcFlaggedAt = Number(srcAcc.reloginFlaggedAt) || 0;
      const targetManualGroupAt = (target.accountGroup !== RELOGIN_ACCOUNT_GROUP && target.accountGroup !== 'Acc nuôi')
        ? (Number(target.accountGroupUpdatedAt) || 0)
        : 0;
      const targetResolvedAt = Math.max(Number(target.reloginResolvedAt) || 0, targetManualGroupAt);
      if (!(targetResolvedAt > 0 && targetResolvedAt >= srcFlaggedAt)) {
        const needGroup = target.accountGroup !== RELOGIN_ACCOUNT_GROUP;
        const needFlags = !target.reloginRequired || (srcFlaggedAt > (Number(target.reloginFlaggedAt) || 0));
        if (needGroup || needFlags) {
          if (target.accountGroup && target.accountGroup !== RELOGIN_ACCOUNT_GROUP && target.accountGroup !== 'Acc nuôi') {
            target.previousReloginGroup = target.accountGroup;
          } else if (!target.previousReloginGroup && srcAcc.previousReloginGroup && srcAcc.previousReloginGroup !== RELOGIN_ACCOUNT_GROUP && srcAcc.previousReloginGroup !== 'Acc nuôi') {
            target.previousReloginGroup = srcAcc.previousReloginGroup;
          }
          target.accountGroup = RELOGIN_ACCOUNT_GROUP;
          target.reloginRequired = true;
          target.reloginFlaggedAt = srcFlaggedAt || target.reloginFlaggedAt || now;
          target.reloginReason = srcAcc.reloginReason || target.reloginReason || 'Tài khoản Facebook hết phiên đăng nhập';
          delete target.reloginResolvedAt;
          changed = true;
        }
      }
    }
  }
  return { changed, accounts: targetList };
}

/**
 * Snapshot trạng thái hộp chỉnh sửa (⚙️) đang mở trước khi danh sách re-render
 * để không bị tự đóng mất hoặc mất dữ liệu đang nhập khi background cập nhật storage.
 */
export function snapshotOpenEditBox(listEl, activeEditId = null) {
  if (!listEl) return null;
  let openBox = activeEditId ? listEl.querySelector?.(`#editBox_${activeEditId}`) : null;
  if (!openBox || openBox.style?.display === 'none') {
    const boxes = [...(listEl.querySelectorAll?.('.acc-edit-box') || [])];
    openBox = boxes.find(b => b.style?.display && b.style.display !== 'none') || null;
  }
  if (!openBox || openBox.style?.display === 'none') return null;

  const id = String(openBox.id || '').replace(/^editBox_/, '') || activeEditId || '';
  if (!id) return null;

  const fields = {};
  let focusedFieldClass = null;
  let selectionStart = null;
  let selectionEnd = null;
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

  for (const el of [...(openBox.querySelectorAll?.('input, select, textarea') || [])]) {
    const cls = [...(el.classList || [])].find(c => c.startsWith('edit-') || c === 'cat-fill-select');
    if (!cls) continue;
    fields[cls] = el.value;
    if (activeEl && activeEl === el) {
      focusedFieldClass = cls;
      try {
        if (typeof el.selectionStart === 'number') selectionStart = el.selectionStart;
        if (typeof el.selectionEnd === 'number') selectionEnd = el.selectionEnd;
      } catch (_) {}
    }
  }

  const proxyStatusEl = listEl.querySelector?.(`#editProxyStatus_${id}`);
  const proxyStatus = (proxyStatusEl && proxyStatusEl.style?.display && proxyStatusEl.style.display !== 'none')
    ? {
        display: proxyStatusEl.style.display,
        className: proxyStatusEl.className,
        textContent: proxyStatusEl.textContent
      }
    : null;

  return { id, fields, focusedFieldClass, selectionStart, selectionEnd, proxyStatus };
}

/**
 * Khôi phục hộp chỉnh sửa (⚙️) đang mở cùng toàn bộ dữ liệu nháp người dùng đang nhập sau re-render.
 */
export function restoreOpenEditBox(listEl, snapshot) {
  if (!listEl || !snapshot?.id) return false;
  const box = listEl.querySelector?.(`#editBox_${snapshot.id}`);
  if (!box) return false;

  box.style.display = 'block';
  for (const [cls, val] of Object.entries(snapshot.fields || {})) {
    const el = box.querySelector?.(`.${cls}`);
    if (el && val !== undefined) {
      el.value = val;
    }
  }

  if (snapshot.proxyStatus) {
    const statusEl = listEl.querySelector?.(`#editProxyStatus_${snapshot.id}`);
    if (statusEl) {
      statusEl.style.display = snapshot.proxyStatus.display;
      statusEl.className = snapshot.proxyStatus.className;
      statusEl.textContent = snapshot.proxyStatus.textContent;
    }
  }

  if (snapshot.focusedFieldClass) {
    const target = box.querySelector?.(`.${snapshot.focusedFieldClass}`);
    if (target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) { try { target.focus(); } catch (_) {} }
      try {
        if (typeof snapshot.selectionStart === 'number' && typeof target.setSelectionRange === 'function') {
          target.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd ?? snapshot.selectionStart);
        }
      } catch (_) {}
    }
  }
  return true;
}

const NON_GROUP_FAILURE_RE = /(chưa đăng nhập|cookie.*hết hạn|bị đăng xuất|hết phiên|checkpoint|2fa|xác minh danh tính|lệch tài khoản|account mismatch|proxy|err_too_many_retries|tab.*không phản hồi|đã bị đóng|giới hạn tần suất|rate limit|spam|thao tác nhanh|tạm thời không thể sử dụng tính năng|cộng đồng|community standards|bạn hiện không thể sử dụng tính năng này)/i;
const GLOBAL_GROUP_DEFECT_RE = /(chỉ quản trị viên mới có quyền đăng|chỉ quản trị viên và người kiểm duyệt|only admins(?: and moderators)? can post|đã bị tạm dừng hoặc lưu trữ|nhóm này đã được lưu trữ|nhóm đã bị tạm dừng|this group is archived|group is paused|không tồn tại|đã bị xóa|đổi địa chỉ|trang này không khả dụng|nội dung này hiện không khả dụng|content isn't available|page not found|nhóm mua & bán|bán gì đó|sell something|không hỗ trợ đăng bài thường|không tìm thấy ô tạo bài|không mở được hộp thoại tạo bài|giao diện nhóm khác biệt)/i;
const PER_ACCOUNT_GROUP_BLOCK_RE = /(chưa tham gia nhóm|cần tham gia nhóm trước khi đăng|chờ phê duyệt|request to join is pending|hạn chế đăng bài trong nhóm này|you cannot post|cannot post in this group|không cho phép trang\/fanpage|không thể chuyển sang tư cách fanpage|chỉ dành cho tài khoản cá nhân|pages aren't allowed)/i;

/**
 * Phân loại lỗi đăng bài xem có phải do vấn đề của chính Group (nên tự động xóa khỏi danh sách) hay không.
 * Tuyệt đối không xóa nhầm khi lỗi do nick hết phiên Cookie, checkpoint 2FA, lệch nick, rate-limit hay mất mạng.
 */
export function classifyGroupPostFailure({
  status = '',
  note = '',
  authExpired = false,
  accountMismatch = false,
  rateLimited = false,
  errorCode = null
} = {}) {
  const s = String(status || '').trim().toLowerCase();
  const n = String(note || '').replace(/\s+/g, ' ').trim();

  if (authExpired || accountMismatch || rateLimited || s === 'blocked') {
    return { shouldRemoveGroup: false, isGlobalGroupDefect: false, reasonCategory: 'account_or_session' };
  }
  if (isRateLimitErrorPayload(s, n, rateLimited, errorCode)) {
    return { shouldRemoveGroup: false, isGlobalGroupDefect: false, reasonCategory: 'rate_limit' };
  }
  if (NON_GROUP_FAILURE_RE.test(n)) {
    return { shouldRemoveGroup: false, isGlobalGroupDefect: false, reasonCategory: 'non_group_error' };
  }

  if (GLOBAL_GROUP_DEFECT_RE.test(n)) {
    return { shouldRemoveGroup: true, isGlobalGroupDefect: true, reasonCategory: 'global_group_defect' };
  }
  if (PER_ACCOUNT_GROUP_BLOCK_RE.test(n)) {
    return { shouldRemoveGroup: true, isGlobalGroupDefect: false, reasonCategory: 'per_account_group_restriction' };
  }
  if (s === 'skipped') {
    return { shouldRemoveGroup: true, isGlobalGroupDefect: false, reasonCategory: 'skipped_group' };
  }
  return { shouldRemoveGroup: false, isGlobalGroupDefect: false, reasonCategory: 'other' };
}

export function removeGroupUrlFromLines(text = '', targetGroupUrl = '') {
  const targetKey = getGroupKey(targetGroupUrl);
  const raw = String(text || '');
  if (!targetKey || !raw.trim()) return { nextText: raw, removedCount: 0 };

  const lines = raw.split(/\r?\n/);
  const kept = [];
  let removedCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (getGroupKey(trimmed) === targetKey) {
      removedCount++;
      continue;
    }
    kept.push(trimmed);
  }
  return {
    nextText: removedCount > 0 ? kept.join('\n') : raw,
    removedCount
  };
}

/**
 * Tự động xóa 1 link group bị lỗi/không đăng được ra khỏi toàn bộ danh sách liên quan:
 * - acc.groups của tài khoản (hoặc tất cả nick nếu lỗi thuộc chính group như đã xóa/lưu trữ/chỉ admin/Bán gì đó)
 * - groupCategories (danh mục nhóm tương ứng hoặc tất cả danh mục nếu lỗi toàn cục của group)
 * - draft (ô danh sách link chung + slot/accountGroups của chiến dịch hiện tại)
 * - scheduledPostJobs đang chờ chạy
 */
export function removeGroupUrlFromCollectionData({
  groupUrl = '',
  accountId = '',
  isGlobalGroupDefect = false,
  accounts = [],
  groupCategories = [],
  draft = null,
  scheduledPostJobs = [],
  lastSelectedCategory = ''
} = {}) {
  const targetKey = getGroupKey(groupUrl);
  if (!targetKey) {
    return {
      accounts,
      groupCategories,
      draft,
      scheduledPostJobs,
      removedLocations: [],
      changedKeys: [],
      removedAny: false
    };
  }

  const changedKeys = new Set();
  const removedLocations = [];

  // 1. Cập nhật accounts[i].groups và thu thập danh sách categoryId gắn với tài khoản
  const assignedCatIds = new Set();
  const nextAccounts = Array.isArray(accounts) ? accounts.map(acc => {
    if (!acc || typeof acc !== 'object') return acc;
    const isTargetAcc = Boolean(accountId && acc.id === accountId);
    if (isTargetAcc && Array.isArray(acc.categoryIds)) {
      for (const cid of acc.categoryIds) {
        if (cid) assignedCatIds.add(cid);
      }
    }
    if ((isTargetAcc || isGlobalGroupDefect) && acc.groups) {
      const { nextText, removedCount } = removeGroupUrlFromLines(acc.groups, groupUrl);
      if (removedCount > 0) {
        changedKeys.add('accounts');
        removedLocations.push(`Danh sách nhóm của "${acc.name || acc.id}"`);
        return { ...acc, groups: nextText, groupsUpdatedAt: Date.now() };
      }
    }
    return acc;
  }) : accounts;

  if (accountId && Array.isArray(draft?.accountCategoryMap?.[accountId])) {
    for (const cid of draft.accountCategoryMap[accountId]) {
      if (cid) assignedCatIds.add(cid);
    }
  }
  if (lastSelectedCategory && draft?.groupSourceMode !== 'categories') {
    assignedCatIds.add(lastSelectedCategory);
  }

  // 2. Cập nhật groupCategories
  const nextGroupCategories = Array.isArray(groupCategories) ? groupCategories.map(cat => {
    if (!cat || typeof cat !== 'object') return cat;
    const shouldTouchCat = isGlobalGroupDefect || (cat.id && assignedCatIds.has(cat.id));
    if (!shouldTouchCat) return cat;

    let catChanged = false;
    let nextCat = { ...cat };
    if (typeof cat.links === 'string' && cat.links.trim()) {
      const { nextText, removedCount } = removeGroupUrlFromLines(cat.links, groupUrl);
      if (removedCount > 0) {
        nextCat.links = nextText;
        catChanged = true;
      }
    }
    if (Array.isArray(cat.groups)) {
      const filtered = cat.groups.filter(g => {
        const gUrl = typeof g === 'string' ? g : (g?.url || '');
        return !gUrl || getGroupKey(gUrl) !== targetKey;
      });
      if (filtered.length !== cat.groups.length) {
        nextCat.groups = filtered;
        catChanged = true;
      }
    }
    if (catChanged) {
      nextCat.updatedAt = Date.now();
      changedKeys.add('groupCategories');
      removedLocations.push(`Danh mục "${cat.name || cat.id}"`);
      return nextCat;
    }
    return cat;
  }) : groupCategories;

  // 3. Cập nhật draft (ô link chung, accountGroups, slotAccountGroups, posts[*].slotAccountGroups)
  let nextDraft = draft && typeof draft === 'object' ? { ...draft } : draft;
  if (nextDraft && typeof nextDraft === 'object') {
    let draftChanged = false;

    if (typeof nextDraft.links === 'string' && nextDraft.links.trim()) {
      const { nextText, removedCount } = removeGroupUrlFromLines(nextDraft.links, groupUrl);
      if (removedCount > 0) {
        nextDraft.links = nextText;
        draftChanged = true;
        removedLocations.push('Ô danh sách nhóm Đăng bài');
      }
    }

    const cleanGroupMap = (mapObj) => {
      if (!mapObj || typeof mapObj !== 'object') return { nextMap: mapObj, changed: false };
      let mapChanged = false;
      const out = { ...mapObj };
      for (const [kAccId, val] of Object.entries(out)) {
        if (!isGlobalGroupDefect && accountId && kAccId !== accountId) continue;
        if (typeof val === 'string' && val.trim()) {
          const { nextText, removedCount } = removeGroupUrlFromLines(val, groupUrl);
          if (removedCount > 0) {
            out[kAccId] = nextText;
            mapChanged = true;
          }
        }
      }
      return { nextMap: out, changed: mapChanged };
    };

    const agRes = cleanGroupMap(nextDraft.accountGroups);
    if (agRes.changed) {
      nextDraft.accountGroups = agRes.nextMap;
      draftChanged = true;
    }

    const slotRes = cleanGroupMap(nextDraft.slotAccountGroups);
    if (slotRes.changed) {
      nextDraft.slotAccountGroups = slotRes.nextMap;
      draftChanged = true;
    }

    if (Array.isArray(nextDraft.posts)) {
      let postsChanged = false;
      const nextPosts = nextDraft.posts.map(p => {
        if (!p || typeof p !== 'object' || !p.slotAccountGroups) return p;
        const pSlotRes = cleanGroupMap(p.slotAccountGroups);
        if (pSlotRes.changed) {
          postsChanged = true;
          return { ...p, slotAccountGroups: pSlotRes.nextMap };
        }
        return p;
      });
      if (postsChanged) {
        nextDraft.posts = nextPosts;
        draftChanged = true;
      }
    }

    if (draftChanged) {
      changedKeys.add('draft');
    }
  }

  // 4. Cập nhật các mốc lịch hẹn đăng bài tương lai đang chờ chạy
  const nextScheduledJobs = Array.isArray(scheduledPostJobs) ? scheduledPostJobs.map(job => {
    if (!job || !job.payloadSnapshot || job.completed || job.state === 'done') return job;
    let snap = { ...job.payloadSnapshot };
    let snapChanged = false;

    if (typeof snap.links === 'string' && snap.links.trim()) {
      const { nextText, removedCount } = removeGroupUrlFromLines(snap.links, groupUrl);
      if (removedCount > 0) {
        snap.links = nextText;
        snapChanged = true;
      }
    }
    if (snap.accountGroups && typeof snap.accountGroups === 'object') {
      const nextAg = { ...snap.accountGroups };
      for (const [kAccId, val] of Object.entries(nextAg)) {
        if (!isGlobalGroupDefect && accountId && kAccId !== accountId) continue;
        if (typeof val === 'string' && val.trim()) {
          const { nextText, removedCount } = removeGroupUrlFromLines(val, groupUrl);
          if (removedCount > 0) {
            nextAg[kAccId] = nextText;
            snapChanged = true;
          }
        }
      }
      snap.accountGroups = nextAg;
    }
    if (snap.slotAccountGroups && typeof snap.slotAccountGroups === 'object') {
      const nextSlot = { ...snap.slotAccountGroups };
      for (const [kAccId, val] of Object.entries(nextSlot)) {
        if (!isGlobalGroupDefect && accountId && kAccId !== accountId) continue;
        if (typeof val === 'string' && val.trim()) {
          const { nextText, removedCount } = removeGroupUrlFromLines(val, groupUrl);
          if (removedCount > 0) {
            nextSlot[kAccId] = nextText;
            snapChanged = true;
          }
        }
      }
      snap.slotAccountGroups = nextSlot;
    }
    if (snapChanged) {
      changedKeys.add('scheduledPostJobs');
      return { ...job, payloadSnapshot: snap };
    }
    return job;
  }) : scheduledPostJobs;

  const uniqueLocations = [...new Set(removedLocations)];
  return {
    accounts: nextAccounts,
    groupCategories: nextGroupCategories,
    draft: nextDraft,
    scheduledPostJobs: nextScheduledJobs,
    removedLocations: uniqueLocations,
    changedKeys: Array.from(changedKeys),
    removedAny: changedKeys.size > 0
  };
}






