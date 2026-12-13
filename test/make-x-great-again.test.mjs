import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const core = require('../scripts/make-x-great-again.user.js');
const scriptText = readFileSync(new URL('../scripts/make-x-great-again.user.js', import.meta.url), 'utf8');
const mxgaSourceText = readFileSync(
  new URL('../src/userscripts/make-x-great-again.entry.js', import.meta.url),
  'utf8',
);

function metadataValues(key) {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...scriptText.matchAll(new RegExp(`^//\\s+@${escapedKey}\\s+(.+)$`, 'gm'))]
    .map((match) => match[1].trim());
}

const keys = core.STORAGE_KEYS;
const token = 'write-token-long-enough-for-tests';

function sharedStorage() {
  const store = { [keys.filterSync]: { token, deviceId: 'device-local' } };
  const requests = [];
  const writes = [];
  const gm = {
    info: { script: { version: '9.8.7' } },
    async getValue(key, fallback) {
      if (key === gm.failedKey) throw new Error('read denied');
      return structuredClone(store[key] ?? fallback);
    },
    async setValue(key, value) {
      writes.push(key);
      if (key === gm.failedWriteKey) throw new Error('write denied');
      store[key] = structuredClone(value);
    },
    async xmlHttpRequest(request) {
      requests.push(request);
      return { status: 200, responseText: JSON.stringify({ revision: 1 }) };
    },
  };
  return { gm, requests, store, writes };
}

class FakeElement {}

async function openTab(gm, items = [], extra = {}) {
  const tab = { events: {}, toolbar: [] };
  const host = extra.host || { id: 'mxga-userscript-root', contains: () => false };
  runInNewContext(mxgaSourceText, {
    ...core, GM: gm, crypto, URL, TextEncoder,
    Element: FakeElement, HTMLElement: FakeElement,
    getSelection: extra.getSelection || (() => null),
    document: {
      documentElement: { hasAttribute: () => false, setAttribute() {} },
      addEventListener(name, callback) { tab.events[name] = callback; },
      querySelectorAll: () => items,
      visibilityState: 'visible',
      activeElement: extra.activeElement || null,
    },
    MutationObserver: class { observe() {} },
    addEventListener() {}, clearTimeout() {},
    setTimeout(callback) { tab.scheduledSelection = callback; },
    setInterval(callback) { tab.tick = callback; },
    createMxgaVideoSource() {},
    createMxgaUi(_global, callbacks, position, version) {
      Object.assign(tab, { callbacks, position, version });
      return {
        host,
        render(view) { tab.view = view; },
        showUndo() {},
        showSelectionToolbar(candidate) { tab.toolbar.push(candidate); },
        hideSelectionToolbar() { tab.toolbar.push(null); },
      };
    },
  });
  await flush();
  assert.ok(tab.view);
  return tab;
}

test('scanner and manual hiding recognize UserName and honor the stored quote preference', async () => {
  const { gm, store } = sharedStorage();
  delete store[keys.filterSync];
  store[keys.settings] = { blockedKeywords: ['quoted phrase'], includeQuotedTweets: true };
  const name = Object.assign(new FakeElement(), {
    querySelectorAll: () => [{ getAttribute: () => '/alice' }],
  });
  const item = Object.assign(new FakeElement(), {
    isConnected: true, closest: () => null, dataset: {},
    style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {} },
    querySelector: (selector) => selector.includes('"UserName"') ? name : null,
    querySelectorAll: (selector) => selector.includes('tweetText')
      ? [{ textContent: 'main' }, { textContent: 'QUOTED phrase' }] : [],
  });
  const tab = await openTab(gm, [item]);
  assert.equal(item.dataset.mxgaUserscriptHandle, 'alice');
  item.dataset = {};
  await tab.callbacks.onHide('alice');
  assert.equal(item.dataset.mxgaUserscriptHandle, 'alice');
});

test('a replaced token aborts stale sync and a missing device ID keeps the local ID', async () => {
  const { gm, store, requests, writes } = sharedStorage();
  const tab = await openTab(gm);
  store[keys.filterSync] = { token: 'another-token-long-enough-for-tests' };
  writes.length = 0;
  tab.callbacks.onFilterSync();
  await flush();
  assert.equal(tab.view.filterSync.token, store[keys.filterSync].token);
  assert.equal(tab.view.filterSync.deviceId, 'device-local');
  assert.deepEqual(writes, []);
  assert.equal(requests.length, 1);
});

test('stale tabs preserve newer keywords, preferences and account edits', async () => {
  const { gm, store, requests } = sharedStorage();
  const a = await openTab(gm);
  const b = await openTab(gm);
  await a.callbacks.onBlockedKeywordsChange('alpha');
  assert.equal(b.view.settings.blockedKeywords.length, 0);
  await b.callbacks.onIncludeQuotedTweetsChange(true);
  assert.deepEqual(store[keys.settings].blockedKeywords, ['alpha']);
  b.callbacks.onFilterSync();
  await flush();
  assert.equal(JSON.parse(requests.at(-1).data).document.items['keyword:alpha'].deleted, false);

  await b.callbacks.onBlockKeyword('beta');
  await a.callbacks.onBlockKeyword('gamma');
  b.callbacks.onEnabledChange(false);
  await flush();
  assert.deepEqual(store[keys.settings], {
    enabled: false, includeQuotedTweets: true, blockedKeywords: ['alpha', 'beta', 'gamma'],
  });
  await a.callbacks.onHide('foo');
  await b.callbacks.onHide('bar');
  assert.deepEqual(store[keys.hidden].map(({ handle }) => handle).sort(), ['bar', 'foo']);
  a.callbacks.onRestore('foo');
  await flush();
  assert.deepEqual(store[keys.hidden].map(({ handle }) => handle), ['bar']);
  await b.callbacks.onHide('baz');
  assert.deepEqual(store[keys.hidden].map(({ handle }) => handle).sort(), ['bar', 'baz']);
});

test('edits stop safely when fresh settings or hidden records cannot be read', async () => {
  for (const [key, edit] of [
    [keys.settings, (ui) => ui.onBlockKeyword('alpha')],
    [keys.settings, (ui) => ui.onIncludeQuotedTweetsChange(true)],
    [keys.hidden, (ui) => ui.onHide('foo')],
    [keys.hidden, (ui) => ui.onRestore('foo')],
  ]) {
    const { gm, store, writes } = sharedStorage();
    store[keys.hidden] = [{ handle: 'foo', hiddenAt: 123 }];
    const tab = await openTab(gm);
    writes.length = 0;
    gm.failedKey = key;
    await edit(tab.callbacks);
    await flush();
    assert.match(tab.view.error, /暂停同步.*read denied/);
    assert.deepEqual(writes, []);
  }
});

test('a partial rule write never commits the downloaded revision or deletes rules on retry', async () => {
  for (const failedKey of [keys.settings, keys.hidden]) {
    const { gm, store, writes, requests } = sharedStorage();
    const original = { ...store[keys.filterSync], revision: 2, document: { schema: 1, items: {} } };
    store[keys.filterSync] = structuredClone(original);
    const document = core.reconcileFilterDocument(null, {
      blockedKeywords: ['remote'], hiddenRecords: [{ handle: 'remote_bot', hiddenAt: 123 }],
    }, { deviceId: 'device-remote' });
    gm.xmlHttpRequest = async (request) => {
      requests.push(request);
      return { status: 200, responseText: JSON.stringify({ document, revision: 3 }) };
    };
    gm.failedWriteKey = failedKey;
    const tab = await openTab(gm);
    assert.match(tab.view.filterSync.error, /write denied/);
    assert.equal(tab.view.filterSync.revision, 2);
    assert.deepEqual(structuredClone(tab.view.filterSync.document), original.document);
    assert.deepEqual(store[keys.filterSync], original);
    assert.ok(!writes.includes(keys.filterSync));

    gm.failedWriteKey = null;
    tab.callbacks.onFilterSync();
    await flush();
    assert.equal(store[keys.filterSync].revision, 3);
    assert.deepEqual(store[keys.settings].blockedKeywords, ['remote']);
    assert.equal(store[keys.hidden][0].handle, 'remote_bot');
    for (const request of requests.filter(({ method }) => method === 'POST')) {
      assert.ok(Object.values(JSON.parse(request.data).document.items).every((item) => !item.deleted));
    }
  }
});

test('legacy oversized keywords stay local and pause sync until the editor fixes them', async () => {
  const { gm, store, requests, writes } = sharedStorage();
  const blockedKeywords = ['x'.repeat(241), 'valid'];
  store[keys.settings] = { blockedKeywords };
  const tab = await openTab(gm);
  assert.deepEqual([...tab.view.settings.blockedKeywords], blockedKeywords);
  assert.equal(tab.view.filterSync.error, '存在超过 240 字符的旧关键词，请缩短或删除后再同步。');
  tab.callbacks.onFilterSync();
  await tab.callbacks.onHide('foo');
  await flush();
  assert.deepEqual(store[keys.settings].blockedKeywords, blockedKeywords);
  assert.ok(!writes.includes(keys.filterSync));
  assert.deepEqual(requests, []);
  assert.equal(await tab.callbacks.onBlockedKeywordsChange('short\nvalid'), true);
  tab.callbacks.onFilterSync();
  await flush();
  assert.equal(tab.view.filterSync.error, '');
  assert.deepEqual(store[keys.settings].blockedKeywords, ['short', 'valid']);
  assert.equal(requests.at(-1).method, 'POST');

  // A different tab can restore legacy settings while this one is still open.
  store[keys.settings] = { blockedKeywords };
  requests.length = 0;
  writes.length = 0;
  tab.callbacks.onFilterSync();
  await flush();
  assert.match(tab.view.filterSync.error, /请缩短或删除后再同步/);
  assert.deepEqual([...tab.view.settings.blockedKeywords], blockedKeywords);
  assert.deepEqual(writes, []);
  assert.deepEqual(requests, []);
});

test('a stale tab cannot reconnect or send local cobalt settings after another tab disconnects', async () => {
  for (const trigger of ['visibility', 'manual', 'edit']) {
    const { gm, requests, store, writes } = sharedStorage();
    const a = await openTab(gm);
    const b = await openTab(gm);
    assert.equal(b.view.filterSync.token, token);
    assert.equal(requests.length, 2);
    a.callbacks.onFilterSyncTokenChange('');
    await flush();
    await gm.setValue('mxga:cobalt:v1', { endpoint: 'https://local.example/', apiKey: 'local-only' });
    a.events['mxga-cobalt-config-saved']();
    await flush();
    assert.equal(store['mxga:cobalt-sync:v2'].dirty, true);
    writes.length = 0;
    if (trigger === 'visibility') b.events.visibilitychange();
    if (trigger === 'manual') b.callbacks.onFilterSync();
    if (trigger === 'edit') await b.callbacks.onBlockedKeywordsChange('local');
    await flush();
    assert.equal(b.view.filterSync.token, '');
    assert.equal(store[keys.filterSync].token, '');
    assert.ok(!writes.includes(keys.filterSync));
    assert.equal(requests.length, 2);
    assert.equal(store['mxga:cobalt-sync:v2'].dirty, true);
  }
});

test('sync merges another tab’s rules and discards a POST result after disconnect', async () => {
  const { gm, store, requests } = sharedStorage();
  const a = await openTab(gm);
  const b = await openTab(gm);
  await a.callbacks.onBlockedKeywordsChange('new rule');
  const pending = Promise.withResolvers();
  const request = gm.xmlHttpRequest;
  gm.xmlHttpRequest = async (options) => {
    const response = await request(options);
    return options.method === 'POST' ? pending.promise : response;
  };
  b.callbacks.onFilterSync();
  await flush();
  const sent = JSON.parse(requests.at(-1).data).document;
  assert.equal(sent.items['keyword:new rule'].deleted, false);
  a.callbacks.onFilterSyncTokenChange('');
  await flush();
  const disconnected = structuredClone(store);
  pending.resolve({ status: 200, responseText: '{"revision":42}' });
  await flush();
  assert.deepEqual(store, disconnected);
  assert.equal(b.view.filterSync.token, '');
  assert.equal(b.view.filterSync.revision, 0);
});

test('failed critical reads suspend sync without tombstones until a complete reload succeeds', async () => {
  const { gm, store, requests, writes } = sharedStorage();
  store[keys.settings] = { blockedKeywords: ['keep'] };
  store[keys.hidden] = [{ handle: 'bot', hiddenAt: 123 }];
  store[keys.filterSync].document = core.reconcileFilterDocument(null, {
    ...store[keys.settings], hiddenRecords: store[keys.hidden],
  }, { deviceId: 'device-local' });
  const original = structuredClone(store);
  gm.failedKey = keys.settings;
  const tab = await openTab(gm);
  assert.match(tab.view.error, /read denied/);
  for (const key of [keys.hidden, keys.filterSync]) {
    gm.failedKey = key;
    tab.events.visibilitychange();
    await flush();
    tab.callbacks.onFilterSync();
    await flush();
    assert.match(tab.view.filterSync.error, /暂停同步/);
    assert.deepEqual(writes, []);
    assert.deepEqual(requests, []);
    assert.deepEqual(store, original);
  }
  gm.failedKey = keys.position;
  tab.tick();
  await flush();
  assert.equal(tab.view.error, null);
  assert.equal(requests.at(-1).method, 'POST');
  assert.deepEqual(JSON.parse(requests.at(-1).data).document, original[keys.filterSync].document);
  gm.failedKey = keys.hidden;
  tab.events.visibilitychange();
  await flush();
  assert.match(tab.view.error, /read denied/);
  assert.equal(requests.length, 2);
});

test('keyword editor and quick block reject oversized values before writes, including case expansion', async () => {
  const { gm, requests, writes, store } = sharedStorage();
  gm.failedKey = keys.position;
  const tab = await openTab(gm);
  assert.equal(tab.version, '9.8.7');
  assert.equal(tab.position, null);
  assert.equal(requests.length, 1);
  writes.length = 0;
  assert.equal(await tab.callbacks.onBlockedKeywordsChange('ok\n' + 'a'.repeat(241)), false);
  assert.equal(await tab.callbacks.onBlockKeyword('İ'.repeat(121)), false);
  assert.match(tab.view.error, /单条关键词不能超过 240 个字符/);
  assert.deepEqual(writes, []);
  assert.equal(await tab.callbacks.onBlockKeyword('a'.repeat(240)), true);
  assert.equal(tab.view.error, null);
  assert.equal(await tab.callbacks.onIncludeQuotedTweetsChange(true), true);
  assert.equal(store[keys.settings].includeQuotedTweets, true);
});

test('keyword blocking normalizes user settings and matches tweet text without case or spacing differences', () => {
  const settings = core.normalizeSettings({
    blockedKeywords: [' Great   insight ', '私信了解', 'great insight', '', 42],
  });

  assert.deepEqual(settings.blockedKeywords, ['Great insight', '私信了解']);
  assert.deepEqual(
    core.normalizeSettings({ blockedKeywords: 'Great insight\n私信了解\ngreat insight' })
      .blockedKeywords,
    ['Great insight', '私信了解'],
  );
  assert.equal(
    core.findBlockedKeyword('This is a GREAT\nINSIGHT — send me a DM.', settings.blockedKeywords),
    'Great insight',
  );
  assert.equal(core.findBlockedKeyword('欢迎私信了解详情', settings.blockedKeywords), '私信了解');
  assert.equal(core.findBlockedKeyword('A specific, ordinary reply.', settings.blockedKeywords), null);
  const compiled = core.compileBlockedKeywords([' Ｇreat   insight ', 'great Insight']);
  assert.deepEqual(compiled, [{ keyword: 'Great insight', normalized: 'great insight' }]);
  assert.equal(core.findBlockedKeyword('GREAT insight!', compiled), 'Great insight');
});

test('keyword blocking inspects only the tweet body rendered by X', () => {
  const tweet = {
    textContent: 'Specific reply — great insight!',
    closest: () => null,
  };
  const quotedRoot = {
    querySelector: (selector) => selector.includes('User-Name') ? {} : null,
  };
  const quotedTweet = {
    textContent: 'Card summary',
    closest: (selector) => selector === '[role="link"]' ? quotedRoot : null,
  };
  const item = {
    textContent: 'Blocked Author @blocked Specific reply — great insight! Card summary',
    querySelector: (selector) => selector === '[data-testid="tweetText"]' ? tweet : null,
    querySelectorAll: (selector) => selector === '[data-testid="tweetText"]'
      ? [tweet, quotedTweet]
      : [],
  };

  assert.equal(core.findBlockedKeywordInContent(item, ['great insight']), 'great insight');
  assert.equal(core.findBlockedKeywordInContent(item, ['Blocked Author']), null);
  assert.equal(core.findBlockedKeywordInContent(item, ['Card summary']), null);
  const compiled = core.compileBlockedKeywords(['Card summary']);
  assert.equal(core.findBlockedKeywordInContent(item, compiled, { includeQuotedTweets: false }), null);
  assert.equal(core.findBlockedKeywordInContent(item, compiled, { includeQuotedTweets: true }), 'Card summary');
  assert.equal(core.findBlockedKeywordInContent(item, ['Card summary'], { includeQuotedTweets: true }), 'Card summary');
  assert.equal(core.findBlockedKeywordInContent({ querySelector: () => null }, ['blocked']), null);
  assert.equal(core.findBlockedKeywordInContent({
    querySelector: () => quotedTweet,
    querySelectorAll: () => [quotedTweet],
  }, ['Card summary']), null);
});

test('multi-device filter documents preserve newer removals and independent additions', () => {
  const initial = core.reconcileFilterDocument(
    { items: {}, schema: 1 },
    {
      blockedKeywords: ['Spam phrase'],
      hiddenRecords: [{
        categoryText: '手动屏蔽',
        handle: 'first_bot',
        hiddenAt: 100,
        tierText: '头像操作',
      }],
    },
    { deviceId: 'device-primary', now: () => 1_000 },
  );
  const removedKeyword = core.reconcileFilterDocument(
    initial,
    {
      blockedKeywords: [],
      hiddenRecords: core.materializeFilterDocument(initial).hiddenRecords,
    },
    { deviceId: 'device-primary', now: () => 3_000 },
  );
  const addedElsewhere = core.reconcileFilterDocument(
    initial,
    {
      blockedKeywords: ['Spam phrase'],
      hiddenRecords: [
        ...core.materializeFilterDocument(initial).hiddenRecords,
        {
          categoryText: '手动屏蔽',
          handle: 'second_bot',
          hiddenAt: 200,
          tierText: '头像操作',
        },
      ],
    },
    { deviceId: 'device-secondary', now: () => 2_000 },
  );

  const merged = core.materializeFilterDocument(
    core.mergeFilterDocuments(removedKeyword, addedElsewhere),
  );
  assert.deepEqual(merged.blockedKeywords, []);
  assert.deepEqual(merged.hiddenRecords.map((record) => record.handle), [
    'second_bot',
    'first_bot',
  ]);
});

test('filter sync merges an authenticated snapshot and retries a concurrent revision', async () => {
  const local = core.reconcileFilterDocument(
    { items: {}, schema: 1 },
    {
      blockedKeywords: [],
      hiddenRecords: [{ handle: 'local_bot', hiddenAt: 300 }],
    },
    { deviceId: 'device-local', now: () => 3_000 },
  );
  const remote = core.reconcileFilterDocument(
    { items: {}, schema: 1 },
    { blockedKeywords: ['Remote phrase'], hiddenRecords: [] },
    { deviceId: 'device-remote', now: () => 1_000 },
  );
  const concurrent = core.reconcileFilterDocument(
    remote,
    {
      blockedKeywords: ['Remote phrase'],
      hiddenRecords: [{ handle: 'other_bot', hiddenAt: 200 }],
    },
    { deviceId: 'device-other', now: () => 2_000 },
  );
  const requests = [];
  const responses = [
    { body: { document: remote, revision: 2 }, status: 200 },
    { body: { document: concurrent, revision: 3 }, status: 409 },
    { body: { revision: 4 }, status: 200 },
  ];
  const synchronizer = core.createFilterSynchronizer({
    endpoint: 'https://sync.example.test',
    requestJson: async (request) => {
      requests.push(request);
      return responses.shift();
    },
  });

  const result = await synchronizer.sync({
    document: local,
    token: 'write-token-long-enough-for-tests',
  });

  assert.deepEqual(
    core.materializeFilterDocument(result.document).blockedKeywords,
    ['Remote phrase'],
  );
  assert.deepEqual(
    core.materializeFilterDocument(result.document).hiddenRecords.map((record) => record.handle),
    ['local_bot', 'other_bot'],
  );
  assert.equal(result.revision, 4);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].headers.Authorization, 'Bearer write-token-long-enough-for-tests');
  assert.ok(requests.every((request) => request.url.endsWith('/v2/snapshot')));
  assert.equal(requests[1].body.baseRevision, 2);
  assert.equal(requests[2].body.baseRevision, 3);
  assert.equal(requests[2].headers.Authorization, 'Bearer write-token-long-enough-for-tests');
});

test('a text selection becomes a block candidate only inside one primary tweet body', () => {
  const rect = { left: 100, top: 80, right: 180, bottom: 100, width: 80, height: 20 };
  const article = {
    querySelectorAll: (selector) => selector === '[data-testid="tweetText"]' ? [tweetText] : [],
  };
  const tweetText = {
    closest: (selector) => selector === 'article[data-testid="tweet"]' ? article : null,
    contains: (node) => node === startNode || node === endNode,
  };
  const startNode = {
    parentElement: { closest: () => tweetText },
  };
  const endNode = {
    parentElement: { closest: () => tweetText },
  };
  const range = {
    startContainer: startNode,
    endContainer: endNode,
    getBoundingClientRect: () => rect,
  };
  const selection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
    toString: () => '  Great\n  insight  ',
  };

  assert.deepEqual(core.getKeywordSelectionCandidate(selection), {
    keyword: 'Great insight',
    rect,
  });
  assert.equal(core.getKeywordSelectionCandidate({ ...selection, isCollapsed: true }), null);
  assert.equal(core.getKeywordSelectionCandidate({ ...selection, toString: () => 'a'.repeat(241) }), null);
  assert.equal(core.getKeywordSelectionCandidate({ ...selection, toString: () => 'İ'.repeat(121) }), null);
  assert.equal(core.getKeywordSelectionCandidate({
    ...selection,
    getRangeAt: () => ({ ...range, endContainer: { parentElement: { closest: () => ({}) } } }),
  }), null);
});

test('SimpCity search query normalization and URL builder handle handles, CJK, symbols, and limits', () => {
  assert.equal(core.normalizeSimpcitySearchQuery('  @Alice_123  '), 'Alice_123');
  assert.equal(core.normalizeSimpcitySearchQuery('foo @bar'), 'foo @bar');
  assert.equal(core.normalizeSimpcitySearchQuery('  Ｊane\n  Doe  '), 'Jane Doe');
  assert.equal(core.normalizeSimpcitySearchQuery('   '), '');
  assert.equal(core.normalizeSimpcitySearchQuery('a'.repeat(241)), '');
  assert.equal(core.normalizeSimpcitySearchQuery('İ'.repeat(121)), '');

  assert.equal(
    core.buildSimpcitySearchUrl('  @Alice_123  '),
    'https://simpcity.cr/search/search?keywords=Alice_123',
  );
  assert.equal(
    core.buildSimpcitySearchUrl('Jane Doe & Co + #1 测试'),
    'https://simpcity.cr/search/search?keywords=Jane+Doe+%26+Co+%2B+%231+%E6%B5%8B%E8%AF%95',
  );
  assert.equal(core.buildSimpcitySearchUrl('   '), null);
  assert.equal(core.buildSimpcitySearchUrl('a'.repeat(241)), null);
});

test('SimpCity search selection candidate accepts readable page text and rejects editable or MXGA nodes', () => {
  const rect = { left: 20, top: 60, right: 120, bottom: 80, width: 100, height: 20 };
  const makeNode = ({ editable = false, closestSelector = null, mxgaRoot = false } = {}) => ({
    parentElement: {
      isContentEditable: editable,
      closest: (selector) => {
        if (selector === '#mxga-userscript-root' && mxgaRoot) return {};
        if (closestSelector && selector.includes(closestSelector)) return {};
        return null;
      },
    },
  });
  const plainStart = makeNode();
  const plainEnd = makeNode();
  const baseRange = {
    startContainer: plainStart,
    endContainer: plainEnd,
    getBoundingClientRect: () => rect,
  };
  const selection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => baseRange,
    toString: () => '  @Creator_01 ',
  };

  assert.deepEqual(core.getSimpcitySearchSelectionCandidate(selection), {
    query: 'Creator_01',
    rect,
  });
  assert.equal(
    core.getSimpcitySearchSelectionCandidate({ ...selection, isCollapsed: true }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate({
      ...selection,
      getRangeAt: () => ({ ...baseRange, getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
    }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate(selection, {
      activeElement: { tagName: 'INPUT', selectionStart: 0, selectionEnd: 4 },
    }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate({
      ...selection,
      getRangeAt: () => ({ ...baseRange, startContainer: makeNode({ editable: true }) }),
    }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate({
      ...selection,
      getRangeAt: () => ({ ...baseRange, endContainer: makeNode({ closestSelector: 'textarea' }) }),
    }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate({
      ...selection,
      getRangeAt: () => ({ ...baseRange, startContainer: makeNode({ mxgaRoot: true }) }),
    }),
    null,
  );
  assert.equal(
    core.getSimpcitySearchSelectionCandidate(selection, {
      excludeRoot: { contains: (node) => node === plainStart },
    }),
    null,
  );
});

test('selection toolbar offers SimpCity search in tweets, outside tweets, and when filtering is paused', async () => {
  const { gm, store } = sharedStorage();
  delete store[keys.filterSync];
  const opened = [];
  gm.openInTab = async (url, options) => {
    opened.push({ url, options });
  };

  const rect = { left: 100, top: 80, right: 180, bottom: 100, width: 80, height: 20 };
  const article = {
    querySelectorAll: (selector) => (selector === '[data-testid="tweetText"]' ? [tweetText] : []),
  };
  const tweetText = {
    closest: (selector) => (selector === 'article[data-testid="tweet"]' ? article : null),
    contains: (node) => node === tweetStart || node === tweetEnd,
  };
  const tweetStart = { parentElement: { closest: (s) => (s === '[data-testid="tweetText"]' ? tweetText : null) } };
  const tweetEnd = { parentElement: { closest: (s) => (s === '[data-testid="tweetText"]' ? tweetText : null) } };
  const headerNode = { parentElement: { closest: () => null } };

  let currentSelection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: tweetStart, endContainer: tweetEnd, getBoundingClientRect: () => rect }),
    toString: () => 'Selected Phrase',
  };

  const tab = await openTab(gm, [], { getSelection: () => currentSelection });
  tab.callbacks.onSearchSimpcity('@Alice_123');
  assert.deepEqual(opened, [
    { url: 'https://simpcity.cr/search/search?keywords=Alice_123', options: false },
  ]);

  tab.events.mouseup({ composedPath: () => [] });
  tab.scheduledSelection();
  assert.deepEqual(structuredClone(tab.toolbar.at(-1)), {
    keyword: 'Selected Phrase',
    searchQuery: 'Selected Phrase',
    rect,
  });

  currentSelection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: headerNode, endContainer: headerNode, getBoundingClientRect: () => rect }),
    toString: () => '@ProfileUser',
  };
  tab.events.mouseup({ composedPath: () => [] });
  tab.scheduledSelection();
  assert.deepEqual(structuredClone(tab.toolbar.at(-1)), {
    keyword: '',
    searchQuery: 'ProfileUser',
    rect,
  });

  tab.callbacks.onEnabledChange(false);
  await flush();
  currentSelection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: tweetStart, endContainer: tweetEnd, getBoundingClientRect: () => rect }),
    toString: () => 'Paused Filter',
  };
  tab.events.mouseup({ composedPath: () => [] });
  tab.scheduledSelection();
  assert.deepEqual(structuredClone(tab.toolbar.at(-1)), {
    keyword: '',
    searchQuery: 'Paused Filter',
    rect,
  });
});


test('mutation scan collection keeps only the affected account content roots', () => {
  const existingArticle = { id: 'existing-article' };
  const addedArticle = {
    id: 'added-article',
    closest: () => null,
    matches: (selector) => selector.includes('article'),
    querySelectorAll: () => [],
  };
  const changedLeaf = {
    closest: () => existingArticle,
  };
  const addedContainer = {
    closest: () => null,
    matches: () => false,
    querySelectorAll: () => [addedArticle],
  };

  const items = core.collectMutationScanItems([
    {
      target: changedLeaf,
      addedNodes: [addedContainer],
    },
  ]);

  assert.deepEqual(items, [existingArticle, addedArticle]);
});

test('the MXGA runtime mount can only be claimed once per page', () => {
  const attributes = new Set();
  const root = {
    hasAttribute: (name) => attributes.has(name),
    setAttribute: (name) => attributes.add(name),
  };

  assert.equal(core.claimRuntimeMount(root), true);
  assert.equal(core.claimRuntimeMount(root), false);
});

test('GM JSON request adapter preserves authenticated writes and conflict payloads', async () => {
  let seen;
  const requestJson = core.createJsonRequestAdapter({
    xmlHttpRequest: async (request) => {
      seen = request;
      return {
        responseText: JSON.stringify({
          document: { items: {}, schema: 1 },
          revision: 3,
        }),
        status: 409,
      };
    },
  });

  const result = await requestJson({
    body: { baseRevision: 2, document: { items: {}, schema: 1 } },
    headers: { Authorization: 'Bearer test-token' },
    method: 'POST',
    url: 'https://sync.example.test/v1/snapshot',
  });

  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers.Authorization, 'Bearer test-token');
  assert.equal(seen.headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(seen.data).baseRevision, 2);
  assert.deepEqual(result, {
    body: { document: { items: {}, schema: 1 }, revision: 3 },
    status: 409,
  });
});

test('local hidden accounts are case-insensitive, deduplicated, and reversible', () => {
  let now = 100;
  const hidden = core.createHiddenRegistry([], { now: () => now });

  hidden.hide('SpamAccount', { categoryText: '色情招揽', tierText: '自动收录' });
  now = 200;
  hidden.hide('@spamaccount', { categoryText: '色情招揽', tierText: '人工确认' });

  assert.equal(hidden.has('SPAMACCOUNT'), true);
  assert.deepEqual(hidden.list(), [{
    handle: 'spamaccount',
    hiddenAt: 200,
    categoryText: '色情招揽',
    tierText: '人工确认',
  }]);

  hidden.restore('SpamAccount');
  assert.equal(hidden.has('spamaccount'), false);
  assert.deepEqual(hidden.list(), []);
});

test('profile-link parsing accepts only direct X account paths', () => {
  assert.equal(core.extractHandleFromHref('/Some_User'), 'Some_User');
  assert.equal(core.extractHandleFromHref('https://x.com/Some_User'), 'Some_User');
  assert.equal(core.extractHandleFromHref('/Some_User/status/123'), null);
  assert.equal(core.extractHandleFromHref('/home'), null);
  assert.equal(core.extractHandleFromHref('/bad-handle'), null);
});

test('avatar blocking binds only to the avatar link for the current tweet author', () => {
  const quotedAvatar = {
    getAttribute: (name) => name === 'href' ? '/QuotedAccount' : null,
  };
  const authorAvatar = {
    getAttribute: (name) => name === 'href' ? '/CurrentAuthor' : null,
  };
  const item = {
    querySelectorAll: (selector) => selector === '[data-testid="Tweet-User-Avatar"] a[href]'
      ? [quotedAvatar, authorAvatar]
      : [],
  };

  assert.equal(core.findAvatarTrigger(item, 'currentauthor'), authorAvatar);
  assert.equal(core.findAvatarTrigger(item, 'missingauthor'), null);
});

test('metadata targets desktop Tampermonkey without public list permissions', () => {
  assert.deepEqual(metadataValues('version'), ['0.7.6']);
  assert.deepEqual(metadataValues('inject-into'), []);
  assert.deepEqual(metadataValues('match'), ['https://x.com/*', 'https://twitter.com/*']);
  assert.deepEqual(metadataValues('connect'), [
    'mxga-sync.1109.workers.dev',
    'pbs.twimg.com',
    '*', // User-configured cobalt instance; no private endpoint in the public bundle.
  ]);
  assert.deepEqual(metadataValues('require'), []);
  assert.deepEqual(metadataValues('run-at'), ['document-start']);
  assert.deepEqual(new Set(metadataValues('grant')), new Set([
    'unsafeWindow',
    'GM.getValue',
    'GM.setValue',
    'GM.deleteValue',
    'GM.xmlHttpRequest',
    'GM.openInTab',
    'GM.download',
  ]));
  assert.deepEqual(metadataValues('updateURL'), [
    'https://raw.githubusercontent.com/kyangc/tampermonkey_scripts/main/scripts/make-x-great-again.user.js',
  ]);
  assert.deepEqual(metadataValues('downloadURL'), metadataValues('updateURL'));
});

test('MXGA bundles the tested share-card interface and prevents duplicate runtime mounts', () => {
  assert.equal(typeof core.normalizeTweetData, 'function');
  assert.equal(typeof core.buildCardLayout, 'function');
  assert.match(scriptText, /data-tsc-runtime-mounted/);
  assert.match(scriptText, /data-tsc-action="share-card"/);
});

test('settings panel exposes a local multiline keyword editor that can be saved and applied', () => {
  assert.match(scriptText, /<textarea[^>]+data-role="blocked-keywords"/);
  assert.match(scriptText, /data-action="save-keywords"/);
  assert.match(scriptText, /callbacks\.onBlockedKeywordsChange\(elements\.blockedKeywords\.value\)/);
  assert.match(scriptText, /仅匹配推文正文/);
  assert.match(scriptText, /（每条不超过 240 字）/);
  assert.match(scriptText, /同时匹配引用推文正文/);
});

test('published userscript exposes unified multi-device filter sync controls', () => {
  assert.ok(metadataValues('connect').includes('mxga-sync.1109.workers.dev'));
  assert.match(scriptText, /mxga:filter-sync:v1/);
  assert.match(scriptText, /data-role="filter-sync-token"/);
  assert.match(scriptText, /data-action="save-filter-sync"/);
  assert.doesNotMatch(scriptText, /cobalt-passphrase|enable-cobalt-sync|配置加密口令/);
  assert.match(scriptText, /关键词、屏蔽账号和 cobalt 地址\/API Key 使用同一同步密钥一起同步/);
  assert.match(scriptText, /scheduleFilterSync\(\)/);
});

test('published userscript offers an immediate block action and SimpCity search for selected text', () => {
  assert.match(scriptText, /role="toolbar" aria-label="选中文本操作"/);
  assert.match(scriptText, /data-action="block-selection">屏蔽<\/button>/);
  assert.match(scriptText, /data-action="search-simpcity">搜 SimpCity<\/button>/);
  assert.match(scriptText, /https:\/\/simpcity\.cr\/search\/search/);
  assert.doesNotMatch(scriptText, />屏蔽所选文字<\/button>/);
  assert.match(scriptText, /callbacks\.onBlockKeyword\(keyword\)/);
  assert.match(scriptText, /callbacks\.onSearchSimpcity\(query\)/);
  assert.match(scriptText, /getKeywordSelectionCandidate\(global\.getSelection\(\)\)/);
  assert.match(scriptText, /getSimpcitySearchSelectionCandidate\(global\.getSelection\(\)/);
});

test('published userscript mounts a compact direct-block icon on tweet author avatars', () => {
  assert.match(scriptText, /\[data-testid="Tweet-User-Avatar"\] a\[href\]/);
  assert.match(scriptText, /data-mxga-avatar-trigger/);
  assert.match(scriptText, /class="avatar-block"/);
  assert.match(scriptText, /data-action="block-avatar"/);
  assert.match(scriptText, /aria-label="屏蔽用户"/);
  assert.match(scriptText, /callbacks\.onHide\(selected\.handle\)/);
  assert.doesNotMatch(scriptText, /账号操作浮窗/);
  assert.match(scriptText, /categoryText: '手动屏蔽'/);
});

test('filtering does not call X account mutation APIs', () => {
  assert.doesNotMatch(mxgaSourceText, /\b(?:fetch|XMLHttpRequest)\s*\(/);
  assert.doesNotMatch(scriptText, /(?:blocks\/create|mutes\/users)/i);
});

test('retired caches are deleted without being read and personal keys are untouched', async () => {
  const removed = [];
  await core.removeRetiredListCache({ delete: async (key) => removed.push(key), get: () => assert.fail('must not parse old cache') });
  assert.deepEqual(removed, ['mxga:list-cache:v2', 'mxga:list-meta:v1', 'mxga:list-raw:v1', 'mxga:whitelist:v1', 'mxga:sync-lock:v1']);
  assert.doesNotMatch(scriptText, /x\.zuoluo\.tv|createListSynchronizer|createAccountIndex|hideConfirmed|safe-area-inset/);
});

test('existing personal settings survive while retired automatic list controls are discarded', () => {
  assert.deepEqual(core.normalizeSettings({enabled:false, hideConfirmed:true, blockedKeywords:[' keep me ']}), {enabled:false, includeQuotedTweets:false, blockedKeywords:['keep me']});
});

test('floating position is validated and stays within resized desktop viewports', () => {
  assert.deepEqual(core.normalizeMxgaPosition(null), {side:'right',ratio:0.85});
  assert.deepEqual(core.normalizeMxgaPosition({side:'up',ratio:Infinity}), {side:'right',ratio:0.85});
  assert.deepEqual(core.normalizeMxgaPosition({side:'left',ratio:2}), {side:'left',ratio:1});
  const control = {width:96,height:40};
  assert.deepEqual(core.getMxgaDock({side:'left',ratio:0}, {width:1000,height:800}, control), {left:12,top:12});
  assert.deepEqual(core.getMxgaDock({side:'right',ratio:1}, {width:640,height:480}, control), {left:532,top:428});
});
