/**
 * NTD Agency - Contacts Sheet Parser & Helper (contacts_helper.js)
 * Chuẩn hóa, trích xuất khu vực/nhà mạng và thống kê dữ liệu Danh bạ từ Google Sheet.
 */

export const CONTACTS_SHEET_ID = '17P7K3eokNreq_o5ATxU6oyeA004PDDu0SNNVOjikcPI';
export const CONTACTS_SHEET_GID = '370486413';
export const CONTACTS_SHEET_EDIT_URL = `https://docs.google.com/spreadsheets/d/${CONTACTS_SHEET_ID}/edit?gid=${CONTACTS_SHEET_GID}#gid=${CONTACTS_SHEET_GID}`;
export const CONTACT_OVERDUE_DAYS = 3;

function parseContactDateToUtcMs(input) {
  const raw = (input && typeof input === 'object')
    ? (input.dateIso || input.dateDisplay || input.rawDateNote || '')
    : String(input || '');
  const s = String(raw || '').trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) {
    return Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  return null;
}

export function getContactAgeDays(contactOrDate, todayIso = '') {
  const createdMs = parseContactDateToUtcMs(contactOrDate);
  if (createdMs === null) return 0;
  const todayStr = todayIso || new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const todayMs = parseContactDateToUtcMs(todayStr);
  if (todayMs === null) return 0;
  return Math.max(0, Math.floor((todayMs - createdMs) / 86400000));
}

export function isContactOverdue(contactOrDate, todayIso = '', thresholdDays = CONTACT_OVERDUE_DAYS) {
  return getContactAgeDays(contactOrDate, todayIso) > thresholdDays;
}

export function buildContactsGvizUrl({
  sheetId = CONTACTS_SHEET_ID,
  gid = CONTACTS_SHEET_GID,
  callbackName = '',
  cacheBust = Date.now()
} = {}) {
  const tqx = callbackName ? `out:json;responseHandler:${callbackName}` : 'out:json';
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?gid=${encodeURIComponent(gid)}&headers=1&tqx=${encodeURIComponent(tqx)}&_ts=${cacheBust}`;
}

export function normalizeContactPhone(raw) {
  let digits = String(raw ?? '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+84')) digits = '0' + digits.slice(3);
  else if (digits.startsWith('0084')) digits = '0' + digits.slice(4);
  else if (digits.startsWith('84') && digits.length >= 10 && digits.length <= 12) digits = '0' + digits.slice(2);
  if (/^\d{9}$/.test(digits) && !digits.startsWith('0')) digits = '0' + digits;
  return digits.replace(/\+/g, '');
}

export function formatPhoneDisplay(phone) {
  const p = normalizeContactPhone(phone);
  if (!p) return '';
  if (/^0\d{9}$/.test(p)) {
    return `${p.slice(0, 4)} ${p.slice(4, 7)} ${p.slice(7)}`;
  }
  if (/^0\d{10}$/.test(p)) {
    return `${p.slice(0, 4)} ${p.slice(4, 7)} ${p.slice(7)}`;
  }
  return p;
}

export function detectPhoneCarrier(phone) {
  const p = normalizeContactPhone(phone);
  if (!p) return '';
  if (/^(086|096|097|098|03[2-9])/.test(p)) return 'Viettel';
  if (/^(089|090|093|070|076|077|078|079)/.test(p)) return 'MobiFone';
  if (/^(088|091|094|081|082|083|084|085)/.test(p)) return 'VinaPhone';
  if (/^(092|056|058)/.test(p)) return 'Vietnamobile';
  if (/^(099|059)/.test(p)) return 'Gmobile';
  if (/^087/.test(p)) return 'iTel';
  if (/^055/.test(p)) return 'Wintel';
  if (/^(1800|1900|02)/.test(p)) return 'Tổng đài / Cố định';
  return 'Di động';
}

export function extractProvinceFromAddress(address) {
  const clean = String(address || '').trim();
  if (!clean) return '';
  const parts = clean.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  let last = parts[parts.length - 1];
  last = last.replace(/^(tỉnh|thành phố|tp\.?|tp)\s+/i, '').trim();
  if (/^(việt nam|vietnam|vn)$/i.test(last) && parts.length >= 2) {
    last = parts[parts.length - 2].replace(/^(tỉnh|thành phố|tp\.?|tp)\s+/i, '').trim();
  }
  return last;
}

export function getNameInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'LH';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function parseGvizDateCell(cell, fallbackIso) {
  const isoMatch = String(fallbackIso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return {
      iso: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`,
      display: `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`
    };
  }
  const fStr = String(cell?.f || '');
  const ddmmyyyy = fStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (ddmmyyyy) {
    const dd = ddmmyyyy[1].padStart(2, '0');
    const mm = ddmmyyyy[2].padStart(2, '0');
    const yyyy = ddmmyyyy[3];
    return { iso: `${yyyy}-${mm}-${dd}`, display: `${dd}/${mm}/${yyyy}` };
  }
  const vStr = String(cell?.v || '');
  const gvizDate = vStr.match(/^Date\((\d+),(\d+),(\d+)/);
  if (gvizDate) {
    const yyyy = gvizDate[1];
    const mm = String(Number(gvizDate[2]) + 1).padStart(2, '0');
    const dd = String(Number(gvizDate[3])).padStart(2, '0');
    return { iso: `${yyyy}-${mm}-${dd}`, display: `${dd}/${mm}/${yyyy}` };
  }
  return { iso: '', display: fStr || vStr || '' };
}

function cellText(cell) {
  if (!cell || typeof cell !== 'object') return '';
  if (cell.f !== undefined && cell.f !== null && String(cell.f).trim() !== '' && typeof cell.v !== 'number') {
    return String(cell.f).trim();
  }
  if (cell.v !== undefined && cell.v !== null) return String(cell.v).trim();
  if (cell.f !== undefined && cell.f !== null) return String(cell.f).trim();
  return '';
}

function isHeaderPlaceholderRow({ name, rawPhone, address, batchId, enteredBy, fanpage, note }) {
  const n = String(name || '').trim().toLowerCase();
  const p = String(rawPhone || '').trim().toLowerCase();
  const a = String(address || '').trim().toLowerCase();
  const b = String(batchId || '').trim().toLowerCase();
  const e = String(enteredBy || '').trim().toLowerCase();
  const f = String(fanpage || '').trim().toLowerCase();
  const g = String(note || '').trim().toLowerCase();
  const looksLikeNameHeader = n === 'họ và tên' || n === 'họ tên' || n === 'tên';
  const looksLikeOtherHeader =
    p === 'số điện thoại' || p === 'sđt' ||
    a === 'địa chỉ' ||
    b === 'mã lần lưu' || b === 'mã lưu' ||
    e === 'người nhập' ||
    f === 'fanpage' || f === 'page' ||
    g === 'ghi chú' || g === 'note';
  return looksLikeNameHeader && looksLikeOtherHeader;
}

export function normalizeOwnerAccount(accountName) {
  const raw = String(accountName || '').trim().toLowerCase();
  if (!raw || raw === 'chưa rõ') return { raw: '', stripped: '' };
  const stripped = raw.startsWith('dng_') ? raw.slice(4) : raw;
  return { raw, stripped };
}

export function isSameOwnerAccount(a, b) {
  const na = normalizeOwnerAccount(a);
  const nb = normalizeOwnerAccount(b);
  if (!na.raw || !nb.raw) return false;
  return na.raw === nb.raw || (na.stripped && na.stripped === nb.stripped);
}

export function filterContactsByPermission(contacts = [], actor = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  if (actor && actor.isAdmin) return list;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return [];
  return list.filter(c => isSameOwnerAccount(c?.enteredBy, actorUser));
}

export function canDeleteContact(contact, actor = {}) {
  if (!contact) return false;
  if (actor && actor.isAdmin) return true;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return false;
  return isSameOwnerAccount(contact.enteredBy, actorUser);
}

export function filterDeletedContacts(contacts = [], deletedMap = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  const del = deletedMap && typeof deletedMap === 'object' ? deletedMap : {};
  return list.filter(c => c && !del[c.key]);
}

export function normalizeGvizPayload(payload) {
  if (!payload || typeof payload !== 'object' || !payload.table) {
    return { sig: '', contacts: [] };
  }
  const cols = Array.isArray(payload.table.cols) ? payload.table.cols : [];
  const rows = Array.isArray(payload.table.rows) ? payload.table.rows : [];

  const colIndexByName = (patterns, fallbackIdx) => {
    const idx = cols.findIndex(c => {
      const lbl = String(c?.label || '').toLowerCase().trim();
      return patterns.some(p => lbl.includes(p));
    });
    return idx >= 0 ? idx : fallbackIdx;
  };

  const idxStt = colIndexByName(['stt'], 0);
  const idxName = colIndexByName(['họ và tên', 'họ tên', 'tên'], 1);
  const idxPhone = colIndexByName(['số điện thoại', 'sđt', 'điện thoại'], 2);
  const idxBatch = colIndexByName(['mã lần lưu', 'mã lưu'], 3);
  const idxAddr = colIndexByName(['địa chỉ'], 4);
  const idxDateDisplay = colIndexByName(['ngày nhập'], 5);
  const idxDateRaw = colIndexByName(['ngày nhập gốc'], 6);
  const idxEnteredBy = colIndexByName(['người nhập'], 7);
  const idxFanpage = colIndexByName(['fanpage', 'page', 'trang'], 8);
  const idxNote = colIndexByName(['ghi chú', 'ghi chu', 'note'], -1);

  const contacts = [];
  for (let i = 0; i < rows.length; i++) {
    const cells = Array.isArray(rows[i]?.c) ? rows[i].c : [];
    const name = cellText(cells[idxName]);
    const rawPhone = cellText(cells[idxPhone]);
    const phone = normalizeContactPhone(rawPhone);
    const address = cellText(cells[idxAddr]);
    const enteredBy = cellText(cells[idxEnteredBy]) || 'Chưa rõ';
    const fanpage = cellText(cells[idxFanpage]);
    const note = idxNote >= 0 ? cellText(cells[idxNote]) : '';
    const batchId = cellText(cells[idxBatch]);
    const rawDateStr = cellText(cells[idxDateRaw]);
    const dateInfo = parseGvizDateCell(cells[idxDateDisplay], rawDateStr);
    const rawStt = cells[idxStt]?.v ?? cells[idxStt]?.f ?? (i + 1);
    const stt = Number(rawStt) || (i + 1);

    if (!name && !phone && !address && !fanpage && !note) continue;
    if (isHeaderPlaceholderRow({ name, rawPhone, address, batchId, enteredBy, fanpage, note })) continue;

    const province = extractProvinceFromAddress(address);
    const carrier = detectPhoneCarrier(phone);
    const key = batchId || `${phone || name}_${dateInfo.iso || i}`;

    contacts.push({
      key,
      stt,
      name: name || 'Chưa có tên',
      initials: getNameInitials(name || 'LH'),
      phone,
      phoneFormatted: formatPhoneDisplay(phone) || rawPhone,
      rawPhone,
      carrier,
      batchId,
      address,
      province,
      fanpage,
      note,
      dateIso: dateInfo.iso,
      dateDisplay: dateInfo.display || cellText(cells[idxDateDisplay]),
      rawDateNote: cellText(cells[idxDateDisplay]),
      enteredBy
    });
  }

  return {
    sig: String(payload.sig || ''),
    contacts
  };
}

export function parseGvizResponseText(rawText) {
  const cleaned = String(rawText || '').replace(/^\/\*[\s\S]*?\*\/\s*/g, '').trim();
  const wrapperMatch = cleaned.match(/^[a-zA-Z0-9_$.]+\(([\s\S]*)\)\s*;?\s*$/);
  const jsonText = wrapperMatch ? wrapperMatch[1] : cleaned;
  const parsed = JSON.parse(jsonText);
  return normalizeGvizPayload(parsed);
}

export function buildContactsSummary(contacts = [], todayIso = '', claimsMap = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  const claims = claimsMap && typeof claimsMap === 'object' ? claimsMap : {};
  const todayStr = todayIso || new Date().toISOString().slice(0, 10);
  const uniquePhones = new Set();
  const contributorCounts = {};
  const provinceCounts = {};
  const fanpageCounts = {};
  let todayCount = 0;
  let claimedCount = 0;
  let overdueCount = 0;

  for (const c of list) {
    if (c.phone) uniquePhones.add(c.phone);
    if (c.dateIso && c.dateIso === todayStr) todayCount++;
    if (isContactOverdue(c, todayStr)) overdueCount++;
    if (claims[c.key]?.claimedBy) claimedCount++;
    const owner = c.enteredBy || 'Chưa rõ';
    contributorCounts[owner] = (contributorCounts[owner] || 0) + 1;
    if (c.province) {
      provinceCounts[c.province] = (provinceCounts[c.province] || 0) + 1;
    }
    if (c.fanpage) {
      fanpageCounts[c.fanpage] = (fanpageCounts[c.fanpage] || 0) + 1;
    }
  }

  return {
    totalContacts: list.length,
    uniquePhones: uniquePhones.size,
    todayCount,
    overdueCount,
    claimedCount,
    unclaimedCount: Math.max(0, list.length - claimedCount),
    contributorCount: Object.keys(contributorCounts).length,
    provinceCount: Object.keys(provinceCounts).length,
    fanpageCount: Object.keys(fanpageCounts).length,
    contributorCounts,
    provinceCounts,
    fanpageCounts
  };
}

export function filterContacts(contacts = [], filters = {}, claimsMap = {}) {
  const claims = claimsMap && typeof claimsMap === 'object' ? claimsMap : {};
  const q = String(filters.query || '').trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const contributor = String(filters.contributor || 'all');
  const province = String(filters.province || 'all');
  const fanpage = String(filters.fanpage || 'all');
  const carrier = String(filters.carrier || 'all');
  const claimStatus = String(filters.claimStatus || 'all');
  const currentUser = String(filters.currentUser || '').trim().toLowerCase();
  const dateFrom = String(filters.dateFrom || '');
  const dateTo = String(filters.dateTo || '');
  const todayIso = String(filters.todayIso || new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10));

  const out = contacts.filter(c => {
    const claim = claims[c.key];
    const claimantLower = String(claim?.claimedBy || '').trim().toLowerCase();
    if (claimStatus === 'unclaimed' && claim) return false;
    if (claimStatus === 'claimed' && !claim) return false;
    if (claimStatus === 'mine' && (!claim || !currentUser || claimantLower !== currentUser)) return false;
    if (claimStatus === 'overdue' && !isContactOverdue(c, todayIso)) return false;

    if (contributor !== 'all' && c.enteredBy !== contributor) return false;
    if (province !== 'all' && c.province !== province) return false;
    if (fanpage !== 'all' && c.fanpage !== fanpage) return false;
    if (carrier !== 'all' && c.carrier !== carrier) return false;
    if (dateFrom && c.dateIso && c.dateIso < dateFrom) return false;
    if (dateTo && c.dateIso && c.dateIso > dateTo) return false;
    if (dateFrom && !c.dateIso) return false;
    if (dateTo && !c.dateIso) return false;

    if (q) {
      const hay = `${c.name} ${c.phone} ${c.rawPhone} ${c.address} ${c.province} ${c.fanpage || ''} ${c.note || ''} ${c.enteredBy} ${c.batchId} ${claim?.claimedBy || ''}`.toLowerCase();
      const hitText = hay.includes(q);
      const hitPhoneDigits = qDigits.length >= 3 && c.phone.includes(qDigits);
      if (!hitText && !hitPhoneDigits) return false;
    }
    return true;
  });

  const sortMode = String(filters.sort || 'newest');
  out.sort((a, b) => {
    if (sortMode === 'oldest') {
      return (a.dateIso || '').localeCompare(b.dateIso || '') || (a.stt - b.stt);
    }
    if (sortMode === 'name_asc') {
      return a.name.localeCompare(b.name, 'vi');
    }
    return (b.dateIso || '').localeCompare(a.dateIso || '') || (b.stt - a.stt);
  });

  return out;
}
