import { normalizeAgentKeywords } from '../agent-workflow.js';

const prompts = {
  research: 'Bạn là chuyên gia phân tích thị trường Việt Nam. Dựa vào bản mô tả, đề xuất 5–8 cụm từ ngắn để tìm các nhóm Facebook phù hợp với nhu cầu, đối tượng và địa phương. Không bịa tên nhóm, liên kết hay số liệu. Trả JSON {"keywords":["cụm từ"]}.',
  content: 'Bạn là chuyên gia viết bài cho cộng đồng Facebook Việt Nam. Dựa vào bản mô tả và từ khóa, soạn một bài dài 120–180 từ, tự nhiên, có giá trị và lời kêu gọi hành động phù hợp. Không bịa thông tin liên hệ, giá, ưu đãi, chứng thực hoặc số liệu. Trả JSON {"content":"bài viết"}.',
};

function respond(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

async function readInput(request) {
  if (request.body && typeof request.body === 'object') return request.body;
  let payload = typeof request.body === 'string' ? request.body : '';
  if (!payload) {
    for await (const chunk of request) {
      payload += chunk;
      if (payload.length > 16_000) throw new Error('Yêu cầu quá dài.');
    }
  }
  return JSON.parse(payload);
}

export default async function agentAi(request, response) {
  if (request.method !== 'POST') return respond(response, 405, { error: 'Phương thức không hợp lệ.' });
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') return respond(response, 415, { error: 'Yêu cầu phải dùng JSON.' });
  const token = /^Bearer ([\x21-\x7e]{12,512})$/.exec(request.headers.authorization || '')?.[1];
  if (!token) return respond(response, 401, { error: 'Hãy nhập API key của OpenAI.' });

  let input;
  try {
    input = await readInput(request);
  } catch {
    return respond(response, 400, { error: 'Không đọc được yêu cầu AI.' });
  }
  const { phase, brief } = input || {};
  if (phase !== 'research' && phase !== 'content') return respond(response, 400, { error: 'Bước AI không hợp lệ.' });
  if (typeof brief?.offer !== 'string' || !brief.offer.trim()) return respond(response, 400, { error: 'Hãy nhập sản phẩm hoặc dịch vụ.' });

  const details = Object.fromEntries(['offer', 'audience', 'region', 'goal'].map(key => [key, typeof brief[key] === 'string' ? brief[key].trim().slice(0, 500) : '']));
  if (phase === 'content') {
    details.keywords = normalizeAgentKeywords(input.keywords).slice(0, 12);
    if (!details.keywords.length) return respond(response, 400, { error: 'Chưa có từ khóa để viết bài.' });
  }

  try {
    const result = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.NTD_AGENT_AI_MODEL || 'gpt-5-mini',
        response_format: { type: 'json_object' },
        max_completion_tokens: 3500,
        messages: [{ role: 'system', content: prompts[phase] }, { role: 'user', content: JSON.stringify(details) }],
      }),
    });
    if (!result.ok) return respond(response, result.status === 401 ? 401 : 502, { error: `Dịch vụ AI trả mã HTTP ${result.status}.` });
    const answer = await result.json();
    const parsed = JSON.parse(answer?.choices?.[0]?.message?.content);
    if (phase === 'research') {
      const keywords = normalizeAgentKeywords(parsed?.keywords).slice(0, 8);
      if (!keywords.length) throw new Error('missing keywords');
      return respond(response, 200, { keywords });
    }
    const content = typeof parsed?.content === 'string' ? parsed.content.trim() : '';
    if (!content || content.length > 20_000) throw new Error('invalid content');
    return respond(response, 200, { content });
  } catch {
    return respond(response, 502, { error: 'Dịch vụ AI chưa trả kết quả hợp lệ. Hãy thử lại.' });
  }
}
