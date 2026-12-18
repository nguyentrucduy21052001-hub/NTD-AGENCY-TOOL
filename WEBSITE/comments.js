/**
 * NTD Agency – Auto Comment on Own Group Posts (comments.js)
 */
import { enforceLicenseGate } from './license.js?v=20261217_1725';
await enforceLicenseGate();

import {
  DEFAULT_KEYWORD_GROUPS,
  parseKeywordList,
  expandKeywordsWithSynonyms,
  normalizePostCommentConfig,
  pickCommentTextForPost,
  buildKeywordSearchQueries
} from './comments_helper.js?v=20261218_0945';

const $ = id => document.getElementById(id);

let allAccounts = [];
let accountGroupsList = [];
let selectedIds = new Set();
let logsList = [];
let customKeywordGroups = [];
let currentMode = 'own_posts';

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(text) {
  const el = $('cmToast');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.remove('show'), 3600);
}

async function sendExtCommand(payload) {
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    return await window.chrome.runtime.sendToExtension(payload);
  }
  if (window.chrome?.runtime?.sendMessage) {
    return await window.chrome.runtime.sendMessage(payload);
  }
  return { ok: false, error: 'Chưa phát hiện Extension NTD Agency.' };
}

function hasUsableCookies(acc) {
  if (!acc) return false;
  if (acc.cookies && acc.cookies.trim()) return true;
  if (acc.type === 'fanpage' && acc.parentAccountId) {
    const parent = allAccounts.find(x => x.id === acc.parentAccountId);
    return Boolean(parent?.cookies && parent.cookies.trim());
  }
  return false;
}

function getFilteredAccounts() {
  const grp = $('cmGroupFilter')?.value || 'all';
  const kw = String($('cmAccSearch')?.value || '').trim().toLowerCase();
  return allAccounts.filter(acc => {
    if (!acc) return false;
    if (grp !== 'all' && (acc.accountGroup || 'Mặc định') !== grp) return false;
    if (kw && !String(acc.name || '').toLowerCase().includes(kw)) return false;
    return true;
  });
}

function renderGroupFilterOptions() {
  const sel = $('cmGroupFilter');
  if (!sel) return;
  const prev = sel.value || 'all';
  const names = new Set(['Mặc định']);
  for (const g of accountGroupsList) {
    if (g?.name) names.add(g.name);
    else if (typeof g === 'string') names.add(g);
  }
  for (const a of allAccounts) {
    if (a?.accountGroup) names.add(a.accountGroup);
  }
  sel.innerHTML = `<option value="all">Tất cả nhóm nick (${allAccounts.length})</option>` +
    Array.from(names).map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  sel.value = Array.from(sel.options).some(o => o.value === prev) ? prev : 'all';
}

function updateSelectedBadge() {
  const count = Array.from(selectedIds).filter(id => allAccounts.some(a => a.id === id)).length;
  if ($('cmSelectedCountBadge')) {
    $('cmSelectedCountBadge').textContent = `${count} nick đã chọn`;
  }
}

function renderAccountsList() {
  const wrap = $('cmAccList');
  if (!wrap) return;
  const list = getFilteredAccounts();
  if (!list.length) {
    wrap.innerHTML = '<div style="grid-column:1/-1;color:var(--cm-muted);font-size:12.5px">Không có tài khoản Facebook nào khớp bộ lọc.</div>';
    updateSelectedBadge();
    return;
  }

  wrap.innerHTML = list.map(acc => {
    const okCookie = hasUsableCookies(acc);
    const checked = selectedIds.has(acc.id);
    const icon = acc.type === 'fanpage' ? '📢' : '👤';
    const grp = acc.accountGroup || 'Mặc định';
    return `
      <label class="cm-acc-item ${checked ? 'selected' : ''}" data-acc-id="${escapeHtml(acc.id)}">
        <input type="checkbox" value="${escapeHtml(acc.id)}" ${checked ? 'checked' : ''} ${okCookie ? '' : 'disabled'}>
        <div class="cm-acc-meta">
          <span class="cm-acc-name" title="${escapeHtml(acc.name)}">${icon} ${escapeHtml(acc.name || 'Nick FB')}</span>
          <span class="cm-acc-sub">${escapeHtml(grp)} · ${okCookie ? 'Cookie OK' : '⚠️ Chưa có Cookie'}</span>
        </div>
      </label>
    `;
  }).join('');

  wrap.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = cb.value;
      if (cb.checked) selectedIds.add(id);
      else selectedIds.delete(id);
      cb.closest('.cm-acc-item')?.classList.toggle('selected', cb.checked);
      chrome.storage.local.set({ postCommentSelectedIds: Array.from(selectedIds) }).catch(() => {});
      updateSelectedBadge();
    });
  });
  updateSelectedBadge();
}

function syncModeUI(mode = currentMode) {
  currentMode = mode === 'keyword_search' ? 'keyword_search' : 'own_posts';
  const isKw = currentMode === 'keyword_search';
  const ownBtn = $('cmModeOwnBtn');
  const kwBtn = $('cmModeKeywordBtn');
  if (ownBtn) {
    ownBtn.classList.toggle('active', !isKw);
    ownBtn.setAttribute('aria-selected', !isKw ? 'true' : 'false');
  }
  if (kwBtn) {
    kwBtn.classList.toggle('active', isKw);
    kwBtn.setAttribute('aria-selected', isKw ? 'true' : 'false');
  }
  const kwCard = $('cmKeywordCard');
  if (kwCard) kwCard.hidden = !isKw;
  if ($('cmStartBtn')) {
    $('cmStartBtn').textContent = isKw
      ? '🎯 Bắt đầu Săn bài & CMT theo từ khóa'
      : '🚀 Bắt đầu CMT bài viết đã đăng';
  }
  updateQueryPreviewHint();
}

function appendKeywordsToTextarea(newKeywords = []) {
  const ta = $('cmSearchKeywords');
  if (!ta) return 0;
  const existing = parseKeywordList(ta.value || '');
  const merged = parseKeywordList([...existing, ...(Array.isArray(newKeywords) ? newKeywords : [])]);
  const addedCount = merged.length - existing.length;
  ta.value = merged.join('\n');
  updateQueryPreviewHint();
  saveConfigDebounced();
  return addedCount;
}

function renderKeywordGroupsBar() {
  const bar = $('cmKwGroupsBar');
  if (!bar) return;
  const allGroups = [
    ...DEFAULT_KEYWORD_GROUPS.map(g => ({ ...g, isCustom: false })),
    ...customKeywordGroups.map(g => ({ ...g, isCustom: true }))
  ];
  bar.innerHTML = allGroups.map(g => `
    <span class="cm-kw-chip ${g.isCustom ? 'custom' : ''}" data-kw-group-id="${escapeHtml(g.id)}" title="${escapeHtml((g.keywords || []).join(', '))}">
      <span>${escapeHtml(g.name)} (${(g.keywords || []).length})</span>
      ${g.isCustom ? `<button type="button" class="cm-kw-chip-del" data-kw-del-id="${escapeHtml(g.id)}" title="Xóa nhóm này">×</button>` : ''}
    </span>
  `).join('');

  bar.querySelectorAll('[data-kw-group-id]').forEach(chip => {
    chip.addEventListener('click', (e) => {
      const delBtn = e.target?.closest?.('[data-kw-del-id]');
      if (delBtn) {
        e.stopPropagation();
        const delId = delBtn.getAttribute('data-kw-del-id');
        customKeywordGroups = customKeywordGroups.filter(g => g.id !== delId);
        chrome.storage.local.set({ postCommentKeywordGroups: customKeywordGroups }).catch(() => {});
        renderKeywordGroupsBar();
        showToast('🗑️ Đã xóa nhóm từ khóa.');
        return;
      }
      const gid = chip.getAttribute('data-kw-group-id');
      const grp = allGroups.find(g => g.id === gid);
      if (!grp) return;
      const added = appendKeywordsToTextarea(grp.keywords || []);
      showToast(added > 0
        ? `✨ Đã thêm ${added} từ khóa từ nhóm "${grp.name}"!`
        : `ℹ️ Các từ khóa của nhóm "${grp.name}" đã có sẵn trong ô.`);
    });
  });
}

function updateQueryPreviewHint() {
  const hint = $('cmQueryPreviewHint');
  if (!hint) return;
  const expandSynonyms = $('cmExpandSynonymsCheck') ? Boolean($('cmExpandSynonymsCheck').checked) : true;
  const rawKeywords = parseKeywordList($('cmSearchKeywords')?.value || '');
  const queries = buildKeywordSearchQueries(
    $('cmSearchKeywords')?.value || '',
    $('cmSearchLocations')?.value || ''
  );
  if (!queries.length) {
    hint.textContent = 'Nhập từ khóa hoặc bấm chọn nhanh 1 nhóm từ khóa phía trên. Để trống khu vực để quét phủ toàn quốc.';
    return;
  }
  const preview = queries.slice(0, 4).map(q => `"${q}"`).join(', ');
  const more = queries.length > 4 ? ` (+${queries.length - 4} truy vấn khác)` : '';
  let synText = '';
  if (expandSynonyms) {
    const expanded = expandKeywordsWithSynonyms(rawKeywords, { enabled: true, maxPerGroup: 12 });
    const extra = expanded.slice(rawKeywords.length);
    if (extra.length > 0) {
      const extraPreview = extra.slice(0, 5).join(', ') + (extra.length > 5 ? ` (+${extra.length - 5} từ)` : '');
      synText = ` · 🧠 Tự khớp mở rộng: ${extraPreview}`;
    }
  }
  hint.textContent = `🔍 Sẽ tìm ${queries.length} truy vấn: ${preview}${more}${synText}.`;
}

function readConfigFromUI() {
  return normalizePostCommentConfig({
    mode: currentMode,
    commentText: $('cmCommentText')?.value || '',
    multiSampleMode: $('cmSampleMode')?.value || 'spintax_block',
    postCountPerAccount: $('cmPostCountInput')?.value || 10,
    gapMin: $('cmGapMinInput')?.value || 30,
    gapMax: $('cmGapMaxInput')?.value || 60,
    skipAlreadyCommented: Boolean($('cmSkipDoneCheck')?.checked),
    searchKeywords: $('cmSearchKeywords')?.value || '',
    searchLocations: $('cmSearchLocations')?.value || '',
    excludeKeywords: $('cmExcludeKeywords')?.value || '',
    expandSynonyms: $('cmExpandSynonymsCheck') ? Boolean($('cmExpandSynonymsCheck').checked) : true,
    recentOnly: $('cmRecentOnlyCheck') ? Boolean($('cmRecentOnlyCheck').checked) : true,
    maxPostAgeDays: $('cmMaxPostAgeDays') ? Number($('cmMaxPostAgeDays').value) : 2,
    dedupeAcrossAccounts: $('cmDedupeAcrossCheck') ? Boolean($('cmDedupeAcrossCheck').checked) : true
  });
}

function saveConfigDebounced() {
  clearTimeout(saveConfigDebounced._t);
  saveConfigDebounced._t = setTimeout(() => {
    chrome.storage.local.set({ postCommentConfig: readConfigFromUI() }).catch(() => {});
  }, 250);
}

function renderStatus(st = {}) {
  const running = Boolean(st?.running);
  if ($('cmStartBtn')) $('cmStartBtn').hidden = running;
  if ($('cmStopBtn')) $('cmStopBtn').hidden = !running;

  const pill = $('cmGlobalStatusPill');
  if (pill) {
    pill.textContent = running ? `🔄 Đang chạy: ${st.currentAccountName || '...'}` : 'Sẵn sàng';
    pill.classList.toggle('running', running);
  }

  const target = Math.max(0, Number(st?.targetPostsTotal) || 0);
  const done = Math.max(0, Number(st?.doneCount) || 0);
  const pct = target > 0 ? Math.min(100, Math.round((done / target) * 100)) : 0;

  if ($('cmKpiScanned')) $('cmKpiScanned').textContent = (st?.scannedPostsCount || 0).toLocaleString('vi-VN');
  if ($('cmKpiProgress')) $('cmKpiProgress').textContent = `${done}/${target}`;
  if ($('cmKpiSuccess')) $('cmKpiSuccess').textContent = (st?.successCount || 0).toLocaleString('vi-VN');
  if ($('cmKpiFail')) $('cmKpiFail').textContent = (st?.failCount || 0).toLocaleString('vi-VN');
  if ($('cmAccProgressTxt')) $('cmAccProgressTxt').textContent = `${st?.currentAccountIndex || 0}/${st?.totalAccounts || 0} nick`;
  if ($('cmProgressFill')) $('cmProgressFill').style.width = `${pct}%`;
  if ($('cmStepText') && st?.currentStep) $('cmStepText').textContent = st.currentStep;
}

function renderLogs() {
  const wrap = $('cmLogsList');
  if (!wrap) return;
  if (!logsList.length) {
    wrap.innerHTML = '<div style="text-align:center;padding:30px 10px;color:var(--cm-muted);font-size:13px">Chưa có lịch sử bình luận nào. Kết quả từng bài viết sẽ hiển thị trực tiếp tại đây.</div>';
    return;
  }

  wrap.innerHTML = logsList.slice(0, 120).map(item => {
    const st = item.status || 'info';
    const badge = st === 'success' ? '✅ Đã CMT' : (st === 'skipped' ? '⏭️ Bỏ qua' : (st === 'blocked' ? '⛔ Rate Limit' : '❌ Lỗi'));
    const timeStr = item.at ? new Date(item.at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
    return `
      <div class="cm-log-item ${escapeHtml(st)}">
        <div class="cm-log-head">
          <span>${escapeHtml(item.accountName || 'Nick FB')}${item.searchQuery ? ` · 🔍 ${escapeHtml(item.searchQuery)}` : ''}${item.postTimeLabel ? ` · ⏱️ ${escapeHtml(item.postTimeLabel)}` : ''}${item.groupName ? ` · 📌 ${escapeHtml(item.groupName)}` : ''}</span>
          <span>${badge}</span>
        </div>
        ${item.commentText ? `<div class="cm-log-body">💬 "${escapeHtml(item.commentText)}"</div>` : ''}
        <div class="cm-log-foot">
          <span>🕒 ${escapeHtml(timeStr)} ${item.note ? `· ${escapeHtml(item.note)}` : ''}</span>
          ${item.postUrl ? `<a href="${escapeHtml(item.postUrl)}" target="_blank" rel="noopener">🔗 Xem bài viết</a>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

async function init() {
  const st = await chrome.storage.local.get([
    'accounts',
    'accountGroupsList',
    'postCommentConfig',
    'postCommentSelectedIds',
    'postCommentStatus',
    'postCommentLogs',
    'postCommentKeywordGroups'
  ]);

  allAccounts = Array.isArray(st.accounts) ? st.accounts : [];
  accountGroupsList = Array.isArray(st.accountGroupsList) ? st.accountGroupsList : [];
  if (Array.isArray(st.postCommentSelectedIds)) {
    selectedIds = new Set(st.postCommentSelectedIds);
  }
  logsList = Array.isArray(st.postCommentLogs) ? st.postCommentLogs : [];
  customKeywordGroups = Array.isArray(st.postCommentKeywordGroups) ? st.postCommentKeywordGroups : [];

  if (st.postCommentConfig) {
    const cfg = normalizePostCommentConfig(st.postCommentConfig);
    currentMode = cfg.mode;
    if ($('cmCommentText')) $('cmCommentText').value = cfg.commentText;
    if ($('cmSampleMode')) $('cmSampleMode').value = cfg.multiSampleMode;
    if ($('cmPostCountInput')) $('cmPostCountInput').value = cfg.postCountPerAccount;
    if ($('cmGapMinInput')) $('cmGapMinInput').value = cfg.gapMin;
    if ($('cmGapMaxInput')) $('cmGapMaxInput').value = cfg.gapMax;
    if ($('cmSkipDoneCheck')) $('cmSkipDoneCheck').checked = cfg.skipAlreadyCommented;
    if ($('cmSearchKeywords')) $('cmSearchKeywords').value = cfg.searchKeywords;
    if ($('cmSearchLocations')) $('cmSearchLocations').value = cfg.searchLocations;
    if ($('cmExcludeKeywords')) $('cmExcludeKeywords').value = cfg.excludeKeywords;
    if ($('cmExpandSynonymsCheck')) $('cmExpandSynonymsCheck').checked = cfg.expandSynonyms;
    if ($('cmRecentOnlyCheck')) $('cmRecentOnlyCheck').checked = cfg.recentOnly;
    if ($('cmMaxPostAgeDays')) $('cmMaxPostAgeDays').value = String(cfg.maxPostAgeDays);
    if ($('cmDedupeAcrossCheck')) $('cmDedupeAcrossCheck').checked = cfg.dedupeAcrossAccounts;
  }
  renderKeywordGroupsBar();
  syncModeUI(currentMode);

  renderGroupFilterOptions();
  renderAccountsList();
  renderStatus(st.postCommentStatus || {});
  renderLogs();

  // Lấy thêm state mới nhất từ Extension nếu chạy trên Webapp
  const isWeb = typeof window !== 'undefined' && (!window.chrome?.runtime?.id || window.chrome.runtime.id === 'ntd-agency-webapp');
  if (isWeb && window.chrome?.runtime?.sendToExtension) {
    try {
      const ext = await window.chrome.runtime.sendToExtension({ type: 'GET_STATE', probe: true, timeoutMs: 2500 });
      if (ext?.ok) {
        if (Array.isArray(ext.accounts) && ext.accounts.length > 0) {
          const { mergeAccountLists } = await import('./supabase.js?v=20261217_1725');
          allAccounts = mergeAccountLists(allAccounts, ext.accounts, false);
          renderGroupFilterOptions();
          renderAccountsList();
        }
        if (ext.postCommentStatus) renderStatus(ext.postCommentStatus);
      }
      const stRes = await sendExtCommand({ type: 'POST_COMMENT_GET_STATUS' }).catch(() => null);
      if (stRes?.ok) {
        if (stRes.status) renderStatus(stRes.status);
        if (Array.isArray(stRes.logs) && stRes.logs.length > 0) {
          logsList = stRes.logs;
          chrome.storage.local.set({ postCommentLogs: logsList }).catch(() => {});
          renderLogs();
        }
      }
    } catch (_) {}
  }
}

$('cmGroupFilter')?.addEventListener('change', renderAccountsList);
$('cmAccSearch')?.addEventListener('input', renderAccountsList);

$('cmSelectAllBtn')?.addEventListener('click', () => {
  for (const a of getFilteredAccounts()) {
    if (hasUsableCookies(a)) selectedIds.add(a.id);
  }
  chrome.storage.local.set({ postCommentSelectedIds: Array.from(selectedIds) }).catch(() => {});
  renderAccountsList();
});

$('cmClearSelBtn')?.addEventListener('click', () => {
  selectedIds.clear();
  chrome.storage.local.set({ postCommentSelectedIds: [] }).catch(() => {});
  renderAccountsList();
});

['cmCommentText', 'cmSampleMode', 'cmPostCountInput', 'cmGapMinInput', 'cmGapMaxInput', 'cmSkipDoneCheck', 'cmSearchKeywords', 'cmSearchLocations', 'cmExcludeKeywords', 'cmExpandSynonymsCheck', 'cmRecentOnlyCheck', 'cmMaxPostAgeDays', 'cmDedupeAcrossCheck'].forEach(id => {
  const isText = ['cmCommentText', 'cmSearchKeywords', 'cmSearchLocations', 'cmExcludeKeywords'].includes(id);
  $(id)?.addEventListener(isText ? 'input' : 'change', () => {
    if (id === 'cmSearchKeywords' || id === 'cmSearchLocations' || id === 'cmExpandSynonymsCheck') updateQueryPreviewHint();
    saveConfigDebounced();
  });
});

document.querySelectorAll('[data-cm-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    syncModeUI(btn.getAttribute('data-cm-mode') || 'own_posts');
    saveConfigDebounced();
  });
});

$('cmKwClearBtn')?.addEventListener('click', () => {
  if ($('cmSearchKeywords')) $('cmSearchKeywords').value = '';
  updateQueryPreviewHint();
  saveConfigDebounced();
  showToast('🧹 Đã xóa danh sách từ khóa mục tiêu.');
});

$('cmKwSaveGroupToggleBtn')?.addEventListener('click', () => {
  const row = $('cmKwSaveGroupRow');
  if (!row) return;
  row.hidden = !row.hidden;
  if (!row.hidden) $('cmKwNewGroupName')?.focus();
});

$('cmKwSaveGroupCancelBtn')?.addEventListener('click', () => {
  if ($('cmKwSaveGroupRow')) $('cmKwSaveGroupRow').hidden = true;
  if ($('cmKwNewGroupName')) $('cmKwNewGroupName').value = '';
});

$('cmKwSaveGroupConfirmBtn')?.addEventListener('click', async () => {
  const name = String($('cmKwNewGroupName')?.value || '').trim();
  const kws = parseKeywordList($('cmSearchKeywords')?.value || '');
  if (!name) {
    showToast('⚠️ Vui lòng nhập tên nhóm từ khóa.');
    $('cmKwNewGroupName')?.focus();
    return;
  }
  if (!kws.length) {
    showToast('⚠️ Hãy nhập ít nhất 1 từ khóa trong ô trước khi lưu thành nhóm.');
    $('cmSearchKeywords')?.focus();
    return;
  }
  const newGrp = { id: 'custom_' + Date.now(), name, keywords: kws };
  customKeywordGroups = [...customKeywordGroups, newGrp];
  await chrome.storage.local.set({ postCommentKeywordGroups: customKeywordGroups }).catch(() => {});
  renderKeywordGroupsBar();
  if ($('cmKwSaveGroupRow')) $('cmKwSaveGroupRow').hidden = true;
  if ($('cmKwNewGroupName')) $('cmKwNewGroupName').value = '';
  showToast(`💾 Đã lưu nhóm "${name}" (${kws.length} từ khóa)!`);
});

$('cmPreviewSpinBtn')?.addEventListener('click', () => {
  const cfg = readConfigFromUI();
  const preview = pickCommentTextForPost(cfg.commentText, cfg.multiSampleMode);
  const box = $('cmSpinPreviewBox');
  if (!box) return;
  if (!preview) {
    box.hidden = true;
    showToast('⚠️ Chưa có nội dung bình luận để xem thử.');
    return;
  }
  box.textContent = `💬 Mẫu xoay vòng: ${preview}`;
  box.hidden = false;
});

$('cmStartBtn')?.addEventListener('click', async () => {
  const ids = Array.from(selectedIds).filter(id => {
    const acc = allAccounts.find(a => a.id === id);
    return acc && hasUsableCookies(acc);
  });
  if (!ids.length) {
    showToast('⚠️ Vui lòng chọn ít nhất 1 tài khoản Facebook có Cookie hợp lệ.');
    return;
  }
  const config = readConfigFromUI();
  if (config.mode === 'keyword_search' && !buildKeywordSearchQueries(config.searchKeywords, config.searchLocations).length) {
    showToast('⚠️ Vui lòng nhập ít nhất 1 từ khóa mục tiêu để săn bài (VD: khai trương, chuyển nhà).');
    $('cmSearchKeywords')?.focus();
    return;
  }
  if (!config.commentText) {
    showToast('⚠️ Vui lòng nhập nội dung bình luận.');
    $('cmCommentText')?.focus();
    return;
  }
  await chrome.storage.local.set({ postCommentConfig: config }).catch(() => {});

  try {
    const res = await sendExtCommand({
      type: 'POST_COMMENT_START',
      accountIds: ids,
      config,
      accounts: allAccounts
    });
    if (res?.ok) {
      showToast(`🚀 Đã bắt đầu CMT tối đa ${config.postCountPerAccount} bài/nick (${ids.length} nick)!`);
    } else {
      alert(res?.error || 'Không khởi động được tiến trình CMT bài viết. Hãy kiểm tra Extension bản mới nhất.');
    }
  } catch (e) {
    alert('❌ Lỗi kết nối Extension: ' + (e?.message || e));
  }
});

$('cmStopBtn')?.addEventListener('click', async () => {
  await sendExtCommand({ type: 'POST_COMMENT_STOP' }).catch(() => {});
  showToast('⏹️ Đang dừng tiến trình CMT bài viết...');
});

$('cmClearLogsBtn')?.addEventListener('click', async () => {
  logsList = [];
  await chrome.storage.local.set({ postCommentLogs: [] }).catch(() => {});
  await sendExtCommand({ type: 'POST_COMMENT_CLEAR_LOGS' }).catch(() => {});
  renderLogs();
  showToast('🧹 Đã xóa nhật ký hiển thị.');
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.postCommentStatus) {
    renderStatus(changes.postCommentStatus.newValue || {});
  }
  if (changes.postCommentLogs) {
    logsList = Array.isArray(changes.postCommentLogs.newValue) ? changes.postCommentLogs.newValue : [];
    renderLogs();
  }
  if (changes.accounts) {
    allAccounts = Array.isArray(changes.accounts.newValue) ? changes.accounts.newValue : [];
    renderGroupFilterOptions();
    renderAccountsList();
  }
});

chrome.runtime?.onMessage?.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'POST_COMMENT_PROGRESS' && msg.status) renderStatus(msg.status);
  if (msg.type === 'POST_COMMENT_DONE' && msg.status) {
    renderStatus(msg.status);
    if (Array.isArray(msg.logs)) {
      logsList = msg.logs;
      chrome.storage.local.set({ postCommentLogs: logsList }).catch(() => {});
      renderLogs();
    }
    showToast(`✅ Hoàn tất CMT bài viết: ${msg.status.successCount || 0} thành công!`);
  }
  if (msg.type === 'POST_COMMENT_LOG' && Array.isArray(msg.logs)) {
    logsList = msg.logs;
    renderLogs();
  }
});

init();
