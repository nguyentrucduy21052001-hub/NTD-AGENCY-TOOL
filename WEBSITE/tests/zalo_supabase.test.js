import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORK_GROUPS,
  getDaysSinceDateVN,
  getOwnerWorkGroups,
  normalizeZaloPhone,
  parseChotcareText,
  parseDelimitedText,
  parseFlexibleDate,
  parseWorkGroupText,
  checkDuplicateZaloPhones,
  checkDuplicateZaloSimPhones
} from '../zalo_supabase.js';

test('normalizeZaloPhone prepends 0 to 9-digit local numbers', () => {
  assert.equal(normalizeZaloPhone('943413246'), '0943413246');
  assert.equal(normalizeZaloPhone(' 0943 413 246 '), '0943413246');
  assert.equal(normalizeZaloPhone('08794512382'), '08794512382');
});

test('parseChotcareText and parseWorkGroupText map Vietnamese labels accurately', () => {
  assert.equal(parseChotcareText('Đã đưa lên Chotcare', 'live'), 'uploaded');
  assert.equal(parseChotcareText('Đợi xác thực', 'live'), 'verifying');
  assert.equal(parseChotcareText('Đang nuôi', 'live'), 'nurturing');
  assert.equal(parseChotcareText('Đã đưa lên SOP', 'live'), 'sop');
  assert.equal(parseChotcareText('Đã chạy => Die', 'dead'), 'ran_die');
  assert.equal(parseChotcareText('Chưa chạy => Die', 'dead'), 'unrun_die');

  const ownerGroups = getOwnerWorkGroups('dng_rinnd2', [
    { owner_username: 'dng_rinnd2', slot_key: 'group_1', name: 'Nhóm VIP 1', sort_order: 1 }
  ]);
  assert.equal(ownerGroups.length, DEFAULT_WORK_GROUPS.length);
  assert.equal(parseWorkGroupText('Nhóm VIP 1', ownerGroups), 'group_1');
  assert.equal(parseWorkGroupText('Nhóm SOP', ownerGroups), 'group_sop');
  assert.equal(parseWorkGroupText('Chưa chia nhóm', ownerGroups), '');
});

test('getDaysSinceDateVN, parseFlexibleDate, and parseDelimitedText behave consistently', () => {
  assert.equal(getDaysSinceDateVN('2026-11-01', '2026-12-01'), 30);
  assert.equal(parseFlexibleDate('17/12/2026'), '2026-12-17');
  assert.equal(parseFlexibleDate('2026-12-05T10:00:00Z'), '2026-12-05');

  const rows = parseDelimitedText('Tên acc Zalo,SĐT,Ghi chú\n"Acc 1",0943413246,"Ghi chú, có phẩy"');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], ['Acc 1', '0943413246', 'Ghi chú, có phẩy']);
});

test('checkDuplicateZaloPhones and checkDuplicateZaloSimPhones chunk large lists to prevent 414 URI Too Long', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const seenUrls = [];
  globalThis.chrome = {
    storage: {
      local: {
        async get() {
          return {
            ntd_supabase_url: 'https://example.supabase.co',
            ntd_supabase_key: 'sb_publishable_r6WLubmJTN-dRmSvAMQZ3Q_RW02M_WE'
          };
        },
        async set() {}
      }
    }
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('zalo_accounts?select=id&limit=1')) {
      return new Response('[]', { status: 200 });
    }
    if (u.includes('phone=in.')) {
      return new Response(JSON.stringify([{ id: 1, phone: '0900000001' }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  try {
    const phones = Array.from({ length: 190 }, (_, i) => `090000${String(i).padStart(4, '0')}`);
    const accDupes = await checkDuplicateZaloPhones(phones);
    const accQueries = seenUrls.filter(u => u.includes('zalo_accounts?phone=in.'));
    assert.equal(accQueries.length, 3);
    assert.equal(accDupes.length, 3);

    const simDupes = await checkDuplicateZaloSimPhones(phones);
    const simQueries = seenUrls.filter(u => u.includes('zalo_sim_cards?phone=in.'));
    assert.equal(simQueries.length, 3);
    assert.equal(simDupes.length, 3);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});
