/**
 * NTD Agency - Danh bạ Khách hàng Realtime Controller (contacts.js)
 */
import { enforceLicenseGate } from './license.js?v=20261217_1705';
await enforceLicenseGate();

import { downloadXlsx } from './maps_export.js';
import {
  CONTACTS_SCRIPT_URL,
  getVietnamDateStr,
  supabaseListContactClaims,
  supabaseClaimContact,
  supabaseReleaseContactClaim,
  supabaseListDeletedContacts,
  supabaseDeleteContactRecord,
  supabaseListContactEdits,
  supabaseSaveContactEdit,
  supabaseListContactShares,
  supabaseSaveContactShare,
  supabaseListShareableWebappUsers
} from './supabase.js?v=20261217_1705';
import {
  CONTACTS_SHEET_ID,
  CONTACTS_SHEET_GID,
  CONTACT_OVERDUE_DAYS,
  CONTACT_LEAD_STATUSES,
  buildContactsGvizUrl,
  normalizeContactPhone,
  normalizeGvizPayload,
  parseGvizResponseText,
  getContactAgeDays,
  isContactOverdue,
  getContactStatusMeta,
  buildContactsSummary,
  filterContacts,
  filterContactsByPermission,
  filterDeletedContacts,
  applyContactEdits,
  canEditContact,
  canDeleteContact,
  canShareContact,
  isSameOwnerAccount,
  getContactShareRecipients,
  isContactSharedWithUser
} from './contacts_helper.js?v=20261217_1705';

const $ = id => document.getElementById(id);

const CACHE_STORAGE_KEY = 'ntd_contacts_sheet_cache_v1';
const CLAIMS_CACHE_KEY = 'ntd_contacts_claims_cache_v1';
const DELETED_CACHE_KEY = 'ntd_contacts_deleted_cache_v1';
const EDITS_CACHE_KEY = 'ntd_contacts_edits_cache_v1';
const SHARES_CACHE_KEY = 'ntd_contacts_shares_cache_v1';
const SHARE_USERS_CACHE_KEY = 'ntd_contacts_share_users_cache_v1';
const POLL_INTERVAL_MS = 8000;

let runtimeLicense = null;

function resolveActiveActor() {
  try {
    const raw = localStorage.getItem('ntd_store_license') || localStorage.getItem('dg_license_cache');
    const lic = runtimeLicense || (raw ? JSON.parse(raw) : null);
    const username = String(lic?.username || '').trim();
    const uLow = username.toLowerCase();
    const isAdmin = String(lic?.role || '').toLowerCase() === 'admin' ||
      uLow.startsWith('nguyentrucduy') ||
      ['admin', 'admin_test'].includes(uLow);
    return { username: username || '', isAdmin };
  } catch (_) {
    return { username: '', isAdmin: false };
  }
}

const AVATAR_PALETTES = [
  'linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)',
  'linear-gradient(135deg, #ed6b22 0%, #f59e0b 100%)',
  'linear-gradient(135deg, #10b981 0%, #059669 100%)',
  'linear-gradient(135deg, #7c3aed 0%, #ec4899 100%)',
  'linear-gradient(135deg, #0ea5e9 0%, #6366f1 100%)',
  'linear-gradient(135deg, #f43f5e 0%, #fb7185 100%)'
];

let allContacts = [];
let claimsMap = {};
let deletedMap = {};
let editsMap = {};
let sharesMap = {};
let shareableUsers = [];
let sharingDraft = { contactKey: '', selectedRecipient: '', isSaving: false };
let claimingKeys = new Set();
let deletingKeys = new Set();
let isSavingEdit = false;
let lastSig = '';
let lastSyncAt = 0;
let selectedContributor = 'all';
let newlyArrivedKeys = new Set();
let pollTimer = null;
let isSyncing = false;
let toastTimer = null;

function getVisibleContacts() {
  const activeOnly = filterDeletedContacts(allContacts, deletedMap);
  const edited = applyContactEdits(activeOnly, editsMap);
  return filterContactsByPermission(edited, resolveActiveActor(), sharesMap);
}

function hashColor(str) {
  const s = String(str || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h) + s.charCodeAt(i);
    h |= 0;
  }
  return AVATAR_PALETTES[Math.abs(h) % AVATAR_PALETTES.length];
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = $('ctToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, 2600);
}

async function copyText(text) {
  const val = String(text || '').trim();
  if (!val) return false;
  try {
    await navigator.clipboard.writeText(val);
    return true;
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch (_) {
      return false;
    }
  }
}

function loadGvizJsonp(url, callbackName) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Quá thời gian phản hồi từ Google Sheet'));
    }, 10000);

    const script = document.createElement('script');
    script.async = true;

    function cleanup() {
      clearTimeout(timer);
      try { delete window[callbackName]; } catch (_) { window[callbackName] = undefined; }
      if (script.parentNode) script.parentNode.removeChild(script);
    }

    window[callbackName] = (payload) => {
      cleanup();
      resolve(normalizeGvizPayload(payload));
    };

    script.onerror = () => {
      cleanup();
      reject(new Error('Không thể tải Script từ Google Sheet'));
    };

    script.src = url;
    document.head.appendChild(script);
  });
}

async function fetchGoogleSheetContacts() {
  const cbName = '__ntdContactsGviz_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const isExtOrigin = typeof window !== 'undefined' && window.location?.protocol === 'chrome-extension:';

  if (!isExtOrigin) {
    try {
      const jsonpUrl = buildContactsGvizUrl({
        sheetId: CONTACTS_SHEET_ID,
        gid: CONTACTS_SHEET_GID,
        callbackName: cbName,
        cacheBust: Date.now()
      });
      return await loadGvizJsonp(jsonpUrl, cbName);
    } catch (jsonpErr) {
      console.warn('[Contacts] JSONP fallback to fetch:', jsonpErr?.message || jsonpErr);
    }
  }

  const fetchUrl = buildContactsGvizUrl({
    sheetId: CONTACTS_SHEET_ID,
    gid: CONTACTS_SHEET_GID,
    cacheBust: Date.now()
  });
  const resp = await fetch(fetchUrl, { cache: 'no-store' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} khi đọc Google Sheet`);
  }
  const text = await resp.text();
  return parseGvizResponseText(text);
}

function saveContactsCache(sig, contacts) {
  try {
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify({
      sig,
      contacts,
      updatedAt: Date.now()
    }));
    const visibleCount = getVisibleContacts().length;
    localStorage.setItem('ntd_contacts_cache_count', String(visibleCount));
    window.dispatchEvent(new CustomEvent('ntd_contacts_updated', { detail: { count: visibleCount } }));
  } catch (_) {}
}

function saveDeletedCache(map) {
  try {
    localStorage.setItem(DELETED_CACHE_KEY, JSON.stringify(map || {}));
  } catch (_) {}
}

function loadDeletedCache() {
  try {
    const raw = localStorage.getItem(DELETED_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function loadContactsCache() {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.contacts)) return parsed;
  } catch (_) {}
  return null;
}

function saveClaimsCache(map) {
  try {
    localStorage.setItem(CLAIMS_CACHE_KEY, JSON.stringify(map || {}));
  } catch (_) {}
}

function loadClaimsCache() {
  try {
    const raw = localStorage.getItem(CLAIMS_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveEditsCache(map) {
  try {
    localStorage.setItem(EDITS_CACHE_KEY, JSON.stringify(map || {}));
  } catch (_) {}
}

function loadEditsCache() {
  try {
    const raw = localStorage.getItem(EDITS_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveSharesCache(map) {
  try {
    localStorage.setItem(SHARES_CACHE_KEY, JSON.stringify(map || {}));
  } catch (_) {}
}

function loadSharesCache() {
  try {
    const raw = localStorage.getItem(SHARES_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveShareUsersCache(users) {
  try {
    localStorage.setItem(SHARE_USERS_CACHE_KEY, JSON.stringify(Array.isArray(users) ? users : []));
  } catch (_) {}
}

function loadShareUsersCache() {
  try {
    const raw = localStorage.getItem(SHARE_USERS_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function formatClaimTime(isoStr) {
  if (!isoStr) return '';
  try {
    return new Date(isoStr).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  } catch (_) {
    return '';
  }
}

async function handleClaimContact(contactKey) {
  const contact = getVisibleContacts().find(c => c.key === contactKey);
  if (!contact) return;
  if (claimsMap[contactKey]?.claimedBy) {
    showToast(`🔒 Data này đã được ${claimsMap[contactKey].claimedBy} nhận trước đó!`);
    renderAll();
    return;
  }
  if (claimingKeys.has(contactKey)) return;

  const actor = resolveActiveActor();
  const username = actor.username || 'Nhân viên';
  claimingKeys.add(contactKey);
  renderAll();

  try {
    const res = await supabaseClaimContact({
      contactKey,
      claimedBy: username,
      phone: contact.phone || contact.rawPhone,
      name: contact.name
    });

    if (res.ok && res.claim) {
      claimsMap[contactKey] = res.claim;
      saveClaimsCache(claimsMap);
      showToast(`✅ Đã xác nhận ${username} nhận data "${contact.name}"!`);
    } else if (res.alreadyClaimed && res.claim) {
      claimsMap[contactKey] = res.claim;
      saveClaimsCache(claimsMap);
      showToast(`⚠️ Chậm tay rồi! Data này đã được ${res.claim.claimedBy} nhận trước đó.`);
    }
  } catch (err) {
    showToast(`⚠️ Lỗi xác nhận nhận data: ${err?.message || err}`);
  } finally {
    claimingKeys.delete(contactKey);
    renderAll();
  }
}

async function handleAdminReleaseClaim(contactKey) {
  const { isAdmin } = resolveActiveActor();
  if (!isAdmin) return;
  if (!confirm('Mở khóa xác nhận nhận data này để người khác có thể nhận lại?')) return;
  try {
    await supabaseReleaseContactClaim(contactKey);
    delete claimsMap[contactKey];
    saveClaimsCache(claimsMap);
    showToast('🔓 Đã mở khóa liên hệ cho phép nhận lại.');
    $('ctDetailModal')?.classList.remove('open');
    renderAll();
  } catch (err) {
    showToast(`⚠️ Không thể mở khóa: ${err?.message || err}`);
  }
}

async function handleDeleteContact(contactKey) {
  const actor = resolveActiveActor();
  const contact = getVisibleContacts().find(c => c.key === contactKey);
  if (!contact) return;

  if (!canDeleteContact(contact, actor)) {
    showToast('⛔ Bạn chỉ có quyền xóa data do tài khoản của mình nhập!');
    return;
  }
  if (deletingKeys.has(contactKey)) return;

  const phoneText = contact.phoneFormatted || contact.rawPhone || 'Chưa có SĐT';
  if (!confirm(`Xóa data "${contact.name}" (${phoneText})?\n\nDữ liệu sẽ bị xóa khỏi Danh bạ của hệ thống.`)) {
    return;
  }

  deletingKeys.add(contactKey);
  renderAll();

  try {
    const res = await supabaseDeleteContactRecord({
      contactKey,
      deletedBy: actor.username || 'admin',
      phone: contact.phone || contact.rawPhone || '',
      name: contact.name || ''
    });

    deletedMap[contactKey] = res.deleted || {
      contactKey,
      deletedBy: actor.username || 'admin',
      deletedAt: new Date().toISOString()
    };
    delete claimsMap[contactKey];
    delete sharesMap[contactKey];
    allContacts = allContacts.filter(c => c.key !== contactKey);
    saveDeletedCache(deletedMap);
    saveClaimsCache(claimsMap);
    saveSharesCache(sharesMap);
    saveContactsCache(lastSig, allContacts);

    $('ctDetailModal')?.classList.remove('open');
    showToast(`🗑️ Đã xóa data "${contact.name}".`);

    // Đồng bộ xóa luôn dòng tương ứng trên Google Sheet (nếu Apps Script đã cập nhật action delete)
    fetch(CONTACTS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      credentials: 'omit',
      body: JSON.stringify({
        action: 'delete',
        actorUsername: actor.username || '',
        contactKey,
        batchId: contact.batchId || '',
        phone: contact.phone || contact.rawPhone || '',
        name: contact.name || ''
      })
    }).catch(() => {});
  } catch (err) {
    showToast(`⚠️ Lỗi khi xóa data: ${err?.message || err}`);
  } finally {
    deletingKeys.delete(contactKey);
    renderAll();
  }
}

function openEditModal(contact) {
  if (!contact) return;
  const actor = resolveActiveActor();
  const claim = claimsMap[contact.key];
  const share = sharesMap[contact.key];
  if (!canEditContact(contact, actor, claim, share)) {
    showToast('⛔ Bạn chỉ có quyền chỉnh sửa data do mình nhập, được chia sẻ hoặc đã nhận!');
    return;
  }

  const modal = $('ctEditModal');
  if (!modal) return;

  if ($('ctEditModalSub')) {
    $('ctEditModalSub').textContent = `STT #${contact.stt} • Nhập bởi ${contact.enteredBy}${claim?.claimedBy ? ` • Đã nhận: ${claim.claimedBy}` : ''}`;
  }
  if ($('ctEditKeyInput')) $('ctEditKeyInput').value = contact.key;
  if ($('ctEditStatusInput')) $('ctEditStatusInput').value = contact.leadStatus || '';
  if ($('ctEditNameInput')) $('ctEditNameInput').value = contact.name || '';
  if ($('ctEditPhoneInput')) $('ctEditPhoneInput').value = contact.phone || contact.rawPhone || '';
  if ($('ctEditFanpageInput')) $('ctEditFanpageInput').value = contact.fanpage || '';
  if ($('ctEditAddressInput')) $('ctEditAddressInput').value = contact.address || '';
  if ($('ctEditNoteInput')) $('ctEditNoteInput').value = contact.note || '';

  const pillsWrap = $('ctEditStatusPills');
  if (pillsWrap) {
    const syncPillsActive = (val) => {
      const clean = String(val || '').trim().toLowerCase();
      pillsWrap.querySelectorAll('.ct-edit-pill').forEach(btn => {
        const pv = String(btn.getAttribute('data-status-val') || '').trim().toLowerCase();
        btn.classList.toggle('active', Boolean(clean && pv === clean));
      });
    };
    pillsWrap.innerHTML = CONTACT_LEAD_STATUSES.map(s => `
      <button type="button" class="ct-edit-pill" data-status-val="${escapeHtml(s.value)}">${escapeHtml(s.label)}</button>
    `).join('');
    syncPillsActive(contact.leadStatus || '');
    pillsWrap.querySelectorAll('.ct-edit-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-status-val') || '';
        if ($('ctEditStatusInput')) $('ctEditStatusInput').value = v;
        syncPillsActive(v);
      });
    });
    const statusInputEl = $('ctEditStatusInput');
    if (statusInputEl) {
      statusInputEl.oninput = (e) => syncPillsActive(e.target.value);
    }
  }

  modal.classList.add('open');
}

async function handleSaveContactEdit(event) {
  event.preventDefault();
  if (isSavingEdit) return;
  const contactKey = $('ctEditKeyInput')?.value || '';
  const contact = getVisibleContacts().find(c => c.key === contactKey);
  if (!contact) return;

  const actor = resolveActiveActor();
  const claim = claimsMap[contactKey];
  const share = sharesMap[contactKey];
  if (!canEditContact(contact, actor, claim, share)) {
    showToast('⛔ Bạn không có quyền chỉnh sửa data này.');
    return;
  }

  const name = ($('ctEditNameInput')?.value || '').trim();
  const rawPhone = ($('ctEditPhoneInput')?.value || '').trim();
  const phone = normalizeContactPhone(rawPhone);
  const fanpage = ($('ctEditFanpageInput')?.value || '').trim();
  const address = ($('ctEditAddressInput')?.value || '').trim();
  const note = ($('ctEditNoteInput')?.value || '').trim();
  const leadStatus = ($('ctEditStatusInput')?.value || '').trim();

  if (!name) {
    showToast('⚠️ Họ và tên không được để trống.');
    return;
  }
  if (!phone) {
    showToast('⚠️ Số điện thoại không hợp lệ.');
    return;
  }

  const saveBtn = $('ctEditSaveBtn');
  const origLabel = saveBtn ? saveBtn.textContent : '';
  isSavingEdit = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = '⏳ Đang lưu...';
  }

  try {
    const res = await supabaseSaveContactEdit({
      contactKey,
      editedBy: actor.username || 'admin',
      name,
      phone,
      address,
      fanpage,
      note,
      leadStatus
    });

    if (res?.edit) {
      editsMap[contactKey] = res.edit;
      saveEditsCache(editsMap);
    }

    $('ctEditModal')?.classList.remove('open');
    renderAll();

    if ($('ctDetailModal')?.classList.contains('open')) {
      const updated = getVisibleContacts().find(c => c.key === contactKey);
      if (updated) openDetailModal(updated);
    }

    showToast(`✅ Đã cập nhật data${leadStatus ? ` · "${leadStatus}"` : ''} cho "${name}".`);

    // Best-effort đồng bộ cập nhật về Google Sheet (khi Apps Script đã triển khai action update)
    fetch(CONTACTS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      credentials: 'omit',
      body: JSON.stringify({
        action: 'update',
        actorUsername: actor.username || '',
        contactKey,
        batchId: contact.batchId || '',
        oldPhone: contact.phone || contact.rawPhone || '',
        oldName: contact.name || '',
        name,
        phone,
        address,
        fanpage,
        note,
        leadStatus
      })
    }).catch(() => {});
  } catch (err) {
    showToast(`⚠️ Lỗi lưu chỉnh sửa: ${err?.message || err}`);
  } finally {
    isSavingEdit = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = origLabel;
    }
  }
}

function getRoleTagMeta(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'admin') return { label: 'Admin', cls: 'admin' };
  if (r === 'intern') return { label: 'Thực tập sinh', cls: 'intern' };
  return { label: 'Member', cls: 'member' };
}

function renderShareModalUsers(contact) {
  const listEl = $('ctShareUserList');
  const barEl = $('ctShareSelectedBar');
  const clearBtn = $('ctShareClearBtn');
  if (!listEl || !contact) return;

  const actor = resolveActiveActor();
  const existingRecipients = getContactShareRecipients(sharesMap[contact.key]);
  if (clearBtn) {
    clearBtn.style.display = existingRecipients.length > 0 ? 'inline-flex' : 'none';
  }

  if (barEl) {
    barEl.innerHTML = sharingDraft.selectedRecipient
      ? `✅ Người được chọn chia sẻ: <span style="color:#818cf8">${escapeHtml(sharingDraft.selectedRecipient)}</span>`
      : `⬜ Tích chọn <strong>1 tài khoản</strong> bên dưới để chia sẻ data này.`;
  }

  const q = ($('ctShareSearchInput')?.value || '').trim().toLowerCase();
  const filtered = (Array.isArray(shareableUsers) ? shareableUsers : []).filter(u => {
    const uname = String(u?.username || '').trim();
    if (!uname) return false;
    const isSelfOrOwner = isSameOwnerAccount(uname, actor.username) || isSameOwnerAccount(uname, contact.enteredBy);
    if (isSelfOrOwner && uname.toLowerCase() !== sharingDraft.selectedRecipient.toLowerCase()) return false;
    if (!q) return true;
    return `${uname} ${u.note || ''} ${u.role || ''}`.toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:20px;text-align:center;color:var(--ct-muted);font-size:12.5px">Không tìm thấy tài khoản webapp phù hợp.</div>`;
    return;
  }

  listEl.innerHTML = filtered.map(u => {
    const isSelected = sharingDraft.selectedRecipient.toLowerCase() === u.username.toLowerCase();
    const roleMeta = getRoleTagMeta(u.role);
    return `
      <button type="button" class="ct-share-user-row ${isSelected ? 'selected' : ''}" data-share-user="${escapeHtml(u.username)}">
        <span class="ct-share-user-main">
          <span class="ct-share-tick">${isSelected ? '✓' : ''}</span>
          <span style="min-width:0;display:grid">
            <span class="ct-share-user-name">${escapeHtml(u.username)}</span>
            ${u.note ? `<span class="ct-share-user-note">${escapeHtml(u.note)}</span>` : ''}
          </span>
        </span>
        <span class="ct-share-role-tag ${roleMeta.cls}">${escapeHtml(roleMeta.label)}</span>
      </button>
    `;
  }).join('');

  listEl.querySelectorAll('[data-share-user]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetUser = btn.getAttribute('data-share-user') || '';
      if (!targetUser) return;
      sharingDraft.selectedRecipient = (sharingDraft.selectedRecipient.toLowerCase() === targetUser.toLowerCase())
        ? ''
        : targetUser;
      renderShareModalUsers(contact);
    });
  });
}

async function openShareModal(contact) {
  if (!contact) return;
  const actor = resolveActiveActor();
  if (!canShareContact(contact, actor)) {
    showToast('⛔ Bạn chỉ có quyền chia sẻ data do tài khoản của mình nhập!');
    return;
  }

  const modal = $('ctShareModal');
  if (!modal) return;

  const existingRecipients = getContactShareRecipients(sharesMap[contact.key]);
  sharingDraft = {
    contactKey: contact.key,
    selectedRecipient: existingRecipients[0] || '',
    isSaving: false
  };

  if ($('ctShareKeyInput')) $('ctShareKeyInput').value = contact.key;
  if ($('ctShareSearchInput')) $('ctShareSearchInput').value = '';
  if ($('ctShareModalSub')) {
    $('ctShareModalSub').textContent = `${contact.name} · ${contact.phoneFormatted || contact.rawPhone || 'Chưa có SĐT'}`;
  }

  if (shareableUsers.length === 0) {
    shareableUsers = loadShareUsersCache();
  }
  renderShareModalUsers(contact);
  if (shareableUsers.length === 0 && $('ctShareUserList')) {
    $('ctShareUserList').innerHTML = `<div style="padding:20px;text-align:center;color:var(--ct-muted);font-size:12.5px">⏳ Đang tải danh sách tài khoản webapp...</div>`;
  }
  modal.classList.add('open');

  try {
    const remoteUsers = await supabaseListShareableWebappUsers();
    if (Array.isArray(remoteUsers) && remoteUsers.length > 0) {
      shareableUsers = remoteUsers;
      saveShareUsersCache(shareableUsers);
      if (sharingDraft.contactKey === contact.key && modal.classList.contains('open')) {
        renderShareModalUsers(contact);
      }
    }
  } catch (_) {}
}

async function commitShareSelection(clearAll = false) {
  if (sharingDraft.isSaving) return;
  const contactKey = $('ctShareKeyInput')?.value || sharingDraft.contactKey;
  const contact = getVisibleContacts().find(c => c.key === contactKey);
  if (!contact) return;

  const actor = resolveActiveActor();
  if (!canShareContact(contact, actor)) {
    showToast('⛔ Bạn không có quyền chia sẻ data này.');
    return;
  }

  const nextRecipients = clearAll
    ? []
    : (sharingDraft.selectedRecipient ? [sharingDraft.selectedRecipient] : []);

  if (!clearAll && nextRecipients.length === 0) {
    showToast('⚠️ Vui lòng tích chọn 1 tài khoản để chia sẻ.');
    return;
  }

  const saveBtn = $('ctShareSaveBtn');
  const clearBtn = $('ctShareClearBtn');
  const origSaveText = saveBtn ? saveBtn.textContent : '';
  sharingDraft.isSaving = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = '⏳ Đang lưu...';
  }
  if (clearBtn) clearBtn.disabled = true;

  try {
    const res = await supabaseSaveContactShare({
      contactKey,
      sharedWith: nextRecipients,
      sharedBy: actor.username || contact.enteredBy || 'admin',
      phone: contact.phone || contact.rawPhone || '',
      name: contact.name || ''
    });

    if (res?.share) {
      sharesMap[contactKey] = res.share;
    } else {
      delete sharesMap[contactKey];
    }
    saveSharesCache(sharesMap);

    $('ctShareModal')?.classList.remove('open');
    renderAll();

    if ($('ctDetailModal')?.classList.contains('open')) {
      const updated = getVisibleContacts().find(c => c.key === contactKey);
      if (updated) openDetailModal(updated);
    }

    if (nextRecipients.length > 0) {
      showToast(`🤝 Đã chia sẻ data "${contact.name}" cho ${nextRecipients.join(', ')}!`);
    } else {
      showToast(`🔓 Đã hủy chia sẻ data "${contact.name}".`);
    }
  } catch (err) {
    showToast(`⚠️ Lỗi chia sẻ data: ${err?.message || err}`);
  } finally {
    sharingDraft.isSaving = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = origSaveText || '🤝 Xác nhận chia sẻ';
    }
    if (clearBtn) clearBtn.disabled = false;
  }
}

function getCurrentFilters() {
  const { username, isAdmin } = resolveActiveActor();
  return {
    query: $('ctSearchInput')?.value || '',
    contributor: isAdmin ? selectedContributor : 'all',
    claimStatus: $('ctClaimFilter')?.value || 'all',
    leadStatus: $('ctStatusFilter')?.value || 'all',
    currentUser: username,
    isAdmin,
    fanpage: $('ctFanpageFilter')?.value || 'all',
    province: $('ctProvinceFilter')?.value || 'all',
    carrier: $('ctCarrierFilter')?.value || 'all',
    sort: $('ctSortSelect')?.value || 'newest',
    dateFrom: $('ctDateFrom')?.value || '',
    dateTo: $('ctDateTo')?.value || '',
    todayIso: getVietnamDateStr()
  };
}

function renderFilterOptions(summary, visibleContacts) {
  const { username, isAdmin } = resolveActiveActor();
  const chipsWrap = $('ctContributorChips');
  if (chipsWrap) {
    if (!isAdmin) {
      selectedContributor = 'all';
      const labelName = username || 'tài khoản của bạn';
      const sharedInCount = visibleContacts.filter(c => !isSameOwnerAccount(c.enteredBy, username)).length;
      const scopeSuffix = sharedInCount > 0 ? ` (+${sharedInCount} được chia sẻ)` : '';
      chipsWrap.innerHTML = `
        <span class="ct-chips-label">Phạm vi xem:</span>
        <span class="ct-chip active">🔒 Data của ${escapeHtml(labelName)}${escapeHtml(scopeSuffix)} <span class="ct-chip-count">${visibleContacts.length}</span></span>
      `;
    } else {
      const entries = Object.entries(summary.contributorCounts).sort((a, b) => b[1] - a[1]);
      if (selectedContributor !== 'all' && !summary.contributorCounts[selectedContributor]) {
        selectedContributor = 'all';
      }
      const pillsHtml = [
        `<button type="button" class="ct-chip ${selectedContributor === 'all' ? 'active' : ''}" data-contributor="all">Tất cả <span class="ct-chip-count">${summary.totalContacts}</span></button>`,
        ...entries.map(([name, cnt]) => `
          <button type="button" class="ct-chip ${selectedContributor === name ? 'active' : ''}" data-contributor="${escapeHtml(name)}">
            <span style="width:8px;height:8px;border-radius:50%;background:${hashColor(name)}"></span>
            <span>${escapeHtml(name)}</span>
            <span class="ct-chip-count">${cnt}</span>
          </button>
        `)
      ].join('');
      chipsWrap.innerHTML = `<span class="ct-chips-label">Người nhập:</span>${pillsHtml}`;
      chipsWrap.querySelectorAll('.ct-chip').forEach(btn => {
        btn.onclick = () => {
          selectedContributor = btn.getAttribute('data-contributor') || 'all';
          renderAll();
        };
      });
    }
  }

  const pageSel = $('ctFanpageFilter');
  if (pageSel) {
    const prev = pageSel.value || 'all';
    const fanpages = Object.keys(summary.fanpageCounts || {}).sort((a, b) => a.localeCompare(b, 'vi'));
    pageSel.innerHTML = `<option value="all">📢 Tất cả Fanpage (${fanpages.length})</option>` +
      fanpages.map(fp => `<option value="${escapeHtml(fp)}">${escapeHtml(fp)} (${summary.fanpageCounts[fp]})</option>`).join('');
    pageSel.value = fanpages.includes(prev) ? prev : 'all';
  }

  const provSel = $('ctProvinceFilter');
  if (provSel) {
    const prev = provSel.value || 'all';
    const provinces = Object.keys(summary.provinceCounts).sort((a, b) => a.localeCompare(b, 'vi'));
    provSel.innerHTML = `<option value="all">📍 Tất cả khu vực (${provinces.length})</option>` +
      provinces.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)} (${summary.provinceCounts[p]})</option>`).join('');
    provSel.value = provinces.includes(prev) ? prev : 'all';
  }

  const carrierSel = $('ctCarrierFilter');
  if (carrierSel) {
    const prev = carrierSel.value || 'all';
    const carriers = Array.from(new Set(visibleContacts.map(c => c.carrier).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'vi'));
    carrierSel.innerHTML = `<option value="all">📶 Tất cả nhà mạng</option>` +
      carriers.map(cr => `<option value="${escapeHtml(cr)}">${escapeHtml(cr)}</option>`).join('');
    carrierSel.value = carriers.includes(prev) ? prev : 'all';
  }

  const statusSel = $('ctStatusFilter');
  if (statusSel) {
    const prev = statusSel.value || 'all';
    const statusMap = summary.statusCounts || {};
    const allKnown = Array.from(new Set([
      ...CONTACT_LEAD_STATUSES.map(s => s.value),
      ...Object.keys(statusMap)
    ])).filter(s => statusMap[s] > 0);
    const unsetCount = visibleContacts.filter(c => !c.leadStatus).length;
    statusSel.innerHTML =
      `<option value="all">🔖 Tất cả tình trạng</option>` +
      `<option value="__unset__">⬜ Chưa cập nhật (${unsetCount})</option>` +
      allKnown.map(st => `<option value="${escapeHtml(st)}">${escapeHtml(getContactStatusMeta(st).label)} (${statusMap[st]})</option>`).join('');
    const valid = prev === 'all' || prev === '__unset__' || allKnown.includes(prev);
    statusSel.value = valid ? prev : 'all';
  }
}

function renderKPIs(summary, filteredCount) {
  if ($('ctKpiTotal')) $('ctKpiTotal').textContent = summary.totalContacts.toLocaleString('vi-VN');
  if ($('ctKpiUniquePhones')) {
    const baseText = `${summary.unclaimedCount.toLocaleString('vi-VN')} chưa nhận · ${summary.claimedCount.toLocaleString('vi-VN')} đã nhận`;
    $('ctKpiUniquePhones').innerHTML = summary.overdueCount > 0
      ? `${baseText} · <span style="color:#f87171;font-weight:700">🔴 ${summary.overdueCount.toLocaleString('vi-VN')} quá ${CONTACT_OVERDUE_DAYS} ngày</span>`
      : baseText;
  }
  if ($('ctKpiToday')) $('ctKpiToday').textContent = summary.todayCount.toLocaleString('vi-VN');
  if ($('ctKpiFilteredSub')) $('ctKpiFilteredSub').textContent = `Đang hiển thị: ${filteredCount.toLocaleString('vi-VN')} liên hệ`;
  if ($('ctKpiContributors')) $('ctKpiContributors').textContent = summary.contributorCount.toLocaleString('vi-VN');
  if ($('ctKpiProvinces')) $('ctKpiProvinces').textContent = summary.provinceCount.toLocaleString('vi-VN');

  const topEntry = Object.entries(summary.contributorCounts).sort((a, b) => b[1] - a[1])[0];
  if ($('ctKpiTopContributor')) {
    $('ctKpiTopContributor').textContent = topEntry ? `Nhiều nhất: ${topEntry[0]} (${topEntry[1]})` : 'Chưa có dữ liệu';
  }
}

function buildMapsUrl(contact) {
  if (!contact.address) return '#';
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(contact.address)}`;
}

function openDetailModal(contact) {
  if (!contact) return;
  const modal = $('ctDetailModal');
  if (!modal) return;
  const actor = resolveActiveActor();
  const claim = claimsMap[contact.key];
  const share = sharesMap[contact.key];
  const shareRecipients = getContactShareRecipients(share);
  const { isAdmin } = actor;
  if ($('ctModalName')) $('ctModalName').textContent = contact.name;
  if ($('ctModalSub')) $('ctModalSub').textContent = `STT #${contact.stt} • Nhập bởi ${contact.enteredBy}`;

  const todayIso = getVietnamDateStr();
  const ageDays = getContactAgeDays(contact, todayIso);
  const overdue = isContactOverdue(contact, todayIso);

  if ($('ctModalBody')) {
    const claimBoxHtml = claim?.claimedBy
      ? `
        <div class="ct-claim-locked-box">
          <div class="ct-claim-locked-main">
            <span class="ct-claim-checked-icon">✓</span>
            <div class="ct-claim-locked-info">
              <span class="ct-claim-locked-lbl">Người nhận data</span>
              <span class="ct-claim-locked-name">${escapeHtml(claim.claimedBy)}${claim.claimedAt ? ` • ${escapeHtml(formatClaimTime(claim.claimedAt))}` : ''}</span>
            </div>
          </div>
          <span class="ct-claim-lock-pill">🔒 Đã khóa</span>
        </div>
      `
      : `
        <button type="button" class="ct-claim-btn" id="ctModalClaimBtn">
          <span class="ct-claim-btn-left">
            <span class="ct-claim-check-box"></span>
            <span>Tích xác nhận nhận data này</span>
          </span>
          <span style="font-size:11.5px;color:var(--ct-muted)">Chưa có người nhận</span>
        </button>
      `;

    const shareBoxHtml = shareRecipients.length > 0
      ? `
        <div class="ct-detail-item" style="border-color:rgba(99,102,241,0.45);background:rgba(99,102,241,0.1)">
          <div class="ct-detail-lbl">Chia sẻ data</div>
          <div class="ct-detail-val" style="color:#818cf8">🤝 Đã chia sẻ tới: ${escapeHtml(shareRecipients.join(', '))}${share?.sharedBy ? ` <span style="font-size:11.5px;color:var(--ct-muted)">(bởi ${escapeHtml(share.sharedBy)})</span>` : ''}</div>
        </div>
      `
      : '';

    $('ctModalBody').innerHTML = `
      ${claimBoxHtml}
      ${shareBoxHtml}
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Số điện thoại (${escapeHtml(contact.carrier || 'Di động')})</div>
        <div class="ct-detail-val" style="color:#38bdf8;font-size:17px">${escapeHtml(contact.phoneFormatted || contact.rawPhone)}</div>
      </div>
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Địa chỉ</div>
        <div class="ct-detail-val">${escapeHtml(contact.address || 'Chưa cập nhật')}</div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div class="ct-detail-item">
          <div class="ct-detail-lbl">Fanpage / Trang</div>
          <div class="ct-detail-val" style="color:#fbbf24">${escapeHtml(contact.fanpage || 'Chưa ghi nhận')}</div>
        </div>
        <div class="ct-detail-item">
          <div class="ct-detail-lbl">Khu vực</div>
          <div class="ct-detail-val">${escapeHtml(contact.province || 'Chưa rõ')}</div>
        </div>
      </div>
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Tình trạng chăm sóc</div>
        <div class="ct-detail-val"><span class="ct-status-pill tone-${escapeHtml(getContactStatusMeta(contact.leadStatus).tone)}" style="width:auto;display:inline-flex">${escapeHtml(getContactStatusMeta(contact.leadStatus).label)}</span></div>
      </div>
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Ghi chú</div>
        <div class="ct-detail-val" style="color:#34d399;font-weight:600">${escapeHtml(contact.note || 'Chưa có ghi chú')}</div>
      </div>
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Ngày nhập</div>
        <div class="ct-detail-val">${escapeHtml(contact.dateDisplay || contact.rawDateNote || '--')}${contact.editedBy ? ` · <span style="color:#fbbf24;font-size:12px">Đã sửa bởi ${escapeHtml(contact.editedBy)}</span>` : ''}</div>
        ${overdue ? `<div class="ct-overdue-modal-alert">🔴 Đã cập nhật ${ageDays} ngày trước (quá ${CONTACT_OVERDUE_DAYS} ngày) — Cần kiểm tra và đưa ra phương án giải quyết.</div>` : ''}
      </div>
      <div class="ct-detail-item">
        <div class="ct-detail-lbl">Mã lần lưu (Google Sheet)</div>
        <div class="ct-detail-val" style="font-family:monospace;font-size:12px">${escapeHtml(contact.batchId || '--')}</div>
      </div>
    `;
    $('ctModalClaimBtn')?.addEventListener('click', async () => {
      await handleClaimContact(contact.key);
      const updatedContact = getVisibleContacts().find(x => x.key === contact.key);
      if (updatedContact) openDetailModal(updatedContact);
    });
  }

  if ($('ctModalActions')) {
    const cleanPhone = contact.phone || '';
    const allowEdit = canEditContact(contact, actor, claim, share);
    const allowShare = canShareContact(contact, actor);
    const allowDelete = canDeleteContact(contact, actor);
    const isDeleting = deletingKeys.has(contact.key);
    $('ctModalActions').innerHTML = `
      ${allowEdit ? `<button type="button" class="ct-act-link edit" id="ctModalEditBtn">✏️ Sửa / Tình trạng</button>` : ''}
      ${allowShare ? `<button type="button" class="ct-act-link" id="ctModalShareBtn" style="color:#818cf8;border-color:rgba(99,102,241,0.45)">🤝 ${shareRecipients.length > 0 ? 'Đổi chia sẻ' : 'Chia sẻ'}</button>` : ''}
      ${cleanPhone ? `<a class="ct-act-link zalo" href="https://zalo.me/${encodeURIComponent(cleanPhone)}" target="_blank" rel="noopener">💬 Nhắn Zalo</a>` : ''}
      ${cleanPhone ? `<a class="ct-act-link call" href="tel:${encodeURIComponent(cleanPhone)}">📞 Gọi ngay</a>` : ''}
      <button type="button" class="ct-act-link" id="ctModalCopyPhoneBtn">📋 Copy SĐT</button>
      ${contact.address ? `<a class="ct-act-link" href="${buildMapsUrl(contact)}" target="_blank" rel="noopener">🗺️ Bản đồ</a>` : ''}
      ${(isAdmin && claim?.claimedBy) ? `<button type="button" class="ct-act-link" id="ctModalUnlockClaimBtn" style="color:#f59e0b;border-color:rgba(245,158,11,0.4)">🔓 Mở khóa (Admin)</button>` : ''}
      ${allowDelete ? `<button type="button" class="ct-act-link danger" id="ctModalDeleteBtn" ${isDeleting ? 'disabled' : ''}>${isDeleting ? '⏳ Đang xóa...' : '🗑️ Xóa data'}</button>` : ''}
    `;
    $('ctModalEditBtn')?.addEventListener('click', () => openEditModal(contact));
    $('ctModalShareBtn')?.addEventListener('click', () => openShareModal(contact));
    $('ctModalCopyPhoneBtn')?.addEventListener('click', async () => {
      if (await copyText(contact.phone || contact.rawPhone)) {
        showToast(`✅ Đã copy SĐT: ${contact.phone || contact.rawPhone}`);
      }
    });
    $('ctModalUnlockClaimBtn')?.addEventListener('click', () => handleAdminReleaseClaim(contact.key));
    $('ctModalDeleteBtn')?.addEventListener('click', () => handleDeleteContact(contact.key));
  }

  modal.classList.add('open');
}

function renderClaimCardBlock(contact) {
  const claim = claimsMap[contact.key];
  const isClaiming = claimingKeys.has(contact.key);
  if (claim?.claimedBy) {
    const whenText = formatClaimTime(claim.claimedAt);
    return `
      <div class="ct-claim-locked-box" title="Đã được ${escapeHtml(claim.claimedBy)} xác nhận nhận data${whenText ? ` lúc ${escapeHtml(whenText)}` : ''}. Đã khóa để người khác không nhận trùng.">
        <div class="ct-claim-locked-main">
          <span class="ct-claim-checked-icon">✓</span>
          <div class="ct-claim-locked-info">
            <span class="ct-claim-locked-lbl">Đã nhận</span>
            <span class="ct-claim-locked-name">${escapeHtml(claim.claimedBy)}</span>
          </div>
        </div>
        <span class="ct-claim-lock-pill">🔒</span>
      </div>
    `;
  }
  return `
    <button type="button" class="ct-claim-btn" data-claim-key="${escapeHtml(contact.key)}" ${isClaiming ? 'disabled' : ''}>
      <span class="ct-claim-btn-left">
        <span class="ct-claim-check-box"></span>
        <span>${isClaiming ? '⏳ Đang nhận...' : 'Nhận data'}</span>
      </span>
    </button>
  `;
}

function renderShareCardBlock(contact, actor) {
  const share = sharesMap[contact.key];
  const recipients = getContactShareRecipients(share);
  const allowShare = canShareContact(contact, actor);

  if (allowShare) {
    const isShared = recipients.length > 0;
    const labelText = isShared ? `Chia sẻ: ${recipients.join(', ')}` : 'Chia sẻ data';
    const titleText = isShared
      ? `Đang chia sẻ cho ${recipients.join(', ')}. Bấm để đổi hoặc hủy chia sẻ.`
      : 'Tích chọn tài khoản webapp khác để chia sẻ data này';
    return `
      <button type="button" class="ct-share-btn ${isShared ? 'is-shared' : ''}" data-share-key="${escapeHtml(contact.key)}" title="${escapeHtml(titleText)}">
        <span class="ct-share-btn-left">
          <span class="ct-share-check-box">${isShared ? '✓' : ''}</span>
          <span class="ct-share-btn-text">${escapeHtml(labelText)}</span>
        </span>
      </button>
    `;
  }

  if (isContactSharedWithUser(share, actor.username)) {
    const sender = share?.sharedBy || contact.enteredBy || 'Đồng nghiệp';
    return `
      <div class="ct-share-incoming-badge" title="Data này được tài khoản ${escapeHtml(sender)} chia sẻ cho bạn">
        <span>📩</span>
        <span>Chia sẻ từ ${escapeHtml(sender)}</span>
      </div>
    `;
  }

  return '';
}

function renderContactsList(list, todayIso) {
  const cardsEl = $('ctCardsView');
  const emptyEl = $('ctEmptyState');
  if (!cardsEl || !emptyEl) return;

  if (list.length === 0) {
    cardsEl.hidden = true;
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;
  cardsEl.hidden = false;

  const actor = resolveActiveActor();
  cardsEl.innerHTML = list.map(c => {
    const claim = claimsMap[c.key];
    const share = sharesMap[c.key];
    const isClaimed = Boolean(claim?.claimedBy);
    const isNew = newlyArrivedKeys.has(c.key) || (c.dateIso && c.dateIso === todayIso);
    const ageDays = getContactAgeDays(c, todayIso);
    const isOverdue = isContactOverdue(c, todayIso);
    const flashClass = newlyArrivedKeys.has(c.key) ? 'ct-new-flash' : '';
    const claimedClass = isClaimed ? 'ct-claimed' : '';
    const overdueClass = isOverdue ? 'ct-overdue' : '';
    const cleanPhone = c.phone || '';
    const shortDate = c.dateDisplay ? c.dateDisplay.slice(0, 5) : '--';
    const allowEdit = canEditContact(c, actor, claim, share);
    const allowDelete = canDeleteContact(c, actor);
    const isDeleting = deletingKeys.has(c.key);
    const statusMeta = getContactStatusMeta(c.leadStatus);
    return `
      <article class="ct-card ${flashClass} ${claimedClass} ${overdueClass}" data-key="${escapeHtml(c.key)}">
        <div class="ct-card-top">
          <div class="ct-person">
            <div class="ct-avatar" style="background:${hashColor(c.name)}">${escapeHtml(c.initials)}</div>
            <div class="ct-person-meta">
              <h3 class="ct-person-name" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</h3>
              <div class="ct-person-sub">
                <span>#${c.stt}</span>
                ${c.province ? `<span class="ct-badge province">${escapeHtml(c.province)}</span>` : ''}
                ${c.carrier ? `<span class="ct-badge carrier">${escapeHtml(c.carrier)}</span>` : ''}
                ${isOverdue ? `<span class="ct-badge overdue-tag" title="Đã cập nhật ${ageDays} ngày trước (quá ${CONTACT_OVERDUE_DAYS} ngày) — cần phương án giải quyết">⚠️ Quá ${ageDays} ngày</span>` : (isNew ? `<span class="ct-badge new-tag">Mới</span>` : '')}
              </div>
            </div>
          </div>
        </div>

        <div class="ct-phone-box">
          <span class="ct-phone-num">${escapeHtml(c.phoneFormatted || c.rawPhone || 'Chưa có SĐT')}</span>
          <button type="button" class="ct-copy-mini" data-copy-phone="${escapeHtml(c.phone || c.rawPhone)}" title="Copy SĐT">📋</button>
        </div>

        <div class="ct-address-row" title="${escapeHtml(c.address || 'Chưa cập nhật địa chỉ')}">
          <span class="ct-address-pin">🏠</span>
          <span class="ct-address-text">${escapeHtml(c.address || 'Chưa cập nhật địa chỉ')}</span>
        </div>

        ${c.fanpage ? `
          <div class="ct-fanpage-row" title="Fanpage: ${escapeHtml(c.fanpage)}">
            <span>📢</span>
            <span class="ct-fanpage-text">${escapeHtml(c.fanpage)}</span>
          </div>
        ` : ''}

        ${c.leadStatus ? `
          <div class="ct-status-pill tone-${escapeHtml(statusMeta.tone)} ${allowEdit ? 'clickable' : ''}" ${allowEdit ? `data-edit-key="${escapeHtml(c.key)}" title="Bấm để chỉnh sửa / cập nhật tình trạng"` : `title="${escapeHtml(c.leadStatus)}"`}>${escapeHtml(statusMeta.label)}</div>
        ` : ''}

        ${c.note ? `
          <div class="ct-note-row" title="Ghi chú: ${escapeHtml(c.note)}">
            <span>📝</span>
            <span class="ct-note-text">${escapeHtml(c.note)}</span>
          </div>
        ` : ''}

        ${renderClaimCardBlock(c)}
        ${renderShareCardBlock(c, actor)}

        <div class="ct-card-meta">
          <span title="Người nhập: ${escapeHtml(c.enteredBy)}">👤 <strong>${escapeHtml(c.enteredBy)}</strong></span>
          <span class="${isOverdue ? 'ct-date-overdue' : ''}" title="${isOverdue ? `Ngày nhập: ${escapeHtml(c.dateDisplay || '--')} (Đã quá ${ageDays} ngày)` : `Ngày nhập: ${escapeHtml(c.dateDisplay || '--')}`}">${isOverdue ? '🔴 ' : ''}${escapeHtml(shortDate)}</span>
        </div>

        <div class="ct-card-actions">
          ${cleanPhone ? `<a class="ct-act-link zalo" href="https://zalo.me/${encodeURIComponent(cleanPhone)}" target="_blank" rel="noopener" title="Nhắn Zalo">💬 Zalo</a>` : ''}
          ${cleanPhone ? `<a class="ct-act-link call" href="tel:${encodeURIComponent(cleanPhone)}" title="Gọi ngay" style="flex:0 0 auto">📞</a>` : ''}
          ${allowEdit ? `<button type="button" class="ct-act-link edit" data-edit-key="${escapeHtml(c.key)}" title="Chỉnh sửa data / Cập nhật tình trạng" style="flex:0 0 auto">✏️</button>` : ''}
          <button type="button" class="ct-act-link" data-detail-key="${escapeHtml(c.key)}" title="Xem chi tiết" style="flex:0 0 auto">👁️</button>
          ${allowDelete ? `<button type="button" class="ct-act-link danger" data-delete-key="${escapeHtml(c.key)}" title="Xóa data này" ${isDeleting ? 'disabled' : ''} style="flex:0 0 auto">${isDeleting ? '⏳' : '🗑️'}</button>` : ''}
        </div>
      </article>
    `;
  }).join('');

  cardsEl.querySelectorAll('[data-claim-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-claim-key');
      if (key) handleClaimContact(key);
    });
  });

  cardsEl.querySelectorAll('[data-copy-phone]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const phoneVal = btn.getAttribute('data-copy-phone');
      if (await copyText(phoneVal)) {
        const old = btn.textContent;
        btn.classList.add('copied');
        btn.textContent = '✓';
        showToast(`✅ Đã copy SĐT: ${phoneVal}`);
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.textContent = old;
        }, 1500);
      }
    });
  });

  cardsEl.querySelectorAll('[data-edit-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-edit-key');
      const contact = getVisibleContacts().find(x => x.key === key);
      if (contact) openEditModal(contact);
    });
  });

  cardsEl.querySelectorAll('[data-detail-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-detail-key');
      const contact = getVisibleContacts().find(x => x.key === key);
      if (contact) openDetailModal(contact);
    });
  });

  cardsEl.querySelectorAll('[data-share-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-share-key');
      const contact = getVisibleContacts().find(x => x.key === key);
      if (contact) openShareModal(contact);
    });
  });

  cardsEl.querySelectorAll('[data-delete-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-delete-key');
      if (key) handleDeleteContact(key);
    });
  });
}

function renderAll() {
  const todayIso = getVietnamDateStr();
  const visibleContacts = getVisibleContacts();
  const summary = buildContactsSummary(visibleContacts, todayIso, claimsMap);
  renderFilterOptions(summary, visibleContacts);
  const filtered = filterContacts(visibleContacts, getCurrentFilters(), claimsMap, sharesMap);
  renderKPIs(summary, filtered.length);
  renderContactsList(filtered, todayIso);
}

function updateLiveStatusUI(errMsg = '') {
  const timeEl = $('ctLastSyncTime');
  const dotEl = $('ctLiveDot');
  if (dotEl) {
    dotEl.classList.toggle('paused', Boolean(errMsg));
  }
  if (!timeEl) return;
  if (errMsg) {
    timeEl.textContent = `⚠️ Lỗi đồng bộ: ${errMsg}`;
    return;
  }
  if (lastSyncAt) {
    const tStr = new Date(lastSyncAt).toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
    timeEl.textContent = `Đồng bộ gần nhất: ${tStr}`;
  } else {
    timeEl.textContent = 'Đang đồng bộ dữ liệu...';
  }
}

async function syncContactsFromSheet({ manual = false } = {}) {
  if (isSyncing) return;
  isSyncing = true;
  const refreshBtn = $('ctRefreshNowBtn');
  if (manual && refreshBtn) refreshBtn.textContent = '⏳ Đang đồng bộ...';

  try {
    const prevVisibleKeys = new Set(getVisibleContacts().map(c => c.key));
    const prevClaimsSig = JSON.stringify(claimsMap);
    const prevDeletedSig = JSON.stringify(deletedMap);
    const prevEditsSig = JSON.stringify(editsMap);
    const prevSharesSig = JSON.stringify(sharesMap);
    const [sheetResult, remoteClaims, remoteDeleted, remoteEdits, remoteShares] = await Promise.all([
      fetchGoogleSheetContacts(),
      supabaseListContactClaims().catch(() => null),
      supabaseListDeletedContacts().catch(() => null),
      supabaseListContactEdits().catch(() => null),
      supabaseListContactShares().catch(() => null)
    ]);
    const { sig, contacts } = sheetResult;
    const isInitialLoad = allContacts.length === 0 && prevVisibleKeys.size === 0;
    const sheetChanged = sig !== lastSig || contacts.length !== allContacts.length;
    const claimsChanged = remoteClaims !== null && JSON.stringify(remoteClaims) !== prevClaimsSig;
    const deletedChanged = remoteDeleted !== null && JSON.stringify(remoteDeleted) !== prevDeletedSig;
    const editsChanged = remoteEdits !== null && JSON.stringify(remoteEdits) !== prevEditsSig;
    const sharesChanged = remoteShares !== null && JSON.stringify(remoteShares) !== prevSharesSig;

    if (remoteClaims !== null) {
      claimsMap = remoteClaims;
      saveClaimsCache(claimsMap);
    }
    if (remoteDeleted !== null) {
      deletedMap = remoteDeleted;
      saveDeletedCache(deletedMap);
    }
    if (remoteEdits !== null) {
      editsMap = remoteEdits;
      saveEditsCache(editsMap);
    }
    if (remoteShares !== null) {
      sharesMap = remoteShares;
      saveSharesCache(sharesMap);
    }

    if (sheetChanged || claimsChanged || deletedChanged || editsChanged || sharesChanged) {
      const actor = resolveActiveActor();
      const nextVisible = filterContactsByPermission(
        applyContactEdits(filterDeletedContacts(contacts, deletedMap), editsMap),
        actor,
        sharesMap
      );
      if (!isInitialLoad && (sheetChanged || deletedChanged || sharesChanged)) {
        const added = nextVisible.filter(c => !prevVisibleKeys.has(c.key));
        if (added.length > 0) {
          added.forEach(c => newlyArrivedKeys.add(c.key));
          showToast(`✨ Vừa đồng bộ thêm ${added.length} liên hệ mới!`);
          setTimeout(() => {
            added.forEach(c => newlyArrivedKeys.delete(c.key));
          }, 15000);
        }
      }
      allContacts = filterDeletedContacts(contacts, deletedMap);
      lastSig = sig;
      saveContactsCache(sig, allContacts);
      renderAll();
    } else if (manual) {
      showToast('✓ Danh bạ đang ở bản mới nhất.');
    }

    lastSyncAt = Date.now();
    updateLiveStatusUI('');
  } catch (err) {
    console.warn('[Contacts] Lỗi đồng bộ Google Sheet:', err);
    updateLiveStatusUI(err.message);
    if (manual) showToast('⚠️ Không thể đồng bộ dữ liệu lúc này.');
  } finally {
    isSyncing = false;
    if (manual && refreshBtn) refreshBtn.textContent = '🔄 Đồng bộ ngay';
  }
}

function startAutoPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    syncContactsFromSheet({ manual: false });
  }, POLL_INTERVAL_MS);
}

function bindEvents() {
  $('ctRefreshNowBtn')?.addEventListener('click', () => syncContactsFromSheet({ manual: true }));

  ['ctSearchInput', 'ctClaimFilter', 'ctStatusFilter', 'ctFanpageFilter', 'ctProvinceFilter', 'ctCarrierFilter', 'ctSortSelect', 'ctDateFrom', 'ctDateTo'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener(id === 'ctSearchInput' ? 'input' : 'change', renderAll);
  });

  $('ctResetFilterBtn')?.addEventListener('click', () => {
    selectedContributor = 'all';
    if ($('ctSearchInput')) $('ctSearchInput').value = '';
    if ($('ctClaimFilter')) $('ctClaimFilter').value = 'all';
    if ($('ctStatusFilter')) $('ctStatusFilter').value = 'all';
    if ($('ctFanpageFilter')) $('ctFanpageFilter').value = 'all';
    if ($('ctProvinceFilter')) $('ctProvinceFilter').value = 'all';
    if ($('ctCarrierFilter')) $('ctCarrierFilter').value = 'all';
    if ($('ctSortSelect')) $('ctSortSelect').value = 'newest';
    if ($('ctDateFrom')) $('ctDateFrom').value = '';
    if ($('ctDateTo')) $('ctDateTo').value = '';
    renderAll();
  });

  $('ctCopyFilteredPhonesBtn')?.addEventListener('click', async () => {
    const list = filterContacts(getVisibleContacts(), getCurrentFilters(), claimsMap, sharesMap);
    const phones = Array.from(new Set(list.map(c => c.phone).filter(Boolean)));
    if (phones.length === 0) {
      showToast('⚠️ Không có SĐT nào trong danh sách đang lọc.');
      return;
    }
    if (await copyText(phones.join('\n'))) {
      showToast(`📋 Đã copy ${phones.length} số điện thoại đang lọc!`);
    }
  });

  $('ctExportExcelBtn')?.addEventListener('click', () => {
    const list = filterContacts(getVisibleContacts(), getCurrentFilters(), claimsMap, sharesMap);
    if (list.length === 0) {
      showToast('⚠️ Không có dữ liệu để xuất Excel.');
      return;
    }
    const headers = ['STT', 'Họ và tên', 'Số điện thoại', 'Nhà mạng', 'Địa chỉ', 'Khu vực', 'Fanpage', 'Tình trạng', 'Ghi chú', 'Người nhận data', 'Thời gian nhận', 'Chia sẻ tới', 'Người nhập', 'Ngày nhập', 'Mã lần lưu'];
    const rows = list.map(c => {
      const cl = claimsMap[c.key];
      const sharedRecipients = getContactShareRecipients(sharesMap[c.key]);
      return [
        c.stt,
        c.name,
        c.phone || c.rawPhone,
        c.carrier,
        c.address,
        c.province,
        c.fanpage || '',
        c.leadStatus || '',
        c.note || '',
        cl?.claimedBy || 'Chưa nhận',
        cl?.claimedAt ? formatClaimTime(cl.claimedAt) : '',
        sharedRecipients.join(', '),
        c.enteredBy,
        c.dateDisplay,
        c.batchId
      ];
    });
    const dateTag = new Date().toISOString().slice(0, 10);
    downloadXlsx(`Danh-ba-NTD-${dateTag}.xlsx`, 'DanhBa', headers, rows);
    showToast(`📥 Đã xuất ${list.length} liên hệ ra file Excel.`);
  });

  $('ctModalCloseBtn')?.addEventListener('click', () => $('ctDetailModal')?.classList.remove('open'));
  $('ctDetailModal')?.addEventListener('click', (e) => {
    if (e.target === $('ctDetailModal')) $('ctDetailModal').classList.remove('open');
  });

  $('ctEditCloseBtn')?.addEventListener('click', () => $('ctEditModal')?.classList.remove('open'));
  $('ctEditCancelBtn')?.addEventListener('click', () => $('ctEditModal')?.classList.remove('open'));
  $('ctEditModal')?.addEventListener('click', (e) => {
    if (e.target === $('ctEditModal')) $('ctEditModal').classList.remove('open');
  });
  $('ctEditForm')?.addEventListener('submit', handleSaveContactEdit);

  $('ctShareCloseBtn')?.addEventListener('click', () => $('ctShareModal')?.classList.remove('open'));
  $('ctShareCancelBtn')?.addEventListener('click', () => $('ctShareModal')?.classList.remove('open'));
  $('ctShareModal')?.addEventListener('click', (e) => {
    if (e.target === $('ctShareModal')) $('ctShareModal').classList.remove('open');
  });
  $('ctShareSearchInput')?.addEventListener('input', () => {
    const cKey = $('ctShareKeyInput')?.value || sharingDraft.contactKey;
    const contact = getVisibleContacts().find(c => c.key === cKey);
    if (contact) renderShareModalUsers(contact);
  });
  $('ctShareSaveBtn')?.addEventListener('click', () => commitShareSelection(false));
  $('ctShareClearBtn')?.addEventListener('click', () => commitShareSelection(true));

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      syncContactsFromSheet({ manual: false });
    }
  });
  window.addEventListener('focus', () => {
    if (Date.now() - lastSyncAt > 4000) {
      syncContactsFromSheet({ manual: false });
    }
  });
}

(() => {
  claimsMap = loadClaimsCache();
  deletedMap = loadDeletedCache();
  editsMap = loadEditsCache();
  sharesMap = loadSharesCache();
  shareableUsers = loadShareUsersCache();
  const cached = loadContactsCache();
  if (cached) {
    allContacts = filterDeletedContacts(cached.contacts, deletedMap);
    lastSig = cached.sig || '';
    lastSyncAt = cached.updatedAt || 0;
    renderAll();
    updateLiveStatusUI('');
  }

  try {
    chrome.storage?.local?.get('license', (res) => {
      if (res?.license?.username) {
        runtimeLicense = res.license;
        renderAll();
      }
    });
  } catch (_) {}

  bindEvents();
  syncContactsFromSheet({ manual: false });
  startAutoPolling();
})();
