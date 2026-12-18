/**
 * NTD Agency - Contacts Sheet Parser & Helper (contacts_helper.js)
 * Chuẩn hóa, trích xuất khu vực/nhà mạng và thống kê dữ liệu Danh bạ từ Google Sheet.
 */

export const CONTACTS_SHEET_ID = '17P7K3eokNreq_o5ATxU6oyeA004PDDu0SNNVOjikcPI';
export const CONTACTS_SHEET_GID = '370486413';
export const CONTACTS_SHEET_EDIT_URL = `https://docs.google.com/spreadsheets/d/${CONTACTS_SHEET_ID}/edit?gid=${CONTACTS_SHEET_GID}#gid=${CONTACTS_SHEET_GID}`;
export const CONTACT_OVERDUE_DAYS = 3;

export const CONTACT_LEAD_STATUSES = [
  { value: 'Mới / Chưa xử lý', label: '🆕 Mới / Chưa xử lý', tone: 'new' },
  { value: 'Đang tư vấn / Theo sát', label: '💬 Đang tư vấn / Theo sát', tone: 'consulting' },
  { value: 'Đã kết bạn Zalo', label: '📲 Đã kết bạn Zalo', tone: 'zalo' },
  { value: 'Hẹn lịch lắp đặt', label: '📅 Hẹn lịch lắp đặt', tone: 'scheduled' },
  { value: 'Đã chốt đơn', label: '✅ Đã chốt đơn', tone: 'won' },
  { value: 'Khách chưa có nhu cầu', label: '⏸️ Chưa có nhu cầu', tone: 'later' },
  { value: 'Không nghe máy / Sai số', label: '📵 Không nghe máy / Sai số', tone: 'unreachable' },
  { value: 'Hủy / Ngưng', label: '❌ Hủy / Ngưng', tone: 'lost' }
];

export function getContactStatusMeta(status) {
  const clean = String(status || '').trim();
  if (!clean) return { value: '', label: 'Chưa cập nhật tình trạng', tone: 'unset' };
  const lower = clean.toLowerCase();
  const preset = CONTACT_LEAD_STATUSES.find(s => s.value.toLowerCase() === lower);
  if (preset) return preset;
  if (/chốt|thành công|đã lắp|hoàn tất/.test(lower)) return { value: clean, label: `✅ ${clean}`, tone: 'won' };
  if (/hủy|ngưng|rớt|từ chối/.test(lower)) return { value: clean, label: `❌ ${clean}`, tone: 'lost' };
  if (/hẹn|lắp đặt/.test(lower)) return { value: clean, label: `📅 ${clean}`, tone: 'scheduled' };
  if (/zalo/.test(lower)) return { value: clean, label: `📲 ${clean}`, tone: 'zalo' };
  if (/tư vấn|theo sát|tham khảo/.test(lower)) return { value: clean, label: `💬 ${clean}`, tone: 'consulting' };
  if (/không nghe|sai số|thuê bao/.test(lower)) return { value: clean, label: `📵 ${clean}`, tone: 'unreachable' };
  return { value: clean, label: `🏷️ ${clean}`, tone: 'custom' };
}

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

export function getContactShareRecipients(share) {
  if (!share || typeof share !== 'object') return [];
  const rawList = Array.isArray(share.sharedWith)
    ? share.sharedWith
    : (share.sharedTo ? [share.sharedTo] : []);
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function isContactSharedWithUser(share, username) {
  const target = String(username || '').trim();
  if (!target) return false;
  return getContactShareRecipients(share).some(u => isSameOwnerAccount(u, target));
}

export function filterContactsByPermission(contacts = [], actor = {}, sharesMap = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  if (actor && actor.isAdmin) return list;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return [];
  const shares = sharesMap && typeof sharesMap === 'object' ? sharesMap : {};
  return list.filter(c => (
    isSameOwnerAccount(c?.enteredBy, actorUser) ||
    isContactSharedWithUser(shares[c?.key], actorUser)
  ));
}

export function canShareContact(contact, actor = {}) {
  if (!contact) return false;
  if (actor && actor.isAdmin) return true;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return false;
  return isSameOwnerAccount(contact.enteredBy, actorUser);
}

export function canDeleteContact(contact, actor = {}) {
  if (!contact) return false;
  if (actor && actor.isAdmin) return true;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return false;
  return isSameOwnerAccount(contact.enteredBy, actorUser);
}

export function canEditContact(contact, actor = {}, claim = null, share = null) {
  if (!contact) return false;
  if (actor && actor.isAdmin) return true;
  const actorUser = String(actor?.username || '').trim();
  if (!actorUser) return false;
  if (isSameOwnerAccount(contact.enteredBy, actorUser)) return true;
  if (claim?.claimedBy && isSameOwnerAccount(claim.claimedBy, actorUser)) return true;
  if (isContactSharedWithUser(share, actorUser)) return true;
  return false;
}

export function applyContactEdits(contacts = [], editsMap = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  const edits = editsMap && typeof editsMap === 'object' ? editsMap : {};
  return list.map(c => {
    if (!c || typeof c !== 'object') return c;
    const patch = edits[c.key];
    if (!patch || typeof patch !== 'object') return c;

    const nextName = patch.name !== undefined ? String(patch.name).trim() : c.name;
    const rawNextPhone = patch.phone !== undefined ? String(patch.phone).trim() : (c.phone || c.rawPhone);
    const normPhone = normalizeContactPhone(rawNextPhone);
    const nextAddress = patch.address !== undefined ? String(patch.address).trim() : c.address;
    const nextFanpage = patch.fanpage !== undefined ? String(patch.fanpage).trim() : (c.fanpage || '');
    const nextNote = patch.note !== undefined ? String(patch.note).trim() : (c.note || '');
    const nextLeadStatus = patch.leadStatus !== undefined ? String(patch.leadStatus).trim() : (c.leadStatus || '');

    return {
      ...c,
      name: nextName || c.name,
      initials: getNameInitials(nextName || c.name || 'LH'),
      phone: normPhone || (patch.phone !== undefined ? '' : c.phone),
      phoneFormatted: formatPhoneDisplay(normPhone) || rawNextPhone,
      rawPhone: rawNextPhone || c.rawPhone,
      carrier: detectPhoneCarrier(normPhone),
      address: nextAddress,
      province: extractProvinceFromAddress(nextAddress),
      fanpage: nextFanpage,
      note: nextNote,
      leadStatus: nextLeadStatus,
      editedBy: patch.editedBy || c.editedBy || '',
      editedAt: patch.editedAt || c.editedAt || ''
    };
  });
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
  const idxLeadStatus = colIndexByName(['tình trạng', 'tinh trang', 'trạng thái', 'trang thai', 'lead status'], -1);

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
    const leadStatus = idxLeadStatus >= 0 ? cellText(cells[idxLeadStatus]) : '';
    const batchId = cellText(cells[idxBatch]);
    const rawDateStr = cellText(cells[idxDateRaw]);
    const dateInfo = parseGvizDateCell(cells[idxDateDisplay], rawDateStr);
    const rawStt = cells[idxStt]?.v ?? cells[idxStt]?.f ?? (i + 1);
    const stt = Number(rawStt) || (i + 1);

    if (!name && !phone && !address && !fanpage && !note && !leadStatus) continue;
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
      leadStatus,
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
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error('Không đọc được dữ liệu Google Sheet (có thể bảng chưa bật chia sẻ công khai hoặc mạng lỗi).');
  }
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
  const statusCounts = {};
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
    if (c.leadStatus) {
      statusCounts[c.leadStatus] = (statusCounts[c.leadStatus] || 0) + 1;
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
    fanpageCounts,
    statusCounts
  };
}

export function filterContacts(contacts = [], filters = {}, claimsMap = {}, sharesMap = {}) {
  const claims = claimsMap && typeof claimsMap === 'object' ? claimsMap : {};
  const shares = sharesMap && typeof sharesMap === 'object' ? sharesMap : {};
  const q = String(filters.query || '').trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const contributor = String(filters.contributor || 'all');
  const province = String(filters.province || 'all');
  const fanpage = String(filters.fanpage || 'all');
  const leadStatus = String(filters.leadStatus || 'all');
  const carrier = String(filters.carrier || 'all');
  const claimStatus = String(filters.claimStatus || 'all');
  const currentUser = String(filters.currentUser || '').trim().toLowerCase();
  const isAdmin = Boolean(filters.isAdmin);
  const dateFrom = String(filters.dateFrom || '');
  const dateTo = String(filters.dateTo || '');
  const todayIso = String(filters.todayIso || new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10));

  const out = contacts.filter(c => {
    const claim = claims[c.key];
    const share = shares[c.key];
    const shareRecipients = getContactShareRecipients(share);
    const claimantLower = String(claim?.claimedBy || '').trim().toLowerCase();
    if (claimStatus === 'unclaimed' && claim) return false;
    if (claimStatus === 'claimed' && !claim) return false;
    if (claimStatus === 'mine' && (!claim || !currentUser || claimantLower !== currentUser)) return false;
    if (claimStatus === 'shared_in' && (!currentUser || !isContactSharedWithUser(share, currentUser) || isSameOwnerAccount(c.enteredBy, currentUser))) return false;
    if (claimStatus === 'shared_out') {
      if (shareRecipients.length === 0) return false;
      if (!isAdmin && currentUser && !isSameOwnerAccount(c.enteredBy, currentUser) && !isSameOwnerAccount(share?.sharedBy, currentUser)) return false;
    }
    if (claimStatus === 'overdue' && !isContactOverdue(c, todayIso)) return false;

    if (contributor !== 'all' && c.enteredBy !== contributor) return false;
    if (province !== 'all' && c.province !== province) return false;
    if (fanpage !== 'all' && c.fanpage !== fanpage) return false;
    if (leadStatus === '__unset__' && c.leadStatus) return false;
    if (leadStatus !== 'all' && leadStatus !== '__unset__' && c.leadStatus !== leadStatus) return false;
    if (carrier !== 'all' && c.carrier !== carrier) return false;
    if (dateFrom && c.dateIso && c.dateIso < dateFrom) return false;
    if (dateTo && c.dateIso && c.dateIso > dateTo) return false;
    if (dateFrom && !c.dateIso) return false;
    if (dateTo && !c.dateIso) return false;

    if (q) {
      const hay = `${c.name} ${c.phone} ${c.rawPhone} ${c.address} ${c.province} ${c.fanpage || ''} ${c.note || ''} ${c.leadStatus || ''} ${c.enteredBy} ${c.batchId} ${claim?.claimedBy || ''} ${shareRecipients.join(' ')} ${share?.sharedBy || ''}`.toLowerCase();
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
