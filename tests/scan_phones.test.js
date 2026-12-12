import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { mapsExtract } from '../maps_extract.js';

function loadFbGroupExtractor() {
  const src = fs.readFileSync(new URL('../fb_group_extract.js', import.meta.url), 'utf8');
  const win = {};
  const ctx = vm.createContext({
    window: win,
    document: { querySelectorAll: () => [], documentElement: { scrollTop: 0, scrollHeight: 0 } },
    location: { href: 'https://www.facebook.com/groups/test/', pathname: '/groups/test/' },
    console,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(src, ctx);
  return win.extractPhonesWithContext;
}

test('fb_group_extract extracts +84 formats as leading 0 and handles comma-separated numbers like 0943,413,246', () => {
  const extractPhonesWithContext = loadFbGroupExtractor();
  const samples = [
    ['Liên hệ 0943,413,246 để tư vấn', '0943413246'],
    ['SĐT: 0943, 413, 246 nhé', '0943413246'],
    ['Gọi +84943413246 ngay', '0943413246'],
    ['Gọi +84 943 413 246 ngay', '0943413246'],
    ['Hotline +84 943,413,246 hoặc zalo', '0943413246'],
    ['Số (+84) 943,413,246 hỗ trợ 24/7', '0943413246'],
    ['Số +84 (0) 943,413,246 hỗ trợ', '0943413246'],
    ['Mã quốc gia 0084 943,413,246', '0943413246'],
    ['Số cố định +84 24 3856 7890', '02438567890'],
    ['Số cố định +84 024 3856,7890', '02438567890'],
    ['Biến thể chữ O943,413,246', '0943413246']
  ];

  for (const [text, expected] of samples) {
    const res = extractPhonesWithContext(text);
    assert.ok(res.length >= 1, `Expected a match for: ${text}`);
    assert.equal(res[0].phone, expected, `Unexpected normalized phone for: ${text}`);
  }
});

test('fb_group_extract avoids false positives on dates, long numeric IDs, and zeroed currency amounts', () => {
  const extractPhonesWithContext = loadFbGroupExtractor();
  assert.equal(extractPhonesWithContext('Ngày 20/11/2026 khai trương').length, 0);
  assert.equal(extractPhonesWithContext('Mã đơn 1234567890123456').length, 0);
  assert.equal(extractPhonesWithContext('Giá bán 84,000,000,000 VNĐ').length, 0);
});

test('maps_extract extracts +84 (converted to 0) and comma-separated numbers in detail mode', async () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;

  try {
    const mainPanel = {
      innerText: 'Cơ sở Mẫu\nHotline: +84 943,413,246\nSĐT 2: (+84) 028 3812,3456\nCSKH: 0943,413,246'
    };
    const h1 = { innerText: 'Cơ sở Mẫu' };
    const telLink = {
      getAttribute(attr) {
        if (attr === 'data-item-id') return 'phone:tel:+84943413246';
        if (attr === 'href') return 'tel:+84943413246';
        return '';
      },
      querySelector: () => null,
      innerText: '+84 943,413,246'
    };

    globalThis.location = {
      href: 'https://www.google.com/maps/place/Test',
      pathname: '/maps/place/Test',
      hostname: 'www.google.com'
    };
    globalThis.document = {
      body: mainPanel,
      querySelector(sel) {
        if (sel.includes('h1')) return h1;
        if (sel === 'div[role="main"]') return mainPanel;
        if (sel === 'a[href^="tel:"]') return telLink;
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('phone:tel:')) return [telLink];
        return [];
      }
    };

    const res = await mapsExtract('detail');
    assert.equal(res.phone, '0943413246');
    assert.deepEqual(res.phones, ['0943413246', '02838123456']);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});
