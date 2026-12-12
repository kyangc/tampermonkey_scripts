// ==UserScript==
// @name         网页浏览体验优化
// @namespace    https://github.com/kyangc/tampermonkey_scripts
// @version      1.1.0
// @description  Clean ads and unwanted popups on Manga18fx, SimpCity and Turbo embeds.
// @author       kyangc
// @homepageURL  https://github.com/kyangc/tampermonkey_scripts
// @supportURL   https://github.com/kyangc/tampermonkey_scripts/issues
// @updateURL    https://raw.githubusercontent.com/kyangc/tampermonkey_scripts/main/scripts/website-cleanup.user.js
// @downloadURL  https://raw.githubusercontent.com/kyangc/tampermonkey_scripts/main/scripts/website-cleanup.user.js
// @match        https://manga18fx.com/*
// @match        https://www.manga18fx.com/*
// @match        https://simpcity.cr/*
// @match        https://www.simpcity.cr/*
// @match        https://turbo.cr/embed/*
// @match        https://www.turbo.cr/embed/*
// @run-at       document-start
// @grant        unsafeWindow
// ==/UserScript==

(function manga18fxAdCleaner(global) {
  'use strict';

  const CONFIG = {
    blockedHostSuffixes: [
      'crwdcntrl.net',
      'dtscdn.com',
      'dtscout.com',
      'histats.com',
      'magsrv.com',
      'mrktmtrcs.net',
      'similesgleby.com',
    ],
    earlyCleanDelaysMs: [0, 250, 1500, 4000],
    floatingMinHeight: 80,
    floatingMinWidth: 240,
    highZIndex: 1000,
    mangaSiteHostSuffix: 'manga18fx.com',
  };

  const state = {
    appendGuardInstalled: false,
    cleanScheduled: false,
    observer: null,
    pendingNodes: new Set(),
    windowOpenGuardInstalled: false,
  };

  const CLEAN_SELECTOR = [
    '.kadx',
    '[id^="kadx_"]',
    '[id^="bn_"]',
    'ins[data-zoneid]',
    '#detect_modal',
    '.modal-backdrop',
    '[id*="exo-video-slider" i]',
    '[id*="exo" i]',
    '[class*="exo" i]',
    'iframe',
    'script',
    'body > div',
    'body > ins',
  ].join(',');

  function normalizeHost(hostname) {
    return String(hostname || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
      .replace(/^www\./, '');
  }

  function parseUrl(value, baseUrl) {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text) return null;
    try {
      return new URL(text, baseUrl || 'https://manga18fx.com/');
    } catch (_error) {
      return null;
    }
  }

  function isManga18fxHost(hostname) {
    const host = normalizeHost(hostname);
    return host === CONFIG.mangaSiteHostSuffix || host.endsWith(`.${CONFIG.mangaSiteHostSuffix}`);
  }

  function isBlockedAdHost(hostname) {
    const host = normalizeHost(hostname);
    if (!host || isManga18fxHost(host)) return false;
    return CONFIG.blockedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  }

  function isBlockedAdUrl(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol)) return false;
    return isBlockedAdHost(url.hostname);
  }

  function normalizeText(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function toFiniteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function getIdentityText(placement) {
    return normalizeText(
      [
        placement && placement.ariaLabel,
        placement && placement.className,
        placement && placement.id,
        placement && placement.name,
        placement && placement.title,
      ].join(' '),
    );
  }

  function getPlacementText(placement) {
    return normalizeText(
      [
        getIdentityText(placement),
        placement && placement.href,
        placement && placement.src,
        placement && placement.text,
      ].join(' '),
    );
  }

  function getResourceUrls(placement) {
    return [
      placement && placement.href,
      placement && placement.src,
      placement && placement.dataHref,
      placement && placement.dataSrc,
    ].filter(Boolean);
  }

  function isAdSlot(placement) {
    const tagName = String((placement && placement.tagName) || '').toUpperCase();
    const id = String((placement && placement.id) || '');
    const className = String((placement && placement.className) || '');
    return (
      /\bkadx(?:\b|-|_)/i.test(className) ||
      /^kadx(?:_|$)/i.test(id) ||
      /^bn_/i.test(id) ||
      (tagName === 'INS' && Boolean(placement && placement.dataZoneid))
    );
  }

  function isAdblockPrompt(placement) {
    const id = String((placement && placement.id) || '');
    const text = normalizeText(placement && placement.text);
    return id === 'detect_modal' || /\bare you using an adblock\?/i.test(text);
  }

  function isAgeGate(placement) {
    return String((placement && placement.id) || '') === 'adult_modal';
  }

  function isAdblockBackdrop(placement) {
    const className = String((placement && placement.className) || '');
    return /(?:^|\s)modal-backdrop(?:\s|$)/i.test(className);
  }

  function isInlineAdProviderScript(placement) {
    const tagName = String((placement && placement.tagName) || '').toUpperCase();
    if (tagName !== 'SCRIPT') return false;
    const text = normalizeText(placement && placement.text);
    return (
      /\(AdProvider\s*=\s*window\.AdProvider\s*\|\|/.test(text) ||
      /_Hasync\.push\(\['Histats\./.test(text)
    );
  }

  function isAllowedFloatingUi(placement) {
    const id = String((placement && placement.id) || '');
    const className = String((placement && placement.className) || '');
    if (id === 'back_to_top' || id === 'search-result') return true;
    if (/\b(?:live-search-result|genre-menu|sub-menu)\b/i.test(className)) return true;
    return false;
  }

  function isLayered(placement) {
    const position = String((placement && placement.position) || '').toLowerCase();
    return position === 'fixed' || position === 'absolute' || position === 'sticky';
  }

  function getZIndex(placement) {
    return toFiniteNumber(placement && placement.zIndex);
  }

  function coversViewport(placement) {
    const width = toFiniteNumber(placement && placement.width);
    const height = toFiniteNumber(placement && placement.height);
    const viewportWidth = toFiniteNumber(placement && placement.viewportWidth);
    const viewportHeight = toFiniteNumber(placement && placement.viewportHeight);
    return (
      viewportWidth > 0 &&
      viewportHeight > 0 &&
      width >= viewportWidth * 0.75 &&
      height >= viewportHeight * 0.75
    );
  }

  function isFloatingAdIdentity(placement) {
    const text = getPlacementText(placement);
    return /\bexo(?:_|-|video|close)|exo-video-slider|magsrv|ad-provider|similesgleby|dtscout\b/i.test(text);
  }

  function isExoAdElement(placement) {
    const identity = getIdentityText(placement);
    const text = normalizeText(placement && placement.text);
    return (
      /(?:^|[\s_-])exo(?:$|[\s_-])|exo-video-slider|_exo_|exo_(?:wrapper|close|progressbar)/i.test(identity) ||
      /#\w+_video_container|ourdream\.ai|View More/i.test(text)
    );
  }

  function isFloatingAd(placement) {
    if (!isLayered(placement) || getZIndex(placement) < CONFIG.highZIndex) return false;
    if (isAllowedFloatingUi(placement) || isAgeGate(placement)) return false;

    const width = toFiniteNumber(placement && placement.width);
    const height = toFiniteNumber(placement && placement.height);
    if (coversViewport(placement)) return true;
    return width >= CONFIG.floatingMinWidth && height >= CONFIG.floatingMinHeight && isFloatingAdIdentity(placement);
  }

  function classifyStaticPlacement(placement, baseUrl) {
    return classifyPlacement(placement, baseUrl, false);
  }

  function classifyPlacement(placement, baseUrl, checkGeometry = true) {
    if (!placement || typeof placement !== 'object') return { action: 'allow', reason: 'empty' };
    if (isAgeGate(placement)) return { action: 'allow', reason: 'age-gate' };
    if (isAdblockPrompt(placement)) return { action: 'remove', reason: 'adblock-modal' };
    if (isAdblockBackdrop(placement)) return { action: 'remove', reason: 'adblock-backdrop' };
    if (isAdSlot(placement)) {
      const tagName = String(placement.tagName || '').toUpperCase();
      return { action: 'remove', reason: tagName === 'INS' ? 'ad-zone' : 'ad-slot' };
    }
    if (getResourceUrls(placement).some((url) => isBlockedAdUrl(url, baseUrl))) {
      return { action: 'remove', reason: 'blocked-url' };
    }
    if (isInlineAdProviderScript(placement)) return { action: 'remove', reason: 'ad-provider-inline' };
    if (isAllowedFloatingUi(placement)) return { action: 'allow', reason: 'allowed-floating-ui' };
    if (checkGeometry && isFloatingAd(placement)) {
      return { action: 'remove', reason: coversViewport(placement) ? 'click-shield' : 'floating-ad' };
    }
    if (isExoAdElement(placement)) return { action: 'remove', reason: 'exo-ad' };
    return { action: 'allow', reason: 'allowed' };
  }

  function getStyleText() {
    return `
      .m18fx-ad-cleaner-hidden,
      .kadx,
      [id^="kadx_"],
      [id^="bn_"],
      ins[data-zoneid],
      #detect_modal,
      .modal-backdrop,
      [id*="exo-video-slider" i],
      [id*="exo"][style*="position: fixed" i],
      [class*="exo"][style*="position: fixed" i],
      iframe[src*="//t.dtscout.com"],
      iframe[src*="//tags.crwdcntrl.net"],
      iframe[src*="//s10.histats.com"] {
        display: none !important;
        opacity: 0 !important;
        pointer-events: none !important;
        visibility: hidden !important;
      }
    `;
  }

  const core = {
    classifyPlacement,
    classifyStaticPlacement,
    getStyleText,
    isBlockedAdHost,
    isBlockedAdUrl,
    isManga18fxHost,
    normalizeHost,
    normalizeText,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports.manga18fx = core;
  }

  if (!global || !global.document) return;
  if (!(global.location?.protocol === 'https:' && ['manga18fx.com', 'www.manga18fx.com'].includes(global.location.hostname))) return;

  const pageWindow = global;
  const document = pageWindow.document;

  function getLocationHref() {
    return pageWindow.location && pageWindow.location.href ? pageWindow.location.href : 'https://manga18fx.com/';
  }

  function getStaticElementPlacement(element) {
    return {
      ariaLabel: element.getAttribute('aria-label') || '',
      className: String(element.className || ''),
      dataHref: element.getAttribute('data-href') || '',
      dataSrc: element.getAttribute('data-src') || '',
      dataZoneid: element.getAttribute('data-zoneid') || '',
      href: element.getAttribute('href') || '',
      id: element.id || '',
      name: element.getAttribute('name') || '',
      src: element.getAttribute('src') || '',
      tagName: element.tagName,
      text: element.tagName === 'SCRIPT' ? (element.textContent || '').slice(0, 2000) : '',
      title: element.getAttribute('title') || '',
    };
  }

  function getElementPlacement(element) {
    const placement = getStaticElementPlacement(element);
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : {};
    const style = pageWindow.getComputedStyle ? pageWindow.getComputedStyle(element) : {};
    return {
      ...placement,
      height: rect.height || element.offsetHeight || 0,
      position: style.position,
      src: element.currentSrc || placement.src,
      text: placement.text || (element.textContent || '').slice(0, 2000),
      viewportHeight: pageWindow.innerHeight || 0,
      viewportWidth: pageWindow.innerWidth || 0,
      width: rect.width || element.offsetWidth || 0,
      zIndex: style.zIndex,
    };
  }

  function removeElement(element) {
    if (!element || !element.parentNode) return false;
    element.classList && element.classList.add('m18fx-ad-cleaner-hidden');
    element.remove();
    return true;
  }

  function cleanNodes(roots) {
    const candidates = new Set();
    for (const root of roots) {
      if (root.isConnected === false) continue;
      if (root.nodeType === 1 && root !== document.body && root !== document.head) candidates.add(root);
      for (const element of root.querySelectorAll(CLEAN_SELECTOR)) candidates.add(element);
    }
    const removals = [];
    for (const element of candidates) {
      if (isAgeGate(element)) continue;
      if (classifyPlacement(getElementPlacement(element), getLocationHref()).action === 'remove') {
        removals.push(element);
      }
    }
    for (const element of removals) removeElement(element);
  }

  function setAdblockQuietCookie() {
    try {
      document.cookie = 'modal-enable=2; path=/; max-age=3600; SameSite=Lax';
    } catch (_error) {
      // Cookie access can be unavailable in synthetic test documents.
    }
  }

  function cleanAds(root) {
    if (!document.documentElement) return;
    setAdblockQuietCookie();
    cleanNodes([root]);
  }

  function scheduleClean() {
    if (state.cleanScheduled || !state.pendingNodes.size) return;
    state.cleanScheduled = true;
    const run = () => {
      state.cleanScheduled = false;
      const nodes = state.pendingNodes;
      state.pendingNodes = new Set();
      cleanNodes(nodes);
    };
    pageWindow.requestAnimationFrame ? pageWindow.requestAnimationFrame(run) : pageWindow.setTimeout(run, 16);
  }

  function shouldBlockInsertedNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const decision = classifyStaticPlacement(getStaticElementPlacement(node), getLocationHref());
    return decision.action === 'remove';
  }

  function installAppendGuard() {
    const proto = pageWindow.Element && pageWindow.Element.prototype;
    if (!proto || state.appendGuardInstalled) return;

    const nativeAppendChild = proto.appendChild;
    const nativeInsertBefore = proto.insertBefore;

    if (typeof nativeAppendChild === 'function') {
      proto.appendChild = function guardedAppendChild(node) {
        if (shouldBlockInsertedNode(node)) return node;
        return nativeAppendChild.call(this, node);
      };
    }

    if (typeof nativeInsertBefore === 'function') {
      proto.insertBefore = function guardedInsertBefore(node, child) {
        if (shouldBlockInsertedNode(node)) return node;
        return nativeInsertBefore.call(this, node, child);
      };
    }

    state.appendGuardInstalled = true;
  }

  function installWindowOpenGuard() {
    if (state.windowOpenGuardInstalled || typeof pageWindow.open !== 'function') return;
    const nativeOpen = pageWindow.open;

    pageWindow.open = function guardedWindowOpen(url, target, features) {
      if (isBlockedAdUrl(url, getLocationHref())) return null;
      return nativeOpen.call(this, url, target, features);
    };

    state.windowOpenGuardInstalled = true;
  }

  function installStyles() {
    if (document.getElementById('m18fx-ad-cleaner-style')) return;
    const style = document.createElement('style');
    style.id = 'm18fx-ad-cleaner-style';
    style.textContent = getStyleText();
    (document.head || document.documentElement).appendChild(style);
  }

  function installObserver() {
    const NativeMutationObserver =
      pageWindow.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (state.observer || !document.documentElement || typeof NativeMutationObserver !== 'function') return;

    state.observer = new NativeMutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node && node.nodeType === 1) state.pendingNodes.add(node);
        }
      }
      scheduleClean();
    });
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function scheduleStartupRecovery() {
    for (const delay of CONFIG.earlyCleanDelaysMs) {
      pageWindow.setTimeout(() => cleanAds(document), delay);
    }
  }

  installAppendGuard();
  installWindowOpenGuard();
  installStyles();
  installObserver();
  cleanAds(document);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleStartupRecovery, { once: true });
  } else {
    scheduleStartupRecovery();
  }
})(typeof unsafeWindow !== 'undefined' ? unsafeWindow : typeof window !== 'undefined' ? window : globalThis);

(function simpcityAdCleaner(global) {
  'use strict';

  const CONFIG = {
    bannerTextMaxLength: 900,
    blockedHostSuffixes: [
      'adnium.com',
      'bookmsg.com',
      'bucklechemistdensity.com',
      'clickadu.net',
      'crakrevenue.com',
      'culinar9sync.com',
      'dasdaily.com',
      'e36c33c4d2.com',
      'exoclick.com',
      'juicyads.com',
      'nereserv.com',
      'teamskeet.com',
      'theporndude.com',
      'trafficjunky.net',
      'twinrdengine.com',
      'wpadmngr.com',
      'wpushsdk.com',
    ],
    mediaFrameHostSuffixes: ['turbo.cr'],
    topBannerMaxTop: 220,
    wideBannerMaxHeight: 160,
    wideBannerMinAspectRatio: 2.2,
    wideBackgroundMinWidth: 600,
    wideBannerMinHeight: 40,
    wideBannerMinWidth: 220,
    storageCleanDelayMs: 50,
  };

  const state = {
    clickGuardInstalled: false,
    cleanScheduled: false,
    embeddedCleanScheduled: false,
    embeddedFrameGuardInstalled: false,
    observer: null,
    pendingRoots: new Set(),
    pendingTurboNodes: new Set(),
  };

  const CLICK_EVENT_TYPES = new Set([
    'auxclick',
    'click',
    'mousedown',
    'mouseup',
    'pointerdown',
    'pointerup',
    'touchend',
    'touchstart',
  ]);

  const BANNER_TEXT_PATTERNS = [
    /\bai\s+porn\s+is\s+here\b/i,
    /\bcreate\s+and\s+fap\b/i,
    /\bcreate\s+your\s+ai\s+cum\s+slut\b/i,
    /\bgenerate\s+your\s+ai\s+trash\s+whore\b/i,
    /\btiktok\s+porn\b/i,
    /\b10,?000\+\s+scenes\b/i,
    /\bone\s+price:\s*free\b/i,
    /\bempty\s+your\s+balls\s+with\s+an\s+ai\b/i,
    /\bfree\s+sex\s+cams\b/i,
    /\bbuild\s+your\s+dream\s+fucktoy\b/i,
    /\bultimate\s+adult\s+ai\s+playground\b/i,
  ];

  const IMAGE_BANNER_PATTERNS = [
    /18\+/i,
    /\bjav\s*hd\b/i,
    /\bjavhd\b/i,
    /\bclick[-_ ]?ad\b/i,
    /\bporn[-_ ]?game\b/i,
    /\bwatch\s+now\b/i,
    /全次元/,
    /成人/,
    /开始游戏/,
    /开启.*冒险/,
    /手[游遊]/,
    /海贼王/,
    /海賊王/,
    /脱衣/,
    /邂逅.*海洋/,
    /AI女友/i,
    /SSR女友/i,
    /登录即送/,
    /互[动動]剧情/,
    /沉浸/,
  ];

  const LIKELY_AD_NAVIGATION_PATTERNS = [
    /(^|[./?&=_-])ad(?:s|v|vert|server|network|sterra)?($|[./?&=_-])/i,
    /(^|[./?&=_-])advert(?:ise|ising|isement)?($|[./?&=_-])/i,
    /(^|[./?&=_-])click(?:id|tag)?($|[./?&=_-])/i,
    /(^|[./?&=_-])pop(?:up|under)?($|[./?&=_-])/i,
    /(^|[./?&=_-])promo(?:tion)?($|[./?&=_-])/i,
    /[?&]zone_?id=/i,
  ];

  const AD_CONTAINER_SELECTORS = [
    '.samBannerUnit',
    '.samCodeUnit',
    '.siropuAdsManager',
    '[data-sam-placement]',
    '[id^="samCodeUnit"]',
    '[id^="samBannerUnit"]',
    '[class*="banner" i]',
    '[id*="banner" i]',
    '[class*="advert" i]',
    '[id*="advert" i]',
    '.notice',
    '.node',
    '.node--link',
    '.p-navEl',
    'li',
    'section',
    'article',
    'div',
  ];

  const BROAD_SITE_CONTAINER_PATTERN =
    /(?:^|\s)(?:block(?:--category|-body|-container)?|hScroller(?:-scroll)?|p-body(?:-[\w-]+)?|p-header(?:-[\w-]+)?|p-nav|p-nav-scroller)(?=\s|$)/i;
  const EXPLICIT_AD_CONTAINER_PATTERN =
    /(?:^|[\s_-])(?:__clb-spot|ad|ads|advert|banner|samBannerUnit|samCodeUnit|siropuAdsManager)(?:$|[\s_-])/i;
  const REMOVABLE_RESOURCE_TAGS = new Set(['A', 'IFRAME', 'IMG', 'SCRIPT']);

  const TEXT_BANNER_CANDIDATE_SELECTOR = [
    '.samBannerUnit',
    '.samCodeUnit',
    '.siropuAdsManager',
    '[data-sam-placement]',
    '[id^="samCodeUnit"]',
    '[id^="samBannerUnit"]',
    '[class*="banner" i]',
    '[id*="banner" i]',
    '[class*="advert" i]',
    '[id*="advert" i]',
    '.notice',
    '.node',
    '.node--link',
    'aside',
    'section',
    'article',
  ].join(',');

  function normalizeHost(hostname) {
    return String(hostname || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
      .replace(/^www\./, '');
  }

  function isBlockedAdHost(hostname) {
    const host = normalizeHost(hostname);
    if (!host) return false;
    return CONFIG.blockedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  }

  function parseUrl(value, baseUrl) {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text) return null;
    try {
      return new URL(text, baseUrl || 'https://simpcity.cr/');
    } catch (_error) {
      return null;
    }
  }

  function isBlockedAdUrl(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url) return false;
    if (!/^https?:$/.test(url.protocol)) return false;
    return isBlockedAdHost(url.hostname);
  }

  function normalizeText(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isBlockedBannerText(value) {
    const text = normalizeText(value);
    if (!text || text.length > CONFIG.bannerTextMaxLength) return false;
    return BANNER_TEXT_PATTERNS.some((pattern) => pattern.test(text));
  }

  function isBlockedImageText(value) {
    const text = normalizeText(value);
    if (!text || text.length > CONFIG.bannerTextMaxLength) return false;
    return IMAGE_BANNER_PATTERNS.some((pattern) => pattern.test(text));
  }

  function getContainerIdentityText(candidate) {
    return normalizeText(
      [
        candidate && candidate.ariaLabel,
        candidate && candidate.className,
        candidate && candidate.dataSamPlacement,
        candidate && candidate.id,
        candidate && candidate.tagName,
        candidate && candidate.title,
      ].join(' '),
    );
  }

  function isExplicitAdContainer(candidate) {
    const identity = getContainerIdentityText(candidate);
    return Boolean(
      identity &&
        (EXPLICIT_AD_CONTAINER_PATTERN.test(identity) ||
          (candidate && candidate.dataSamPlacement) ||
          /\bsam(?:Banner|Code)Unit/i.test(identity)),
    );
  }

  function isBroadSiteContainer(candidate) {
    const identity = getContainerIdentityText(candidate);
    return Boolean(identity && BROAD_SITE_CONTAINER_PATTERN.test(identity));
  }

  function isCompactRemovalCandidate(candidate, text) {
    const tagName = String((candidate && candidate.tagName) || '').toUpperCase();
    if (REMOVABLE_RESOURCE_TAGS.has(tagName)) return true;

    const childCount = toFiniteNumber(candidate && candidate.childCount);
    const textLength = normalizeText(text).length;
    return childCount <= 2 && textLength <= CONFIG.bannerTextMaxLength;
  }

  function classifyContainerRemoval(candidate) {
    if (!candidate || typeof candidate !== 'object') return { removable: false, reason: 'empty' };
    if (candidate.isRoot) return { removable: false, reason: 'protected-root' };
    if (candidate.hasFormControl) return { removable: false, reason: 'form-control' };

    const text = normalizeText(candidate.text || '');
    const hasBlockedLink = Boolean(candidate.hasBlockedAdLink);
    const hasBlockedText =
      text.length > 0 && text.length <= CONFIG.bannerTextMaxLength && isBlockedBannerText(text);

    if (isExplicitAdContainer(candidate)) {
      if (hasBlockedLink) return { removable: true, reason: 'blocked-link-ad-container' };
      if (hasBlockedText) return { removable: true, reason: 'banner-text-ad-container' };
    }

    if (isBroadSiteContainer(candidate)) {
      if (hasBlockedLink) return { removable: false, reason: 'blocked-link-broad-site-container' };
      if (hasBlockedText) return { removable: false, reason: 'banner-text-broad-site-container' };
    }

    if (hasBlockedLink) {
      if (isCompactRemovalCandidate(candidate, text)) return { removable: true, reason: 'blocked-link-compact' };
      return { removable: false, reason: 'blocked-link-generic-container' };
    }

    if (hasBlockedText) {
      if (isCompactRemovalCandidate(candidate, text)) return { removable: true, reason: 'banner-text-compact' };
      return { removable: false, reason: 'banner-text-generic-container' };
    }

    return { removable: false, reason: 'allowed' };
  }

  function toFiniteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function isSameSiteUrl(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol)) return false;
    const host = normalizeHost(url.hostname);
    const baseHost = normalizeHost((parseUrl(baseUrl || 'https://simpcity.cr/') || {}).hostname);
    return host === baseHost || host === 'simpcity.cr';
  }

  function isExternalHttpUrl(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol)) return false;
    return !isSameSiteUrl(url.href, baseUrl);
  }

  function isSamePageHashUrl(url, baseUrl) {
    const base = parseUrl(baseUrl || 'https://simpcity.cr/');
    if (!url || !base) return false;
    return (
      normalizeHost(url.hostname) === normalizeHost(base.hostname) &&
      url.pathname === base.pathname &&
      url.search === base.search &&
      Boolean(url.hash)
    );
  }

  function isLikelyAdNavigationUrl(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol) || !isExternalHttpUrl(url.href, baseUrl)) return false;
    const text = `${normalizeHost(url.hostname)}${url.pathname}${url.search}`.toLowerCase();
    return LIKELY_AD_NAVIGATION_PATTERNS.some((pattern) => pattern.test(text));
  }

  function getImageMetric(image, keys) {
    for (const key of keys) {
      const value = image && image[key];
      const number = toFiniteNumber(value);
      if (number > 0) return number;
    }
    return 0;
  }

  function getImageSearchText(image) {
    return normalizeText(
      [
        image && image.alt,
        image && image.title,
        image && image.ariaLabel,
        image && image.src,
        image && image.href,
      ].join(' '),
    );
  }

  function extractCssUrls(value) {
    const text = String(value || '');
    const urls = [];
    const pattern = /url\((?:"([^"]+)"|'([^']+)'|([^'")]+))\)/gi;
    let match = pattern.exec(text);
    while (match) {
      urls.push((match[1] || match[2] || match[3] || '').trim());
      match = pattern.exec(text);
    }
    return urls.filter(Boolean);
  }

  function isWideBannerShape(image) {
    const width = getImageMetric(image, ['width', 'clientWidth', 'naturalWidth', 'offsetWidth']);
    const height = getImageMetric(image, ['height', 'clientHeight', 'naturalHeight', 'offsetHeight']);
    if (!width || !height) return false;
    return (
      width >= CONFIG.wideBannerMinWidth &&
      height >= CONFIG.wideBannerMinHeight &&
      height <= CONFIG.wideBannerMaxHeight &&
      width / height >= CONFIG.wideBannerMinAspectRatio
    );
  }

  function classifyImagePlacement(image, baseUrl) {
    if (!image || typeof image !== 'object') return { blocked: false, reason: 'empty' };

    const hasTopMetric = Object.prototype.hasOwnProperty.call(image, 'top') && image.top != null && image.top !== '';
    const top = toFiniteNumber(image.top);
    const isTopPlacement = hasTopMetric && top >= 0 && top <= CONFIG.topBannerMaxTop;
    const hasOffSiteLink = isExternalHttpUrl(image.href, baseUrl);
    const hasOffSiteTarget = isExternalHttpUrl(image.href, baseUrl) || isExternalHttpUrl(image.src, baseUrl);
    const isWideBanner = isWideBannerShape(image);

    if (isBlockedImageText(getImageSearchText(image)) && (isTopPlacement || (isWideBanner && hasOffSiteTarget))) {
      return { blocked: true, reason: 'ad-image-text' };
    }

    if (isBlockedAdUrl(image.href, baseUrl) || isBlockedAdUrl(image.src, baseUrl)) {
      return { blocked: true, reason: 'blocked-host' };
    }

    if (isTopPlacement && isWideBanner && hasOffSiteTarget) {
      return { blocked: true, reason: 'top-wide-linked-image' };
    }

    if (isWideBanner && hasOffSiteLink) {
      return { blocked: true, reason: 'linked-wide-image' };
    }

    return { blocked: false, reason: 'allowed' };
  }

  function getVisualSearchText(placement) {
    return normalizeText(
      [
        placement && placement.ariaLabel,
        placement && placement.backgroundImage,
        placement && placement.href,
        placement && placement.src,
        placement && placement.text,
        placement && placement.title,
      ].join(' '),
    );
  }

  function getVisualAssetUrls(placement) {
    return [
      placement && placement.href,
      placement && placement.src,
      ...extractCssUrls(placement && placement.backgroundImage),
    ].filter(Boolean);
  }

  function classifyVisualBannerPlacement(placement, baseUrl) {
    if (!placement || typeof placement !== 'object') return { blocked: false, reason: 'empty' };

    const hasTopMetric =
      Object.prototype.hasOwnProperty.call(placement, 'top') && placement.top != null && placement.top !== '';
    const top = toFiniteNumber(placement.top);
    const isTopPlacement = hasTopMetric && top >= 0 && top <= CONFIG.topBannerMaxTop;
    const isWideBanner = isWideBannerShape(placement);
    const assetUrls = getVisualAssetUrls(placement);
    const hasOffSiteTarget = assetUrls.some((url) => isExternalHttpUrl(url, baseUrl));

    if (isBlockedImageText(getVisualSearchText(placement)) && (isTopPlacement || (isWideBanner && hasOffSiteTarget))) {
      return { blocked: true, reason: 'ad-visual-text' };
    }

    for (const url of assetUrls) {
      const decision = classifyNavigationTarget(url, baseUrl);
      if (decision.blocked) return decision;
    }

    const width = getImageMetric(placement, ['width', 'clientWidth', 'naturalWidth', 'offsetWidth']);
    if (
      isTopPlacement &&
      isWideBanner &&
      placement.backgroundImage &&
      (hasOffSiteTarget || width >= CONFIG.wideBackgroundMinWidth)
    ) {
      return { blocked: true, reason: 'top-wide-background' };
    }

    return { blocked: false, reason: 'allowed' };
  }

  function isKnownMediaFrameHost(value, baseUrl) {
    const url = parseUrl(value, baseUrl);
    if (!url || !/^https?:$/.test(url.protocol)) return false;
    const host = normalizeHost(url.hostname);
    return CONFIG.mediaFrameHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  }

  function isTurboEmbedUrl(value) {
    const url = parseUrl(value, 'https://turbo.cr/');
    if (!url || !/^https?:$/.test(url.protocol)) return false;
    return isKnownMediaFrameHost(url.href) && /^\/embed(?:\/|$)/i.test(url.pathname);
  }

  function isMediaFrameShape(frame) {
    const width = getImageMetric(frame, ['width', 'clientWidth', 'offsetWidth']);
    const height = getImageMetric(frame, ['height', 'clientHeight', 'offsetHeight']);
    return width >= 280 && height >= 150;
  }

  function isEmptyFrameSrc(frame) {
    const src = String((frame && frame.src) || '').trim();
    return !src || src === 'about:blank';
  }

  function isTopWideEmptyFrame(frame) {
    if (!isEmptyFrameSrc(frame)) return false;

    const hasTopMetric = Object.prototype.hasOwnProperty.call(frame, 'top') && frame.top != null && frame.top !== '';
    const top = toFiniteNumber(frame && frame.top);
    const width = getImageMetric(frame, ['width', 'clientWidth', 'offsetWidth']);
    const height = getImageMetric(frame, ['height', 'clientHeight', 'offsetHeight']);
    return (
      hasTopMetric &&
      top >= 0 &&
      top <= CONFIG.topBannerMaxTop &&
      width >= CONFIG.wideBackgroundMinWidth &&
      height >= CONFIG.wideBannerMinHeight &&
      height <= CONFIG.wideBannerMaxHeight &&
      width / height >= CONFIG.wideBannerMinAspectRatio
    );
  }

  function getFrameSearchText(frame) {
    return normalizeText(
      [
        frame && frame.ariaLabel,
        frame && frame.className,
        frame && frame.id,
        frame && frame.name,
        frame && frame.src,
        frame && frame.title,
      ].join(' '),
    );
  }

  function isAdFrameShell(frame) {
    if (!isEmptyFrameSrc(frame) || !isWideBannerShape(frame)) return false;
    return /(?:^|[\s_-])(?:__clb-spot|ad|ads|advert|banner|sam)(?:$|[\s_-])/i.test(getFrameSearchText(frame));
  }

  function classifyFramePlacement(frame, baseUrl) {
    if (!frame || typeof frame !== 'object') return { action: 'allow', reason: 'empty' };
    const src = String(frame.src || '').trim();
    if (isTopWideEmptyFrame(frame)) return { action: 'remove', reason: 'top-wide-empty-frame' };
    if (isAdFrameShell(frame)) return { action: 'remove', reason: 'ad-frame-shell' };
    if (!src) return { action: 'allow', reason: 'empty' };

    const navigation = classifyNavigationTarget(src, baseUrl);
    if (navigation.blocked) return { action: 'remove', reason: navigation.reason };

    if (isSameSiteUrl(src, baseUrl || 'https://simpcity.cr/')) return { action: 'allow', reason: 'same-site' };

    const className = String(frame.className || '');
    if (isKnownMediaFrameHost(src, baseUrl)) return { action: 'allow', reason: 'known-media-frame' };
    if (/\b(?:embed|media|player|saint-iframe|video)\b/i.test(className) || isMediaFrameShape(frame)) {
      return { action: 'allow', reason: 'third-party-media-frame' };
    }

    return { action: 'allow', reason: 'external-frame' };
  }

  function getImagePlacement(image) {
    if (!image || !image.getAttribute) return {};
    const rect = typeof image.getBoundingClientRect === 'function' ? image.getBoundingClientRect() : {};
    const link = image.closest ? image.closest('a[href], [data-href], [data-url]') : null;
    return {
      alt: image.getAttribute('alt') || '',
      ariaLabel: image.getAttribute('aria-label') || '',
      clientHeight: image.clientHeight,
      clientWidth: image.clientWidth,
      height: rect.height || image.height,
      href:
        (link &&
          (link.getAttribute('href') || link.getAttribute('data-href') || link.getAttribute('data-url') || '')) ||
        '',
      naturalHeight: image.naturalHeight,
      naturalWidth: image.naturalWidth,
      src: image.currentSrc || image.getAttribute('src') || '',
      title: image.getAttribute('title') || '',
      top: rect.top,
      width: rect.width || image.width,
    };
  }

  function classifyNavigationTarget(value, baseUrl) {
    if (value == null || String(value).trim() === '') {
      return { blocked: false, reason: 'empty' };
    }
    if (isBlockedAdUrl(value, baseUrl)) {
      return { blocked: true, reason: 'blocked-host' };
    }
    if (isLikelyAdNavigationUrl(value, baseUrl)) {
      return { blocked: true, reason: 'likely-ad-url' };
    }
    return { blocked: false, reason: 'allowed' };
  }

  function classifyEmbeddedFramePopup(value, frameUrl) {
    if (!isTurboEmbedUrl(frameUrl)) return { blocked: false, reason: 'not-embed-frame' };
    if (value == null || String(value).trim() === '') return { blocked: true, reason: 'empty-embed-popup' };

    const url = parseUrl(value, frameUrl);
    if (!url) return { blocked: true, reason: 'invalid-embed-popup' };
    if (!/^https?:$/.test(url.protocol)) return { blocked: true, reason: 'non-http-embed-popup' };
    if (isKnownMediaFrameHost(url.href, frameUrl)) return { blocked: false, reason: 'same-embed-site' };

    return { blocked: true, reason: 'external-embed-popup' };
  }

  function classifyTurboEmbedPlacement(placement, baseUrl) {
    if (!placement || typeof placement !== 'object') return { blocked: false, reason: 'empty' };

    const tagName = String(placement.tagName || '').toUpperCase();
    const src = String(placement.src || '').trim();
    const href = String(placement.href || '').trim();
    const resourceUrl = src || href;
    if (resourceUrl) {
      const navigation = classifyNavigationTarget(resourceUrl, baseUrl || 'https://turbo.cr/embed/');
      if (navigation.blocked) return navigation;
    }

    const width = getImageMetric(placement, ['width', 'clientWidth', 'offsetWidth']);
    const height = getImageMetric(placement, ['height', 'clientHeight', 'offsetHeight']);
    const viewportWidth = toFiniteNumber(placement.viewportWidth);
    const viewportHeight = toFiniteNumber(placement.viewportHeight);
    const zIndex = toFiniteNumber(placement.zIndex);
    const position = String(placement.position || '').toLowerCase();
    const isLayered = position === 'fixed' || position === 'absolute' || position === 'sticky';
    const coversViewport =
      viewportWidth > 0 &&
      viewportHeight > 0 &&
      width >= viewportWidth * 0.75 &&
      height >= viewportHeight * 0.75;

    if (tagName === 'IFRAME' && isLayered && zIndex >= 1000 && width >= 250 && height >= 80) {
      return { blocked: true, reason: 'turbo-floating-ad-frame' };
    }

    if (tagName !== 'VIDEO' && isLayered && zIndex >= 1001 && coversViewport) {
      return { blocked: true, reason: 'turbo-click-shield' };
    }

    if (tagName !== 'VIDEO' && position === 'fixed' && zIndex >= 100000 && width >= 250 && height >= 80) {
      return { blocked: true, reason: 'turbo-floating-ad' };
    }

    return { blocked: false, reason: 'allowed' };
  }

  function classifyClickNavigation(link, baseUrl) {
    const href = link && link.href != null ? String(link.href).trim() : '';
    if (!href) return { action: 'allow', reason: 'empty' };

    const url = parseUrl(href, baseUrl || 'https://simpcity.cr/');
    if (!url || !/^https?:$/.test(url.protocol) || isSamePageHashUrl(url, baseUrl || 'https://simpcity.cr/')) {
      return { action: 'allow', reason: 'same-page-or-script' };
    }

    const navigation = classifyNavigationTarget(url.href, baseUrl);
    if (navigation.blocked) {
      return { action: 'block', reason: navigation.reason };
    }

    if (link && link.dataXfClick) {
      return { action: 'allow', reason: 'scripted-link' };
    }

    return { action: 'isolate', reason: 'real-link' };
  }

  function getStyleText() {
    return `
      .sac-hidden,
      .samBannerUnit,
      .samCodeUnit,
      .siropuAdsManager,
      [data-sam-placement],
      [id^="samCodeUnit"],
      [id^="samBannerUnit"],
      a[href*="//tt.culinar9sync.com"],
      a[href*="//culinar9sync.com"],
      a[href*="//theporndude.com"],
      a[href*="//www.theporndude.com"] {
        display: none !important;
      }
    `;
  }

  const core = {
    classifyClickNavigation,
    classifyContainerRemoval,
    classifyNavigationTarget,
    classifyImagePlacement,
    classifyVisualBannerPlacement,
    classifyFramePlacement,
    classifyEmbeddedFramePopup,
    classifyTurboEmbedPlacement,
    getStyleText,
    isBlockedAdHost,
    isBlockedAdUrl,
    isBlockedBannerText,
    isBlockedImageText,
    isLikelyAdNavigationUrl,
    isTurboEmbedUrl,
    normalizeHost,
    normalizeText,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports.simpcity = core;
  }

  if (!global || !global.document) return;
  if (!(global.location?.protocol === 'https:' && (['simpcity.cr', 'www.simpcity.cr'].includes(global.location.hostname) || (['turbo.cr', 'www.turbo.cr'].includes(global.location.hostname) && global.location.pathname.startsWith('/embed/'))))) return;

  const pageWindow = global;
  const document = pageWindow.document;

  function getLocationHref() {
    return pageWindow.location && pageWindow.location.href ? pageWindow.location.href : 'https://simpcity.cr/';
  }

  function isEmbeddedFramePage() {
    return isTurboEmbedUrl(getLocationHref());
  }

  function hasBlockedHref(element) {
    if (!element || !element.getAttribute) return false;
    const href =
      element.getAttribute('href') ||
      element.getAttribute('src') ||
      element.getAttribute('data-href') ||
      element.getAttribute('data-url') ||
      '';
    return isBlockedAdUrl(href, getLocationHref());
  }

  function hasBlockedAdLink(element) {
    if (!element || !element.querySelector) return false;
    if (hasBlockedHref(element)) return true;
    return Boolean(
      Array.from(element.querySelectorAll('a[href], iframe[src], script[src], img[src]')).some(hasBlockedHref),
    );
  }

  function hasFormControl(element) {
    return Boolean(element && element.querySelector && element.querySelector('input, textarea, select, button'));
  }

  function getContainerRemovalCandidate(element) {
    if (!element || !element.getAttribute) return {};
    return {
      ariaLabel: element.getAttribute('aria-label') || '',
      childCount: element.children ? element.children.length : 0,
      className: element.getAttribute('class') || '',
      dataSamPlacement: element.getAttribute('data-sam-placement') || '',
      hasBlockedAdLink: hasBlockedAdLink(element),
      hasFormControl: hasFormControl(element),
      id: element.getAttribute('id') || '',
      isRoot: element === document.documentElement || element === document.body || element === document.head,
      tagName: element.tagName || '',
      text: element.textContent || '',
      title: element.getAttribute('title') || '',
    };
  }

  function isSafeRemovalCandidate(element) {
    return classifyContainerRemoval(getContainerRemovalCandidate(element)).removable;
  }

  function findAdContainer(element) {
    if (!element || !element.closest) return element;

    for (const selector of AD_CONTAINER_SELECTORS) {
      const candidate = element.closest(selector);
      if (isSafeRemovalCandidate(candidate)) return candidate;
    }

    let current = element;
    for (let depth = 0; current && depth < 6; depth += 1) {
      if (isSafeRemovalCandidate(current)) return current;
      current = current.parentElement;
    }

    return element;
  }

  function hideElement(element) {
    if (!element || element.__sacHidden) return false;
    element.__sacHidden = true;
    element.classList.add('sac-hidden');
    element.setAttribute('aria-hidden', 'true');
    element.style.setProperty('display', 'none', 'important');
    return true;
  }

  function removeElement(element) {
    if (!element) return false;
    if (element.tagName === 'SCRIPT' || element.tagName === 'IFRAME') {
      neutralizeResource(element);
      element.remove();
      return true;
    }
    const target = findAdContainer(element);
    return hideElement(target);
  }

  function queryAll(root, selector) {
    const descendants = root.querySelectorAll(selector);
    return root.matches?.(selector) ? [root, ...descendants] : descendants;
  }

  function cleanLinkedAds(root) {
    if (!root || !root.querySelectorAll) return 0;

    let removed = 0;
    const selector = 'a[href], iframe[src], script[src], img[src], [data-href], [data-url]';
    for (const element of queryAll(root, selector)) {
      if (!hasBlockedHref(element)) continue;
      if (removeElement(element)) removed += 1;
    }
    return removed;
  }

  function cleanTextBanners(root) {
    if (!root || !root.querySelectorAll) return 0;

    let removed = 0;
    for (const element of queryAll(root, TEXT_BANNER_CANDIDATE_SELECTOR)) {
      if (element.__sacHidden) continue;
      const text = element.textContent || '';
      if (text.length === 0 || text.length > CONFIG.bannerTextMaxLength || !isBlockedBannerText(text)) continue;
      if (!isSafeRemovalCandidate(element)) continue;
      if (removeElement(element)) removed += 1;
    }
    return removed;
  }

  function cleanImageBanners(root) {
    if (!root || !root.querySelectorAll) return 0;

    let removed = 0;
    for (const image of queryAll(root, 'img, picture img')) {
      if (image.__sacHidden) continue;
      const decision = classifyImagePlacement(getImagePlacement(image), getLocationHref());
      if (!decision.blocked) continue;
      if (removeElement(image)) removed += 1;
    }
    return removed;
  }

  function getElementBackgroundImage(element) {
    const inlineBackground = element && element.style ? element.style.backgroundImage : '';
    if (inlineBackground && inlineBackground !== 'none') return inlineBackground;
    try {
      const style = pageWindow.getComputedStyle ? pageWindow.getComputedStyle(element) : null;
      return style && style.backgroundImage && style.backgroundImage !== 'none' ? style.backgroundImage : '';
    } catch (_error) {
      return '';
    }
  }

  function getVisualBannerSignals(element) {
    const link = element.closest ? element.closest('a[href], [data-href], [data-url]') : null;
    return {
      ariaLabel: element.getAttribute('aria-label') || '',
      backgroundImage: element.style?.backgroundImage || '',
      href:
        (link &&
          (link.getAttribute('href') || link.getAttribute('data-href') || link.getAttribute('data-url') || '')) ||
        element.getAttribute('href') ||
        element.getAttribute('data-href') ||
        element.getAttribute('data-url') ||
        '',
      src: element.getAttribute('src') || '',
      text: element.textContent || '',
      title: element.getAttribute('title') || '',
    };
  }

  function cleanVisualBanners(root) {
    if (!root || !root.querySelectorAll) return 0;

    let removed = 0;
    const selector = [
      'a[href]',
      '[data-href]',
      '[data-url]',
      '[style*="background" i]',
      '[class*="banner" i]',
      '[id*="banner" i]',
      '[class*="advert" i]',
      '[id*="advert" i]',
      'iframe[src]',
    ].join(',');

    const removals = [];
    const baseUrl = getLocationHref();
    for (const element of queryAll(root, selector)) {
      if (element.__sacHidden) continue;
      const placement = getVisualBannerSignals(element);
      if (getVisualAssetUrls(placement).some((url) => classifyNavigationTarget(url, baseUrl).blocked)) {
        removals.push(element);
        continue;
      }
      const hasAdText = isBlockedImageText(getVisualSearchText(placement));
      const hints = [element.id, element.className, element.getAttribute('style')].join(' ');
      if (!hasAdText && !placement.backgroundImage && !/banner|advert|background/i.test(hints)) continue;
      placement.backgroundImage = getElementBackgroundImage(element);
      if (!hasAdText && !placement.backgroundImage) continue;
      const rect = element.getBoundingClientRect();
      placement.height = rect.height || element.offsetHeight;
      placement.width = rect.width || element.offsetWidth;
      placement.top = rect.top;
      if (classifyVisualBannerPlacement(placement, baseUrl).blocked) removals.push(element);
    }
    for (const element of removals) {
      if (removeElement(element)) removed += 1;
    }
    return removed;
  }

  function getFramePlacement(frame) {
    if (!frame || !frame.getAttribute) return {};
    return {
      ariaLabel: frame.getAttribute('aria-label') || '',
      className: frame.getAttribute('class') || '',
      height: frame.height || frame.clientHeight || frame.offsetHeight,
      id: frame.getAttribute('id') || '',
      name: frame.getAttribute('name') || '',
      sandbox: frame.getAttribute('sandbox') || '',
      src: frame.getAttribute('src') || '',
      title: frame.getAttribute('title') || '',
      top: typeof frame.getBoundingClientRect === 'function' ? frame.getBoundingClientRect().top : null,
      width: frame.width || frame.clientWidth || frame.offsetWidth,
    };
  }

  function cleanFramePopups(root) {
    if (!root || !root.querySelectorAll) return 0;

    let cleaned = 0;
    for (const frame of queryAll(root, 'iframe')) {
      if (!isEmptyFrameSrc({ src: frame.getAttribute('src') })) continue;
      const decision = classifyFramePlacement(getFramePlacement(frame), getLocationHref());
      if (decision.action === 'remove') {
        if (removeElement(frame)) cleaned += 1;
        continue;
      }
    }
    return cleaned;
  }

  function cleanInlineHandlers(root) {
    if (!root || !root.querySelectorAll) return 0;

    let cleaned = 0;
    const handlerAttributes = ['onclick', 'onmousedown', 'onmouseup', 'onpointerdown', 'onpointerup', 'ontouchstart'];
    for (const element of queryAll(root, handlerAttributes.map((name) => `[${name}]`).join(','))) {
      const source = handlerAttributes.map((name) => element.getAttribute(name) || '').join('\n');
      if (!source || (!hasBlockedAdLink(element) && !isBlockedBannerText(element.textContent || '') && !hasBlockedCode(source))) {
        continue;
      }
      for (const name of handlerAttributes) {
        element.removeAttribute(name);
      }
      cleaned += 1;
    }
    return cleaned;
  }

  function cleanAds(root = document) {
    cleanLinkedAds(root);
    if (root.isConnected === false || root.__sacHidden) return;
    cleanInlineHandlers(root);
    cleanImageBanners(root);
    cleanVisualBanners(root);
    cleanFramePopups(root);
    cleanTextBanners(root);
  }

  function scheduleClean() {
    if (state.cleanScheduled || !state.pendingRoots.size) return;
    state.cleanScheduled = true;
    const run = () => {
      state.cleanScheduled = false;
      const roots = state.pendingRoots;
      state.pendingRoots = new Set();
      for (const root of roots) {
        if (root.isConnected !== false) cleanAds(root);
      }
    };
    pageWindow.requestAnimationFrame ? pageWindow.requestAnimationFrame(run) : pageWindow.setTimeout(run, 16);
  }

  function getEventPath(event) {
    if (event && typeof event.composedPath === 'function') return event.composedPath();
    const path = [];
    let current = event && event.target;
    while (current) {
      path.push(current);
      current = current.parentElement;
    }
    return path;
  }

  function getElementNavigationTarget(element) {
    if (!element || !element.getAttribute) return '';
    return (
      element.getAttribute('href') ||
      element.getAttribute('src') ||
      element.getAttribute('data-href') ||
      element.getAttribute('data-url') ||
      ''
    );
  }

  function getElementNavigationInfo(element) {
    if (!element || !element.getAttribute) return { href: '' };
    return {
      dataXfClick: element.getAttribute('data-xf-click') || '',
      href: getElementNavigationTarget(element),
    };
  }

  function getTurboEmbedPlacement(element) {
    if (!element || !element.getAttribute) return {};
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : {};
    let style = {};
    try {
      style = pageWindow.getComputedStyle ? pageWindow.getComputedStyle(element) : {};
    } catch (_error) {
      style = {};
    }

    return {
      height: rect.height || element.offsetHeight,
      href: element.getAttribute('href') || '',
      position: style.position || '',
      src: element.getAttribute('src') || '',
      tagName: element.tagName || '',
      viewportHeight: pageWindow.innerHeight || 0,
      viewportWidth: pageWindow.innerWidth || 0,
      width: rect.width || element.offsetWidth,
      zIndex: style.zIndex || '',
    };
  }

  function neutralizeResource(element) {
    if (element.tagName === 'SCRIPT') {
      try {
        element.type = 'application/x-simp-city-ad-cleaner-blocked';
      } catch (_error) {
        // Ignore read-only script type edge cases.
      }
    }

    if (element.tagName === 'IFRAME') {
      try {
        element.setAttribute('src', 'about:blank');
      } catch (_error) {
        // Ignore detached or locked frame edge cases.
      }
    }
  }

  function neutralizeTurboEmbedElement(element) {
    if (!element || element === document.documentElement || element === document.body || element === document.head) {
      return false;
    }
    if (element.__sacTurboBlocked) return false;
    element.__sacTurboBlocked = true;
    neutralizeResource(element);

    if (element.parentNode) {
      element.parentNode.removeChild(element);
      return true;
    }

    if (element.style) {
      element.style.setProperty('display', 'none', 'important');
      element.style.setProperty('pointer-events', 'none', 'important');
      return true;
    }

    return false;
  }

  function cleanTurboEmbedAds(candidates) {
    const removals = [];
    for (const element of candidates) {
      if (element.isConnected === false || element.__sacTurboBlocked || element.tagName === 'VIDEO') continue;
      if (classifyTurboEmbedPlacement(getTurboEmbedPlacement(element), getLocationHref()).blocked) {
        removals.push(element);
      }
    }
    for (const element of removals) neutralizeTurboEmbedElement(element);
  }

  function queueTurboNode(node, includeSubtree = false) {
    if (!node || node.nodeType !== 1 || node.tagName === 'VIDEO') return;
    state.pendingTurboNodes.add(node);
    if (includeSubtree && typeof node.querySelectorAll === 'function') {
      for (const descendant of node.querySelectorAll('iframe,div,section,ins,a[href],[src],[href]')) {
        if (descendant.tagName !== 'VIDEO') state.pendingTurboNodes.add(descendant);
      }
    }
    if (state.embeddedCleanScheduled) return;
    state.embeddedCleanScheduled = true;
    const run = () => {
      state.embeddedCleanScheduled = false;
      const nodes = state.pendingTurboNodes;
      state.pendingTurboNodes = new Set();
      cleanTurboEmbedAds(nodes);
    };
    pageWindow.requestAnimationFrame ? pageWindow.requestAnimationFrame(run) : pageWindow.setTimeout(run, 16);
  }

  function classifyTurboResourceUrl(value) {
    return classifyNavigationTarget(value, getLocationHref());
  }

  function installTurboEmbedResourceGuards() {
    const elementProto = pageWindow.Element && pageWindow.Element.prototype;
    if (elementProto && !elementProto.__sacTurboSetAttributeGuarded) {
      const nativeSetAttribute = elementProto.setAttribute;
      if (typeof nativeSetAttribute === 'function') {
        elementProto.setAttribute = function guardedSetAttribute(name, value) {
          const attrName = String(name || '').toLowerCase();
          if ((attrName === 'src' || attrName === 'href') && classifyTurboResourceUrl(value).blocked) {
            nativeSetAttribute.call(this, `data-sac-blocked-${attrName}`, String(value || ''));
            queueTurboNode(this);
            return undefined;
          }
          return nativeSetAttribute.apply(this, arguments);
        };
        Object.defineProperty(elementProto, '__sacTurboSetAttributeGuarded', { value: true });
      }
    }

    const nodeProto = pageWindow.Node && pageWindow.Node.prototype;
    if (nodeProto && !nodeProto.__sacTurboInsertionGuarded) {
      for (const method of ['appendChild', 'insertBefore', 'replaceChild']) {
        const native = nodeProto[method];
        if (typeof native !== 'function') continue;
        nodeProto[method] = function guardedNodeInsert(node) {
          if (!node || node.nodeType !== 1) return native.apply(this, arguments);
          const url = node.getAttribute('src') || node.getAttribute('href');
          if (url && classifyTurboResourceUrl(url).blocked) {
            neutralizeTurboEmbedElement(node);
            return node;
          }
          const result = native.apply(this, arguments);
          queueTurboNode(node, true);
          return result;
        };
      }
      Object.defineProperty(nodeProto, '__sacTurboInsertionGuarded', { value: true });
    }

    guardTurboUrlProperty(pageWindow.HTMLScriptElement && pageWindow.HTMLScriptElement.prototype, 'src');
    guardTurboUrlProperty(pageWindow.HTMLIFrameElement && pageWindow.HTMLIFrameElement.prototype, 'src');
    guardTurboUrlProperty(pageWindow.HTMLAnchorElement && pageWindow.HTMLAnchorElement.prototype, 'href');
    installTurboNetworkGuards();
  }

  function guardTurboUrlProperty(proto, property) {
    if (!proto || proto[`__sacTurbo${property}Guarded`]) return;
    const descriptor = Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || typeof descriptor.set !== 'function' || !descriptor.configurable) return;

    try {
      Object.defineProperty(proto, property, {
        configurable: true,
        get: descriptor.get
          ? function guardedTurboUrlGetter() {
              return descriptor.get.call(this);
            }
          : undefined,
        set(value) {
          if (classifyTurboResourceUrl(value).blocked) {
            this.setAttribute(`data-sac-blocked-${property}`, String(value || ''));
            queueTurboNode(this);
            return undefined;
          }
          return descriptor.set.call(this, value);
        },
      });
      Object.defineProperty(proto, `__sacTurbo${property}Guarded`, { value: true });
    } catch (_error) {
      // Some DOM prototypes are not configurable in all browsers.
    }
  }

  function installTurboNetworkGuards() {
    const nativeFetch = pageWindow.fetch;
    if (typeof nativeFetch === 'function' && !nativeFetch.__sacTurboGuarded) {
      function guardedTurboFetch(input) {
        const url = typeof input === 'string' ? input : input && input.url;
        if (classifyTurboResourceUrl(url).blocked) {
          return Promise.reject(new TypeError('Blocked by SimpCity Ad Cleaner'));
        }
        return nativeFetch.apply(this, arguments);
      }
      Object.defineProperty(guardedTurboFetch, '__sacTurboGuarded', { value: true });
      pageWindow.fetch = guardedTurboFetch;
    }

    const xhrProto = pageWindow.XMLHttpRequest && pageWindow.XMLHttpRequest.prototype;
    if (xhrProto && !xhrProto.__sacTurboGuarded) {
      const nativeOpen = xhrProto.open;
      const nativeSend = xhrProto.send;
      if (typeof nativeOpen === 'function' && typeof nativeSend === 'function') {
        xhrProto.open = function guardedTurboXhrOpen(method, url) {
          this.__sacTurboBlocked = classifyTurboResourceUrl(url).blocked;
          if (this.__sacTurboBlocked) {
            return nativeOpen.call(this, method, 'about:blank');
          }
          return nativeOpen.apply(this, arguments);
        };
        xhrProto.send = function guardedTurboXhrSend() {
          if (this.__sacTurboBlocked) {
            try {
              this.abort();
            } catch (_error) {
              // Ignore XHR state edge cases.
            }
            return undefined;
          }
          return nativeSend.apply(this, arguments);
        };
        Object.defineProperty(xhrProto, '__sacTurboGuarded', { value: true });
      }
    }

    const nativeBeacon = pageWindow.navigator && pageWindow.navigator.sendBeacon;
    if (typeof nativeBeacon === 'function' && !nativeBeacon.__sacTurboGuarded) {
      function guardedTurboBeacon(url) {
        if (classifyTurboResourceUrl(url).blocked) {
          return false;
        }
        return nativeBeacon.apply(this, arguments);
      }
      Object.defineProperty(guardedTurboBeacon, '__sacTurboGuarded', { value: true });
      try {
        pageWindow.navigator.sendBeacon = guardedTurboBeacon;
      } catch (_error) {
        // Ignore read-only navigator implementations.
      }
    }
  }

  function installTurboEmbedObserver() {
    const NativeMutationObserver =
      pageWindow.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (!document.documentElement || typeof NativeMutationObserver !== 'function') return;

    const observer = new NativeMutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          queueTurboNode(mutation.target);
        } else {
          for (const node of mutation.addedNodes) queueTurboNode(node, true);
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href', 'style', 'class'] });
  }

  function installEmbeddedFramePopupGuard() {
    if (state.embeddedFrameGuardInstalled) return;
    state.embeddedFrameGuardInstalled = true;

    installTurboEmbedResourceGuards();
    installTurboEmbedObserver();
    const recover = () => cleanTurboEmbedAds(document.querySelectorAll('iframe,div,section,ins,[src],[href]'));
    recover();
    for (const delay of [100, 600, 2000, 5000]) pageWindow.setTimeout(recover, delay);

    const nativeOpen = pageWindow.open;
    if (typeof nativeOpen === 'function' && !nativeOpen.__sacEmbeddedGuarded) {
      function guardedEmbeddedOpen(url) {
        const decision = classifyEmbeddedFramePopup(url, getLocationHref());
        if (decision.blocked) return null;
        return nativeOpen.apply(this, arguments);
      }

      Object.defineProperty(guardedEmbeddedOpen, '__sacEmbeddedGuarded', { value: true });
      pageWindow.open = guardedEmbeddedOpen;
    }

    const location = pageWindow.location;
    if (location && !location.__sacEmbeddedGuarded) {
      for (const method of ['assign', 'replace']) {
        const native = location[method];
        if (typeof native !== 'function') continue;

        try {
          Object.defineProperty(location, method, {
            configurable: true,
            value(url) {
              const decision = classifyEmbeddedFramePopup(url, getLocationHref());
              if (decision.blocked) return undefined;
              return native.call(this, url);
            },
          });
        } catch (_error) {
          // Location methods are often non-configurable; click and window.open guards still cover popup paths.
        }
      }

      try {
        Object.defineProperty(location, '__sacEmbeddedGuarded', { value: true });
      } catch (_error) {
        // Ignore non-extensible Location objects.
      }
    }

    const anchorProto = pageWindow.HTMLAnchorElement && pageWindow.HTMLAnchorElement.prototype;
    if (anchorProto && !anchorProto.__sacEmbeddedGuarded && typeof anchorProto.click === 'function') {
      const nativeClick = anchorProto.click;
      anchorProto.click = function guardedEmbeddedAnchorClick() {
        const decision = classifyEmbeddedFramePopup(getElementNavigationTarget(this), getLocationHref());
        if (decision.blocked) return undefined;
        return nativeClick.apply(this, arguments);
      };
      Object.defineProperty(anchorProto, '__sacEmbeddedGuarded', { value: true });
    }
  }

  function findEventNavigationDecision(event) {
    for (const node of getEventPath(event)) {
      if (!node || node.nodeType !== 1) continue;
      if (hasBlockedHref(node) || isSafeRemovalCandidate(node)) {
        return { action: 'block', reason: 'blocked-target', target: node };
      }
      if (node.matches && node.matches('a[href], [data-href], [data-url]')) {
        const decision = classifyClickNavigation(getElementNavigationInfo(node), getLocationHref());
        if (decision.action !== 'allow') return { ...decision, target: node };
      }
    }
    return null;
  }

  function stopAdEvent(event, target) {
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    removeElement(target);
  }

  function isolateLinkEvent(event) {
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  }

  function installClickGuard() {
    if (state.clickGuardInstalled) return;
    state.clickGuardInstalled = true;

    const guard = (event) => {
      const decision = findEventNavigationDecision(event);
      if (!decision) return;
      if (decision.action === 'block') {
        stopAdEvent(event, decision.target);
        return;
      }
      if (decision.action === 'isolate') {
        isolateLinkEvent(event);
      }
    };

    for (const target of [pageWindow, document]) {
      for (const type of CLICK_EVENT_TYPES) {
        target.addEventListener(type, guard, true);
      }
    }
  }

  function installWindowOpenGuard() {
    const nativeOpen = pageWindow.open;
    if (typeof nativeOpen !== 'function' || nativeOpen.__sacGuarded) return;

    function guardedOpen(url) {
      const decision = classifyNavigationTarget(url, getLocationHref());
      if (decision.blocked) {
        return null;
      }
      return nativeOpen.apply(this, arguments);
    }

    Object.defineProperty(guardedOpen, '__sacGuarded', { value: true });
    pageWindow.open = guardedOpen;
  }

  function installLocationGuard() {
    const location = pageWindow.location;
    if (!location || location.__sacGuarded) return;

    for (const method of ['assign', 'replace']) {
      const native = location[method];
      if (typeof native !== 'function') continue;

      try {
        Object.defineProperty(location, method, {
          configurable: true,
          value(url) {
            const decision = classifyNavigationTarget(url, getLocationHref());
            if (decision.blocked) {
              return undefined;
            }
            return native.call(this, url);
          },
        });
      } catch (_error) {
        // Some browsers expose Location methods as non-configurable; click isolation still handles user clicks.
      }
    }

    try {
      Object.defineProperty(location, '__sacGuarded', { value: true });
    } catch (_error) {
      // Ignore non-extensible Location objects.
    }
  }

  function installAnchorClickGuard() {
    const proto = pageWindow.HTMLAnchorElement && pageWindow.HTMLAnchorElement.prototype;
    if (!proto || proto.__sacGuarded || typeof proto.click !== 'function') return;

    const nativeClick = proto.click;
    proto.click = function guardedAnchorClick() {
      const decision = classifyClickNavigation(getElementNavigationInfo(this), getLocationHref());
      if (decision.action === 'block') {
        removeElement(this);
        return undefined;
      }
      return nativeClick.apply(this, arguments);
    };

    Object.defineProperty(proto, '__sacGuarded', { value: true });
  }

  function hasBlockedCode(source) {
    const text = String(source || '').toLowerCase();
    return CONFIG.blockedHostSuffixes.some((host) => {
      const escapedHost = host.replace(/\./g, '\\.');
      const encodedHost = host.replace(/\./g, '\\x2e');
      return text.includes(host) || text.includes(escapedHost) || text.includes(encodedHost);
    });
  }

  function listenerToString(listener) {
    try {
      if (typeof listener === 'function') return Function.prototype.toString.call(listener);
      if (listener && typeof listener.handleEvent === 'function') return Function.prototype.toString.call(listener.handleEvent);
    } catch (_error) {
      return '';
    }
    return '';
  }

  function installEventListenerGuard() {
    const proto = pageWindow.EventTarget && pageWindow.EventTarget.prototype;
    if (!proto || proto.__sacGuarded) return;

    const nativeAddEventListener = proto.addEventListener;
    if (typeof nativeAddEventListener !== 'function') return;

    proto.addEventListener = function guardedAddEventListener(type, listener, options) {
      if (CLICK_EVENT_TYPES.has(String(type)) && hasBlockedCode(listenerToString(listener))) {
        return undefined;
      }
      return nativeAddEventListener.call(this, type, listener, options);
    };

    Object.defineProperty(proto, '__sacGuarded', { value: true });
  }

  function installStyles() {
    if (document.getElementById('sac-ad-cleaner-style')) return;
    const style = document.createElement('style');
    style.id = 'sac-ad-cleaner-style';
    style.textContent = getStyleText();
    (document.head || document.documentElement).appendChild(style);
  }

  function installObserver() {
    const NativeMutationObserver =
      pageWindow.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (state.observer || !document.documentElement || typeof NativeMutationObserver !== 'function') return;
    state.observer = new NativeMutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          state.pendingRoots.add(node);
        }
      }
      scheduleClean();
    });
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function initDomFeatures() {
    installStyles();
    installClickGuard();
    installObserver();
    cleanAds(document);
    pageWindow.setTimeout(() => cleanAds(document), CONFIG.storageCleanDelayMs);
  }

  if (isEmbeddedFramePage()) {
    installEmbeddedFramePopupGuard();
    return;
  }

  installWindowOpenGuard();
  installLocationGuard();
  installAnchorClickGuard();
  installEventListenerGuard();
  installClickGuard();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDomFeatures, { once: true });
  } else {
    initDomFeatures();
  }
})(typeof unsafeWindow !== 'undefined' ? unsafeWindow : typeof window !== 'undefined' ? window : globalThis);
