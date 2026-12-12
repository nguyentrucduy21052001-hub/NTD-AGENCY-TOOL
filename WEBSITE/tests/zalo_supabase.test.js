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
  parseWorkGroupText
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
