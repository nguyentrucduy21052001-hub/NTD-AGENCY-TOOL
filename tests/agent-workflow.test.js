import assert from 'node:assert/strict';
import { test } from 'node:test';
import agentAi from '../api/agent-ai.js';
import { makeAgentJob, runAgentWorkflow, scanWithRunner } from '../agent-workflow.js';

const link = 'https://www.facebook.com/groups/ntd-fixture/';
const brief = { offer: 'Internet cho nhà trọ', region: 'Đà Nẵng' };

test('one run carries research output through content, scan and a single publish handoff', async () => {
  const calls = [];
  const options = { brief, accountId: 'test-account', runMode: 'auto' };
  await runAgentWorkflow(options, {
    update: update => calls.push(update.stage),
    research: async input => {
      assert.equal(input, brief);
      return ['nhà trọ Đà Nẵng', 'NHÀ TRỌ ĐÀ NẴNG'];
    },
    write: async (input, keywords) => {
      assert.equal(input, brief);
      assert.deepEqual(keywords, ['nhà trọ Đà Nẵng']);
      return 'Bản nháp';
    },
    scan: async keywords => {
      assert.deepEqual(keywords, ['nhà trọ Đà Nẵng']);
      return [link];
    },
    publish: async input => {
      assert.deepEqual(input, { content: 'Bản nháp', links: [link], options });
      calls.push('runner');
      return { id: 'job-1' };
    },
  });
  assert.deepEqual(calls, ['research', 'content', 'scan', 'scanned', 'publish', 'runner', 'queued']);
});

test('a cancelled scan or empty group result cannot dispatch a post', async () => {
  const options = { brief, accountId: 'test-account', runMode: 'auto' };
  const handlers = {
    update() {}, research: async () => ['nhà trọ'], write: async () => 'Bản nháp',
    publish: async () => assert.fail('Publisher should not run'),
  };
  await runAgentWorkflow(options, { ...handlers, scan: async () => [] });
  await assert.rejects(runAgentWorkflow(options, { ...handlers, scan: async () => { throw new Error('scan stopped'); } }), /scan stopped/);
});

function runnerFixture() {
  let listener;
  return {
    emit: message => listener?.(message),
    runtime: { onMessage: {
      addListener(callback) { listener = callback; },
      removeListener(callback) { if (listener === callback) listener = null; },
    } },
    isListening: () => Boolean(listener),
  };
}

test('Runner bridge ignores a previous scan, deduplicates replay and confirms the whole result count', async () => {
  const runner = runnerFixture();
  const keywords = ['nhà trọ'];
  const links = await scanWithRunner({
    runtime: runner.runtime, keywords, filters: { filterMode: 'all' }, historyKeys: [], categoryKeys: [], onProgress() {},
    async send(request) {
      assert.equal(request.type, 'GROUP_SEARCH_START');
      assert.deepEqual(request.params.keywords, keywords);
      runner.emit({ type: 'GROUP_SEARCH_DONE', totalFound: 0 });
      runner.emit({ type: 'GROUP_SEARCH_PROGRESS', title: 'Bắt đầu quét 1 từ khóa...', detail: 'Danh sách: "nhà trọ"' });
      runner.emit({ type: 'GROUP_SEARCH_ITEM', group: { url: link, keyword: 'nhà trọ' } });
      runner.emit({ type: 'GROUP_SEARCH_ITEM', group: { url: link, keyword: 'nhà trọ' } });
      runner.emit({ type: 'GROUP_SEARCH_ITEM', group: { url: 'https://www.facebook.com/groups/other/', keyword: 'từ khóa khác' } });
      runner.emit({ type: 'GROUP_SEARCH_DONE', totalFound: 1 });
      return { ok: true };
    },
  });
  assert.deepEqual(links, [link]);
  assert.equal(runner.isListening(), false);
});

test('the one-shot Runner job publishes to the scanned URLs for only the chosen account', () => {
  const job = makeAgentJob({
    id: 'agent-1', links: [link], label: 'Chiến dịch thử', mode: 'preview', content: 'Bản nháp', accountId: 'test-account',
    settings: { gapMin: 60, gapMax: 90, dailyLimit: 5, enableDailyLimit: true }, now: 120_000,
  });
  assert.equal(job.scheduleType, 'once');
  assert.equal(job.nextRunAt, 150_000);
  assert.equal(job.payloadSnapshot.mode, 'preview');
  assert.equal(job.payloadSnapshot.dailyLimit, 5);
  assert.deepEqual(job.payloadSnapshot.targetAccountIds, ['test-account']);
  assert.deepEqual(job.payloadSnapshot.slotAccountGroups, { 'test-account': link });
  assert.deepEqual(job.payloadSnapshot.urls, [link]);
});

test('AI endpoint forwards only the requested phase and campaign input', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fake-test-api-key');
    const payload = JSON.parse(options.body);
    assert.equal(payload.response_format.type, 'json_object');
    assert.equal(JSON.parse(payload.messages[1].content).offer, brief.offer);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"keywords":["nhà trọ"]}' } }] }) };
  });
  const request = {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fake-test-api-key' },
    body: { brief: { ...brief, missing: 'omit' }, phase: 'research' },
  };
  let status;
  let body;
  await agentAi(request, { writeHead: code => { status = code; }, end: data => { body = JSON.parse(data); } });
  assert.equal(status, 200);
  assert.deepEqual(body, { keywords: ['nhà trọ'] });
});
