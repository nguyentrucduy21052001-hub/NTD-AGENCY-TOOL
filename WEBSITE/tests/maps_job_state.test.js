import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isValidMapsJob,
  normalizeMapsJob,
  pickBestMapsJob,
  extractMapsJobSnapshot
} from '../maps_job_state.js';

test('isValidMapsJob validates active index inside queries range', () => {
  assert.equal(isValidMapsJob(null), false);
  assert.equal(isValidMapsJob({ queries: [], index: 0 }), false);
  assert.equal(isValidMapsJob({ queries: ['spa a', 'spa b'], index: 0 }), true);
  assert.equal(isValidMapsJob({ queries: ['spa a', 'spa b'], index: 2 }), false);
});

test('pickBestMapsJob preserves furthest paused progress after reboot or stale webapp sync', () => {
  const queries = ['spa q1', 'spa q2', 'spa q3', 'spa q4', 'spa q5'];
  const staleStartJob = {
    jobId: 'job_1',
    queries,
    index: 0,
    links: null,
    cursor: 0,
    updatedAt: 1000
  };
  const pausedProgressJob = {
    jobId: 'job_1',
    queries,
    index: 3,
    links: ['https://maps.google.com/place/1', 'https://maps.google.com/place/2'],
    cursor: 1,
    updatedAt: 2000
  };

  // Webapp stale index:0 vs Extension index:3 -> keeps index:3
  const picked1 = pickBestMapsJob(staleStartJob, pausedProgressJob);
  assert.equal(picked1.index, 3);
  assert.equal(picked1.cursor, 1);
  assert.equal(picked1.links.length, 2);

  // Extension missing/null vs Webapp saved index:3 -> keeps index:3
  const picked2 = pickBestMapsJob(null, pausedProgressJob);
  assert.equal(picked2.index, 3);
  assert.equal(picked2.cursor, 1);

  // Same index:2, one already fetched links & cursor:14 vs reset cursor:0 -> keeps cursor:14
  const sameIdxA = { queries, index: 2, links: null, cursor: 0, updatedAt: 5000 };
  const sameIdxB = { queries, index: 2, links: ['u1', 'u2'], cursor: 1, updatedAt: 4000 };
  const picked3 = pickBestMapsJob(sameIdxA, sameIdxB);
  assert.equal(picked3.index, 2);
  assert.equal(picked3.cursor, 1);
  assert.deepEqual(picked3.links, ['u1', 'u2']);
});

test('pickBestMapsJob chooses newer updatedAt when query sets differ', () => {
  const oldJob = { queries: ['old 1', 'old 2'], index: 1, cursor: 10, updatedAt: 1000 };
  const newJob = { queries: ['new 1', 'new 2'], index: 0, cursor: 0, updatedAt: 9000 };
  const picked = pickBestMapsJob(oldJob, newJob);
  assert.deepEqual(picked.queries, ['new 1', 'new 2']);
  assert.equal(picked.index, 0);
});

test('extractMapsJobSnapshot returns compact snapshot without giant rows or seenKeys', () => {
  const snap = extractMapsJobSnapshot({
    rows: [{ name: 'A', phone: '0901234567' }],
    seenKeys: { '0901234567': true },
    job: { queries: ['q1', 'q2'], index: 1, links: ['u1'], cursor: 1, updatedAt: 12345 },
    settings: { keywords: 'spa' },
    lastClearedAt: 500
  });
  assert.equal(snap.job.index, 1);
  assert.equal(snap.job.cursor, 1);
  assert.equal(snap.lastClearedAt, 500);
  assert.equal('rows' in snap, false);
  assert.equal('seenKeys' in snap, false);
});
