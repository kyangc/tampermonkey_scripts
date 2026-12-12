import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const core = require('../scripts/m-team-torrent-enhancer.user.js');
const scriptText = readFileSync(require.resolve('../scripts/m-team-torrent-enhancer.user.js'), 'utf8');

const NOW = Date.parse('2026-07-04T12:00:00+08:00');

test('extracts torrent items from the M-Team search API response', () => {
  const response = {
    code: '0',
    data: {
      pageNumber: 1,
      data: [
        { id: '1001', name: 'first' },
        { id: '1002', name: 'second' },
      ],
    },
  };

  assert.deepEqual(core.extractSearchItems(response).map((item) => item.id), ['1001', '1002']);
});

test('computes a stronger hotness score only when a torrent is both new and active', () => {
  const freshActive = {
    createdDate: '2026-07-04T08:00:00+08:00',
    status: {
      seeders: '160',
      leechers: '34',
      timesCompleted: '320',
      comments: '8',
    },
  };
  const oldActive = {
    ...freshActive,
    createdDate: '2026-05-01T08:00:00+08:00',
  };
  const freshQuiet = {
    createdDate: '2026-07-04T08:00:00+08:00',
    status: {
      seeders: '2',
      leechers: '0',
      timesCompleted: '1',
      comments: '0',
    },
  };

  const activeScore = core.computeHotnessScore(freshActive, NOW);
  const oldScore = core.computeHotnessScore(oldActive, NOW);
  const quietScore = core.computeHotnessScore(freshQuiet, NOW);

  assert.ok(activeScore.score > 0.55, `expected fresh active score to be high, got ${activeScore.score}`);
  assert.ok(activeScore.alpha > oldScore.alpha, 'fresh active torrents should be visibly hotter than old active torrents');
  assert.ok(activeScore.alpha > quietScore.alpha, 'fresh active torrents should be visibly hotter than fresh quiet torrents');
  assert.equal(oldScore.alpha, 0, 'old active torrents should not be highlighted');
  assert.equal(quietScore.alpha, 0, 'fresh quiet torrents should not be highlighted');
});

test('marks older but heavily seeded active torrents as hot', () => {
  const heavilySeeded = {
    createdDate: '2026-06-09T12:00:00+08:00',
    status: {
      seeders: '1556',
      leechers: '20',
      comments: '7',
    },
  };

  const score = core.computeHotnessScore(heavilySeeded, NOW);

  assert.ok(score.score >= 0.5, `expected 25-day heavily seeded torrent to pass hot threshold, got ${score.score}`);
  assert.ok(score.alpha > 0, 'expected visible hot color');
});

test('does not mark torrents older than the new-hot window even when very active', () => {
  const oldButActive = {
    createdDate: '2026-06-03T12:00:00+08:00',
    status: {
      seeders: '3000',
      leechers: '500',
      comments: '80',
    },
  };

  const score = core.computeHotnessScore(oldButActive, NOW);

  assert.equal(score.scores.recency, 0);
  assert.equal(score.alpha, 0);
});

test('does not mark just-published torrents as hot without enough activity', () => {
  const freshButNotHot = {
    createdDate: '2026-07-04T11:20:00+08:00',
    status: {
      seeders: '20',
      leechers: '3',
      comments: '0',
    },
  };

  const score = core.computeHotnessScore(freshButNotHot, NOW);

  assert.equal(score.scores.recency, 1);
  assert.ok(score.activityScore < score.minActivityScore);
  assert.equal(score.score, 0);
  assert.equal(score.alpha, 0);
});

test('marks mid-window torrents with very high seeders as hot even with low leechers', () => {
  const highSeederLowLeecher = {
    createdDate: '2026-06-18T12:00:00+08:00',
    status: {
      seeders: '1427',
      leechers: '1',
      comments: '0',
    },
  };

  const score = core.computeHotnessScore(highSeederLowLeecher, NOW);

  assert.ok(score.score >= 0.45, `expected 16-day high-seeder torrent to pass hot threshold, got ${score.score}`);
  assert.ok(score.alpha > 0, 'expected visible hot color');
});

test('hotness weights time above seeders and leechers, with comments lower', () => {
  const score = core.computeHotnessScore({
    createdDate: '2026-07-04T08:00:00+08:00',
    status: {
      seeders: '160',
      leechers: '34',
      comments: '8',
    },
  }, NOW);

  assert.ok(score.weights.recency > score.weights.seeders);
  assert.equal(score.weights.seeders, score.weights.leechers);
  assert.ok(score.weights.leechers > score.weights.comments);
});

test('extracts torrent ids from detail URLs', () => {
  assert.equal(core.getTorrentIdFromUrl('/detail/123456'), '123456');
  assert.equal(core.getTorrentIdFromUrl('https://kp.m-team.cc/detail/123456?foo=bar'), '123456');
  assert.equal(core.getTorrentIdFromUrl('/browse/adult'), null);
});

test('marks viewed torrents and prunes the oldest entries', () => {
  let store = {};

  store = core.markViewedInStore(store, '1001', NOW - 3000, { maxEntries: 2 });
  store = core.markViewedInStore(store, '1002', NOW - 2000, { maxEntries: 2 });
  store = core.markViewedInStore(store, '1003', NOW - 1000, { maxEntries: 2 });

  assert.equal(core.isViewedInStore(store, '1001'), false);
  assert.equal(core.isViewedInStore(store, '1002'), true);
  assert.equal(core.isViewedInStore(store, '1003'), true);
});

test('unmarking and toggling viewed torrents preserve the input and honor the entry limit', () => {
  const store = Object.freeze({ 1001: NOW - 2, 1002: NOW - 1 });
  assert.deepEqual(core.unmarkViewedInStore(store, 1002), { 1001: NOW - 2 });
  assert.deepEqual(core.unmarkViewedInStore(store, '9999', { maxEntries: 1 }), { 1002: NOW - 1 });
  const marked = core.toggleViewedInStore(store, '1003', NOW, { maxEntries: 2 });
  assert.deepEqual(marked, { 1002: NOW - 1, 1003: NOW });
  assert.deepEqual(core.toggleViewedInStore(marked, '1003'), { 1002: NOW - 1 });
});

function browseFixture(storage = new Map(), GM) {
  const handlers = {};
  const elements = new Map();
  const location = new URL('https://kp.m-team.cc/browse/movie');
  const classList = () => Object.assign(new Set(), {
    toggle(name, on) { if (on) this.add(name); else this.delete(name); },
  });
  const rows = ['1001', '1002'].map((id) => {
    const cell = { classList: classList(), querySelector: () => null, querySelectorAll: () => [] };
    const row = {
      classList: classList(), cells: Array(6).fill(cell), dataset: {}, style: { setProperty() {} },
      closest: (selector) => selector === 'tr' ? row : null,
      querySelector: (selector) => selector === 'a[href*="/detail/"]' ? row.link : null,
      querySelectorAll: () => [],
      removeAttribute(name) { delete this[name]; },
    };
    row.link = {
      getAttribute: () => `/detail/${id}`,
      closest: (selector) => selector === 'tr' ? row : selector === 'a[href*="/detail/"]' ? row.link : null,
    };
    return row;
  });
  const document = {
    documentElement: { classList: classList() },
    body: { appendChild(element) { elements.set(element.id, element); } },
    getElementById: (id) => elements.get(id),
    createElement: () => ({
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, listener) { this[name] = listener; },
      remove() { elements.delete(this.id); },
    }),
    addEventListener(name, listener, capture) { if (capture) handlers[name] = listener; },
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'table a[href*="/detail/"]' ? rows.map((row) => row.link) : [],
  };
  document.head = document.body;
  const page = {
    document, location,
    localStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    addEventListener(name, listener) { handlers[name] = listener; },
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback) => callback(),
    fetch: async (url) => ({ url, clone: () => ({ json: async () => page.payload }) }),
  };
  runInNewContext(scriptText, { window: page, GM, URL, MutationObserver: class { observe() {} } });
  return {
    rows, page, storage,
    toggle: () => elements.get('mte-hide-viewed-toggle'),
    hiding: () => document.documentElement.classList.has('mte-hide-viewed'),
    viewed: () => JSON.parse(storage.get('m-team:torrent-enhancer:viewed:v1') || '{}'),
    navigate(path) { location.pathname = path; handlers.popstate(); },
    activate(target, type, button, altKey = false) {
      const event = {
        target, type, button, altKey,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
      };
      handlers[type](event);
      return event;
    },
  };
}

test('right-click leaves a torrent unseen while middle-click and ordinary clicks mark it viewed', () => {
  const { rows, activate, viewed } = browseFixture();
  activate(rows[0].link, 'auxclick', 2);
  assert.deepEqual(viewed(), {});
  activate(rows[0].link, 'auxclick', 1);
  assert.ok(viewed()['1001']);
  const click = activate(rows[1].link, 'click', 0);
  assert.ok(viewed()['1002']);
  assert.ok(!click.defaultPrevented);
});

test('Alt+Click toggles a browse row or its detail link without navigating', () => {
  const { rows: [row], activate, viewed, navigate } = browseFixture();
  const click = activate(row.link, 'click', 0, true);
  assert.ok(click.defaultPrevented);
  assert.ok(click.stopped);
  assert.ok(viewed()['1001']);
  assert.ok(row.classList.has('mte-viewed-row'));
  assert.ok(activate(row, 'click', 0, true).defaultPrevented);
  assert.deepEqual(viewed(), {});
  assert.ok(!row.classList.has('mte-viewed-row'));
  navigate('/detail/1001');
  assert.ok(!activate(row.link, 'click', 0, true).defaultPrevented);
  assert.ok(viewed()['1001']);
});

test('hide viewed counts current rows, persists across loads and only applies on browse routes', () => {
  const { rows, activate, toggle, hiding, storage, navigate } = browseFixture();
  assert.equal(toggle().textContent, '隐藏已看 (0)');
  assert.equal(toggle()['aria-pressed'], 'false');
  activate(rows[0].link, 'click', 0);
  toggle().click();
  assert.ok(hiding());
  assert.equal(toggle().textContent, '显示已看 (1)');
  assert.equal(toggle()['aria-pressed'], 'true');
  assert.deepEqual(JSON.parse(storage.get('m-team:torrent-enhancer:prefs:v1')), { hideViewed: true });
  assert.ok(browseFixture(storage).hiding());
  navigate('/detail/9999');
  assert.equal(toggle(), undefined);
  assert.ok(!hiding());
  navigate('/browse');
  assert.equal(toggle().textContent, '显示已看 (1)');
  toggle().click();
  assert.ok(!hiding());
  assert.equal(toggle().textContent, '隐藏已看 (1)');
});

test('the 2000-entry torrent cache evicts the oldest row after a detail refresh', async () => {
  const { page, rows } = browseFixture();
  const hot = { createdDate: Date.now(), seeders: 1500, leechers: 200, comments: 50 };
  page.payload = { list: Array.from({ length: 2000 }, (_, i) => ({ id: i + 1001, ...hot })) };
  await page.fetch('/api/torrent/search');
  assert.ok(rows.every((row) => row.classList.has('mte-hot-row')));
  page.payload = { id: 1001, ...hot };
  await page.fetch('/api/torrent/detail');
  page.payload = { list: [{ id: 3001 }] };
  await page.fetch('/api/torrent/search');
  assert.ok(rows[0].classList.has('mte-hot-row'));
  assert.ok(!rows[1].classList.has('mte-hot-row'));
});

test('uses row-level hot styling without an inline badge that consumes title width', () => {
  const hotTorrent = {
    createdDate: '2026-07-04T08:00:00+08:00',
    status: {
      seeders: '160',
      leechers: '34',
      timesCompleted: '320',
      comments: '8',
    },
  };

  const visualState = core.computeRowVisualState(hotTorrent, false, NOW);

  assert.equal(visualState.hot, true);
  assert.equal(visualState.renderInlineBadge, false);
  assert.ok(Number(visualState.cssVars['--mte-hot-alpha']) > 0.38);
  assert.equal(Object.hasOwn(visualState.cssVars, '--mte-hot-alpha-mid'), false);
  assert.equal(Object.hasOwn(visualState.cssVars, '--mte-hot-alpha-end'), false);
});

test('treats moderately recent active torrents as hot', () => {
  const moderatelyRecentActive = {
    createdDate: '2026-06-25T12:00:00+08:00',
    status: {
      seeders: '120',
      leechers: '12',
      timesCompleted: '180',
      comments: '3',
    },
  };

  const score = core.computeHotnessScore(moderatelyRecentActive, NOW);

  assert.ok(score.activityScore >= score.minActivityScore);
  assert.ok(score.score >= 0.45, `expected moderately recent active torrent to pass hot threshold, got ${score.score}`);
  assert.ok(score.alpha > 0, 'expected visible hot color');
});

test('route changes always request a row refresh, including returning from detail to browse', () => {
  assert.deepEqual(core.getRouteUpdate('https://kp.m-team.cc/detail/123456'), {
    shouldRefreshRows: true,
    viewedId: '123456',
  });
  assert.deepEqual(core.getRouteUpdate('https://kp.m-team.cc/browse/adult'), {
    shouldRefreshRows: true,
    viewedId: null,
  });
});

test('style sheet does not reset row-level CSS variables on cells and defines BT action styles', () => {
  const styleText = core.getStyleText();

  assert.match(styleText, /tr\.mte-row \{/);
  assert.match(styleText, /html\.mte-hide-viewed tr\.mte-viewed-row\s*\{\s*display: none !important;/);
  assert.doesNotMatch(styleText, /90deg/);
  assert.doesNotMatch(styleText, /--mte-hot-alpha-mid/);
  assert.doesNotMatch(styleText, /--mte-hot-alpha-end/);
  assert.doesNotMatch(styleText, /tr\.mte-row > td \{[^}]*--mte-hot-alpha:\s*0;/s);
  assert.doesNotMatch(styleText, /tr\.mte-row > td \{[^}]*--mte-viewed-alpha:\s*0;/s);
  assert.match(styleText, /\.mte-bt-btn/);
  assert.match(styleText, /\.mte-bt-popover/);
  assert.match(styleText, /\.mte-bt-detail-space[^}]*flex-wrap:\s*wrap\s*!important/s);
  assert.match(styleText, /\.mte-bt-btn-detail[^}]*white-space:\s*nowrap\s*!important/s);
});

test('recognizes browse pages and detail items', () => {
  assert.equal(core.isBrowsePage(), false);
  assert.equal(core.isBrowsePage('/browse'), true);
  assert.equal(core.isBrowsePage('/browse/adult'), true);
  assert.equal(core.isBrowsePage('/browse/movie'), true);
  assert.equal(core.isBrowsePage('/browse/movie/hd'), true);
  assert.equal(core.isBrowsePage('/browser'), false);
  assert.equal(core.isBrowsePage('/'), false);
  assert.equal(core.isBrowsePage('/detail/123'), false);

  assert.deepEqual(core.extractDetailItem({ code: '0', data: { id: '1309915', category: '410' } }), {
    id: '1309915',
    category: '410',
  });
  assert.equal(core.extractDetailItem({ code: '0', data: {} }), null);
});

test('suggests qBittorrent categories from M-Team category IDs and route fallback', () => {
  assert.equal(core.suggestBtCategory({ categoryId: '410', pathname: '/browse/adult' }), 'av');
  assert.equal(core.suggestBtCategory({ categoryId: '436', pathname: '/browse/adult' }), 'porn');
  assert.equal(core.suggestBtCategory({ categoryId: '425', pathname: '/browse/adult' }), 'porn');
  assert.equal(core.suggestBtCategory({ categoryId: '419', pathname: '/browse/movie' }), 'movie');
  assert.equal(core.suggestBtCategory({ categoryId: '402', pathname: '/browse/tvshow' }), 'tv');
  assert.equal(core.suggestBtCategory({ categoryId: '405', pathname: '/browse/tvshow' }), 'tv');
  assert.equal(core.suggestBtCategory({ categoryId: '999', pathname: '/browse/movie' }), 'movie');
  assert.equal(core.suggestBtCategory({ categoryId: '', pathname: '/browse/tvshow' }), 'tv');
  assert.equal(core.suggestBtCategory({ categoryId: '', pathname: '/browse/adult' }), 'av');
  assert.equal(core.suggestBtCategory({ categoryId: '', pathname: '/browse' }), 'other');
});

const gatewayKey = 'm-team:actions-gateway:config:v1';
const savedGateway = { baseUrl: 'https://gateway.example', token: 'test-token' };

async function gatewayFixture(config = savedGateway) {
  const legacy = new Map([[gatewayKey, JSON.stringify({ token: 'stale' })]]);
  const accesses = [];
  const writes = [];
  const requests = [];
  const gm = {
    async getValue(key) { return key === gatewayKey && config ? JSON.stringify(config) : null; },
    async setValue(key, value) { writes.push([key, JSON.parse(value)]); },
    xmlHttpRequest(options) { requests.push(options); },
    registerMenuCommand(_name, callback) { this.openSettings = callback; },
  };
  const { page, rows, navigate } = browseFixture({
    get(key) { if (key === gatewayKey) accesses.push('read'); return legacy.get(key); },
    set(key, value) { if (key === gatewayKey) accesses.push('write'); legacy.set(key, value); },
    delete: (key) => legacy.delete(key),
  }, gm);
  await flush();

  const nodes = [];
  const { document } = page;
  const create = document.createElement;
  document.createElement = document.createElementNS = () => {
    const node = {
      ...create(), dataset: {}, style: {}, classList: new Set(),
      append() {}, appendChild() {}, focus() {}, querySelector: () => null,
      getBoundingClientRect: () => ({ right: 100, top: 0, bottom: 10, width: 50, height: 10 }),
    };
    nodes.push(node);
    return node;
  };
  const anchor = { classList: new Set(), insertAdjacentElement(_position, button) { this.bt = button; } };
  rows[0].cells[5] = {
    ...rows[0].cells[5],
    querySelector: (selector) => selector === 'button:not(.mte-bt-btn)' ? anchor : anchor.bt,
  };
  navigate('/browse/movie');
  const find = (className) => nodes.findLast((node) => node.className === className);
  return {
    gm, page, legacy, accesses, writes, requests, button: anchor.bt, find,
    async settings() {
      gm.openSettings();
      await flush();
      return {
        url: nodes.findLast((node) => node.type === 'url'),
        token: nodes.findLast((node) => node.type === 'password'),
        save: find('mte-bt-modal-btn primary'),
      };
    },
  };
}

function click(node, isTrusted) {
  return node.click({ isTrusted, preventDefault() {}, stopPropagation() {} });
}

test('gateway config purges page storage without reading or writing it, even when GM has no token', async () => {
  const { legacy, accesses, writes, settings } = await gatewayFixture(null);
  assert.equal(legacy.has(gatewayKey), false);
  const { token, save } = await settings();
  await click(save, true);
  assert.equal(writes.length, 0);
  legacy.set(gatewayKey, 'stale');
  token.value = ' new-token ';
  await click(save, true);
  assert.deepEqual(writes, [[gatewayKey, { baseUrl: 'https://actions.kyangc.net', token: 'new-token' }]]);
  assert.equal(legacy.has(gatewayKey), false);
  assert.deepEqual(accesses, []);
});

test('settings keep the saved token out of the DOM and only trusted saves can reuse it', async () => {
  const { settings, writes, accesses, legacy } = await gatewayFixture();
  const { url, token, save } = await settings();
  assert.equal(token.value, '');
  assert.equal(token.placeholder, '已配置 Token（留空保持不变，输入新值可替换）');
  url.value = 'https://other.example';
  legacy.set(gatewayKey, 'stale');
  await click(save, false);
  assert.equal(legacy.has(gatewayKey), true);
  assert.equal(writes.length, 0);
  await click(save, true);
  assert.equal(legacy.has(gatewayKey), false);
  assert.deepEqual(writes, [[gatewayKey, { ...savedGateway, baseUrl: url.value }]]);
  assert.deepEqual(accesses, []);
});

test('missing or rejected GM writes leave the previous gateway config intact', async () => {
  const { gm, settings, accesses } = await gatewayFixture();
  for (const setValue of [undefined, async () => { throw new Error('denied'); }]) {
    gm.setValue = setValue;
    const { url, token, save } = await settings();
    url.value = 'https://unsaved.example';
    token.value = 'unsaved';
    await click(save, true);
    assert.equal((await settings()).url.value, savedGateway.baseUrl);
  }
  assert.deepEqual(accesses, []);
});

test('BT controls require trusted clicks and only submit once while a torrent is loading', async () => {
  const { button, find, requests, writes } = await gatewayFixture();
  click(button, false);
  assert.equal(find('mte-bt-popover'), undefined);
  click(button, true);
  const cfg = find('mte-bt-cfg-btn');
  const item = find('mte-bt-cat-item');
  click(cfg, false);
  click(item, false);
  await flush();
  assert.equal(find('mte-bt-modal'), undefined);
  assert.equal(requests.length, 0);
  assert.equal(writes.length, 0);
  click(cfg, true);
  await flush();
  assert.ok(find('mte-bt-modal'));
  click(find('mte-bt-modal-btn'), true);
  click(button, true);
  const category = find('mte-bt-cat-item');
  click(category, true);
  click(category, true);
  await flush();
  click(category, true);
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.Authorization, 'Bearer test-token');
  assert.equal(JSON.parse(requests[0].data).torrent_id, '1001');
  requests[0].onload({ status: 200, responseText: '{"ok":true}' });
  await flush();
  click(button, true);
  click(find('mte-bt-cat-item'), true);
  await flush();
  assert.equal(requests.length, 2);
});

test('missing GM request support never forwards credentials to the page fetch function', async () => {
  const { gm, page, button, find } = await gatewayFixture();
  delete gm.xmlHttpRequest;
  let calls = 0;
  page.fetch = async () => { calls++; };
  click(button, true);
  click(find('mte-bt-cat-item'), true);
  await flush();
  assert.equal(calls, 0);
  assert.ok(find('mte-bt-toast err'));
});

test('builds gateway download requests and parses responses safely', () => {
  assert.equal(core.normalizeGatewayBaseUrl('https://actions.kyangc.net/'), 'https://actions.kyangc.net');
  assert.throws(() => core.normalizeGatewayBaseUrl('javascript:alert(1)'));

  const req = core.buildMteamDownloadRequest({
    baseUrl: 'https://actions.kyangc.net/',
    token: 'tok-123',
    torrentId: '1309915',
    category: 'av',
  });
  assert.equal(req.url, 'https://actions.kyangc.net/v1/actions/mteam.download');
  assert.equal(req.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(JSON.parse(req.body), {
    torrent_id: '1309915',
    category: 'av',
    paused: false,
  });

  const ok = core.parseGatewayResponse(
    200,
    JSON.stringify({ ok: true, torrent_id: '1309915', category: 'av', torrent_name: 'ABC-123' }),
  );
  assert.equal(ok.ok, true);
  assert.match(ok.message, /ABC-123/);

  const unauth = core.parseGatewayResponse(401, JSON.stringify({ ok: false, message: 'Invalid Bearer token' }));
  assert.equal(unauth.ok, false);
  assert.equal(unauth.message, 'Invalid Bearer token');

  const badGateway = core.parseGatewayResponse(502, '<html>502</html>');
  assert.equal(badGateway.ok, false);
  assert.match(badGateway.message, /502/);
});
