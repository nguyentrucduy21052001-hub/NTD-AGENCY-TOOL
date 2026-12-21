/**
 * NTD Agency - Chotcare Unread Scanner Content Script (chotcare_content.js)
 * Tích hợp nguyên bản thuật toán quét RIN-CARE 0.3.1 (unread-fix) trên https://care.chotnhanh.vn/*
 * - Tự chuyển lần lượt từng nick trong danh sách tài khoản Chốt Care
 * - Mỗi lần chọn nick đều đặt lại "Tất cả" rồi bấm "Chưa đọc", đợi bộ lọc & danh sách ổn định (3 lần liên tiếp)
 * - Ưu tiên nick có chấm đỏ mới, vẫn luân phiên toàn bộ nick không bỏ sót
 * - Tự nhường thao tác 15 giây nếu người dùng chạm vào tab quét
 */
(() => {
  if (window.__ntdChotcareContentLoaded) return;
  window.__ntdChotcareContentLoaded = true;

  let busy = false;
  let round = 0;
  let session = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : ('cc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10));
  let pauseUntil = 0;
  let stopped = false;

  const seen = new Map();
  const redState = new Map();
  const lastVisit = new Map();
  let cursor = 0;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const accounts = () => Array.from(document.querySelectorAll('nav.account-item[title]'));
  const accountKey = el => el.title + '|' + (el.querySelector('img')?.getAttribute('src') || '');
  const findAccount = key => accounts().find(el => accountKey(el) === key);
  const red = el => Array.from(el.querySelectorAll('svg')).some(s => s.style.top === '0px' && s.getAttribute('color') === 'red');
  const filterUnread = () => Array.from(document.querySelectorAll('p')).find(
    el => el.textContent.trim() === 'Chưa đọc' && el.parentElement?.textContent.includes('Tất cả')
  );
  const filterAll = () => Array.from(document.querySelectorAll('p')).find(
    el => el.textContent.trim() === 'Tất cả' && el.parentElement?.textContent.includes('Chưa đọc')
  );
  const rows = () => Array.from(document.querySelectorAll('.friend-item')).map(el => ({
    id: el.id || el.querySelector('.friend-name')?.textContent.trim() || '',
    name: el.querySelector('.friend-name')?.textContent.trim() || '',
    preview: Array.from(el.querySelectorAll('p'))
      .filter(p => !p.classList.contains('friend-name') && p.style.textOverflow === 'ellipsis')
      .map(p => p.textContent.trim())
      .join(' ')
  }));
  const fingerprint = list => JSON.stringify(
    list.map(x => [x.id, x.name, x.preview]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  );

  const isActive = async () => {
    if (stopped) return false;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CHOTCARE_SCAN_CONTEXT' });
      return Boolean(res?.active);
    } catch (_) {
      stopped = true;
      return false;
    }
  };

  async function reportStatus(text) {
    await chrome.runtime.sendMessage({ type: 'CHOTCARE_SCAN_STATUS', text });
  }

  function guard() {
    if (Date.now() < pauseUntil) {
      throw new Error('Tạm nhường thao tác 15 giây trên tab quét.');
    }
  }

  for (const event of ['pointerdown', 'keydown', 'wheel']) {
    document.addEventListener(event, e => {
      if (e.isTrusted) pauseUntil = Date.now() + 15000;
    }, { capture: true, passive: true });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.chotcareEnabled && !changes.chotcareEnabled.newValue) {
      seen.clear();
      redState.clear();
      lastVisit.clear();
      round = 0;
      session = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('cc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10));
    }
  });

  async function scanAccount(key, force = false) {
    guard();
    if (!(await isActive())) return;

    const el = findAccount(key);
    if (!el) return;
    const name = el.title;
    await reportStatus('Đang kiểm tra: ' + name + ' · lượt ' + (round + 1));

    if (!el.classList.contains('item-focus')) el.click();

    // Sau chuyển nick, giao diện có thể còn giữ class lọc từ nick cũ.
    // Đặt về Tất cả trước, rồi LUÔN click Chưa đọc cho chính nick hiện tại.
    await sleep(2200);
    guard();
    if (!(await isActive())) return;
    if (!findAccount(key)?.classList.contains('item-focus')) {
      throw new Error('Chưa chuyển được nick ' + name);
    }

    const allBtn = filterAll();
    if (!allBtn) throw new Error('Không tìm thấy bộ lọc Tất cả. Không thống kê.');
    await reportStatus('Đang đặt lại bộ lọc: ' + name);
    allBtn.click();

    await sleep(1600);
    guard();
    if (!(await isActive())) return;
    if (!findAccount(key)?.classList.contains('item-focus')) {
      throw new Error('Nick đã thay đổi. Không thống kê.');
    }

    const unreadBtn = filterUnread();
    if (!unreadBtn) throw new Error('Không tìm thấy bộ lọc Chưa đọc. Không thống kê.');
    await reportStatus('Đang bấm Chưa đọc: ' + name);
    unreadBtn.click();

    await sleep(2200);
    let list = null;
    let fp = '';
    let stable = 0;
    let previous = '';
    let route = location.pathname;
    const deadline = Date.now() + 16000;

    while (Date.now() < deadline) {
      guard();
      if (!(await isActive())) return;
      if (!findAccount(key)?.classList.contains('item-focus')) {
        throw new Error('Nick đã thay đổi khi tải danh sách. Không thống kê.');
      }
      const unread = filterUnread();
      const allNow = filterAll();
      if (unread?.classList.contains('border-classify') && !allNow?.classList.contains('border-classify')) {
        const sample = rows();
        const current = fingerprint(sample);
        if (current === previous && route === location.pathname) stable++;
        else stable = 0;
        previous = current;
        route = location.pathname;
        if (stable >= 3) {
          list = sample;
          fp = current;
          break;
        }
      } else {
        stable = 0;
      }
      await sleep(800);
    }

    if (!list) {
      throw new Error('Chưa xác nhận được danh sách Chưa đọc của ' + name + '. Sẽ thử lại; không gửi danh sách mặc định.');
    }

    const before = seen.get(key);
    const changed = before !== fp;
    if (list.length && (changed || force)) {
      const label = before === undefined ? 'Kiểm tra ban đầu' : 'Cập nhật chưa đọc';
      const text = 'RIN CARE — ' + label
        + '\nNick: ' + name
        + '\nCó ít nhất ' + list.length + ' hội thoại chưa đọc trong danh sách đã tải.\n'
        + list.slice(0, 25).map(x => '• ' + x.name + (x.preview ? ' — ' + x.preview : '')).join('\n')
        + '\n' + new Date().toLocaleString('vi-VN');

      const result = await chrome.runtime.sendMessage({
        type: 'CHOTCARE_SCAN_REPORT',
        id: session + ':' + (++round),
        accountName: name,
        count: list.length,
        label,
        items: list.slice(0, 25),
        text
      });
      if (!result?.ok) {
        throw new Error(result?.error || 'Chưa lưu được thông báo, sẽ thử lại.');
      }
    }

    seen.set(key, fp);
    lastVisit.set(key, Date.now());
    await reportStatus(
      'Đã kiểm tra ' + name + ': ' + list.length + ' hội thoại chưa đọc đã tải · đã kiểm tra '
      + seen.size + '/' + accounts().length + ' nick.'
    );
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (!(await isActive())) return;
      if (Date.now() < pauseUntil) {
        await reportStatus('Đang nhường thao tác trên tab quét; sẽ tự tiếp tục.');
        return;
      }
      const all = accounts();
      if (!all.length) {
        await reportStatus(
          location.pathname.includes('login')
            ? 'Cần đăng nhập Chốt Care ở tab quét (https://care.chotnhanh.vn/login).'
            : 'Đang chờ danh sách nick; hãy mở mục Tin Nhắn trên tab quét.'
        );
        return;
      }
      let fresh = null;
      for (const el of all) {
        const key = accountKey(el);
        const nowRed = red(el);
        if (nowRed && redState.get(key) === false && !fresh) fresh = key;
        redState.set(key, nowRed);
      }
      // Ưu tiên dấu đỏ mới nhưng vẫn luân phiên để nick khác không bị bỏ quên.
      const key = fresh || accountKey(all[(cursor++) % all.length]);
      await scanAccount(key, !!fresh);
    } catch (e) {
      try {
        await reportStatus(e?.message || String(e));
      } catch (_) {
        stopped = true;
      }
    } finally {
      busy = false;
    }
  }

  setInterval(tick, 2000);
  tick();
})();
