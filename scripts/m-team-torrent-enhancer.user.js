// ==UserScript==
// @name         M-Team Torrent List Enhancer
// @namespace    https://github.com/kyangc/tampermonkey_scripts
// @version      0.2.2
// @description  Highlight new hot M-Team torrents, dim viewed rows, and send torrents to Personal Cloud qBittorrent with category selection.
// @author       kyangc
// @homepageURL  https://github.com/kyangc/tampermonkey_scripts
// @supportURL   https://github.com/kyangc/tampermonkey_scripts/issues
// @updateURL    https://raw.githubusercontent.com/kyangc/tampermonkey_scripts/main/scripts/m-team-torrent-enhancer.user.js
// @downloadURL  https://raw.githubusercontent.com/kyangc/tampermonkey_scripts/main/scripts/m-team-torrent-enhancer.user.js
// @match        https://kp.m-team.cc/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.xmlHttpRequest
// @grant        GM.registerMenuCommand
// @connect      actions.kyangc.net
// @connect      *
// ==/UserScript==

(function mTeamTorrentEnhancer(global) {
  'use strict';

  const CONFIG = {
    hotMinScore: 0.45,
    hotFullScoreDays: 2,
    hotCutoffDays: 30,
    hotSeederScale: 1500,
    hotLeecherScale: 200,
    hotCommentScale: 50,
    hotMinActivityScore: 0.4,
    hotWeights: {
      recency: 0.35,
      seeders: 0.25,
      leechers: 0.25,
      comments: 0.15,
    },
    maxCachedTorrents: 2000,
    maxViewedEntries: 4000,
    viewedStorageKey: 'm-team:torrent-enhancer:viewed:v1',
    prefsStorageKey: 'm-team:torrent-enhancer:prefs:v1',
    viewedOverlayAlpha: 0.18,
    defaultGatewayUrl: 'https://actions.kyangc.net',
    gatewayStorageKey: 'm-team:actions-gateway:config:v1',
    gatewayTimeoutMs: 30000,
  };

  const BT_CATEGORIES = Object.freeze([
    { id: 'av', label: 'AV', hint: '番号 · MDC 刮削' },
    { id: 'porn', label: '成人', hint: '非番号 · 自动整理' },
    { id: 'movie', label: '电影', hint: 'TMM 刮削' },
    { id: 'tv', label: '剧集', hint: 'TMM 刮削' },
    { id: 'other', label: '其他', hint: '仅下载做种，不入库' },
  ]);

  const MTEAM_CATEGORY_MAP = new Map([
    // AV (with/without code -> MDC)
    ['115', 'av'],
    ['120', 'av'],
    ['410', 'av'],
    ['424', 'av'],
    ['426', 'av'],
    ['429', 'av'],
    ['430', 'av'],
    ['431', 'av'],
    ['432', 'av'],
    ['437', 'av'],
    // Non-code adult (0Day, IV, H-ACG) -> porn
    ['436', 'porn'],
    ['440', 'porn'],
    ['445', 'porn'],
    ['425', 'porn'],
    ['433', 'porn'],
    ['446', 'porn'],
    ['411', 'porn'],
    ['412', 'porn'],
    ['413', 'porn'],
    // Movies -> movie
    ['100', 'movie'],
    ['401', 'movie'],
    ['419', 'movie'],
    ['420', 'movie'],
    ['421', 'movie'],
    ['439', 'movie'],
    // TV / Documentary / Anime -> tv
    ['105', 'tv'],
    ['402', 'tv'],
    ['403', 'tv'],
    ['435', 'tv'],
    ['438', 'tv'],
    ['444', 'tv'],
    ['404', 'tv'],
    ['449', 'tv'],
    ['405', 'tv'],
    ['453', 'tv'],
  ]);

  const DAY_MS = 24 * 60 * 60 * 1000;
  const pageWindow = global;
  const gmApi = typeof GM !== 'undefined' ? GM : null;

  const state = {
    enhanceScheduled: false,
    observer: null,
    torrentsById: new Map(),
    viewedStore: null,
    hideViewed: false,
    gatewayConfig: null,
    pushedById: new Map(),
    popover: null,
    activeAnchorBtn: null,
    modal: null,
    toastEl: null,
    toastTimer: null,
  };

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function round(value, places = 3) {
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
  }

  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value !== 'string') return 0;
    const parsed = Number(value.replace(/,/g, '').trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function parseTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;

    const text = value.trim();
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (match) {
      const [, year, month, day, hour, minute, second = '0'] = match;
      const date = new Date(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
      );
      const time = date.getTime();
      return Number.isFinite(time) ? time : null;
    }

    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function extractSearchItems(payload) {
    if (!payload || typeof payload !== 'object') return [];
    const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
    const items = data.data || data.list || data.records || data.torrents;
    if (!Array.isArray(items)) return [];
    return items.filter((item) => item && item.id != null);
  }

  function extractDetailItem(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const item = payload.data && typeof payload.data === 'object' ? payload.data : payload;
    if (!item || item.id == null) return null;
    return item;
  }

  function extractTorrentCategoryId(torrent) {
    if (!torrent || typeof torrent !== 'object') return '';
    const raw = torrent.category && typeof torrent.category === 'object' ? torrent.category.id : torrent.category;
    return raw == null ? '' : String(raw).trim();
  }

  function isBrowsePage(pathname = pageWindow.location?.pathname) {
    return /^\/browse(?:\/|$)/.test(pathname);
  }

  function suggestBtCategory({ categoryId, pathname } = {}) {
    const cat = categoryId == null ? '' : String(categoryId).trim();
    if (cat && MTEAM_CATEGORY_MAP.has(cat)) {
      return MTEAM_CATEGORY_MAP.get(cat);
    }
    const path = String(pathname || '');
    if (path.startsWith('/browse/movie')) return 'movie';
    if (path.startsWith('/browse/tvshow')) return 'tv';
    if (path.startsWith('/browse/adult')) return 'av';
    return 'other';
  }

  function normalizeGatewayBaseUrl(url) {
    const trimmed = String(url ?? '').trim() || CONFIG.defaultGatewayUrl;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Gateway URL must use http:// or https://');
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }

  function buildMteamDownloadRequest({ baseUrl, token, torrentId, category, paused = false }) {
    const normalizedBase = normalizeGatewayBaseUrl(baseUrl);
    const trimmedToken = String(token || '').trim();
    if (!trimmedToken) {
      throw new Error('Missing gateway Bearer token');
    }
    const id = String(torrentId || '').trim();
    if (!/^\d{1,12}$/.test(id)) {
      throw new Error('Invalid torrent id');
    }
    const cat = String(category || '').trim();
    if (!BT_CATEGORIES.some((entry) => entry.id === cat)) {
      throw new Error(`Unsupported category: ${cat}`);
    }
    return {
      url: `${normalizedBase}/v1/actions/mteam.download`,
      headers: {
        Authorization: `Bearer ${trimmedToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        torrent_id: id,
        category: cat,
        paused: Boolean(paused),
      }),
    };
  }

  function parseGatewayResponse(status, responseText) {
    let data = null;
    try {
      data = JSON.parse(String(responseText || ''));
    } catch (_error) {
      data = null;
    }
    if (status >= 200 && status < 300 && data && data.ok) {
      const label = data.torrent_name || data.filename || `#${data.torrent_id || ''}`;
      return {
        ok: true,
        status,
        data,
        message: `已推送到 BT [${data.category}]: ${label}`,
      };
    }
    const fallback = status === 401 ? 'Token 无效或已过期，请重新配置网关' : `推送失败 (HTTP ${status || 'network'})`;
    return {
      ok: false,
      status,
      data,
      message: (data && (data.message || data.error)) || fallback,
    };
  }

  function computeHotnessScore(torrent, now = Date.now()) {
    const status = (torrent && torrent.status) || {};
    const createdAt = parseTimestamp(
      torrent && (torrent.createdDate || torrent.createdAt || torrent.addedDate || status.createdDate),
    );

    if (!createdAt) {
      return {
        activityScore: 0,
        ageDays: null,
        alpha: 0,
        comments: 0,
        completed: 0,
        leechers: 0,
        minActivityScore: CONFIG.hotMinActivityScore,
        passesActivityGate: false,
        score: 0,
        seeders: 0,
      };
    }

    const ageDays = Math.max(0, (now - createdAt) / DAY_MS);
    const seeders = toNumber(status.seeders ?? torrent.seeders);
    const leechers = toNumber(status.leechers ?? torrent.leechers);
    const completed = toNumber(status.timesCompleted ?? torrent.timesCompleted ?? torrent.completed);
    const comments = toNumber(status.comments ?? torrent.comments);

    const isInsideNewHotWindow = ageDays <= CONFIG.hotCutoffDays;
    const recencyScore =
      !isInsideNewHotWindow
        ? 0
        : ageDays <= CONFIG.hotFullScoreDays
          ? 1
          : 1 - (ageDays - CONFIG.hotFullScoreDays) / (CONFIG.hotCutoffDays - CONFIG.hotFullScoreDays);
    const seederScore = clamp(Math.log1p(seeders) / Math.log1p(CONFIG.hotSeederScale), 0, 1);
    const leecherScore = clamp(Math.log1p(leechers) / Math.log1p(CONFIG.hotLeecherScale), 0, 1);
    const commentScore = clamp(Math.log1p(comments) / Math.log1p(CONFIG.hotCommentScale), 0, 1);
    const { hotWeights: weights } = CONFIG;
    const activityWeightTotal = weights.seeders + weights.leechers + weights.comments;
    const activityScore = clamp(
      activityWeightTotal > 0
        ? (seederScore * weights.seeders + leecherScore * weights.leechers + commentScore * weights.comments) /
            activityWeightTotal
        : 0,
      0,
      1,
    );
    const passesActivityGate = activityScore >= CONFIG.hotMinActivityScore;
    const weightedScore = clamp(
      recencyScore * weights.recency +
        seederScore * weights.seeders +
        leecherScore * weights.leechers +
        commentScore * weights.comments,
      0,
      1,
    );
    const score = isInsideNewHotWindow && passesActivityGate ? weightedScore : 0;
    const alpha = score < CONFIG.hotMinScore ? 0 : clamp(0.1 + score * 0.38, 0.14, 0.48);

    return {
      activityScore: round(activityScore),
      ageDays: round(ageDays, 2),
      alpha: round(alpha),
      comments,
      completed,
      leechers,
      minActivityScore: CONFIG.hotMinActivityScore,
      passesActivityGate,
      scores: {
        comments: round(commentScore),
        leechers: round(leecherScore),
        recency: round(recencyScore),
        seeders: round(seederScore),
      },
      score: round(score),
      seeders,
      weights: { ...weights },
    };
  }

  function computeRowVisualState(torrent, viewed = false, now = Date.now()) {
    const hotness = computeHotnessScore(torrent, now);
    const hotAlpha = hotness.alpha;
    const hotBorderAlpha = hotAlpha ? Math.min(hotAlpha + 0.24, 0.76) : 0;

    return {
      hot: hotAlpha > 0,
      hotness,
      renderInlineBadge: false,
      viewed: Boolean(viewed),
      cssVars: {
        '--mte-hot-alpha': hotAlpha.toFixed(3),
        '--mte-hot-border-alpha': hotBorderAlpha.toFixed(3),
        '--mte-viewed-alpha': viewed ? String(CONFIG.viewedOverlayAlpha) : '0',
      },
    };
  }

  function getTorrentIdFromUrl(href) {
    if (!href) return null;
    try {
      const url = new URL(String(href), 'https://kp.m-team.cc');
      const match = url.pathname.match(/^\/detail\/(\d+)/);
      return match ? match[1] : null;
    } catch (_error) {
      const match = String(href).match(/\/detail\/(\d+)/);
      return match ? match[1] : null;
    }
  }

  function normalizeViewedStore(store) {
    if (!store || typeof store !== 'object') return {};
    const normalized = {};
    for (const [id, timestamp] of Object.entries(store)) {
      const time = Number(timestamp);
      if (/^\d+$/.test(id) && Number.isFinite(time)) normalized[id] = time;
    }
    return normalized;
  }

  function pruneViewedStore(store, options = {}) {
    const maxEntries = options.maxEntries ?? CONFIG.maxViewedEntries;
    const entries = Object.entries(normalizeViewedStore(store)).sort((a, b) => b[1] - a[1]);
    return Object.fromEntries(entries.slice(0, maxEntries));
  }

  function markViewedInStore(store, id, timestamp = Date.now(), options = {}) {
    if (!id) return pruneViewedStore(store, options);
    const next = normalizeViewedStore(store);
    next[String(id)] = Number(timestamp) || Date.now();
    return pruneViewedStore(next, options);
  }

  function unmarkViewedInStore(store, id, options = {}) {
    const next = normalizeViewedStore(store);
    delete next[String(id)];
    return pruneViewedStore(next, options);
  }

  function toggleViewedInStore(store, id, timestamp = Date.now(), options = {}) {
    return isViewedInStore(store, id)
      ? unmarkViewedInStore(store, id, options)
      : markViewedInStore(store, id, timestamp, options);
  }

  function isViewedInStore(store, id) {
    if (!id || !store || typeof store !== 'object') return false;
    return Object.prototype.hasOwnProperty.call(store, String(id));
  }

  function getRouteUpdate(url) {
    return {
      shouldRefreshRows: true,
      viewedId: getTorrentIdFromUrl(url),
    };
  }

  function getStyleText() {
    return `
      tr.mte-row {
        --mte-hot-alpha: 0;
        --mte-hot-border-alpha: 0;
        --mte-viewed-alpha: 0;
      }

      tr.mte-row > td {
        background:
          linear-gradient(rgba(82, 87, 101, var(--mte-viewed-alpha)), rgba(82, 87, 101, var(--mte-viewed-alpha))),
          linear-gradient(rgba(255, 64, 48, var(--mte-hot-alpha)), rgba(255, 64, 48, var(--mte-hot-alpha))) !important;
        background-clip: padding-box;
      }

      tr.mte-hot-row > td:first-child {
        box-shadow: inset 5px 0 0 rgba(220, 25, 25, var(--mte-hot-border-alpha));
      }

      tr.mte-viewed-row a[href*="/detail/"] {
        opacity: 0.78;
      }

      html.mte-hide-viewed tr.mte-viewed-row {
        display: none !important;
      }

      #mte-hide-viewed-toggle {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9998;
        padding: 7px 14px;
        color-scheme: light dark;
        color: var(--mt-text-base, CanvasText);
        background: var(--bg-1, Canvas);
        border: 1px solid var(--mt-line-color, rgba(128, 128, 128, 0.4));
        border-radius: 999px;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
        font-size: 13px;
        line-height: 1.4;
        cursor: pointer;
      }

      #mte-hide-viewed-toggle:hover,
      #mte-hide-viewed-toggle[aria-pressed="true"] {
        border-color: #1677ff;
      }

      td.mte-ops-cell {
        white-space: nowrap !important;
      }

      .mte-bt-dl-anchor {
        margin-right: 0 !important;
      }

      .mte-bt-btn {
        appearance: none !important;
        -webkit-appearance: none !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 6px;
        flex-shrink: 0 !important;
        white-space: nowrap !important;
        vertical-align: middle;
        font-family: inherit !important;
        line-height: 1 !important;
        box-sizing: border-box !important;
        outline: none !important;
        cursor: pointer !important;
        transition: color 0.15s ease, background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, transform 0.12s ease;
      }

      .mte-bt-btn .mte-bt-label {
        white-space: nowrap !important;
      }

      .mte-bt-detail-space,
      .ant-space:has(.mte-bt-detail-item) {
        flex-wrap: wrap !important;
        row-gap: 8px !important;
      }

      .mte-bt-detail-item {
        flex-shrink: 0 !important;
      }

      .mte-bt-btn .mte-bt-icon-holder {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
      }

      .mte-bt-btn:focus-visible {
        box-shadow: 0 0 0 2px rgba(246, 202, 96, 0.45) !important;
      }

      .mte-bt-btn-row {
        width: 24px !important;
        min-width: 24px !important;
        height: 24px !important;
        padding: 0 !important;
        margin: 0 0 0 2px !important;
        border: 1px solid transparent !important;
        border-radius: 4px !important;
        background: transparent !important;
        box-shadow: none !important;
        color: var(--mt-icon-color, #cbb89c) !important;
      }

      .mte-bt-btn-row:hover {
        background: var(--highlight-bg, rgba(246, 202, 96, 0.18)) !important;
        color: var(--mt-text-base, #000) !important;
      }

      .mte-bt-btn-detail {
        width: auto !important;
        height: 32px !important;
        padding: 0 14px !important;
        flex-shrink: 0 !important;
        white-space: nowrap !important;
        border-radius: 6px !important;
        border: 1px solid var(--mt-line-color, #e8e1d7) !important;
        background: var(--bg-1, #fcf9f6) !important;
        color: var(--mt-text-base, #000) !important;
        font-size: 14px !important;
        font-weight: 600 !important;
        box-shadow: 0 2px 0 rgba(0, 0, 0, 0.02) !important;
      }

      .mte-bt-btn-detail:hover {
        border-color: #e6b84c !important;
        background: rgba(246, 202, 96, 0.2) !important;
        color: var(--mt-text-base, #000) !important;
      }

      .mte-bt-btn-detail:active {
        transform: translateY(0.5px);
      }

      .mte-bt-btn[data-mte-state="loading"] {
        opacity: 0.68;
        pointer-events: none;
      }

      .mte-bt-btn[data-mte-state="success"] {
        color: #15803d !important;
      }

      .mte-bt-btn-detail[data-mte-state="success"] {
        border-color: rgba(21, 128, 61, 0.45) !important;
        background: rgba(22, 163, 74, 0.08) !important;
      }

      .mte-bt-btn[data-mte-state="error"] {
        color: #dc2626 !important;
      }

      .mte-bt-btn-detail[data-mte-state="error"] {
        border-color: rgba(220, 38, 38, 0.45) !important;
        background: rgba(220, 38, 38, 0.08) !important;
      }

      .mte-bt-spin {
        animation: mteSpin 0.9s linear infinite;
      }

      @keyframes mteSpin {
        to { transform: rotate(360deg); }
      }

      .mte-bt-popover {
        position: fixed;
        z-index: 99999;
        width: 228px;
        color-scheme: light dark;
        background: var(--bg-1, #fcf9f6);
        color: var(--mt-text-base, #111827);
        border: 1px solid var(--mt-line-color, #e8e1d7);
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
        padding: 6px;
        font-size: 13px;
        line-height: 1.4;
      }

      .mte-bt-popover-header {
        padding: 5px 8px 7px;
        font-size: 12px;
        font-weight: 600;
        opacity: 0.72;
        border-bottom: 1px solid var(--mt-line-color, #e8e1d7);
        margin-bottom: 4px;
      }

      .mte-bt-cat-item {
        appearance: none;
        -webkit-appearance: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        padding: 7px 8px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        text-align: left;
        font-family: inherit;
        font-size: 13px;
        transition: background-color 0.12s ease;
      }

      .mte-bt-cat-item:hover {
        background: var(--highlight-bg, rgba(246, 202, 96, 0.22));
      }

      .mte-bt-cat-main {
        display: flex;
        flex-direction: column;
        gap: 1px;
      }

      .mte-bt-cat-title {
        font-weight: 600;
      }

      .mte-bt-cat-hint {
        font-size: 11px;
        opacity: 0.65;
      }

      .mte-bt-cat-badge {
        font-size: 11px;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(246, 202, 96, 0.34);
        border: 1px solid rgba(230, 184, 76, 0.48);
        color: #8a5600;
        font-weight: 600;
      }

      .mte-bt-popover-footer {
        margin-top: 4px;
        padding-top: 4px;
        border-top: 1px solid var(--mt-line-color, #e8e1d7);
      }

      .mte-bt-cfg-btn {
        appearance: none;
        -webkit-appearance: none;
        width: 100%;
        padding: 6px 8px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        opacity: 0.72;
        font-family: inherit;
        font-size: 12px;
        cursor: pointer;
        text-align: left;
      }

      .mte-bt-cfg-btn:hover {
        opacity: 1;
        background: var(--highlight-bg, rgba(246, 202, 96, 0.18));
      }

      .mte-bt-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 100000;
        background: rgba(0, 0, 0, 0.48);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }

      .mte-bt-modal {
        width: 100%;
        max-width: 420px;
        color-scheme: light dark;
        background: var(--bg-1, #fcf9f6);
        color: var(--mt-text-base, #111827);
        border: 1px solid var(--mt-line-color, #e8e1d7);
        border-radius: 12px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.28);
        padding: 18px;
        font-size: 13px;
      }

      .mte-bt-modal h3 {
        margin: 0 0 8px;
        font-size: 15px;
      }

      .mte-bt-modal p {
        margin: 0 0 14px;
        opacity: 0.75;
        font-size: 12px;
      }

      .mte-bt-field {
        margin-bottom: 12px;
      }

      .mte-bt-field label {
        display: block;
        margin-bottom: 5px;
        font-weight: 600;
        font-size: 12px;
      }

      .mte-bt-field input {
        width: 100%;
        box-sizing: border-box;
        padding: 8px 10px;
        border-radius: 6px;
        border: 1px solid var(--mt-line-color, #e8e1d7);
        background: var(--highlight-bg, #f9f5f1);
        color: inherit;
        font-family: inherit;
        font-size: 13px;
        outline: none;
      }

      .mte-bt-field input:focus {
        border-color: #e6b84c;
        box-shadow: 0 0 0 2px rgba(246, 202, 96, 0.3);
      }

      .mte-bt-modal-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 14px;
      }

      .mte-bt-modal-btn {
        appearance: none;
        -webkit-appearance: none;
        padding: 6px 14px;
        border-radius: 6px;
        border: 1px solid var(--mt-line-color, #e8e1d7);
        background: var(--bg-1, #fcf9f6);
        color: inherit;
        cursor: pointer;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
      }

      .mte-bt-modal-btn:hover {
        background: var(--highlight-bg, rgba(0, 0, 0, 0.04));
      }

      .mte-bt-modal-btn.primary {
        background: #f6ca60;
        border-color: #f6ca60;
        color: #000;
        font-weight: 600;
      }

      .mte-bt-modal-btn.primary:hover {
        background: #eab949;
        border-color: #eab949;
      }

      .mte-bt-toast {
        position: fixed;
        right: 20px;
        bottom: 66px;
        z-index: 100001;
        max-width: 380px;
        padding: 10px 14px;
        border-radius: 8px;
        color-scheme: light dark;
        background: var(--bg-1, #fcf9f6);
        color: var(--mt-text-base, #111827);
        border: 1px solid var(--mt-line-color, #e8e1d7);
        border-left-width: 4px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18);
        font-size: 13px;
        line-height: 1.4;
        word-break: break-word;
      }

      .mte-bt-toast.ok {
        border-left-color: #16a34a;
      }

      .mte-bt-toast.err {
        border-left-color: #dc2626;
      }
    `;
  }

  const core = {
    BT_CATEGORIES,
    buildMteamDownloadRequest,
    computeHotnessScore,
    computeRowVisualState,
    extractDetailItem,
    extractSearchItems,
    extractTorrentCategoryId,
    getRouteUpdate,
    getStyleText,
    getTorrentIdFromUrl,
    isBrowsePage,
    isViewedInStore,
    markViewedInStore,
    normalizeGatewayBaseUrl,
    parseGatewayResponse,
    parseTimestamp,
    pruneViewedStore,
    suggestBtCategory,
    toggleViewedInStore,
    unmarkViewedInStore,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
  }

  if (!global || !global.document) return;

  const document = pageWindow.document;

  function createBtIconSvg(kind = 'send') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (kind === 'loading') {
      svg.classList.add('mte-bt-spin');
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', '12');
      circle.setAttribute('cy', '12');
      circle.setAttribute('r', '8.5');
      circle.setAttribute('stroke-dasharray', '38');
      circle.setAttribute('stroke-dashoffset', '12');
      svg.appendChild(circle);
      return svg;
    }

    if (kind === 'success') {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M20 6L9 17l-5-5');
      svg.appendChild(path);
      return svg;
    }

    if (kind === 'error') {
      const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p1.setAttribute('d', 'M18 6L6 18M6 6l12 12');
      svg.appendChild(p1);
      return svg;
    }

    const cloud = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    cloud.setAttribute('d', 'M7 16.5a4 4 0 0 1-.8-7.92A5.5 5.5 0 0 1 16.9 7.2a3.75 3.75 0 0 1 .6 7.3');
    const shaft = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    shaft.setAttribute('d', 'M12 11.5v8m0-8-2.75 2.75M12 11.5l2.75 2.75');
    svg.append(cloud, shaft);
    return svg;
  }

  function isSearchApiUrl(url) {
    if (!url) return false;
    try {
      return new URL(String(url), pageWindow.location.href).pathname.endsWith('/api/torrent/search');
    } catch (_error) {
      return String(url).includes('/api/torrent/search');
    }
  }

  function isDetailApiUrl(url) {
    if (!url) return false;
    try {
      return new URL(String(url), pageWindow.location.href).pathname.endsWith('/api/torrent/detail');
    } catch (_error) {
      return String(url).includes('/api/torrent/detail');
    }
  }

  function getViewedStore() {
    if (state.viewedStore) return state.viewedStore;
    try {
      state.viewedStore = normalizeViewedStore(
        JSON.parse(pageWindow.localStorage.getItem(CONFIG.viewedStorageKey) || '{}'),
      );
    } catch (_error) {
      state.viewedStore = {};
    }
    return state.viewedStore;
  }

  function saveViewedStore(store) {
    state.viewedStore = store;
    try {
      pageWindow.localStorage.setItem(CONFIG.viewedStorageKey, JSON.stringify(state.viewedStore));
    } catch (_error) {
      // Ignore storage quota or private-mode failures.
    }
    scheduleEnhance();
  }

  function markViewed(id) {
    if (!id) return;
    saveViewedStore(markViewedInStore(getViewedStore(), id));
  }

  function unmarkViewed(id) {
    if (!id) return;
    saveViewedStore(unmarkViewedInStore(getViewedStore(), id));
  }

  function toggleViewed(id) {
    if (isViewedInStore(getViewedStore(), id)) unmarkViewed(id);
    else markViewed(id);
  }

  function readHideViewed() {
    try {
      return JSON.parse(pageWindow.localStorage.getItem(CONFIG.prefsStorageKey))?.hideViewed === true;
    } catch (_error) {
      return false;
    }
  }

  function updateHideViewedToggle(browsing, viewedCount) {
    let button = document.getElementById('mte-hide-viewed-toggle');
    document.documentElement.classList.toggle('mte-hide-viewed', browsing && state.hideViewed);
    if (!browsing) {
      button?.remove();
      return;
    }
    if (!document.body) return;
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.id = 'mte-hide-viewed-toggle';
      button.addEventListener('click', () => {
        state.hideViewed = !state.hideViewed;
        try {
          pageWindow.localStorage.setItem(CONFIG.prefsStorageKey, JSON.stringify({ hideViewed: state.hideViewed }));
        } catch (_error) {
          // Keep the preference in memory when storage is unavailable.
        }
        scheduleEnhance();
      });
      document.body.appendChild(button);
    }
    button.setAttribute('aria-pressed', String(state.hideViewed));
    const label = `${state.hideViewed ? '显示已看' : '隐藏已看'} (${viewedCount})`;
    if (button.textContent !== label) button.textContent = label;
  }

  function purgeLegacyGatewayConfig() {
    try {
      pageWindow.localStorage.removeItem(CONFIG.gatewayStorageKey);
    } catch (_error) {
      // Page storage may be disabled.
    }
  }

  async function loadGatewayConfig() {
    purgeLegacyGatewayConfig();
    if (state.gatewayConfig) return state.gatewayConfig;
    let raw = null;
    if (gmApi && typeof gmApi.getValue === 'function') {
      try {
        raw = await gmApi.getValue(CONFIG.gatewayStorageKey, null);
      } catch (_error) {
        raw = null;
      }
    }
    let parsed = {};
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch (_error) {
        parsed = {};
      }
    } else if (raw && typeof raw === 'object') {
      parsed = raw;
    }
    let baseUrl = CONFIG.defaultGatewayUrl;
    try {
      baseUrl = normalizeGatewayBaseUrl(parsed.baseUrl);
    } catch (_error) {
      baseUrl = CONFIG.defaultGatewayUrl;
    }
    state.gatewayConfig = {
      baseUrl,
      token: String(parsed.token || '').trim(),
    };
    return state.gatewayConfig;
  }

  async function saveGatewayConfig({ baseUrl, token }) {
    purgeLegacyGatewayConfig();
    if (typeof gmApi?.setValue !== 'function') throw new Error('扩展存储不可用，无法保存网关配置');
    const normalized = {
      baseUrl: normalizeGatewayBaseUrl(baseUrl),
      token: String(token || '').trim(),
    };
    await gmApi.setValue(CONFIG.gatewayStorageKey, JSON.stringify(normalized));
    state.gatewayConfig = normalized;
    return normalized;
  }

  function showToast(message, variant = 'ok') {
    if (!document.body) return;
    if (!state.toastEl) {
      state.toastEl = document.createElement('div');
      document.body.appendChild(state.toastEl);
    }
    state.toastEl.className = `mte-bt-toast ${variant}`;
    state.toastEl.textContent = message;
    if (state.toastTimer) pageWindow.clearTimeout(state.toastTimer);
    state.toastTimer = pageWindow.setTimeout(() => {
      if (state.toastEl && state.toastEl.parentNode) {
        state.toastEl.remove();
      }
      state.toastEl = null;
      state.toastTimer = null;
    }, 4500);
  }

  function gmRequest(options) {
    if (gmApi && typeof gmApi.xmlHttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        gmApi.xmlHttpRequest({
          ...options,
          onload: (resp) => resolve({ status: resp.status, responseText: resp.responseText }),
          onerror: () => reject(new Error('网络请求失败，请检查 gateway 地址与 @connect 权限')),
          ontimeout: () => reject(new Error('请求 Personal Cloud 网关超时')),
        });
      });
    }
    throw new Error('GM.xmlHttpRequest 不可用，无法推送 BT');
  }

  function closePopover() {
    if (state.popover && state.popover.parentNode) {
      state.popover.remove();
    }
    state.popover = null;
    state.activeAnchorBtn = null;
  }

  function setButtonVisualState(button, btState, textOverride = null) {
    if (!button) return;
    button.dataset.mteState = btState;
    const iconHolder = button.querySelector('.mte-bt-icon-holder');
    if (iconHolder) {
      iconHolder.replaceChildren(createBtIconSvg(btState));
    }
    const labelHolder = button.querySelector('.mte-bt-label');
    if (labelHolder) {
      if (textOverride) {
        labelHolder.textContent = textOverride;
      } else if (btState === 'loading') {
        labelHolder.textContent = '推送中…';
      } else if (btState === 'success') {
        labelHolder.textContent = '已发 BT';
      } else if (btState === 'error') {
        labelHolder.textContent = '推送失败';
      } else {
        labelHolder.textContent = '发到 BT';
      }
    }
  }

  function syncButtonsForTorrent(id, btState, message = '') {
    for (const btn of document.querySelectorAll(`.mte-bt-btn[data-mte-torrent-id="${id}"]`)) {
      setButtonVisualState(btn, btState);
      if (message) btn.title = message;
    }
  }

  function openConfigModal(onSaved = null) {
    closePopover();
    if (state.modal && state.modal.parentNode) {
      state.modal.remove();
    }

    loadGatewayConfig().then((cfg) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'mte-bt-modal-backdrop';

      const modal = document.createElement('div');
      modal.className = 'mte-bt-modal';

      const heading = document.createElement('h3');
      heading.textContent = '配置 Personal Cloud BT 网关';
      const desc = document.createElement('p');
      desc.textContent = '配置保存在当前浏览器扩展本地存储，不会写入公开脚本或网页 Cookie。';

      const urlField = document.createElement('div');
      urlField.className = 'mte-bt-field';
      const urlLabel = document.createElement('label');
      urlLabel.textContent = '网关地址';
      const urlInput = document.createElement('input');
      urlInput.type = 'url';
      urlInput.value = cfg.baseUrl || CONFIG.defaultGatewayUrl;
      urlInput.placeholder = CONFIG.defaultGatewayUrl;
      urlField.append(urlLabel, urlInput);

      const tokField = document.createElement('div');
      tokField.className = 'mte-bt-field';
      const tokLabel = document.createElement('label');
      tokLabel.textContent = 'Bearer Token（tampermonkey-mteam）';
      const tokInput = document.createElement('input');
      tokInput.type = 'password';
      tokInput.value = '';
      tokInput.placeholder = cfg.token
        ? '已配置 Token（留空保持不变，输入新值可替换）'
        : '粘贴 actions-gateway 生成的 Bearer Token';
      tokField.append(tokLabel, tokInput);

      const actions = document.createElement('div');
      actions.className = 'mte-bt-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'mte-bt-modal-btn';
      cancelBtn.textContent = '取消';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'mte-bt-modal-btn primary';
      saveBtn.textContent = '保存';
      actions.append(cancelBtn, saveBtn);

      const closeModal = () => {
        backdrop.remove();
        if (state.modal === backdrop) state.modal = null;
      };

      cancelBtn.addEventListener('click', closeModal);
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) closeModal();
      });
      saveBtn.addEventListener('click', async (event) => {
        if (!event.isTrusted) return;
        const tokenVal = tokInput.value.trim() || cfg.token;
        if (!tokenVal) {
          showToast('请填写 Bearer Token', 'err');
          tokInput.focus();
          return;
        }
        try {
          const saved = await saveGatewayConfig({ baseUrl: urlInput.value, token: tokenVal });
          closeModal();
          showToast('网关配置已保存', 'ok');
          if (typeof onSaved === 'function') onSaved(saved);
        } catch (err) {
          showToast(err.message || '网关地址格式无效', 'err');
        }
      });

      modal.append(heading, desc, urlField, tokField, actions);
      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      state.modal = backdrop;
      tokInput.focus();
    });
  }

  async function pushTorrentToBt(torrentId, category) {
    const cfg = await loadGatewayConfig();
    if (state.pushedById.get(String(torrentId))?.status === 'loading') return;
    if (!cfg.token) {
      openConfigModal(() => {
        pushTorrentToBt(torrentId, category);
      });
      return;
    }

    state.pushedById.set(torrentId, { status: 'loading', category });
    syncButtonsForTorrent(torrentId, 'loading', `正在推送到 [${category}]…`);

    try {
      const req = buildMteamDownloadRequest({
        baseUrl: cfg.baseUrl,
        token: cfg.token,
        torrentId,
        category,
      });
      const resp = await gmRequest({
        method: 'POST',
        url: req.url,
        headers: req.headers,
        data: req.body,
        timeout: CONFIG.gatewayTimeoutMs,
      });
      const parsed = parseGatewayResponse(resp.status, resp.responseText);
      if (parsed.ok) {
        state.pushedById.set(torrentId, { status: 'success', category, message: parsed.message });
        syncButtonsForTorrent(torrentId, 'success', parsed.message);
        showToast(parsed.message, 'ok');
        return;
      }
      state.pushedById.set(torrentId, { status: 'error', category, message: parsed.message });
      syncButtonsForTorrent(torrentId, 'error', parsed.message);
      showToast(parsed.message, 'err');
      if (parsed.status === 401) {
        openConfigModal();
      }
    } catch (err) {
      const msg = err?.message || '推送 BT 失败';
      state.pushedById.set(torrentId, { status: 'error', category, message: msg });
      syncButtonsForTorrent(torrentId, 'error', msg);
      showToast(msg, 'err');
    }
  }

  function openCategoryPopover(anchorBtn, torrentId) {
    if (state.popover && state.activeAnchorBtn === anchorBtn) {
      closePopover();
      return;
    }
    closePopover();

    const torrent = state.torrentsById.get(String(torrentId));
    const recommended = suggestBtCategory({
      categoryId: extractTorrentCategoryId(torrent),
      pathname: pageWindow.location.pathname,
    });

    const pop = document.createElement('div');
    pop.className = 'mte-bt-popover';

    const header = document.createElement('div');
    header.className = 'mte-bt-popover-header';
    header.textContent = '选择 qBittorrent 分类';
    pop.appendChild(header);

    for (const cat of BT_CATEGORIES) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'mte-bt-cat-item';
      item.dataset.mteCat = cat.id;

      const main = document.createElement('div');
      main.className = 'mte-bt-cat-main';
      const title = document.createElement('span');
      title.className = 'mte-bt-cat-title';
      title.textContent = `${cat.label} (${cat.id})`;
      const hint = document.createElement('span');
      hint.className = 'mte-bt-cat-hint';
      hint.textContent = cat.hint;
      main.append(title, hint);
      item.appendChild(main);

      if (cat.id === recommended) {
        const badge = document.createElement('span');
        badge.className = 'mte-bt-cat-badge';
        badge.textContent = '推荐';
        item.appendChild(badge);
      }

      item.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        event.preventDefault();
        event.stopPropagation();
        closePopover();
        pushTorrentToBt(torrentId, cat.id);
      });
      pop.appendChild(item);
    }

    const footer = document.createElement('div');
    footer.className = 'mte-bt-popover-footer';
    const cfgBtn = document.createElement('button');
    cfgBtn.type = 'button';
    cfgBtn.className = 'mte-bt-cfg-btn';
    cfgBtn.textContent = '⚙ 配置网关 / Token';
    cfgBtn.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      openConfigModal();
    });
    footer.appendChild(cfgBtn);
    pop.appendChild(footer);

    document.body.appendChild(pop);
    const rect = anchorBtn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = clamp(rect.right - popRect.width, 8, Math.max(8, pageWindow.innerWidth - popRect.width - 8));
    const preferTop = rect.bottom + 6 + popRect.height <= pageWindow.innerHeight - 8 ? rect.bottom + 6 : rect.top - popRect.height - 6;
    const top = clamp(preferTop, 8, Math.max(8, pageWindow.innerHeight - popRect.height - 8));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    state.popover = pop;
    state.activeAnchorBtn = anchorBtn;
  }

  function createBtButton(torrentId, variant = 'row') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.mteTorrentId = String(torrentId);
    const saved = state.pushedById.get(String(torrentId));
    const initialState = saved ? saved.status : 'idle';

    const iconHolder = document.createElement('span');
    iconHolder.className = 'ant-btn-icon mte-bt-icon-holder';
    iconHolder.appendChild(createBtIconSvg(initialState));

    if (variant === 'detail') {
      btn.className = 'ant-btn ant-btn-default ant-btn-color-default ant-btn-variant-outlined mte-bt-btn mte-bt-btn-detail';
      const label = document.createElement('span');
      label.className = 'mte-bt-label';
      btn.append(iconHolder, label);
    } else {
      btn.className = 'ant-btn ant-btn-text ant-btn-color-default ant-btn-variant-text ant-btn-sm ant-btn-icon-only mte-bt-btn mte-bt-btn-row';
      btn.appendChild(iconHolder);
    }

    setButtonVisualState(btn, initialState);
    btn.title = (saved && saved.message) || '发送到 Personal Cloud BT（点击选分类）';

    btn.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      openCategoryPopover(btn, String(torrentId));
    });
    return btn;
  }

  function cacheTorrent(item) {
    const id = String(item.id);
    const cache = state.torrentsById;
    cache.delete(id);
    cache.set(id, item);
    if (cache.size > CONFIG.maxCachedTorrents) cache.delete(cache.keys().next().value);
  }

  function handleSearchPayload(payload) {
    const items = extractSearchItems(payload);
    if (!items.length) return;

    for (const item of items) cacheTorrent(item);
    scheduleEnhance();
  }

  function handleDetailPayload(payload) {
    const item = extractDetailItem(payload);
    if (!item) return;
    cacheTorrent(item);
    scheduleEnhance();
  }

  function handleTorrentApiPayload(url, payload) {
    if (isSearchApiUrl(url)) {
      handleSearchPayload(payload);
    } else if (isDetailApiUrl(url)) {
      handleDetailPayload(payload);
    }
  }

  function installFetchHook() {
    const nativeFetch = pageWindow.fetch;
    if (typeof nativeFetch !== 'function' || nativeFetch.__mteEnhanced) return;

    function enhancedFetch(input, init) {
      const requestUrl = typeof input === 'string' ? input : input && input.url;
      return nativeFetch.call(this, input, init).then((response) => {
        const responseUrl = response && response.url ? response.url : requestUrl;
        if (response && (isSearchApiUrl(responseUrl) || isDetailApiUrl(responseUrl))) {
          response
            .clone()
            .json()
            .then((payload) => handleTorrentApiPayload(responseUrl, payload))
            .catch(() => {});
        }
        return response;
      });
    }

    Object.defineProperty(enhancedFetch, '__mteEnhanced', { value: true });
    pageWindow.fetch = enhancedFetch;
  }

  function installXhrHook() {
    const NativeXHR = pageWindow.XMLHttpRequest;
    const proto = NativeXHR && NativeXHR.prototype;
    if (!proto || proto.__mteEnhanced) return;

    const nativeOpen = proto.open;
    const nativeSend = proto.send;

    proto.open = function enhancedOpen(method, url) {
      this.__mteRequestUrl = url;
      return nativeOpen.apply(this, arguments);
    };

    proto.send = function enhancedSend() {
      this.addEventListener(
        'loadend',
        () => {
          const url = this.responseURL || this.__mteRequestUrl;
          if (!isSearchApiUrl(url) && !isDetailApiUrl(url)) return;

          try {
            const responseType = this.responseType || 'text';
            if (responseType === 'json') {
              handleTorrentApiPayload(url, this.response);
            } else if (responseType === 'text' || responseType === '') {
              handleTorrentApiPayload(url, JSON.parse(this.responseText));
            }
          } catch (_error) {
            // Non-JSON or unavailable response bodies are ignored.
          }
        },
        { once: true },
      );

      return nativeSend.apply(this, arguments);
    };

    Object.defineProperty(proto, '__mteEnhanced', { value: true });
  }

  function installNetworkHooks() {
    installFetchHook();
    installXhrHook();
  }

  function installStyles() {
    let style = document.getElementById('mte-torrent-enhancer-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'mte-torrent-enhancer-style';
      (document.head || document.documentElement).appendChild(style);
    }
    const text = getStyleText();
    if (style.textContent !== text) {
      style.textContent = text;
    }
  }

  function parseRowFallback(row, id) {
    const cells = Array.from(row.cells || []);
    return {
      createdDate: cells[2]?.querySelector('[title]')?.getAttribute('title') || null,
      id,
      status: {
        comments: toNumber(cells[1]?.textContent || ''),
        leechers: toNumber(cells[5]?.textContent || ''),
        seeders: toNumber(cells[4]?.textContent || ''),
      },
    };
  }

  function getTorrentForRow(id, row) {
    return state.torrentsById.get(String(id)) || parseRowFallback(row, id);
  }

  function removeHotBadge(row) {
    row.querySelectorAll('.mte-hot-badge').forEach((badge) => badge.remove());
  }

  function enhanceRowHotAndViewed(row, id) {
    const torrent = getTorrentForRow(id, row);
    const viewed = isViewedInStore(getViewedStore(), id);
    const visualState = computeRowVisualState(torrent, viewed);

    row.classList.add('mte-row');
    row.classList.toggle('mte-hot-row', visualState.hot);
    row.classList.toggle('mte-viewed-row', viewed);
    row.dataset.mteTorrentId = id;
    for (const [name, value] of Object.entries(visualState.cssVars)) {
      row.style.setProperty(name, value);
    }
    if (visualState.hot) {
      const hotness = visualState.hotness;
      row.title = [
        `新热指数 ${Math.round(hotness.score * 100)}`,
        `活跃度 ${Math.round(hotness.activityScore * 100)}/${Math.round(hotness.minActivityScore * 100)}`,
        `发布 ${hotness.ageDays ?? '?'} 天`,
        `做种 ${hotness.seeders}`,
        `下载 ${hotness.leechers}`,
        `完成 ${hotness.completed}`,
      ].join(' / ');
    } else if (row.title && row.title.startsWith('新热指数 ')) {
      row.removeAttribute('title');
    }
    removeHotBadge(row);
    return viewed;
  }

  function injectRowBtButton(row, id) {
    const cells = Array.from(row.cells || []);
    const opsCell = cells[cells.length - 1];
    if (!opsCell) return;

    opsCell.classList.add('mte-ops-cell');
    const existing = opsCell.querySelector('.mte-bt-btn-row');
    if (existing) {
      if (existing.dataset.mteTorrentId === String(id)) return;
      existing.remove();
    }

    const dlBtn = Array.from(opsCell.querySelectorAll('button:not(.mte-bt-btn)')).find(
      (btn) => btn.querySelector('svg[viewBox="0 0 16 16"]') || !btn.querySelector('[aria-label="star"]'),
    );
    const anchor = dlBtn || opsCell.querySelector('button:not(.mte-bt-btn)');
    if (!anchor) return;

    anchor.classList.add('mte-bt-dl-anchor');
    const btBtn = createBtButton(id, 'row');
    anchor.insertAdjacentElement('afterend', btBtn);
  }

  function injectDetailBtButton() {
    const torrentId = getTorrentIdFromUrl(pageWindow.location.href);
    if (!torrentId) return;

    const existing = document.querySelector('.mte-bt-btn-detail');
    if (existing) {
      if (existing.dataset.mteTorrentId === String(torrentId)) return;
      const oldWrapper = existing.closest('.mte-bt-detail-item');
      if (oldWrapper) oldWrapper.remove();
      else existing.remove();
    }

    const primaryButtons = Array.from(document.querySelectorAll('.ant-space button.ant-btn-primary'));
    const dlBtn = primaryButtons.find((btn) => {
      const svgPath = btn.querySelector('svg path');
      const d = svgPath ? svgPath.getAttribute('d') || '' : '';
      return d.startsWith('M8 11.575') || /下載|下载|Download/i.test(btn.textContent || '');
    });
    if (!dlBtn) return;

    const spaceItem = dlBtn.closest('.ant-space-item');
    if (!spaceItem) return;
    spaceItem.parentElement?.classList?.add('mte-bt-detail-space');

    const wrapper = document.createElement('div');
    wrapper.className = 'ant-space-item mte-bt-detail-item';
    wrapper.appendChild(createBtButton(torrentId, 'detail'));
    spaceItem.insertAdjacentElement('afterend', wrapper);
  }

  function enhanceAllRows() {
    state.enhanceScheduled = false;
    installStyles();

    const browsing = isBrowsePage();
    let viewedCount = 0;
    if (browsing) {
      const rows = new Set();
      for (const link of document.querySelectorAll('table a[href*="/detail/"]')) {
        const id = getTorrentIdFromUrl(link.getAttribute('href') || link.href);
        const row = link.closest('tr');
        if (!id || !row || rows.has(row) || !row.cells || row.cells.length < 6) continue;
        rows.add(row);
        if (enhanceRowHotAndViewed(row, id)) viewedCount++;
        injectRowBtButton(row, id);
      }
    }
    updateHideViewedToggle(browsing, viewedCount);

    if (getTorrentIdFromUrl(pageWindow.location.href)) {
      injectDetailBtButton();
    }
  }

  function scheduleEnhance() {
    if (state.enhanceScheduled) return;
    state.enhanceScheduled = true;
    pageWindow.requestAnimationFrame
      ? pageWindow.requestAnimationFrame(enhanceAllRows)
      : pageWindow.setTimeout(enhanceAllRows, 16);
  }

  function markCurrentDetailUrl() {
    const { viewedId } = getRouteUpdate(pageWindow.location.href);
    markViewed(viewedId);
  }

  function installActivationTracking() {
    const track = (event) => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      if (event.type === 'keydown' && event.key !== 'Enter') return;
      const target = event.target;
      if (!target?.closest) return;
      const toggle = event.type === 'click' && event.altKey && event.button === 0 && isBrowsePage();
      const selector = 'a[href*="/detail/"]';
      let link = target.closest(selector);
      if (!link && toggle) link = target.closest('tr')?.querySelector(selector);
      if (!link) return;
      const id = getTorrentIdFromUrl(link.getAttribute('href') || link.href);
      if (!id) return;
      if (toggle) {
        event.preventDefault();
        event.stopPropagation();
        toggleViewed(id);
        return;
      }
      markViewed(id);
    };

    document.addEventListener('click', track, true);
    document.addEventListener('auxclick', track, true);
    document.addEventListener('keydown', track, true);
  }

  function installPopoverDismiss() {
    document.addEventListener('click', (event) => {
      if (!state.popover) return;
      const target = event.target;
      if (state.popover.contains(target) || (state.activeAnchorBtn && state.activeAnchorBtn.contains(target))) {
        return;
      }
      closePopover();
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closePopover();
    });
  }

  function installRouteTracking() {
    const notify = () => {
      closePopover();
      pageWindow.setTimeout(() => {
        const routeUpdate = getRouteUpdate(pageWindow.location.href);
        if (routeUpdate.viewedId) markViewed(routeUpdate.viewedId);
        if (routeUpdate.shouldRefreshRows) scheduleEnhance();
      }, 0);
      pageWindow.setTimeout(scheduleEnhance, 350);
    };

    for (const method of ['pushState', 'replaceState']) {
      const native = pageWindow.history && pageWindow.history[method];
      if (typeof native !== 'function' || native.__mteEnhanced) continue;

      const wrapped = function wrappedHistoryMethod() {
        const result = native.apply(this, arguments);
        notify();
        return result;
      };
      Object.defineProperty(wrapped, '__mteEnhanced', { value: true });
      pageWindow.history[method] = wrapped;
    }

    pageWindow.addEventListener('popstate', notify);
  }

  function installStorageTracking() {
    pageWindow.addEventListener('storage', (event) => {
      if (event.key === CONFIG.viewedStorageKey) {
        state.viewedStore = null;
        scheduleEnhance();
      } else if (event.key === CONFIG.prefsStorageKey) {
        state.hideViewed = readHideViewed();
        scheduleEnhance();
      }
    });
  }

  function installObserver() {
    if (state.observer || !document.documentElement) return;
    state.observer = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => mutation.addedNodes.length || mutation.removedNodes.length)) {
        scheduleEnhance();
      }
    });
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
    scheduleEnhance();
  }

  function registerMenuCommands() {
    if (gmApi && typeof gmApi.registerMenuCommand === 'function') {
      gmApi.registerMenuCommand('配置 Personal Cloud BT 网关', () => {
        openConfigModal();
      });
    }
  }

  function initDomFeatures() {
    state.hideViewed = readHideViewed();
    installStyles();
    installActivationTracking();
    installPopoverDismiss();
    installObserver();
    markCurrentDetailUrl();
    registerMenuCommands();
    loadGatewayConfig().catch(() => {});
  }

  installNetworkHooks();
  installRouteTracking();
  installStorageTracking();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDomFeatures, { once: true });
  } else {
    initDomFeatures();
  }
})(typeof unsafeWindow !== 'undefined' ? unsafeWindow : typeof window !== 'undefined' ? window : globalThis);
