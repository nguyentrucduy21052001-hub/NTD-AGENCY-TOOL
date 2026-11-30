import { getAllPostedGroupKeys, getGroupKey } from './core.js';
import { makeAgentJob, runAgentWorkflow, scanWithRunner } from './agent-workflow.js';

const stages = {
  research: 'Agent phân tích đang đề xuất từ khóa…',
  content: 'Agent content đang soạn bài…',
  scan: 'NTD Agency đang quét nhóm…',
  scanned: 'Đã chuẩn bị bài viết và danh sách nhóm.',
  publish: 'Agent đăng bài đang chuyển chiến dịch tới Runner…',
  queued: 'Runner đã nhận chiến dịch. Theo dõi trong Lịch đăng và Tiến độ & Báo cáo.',
};

async function callAi(apiKey, phase, brief, keywords) {
  const response = await fetch('/api/agent-ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ phase, brief, keywords }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Webapp chưa kết nối được dịch vụ AI.');
  return data;
}

export function mountAgentOffice({ getSettings, checkLicense, isAccountRateLimited, refreshSchedule }) {
  const root = document.getElementById('ntdAgentOffice');
  if (!root || !['http:', 'https:'].includes(location.protocol)) return;

  const form = root.querySelector('form');
  const submit = form.querySelector('button[type="submit"]');
  const credentials = form.elements.apiKey;
  const account = form.elements.accountId;
  const runMode = form.elements.runMode;
  const progress = root.querySelector('[role="status"]');
  const keywordsOutput = root.querySelector('[data-output="keywords"]');
  const contentOutput = root.querySelector('[data-output="content"]');
  const groupsOutput = root.querySelector('[data-output="groups"]');
  const runtime = chrome.runtime;
  const send = message => runtime.sendToExtension(message);
  let running = false;

  async function listAccounts() {
    const { accounts = [] } = await chrome.storage.local.get('accounts');
    return accounts.filter(item => item?.id && !isAccountRateLimited(item));
  }

  async function refreshAccounts() {
    const selected = account.value;
    const accounts = await listAccounts();
    account.replaceChildren(new Option('Chọn tài khoản hoặc Fanpage', ''), ...accounts.map(item => new Option(item.name || item.id, item.id)));
    if (accounts.some(item => item.id === selected)) account.value = selected;
  }

  function updateRunMode() {
    account.disabled = runMode.value === 'prepare';
    account.required = runMode.value !== 'prepare';
    submit.textContent = runMode.value === 'auto' ? 'Quét và đăng tự động' : runMode.value === 'preview' ? 'Chạy thử chiến dịch' : 'Chuẩn bị chiến dịch';
    root.querySelector('[data-autorun]').hidden = runMode.value !== 'auto';
  }

  function update({ stage, keywords, content, links, receipt }) {
    progress.textContent = stages[stage];
    if (keywords) keywordsOutput.value = keywords.join('\n');
    if (content) contentOutput.value = content;
    if (links) {
      groupsOutput.value = links.join('\n');
      progress.textContent = links.length ? `Đã tìm được ${links.length} nhóm theo bộ lọc.` : 'Không có nhóm phù hợp. Chiến dịch chưa được gửi.';
    }
    if (receipt) progress.textContent = `${stages.queued} ${receipt.groupCount} nhóm đã được chuyển tới hàng đợi.`;
  }

  async function verifyRunner() {
    if (!await checkLicense()) throw new Error('Hãy đăng nhập NTD Agency trước khi chạy agent.');
    if (typeof runtime.sendToExtension !== 'function' || document.documentElement.dataset.ntdExtensionConnected !== 'true') {
      throw new Error('Mở panel này trong Chrome đang kết nối NTD Agency Runner.');
    }
    const status = await send({ type: 'GROUP_SEARCH_GET_STATUS', probe: true });
    if (!status?.ok || status.webFallback || typeof status.running !== 'boolean') throw new Error('Runner hiện tại chưa hỗ trợ quét nhóm từ webapp.');
    if (status.running) throw new Error('Runner đang quét nhóm. Hãy đợi lượt hiện tại hoàn tất.');
  }

  async function scan(keywords, filters) {
    const { scannedGroupHistory = [], groupCategories = [] } = await chrome.storage.local.get(['scannedGroupHistory', 'groupCategories']);
    const posted = await getAllPostedGroupKeys();
    const historyKeys = [...new Set([...scannedGroupHistory, ...posted])];
    const categoryKeys = [...new Set(groupCategories.flatMap(category => String(category?.links || '').split(/\r?\n/).map(getGroupKey).filter(Boolean)))];
    await verifyRunner();
    return scanWithRunner({
      runtime, send, keywords, filters, historyKeys, categoryKeys,
      onProgress: count => { progress.textContent = `NTD Agency đang quét nhóm · ${count} nhóm tìm thấy`; },
    });
  }

  async function publish({ content, links, options }) {
    if (!await checkLicense()) throw new Error('Phiên đăng nhập NTD Agency đã hết hạn.');
    const chosen = (await listAccounts()).find(item => item.id === options.accountId);
    if (!chosen) throw new Error('Tài khoản đã chọn hiện không khả dụng.');
    const runnerState = await send({ type: 'GET_STATE' });
    if (!runnerState?.ok || !Array.isArray(runnerState.accounts)) throw new Error('Chưa đọc được danh sách tài khoản trong Runner.');
    if (!runnerState.accounts.some(item => item.id === chosen.id && !isAccountRateLimited(item))) {
      throw new Error('Tài khoản đã chọn chưa được đồng bộ hoặc đang bị hạn chế trong Runner.');
    }
    const id = `agent_${crypto.randomUUID()}`;
    const job = makeAgentJob({ id, content, links, accountId: chosen.id, mode: options.runMode, settings: options.settings, label: `Agent AI · ${options.brief.offer}` });
    const response = await send({ type: 'SCHEDULE_UPSERT_BATCH', jobs: [job] });
    if (!response?.ok || !Array.isArray(response.jobs)) {
      throw new Error('Chưa xác minh được kết quả gửi. Hãy kiểm tra Lịch đăng trước khi chạy lại.');
    }
    const stored = response.jobs.find(item => item.id === job.id);
    if (!stored) throw new Error('Runner chưa lưu chiến dịch vào hàng đợi. Hãy kiểm tra Lịch đăng.');
    void refreshSchedule().catch(() => {});
    return stored;
  }

  root.hidden = false;
  root.addEventListener('toggle', () => {
    if (root.open && !running) void refreshAccounts().catch(() => {});
  });
  runMode.addEventListener('change', updateRunMode);
  updateRunMode();

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (running) return;
    const brief = Object.fromEntries(['offer', 'audience', 'region', 'goal'].map(name => [name, form.elements[name].value.trim()]));
    const mode = runMode.value;
    const options = { brief, runMode: mode, accountId: account.value, settings: getSettings() };
    const apiKey = credentials.value.trim();
    const filters = {
      maxCountPerKeyword: Number(form.elements.maxGroups.value), filterMode: 'all',
      minMembers: form.elements.minMembers.value, privacyMode: 'public_only',
    };
    if (!apiKey) { progress.textContent = 'Hãy nhập API key của OpenAI.'; return; }
    running = true;
    submit.disabled = true;
    try {
      if (!navigator.locks) throw new Error('Trình duyệt chưa hỗ trợ chạy chiến dịch AI. Hãy mở panel bằng Chrome hiện tại.');
      await navigator.locks.request('ntd-agent-office', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Một tab NTD Agency khác đang chạy chiến dịch AI.');
        await verifyRunner();
        keywordsOutput.value = contentOutput.value = groupsOutput.value = '';
        await runAgentWorkflow(options, {
          research: async data => (await callAi(apiKey, 'research', data)).keywords,
          write: async (data, keywords) => (await callAi(apiKey, 'content', data, keywords)).content,
          scan: keywords => scan(keywords, filters),
          publish,
          update,
        });
      });
    } catch (error) {
      progress.textContent = error.message || 'Chưa thể hoàn tất chiến dịch.';
    } finally {
      running = false;
      submit.disabled = false;
      credentials.value = '';
    }
  });
}
