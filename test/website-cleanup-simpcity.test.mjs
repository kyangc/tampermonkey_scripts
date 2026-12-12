import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const core = require('../scripts/website-cleanup.user.js').simpcity;

function startCleanup(href) {
  const frames = [];
  const timers = [];
  const measurements = [];
  const scans = [];
  let observe;
  class Node {
    appendChild(node) { node.parentNode = this; return node; }
    insertBefore(node) { node.parentNode = this; return node; }
    replaceChild(node, previous) { node.parentNode = this; return previous; }
    removeChild(node) { node.parentNode = null; }
  }
  class Element extends Node {
    nodeType = 1;
    constructor(tagName, attributes = {}) {
      super();
      this.tagName = tagName;
      this.attributes = attributes;
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    setAttribute(name, value) { this.attributes[name] = value; }
    matches(selector) {
      return selector.split(/,\s*/).includes(this.tagName.toLowerCase() + (this.attributes.src ? '[src]' : ''));
    }
    querySelectorAll() { return []; }
    getBoundingClientRect() { measurements.push(this); return { width: 800, height: 600 }; }
    remove() { this.parentNode.removeChild(this); }
  }
  const page = {
    Node, Element,
    location: new URL(href),
    innerWidth: 800,
    innerHeight: 600,
    document: {
      documentElement: new Element('HTML'),
      addEventListener() {},
      getElementById: () => ({}),
      querySelectorAll(selector) { scans.push(selector); return []; },
    },
    addEventListener() {},
    getComputedStyle(element) { measurements.push(element); return element.style || {}; },
    MutationObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
    },
    requestAnimationFrame: (callback) => frames.push(callback),
    setInterval: () => assert.fail('unexpected polling'),
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
  };
  const source = readFileSync(new URL('../src/userscripts/website-cleanup.simpcity.module.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { unsafeWindow: page, URL });
  return { Element, frames, measurements, observe, scans, timers };
}

test('SimpCity batches added roots and removes blocked scripts and frames without hiding their parent', () => {
  const { Element, frames, observe, scans, timers } = startCleanup('https://simpcity.cr/threads/example/');
  assert.equal(timers.length, 1);
  timers[0].callback();
  scans.length = 0;
  const parent = new Element('ARTICLE');
  const script = parent.appendChild(new Element('SCRIPT', { src: 'https://js.wpadmngr.com/static/adManager.js' }));
  const frame = parent.appendChild(new Element('IFRAME', { src: 'https://tt.culinar9sync.com/click' }));
  const normal = parent.appendChild(new Element('SCRIPT', { src: '/js/forum.js' }));
  observe([{ addedNodes: [script, normal] }]);
  observe([{ addedNodes: [script, frame] }]);
  assert.equal(frames.length, 1);
  assert.equal(script.parentNode, parent);
  frames.shift()();
  assert.equal(script.type, 'application/x-simp-city-ad-cleaner-blocked');
  assert.equal(script.parentNode, null);
  assert.equal(frame.getAttribute('src'), 'about:blank');
  assert.equal(frame.parentNode, null);
  assert.equal(normal.parentNode, parent);
  assert.equal(parent.__sacHidden, undefined);
  assert.deepEqual(scans, []);
});

test('SimpCity skips expensive checks for long posts, hidden banners and ordinary links', () => {
  const { Element, frames, measurements, observe, scans } = startCleanup('https://simpcity.cr/');
  const selector = scans.find((value) => value.includes('.notice'));
  assert.doesNotMatch(selector, /(?:^|,)(?:div|li)(?:,|$)/);
  const post = new Element('ARTICLE');
  post.textContent = 'AI PORN IS HERE'.repeat(100);
  const hidden = new Element('DIV');
  hidden.__sacHidden = true;
  const link = new Element('A', { href: '/threads/example/' });
  const root = new Element('DIV');
  root.querySelectorAll = (value) => {
    if (value === selector) return [post, hidden];
    if (value.includes('background')) return [link, hidden];
    return [];
  };
  for (const element of [post, hidden]) {
    element.querySelector = element.querySelectorAll = () => assert.fail('unexpected nested search');
  }
  observe([{ addedNodes: [root] }]);
  frames.shift()();
  assert.deepEqual(measurements, []);
});

test('SimpCity checks inline banner URLs before layout and measures wide banners before hiding either', () => {
  const { Element, frames, measurements, observe } = startCleanup('https://simpcity.cr/');
  const blocked = new Element('DIV');
  const wide = new Element('DIV');
  for (const banner of [blocked, wide]) {
    banner.classList = { add() {} };
    banner.style = { setProperty() {} };
  }
  blocked.style.backgroundImage = 'url("https://tt.culinar9sync.com/banner.jpg")';
  wide.style.backgroundImage = 'url("/data/banners/example.jpg")';
  wide.getBoundingClientRect = () => {
    assert.equal(blocked.__sacHidden, undefined);
    measurements.push(wide);
    return { top: 32, width: 728, height: 90 };
  };
  const root = new Element('DIV');
  root.querySelectorAll = (selector) => selector.includes('background') ? [blocked, wide] : [];
  observe([{ addedNodes: [root] }]);
  frames.shift()();
  assert.deepEqual(measurements, [wide]);
  assert.equal(blocked.__sacHidden, true);
  assert.equal(wide.__sacHidden, true);
});

test('Turbo limits recovery scans and measures only the changed element once per frame', () => {
  const { Element, frames, measurements, observe, scans, timers } = startCleanup('https://turbo.cr/embed/example');
  assert.deepEqual(timers.map(({ delay }) => delay), [100, 600, 2000, 5000]);
  for (const timer of timers) timer.callback();
  assert.equal(scans.length, 5);
  const video = new Element('VIDEO');
  observe([{ type: 'attributes', target: video }]);
  assert.equal(frames.length, 0);
  const progress = new Element('DIV');
  progress.querySelectorAll = () => assert.fail('attribute changes must not scan descendants');
  observe([{ type: 'attributes', target: progress }, { type: 'attributes', target: video }]);
  observe([{ type: 'attributes', target: progress }]);
  assert.equal(frames.length, 1);
  assert.deepEqual(measurements, []);
  frames.shift()();
  assert.deepEqual(measurements, [progress, progress]);
  assert.equal(scans.length, 5);
});

test('Turbo removes nested click shields inserted after recovery without scanning on video updates', () => {
  const { Element, frames, measurements, observe, scans, timers } = startCleanup('https://turbo.cr/embed/example');
  for (const timer of timers) timer.callback();
  scans.length = 0;
  const parent = new Element('SECTION');
  for (const method of ['childList', 'appendChild', 'insertBefore', 'replaceChild']) {
    const wrapper = new Element('DIV');
    const shield = new Element('DIV');
    shield.parentNode = wrapper;
    shield.style = { position: 'fixed', zIndex: '1001' };
    const video = new Element('VIDEO', { src: '/movie.mp4' });
    wrapper.querySelectorAll = (selector) => {
      assert.ok(selector.split(',').includes('div'));
      return [shield, video];
    };
    video.querySelectorAll = () => assert.fail('video updates must not scan descendants');

    if (method === 'childList') {
      wrapper.parentNode = parent;
      observe([{ type: 'childList', addedNodes: [wrapper] }]);
    } else {
      parent[method](wrapper, null);
    }
    assert.deepEqual(measurements, []);
    frames.shift()();
    assert.equal(shield.parentNode, null, method);
    assert.equal(wrapper.parentNode, parent);
    assert.deepEqual(measurements.splice(0), [wrapper, wrapper, shield, shield]);
    observe([{ type: 'attributes', target: video }]);
    assert.equal(frames.length, 0);
    assert.deepEqual(scans, []);
  }
});

test('Turbo insertion guards block ad URLs immediately and defer geometry for inserted nodes', () => {
  const { Element, frames, measurements, observe } = startCleanup('https://turbo.cr/embed/example');
  const parent = new Element('DIV');
  const shields = [];
  for (const method of ['appendChild', 'insertBefore', 'replaceChild']) {
    const ad = new Element('SCRIPT', { src: 'https://bucklechemistdensity.com/on.js' });
    parent[method](ad, null);
    assert.equal(ad.parentNode, undefined);
    const shield = new Element('DIV');
    shield.style = { position: 'absolute', zIndex: '1001' };
    parent[method](shield, null);
    assert.equal(shield.parentNode, parent);
    shields.push(shield);
  }
  assert.equal(frames.length, 1);
  observe([{ type: 'childList', addedNodes: shields }]);
  assert.deepEqual(measurements, []);
  frames.shift()();
  assert.equal(measurements.length, 6);
  for (const shield of shields) assert.equal(shield.parentNode, null);
});

test('blocks known SimpCity ad redirect hosts while allowing forum URLs', () => {
  assert.equal(core.isBlockedAdUrl('https://tt.culinar9sync.com/click?zone=top'), true);
  assert.equal(core.isBlockedAdUrl('https://www.theporndude.com/'), true);
  assert.equal(core.isBlockedAdUrl('https://bucklechemistdensity.com/on.js'), true);
  assert.equal(core.isBlockedAdUrl('https://js.wpadmngr.com/static/adManager.js'), true);
  assert.equal(core.isBlockedAdUrl('https://js.wpushsdk.com/npc/sdk/wpu/npush.m.js'), true);
  assert.equal(core.isBlockedAdUrl('https://nereserv.com/in/dip?site=native-push'), true);
  assert.equal(core.isBlockedAdUrl('https://goonbox.cr/'), false);
  assert.equal(core.isBlockedAdUrl('https://simpcity.cr/forums/requests.1/'), false);
  assert.equal(core.isBlockedAdUrl('/threads/example.123/', 'https://simpcity.cr/'), false);
});

test('identifies ad-like banner text without matching normal site notices', () => {
  assert.equal(core.isBlockedBannerText('AI PORN IS HERE. CREATE AND FAP. TRY NOW'), true);
  assert.equal(core.isBlockedBannerText('Create Your AI Cum Slut Generate your AI Trash Whore'), true);
  assert.equal(core.isBlockedBannerText('10,000+ Scenes. One Price: FREE. All HD. All TeamSkeet.'), true);
  assert.equal(core.isBlockedBannerText('jpg6.su has now been replaced with GoonBox.cr'), false);
  assert.equal(core.isBlockedBannerText("We're aware that TURBO and Filester are currently not working."), false);
});

test('decides whether a popup/navigation target should be blocked', () => {
  assert.deepEqual(core.classifyNavigationTarget('https://tt.culinar9sync.com/promo'), {
    blocked: true,
    reason: 'blocked-host',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://adv.example.test/click?zone=123'), {
    blocked: true,
    reason: 'likely-ad-url',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://cdn.example.test/popunder?zone=123'), {
    blocked: true,
    reason: 'likely-ad-url',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://simpcity.cr/whats-new/posts/'), {
    blocked: false,
    reason: 'allowed',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://pixhost.to/show/123/example'), {
    blocked: false,
    reason: 'allowed',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://example.com/article?utm_campaign=forum'), {
    blocked: false,
    reason: 'allowed',
  });
  assert.deepEqual(core.classifyNavigationTarget('https://www.youtube.com/watch?v=N7zxBYs6U3c'), {
    blocked: false,
    reason: 'allowed',
  });
  assert.deepEqual(core.classifyNavigationTarget('', 'https://simpcity.cr/'), {
    blocked: false,
    reason: 'empty',
  });
});

test('isolates real link clicks from site-level ad hooks while preserving overlays', () => {
  assert.deepEqual(
    core.classifyClickNavigation({
      href: 'https://simpcity.cr/threads/example.123/',
    }),
    { action: 'isolate', reason: 'real-link' },
  );
  assert.deepEqual(
    core.classifyClickNavigation({
      dataXfClick: 'overlay',
      href: 'https://adv.example.test/click?zone=123',
    }),
    { action: 'block', reason: 'likely-ad-url' },
  );
  assert.deepEqual(
    core.classifyClickNavigation({
      dataXfClick: 'overlay',
      href: 'https://simpcity.cr/login/',
    }),
    { action: 'allow', reason: 'scripted-link' },
  );
  assert.deepEqual(
    core.classifyClickNavigation({
      href: '#top',
    }),
    { action: 'allow', reason: 'same-page-or-script' },
  );
});

test('classifies top-of-page wide game banners as removable ad images', () => {
  assert.deepEqual(
    core.classifyImagePlacement({
      alt: '海贼王 最邂逅的海洋 开启性爱梦想冒险之旅',
      height: 90,
      href: 'https://promo.example-game.test/click',
      src: 'https://cdn.example-game.test/op-banner.webp',
      top: 36,
      width: 300,
    }),
    { blocked: true, reason: 'ad-image-text' },
  );

  assert.deepEqual(
    core.classifyImagePlacement({
      height: 90,
      href: 'https://promo.example-game.test/click',
      src: 'https://cdn.example-game.test/banner-300x90.webp',
      top: 42,
      width: 300,
    }),
    { blocked: true, reason: 'top-wide-linked-image' },
  );

  assert.deepEqual(
    core.classifyImagePlacement({
      height: 480,
      href: 'https://simpcity.cr/threads/example.123/',
      alt: '18+ forum attachment',
      src: 'https://simpcity.cr/attachments/example.jpg',
      top: 820,
      width: 720,
    }),
    { blocked: false, reason: 'allowed' },
  );
});

test('classifies bottom linked wide banners as removable ad images', () => {
  assert.deepEqual(
    core.classifyImagePlacement({
      height: 90,
      href: 'https://promo.example-game.test/click',
      src: 'https://cdn.example-game.test/banner-300x90.webp',
      top: 3600,
      width: 300,
    }),
    { blocked: true, reason: 'linked-wide-image' },
  );

  assert.deepEqual(
    core.classifyImagePlacement({
      alt: '百位AI女友任你邂逅 开启心动同居 登录即送SSR女友',
      height: 90,
      href: 'https://promo.example-game.test/click',
      src: 'https://cdn.example-game.test/ai-girlfriend.webp',
      top: 3600,
      width: 300,
    }),
    { blocked: true, reason: 'ad-image-text' },
  );
});

test('does not remove broad SimpCity containers just because they contain ad scripts or ad text', () => {
  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 7,
      className: 'p-body',
      hasBlockedAdLink: true,
      tagName: 'DIV',
      text: 'Avatar Borders are active and can be found under the Customize Profile page. Info and Links SimpCity News Rules FAQ.',
    }),
    { removable: false, reason: 'blocked-link-broad-site-container' },
  );

  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 3,
      className: 'p-header-content',
      hasBlockedAdLink: true,
      tagName: 'DIV',
      text: 'SimpCity header navigation and account controls',
    }),
    { removable: false, reason: 'blocked-link-broad-site-container' },
  );

  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 2,
      className: 'block block--category block--category3',
      hasBlockedAdLink: false,
      tagName: 'DIV',
      text: 'Info and Links SimpCity News Rules FAQ Create Your AI Cum Slut Generate your AI Trash Whore.',
    }),
    { removable: false, reason: 'banner-text-broad-site-container' },
  );
});

test('still removes compact ad items and explicit ad containers', () => {
  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 1,
      className: 'p-navEl',
      hasBlockedAdLink: true,
      tagName: 'DIV',
      text: 'AI PORN',
    }),
    { removable: true, reason: 'blocked-link-compact' },
  );

  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 1,
      className: '',
      hasBlockedAdLink: true,
      tagName: 'SCRIPT',
      text: '',
    }),
    { removable: true, reason: 'blocked-link-compact' },
  );

  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 2,
      className: 'samBannerUnit',
      hasBlockedAdLink: true,
      tagName: 'DIV',
      text: '',
    }),
    { removable: true, reason: 'blocked-link-ad-container' },
  );

  assert.deepEqual(
    core.classifyContainerRemoval({
      childCount: 1,
      className: 'node node--id128 node--depth2 node--link',
      hasBlockedAdLink: false,
      tagName: 'DIV',
      text: 'Create Your AI Cum Slut Generate your AI Trash Whore. Virtual chat and calls.',
    }),
    { removable: true, reason: 'banner-text-compact' },
  );
});

test('classifies top-of-page background image banners as removable ads', () => {
  assert.deepEqual(
    core.classifyVisualBannerPlacement({
      backgroundImage: 'url("https://ads.example.test/javhd-watch-now-728x90.jpg")',
      height: 90,
      href: 'https://promo.example.test/click',
      text: 'JAV HD WATCH NOW',
      top: 32,
      width: 728,
    }),
    { blocked: true, reason: 'ad-visual-text' },
  );

  assert.deepEqual(
    core.classifyVisualBannerPlacement({
      backgroundImage: 'url("https://simpcity.cr/styles/logo.png")',
      height: 80,
      href: 'https://simpcity.cr/',
      text: 'SimpCity Forums',
      top: 24,
      width: 360,
    }),
    { blocked: false, reason: 'allowed' },
  );

  assert.deepEqual(
    core.classifyVisualBannerPlacement({
      height: 90,
      src: 'https://cdn.example.test/adserver/frame.html?zone_id=72890',
      top: 32,
      width: 728,
    }),
    { blocked: true, reason: 'likely-ad-url' },
  );

  assert.deepEqual(
    core.classifyVisualBannerPlacement({
      backgroundImage: 'url("https://simpcity.cr/data/banners/6f2a9.jpg")',
      height: 90,
      top: 32,
      width: 728,
    }),
    { blocked: true, reason: 'top-wide-background' },
  );
});

test('allows third-party media iframes because embed-page popup guards handle Turbo', () => {
  assert.deepEqual(
    core.classifyFramePlacement({
      className: 'saint-iframe',
      height: 271,
      sandbox: '',
      src: 'https://turbo.cr/embed/QbNWKX4Hmb8CW',
      width: 483,
    }),
    { action: 'allow', reason: 'known-media-frame' },
  );

  assert.deepEqual(
    core.classifyFramePlacement({
      height: 90,
      sandbox: '',
      src: 'https://cdn.example.test/adserver/frame.html?zone_id=72890',
      top: 32,
      width: 728,
    }),
    { action: 'remove', reason: 'likely-ad-url' },
  );

  assert.deepEqual(
    core.classifyFramePlacement({
      className: '',
      height: 90,
      sandbox: '',
      src: '',
      top: 32,
      width: 728,
    }),
    { action: 'remove', reason: 'top-wide-empty-frame' },
  );

  assert.deepEqual(
    core.classifyFramePlacement({
      className: '',
      height: 90,
      id: '__clb-spot_2086797_oqh_2_container',
      sandbox: '',
      src: '',
      top: 4048,
      width: 728,
    }),
    { action: 'remove', reason: 'ad-frame-shell' },
  );

  assert.deepEqual(
    core.classifyFramePlacement({
      height: 120,
      sandbox: '',
      src: 'https://simpcity.cr/embed/local',
      width: 320,
    }),
    { action: 'allow', reason: 'same-site' },
  );
});

test('blocks external popups from Turbo embed frames without globally blocking YouTube', () => {
  assert.equal(core.isTurboEmbedUrl('https://turbo.cr/embed/QbNWKX4Hmb8CW'), true);
  assert.equal(core.isTurboEmbedUrl('https://turbo.cr/videos/QbNWKX4Hmb8CW'), false);

  assert.deepEqual(
    core.classifyNavigationTarget('https://www.youtube.com/watch?v=N7zxBYs6U3c'),
    { blocked: false, reason: 'allowed' },
  );

  assert.deepEqual(
    core.classifyEmbeddedFramePopup(
      'https://www.youtube.com/watch?v=N7zxBYs6U3c',
      'https://turbo.cr/embed/QbNWKX4Hmb8CW',
    ),
    { blocked: true, reason: 'external-embed-popup' },
  );

  assert.deepEqual(
    core.classifyEmbeddedFramePopup('/embed/QbNWKX4Hmb8CW', 'https://turbo.cr/embed/QbNWKX4Hmb8CW'),
    { blocked: false, reason: 'same-embed-site' },
  );

  assert.deepEqual(
    core.classifyEmbeddedFramePopup('https://www.youtube.com/watch?v=N7zxBYs6U3c', 'https://simpcity.cr/'),
    { blocked: false, reason: 'not-embed-frame' },
  );
});

test('classifies Turbo embed ad scripts and click shields as removable', () => {
  assert.deepEqual(
    core.classifyTurboEmbedPlacement({
      src: 'https://bucklechemistdensity.com/on.js',
      tagName: 'SCRIPT',
    }),
    { blocked: true, reason: 'blocked-host' },
  );

  assert.deepEqual(
    core.classifyTurboEmbedPlacement({
      src: 'https://js.wpadmngr.com/static/adManager.js',
      tagName: 'SCRIPT',
    }),
    { blocked: true, reason: 'blocked-host' },
  );

  assert.deepEqual(
    core.classifyTurboEmbedPlacement({
      height: 1170,
      position: 'absolute',
      tagName: 'DIV',
      viewportHeight: 1170,
      viewportWidth: 1720,
      width: 1720,
      zIndex: 1001,
    }),
    { blocked: true, reason: 'turbo-click-shield' },
  );

  assert.deepEqual(
    core.classifyTurboEmbedPlacement({
      height: 150,
      position: 'fixed',
      tagName: 'IFRAME',
      viewportHeight: 1170,
      viewportWidth: 1720,
      width: 400,
      zIndex: 2147483647,
    }),
    { blocked: true, reason: 'turbo-floating-ad-frame' },
  );

  assert.deepEqual(
    core.classifyTurboEmbedPlacement({
      className: 'watermark',
      height: 20,
      position: 'absolute',
      tagName: 'DIV',
      text: 'turbo.cr',
      viewportHeight: 1170,
      viewportWidth: 1720,
      width: 82,
      zIndex: 1000,
    }),
    { blocked: false, reason: 'allowed' },
  );
});
