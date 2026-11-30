import { getGroupKey, normalizeGroupUrl, validate } from './core.js';
import { formatLocalDateStr, formatLocalTimeHM } from './post_schedule_helper.js';

export function normalizeAgentKeywords(value) {
  if (!Array.isArray(value)) return [];
  const words = new Map();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const word = item.normalize('NFC').trim().replace(/\s+/g, ' ');
    const key = word.toLocaleLowerCase('vi');
    if (word && word.length <= 120 && !words.has(key)) words.set(key, word);
  }
  return [...words.values()];
}

export async function runAgentWorkflow(options, actions) {
  const { brief, runMode } = options;
  if (!brief?.offer?.trim()) throw new Error('Hãy nhập sản phẩm hoặc dịch vụ.');
  if (!['prepare', 'preview', 'auto'].includes(runMode)) throw new Error('Chế độ chiến dịch không hợp lệ.');
  if (runMode !== 'prepare' && !options.accountId) throw new Error('Hãy chọn tài khoản dùng để đăng.');

  actions.update({ stage: 'research' });
  const keywords = normalizeAgentKeywords(await actions.research(brief));
  if (!keywords.length) throw new Error('Agent phân tích chưa trả về từ khóa hợp lệ.');

  actions.update({ stage: 'content', keywords });
  const draft = await actions.write(brief, keywords);
  const content = typeof draft === 'string' ? draft.trim() : '';
  if (!content || content.length > 20_000) throw new Error('Agent content chưa trả về bài viết hợp lệ.');

  actions.update({ stage: 'scan', content });
  const links = await actions.scan(keywords);
  actions.update({ stage: 'scanned', links });
  if (runMode === 'prepare' || !links.length) return;

  actions.update({ stage: 'publish' });
  const receipt = await actions.publish({ content, links, options });
  actions.update({ stage: 'queued', receipt });
}

export function scanWithRunner({ runtime, send, keywords, filters, historyKeys, categoryKeys, onProgress, timeoutMs = 30 * 60_000 }) {
  return new Promise((resolve, reject) => {
    const discovered = new Map();
    const expected = new Set(keywords.map(keyword => keyword.toLocaleLowerCase('vi')));
    const startTitle = `Bắt đầu quét ${keywords.length} từ khóa...`;
    const startKeywords = `Danh sách: ${keywords.slice(0, 3).map(keyword => `"${keyword}"`).join(', ')}`;
    let acknowledged = false;
    let started = false;
    let completion;
    let settled = false;

    function finish(error, links) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(startTimeout);
      runtime.onMessage.removeListener(receive);
      if (error) reject(error);
      else resolve(links);
    }

    function settleScan() {
      if (!acknowledged || !completion) return;
      if (completion.stopped || completion.error) {
        return finish(new Error('Lượt quét đã dừng hoặc gặp lỗi.'));
      }
      if (completion.totalFound !== discovered.size) {
        return finish(new Error('Runner chưa chuyển đủ kết quả nhóm. Hãy kiểm tra tiến độ trong NTD Agency.'));
      }
      const eligible = [...discovered.values()].filter(group => {
        if (filters.filterMode === 'free_only') return group.approvalStatus === 'free';
        if (filters.filterMode === 'approval_only') return group.approvalStatus === 'approval';
        return !['private', 'admin_only'].includes(group.approvalStatus);
      });
      finish(null, eligible.map(group => group.url));
    }

    function receive(message) {
      if (!message) return;
      if (!started) {
        if (message.type === 'GROUP_SEARCH_PROGRESS' && message.title === startTitle && message.detail?.startsWith(startKeywords)) {
          started = true;
          clearTimeout(startTimeout);
          onProgress(0);
        }
        return;
      }
      if (message.type === 'GROUP_SEARCH_ITEM') {
        const group = message.group;
        if (typeof group?.keyword !== 'string' || !expected.has(group.keyword.toLocaleLowerCase('vi'))) return;
        const url = normalizeGroupUrl(group.url);
        if (url) discovered.set(getGroupKey(url), { ...group, url });
      } else if (message.type === 'GROUP_SEARCH_STATUS_UPDATE') {
        const group = discovered.get(getGroupKey(message.url));
        if (group) group.approvalStatus = message.approvalStatus;
      } else if (message.type === 'GROUP_SEARCH_PROGRESS') {
        onProgress(discovered.size);
      } else if (message.type === 'GROUP_SEARCH_DONE') {
        completion = message;
        settleScan();
      }
    }

    const timeout = setTimeout(() => finish(new Error('Runner chưa trả kết quả quét. Kiểm tra lượt quét hiện tại trước khi chạy lại.')), timeoutMs);
    const startTimeout = setTimeout(() => finish(new Error('Runner chưa xác nhận bắt đầu đúng bộ từ khóa. Kiểm tra các lượt quét đang chạy.')), Math.min(25_000, timeoutMs));
    runtime.onMessage.addListener(receive);
    Promise.resolve().then(() => send({
      type: 'GROUP_SEARCH_START',
      params: { ...filters, keywords, dedupeHistory: true, dedupeCategories: true, dedupeName: true, historyKeys, categoryKeys }
    })).then(reply => {
      if (!reply?.ok || reply.webFallback || reply.alreadyRunning) {
        return finish(new Error(reply?.error || 'Runner chưa tiếp nhận lượt quét nhóm.'));
      }
      acknowledged = true;
      settleScan();
    }, error => finish(error));
  });
}

export function makeAgentJob({ id, content, links, accountId, mode, settings, label, now = Date.now() }) {
  const text = links.join('\n');
  const payloadSnapshot = validate({
    text: content,
    links: text,
    groupSourceMode: 'categories',
    accountGroups: { [accountId]: text },
    slotAccountGroups: { [accountId]: text },
    targetAccountIds: [accountId],
    posts: [{ id: 1, text: content, picture: null, background: null, postLinkMode: false }],
    accountOrder: 'sequential',
    mode,
    gapMin: settings.gapMin,
    gapMax: settings.gapMax,
    enableBreak: settings.enableBreak,
    breakAfter: settings.breakAfter,
    breakMinutes: settings.breakMinutes,
    maxPosts: settings.maxPosts,
    enableDailyLimit: settings.enableDailyLimit,
    dailyLimit: settings.dailyLimit,
    accountDailyLimits: settings.accountDailyLimits,
    randomTag: false,
    humanBehavior: false,
  });
  const nextRunAt = now + 30_000;
  const time = new Date(nextRunAt);
  return {
    id, batchId: id, label, scheduleType: 'once', dispatchMode: 'per_slot', enabled: true,
    state: 'waiting', createdAt: now, nextRunAt, runAt: nextRunAt,
    dateStr: formatLocalDateStr(time), timeHM: formatLocalTimeHM(time),
    groupCount: links.length, accountCount: 1, postSummary: 'Bài viết từ AI', payloadSnapshot,
  };
}
