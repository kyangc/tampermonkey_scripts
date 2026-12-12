import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const core = require('../scripts/make-x-great-again.user.js');
const scriptText = readFileSync(new URL('../scripts/make-x-great-again.user.js', import.meta.url), 'utf8');

test('normalizes extracted tweet data into a stable share-card model', () => {
  const tweet = core.normalizeTweetData({
    authorName: '  Ada Lovelace  ',
    handle: ' @ada_dev ',
    text: 'First line\n\nSecond line  ',
    avatarUrl: 'https://pbs.twimg.com/profile_images/avatar_normal.jpg',
    mediaUrls: [
      'https://pbs.twimg.com/media/one.jpg?format=jpg&name=small',
      'https://pbs.twimg.com/media/one.jpg?format=jpg&name=small',
      'https://pbs.twimg.com/media/two.jpg',
      'https://pbs.twimg.com/media/three.jpg',
      'https://pbs.twimg.com/media/four.jpg',
      'https://pbs.twimg.com/media/five.jpg',
    ],
    publishedAt: '2026-07-21T04:05:06.000Z',
    statusUrl: '/ada_dev/status/1234567890',
  });

  assert.deepEqual(tweet, {
    authorName: 'Ada Lovelace',
    handle: '@ada_dev',
    isVerified: false,
    text: 'First line\n\nSecond line',
    avatarUrl: 'https://pbs.twimg.com/profile_images/avatar_400x400.jpg',
    mediaUrls: [
      'https://pbs.twimg.com/media/one.jpg?format=jpg&name=large',
      'https://pbs.twimg.com/media/two.jpg?name=large',
      'https://pbs.twimg.com/media/three.jpg?name=large',
      'https://pbs.twimg.com/media/four.jpg?name=large',
    ],
    publishedAt: '2026-07-21T04:05:06.000Z',
    statusUrl: 'https://x.com/ada_dev/status/1234567890',
    videoPosterUrl: '',
    context: null,
  });
});

test('normalizes a quoted tweet as one complete nested context model', () => {
  const tweet = core.normalizeTweetData({
    authorName: 'Dash',
    handle: '@DashHuang',
    text: 'Outer post',
    context: {
      kind: 'quote',
      tweet: {
        authorName: 'Jing Zhang',
        handle: '@vinjn',
        text: 'Quoted post',
        mediaUrls: [
          'https://pbs.twimg.com/media/quoted-one.jpg?name=small',
          'https://pbs.twimg.com/media/quoted-two.jpg?name=small',
        ],
      },
    },
  });

  assert.equal(tweet.context.kind, 'quote');
  assert.deepEqual(tweet.context.tweet, {
    authorName: 'Jing Zhang',
    handle: '@vinjn',
    isVerified: false,
    text: 'Quoted post',
    avatarUrl: '',
    mediaUrls: [
      'https://pbs.twimg.com/media/quoted-one.jpg?name=large',
      'https://pbs.twimg.com/media/quoted-two.jpg?name=large',
    ],
    publishedAt: '',
    statusUrl: '',
    videoPosterUrl: '',
    context: null,
  });
});

test('wraps mixed-language tweet text without losing explicit blank lines', () => {
  const measureText = (value) => Array.from(value).length;

  assert.deepEqual(
    core.wrapText('分享图 keeps\n\nlayout 🚀', 6, measureText),
    ['分享图', 'keeps', '', 'layout', '🚀'],
  );
  assert.deepEqual(core.wrapText('abcdefgh', 4, measureText), ['abcd', 'efgh']);
});

test('fills the current line before breaking an overlong link like CSS text wrapping', () => {
  const lines = core.wrapText(
    'Twitch: https://twitch.tv/hitishithefox?twclid=abc',
    20,
    (value) => Array.from(value).length,
  );

  assert.equal(lines[0], 'Twitch: https://twit');
  assert.equal(lines.join(''), 'Twitch: https://twitch.tv/hitishithefox?twclid=abc');
});

test('marks mentions, hashtags, and links as accented tweet text without changing the copy', () => {
  const text = '普通文字 @alice #分享图 https://example.com/docs.';
  const segments = core.getTweetTextSegments(text);

  assert.deepEqual(segments, [
    { text: '普通文字 ', kind: 'text' },
    { text: '@alice', kind: 'accent' },
    { text: ' ', kind: 'text' },
    { text: '#分享图', kind: 'accent' },
    { text: ' ', kind: 'text' },
    { text: 'https://example.com/docs', kind: 'accent' },
    { text: '.', kind: 'text' },
  ]);
  assert.equal(segments.map((segment) => segment.text).join(''), text);
});

test('colors a display-link query and fragment without treating an email as a mention', () => {
  const text = '邮箱 me@example.com，链接 example.com?q=share#preview。';
  const segments = core.getTweetTextSegments(text);

  assert.deepEqual(
    segments.filter((segment) => segment.kind === 'accent').map((segment) => segment.text),
    ['example.com?q=share#preview'],
  );
  assert.equal(segments.map((segment) => segment.text).join(''), text);
});

test('keeps every wrapped part of a long link accented', () => {
  const lines = core.wrapTweetTextRuns(
    '去看 https://example.com/verylong',
    10,
    (value) => Array.from(value).length,
  );

  assert.equal(lines[0].map((run) => run.text).join(''), '去看 https:/');
  assert.equal(
    lines.flatMap((line) => line)
      .filter((run) => run.kind === 'accent')
      .map((run) => run.text)
      .join(''),
    'https://example.com/verylong',
  );
});

test('carries accented text runs into both primary and nested tweet layouts', () => {
  const layout = core.buildCardLayout(
    {
      text: '主推文 @alice example.com/docs',
      context: {
        kind: 'quote',
        tweet: { text: '引用内容 #分享图', mediaUrls: [] },
      },
    },
    (value) => Array.from(value).length,
    { contextMeasureText: (value) => Array.from(value).length },
  );

  assert.deepEqual(
    layout.textLineRuns.flat().filter((run) => run.kind === 'accent').map((run) => run.text),
    ['@alice', 'example.com/docs'],
  );
  assert.deepEqual(
    layout.contextLayout.textLineRuns.flat().filter((run) => run.kind === 'accent').map((run) => run.text),
    ['#分享图'],
  );
});

test('draws accented tweet text in X blue while preserving inline positions', () => {
  const calls = [];
  const context = {
    fillStyle: '',
    fillText(text, x, y) {
      calls.push({ text, x, y, color: this.fillStyle });
    },
    measureText(text) {
      return { width: Array.from(text).length * 10 };
    },
  };

  const endX = core.drawTweetTextRuns(context, [
    { text: '联系 ', kind: 'text' },
    { text: '@alice', kind: 'accent' },
    { text: ' #话题', kind: 'accent' },
  ], 20, 80);

  assert.deepEqual(calls, [
    { text: '联系 ', x: 20, y: 80, color: '#0f1419' },
    { text: '@alice', x: 50, y: 80, color: '#1d9bf0' },
    { text: ' #话题', x: 110, y: 80, color: '#1d9bf0' },
  ]);
  assert.equal(endX, 150);
});

test('share cards default to light and keep a white QR backing and dark modules in dark mode', () => {
  const light = core.getCardTheme();
  assert.deepEqual(core.getCardTheme('light'), light);
  assert.deepEqual(core.getCardTheme('unknown'), light);
  assert.equal(light.cardBg, '#ffffff');
  assert.equal(light.primaryText, '#0f1419');
  assert.equal(light.secondaryText, '#536471');
  assert.equal(light.qrBg, null);
  const dark = core.getCardTheme('dark');
  assert.deepEqual(dark, {
    outerBg: '#0f1419', cardBg: '#15202b', cardBorder: '#38444d',
    primaryText: '#f7f9f9', secondaryText: '#8b98a5', divider: '#2f3336', accent: '#1d9bf0',
    nestedBg: '#192734', mediaBorder: '#38444d', mediaBg: '#22303c', placeholderBg: '#22303c',
    qrBg: '#ffffff', qrModules: '#0f1419',
  });
  assert.equal(core.getMediaRenderConfig(2, dark).borderColor, dark.mediaBorder);
  const colors = [];
  core.drawTweetTextRuns({
    fillText() { colors.push(this.fillStyle); },
    measureText: () => ({ width: 20 }),
  }, [{ text: 'hello' }, { text: '@alice', kind: 'accent' }], 0, 0, dark);
  assert.deepEqual(colors, ['#f7f9f9', '#1d9bf0']);
});

test('lays out one to four tweet images as a balanced card grid', () => {
  const area = { x: 0, y: 0, width: 1000, height: 600, gap: 12 };

  assert.deepEqual(core.getMediaLayout(1, area), [
    { x: 0, y: 0, width: 1000, height: 600 },
  ]);
  assert.deepEqual(core.getMediaLayout(3, area), [
    { x: 0, y: 0, width: 494, height: 600 },
    { x: 506, y: 0, width: 494, height: 294 },
    { x: 506, y: 306, width: 494, height: 294 },
  ]);
  assert.deepEqual(core.getMediaLayout(4, area), [
    { x: 0, y: 0, width: 494, height: 294 },
    { x: 506, y: 0, width: 494, height: 294 },
    { x: 0, y: 306, width: 494, height: 294 },
    { x: 506, y: 306, width: 494, height: 294 },
  ]);
});

test('rounds only the outer corners of X-style multi-image grids', () => {
  assert.deepEqual(core.getMediaTileRadii(2, 0), { topLeft: 22, topRight: 0, bottomRight: 0, bottomLeft: 22 });
  assert.deepEqual(core.getMediaTileRadii(2, 1), { topLeft: 0, topRight: 22, bottomRight: 22, bottomLeft: 0 });
  assert.deepEqual(core.getMediaTileRadii(3, 0), { topLeft: 22, topRight: 0, bottomRight: 0, bottomLeft: 22 });
  assert.deepEqual(core.getMediaTileRadii(3, 1), { topLeft: 0, topRight: 22, bottomRight: 0, bottomLeft: 0 });
  assert.deepEqual(core.getMediaTileRadii(3, 2), { topLeft: 0, topRight: 0, bottomRight: 22, bottomLeft: 0 });
  assert.deepEqual(core.getMediaTileRadii(4, 2), { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 22 });
});

test('uses the same tight X-style gap for the main multi-image grid', () => {
  const layout = core.buildCardLayout(
    { mediaUrls: ['one', 'two', 'three'] },
    (value) => value.length * 20,
  );
  const [left, topRight, bottomRight] = layout.mediaRects;

  assert.equal(topRight.x - (left.x + left.width), 6);
  assert.equal(bottomRight.y - (topRight.y + topRight.height), 6);
});

test('extracts the visible post from an X tweet article without private APIs', () => {
  const statusAnchor = { getAttribute: (name) => name === 'href' ? '/ada_dev/status/1234567890' : null };
  const time = {
    getAttribute: (name) => name === 'datetime' ? '2026-07-21T04:05:06.000Z' : null,
    closest: () => statusAnchor,
  };
  const profileLink = {
    textContent: 'Ada Lovelace',
    getAttribute: (name) => name === 'href' ? '/ada_dev' : null,
  };
  const handleSpan = { textContent: '@ada_dev' };
  const nameBlock = {
    querySelector: (selector) => selector === '[data-testid="icon-verified"]' ? {} : null,
    querySelectorAll: (selector) => selector === 'a[href]' ? [profileLink] : [handleSpan],
  };
  const selectors = new Map([
    ['[data-testid="User-Name"]', nameBlock],
    ['[data-testid="tweetText"]', { innerText: 'A testable share card 🚀' }],
    ['[data-testid="Tweet-User-Avatar"] img[src]', { src: 'https://pbs.twimg.com/profile_images/a_normal.jpg' }],
    ['time[datetime]', time],
  ]);
  const article = {
    querySelector: (selector) => selectors.get(selector) || null,
    querySelectorAll: (selector) => selector === '[data-testid="tweetPhoto"] img[src]'
      ? [
          { src: 'https://pbs.twimg.com/media/one.jpg?name=small' },
          { src: 'https://pbs.twimg.com/media/two.jpg?name=small' },
        ]
      : [],
  };

  assert.deepEqual(core.extractTweetData(article), {
    authorName: 'Ada Lovelace',
    handle: '@ada_dev',
    isVerified: true,
    text: 'A testable share card 🚀',
    avatarUrl: 'https://pbs.twimg.com/profile_images/a_400x400.jpg',
    mediaUrls: [
      'https://pbs.twimg.com/media/one.jpg?name=large',
      'https://pbs.twimg.com/media/two.jpg?name=large',
    ],
    publishedAt: '2026-07-21T04:05:06.000Z',
    statusUrl: 'https://x.com/ada_dev/status/1234567890',
    videoPosterUrl: '',
    context: null,
  });
});

test('removes layout-only line breaks inside a visible tweet link during extraction', () => {
  const splitLink = 'https://\ntwitch.tv/hitishithefox\n?twclid=abc';
  const link = { innerText: splitLink, textContent: splitLink };
  const tweetText = {
    innerText: `Twitch:\n${splitLink}`,
    textContent: `Twitch:\n${splitLink}`,
    closest: () => null,
    querySelectorAll: (selector) => selector === 'a[href]' ? [link] : [],
  };
  const article = {
    querySelector: (selector) => selector === '[data-testid="tweetText"]' ? tweetText : null,
    querySelectorAll: (selector) => selector === '[data-testid="tweetText"]' ? [tweetText] : [],
  };

  const extracted = core.extractTweetData(article);

  assert.equal(
    extracted.text,
    'Twitch:\nhttps://twitch.tv/hitishithefox?twclid=abc',
  );
  assert.deepEqual(
    core.getTweetTextSegments(extracted.text)
      .filter((segment) => segment.kind === 'accent')
      .map((segment) => segment.text),
    ['https://twitch.tv/hitishithefox?twclid=abc'],
  );
});

test('extracts an X quoted tweet without mixing its text or images into the outer tweet', () => {
  const textNode = (text, quoteRoot = null) => ({
    innerText: text,
    textContent: text,
    closest: (selector) => selector === '[role="link"]' ? quoteRoot : null,
  });
  const profileLink = (name, handle) => ({
    textContent: name,
    getAttribute: (attribute) => attribute === 'href' ? `/${handle}` : null,
  });
  const nameBlock = (name, handle, quoteRoot = null) => ({
    closest: (selector) => selector === '[role="link"]' ? quoteRoot : null,
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'a[href]'
      ? [profileLink(name, handle)]
      : [{ textContent: `@${handle}` }],
  });
  const mainPhoto = { src: 'https://pbs.twimg.com/media/main.jpg' };
  const quotePhoto = { src: 'https://pbs.twimg.com/media/quote.jpg' };
  const quoteRoot = {
    contains: (node) => [quoteRoot.name, quoteRoot.text, quoteRoot.avatar, quotePhoto].includes(node),
    querySelector: (selector) => ({
      '[data-testid="User-Name"]': quoteRoot.name,
      '[data-testid="tweetText"]': quoteRoot.text,
      '[data-testid="Tweet-User-Avatar"] img[src]': quoteRoot.avatar,
    }[selector] || null),
    querySelectorAll: (selector) => ({
      '[data-testid="User-Name"], [data-testid="UserName"]': [quoteRoot.name],
      '[data-testid="tweetText"]': [quoteRoot.text],
      '[data-testid="tweetPhoto"] img[src]': [quotePhoto],
      'time[datetime]': [],
    }[selector] || []),
  };
  quoteRoot.name = nameBlock('Jing Zhang', 'vinjn', quoteRoot);
  quoteRoot.text = textNode('Quoted post with image', quoteRoot);
  quoteRoot.avatar = { src: 'https://pbs.twimg.com/profile_images/quote_normal.jpg' };

  const mainName = nameBlock('Dash', 'DashHuang');
  const mainText = textNode('Outer post');
  const article = {
    querySelector: (selector) => ({
      '[data-testid="User-Name"]': mainName,
      '[data-testid="tweetText"]': mainText,
      '[data-testid="Tweet-User-Avatar"] img[src]': { src: 'https://pbs.twimg.com/profile_images/main_normal.jpg' },
    }[selector] || null),
    querySelectorAll: (selector) => ({
      '[data-testid="User-Name"], [data-testid="UserName"]': [mainName, quoteRoot.name],
      '[data-testid="tweetText"]': [mainText, quoteRoot.text],
      '[data-testid="tweetPhoto"] img[src]': [mainPhoto, quotePhoto],
      'time[datetime]': [],
    }[selector] || []),
  };

  const extracted = core.extractTweetData(article);
  assert.equal(extracted.text, 'Outer post');
  assert.deepEqual(extracted.mediaUrls, ['https://pbs.twimg.com/media/main.jpg?name=large']);
  assert.equal(extracted.context.kind, 'quote');
  assert.equal(extracted.context.tweet.authorName, 'Jing Zhang');
  assert.equal(extracted.context.tweet.text, 'Quoted post with image');
  assert.deepEqual(extracted.context.tweet.mediaUrls, ['https://pbs.twimg.com/media/quote.jpg?name=large']);
});

const makeReplyArticle = ({ name, handle, text, statusId }) => {
  const statusAnchor = {
    getAttribute: (attribute) => attribute === 'href' ? `/${handle}/status/${statusId}` : null,
  };
  const time = {
    getAttribute: (attribute) => attribute === 'datetime' ? '2026-07-21T04:05:06.000Z' : null,
    closest: () => statusAnchor,
  };
  const nameBlock = {
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'a[href]'
      ? [{ textContent: name, getAttribute: () => `/${handle}` }]
      : [{ textContent: `@${handle}` }],
  };
  const tweetText = { innerText: text, textContent: text, closest: () => null };
  return {
    querySelector: (selector) => ({
      '[data-testid="User-Name"]': nameBlock,
      '[data-testid="tweetText"]': tweetText,
      'time[datetime]': time,
    }[selector] || null),
    querySelectorAll: (selector) => ({
      '[data-testid="User-Name"], [data-testid="UserName"]': [nameBlock],
      '[data-testid="tweetText"]': [tweetText],
      'time[datetime]': [time],
    }[selector] || []),
  };
};

test('uses a page status relationship for reply context and never guesses from the preceding tweet', () => {
  const parent = makeReplyArticle({
    name: 'Original Author',
    handle: 'original',
    text: 'The complete parent post',
    statusId: '111',
  });
  const reply = makeReplyArticle({
    name: 'Reply Author',
    handle: 'reply_author',
    text: 'My reply',
    statusId: '222',
  });
  const promoted = makeReplyArticle({
    name: 'Promoted Account',
    handle: 'promoted',
    text: 'Unrelated promoted post',
    statusId: '999',
  });
  const ownerDocument = {
    querySelectorAll: (selector) => selector === 'article[data-testid="tweet"]'
      ? [parent, promoted, reply]
      : [],
  };
  parent.ownerDocument = ownerDocument;
  promoted.ownerDocument = ownerDocument;
  reply.ownerDocument = ownerDocument;

  const extracted = core.extractTweetData(reply, {
    pageUrl: 'https://x.com/reply_author/status/222',
  });

  assert.equal(extracted.context, null);

  const extractedFromRootConversation = core.extractTweetData(reply, {
    pageUrl: 'https://x.com/original/status/111',
  });
  assert.equal(extractedFromRootConversation.context.kind, 'reply');
  assert.equal(extractedFromRootConversation.context.tweet.authorName, 'Original Author');
  assert.equal(extractedFromRootConversation.context.tweet.text, 'The complete parent post');
  assert.equal(extractedFromRootConversation.context.tweet.statusUrl, 'https://x.com/original/status/111');
});

test('uses the visible X video poster as card media and ignores profile images', () => {
  const posterUrl = 'https://pbs.twimg.com/amplify_video_thumb/123/img/poster.jpg';
  const video = {
    poster: posterUrl,
    getAttribute: (name) => name === 'poster' ? posterUrl : null,
  };
  const posterPlayer = {
    querySelector: (selector) => selector === 'video[poster]' ? video : null,
    querySelectorAll: () => [],
  };
  const fallbackPlayer = {
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'img[src]'
      ? [
          { src: 'https://pbs.twimg.com/profile_images/456/avatar_mini.jpg' },
          { src: 'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/fallback.jpg' },
        ]
      : [],
  };
  const articleWithPlayer = (player) => ({
    querySelector: (selector) => selector === '[data-testid="videoPlayer"]' ? player : null,
  });

  assert.equal(core.extractVideoPosterUrl(articleWithPlayer(posterPlayer)), posterUrl);
  assert.equal(
    core.extractVideoPosterUrl(articleWithPlayer(fallbackPlayer)),
    'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/fallback.jpg',
  );

  assert.deepEqual(core.normalizeTweetData({ videoPosterUrl: posterUrl }), {
    authorName: '',
    handle: '',
    isVerified: false,
    text: '',
    avatarUrl: '',
    mediaUrls: ['https://pbs.twimg.com/amplify_video_thumb/123/img/poster.jpg?name=large'],
    publishedAt: '',
    statusUrl: '',
    videoPosterUrl: 'https://pbs.twimg.com/amplify_video_thumb/123/img/poster.jpg?name=large',
    context: null,
  });
});

test('grows the share card around wrapped text before placing tweet media', () => {
  const measureText = (value) => Array.from(value).length * 42;
  const base = {
    authorName: 'Ada',
    handle: '@ada',
    mediaUrls: ['one', 'two'],
  };
  const short = core.buildCardLayout({ ...base, text: 'Short post' }, measureText);
  const long = core.buildCardLayout({
    ...base,
    text: 'This post intentionally contains enough text to wrap across several card lines. '.repeat(5),
  }, measureText);

  assert.equal(short.canvasWidth, 1200);
  assert.equal(short.mediaRects.length, 2);
  assert.ok(long.textLines.length > short.textLines.length);
  assert.ok(long.mediaRects[0].y > short.mediaRects[0].y);
  assert.ok(long.canvasHeight > short.canvasHeight);
  assert.ok(long.mediaRects.every((rect) => rect.x >= long.card.x));
  assert.ok(long.mediaRects.every((rect) => rect.x + rect.width <= long.card.x + long.card.width));
});

test('adds a two-line source guide and right-aligned QR area for the copied tweet URL', () => {
  const statusUrl = 'https://x.com/ada_dev/status/1234567890';
  const layout = core.buildCardLayout(
    { text: 'Open the original post', statusUrl },
    (value) => Array.from(value).length * 20,
  );

  assert.equal(layout.sourceGuide.label, '扫码查看详情');
  assert.equal(layout.sourceGuide.url, statusUrl);
  assert.equal(layout.sourceGuide.rect.y > layout.card.y + layout.card.height, true);
  assert.equal(
    layout.sourceGuide.qrRect.x + layout.sourceGuide.qrRect.width,
    layout.card.x + layout.card.width,
  );
  assert.equal(
    layout.sourceGuide.qrRect.y + layout.sourceGuide.qrRect.height / 2,
    layout.sourceGuide.rect.y + layout.sourceGuide.rect.height / 2,
  );
  assert.equal(layout.canvasHeight > layout.sourceGuide.rect.y + layout.sourceGuide.rect.height, true);
});

test('balances the source guide text inset with the visible QR right inset', () => {
  const layout = core.buildCardLayout(
    { text: 'Open the original post', statusUrl: 'https://x.com/ada_dev/status/1234567890' },
    (value) => Array.from(value).length * 20,
  );

  for (const moduleCount of [29, 33, 37]) {
    const qrRender = core.getQrRenderConfig(moduleCount, layout.sourceGuide.qrRect);
    const textX = core.getSourceGuideTextX(layout.sourceGuide, moduleCount);
    const textLeftInset = textX - layout.card.x;
    const qrVisibleRightInset = layout.card.x + layout.card.width
      - (qrRender.originX + qrRender.codeSize);

    assert.equal(textLeftInset, qrVisibleRightInset);
    assert.ok(textLeftInset > 0);
  }
});

test('ends the shadowed card at the date and draws the source guide without a panel', () => {
  const sourceGuideBody = scriptText.match(
    /function drawSourceGuide[\s\S]*?(?=\n\s*async function renderShareCard)/,
  )?.[0] || '';

  assert.doesNotMatch(scriptText, /fillText\('X · SHARE CARD'/);
  assert.doesNotMatch(sourceGuideBody, /roundedRectPath\(context, rect\.x/);
  assert.doesNotMatch(sourceGuideBody, /context\.fillStyle\s*=\s*'#0f1419';\s*context\.fill\(\)/);
});

test('encodes the copied tweet URL into a local QR matrix with medium error correction', () => {
  const calls = [];
  const qrFactory = (typeNumber, errorCorrectionLevel) => {
    calls.push({ typeNumber, errorCorrectionLevel });
    return {
      addData(value, mode) {
        calls.push({ value, mode });
      },
      make() {
        calls.push('make');
      },
      getModuleCount: () => 2,
      isDark: (row, column) => row === column,
    };
  };
  const statusUrl = 'https://x.com/ada_dev/status/1234567890';

  const matrix = core.createQrMatrix(statusUrl, qrFactory);

  assert.deepEqual(calls, [
    { typeNumber: 0, errorCorrectionLevel: 'M' },
    { value: statusUrl, mode: 'Byte' },
    'make',
  ]);
  assert.deepEqual(matrix, [
    [true, false],
    [false, true],
  ]);
});

test('pixel-aligns QR modules with at least a four-module quiet zone', () => {
  const rect = { x: 800, y: 120, width: 136, height: 136 };
  const render = core.getQrRenderConfig(33, rect);

  assert.equal(render.moduleSize, 3);
  assert.equal(render.originX, 819);
  assert.equal(render.originY, 139);
  assert.equal(render.quietZoneSize, 12);
  assert.equal(render.originX - rect.x >= render.quietZoneSize, true);
  assert.equal(rect.x + rect.width - (render.originX + render.codeSize) >= render.quietZoneSize, true);
});

test('bundles the QR encoder without a startup network dependency', () => {
  assert.doesNotMatch(scriptText, /@require/);
  assert.match(scriptText, /Vendored qrcode-generator 2.0.4/);
  assert.doesNotMatch(scriptText, /api\.qrserver|quickchart|chart\.googleapis/i);
  const matrix = core.createQrMatrix('https://x.com/example/status/123');
  assert.ok(matrix.length > 20);
  assert.ok(matrix.every(row => row.length === matrix.length));
});

test('lays out a complete nested tweet with its own X-style media grid', () => {
  const measureText = (value) => Array.from(value).length * 20;
  const nestedText = `${'Quoted context stays complete. '.repeat(70)}THE_END`;
  const tweet = core.normalizeTweetData({
    authorName: 'Outer',
    handle: '@outer',
    text: 'Outer text',
    context: {
      kind: 'quote',
      tweet: {
        authorName: 'Quoted',
        handle: '@quoted',
        text: nestedText,
        mediaUrls: ['one', 'two', 'three'],
      },
    },
  });

  const withoutContext = core.buildCardLayout({ ...tweet, context: null }, measureText);
  const layout = core.buildCardLayout(tweet, measureText);

  assert.equal(layout.contextLayout.kind, 'quote');
  assert.equal(layout.contextLayout.textLines.at(-1).endsWith('THE_END'), true);
  assert.equal(layout.contextLayout.mediaRects.length, 3);
  assert.ok(layout.contextLayout.mediaRects[0].height > layout.contextLayout.mediaRects[1].height);
  assert.equal(layout.contextLayout.mediaRects[1].x, layout.contextLayout.mediaRects[2].x);
  assert.ok(layout.contextLayout.mediaRects[1].y < layout.contextLayout.mediaRects[2].y);
  assert.ok(layout.contextLayout.rect.y > layout.textTop);
  assert.ok(layout.canvasHeight > withoutContext.canvasHeight);
});

test('preserves the full aspect ratio of a single tall tweet image', () => {
  const measureText = (value) => Array.from(value).length * 42;
  const tweet = { text: 'Tall image', mediaUrls: ['one'] };

  const portrait = core.buildCardLayout(tweet, measureText, { singleMediaAspectRatio: 3 });
  const extreme = core.buildCardLayout(tweet, measureText, { singleMediaAspectRatio: 20 });

  assert.equal(portrait.mediaRects[0].height / portrait.mediaRects[0].width, 3);
  assert.ok(portrait.mediaRects[0].height > 600);
  assert.equal(extreme.mediaRects[0].height / extreme.mediaRects[0].width, 20);
  assert.equal(extreme.mediaRects[0].width, extreme.contentWidth);
  assert.equal(extreme.mediaRects[0].height, extreme.contentWidth * 20);
  assert.equal(extreme.mediaRects[0].x, extreme.contentX);
});

test('bounds the physical canvas for an extreme tall-image layout', () => {
  const measureText = (value) => Array.from(value).length * 42;
  const layout = core.buildCardLayout(
    { text: 'Tall image', mediaUrls: ['one'] },
    measureText,
    { singleMediaAspectRatio: 20 },
  );

  const renderSize = core.getCanvasRenderSize(layout.canvasWidth, layout.canvasHeight);

  assert.equal(renderSize.limited, true);
  assert.ok(renderSize.width <= 8192);
  assert.ok(renderSize.height <= 8192);
  assert.ok(renderSize.width * renderSize.height <= 8_000_000);
  assert.ok(renderSize.scale < 1);
});

test('keeps an ordinary share-card canvas at its logical resolution', () => {
  assert.deepEqual(core.getCanvasRenderSize(1200, 2400), {
    width: 1200,
    height: 2400,
    scale: 1,
    limited: false,
  });
});

test('loads one tweet asset bundle with bounded decode concurrency', async () => {
  let active = 0;
  let maxActive = 0;
  const started = [];
  const tweet = {
    avatarUrl: 'avatar',
    mediaUrls: ['one', 'two', 'three', 'four'],
  };

  const bundle = await core.loadTweetAssetBundle(tweet, {
    concurrency: 2,
    loadImage: async (url) => {
      started.push(url);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { image: { url }, revoke: null };
    },
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(started, ['avatar', 'one', 'two', 'three', 'four']);
  assert.equal(bundle.avatarAsset.image.url, 'avatar');
  assert.deepEqual(bundle.mediaAssets.map((asset) => asset.image.url), [
    'one',
    'two',
    'three',
    'four',
  ]);
});

test('stops an asset bundle when its render signal is aborted', async () => {
  const controller = new AbortController();
  let started = 0;
  const loading = core.loadTweetAssetBundle(
    {
      avatarUrl: 'avatar',
      mediaUrls: ['one', 'two', 'three', 'four'],
    },
    {
      concurrency: 2,
      signal: controller.signal,
      loadImage: async (_url, options) => {
        started += 1;
        await new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('cancelled');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      },
    },
  );

  controller.abort();

  await assert.rejects(loading, { name: 'AbortError' });
  assert.equal(started, 2);
});

test('renders single images in full and gives every media cell a visible border', () => {
  assert.deepEqual(core.getMediaRenderConfig(1), {
    borderColor: '#cfd9df',
    borderWidth: 3,
    fit: 'contain',
  });
  assert.deepEqual(core.getMediaRenderConfig(4), {
    borderColor: '#cfd9df',
    borderWidth: 3,
    fit: 'cover',
  });
});

test('centers a readable play mark over video poster media', () => {
  const overlay = core.getVideoPlayOverlayLayout({ x: 100, y: 200, width: 1000, height: 600 });

  assert.equal(overlay.centerX, 600);
  assert.equal(overlay.centerY, 500);
  assert.equal(overlay.diameter, 108);
  assert.ok(overlay.triangle[0].x > overlay.centerX - overlay.diameter / 4);
});

test('uses the current official X and verified glyphs at card-friendly sizes', () => {
  const xLogo = core.getBrandLogoConfig();
  const verified = core.getVerifiedBadgeConfig();

  assert.equal(xLogo.size, 58);
  assert.equal(xLogo.viewBoxSize, 24);
  assert.match(xLogo.path, /^M21\.742 21\.75/);
  assert.equal(verified.size, 36);
  assert.equal(verified.viewBoxSize, 22);
  assert.match(verified.path, /^M20\.396 11/);
});

test('vertically centers verified badges against the visible name glyphs', () => {
  const baselineY = 100;
  const badgeSize = 36;
  const badgeTop = core.getInlineBadgeTop(
    baselineY,
    badgeSize,
    { actualBoundingBoxAscent: 30, actualBoundingBoxDescent: 6 },
    38,
  );

  assert.equal(badgeTop + badgeSize / 2, baselineY + (6 - 30) / 2);
  assert.equal(core.getInlineBadgeTop(baselineY, badgeSize, {}, 38), 71.36);
});

test('vertically centers the X logo against the main avatar', () => {
  const layout = core.buildCardLayout({ text: 'Aligned header' }, (value) => value.length * 20);
  const avatarCenter = layout.avatarRect.y + layout.avatarRect.height / 2;
  const logoCenter = layout.brandLogoRect.y + layout.brandLogoRect.height / 2;

  assert.equal(logoCenter, avatarCenter);
});

test('gives the injected share-menu item a theme-aware hover and focus background', () => {
  const styleText = core.getShareMenuStyleText();

  assert.match(styleText, /\[data-tsc-action="share-card"\]:hover/);
  assert.match(styleText, /\[data-tsc-action="share-card"\]:focus-visible/);
  assert.match(styleText, /color-mix\(in srgb,currentColor 12%,transparent\)/);
});

test('restores the content-card shadow while keeping the modal and preview shadow-free', () => {
  assert.match(scriptText, /context\.shadowColor\s*=\s*'rgba\(25, 39, 52, 0\.18\)'/);
  assert.match(scriptText, /context\.shadowBlur\s*=\s*44/);
  assert.match(scriptText, /context\.shadowOffsetY\s*=\s*18/);
  assert.doesNotMatch(scriptText, /\.modal\{[^}]*box-shadow:/s);
  assert.doesNotMatch(scriptText, /\.preview\{[^}]*box-shadow:/s);
});

test('uses flat solid backgrounds outside the share card', () => {
  assert.doesNotMatch(scriptText, /createLinearGradient\(0,\s*0,\s*layout\.canvasWidth/);
  assert.doesNotMatch(scriptText, /\.preview-shell\{[^}]*background:linear-gradient/s);
  assert.doesNotMatch(scriptText, /globalAlpha\s*=\s*0\.55/);
  assert.equal(core.getCardTheme().outerBg, '#f4f7fb');
  assert.match(scriptText, /context\.fillStyle\s*=\s*theme\.outerBg;/);
  assert.match(scriptText, /\.preview-shell\{[^}]*background:#f4f7fb/s);
});

test('recognizes only the native X tweet share menu as an injection target', () => {
  const shareMenu = {
    querySelector: (selector) => selector.includes('copyLinkToTweet') ? {} : null,
    querySelectorAll: () => [{ getAttribute: () => 'copyLinkToTweet' }],
  };
  const unrelatedMenu = {
    querySelector: () => null,
    querySelectorAll: () => [{ getAttribute: () => 'block' }],
  };

  assert.equal(core.isTweetShareMenu(shareMenu), true);
  assert.equal(core.isTweetShareMenu(unrelatedMenu), false);
  assert.equal(core.isTweetShareMenu(null), false);
});

test('finds the current localized copy-link item used to mount the share-card action', () => {
  const copyLinkItem = { textContent: '复制链接', getAttribute: () => null };
  const menu = {
    querySelector: () => null,
    querySelectorAll: () => [
      { textContent: '通过聊天发送', getAttribute: () => null },
      copyLinkItem,
      { textContent: '帖子分享途径…', getAttribute: () => null },
    ],
  };

  assert.equal(core.findShareMenuAnchor(menu), copyLinkItem);
  assert.equal(core.isTweetShareMenu(menu), true);
});

test('recognizes current localized X share buttons even without a data-testid', () => {
  const element = (testId, ariaLabel) => ({
    getAttribute: (name) => name === 'data-testid' ? testId : name === 'aria-label' ? ariaLabel : null,
  });

  assert.equal(core.isTweetShareButton(element('share', null)), true);
  assert.equal(core.isTweetShareButton(element(null, '分享帖子')), true);
  assert.equal(core.isTweetShareButton(element(null, 'Share post')), true);
  assert.equal(core.isTweetShareButton(element(null, '更多')), false);
});

test('hides the loading layer after the generated preview becomes ready', () => {
  assert.match(scriptText, /\.loading\[hidden\]\{display:none\}/);
});

test('the theme switch persists and ignores late PNG results from the previous theme', async () => {
  const controls = {};
  const exports = [];
  const storage = new Map();
  const article = makeReplyArticle({ name: 'Alice', handle: 'alice', text: 'Hello', statusId: '123' });
  article.matches = () => true;
  article.isConnected = true;
  class Element {
    style = {};
    addEventListener(name, listener) { this[name] = listener; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute() {}
    remove() {}
    append() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    attachShadow() {
      return { querySelector: (selector) => controls[selector] ||= new Element() };
    }
  }
  const reference = {
    cloneNode: () => new Element(),
    parentNode: { insertBefore(action) { controls.action = action; } },
  };
  const menu = { querySelector: (selector) => selector.includes('copyLink') ? reference : null };
  const document = Object.assign(new Element(), {
    body: new Element(), head: new Element(),
    querySelectorAll: () => [menu],
    createTreeWalker: () => ({ nextNode: () => null }),
    dispatchEvent() {}, removeEventListener() {},
    createElement(tag) {
      if (tag !== 'canvas') return new Element();
      const fills = [];
      const context = new Proxy({
        measureText: () => ({ width: 20 }),
        createLinearGradient: () => ({ addColorStop() {} }),
        fill() { fills.push(this.fillStyle); },
        fillRect() { fills.push(this.fillStyle); },
      }, { get: (target, key) => target[key] ?? (() => {}) });
      return { getContext: () => context, toBlob: (finish) => exports.push({ fills, finish }) };
    },
  });
  runInNewContext(scriptText, {
    document, Element, AbortController, KeyboardEvent: class {}, MutationObserver: class { observe() {} },
    module: { exports: {} }, requestAnimationFrame: (fn) => fn(), setTimeout() {},
    URL: class extends URL { static createObjectURL(blob) { return blob; } static revokeObjectURL() {} },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  });
  const share = { getAttribute: () => 'share', closest: () => article };
  document.click({ target: Object.assign(new Element(), { closest: () => share }) });
  const open = () => controls.action.click({ preventDefault() {}, stopPropagation() {} });
  open();
  await flush();
  assert.equal(exports[0].fills[0], '#f4f7fb');
  controls['.theme'].click();
  await flush();
  assert.equal(storage.get('mxga:share-card-theme:v1'), 'dark');
  assert.equal(exports[1].fills[0], '#0f1419');
  assert.equal(exports[1].fills[1], '#15202b');
  assert.ok(exports[1].fills.includes('#ffffff'));
  assert.equal(exports[1].fills.at(-1), '#0f1419');
  exports[1].finish('dark.png');
  exports[0].finish('stale.png');
  await flush();
  assert.equal(controls['.preview'].src, 'dark.png');
  controls['.close'].click();
  open();
  await flush();
  assert.equal(exports[2].fills[0], '#0f1419');
});

test('MXGA claims one share-card runtime per page', () => {
  assert.match(scriptText, /hasAttribute\('data-tsc-runtime-mounted'\)/);
  assert.match(scriptText, /setAttribute\('data-tsc-runtime-mounted', ''\)/);
});

test('includes the immediate connected parent when sharing the focused reply permalink', () => {
  const ancestor = makeReplyArticle({ name: 'Ancestor', handle: 'ancestor', text: 'Thread root', statusId: '100' });
  const parent = makeReplyArticle({ name: 'Darryl', handle: 'moonflyingoverc', text: 'The directly replied-to post', statusId: '2096844820346237249' });
  const reply = makeReplyArticle({ name: 'Tibo', handle: 'thsottiaux', text: '你最牛了！', statusId: '2096847737153012204' });
  const articles = [ancestor, parent, reply];
  const ownerDocument = { querySelectorAll: () => articles };
  for (const article of articles) article.ownerDocument = ownerDocument;
  const line = { matches: (selector) => selector === '.r-m5arl1' };
  const avatar = { nextElementSibling: line };
  const originalQuery = parent.querySelector;
  parent.querySelector = (selector) => selector === '[data-testid="Tweet-User-Avatar"]' ? avatar : originalQuery(selector);
  const parentCell = { querySelector: () => parent };
  const replyCell = { previousElementSibling: parentCell };
  parent.closest = () => parentCell;
  reply.closest = () => replyCell;
  const options = { pageUrl: 'https://x.com/thsottiaux/status/2096847737153012204?s=20' };
  const tweet = core.extractTweetData(reply, options);
  assert.equal(tweet.context?.kind, 'reply');
  assert.equal(tweet.context.tweet.handle, '@moonflyingoverc');
  assert.equal(tweet.context.tweet.text, 'The directly replied-to post');
  assert.equal(tweet.text, '你最牛了！');
  assert.equal(core.buildCardLayout(tweet, (text) => text.length * 20).contextLayout.kind, 'reply');

  // An ordinary preceding tweet without X's conversation connector is not a parent.
  avatar.nextElementSibling = null;
  assert.equal(core.extractTweetData(reply, options).context, null);
  avatar.nextElementSibling = { matches: () => false };
  assert.equal(core.extractTweetData(reply, options).context, null);
  for (const [width, height] of [[0, 0], [0, 30], [2, 15], [5, 32]]) {
    avatar.nextElementSibling.getBoundingClientRect = () => ({ width, height });
    assert.equal(core.extractTweetData(reply, options).context, null);
  }
  for (const width of [1, 2, 4]) {
    avatar.nextElementSibling.getBoundingClientRect = () => ({ width, height: 16 });
    assert.equal(core.extractTweetData(reply, options).context?.tweet.handle, '@moonflyingoverc');
  }
  avatar.nextElementSibling = line;
  // A missing/deleted parent or collapsed thread gap must not be jumped over.
  replyCell.previousElementSibling = { querySelector: () => null };
  assert.equal(core.extractTweetData(reply, options).context, null);
  replyCell.previousElementSibling = parentCell;
  assert.equal(core.extractTweetData(reply, { pageUrl: 'https://x.com/home' }).context, null);
  // A tweet in a separate cell/timeline is not part of this conversation.
  parent.closest = () => ({});
  assert.equal(core.extractTweetData(reply, options).context, null);
});
