/**
 * NTD Agency - Google Maps Job State Helper (maps_job_state.js)
 * Bảo toàn và chọn tiến trình quét Google Maps mới nhất / đi xa nhất khi tạm dừng,
 * tắt máy hoặc đồng bộ giữa Webapp, Chrome Extension và Supabase.
 */

export function isValidMapsJob(job) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.queries) || job.queries.length === 0) {
    return false;
  }
  const idx = Number(job.index) || 0;
  return idx >= 0 && idx < job.queries.length;
}

export function normalizeMapsJob(job) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.queries) || job.queries.length === 0) {
    return null;
  }
  const queries = job.queries.map(q => String(q ?? '')).filter(Boolean);
  if (queries.length === 0) return null;

  const rawIndex = Math.max(0, Math.floor(Number(job.index) || 0));
  const links = Array.isArray(job.links) ? [...job.links] : null;
  const rawCursor = Math.max(0, Math.floor(Number(job.cursor) || 0));
  const cursor = links ? Math.min(rawCursor, links.length) : 0;

  return {
    ...job,
    queries,
    index: rawIndex,
    links,
    cursor,
    limit: Math.max(1, Math.min(500, Number(job.limit) || 50)),
    delay: Math.max(2, Math.min(120, Number(job.delay) || 5)),
    updatedAt: Number(job.updatedAt) || 0
  };
}

export function areSameMapsJobQueries(jobA, jobB) {
  if (!isValidMapsJob(jobA) || !isValidMapsJob(jobB)) return false;
  if (jobA.jobId && jobB.jobId && String(jobA.jobId) === String(jobB.jobId)) {
    return true;
  }
  if (jobA.queries.length !== jobB.queries.length) return false;
  const len = jobA.queries.length;
  const mid = Math.floor(len / 2);
  return (
    jobA.queries[0] === jobB.queries[0] &&
    jobA.queries[mid] === jobB.queries[mid] &&
    jobA.queries[len - 1] === jobB.queries[len - 1]
  );
}

/**
 * Chọn bản `job` hợp lệ giữ được tiến trình xa nhất (hoặc mới nhất nếu khác danh sách từ khóa).
 */
export function pickBestMapsJob(jobA, jobB) {
  const normA = normalizeMapsJob(jobA);
  const normB = normalizeMapsJob(jobB);
  const validA = isValidMapsJob(normA);
  const validB = isValidMapsJob(normB);

  if (!validA && !validB) return null;
  if (validA && !validB) return normA;
  if (!validA && validB) return normB;

  if (areSameMapsJobQueries(normA, normB)) {
    if (normA.index !== normB.index) {
      return normA.index > normB.index ? normA : normB;
    }
    if (normA.cursor !== normB.cursor) {
      return normA.cursor > normB.cursor ? normA : normB;
    }
    const hasLinksA = Array.isArray(normA.links);
    const hasLinksB = Array.isArray(normB.links);
    if (hasLinksA !== hasLinksB) {
      return hasLinksA ? normA : normB;
    }
    return (normB.updatedAt || 0) > (normA.updatedAt || 0) ? normB : normA;
  }

  return (normB.updatedAt || 0) > (normA.updatedAt || 0) ? normB : normA;
}

export function extractMapsJobSnapshot(rinMapsState) {
  if (!rinMapsState || typeof rinMapsState !== 'object') {
    return { job: null, settings: null, lastClearedAt: 0, updatedAt: 0 };
  }
  const job = isValidMapsJob(rinMapsState.job) ? normalizeMapsJob(rinMapsState.job) : null;
  return {
    job,
    settings: rinMapsState.settings || null,
    lastClearedAt: Number(rinMapsState.lastClearedAt) || 0,
    updatedAt: Number(job?.updatedAt || rinMapsState.updatedAt || Date.now())
  };
}
