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
