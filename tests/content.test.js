import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');

function harness(initial = '', mutate = false, notice = 'post published', media = false, collapseBreaks = false) {
  let opened = false;
  let listener = null;
  let insertions = 0;
  let clicks = 0;
  let uploaded = false;
  let clock = 1000;
  const results = [];
  const pendingByToken = new Map();

  const rect = (top = 100, left = 100, width = 180, height = 36) => ({
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height
  });

  const makeEl = (extra = {}) => ({
    isConnected: true,
    hidden: false,
    tagName: 'DIV',
    children: [],
    dataset: {},
    innerText: '',
    textContent: '',
    innerHTML: '',
    closest: () => null,
    getAttribute: () => null,
    setAttribute() {},
    appendChild() {},
    remove() {},
    focus() {},
    scrollIntoView() {},
    compareDocumentPosition: () => 0,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    getClientRects: () => [rect()],
    getBoundingClientRect: () => rect(),
    offsetWidth: 180,
    offsetHeight: 36,
    offsetParent: {},
    dispatchEvent() {},
    ...extra
  });

  const editor = makeEl({
    innerText: initial,
    dispatchEvent(e) {
      if (e.type === 'paste') {
        insertions++;
        const text = e.clipboardData.getData('text/plain');
        const next = mutate ? 'wrong' : collapseBreaks ? text.replace(/\n/g, '') : text;
        this.innerText += next;
        this.textContent = this.innerText;
      } else if (e.type === 'beforeinput' && (e.inputType === 'insertText' || e.inputType === 'insertFromPaste')) {
        insertions++;
        const text = e.dataTransfer ? e.dataTransfer.getData('text/plain') : (e.data || '');
        const next = mutate ? 'wrong' : collapseBreaks ? text.replace(/\n/g, '') : text;
        this.innerText += next;
        this.textContent = this.innerText;
      }
    }
  });

  const post = makeEl({
    tagName: 'BUTTON',
    innerText: 'Post',
    click() {
      clicks++;
      opened = false;
      dialog.isConnected = false;
    }
  });

  const fileInput = makeEl({
    tagName: 'INPUT',
    accept: 'image/*',
    files: null,
    dispatchEvent(e) {
      if (e?.type === 'change') uploaded = true;
    }
  });

  const thumbnail = makeEl({
    tagName: 'IMG',
    src: 'https://example.test/uploaded-photo.jpg',
    complete: true,
    naturalWidth: 800,
    naturalHeight: 600
  });

  const previewCard = makeEl({
    getBoundingClientRect: () => rect(200, 100, 320, 140),
    innerText: 'Example preview card'
  });

  const dialog = makeEl({
    innerText: 'Create post',
    isConnected: true,
    querySelector(s) {
      if (s.includes('contenteditable')) return editor;
      return null;
    },
    querySelectorAll(s) {
      if (s.includes('contenteditable')) return [editor];
      if (s.includes('button')) return [post];
      if (s === 'img') return uploaded && media !== 'missing' ? [thumbnail] : [];
      if (s.includes('data-ad-preview')) return insertions > 0 ? [previewCard] : [];
      if (s.includes('input[type=')) return media ? [fileInput] : [];
      return [];
    }
  });

  const opener = makeEl({
    innerText: 'Write something...',
    click() {
      opened = true;
    }
  });

  const alertEl = makeEl({ innerText: notice });
  const emptyDocEl = makeEl({ dataset: {} });

  const doc = {
    cookie: 'c_user=1000123456; xs=test_xs',
    title: 'Test Group | Facebook',
    body: { innerText: '' },
    head: emptyDocEl,
    documentElement: emptyDocEl,
    createElement: () => makeEl(),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    hasFocus: () => true,
    querySelector: () => (opened ? dialog : null),
    querySelectorAll(s) {
      if (s.includes('button')) return [opener];
      if (s.includes('dialog')) return opened ? [dialog] : [];
      if (s.includes('status') || s.includes('alert')) return notice ? [alertEl] : [];
      return [];
    },
    execCommand(cmd, _unused, text) {
      if (cmd === 'insertLineBreak') {
        if (!collapseBreaks) editor.innerText += '\n';
      } else if (cmd === 'delete') {
        editor.innerText = '';
        editor.textContent = '';
      } else if (cmd === 'insertText') {
        insertions++;
        editor.innerText += mutate ? 'wrong' : text;
      }
      return true;
    }
  };

  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }

  class FakeEvent {
    constructor(type, args = {}) {
      this.type = type;
      Object.assign(this, args);
    }
  }

  const ctx = {
    document: doc,
    location: { origin: 'https://www.facebook.com', pathname: '/groups/test/', href: 'https://www.facebook.com/groups/test/' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Date: FakeDate,
    setTimeout: (f, ms = 0) => {
      clock += ms;
      return setTimeout(f, 0);
    },
    clearTimeout,
    atob,
    File,
    URL,
    crypto: globalThis.crypto,
    Node: { DOCUMENT_POSITION_PRECEDING: 2 },
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    CustomEvent: FakeEvent,
    ClipboardEvent: FakeEvent,
    InputEvent: FakeEvent,
    DataTransfer: class {
      constructor() {
        this.files = [];
        this.items = { add: f => this.files.push(f) };
        this.data = {};
      }
      setData(k, v) {
        this.data[k] = v;
      }
      getData(k) {
        return this.data[k] || '';
      }
    },
    scrollTo() {},
    scrollBy() {},
    innerWidth: 1280,
    HTMLInputElement: class {},
    addEventListener() {},
    dispatchEvent() {},
    hasFocus: () => true,
    getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
    chrome: {
      runtime: {
        onMessage: { addListener: f => { listener = f; } },
        async sendMessage(m) {
          if (m.type === 'RESULT') {
            results.push(m);
            const resolver = pendingByToken.get(m.token);
            if (resolver) {
              pendingByToken.delete(m.token);
              resolver(m);
            }
          }
          return { ok: true };
        }
      }
    },
    console
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInNewContext(source, ctx);

  const defaultJob = {
    token: 'one',
    accountId: 'acc1',
    url: 'https://www.facebook.com/groups/test/',
    text: 'Nội dung mẫu\nhttps://www.facebook.com/share/r/example/',
    mode: 'preview',
    randomTag: false,
    humanBehavior: false
  };

  const send = j => new Promise(resolve => {
    const job = { ...defaultJob, ...j };
    listener({ type: 'RUN', job }, {}, ack => {
      if (ack?.ignored || ack?.error) {
        resolve(ack);
      } else {
        pendingByToken.set(job.token, resolve);
      }
    });
  });

  return {
    send,
    editor,
    dialog,
    docEl: emptyDocEl,
    post,
    results,
    get insertions() { return insertions; },
    get clicks() { return clicks; },
    get uploaded() { return uploaded; }
  };
}

test('preview inserts text with link once and never publishes', async () => {
  const h = harness();
  const r = await h.send();
  assert.equal(r.status, 'preview');
  assert.equal(h.editor.innerText, 'Nội dung mẫu\nhttps://www.facebook.com/share/r/example/');
  assert.equal(h.insertions, 1);
  assert.equal(h.clicks, 0);
});

test('existing draft is preserved', async () => {
  const h = harness('Existing draft');
  const r = await h.send();
  assert.equal(r.status, 'error');
  assert.equal(h.editor.innerText, 'Existing draft');
  assert.equal(h.insertions, 0);
  assert.equal(h.clicks, 0);
});

test('mismatched editor content blocks publish', async () => {
  const h = harness('', true);
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'error');
  assert.equal(h.clicks, 0);
});

test('repeated job token cannot insert or publish twice', async () => {
  const h = harness();
  const [first, second] = await Promise.all([h.send(), h.send()]);
  assert.equal(first.status, 'preview');
  assert.equal(second.ignored, true);
  assert.equal(h.insertions, 1);
  assert.equal(h.results.length, 1);
  assert.equal(h.clicks, 0);
});

test('closed composer without toast completes as submitted', async () => {
  const h = harness('', false, '');
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'submitted');
  assert.equal(h.clicks, 1);
});

test('explicit Facebook error still pauses as unknown', async () => {
  const h = harness('', false, 'Something went wrong');
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'unknown');
  assert.equal(h.clicks, 1);
});

test('Vietnamese, Korean and blank lines retain paragraph breaks', async () => {
  const h = harness();
  const text = 'Thư giãn 🌿\n\nMột ngày mới\n안녕하세요\nEnglish paragraph';
  const r = await h.send({ text });
  assert.equal(r.status, 'preview');
  assert.equal(h.editor.innerText, text);
  assert.equal(h.clicks, 0);
});

test('mismatched paste blocks publishing and image attachment', async () => {
  const h = harness('', true, '', true, false);
  const r = await h.send({
    mode: 'auto',
    text: 'First\nSecond',
    picture: { data: 'data:image/png;base64,YQ==', name: 'a.png', type: 'image/png' }
  });
  assert.equal(r.status, 'error');
  assert.equal(h.clicks, 0);
  assert.equal(h.uploaded, false);
});

test('photo preview may use an https URL, and multiline text survives', async () => {
  const h = harness('', false, '', true);
  const r = await h.send({
    text: 'Hello\n\nWorld',
    picture: { data: 'data:image/png;base64,YQ==', name: 'a.png', type: 'image/png' }
  });
  assert.equal(r.status, 'preview');
  assert.equal(h.uploaded, true);
  assert.equal(h.editor.innerText, 'Hello\n\nWorld');
  assert.equal(h.clicks, 0);
});

test('missing photo preview prevents text-only accidental publish', async () => {
  const h = harness('', false, '', 'missing');
  const r = await h.send({
    mode: 'auto',
    picture: { data: 'data:image/png;base64,YQ==', name: 'a.png', type: 'image/png' }
  });
  assert.equal(r.status, 'error');
  assert.equal(h.uploaded, true);
  assert.equal(h.clicks, 0);
});

test('long multilingual post is pasted in one transaction, including hashtags', async () => {
  const h = harness();
  const text = Array.from({ length: 80 }, (_, i) => 'Đoạn ' + i + ' 🌿 안녕하세요').join('\n\n') + '\n#Spa #DaNang';
  const r = await h.send({ text });
  assert.equal(r.status, 'preview');
  assert.equal(h.editor.innerText, text);
  assert.equal(h.insertions, 1);
  assert.equal(h.clicks, 0);
});

test('verified c_user UID does not false-trigger accountMismatch when accountName differs from Facebook display name', async () => {
  const h = harness();
  const badgeNode = {
    isConnected: true,
    hidden: false,
    tagName: 'SPAN',
    children: [],
    innerText: 'Nguyễn Văn A',
    textContent: 'Nguyễn Văn A',
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    compareDocumentPosition: () => 0,
    getClientRects: () => [{ top: 80, left: 100, width: 120, height: 20 }],
    getBoundingClientRect: () => ({ top: 80, left: 100, width: 120, height: 20 }),
    offsetWidth: 120,
    offsetHeight: 20,
    offsetParent: {}
  };
  const origQueryAll = h.dialog.querySelectorAll.bind(h.dialog);
  h.dialog.querySelectorAll = (s) => {
    if (s.includes('a, strong')) return [badgeNode];
    return origQueryAll(s);
  };
  const r = await h.send({
    accountName: 'Nick Sale 01',
    accountType: 'personal',
    accountFbId: '1000123456',
    mode: 'auto'
  });
  assert.equal(r.accountMismatch, undefined);
  assert.equal(r.status, 'submitted');
});

test('explicit c_user UID mismatch still blocks with accountMismatch', async () => {
  const h = harness();
  const badgeNode = {
    isConnected: true,
    hidden: false,
    tagName: 'SPAN',
    children: [],
    innerText: 'Người Khác',
    textContent: 'Người Khác',
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    compareDocumentPosition: () => 0,
    getClientRects: () => [{ top: 80, left: 100, width: 120, height: 20 }],
    getBoundingClientRect: () => ({ top: 80, left: 100, width: 120, height: 20 }),
    offsetWidth: 120,
    offsetHeight: 20,
    offsetParent: {}
  };
  const origQueryAll = h.dialog.querySelectorAll.bind(h.dialog);
  h.dialog.querySelectorAll = (s) => {
    if (s.includes('a, strong')) return [badgeNode];
    return origQueryAll(s);
  };
  const r = await h.send({
    accountName: 'Nick Sale 01',
    accountType: 'personal',
    accountFbId: '999888777',
    mode: 'auto'
  });
  assert.equal(r.accountMismatch, true);
  assert.equal(r.status, 'error');
  assert.equal(h.clicks, 0);
});

test('composer dialog mentioning community standards in post text does not false-trigger spam block', async () => {
  const h = harness('', false, 'post published');
  const text = 'Chia sẻ căn hộ đẹp tuân thủ Tiêu chuẩn cộng đồng và Community Standards, không violation.';
  h.dialog.innerText = 'Create post\n' + text;
  const r = await h.send({ text, mode: 'auto' });
  assert.equal(r.status, 'submitted');
  assert.notEqual(r.rateLimited, true);
  assert.equal(h.clicks, 1);
});

test('genuine Facebook spam rate-limit alert still stops as blocked', async () => {
  const h = harness('', false, 'We limit how often you can post to protect the community from spam.');
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'blocked');
  assert.equal(r.rateLimited, true);
});

test('nested link child inside composer dialog warning still detects rate limit as blocked', async () => {
  const h = harness('', false, 'post published');
  const statusPill = {
    isConnected: true,
    hidden: false,
    tagName: 'DIV',
    children: [],
    innerText: 'Đang kiểm tra trạng thái',
    textContent: 'Đang kiểm tra trạng thái',
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    compareDocumentPosition: () => 0,
    getClientRects: () => [{ top: 20, left: 20, width: 120, height: 20 }],
    getBoundingClientRect: () => ({ top: 20, left: 20, width: 120, height: 20 }),
    offsetWidth: 120,
    offsetHeight: 20,
    offsetParent: {}
  };
  const learnMoreLink = { tagName: 'A', innerText: 'Tìm hiểu thêm', children: [] };
  const nestedWarnSpan = {
    isConnected: true,
    hidden: false,
    tagName: 'SPAN',
    children: [learnMoreLink],
    innerText: 'Chúng tôi giới hạn tần suất bạn có thể đăng bài để bảo vệ cộng đồng khỏi thư rác. Tìm hiểu thêm',
    textContent: 'Chúng tôi giới hạn tần suất bạn có thể đăng bài để bảo vệ cộng đồng khỏi thư rác. Tìm hiểu thêm',
    closest: () => null,
    getAttribute: () => null,
    contains: (el) => el === learnMoreLink,
    compareDocumentPosition: () => 0,
    getClientRects: () => [{ top: 40, left: 20, width: 320, height: 40 }],
    getBoundingClientRect: () => ({ top: 40, left: 20, width: 320, height: 40 }),
    offsetWidth: 320,
    offsetHeight: 40,
    offsetParent: {}
  };
  const origQueryAll = h.dialog.querySelectorAll.bind(h.dialog);
  h.dialog.querySelectorAll = (s) => {
    if (s.includes('[role="alert"], [role="status"]')) return [statusPill];
    if (s.includes('div, span, p')) return [nestedWarnSpan];
    return origQueryAll(s);
  };
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'blocked');
  assert.equal(r.rateLimited, true);
  assert.equal(h.clicks, 0);
});

test('pre-composer temporarily-restricted alert stops as blocked instead of error', async () => {
  const h = harness('', false, 'You’re temporarily restricted from posting.');
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'blocked');
  assert.equal(r.rateLimited, true);
  assert.equal(h.clicks, 0);
});

test('Vietnamese feature-restriction notice stops as blocked instead of unknown or submitted', async () => {
  const h = harness('', false, 'Bạn hiện không thể sử dụng tính năng này. Vui lòng thử lại sau.');
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'blocked');
  assert.equal(r.rateLimited, true);
  assert.equal(h.clicks, 0);
});

test('GraphQL rate-limit error 368 overrides generic Something went wrong toast as blocked', async () => {
  const h = harness('', false, 'Something went wrong');
  const origClick = h.post.click.bind(h.post);
  h.post.click = () => {
    origClick();
    h.docEl.dataset.ntdCapturedPostError = 'We limit how often you can post';
    h.docEl.dataset.ntdCapturedPostErrorCode = '368';
  };
  const r = await h.send({ mode: 'auto' });
  assert.equal(r.status, 'blocked');
  assert.equal(r.rateLimited, true);
  assert.equal(r.errorCode, 368);
});

test('full-page [role="main"] restriction banner stops as blocked instead of skipped', async () => {
  const subSource = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  let listener = null;
  const makeNode = (extra = {}) => ({
    isConnected: true, hidden: false, tagName: 'DIV', children: [], dataset: {},
    innerText: '', textContent: '', closest: () => null, getAttribute: () => null,
    setAttribute() {}, appendChild() {}, remove() {}, focus() {}, scrollIntoView() {},
    compareDocumentPosition: () => 0, contains: () => false, querySelector: () => null,
    querySelectorAll: () => [], getClientRects: () => [{ top: 100, left: 100, width: 300, height: 40 }],
    getBoundingClientRect: () => ({ top: 100, left: 100, width: 300, height: 40 }),
    offsetWidth: 300, offsetHeight: 40, offsetParent: {}, dispatchEvent() {}, ...extra
  });
  const docEl = makeNode({ dataset: {} });
  const mainBannerHeading = makeNode({
    tagName: 'H2',
    innerText: 'Tài khoản của bạn hiện đang bị hạn chế đăng bài để bảo vệ cộng đồng khỏi thư rác.'
  });
  const mainEl = makeNode({
    querySelectorAll: s => s.includes('h1, h2') ? [mainBannerHeading] : []
  });
  const doc = {
    cookie: 'c_user=1000123456; xs=ok', title: 'Group', body: { innerText: '' },
    head: docEl, documentElement: docEl, createElement: () => makeNode(),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }), hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: s => s === '[role="main"]' ? [mainEl] : [],
    execCommand: () => true
  };
  const results = [];
  class FakeEvent { constructor(t, a = {}) { this.type = t; Object.assign(this, a); } }
  let clock = 1000;
  class FakeDate extends Date { static now() { return clock; } }
  vm.runInNewContext(subSource, {
    document: doc, location: { origin: 'https://www.facebook.com', pathname: '/groups/test/', href: 'https://www.facebook.com/groups/test/' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Date: FakeDate, setTimeout: (f, ms = 0) => { clock += ms; return setTimeout(f, 0); }, clearTimeout,
    atob, File, URL, crypto: globalThis.crypto, Node: { DOCUMENT_POSITION_PRECEDING: 2 },
    Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent,
    CustomEvent: FakeEvent, ClipboardEvent: FakeEvent, InputEvent: FakeEvent,
    DataTransfer: class { constructor() { this.data = {}; this.files = []; this.items = { add: () => {} }; } setData(k, v) { this.data[k] = v; } getData(k) { return this.data[k] || ''; } },
    scrollTo() {}, scrollBy() {}, innerWidth: 1280, HTMLInputElement: class {},
    addEventListener() {}, dispatchEvent() {}, hasFocus: () => true,
    getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
    chrome: { runtime: { onMessage: { addListener: f => { listener = f; } }, async sendMessage(m) { if (m.type === 'RESULT') results.push(m); return { ok: true }; } } }
  });
  await new Promise(resolve => listener({
    type: 'RUN',
    job: { token: 'main-block-1', url: 'https://www.facebook.com/groups/test/', text: 'Test post', mode: 'auto', accountId: 'acc1' }
  }, {}, resolve));
  for (let i = 0; i < 60 && !results.length; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(results[0].status, 'blocked');
  assert.equal(results[0].rateLimited, true);
});

test('content.js posts cleanly on foreign-language and structural-only Facebook group UIs', async () => {
  const subSource = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  for (const scenario of [
    { name: 'Indonesian', openerText: 'Tulis sesuatu...', postText: 'Posting', structural: false },
    { name: 'Unknown language structural fallback', openerText: 'Skribe io ajn...', postText: 'Publikigi', structural: true }
  ]) {
    let opened = false;
    let submitted = false;
    let listener = null;
    let clock = 1000;
    const results = [];
    const makeNode = (extra = {}) => ({
      isConnected: true, hidden: false, tagName: 'DIV', children: [], dataset: {},
      innerText: '', textContent: '', closest: () => null, getAttribute: () => null,
      setAttribute() {}, appendChild() {}, remove() {}, focus() {}, scrollIntoView() {},
      compareDocumentPosition: () => 4, contains: () => false, querySelector: () => null,
      querySelectorAll: () => [], getClientRects: () => [{ top: 200, left: 100, width: 320, height: 42 }],
      getBoundingClientRect: () => ({ top: 200, left: 100, width: 320, height: 42 }),
      offsetWidth: 320, offsetHeight: 42, offsetParent: {}, dispatchEvent() {}, ...extra
    });
    const docEl = makeNode({ dataset: {} });
    const editorEl = makeNode({
      getAttribute: k => (k === 'contenteditable' ? 'true' : (k === 'role' ? 'textbox' : null)),
      textContent: '',
      innerText: '',
      dispatchEvent(e) {
        if (e?.type === 'paste' && e.clipboardData) {
          this.innerText += e.clipboardData.getData('text/plain');
          this.textContent = this.innerText;
        } else if (e?.type === 'beforeinput' && (e.inputType === 'insertText' || e.inputType === 'insertFromPaste')) {
          const text = e.dataTransfer ? e.dataTransfer.getData('text/plain') : (e.data || '');
          this.innerText += text;
          this.textContent = this.innerText;
        }
      }
    });
    const submitBtn = makeNode({
      innerText: scenario.postText, textContent: scenario.postText,
      getAttribute: k => (k === 'role' ? 'button' : (k === 'aria-label' ? scenario.postText : null)),
      getBoundingClientRect: () => ({ top: 450, left: 100, width: 420, height: 38 }),
      click() { submitted = true; dialogEl.isConnected = false; }
    });
    const dialogEl = makeNode({
      getAttribute: k => (k === 'role' ? 'dialog' : null),
      querySelector: s => s.includes('contenteditable') ? editorEl : null,
      querySelectorAll: s => {
        if (s.includes('contenteditable')) return [editorEl];
        if (s.includes('button')) return [submitBtn];
        return [];
      }
    });
    const composerBox = makeNode({
      querySelector: s => s.includes('/profile.php') ? makeNode() : null,
      querySelectorAll: s => s.includes('button') ? [openerBtn, makeNode(), makeNode()] : []
    });
    const openerBtn = makeNode({
      innerText: scenario.openerText, textContent: scenario.openerText,
      parentElement: composerBox,
      getAttribute: k => (k === 'role' ? 'button' : (k === 'tabindex' ? '0' : null)),
      click() { opened = true; }
    });
    const mainEl = makeNode({
      querySelectorAll: s => s.includes('button') ? [openerBtn] : []
    });
    const doc = {
      cookie: 'c_user=1000123456; xs=ok', title: 'Group', body: { innerText: '' },
      head: docEl, documentElement: docEl, createElement: () => makeNode(),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }), hasFocus: () => true,
      querySelector: s => s === '[role="main"]' ? mainEl : null,
      querySelectorAll: s => {
        if (opened && s.includes('[role="dialog"]')) return [dialogEl];
        if (s.includes('[role="button"]') || s.includes('button')) return [openerBtn];
        return [];
      },
      execCommand: (_c, _u, v) => { editorEl.textContent += v; editorEl.innerText = editorEl.textContent; return true; }
    };
    class FakeEvent { constructor(t, a = {}) { this.type = t; Object.assign(this, a); } }
    class FakeDate extends Date { static now() { return clock; } }
    const sandbox = {
      document: doc, location: { origin: 'https://www.facebook.com', pathname: '/groups/test/', href: 'https://www.facebook.com/groups/test/' },
      getComputedStyle: el => el === submitBtn
        ? { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(8, 102, 255)' }
        : { display: 'block', visibility: 'visible', opacity: '1' },
      Date: FakeDate, setTimeout: (f, ms = 0) => { clock += ms; return setTimeout(f, 0); }, clearTimeout,
      atob, File, URL, crypto: globalThis.crypto, Node: { DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4 },
      Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent,
      CustomEvent: FakeEvent, ClipboardEvent: FakeEvent, InputEvent: FakeEvent,
      DataTransfer: class { constructor() { this.data = {}; this.files = []; this.items = { add: () => {} }; } setData(k, v) { this.data[k] = v; } getData(k) { return this.data[k] || ''; } },
      scrollTo() {}, scrollBy() {}, innerWidth: 1280, HTMLInputElement: class {},
      addEventListener() {}, dispatchEvent() {}, hasFocus: () => true,
      getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
      chrome: { runtime: { onMessage: { addListener: f => { listener = f; } }, async sendMessage(m) { if (m.type === 'RESULT') results.push(m); return { ok: true }; } } }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(subSource, sandbox);
    await new Promise(resolve => listener({
      type: 'RUN',
      job: { token: 'foreign-' + scenario.name, url: 'https://www.facebook.com/groups/test/', text: 'Noi dung dang bai quoc te', mode: 'auto', accountId: 'acc1' }
    }, {}, resolve));
    for (let i = 0; i < 80 && !results.length; i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(opened, true, `Failed to open composer for ${scenario.name}: ${JSON.stringify(results)}`);
    assert.equal(submitted, true, `Failed to click submit for ${scenario.name}: ${JSON.stringify(results)}`);
    assert.equal(results[0]?.status, 'submitted', `Unexpected status for ${scenario.name}: ${JSON.stringify(results)}`);
  }
});

test('group URL check accepts numeric ID -> vanity slug redirects, host/subpath/query differences, and retries discover/joins redirects cleanly', async () => {
  const runCase = async ({ locPath, locHref, jobUrl, resolvedGroupUrl = null, html = '' }) => {
    const h = harness('', false, 'post published');
    // Re-create a tiny custom sandbox reusing harness pattern with custom location & HTML
    let opened = false;
    let listener = null;
    const results = [];
    let clock = 1000;
    const rect = () => ({ top: 100, left: 100, right: 280, bottom: 136, width: 180, height: 36 });
    const makeEl = (extra = {}) => ({
      isConnected: true, hidden: false, tagName: 'DIV', children: [], dataset: {},
      innerText: '', textContent: '', innerHTML: '',
      closest: () => null, getAttribute: () => null, setAttribute() {},
      focus() {}, scrollIntoView() {}, compareDocumentPosition: () => 0, contains: () => false,
      querySelector: () => null, querySelectorAll: () => [],
      getClientRects: () => [rect()], getBoundingClientRect: () => rect(),
      offsetWidth: 180, offsetHeight: 36, offsetParent: {}, dispatchEvent() {},
      ...extra
    });
    const editor = makeEl({
      dispatchEvent(e) {
        if (e.type === 'paste') {
          this.innerText += e.clipboardData.getData('text/plain');
          this.textContent = this.innerText;
        }
      }
    });
    const dialog = makeEl({
      innerText: 'Create post',
      querySelector: s => s.includes('contenteditable') ? editor : null,
      querySelectorAll: s => s.includes('contenteditable') ? [editor] : []
    });
    const opener = makeEl({ innerText: 'Write something...', click() { opened = true; } });
    const docEl = makeEl({ innerHTML: html });
    const doc = {
      cookie: 'c_user=1000123456; xs=ok', title: 'Group', body: { innerText: '' },
      head: docEl, documentElement: docEl, createElement: () => makeEl(),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }), hasFocus: () => true,
      querySelector: () => (opened ? dialog : null),
      querySelectorAll: s => {
        if (s.includes('button')) return [opener];
        if (s.includes('dialog')) return opened ? [dialog] : [];
        return [];
      },
      execCommand: (_c, _u, t) => { editor.innerText += (t || ''); editor.textContent = editor.innerText; return true; }
    };
    class FakeEvent { constructor(t, a = {}) { this.type = t; Object.assign(this, a); } }
    class FakeDate extends Date { static now() { return clock; } }
    const ctx = {
      document: doc,
      location: { origin: 'https://www.facebook.com', pathname: locPath, href: locHref },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      Date: FakeDate, setTimeout: (f, ms = 0) => { clock += ms; return setTimeout(f, 0); }, clearTimeout,
      atob, File, URL, crypto: globalThis.crypto, Node: { DOCUMENT_POSITION_PRECEDING: 2 },
      Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent,
      CustomEvent: FakeEvent, ClipboardEvent: FakeEvent, InputEvent: FakeEvent,
      DataTransfer: class { constructor() { this.data = {}; this.files = []; } setData(k, v) { this.data[k] = v; } getData(k) { return this.data[k] || ''; } },
      scrollTo() {}, scrollBy() {}, innerWidth: 1280, HTMLInputElement: class {},
      addEventListener() {}, dispatchEvent() {}, hasFocus: () => true,
      getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
      chrome: { runtime: { onMessage: { addListener: f => { listener = f; } }, async sendMessage(m) { if (m.type === 'RESULT') results.push(m); return { ok: true }; } } }
    };
    ctx.window = ctx; ctx.globalThis = ctx;
    vm.runInNewContext(source, ctx);
    await new Promise(resolve => listener({
      type: 'RUN',
      job: { token: 'url-case', accountId: 'acc1', url: jobUrl, resolvedGroupUrl, text: 'Noi dung test URL', mode: 'preview', randomTag: false, humanBehavior: false }
    }, {}, resolve));
    for (let i = 0; i < 60 && !results.length; i++) await new Promise(r => setTimeout(r, 10));
    return results[0];
  };

  // 1. Numeric ID redirected to vanity slug (worker passes resolvedGroupUrl) -> MUST succeed
  const r1 = await runCase({
    locPath: '/groups/chototdanang/',
    locHref: 'https://www.facebook.com/groups/chototdanang/',
    jobUrl: 'https://www.facebook.com/groups/487905509774865/',
    resolvedGroupUrl: 'https://www.facebook.com/groups/chototdanang/'
  });
  assert.equal(r1?.status, 'preview', `Expected preview on vanity slug redirect, got ${JSON.stringify(r1)}`);

  // 2. Numeric ID redirected to vanity slug verified via page HTML fb://group/<id> -> MUST succeed
  const r2 = await runCase({
    locPath: '/groups/raovatdanang/',
    locHref: 'https://www.facebook.com/groups/raovatdanang/',
    jobUrl: 'https://www.facebook.com/groups/487905509774865/',
    html: '<meta property="al:android:url" content="fb://group/487905509774865">'
  });
  assert.equal(r2?.status, 'preview', `Expected preview via DOM group ID match, got ${JSON.stringify(r2)}`);

  // 3. Bare facebook.com + ?ref=share vs www.facebook.com + /buy_sell_discussion -> MUST succeed
  const r3 = await runCase({
    locPath: '/groups/487905509774865/buy_sell_discussion',
    locHref: 'https://www.facebook.com/groups/487905509774865/buy_sell_discussion',
    jobUrl: 'https://facebook.com/groups/487905509774865/?ref=share'
  });
  assert.equal(r3?.status, 'preview', `Expected preview on host/subpath/query variation, got ${JSON.stringify(r3)}`);

  // 4. Redirected to /groups/discover -> triggers needsNavUrl retry instead of raw mismatch error
  const r4 = await runCase({
    locPath: '/groups/discover/',
    locHref: 'https://www.facebook.com/groups/discover/',
    jobUrl: 'https://www.facebook.com/groups/487905509774865/'
  });
  assert.equal(r4?.status, 'queued');
  assert.equal(r4?.needsNavUrl, 'https://www.facebook.com/groups/487905509774865/');

  // 5. Genuine unrelated group mismatch (no resolvedGroupUrl, no DOM ref) -> still catches with pathname diagnostic
  const r5 = await runCase({
    locPath: '/groups/completely_other_group/',
    locHref: 'https://www.facebook.com/groups/completely_other_group/',
    jobUrl: 'https://www.facebook.com/groups/487905509774865/'
  });
  assert.equal(r5?.status, 'error');
  assert.match(r5?.note || '', /Trang không còn đúng nhóm đã chọn.*completely_other_group/);
});
