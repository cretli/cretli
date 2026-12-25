import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_QUICK_REPLY_ACTION_ICONS,
  AI_QUICK_REPLY_MODE_ICONS,
  applyAiQuickReplyAction,
  describeAiQuickReply,
  getAiQuickReplyItems,
  getAiQuickReplyLayout,
  getStaticQuickReplyItems,
  isChatQuickRepliesAiEnabled,
  resolveAiQuickReplyRowState,
  loadQuickRepliesWithRetry,
  setCachedAiQuickReplies,
  setChatQuickRepliesSettings,
} from '../app_front/features/chat/chatQuickReplies.js';
import { consumeSelectedSkillIds, registerPickedSkill } from '../app_front/features/sendBar/sendBarContextPicker.js';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

const AI_ITEM = { text: 'Run the tests', source: 'ai' };

test('AI row state: AI disabled hides the row and reserves no space', () => {
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: false, loading: true, items: [AI_ITEM] }),
    { state: 'hidden', items: [], busy: false });
});

test('AI row state: fetch in flight without cache shows the loading skeleton', () => {
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: true, loading: true, items: [] }),
    { state: 'loading', items: [], busy: true });
});

test('AI row state: a cache is shown at once and stays busy while the fetch runs', () => {
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: true, loading: true, items: [AI_ITEM] }),
    { state: 'ready', items: [AI_ITEM], busy: true });
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: true, settled: true, items: [AI_ITEM] }),
    { state: 'ready', items: [AI_ITEM], busy: false });
  // A failed refresh keeps the cached suggestions instead of replacing them with an error.
  assert.equal(resolveAiQuickReplyRowState({ enabled: true, failed: true, settled: true, items: [AI_ITEM] }).state, 'ready');
});

test('AI row state: an empty response keeps a reserved placeholder row', () => {
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: true, settled: true, items: [] }),
    { state: 'empty', items: [], busy: false });
});

test('AI row state: a failed fetch shows the error placeholder', () => {
  assert.deepEqual(resolveAiQuickReplyRowState({ enabled: true, failed: true, settled: true, items: [] }),
    { state: 'error', items: [], busy: false });
});

test('AI row state: nothing requested and no cache (drawer closed) collapses the row', () => {
  assert.equal(resolveAiQuickReplyRowState({ enabled: true }).state, 'hidden');
});

test('static and AI items are split: static order never depends on AI suggestions', () => {
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes', 'No'], aiSuggestions: { enabled: true } });
  const chat = { id: 'split-items' };
  const before = getStaticQuickReplyItems(chat);
  setCachedAiQuickReplies(chat.id, ['yes', 'Do it', 'do it', 'Ship']);
  assert.deepEqual(getStaticQuickReplyItems(chat), before);
  assert.deepEqual(before.map((item) => item.text), ['Yes', 'No']);
  // Duplicates of a static reply and repeated suggestions are dropped from the AI row.
  const legacyItem = (text) => ({ mode: 'answer', label: text, text, basis: '', model: '', source: 'ai' });
  assert.deepEqual(getAiQuickReplyItems(chat), [legacyItem('Do it'), legacyItem('Ship')]);
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: false } });
  assert.deepEqual(getAiQuickReplyItems(chat), []);
  setChatQuickRepliesSettings({ enabled: false, replies: ['Yes'], aiSuggestions: { enabled: true } });
  assert.deepEqual(getStaticQuickReplyItems(chat), []);
  assert.deepEqual(getAiQuickReplyItems(chat), []);
  setCachedAiQuickReplies(chat.id, []);
});

test('AI items from the API keep mode, label, text and basis; the why text names mode, basis and model', () => {
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: true } });
  const chat = { id: 'mode-items' };
  setCachedAiQuickReplies(chat.id, ['Show the diff', 'Yes'], {
    items: [
      { mode: 'verify', label: 'Diff', text: 'Show the diff', basis: 'files were edited' },
      { mode: 'answer', label: 'Yes', text: 'Yes', basis: 'agent asks' },
      { mode: 'bogus', text: 'Keep going' },
    ],
    meta: { model: 'fast-model' },
  });
  assert.deepEqual(getAiQuickReplyItems(chat), [
    { mode: 'verify', label: 'Diff', text: 'Show the diff', basis: 'files were edited', model: 'fast-model', source: 'ai' },
    { mode: 'answer', label: 'Keep going', text: 'Keep going', basis: '', model: 'fast-model', source: 'ai' },
  ]);
  const why = describeAiQuickReply(getAiQuickReplyItems(chat)[0]).split('\n');
  assert.equal(why.length, 4);
  assert.ok(why[1].endsWith('Verify') || why[1].endsWith('Sprawdzenie'), why[1]);
  assert.ok(why[2].endsWith('files were edited'), why[2]);
  assert.ok(why[3].endsWith('fast-model'), why[3]);
  // No basis and no model: only the title and the mode line.
  assert.equal(describeAiQuickReply({ mode: 'idea' }).split('\n').length, 2);
  assert.deepEqual(Object.keys(AI_QUICK_REPLY_MODE_ICONS).sort(), ['answer', 'idea', 'next', 'question', 'verify']);
  setCachedAiQuickReplies(chat.id, []);
});

test('drawer renders an AI row above static replies; loading, ready, refresh and error keep static chips in place', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    // Controllable fetch stub: each quick-reply request waits until the test resolves it.
    const requests = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, init = {}) => {
      const href = String(url);
      if (!href.includes('/quick-replies')) return realFetch(url, init);
      return new Promise((resolve) => {
        requests.push({ url: href, method: String(init.method || 'GET').toUpperCase(), resolve });
      });
    };
    const respond = (index, status, body) => requests[index].resolve(new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json' },
    }));
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const { setChatQuickRepliesSettings } = await import(new URL('../features/chat/chatQuickReplies.js', viewUrl));
    const style = document.createElement('style');
    // Minimal layout of the production drawer: a bottom-anchored flex column.
    style.textContent = `
      .wrap { position:relative;height:600px;overflow:hidden }
      .chat-mobile-overscroll-actions { position:absolute;left:0;right:0;bottom:0;display:flex;flex-direction:column;gap:8px }
      .chat-mobile-ai-replies { display:flex;min-height:36px } .chat-mobile-ai-replies[hidden] { display:none }
      .chat-mobile-quick-replies { display:flex;gap:8px } .chat-mobile-quick-replies[hidden] { display:none }
      .chat-mobile-ai-reply-skeleton { display:inline-block;width:80px;height:36px }
      cr-bar-button { display:inline-block;height:36px }
      .cr-visually-hidden { position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0) }`;
    document.head.append(style);
    const pane = document.createElement('div');
    pane.className = 'active';
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const container = document.createElement('div');
    const input = document.createElement('textarea');
    document.body.append(pane);
    pane.append(wrap, input);
    wrap.append(container);
    pane._sendBar = { input, focusInput: () => input.focus(), submit: () => {} };
    setChatQuickRepliesSettings({ enabled: true, replies: ['Yes', 'No', 'Continue'], aiSuggestions: { enabled: true } });
    const { acceptReply } = await import(new URL('../features/chat/quickReplyFeedback.js', viewUrl));
    const chat = { id: 'ai-row-chat', workspaceId: 'test-feedback' };
    const controller = mountChatMobileOverscrollActions({ chat, pane, container, viewportWrap: wrap });
    const drawer = wrap.querySelector('.chat-mobile-overscroll-actions');
    const aiRow = wrap.querySelector('.chat-mobile-ai-replies');
    const staticRow = wrap.querySelector('.chat-mobile-quick-replies');
    const refreshButton = aiRow.querySelector('[data-ai-quick-reply-refresh]');
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame); };
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); await settle(); };
    // Relative to the chat viewport: focusing the draft may scroll this test page itself.
    const rects = () => {
      const origin = wrap.getBoundingClientRect();
      const first = staticRow.firstElementChild.getBoundingClientRect();
      const last = staticRow.lastElementChild.getBoundingClientRect();
      return { first: [first.top - origin.top, first.left - origin.left], last: [last.top - origin.top, last.left - origin.left] };
    };
    const snapshot = () => ({
      state: aiRow.dataset.state,
      hidden: aiRow.hidden,
      busy: aiRow.getAttribute('aria-busy'),
      skeletons: aiRow.querySelectorAll('.chat-mobile-ai-reply-skeleton').length,
      aiTexts: [...aiRow.querySelectorAll('[data-quick-reply]')].map((el) => el.dataset.quickReply),
      aiLabels: [...aiRow.querySelectorAll('[data-quick-reply]')].map((el) => el.textContent.trim()),
      aiModes: [...aiRow.querySelectorAll('[data-quick-reply]')].map((el) => el.dataset.quickReplyMode),
      aiIcons: [...aiRow.querySelectorAll('[data-quick-reply] .mdi')].map((el) => el.className),
      aiTitles: [...aiRow.querySelectorAll('[data-quick-reply]')].map((el) => el.title),
      placeholder: aiRow.querySelector('.chat-mobile-ai-replies-placeholder')?.textContent || '',
      refreshDisabled: refreshButton.hasAttribute('disabled'),
      staticTexts: [...staticRow.children].map((el) => el.dataset.quickReply),
      rects: rects(),
      open: wrap.classList.contains('chat-mobile-actions-open'),
    });
    const order = [...drawer.children].map((el) => el.className);
    const closedInitially = snapshot();
    controller.toggle();
    await settle();
    const loading = snapshot();
    const skeletonsClickable = [...aiRow.querySelectorAll('.chat-mobile-ai-reply-skeleton')].some((el) => el.closest('[data-quick-reply]'));
    respond(0, 200, {
      ok: true,
      suggestions: ['Run the tests', 'Yes'],
      items: [
        { mode: 'verify', label: 'Tests', text: 'Run the tests', basis: 'agent edited files' },
        { mode: 'answer', label: 'Yes', text: 'Yes', basis: 'agent asks' },
      ],
      meta: { modes: ['verify', 'next'], signals: {}, provider: 'openrouter', model: 'fast-model' },
    });
    await flush();
    const ready = snapshot();
    // Manual refresh: POST, loading with the cache still shown, button disabled, drawer open.
    refreshButton.click();
    await settle();
    const refreshing = { ...snapshot(), draft: input.value, method: requests[1]?.method, url: requests[1]?.url };
    // A second click while busy does not start another request.
    refreshButton.click();
    const requestsWhileBusy = requests.length;
    const answer = document.createElement('div');
    answer.className = 'sdk-rich-assistant-md';
    answer.dataset.rawMd = 'I updated the parser.';
    container.append(answer);
    respond(1, 200, {
      ok: true,
      suggestions: ['Open a PR'],
      items: [{ mode: 'next', label: 'PR', text: 'Open a PR', basis: 'tests passed' }],
      meta: { modes: ['next', 'idea'], signals: {}, provider: 'openrouter', model: 'fast-model' },
    });
    await flush();
    const refreshed = snapshot();
    // Long press on a touch screen shows "why this suggestion" and does not insert the reply.
    const chip = aiRow.querySelector('[data-quick-reply]');
    const box = chip.getBoundingClientRect();
    const touchAt = (type) => {
      const touch = new Touch({ identifier: 1, target: chip, clientX: box.left + 5, clientY: box.top + 5 });
      chip.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        touches: type === 'touchend' ? [] : [touch], changedTouches: [touch],
      }));
    };
    touchAt('touchstart');
    chip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, pointerType: 'touch', clientX: box.left + 5, clientY: box.top + 5 }));
    await new Promise((r) => setTimeout(r, 1150));
    const why = document.body.querySelector(':scope > .chat-ai-reply-why');
    const longPress = { hidden: !why, text: why ? why.textContent : '' };
    touchAt('touchend');
    chip.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, pointerType: 'touch' }));
    chip.click();
    await flush();
    const votes = why.querySelectorAll('cr-bar-button');
    longPress.buttons = votes.length;
    votes[1].click();
    longPress.remaining = why.querySelectorAll('cr-bar-button').length;
    const draftAfterLongPress = input.value;
    // The long press selected the chip: cancel the selection so the next tap inserts again.
    document.querySelector('[data-quick-multi="cancel"]').click();
    await flush();
    // A short tap after that: clicking an AI chip inserts its text (not the label) into the draft.
    touchAt('touchstart');
    touchAt('touchend');
    aiRow.querySelector('[data-quick-reply]').click();
    await flush();
    const insertedDraft = input.value;
    answer.remove();
    acceptReply(chat, insertedDraft + ' with notes');
    const feedback = JSON.parse(localStorage.getItem('cretli-quick-reply-v1:test-feedback'));
    if (feedback?.next.edited !== 1) throw new Error('Expected the edited AI reply to be attributed once');
    // Reopen with the refresh endpoint answering an error: the cache is kept (ready), then a
    // failed refresh without cache shows the error placeholder.
    controller.toggle();
    await settle();
    const reopen = snapshot();
    respond(2, 200, { ok: true, source: 'error', suggestions: [],
      issue: { label: 'Gemini', status: 429, kind: 'limit', tab: 'chat-quick-replies' } });
    await flush();
    const afterErrorWithCache = snapshot();
    // Retry from the warning, then fail the next refresh without cached items.
    aiRow.querySelector('cr-bar-button[data-ai-quick-reply-refresh]').click();
    await settle();
    respond(3, 200, { ok: true, suggestions: [] });
    await flush();
    const empty = snapshot();
    refreshButton.click();
    await settle();
    respond(4, 500, { ok: false, error: 'boom' });
    await flush();
    const error = snapshot();
    refreshButton.click();
    await settle();
    respond(5, 200, { ok: true, source: 'unavailable', reason: 'http_only', suggestions: [] });
    await flush();
    const subscription = snapshot();
    refreshButton.click();
    await settle();
    respond(6, 200, { ok: true, source: 'error', suggestions: [],
      issue: { label: 'Claude API', status: 401, kind: 'auth', tab: 'harness-claude-keys' } });
    await flush();
    const auth = snapshot();
    // Closing collapses the reserved row only once the drawer has slid away.
    controller.toggle();
    await settle();
    await new Promise((r) => setTimeout(r, 300));
    const closed = snapshot();
    const requestCount = requests.length;
    localStorage.setItem('cretli-local-reply-saving', 'on');
    feedback.confidence = { test: { active: true, hits: Array(30).fill(1) } };
    localStorage.setItem('cretli-quick-reply-v1:test-feedback', JSON.stringify(feedback));
    setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: {
      enabled: true, provider: 'compare', smartPair: true, comparison: [{ provider: 'openai', model: 'demo' }],
    } });
    container.append(answer);
    controller.toggle();
    await settle();
    const localIndex = requests.findIndex(req => req.url.includes('localStep=test'));
    if (localIndex < 0) throw new Error('Missing local prediction request');
    respond(localIndex, 200, { ok: true, source: 'local_step', step: 'test', suggestions: [], items: [] });
    await flush();
    const more = aiRow.querySelector('cr-bar-button[data-ai-quick-reply-refresh]');
    if (!more || !snapshot().aiTexts.includes('Run the tests')) throw new Error('Missing local suggestions');
    more.click();
    await settle();
    if (!requests.some(req => req.url.endsWith('/refresh') && requests.indexOf(req) >= requestCount)) throw new Error('No manual AI call');
    return { order, closedInitially, loading, skeletonsClickable, ready, refreshing, requestsWhileBusy, refreshed, longPress, draftAfterLongPress, insertedDraft, reopen, afterErrorWithCache, empty, error, subscription, auth, closed, requestCount };
  }, {
    viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.order, ['chat-mobile-menu-status', 'chat-mobile-quick-multi', 'chat-mobile-ai-replies', 'chat-mobile-quick-replies', 'chat-mobile-action-row']);
  assert.equal(result.closedInitially.hidden, true, 'no cache and closed: AI row reserves no space');
  assert.deepEqual(result.closedInitially.staticTexts, ['Yes', 'No', 'Continue']);

  assert.equal(result.loading.open, true);
  assert.equal(result.loading.state, 'loading');
  assert.equal(result.loading.busy, 'true');
  assert.equal(result.loading.skeletons, 3);
  assert.equal(result.loading.refreshDisabled, true);
  assert.equal(result.skeletonsClickable, false);

  assert.equal(result.ready.state, 'ready');
  assert.equal(result.ready.busy, 'false');
  assert.equal(result.ready.refreshDisabled, false);
  assert.deepEqual(result.ready.aiTexts, ['Run the tests'], 'duplicate of a static reply is dropped from the AI row');
  assert.deepEqual(result.ready.staticTexts, ['Yes', 'No', 'Continue']);
  // The chip shows the label with the icon of its mode; the tooltip explains the suggestion.
  assert.deepEqual(result.ready.aiLabels, ['Tests']);
  assert.deepEqual(result.ready.aiModes, ['verify']);
  assert.deepEqual(result.ready.aiIcons, ['mdi mdi-check-decagram-outline chat-mobile-quick-reply-ai-icon']);
  assert.match(result.ready.aiTitles[0], /agent edited files/);
  assert.match(result.ready.aiTitles[0], /fast-model/);
  assert.match(result.ready.aiTitles[0], /^(Why this suggestion\?|Dlaczego ta propozycja\?)\n/);

  assert.equal(result.refreshing.method, 'POST');
  assert.match(result.refreshing.url, /\/api\/chats\/ai-row-chat\/quick-replies\/refresh$/);
  assert.equal(result.refreshing.open, true, 'refresh keeps the drawer open');
  assert.equal(result.refreshing.draft, '', 'refresh does not insert a reply');
  assert.equal(result.refreshing.refreshDisabled, true);
  assert.equal(result.refreshing.busy, 'true');
  assert.deepEqual(result.refreshing.aiTexts, ['Run the tests'], 'the cache stays visible while refreshing');
  assert.equal(result.requestsWhileBusy, 2, 'a disabled refresh button starts no request');

  assert.deepEqual(result.refreshed.aiTexts, ['Open a PR', 'Run the tests', 'Check for regressions']);
  assert.deepEqual(result.refreshed.aiLabels, ['PR', 'Run the tests', 'Check for regressions']);
  assert.deepEqual(result.refreshed.aiIcons.slice(0, 1), ['mdi mdi-arrow-right-circle-outline chat-mobile-quick-reply-ai-icon']);
  // Holding past the multi-select hold shows the reason and leaves the chip unselected.
  assert.equal(result.longPress.hidden, false, 'a very long press shows the explanation');
  assert.match(result.longPress.text, /tests passed/);
  assert.equal(result.longPress.buttons, 2);
  assert.equal(result.longPress.remaining, 0);
  assert.equal(result.draftAfterLongPress, '', 'a long press does not insert the reply');
  assert.equal(result.refreshed.refreshDisabled, false);
  assert.equal(result.insertedDraft, 'Open a PR');

  assert.equal(result.reopen.state, 'ready', 'cache is shown immediately on reopen');
  assert.equal(result.afterErrorWithCache.state, 'ready');
  assert.match(result.afterErrorWithCache.placeholder, /Gemini.*429/);
  assert.deepEqual(result.afterErrorWithCache.aiTexts, ['Open a PR']);
  assert.equal(result.empty.state, 'empty');
  assert.ok(['No suggestions', 'Brak propozycji'].includes(result.empty.placeholder), result.empty.placeholder);
  assert.equal(result.empty.refreshDisabled, false);
  assert.equal(result.error.state, 'error');
  assert.ok(result.error.placeholder.length > 0);
  assert.equal(result.error.refreshDisabled, false);
  assert.equal(result.closed.hidden, true, 'reserved row collapses after the drawer closed');
  assert.match(result.subscription.placeholder, /Ollam.*API/);
  assert.match(result.auth.placeholder, /Claude API.*401.*API/);
  assert.equal(result.requestCount, 7);

  // Static chips keep their exact coordinates through loading, ready, refresh, empty and error.
  for (const name of ['ready', 'refreshing', 'refreshed', 'reopen', 'afterErrorWithCache', 'empty', 'error']) {
    for (const edge of ['first', 'last']) {
      for (let i = 0; i < 2; i++) {
        assert.ok(Math.abs(result[name].rects[edge][i] - result.loading.rects[edge][i]) <= 1,
          `${name} ${edge}: ${JSON.stringify(result[name].rects)} vs loading ${JSON.stringify(result.loading.rects)}`);
      }
    }
  }
});

test('AI settings in the client: staticOnly turns the AI row off and the count caps the AI items', () => {
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: true, layout: 'staticOnly' } });
  assert.equal(isChatQuickRepliesAiEnabled(), false);
  assert.equal(getAiQuickReplyLayout(), 'staticOnly');
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: true, count: 2 } });
  assert.equal(isChatQuickRepliesAiEnabled(), true);
  assert.equal(getAiQuickReplyLayout(), 'rows', 'old settings keep the two-row layout');
  const chat = { id: 'count-items' };
  setCachedAiQuickReplies(chat.id, ['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
  assert.deepEqual(getAiQuickReplyItems(chat).map((item) => item.text), ['One', 'Two']);
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: true, count: 6 } });
  assert.equal(getAiQuickReplyItems(chat).length, 6);
  setCachedAiQuickReplies(chat.id, []);
});

test('drawer layout single puts AI chips after the static ones; staticOnly never calls the API', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const requests = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, init = {}) => {
      const href = String(url);
      if (!href.includes('/quick-replies')) return realFetch(url, init);
      requests.push(href);
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        suggestions: ['Run the tests', 'Open a PR'],
        items: [
          { mode: 'verify', label: 'Tests', text: 'Run the tests', basis: 'edited files' },
          { mode: 'next', label: 'PR', text: 'Open a PR', basis: 'done' },
        ],
        meta: { model: 'fast-model' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    };
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const { setChatQuickRepliesSettings } = await import(new URL('../features/chat/chatQuickReplies.js', viewUrl));
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
    };
    const mount = (id) => {
      const pane = document.createElement('div');
      pane.className = 'active';
      const wrap = document.createElement('div');
      const container = document.createElement('div');
      const input = document.createElement('textarea');
      document.body.append(pane);
      pane.append(wrap, input);
      wrap.append(container);
      pane._sendBar = { input, focusInput: () => input.focus(), submit: () => {} };
      const controller = mountChatMobileOverscrollActions({ chat: { id }, pane, container, viewportWrap: wrap });
      return { controller, wrap };
    };

    setChatQuickRepliesSettings({ enabled: true, replies: ['Yes', 'No'], aiSuggestions: { enabled: true, layout: 'single' } });
    const single = mount('single-chat');
    single.controller.toggle();
    await settle();
    const singleRow = single.wrap.querySelector('.chat-mobile-quick-replies');
    const singleDrawer = single.wrap.querySelector('.chat-mobile-overscroll-actions');
    const singleResult = {
      chips: [...singleRow.querySelectorAll('[data-quick-reply]')].map((el) => `${el.dataset.quickReplySource}:${el.dataset.quickReply}`),
      refreshLast: singleRow.lastElementChild?.lastElementChild?.matches?.('[data-ai-quick-reply-refresh]') === true,
      aiRowInside: singleRow.contains(single.wrap.querySelector('.chat-mobile-ai-replies')),
      rowHidden: singleRow.hidden,
      drawerRows: [...singleDrawer.children].filter((el) => el.matches('.chat-mobile-ai-replies, .chat-mobile-quick-replies')).length,
      requests: requests.length,
    };

    setChatQuickRepliesSettings({ enabled: true, replies: ['Yes', 'No'], aiSuggestions: { enabled: true, layout: 'staticOnly' } });
    const before = requests.length;
    const staticOnly = mount('static-only-chat');
    staticOnly.controller.toggle();
    await settle();
    const staticResult = {
      requests: requests.length - before,
      aiHidden: staticOnly.wrap.querySelector('.chat-mobile-ai-replies').hidden,
      chips: [...staticOnly.wrap.querySelectorAll('[data-quick-reply]')].map((el) => el.dataset.quickReply),
    };
    return { singleResult, staticResult };
  }, {
    viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.singleResult.chips, ['static:Yes', 'static:No', 'ai:Run the tests', 'ai:Open a PR'], 'AI chips come after the static ones');
  assert.equal(result.singleResult.refreshLast, true, 'the refresh button closes the single row');
  assert.equal(result.singleResult.aiRowInside, true);
  assert.equal(result.singleResult.rowHidden, false);
  assert.equal(result.singleResult.drawerRows, 1, 'one chip row in the drawer');
  assert.equal(result.singleResult.requests, 1);
  assert.equal(result.staticResult.requests, 0, 'staticOnly does not fetch suggestions');
  assert.equal(result.staticResult.aiHidden, true);
  assert.deepEqual(result.staticResult.chips, ['Yes', 'No']);
});

const UI_SKILL_ID = 'project::skill::.agents/skills/cretli-ui/SKILL.md';
const ACTION_ITEMS = [
  { mode: 'action', action: { type: 'run_skill', skill: 'cretli-ui', skillId: UI_SKILL_ID }, label: 'UI rules', text: '@cretli-ui check the panel', basis: 'app_front/ edited' },
  { mode: 'action', action: { type: 'open_skill', skill: 'cretli-ui', skillId: UI_SKILL_ID, path: '.agents/skills/cretli-ui/SKILL.md' }, label: 'Open UI skill', text: 'cretli-ui', basis: 'skill area' },
  { mode: 'action', action: { type: 'update_docs', path: 'docs/quick-replies.md' }, label: 'Docs', text: 'Update docs/quick-replies.md', basis: 'code without docs' },
];

/** Minimal send bar for node: records inserts and submits. */
function fakeSendBar() {
  const input = {
    value: '', disabled: false, readOnly: false,
    dispatchEvent() { return true; },
    setSelectionRange() {},
  };
  const bar = { input, submits: 0, submit() { bar.submits += 1; }, focusInput() {} };
  return bar;
}

test('action items: kept with their action, unusable actions dropped, why text names the type and target', () => {
  setChatQuickRepliesSettings({ enabled: true, replies: ['Yes'], aiSuggestions: { enabled: true, count: 6 } });
  const chat = { id: 'action-items' };
  setCachedAiQuickReplies(chat.id, [], {
    items: [
      ...ACTION_ITEMS,
      // run_skill without a registry id and an unknown type are never shown as plain replies.
      { mode: 'action', action: { type: 'run_skill', skill: 'ghost' }, label: 'Ghost', text: '@ghost go', basis: '' },
      { mode: 'action', action: { type: 'run_command' }, label: 'Rm', text: 'rm -rf', basis: '' },
      { mode: 'action', label: 'No action', text: 'Nothing', basis: '' },
    ],
    meta: { model: 'fast-model' },
  });
  const items = getAiQuickReplyItems(chat);
  assert.deepEqual(items.map((item) => item.action?.type), ['run_skill', 'open_skill', 'update_docs']);
  assert.deepEqual(items[0].action, ACTION_ITEMS[0].action);
  const why = describeAiQuickReply(items[2]).split('\n');
  assert.ok(why[1].endsWith('Update the docs') || why[1].endsWith('Zaktualizuj dokumentację'), why[1]);
  assert.ok(why[2].endsWith('docs/quick-replies.md'), why[2]);
  assert.ok(why[3].endsWith('code without docs'), why[3]);
  assert.deepEqual(Object.keys(AI_QUICK_REPLY_ACTION_ICONS).sort(), ['archive_chat', 'create_todo', 'integrate_todo', 'open_skill', 'restart_server', 'run_skill', 'update_docs', 'update_skill']);
  setCachedAiQuickReplies(chat.id, []);
});

test('action click: run_skill registers the skill so consumeSelectedSkillIds returns its id; nothing is sent', () => {
  // "Send immediately" is on: an action click still only fills the draft.
  setChatQuickRepliesSettings({ enabled: true, sendImmediately: true, aiSuggestions: { enabled: true } });
  const navigations = [];
  const deps = { registerSkill: registerPickedSkill, navigate: (intent, options) => { navigations.push([intent, options]); } };
  const bar = fakeSendBar();
  assert.equal(applyAiQuickReplyAction(bar, ACTION_ITEMS[0], deps), true);
  assert.equal(bar.input.value, '@cretli-ui check the panel');
  assert.equal(bar.submits, 0);
  assert.deepEqual(consumeSelectedSkillIds(bar.input.value), [UI_SKILL_ID]);
  assert.deepEqual(consumeSelectedSkillIds(bar.input.value), [], 'a selection belongs to one send');

  // open_skill navigates to the Files panel and inserts nothing.
  const openBar = fakeSendBar();
  assert.equal(applyAiQuickReplyAction(openBar, ACTION_ITEMS[1], deps), true);
  assert.equal(openBar.input.value, '');
  assert.deepEqual(navigations, [[{ panel: 'files', query: { path: '.agents/skills/cretli-ui/SKILL.md' } }, { explicit: true }]]);
  assert.deepEqual(consumeSelectedSkillIds('@cretli-ui'), [], 'open_skill does not pick the skill');

  // Other types insert their request; a read-only draft or a missing action does nothing.
  const docsBar = fakeSendBar();
  assert.equal(applyAiQuickReplyAction(docsBar, ACTION_ITEMS[2], deps), true);
  assert.equal(docsBar.input.value, 'Update docs/quick-replies.md');
  assert.equal(docsBar.submits, 0);
  const locked = fakeSendBar();
  locked.input.readOnly = true;
  assert.equal(applyAiQuickReplyAction(locked, ACTION_ITEMS[0], deps), false);
  assert.deepEqual(consumeSelectedSkillIds('@cretli-ui'), [], 'a refused click registers nothing');
  assert.equal(applyAiQuickReplyAction(fakeSendBar(), { mode: 'next', text: 'x' }, deps), false);
  assert.equal(registerPickedSkill('', 'id'), false);
  setChatQuickRepliesSettings({ enabled: true, aiSuggestions: { enabled: true } });
});

test('drawer: action chips show a per-type icon; run_skill click feeds selectedSkillIds, open_skill navigates', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, init = {}) => {
      const href = String(url);
      if (!href.includes('/quick-replies')) return realFetch(url, init);
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        suggestions: args.map((item) => item.text),
        items: args,
        meta: { model: 'fast-model' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    };
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const { setChatQuickRepliesSettings } = await import(new URL('../features/chat/chatQuickReplies.js', viewUrl));
    const { consumeSelectedSkillIds } = await import(new URL('../features/sendBar/sendBarContextPicker.js', viewUrl));
    const { setSharedSpaNavigation } = await import(new URL('../app/appShell/spaNavigationBridge.js', viewUrl));
    const navigations = [];
    setSharedSpaNavigation({ navigate: async (intent, options) => { navigations.push({ intent, options }); }, replaceCanonicalUrl() {} });
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
    };
    const pane = document.createElement('div');
    pane.className = 'active';
    const wrap = document.createElement('div');
    const container = document.createElement('div');
    const input = document.createElement('textarea');
    document.body.append(pane);
    pane.append(wrap, input);
    wrap.append(container);
    let submits = 0;
    pane._sendBar = { input, focusInput: () => input.focus(), submit: () => { submits += 1; } };
    setChatQuickRepliesSettings({ enabled: true, sendImmediately: true, replies: ['Yes'], aiSuggestions: { enabled: true, count: 6 } });
    const controller = mountChatMobileOverscrollActions({ chat: { id: 'action-chat' }, pane, container, viewportWrap: wrap });
    controller.toggle();
    await settle();
    const aiRow = wrap.querySelector('.chat-mobile-ai-replies');
    const chips = () => [...aiRow.querySelectorAll('[data-quick-reply]')];
    const rendered = chips().map((el) => ({
      mode: el.dataset.quickReplyMode,
      action: el.dataset.quickReplyAction || '',
      icon: el.querySelector('.mdi').className,
      title: el.title,
    }));
    chips().find((el) => el.dataset.quickReplyAction === 'run_skill').click();
    await settle();
    const draftAfterRunSkill = input.value;
    const selected = consumeSelectedSkillIds(input.value);
    input.value = '';
    controller.toggle();
    await settle();
    chips().find((el) => el.dataset.quickReplyAction === 'open_skill').click();
    await settle();
    return { rendered, draftAfterRunSkill, selected, draftAfterOpen: input.value, navigations, submits };
  }, {
    args: ACTION_ITEMS,
    viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.rendered.map((chip) => [chip.mode, chip.action]), [
    ['action', 'run_skill'], ['action', 'open_skill'], ['action', 'update_docs'],
  ]);
  assert.deepEqual(result.rendered.map((chip) => chip.icon), [
    'mdi mdi-play-circle-outline chat-mobile-quick-reply-ai-icon is-action',
    'mdi mdi-file-document-outline chat-mobile-quick-reply-ai-icon is-action',
    'mdi mdi-book-edit-outline chat-mobile-quick-reply-ai-icon is-action',
  ]);
  assert.match(result.rendered[2].title, /docs\/quick-replies\.md/);
  assert.match(result.rendered[2].title, /code without docs/);
  assert.equal(result.draftAfterRunSkill, '@cretli-ui check the panel');
  assert.deepEqual(result.selected, [UI_SKILL_ID], 'the send carries the skill id like a picker selection');
  assert.equal(result.draftAfterOpen, '', 'open_skill inserts nothing');
  assert.deepEqual(result.navigations, [{ intent: { panel: 'files', query: { path: '.agents/skills/cretli-ui/SKILL.md' } }, options: { explicit: true } }]);
  assert.equal(result.submits, 0, 'action chips never send, even with "send immediately" on');
});

test('applyAiQuickReplyAction: archive mode archives through the dep and never touches the draft', async () => {
  const { applyAiQuickReplyAction } = await import('../app_front/features/chat/chatQuickReplies.js');
  let archived = 0;
  const sendBar = { input: { value: 'draft', disabled: false, readOnly: false } };
  const item = { mode: 'action', label: 'Archive', text: 'Archive', basis: '', model: '', action: { type: 'archive_chat', mode: 'archive' } };
  assert.equal(applyAiQuickReplyAction(sendBar, item, { archiveChat: () => { archived += 1; } }), true);
  assert.equal(archived, 1);
  assert.equal(sendBar.input.value, 'draft');
  assert.equal(applyAiQuickReplyAction(sendBar, item, {}), false);
});

test('applyAiQuickReplyAction: restart_server runs the restart dep and leaves the draft alone', async () => {
  const { applyAiQuickReplyAction } = await import('../app_front/features/chat/chatQuickReplies.js');
  let restarted = 0;
  const sendBar = { input: { value: 'draft', disabled: false, readOnly: false } };
  const item = { mode: 'action', label: 'Restart', text: 'Restart', basis: '', model: '', action: { type: 'restart_server' } };
  assert.equal(applyAiQuickReplyAction(sendBar, item, { restartServer: () => { restarted += 1; } }), true);
  assert.equal(restarted, 1);
  assert.equal(sendBar.input.value, 'draft');
  assert.equal(applyAiQuickReplyAction(sendBar, item, {}), false);
});

test('applyAiQuickReplyAction: integrate_todo hands its mode to the dep and leaves the draft alone', async () => {
  const { applyAiQuickReplyAction } = await import('../app_front/features/chat/chatQuickReplies.js');
  const modes = [];
  const sendBar = { input: { value: 'draft', disabled: false, readOnly: false } };
  const make = (mode) => ({ mode: 'action', label: 'Integrate', text: 'Integrate', basis: '', model: '', action: { type: 'integrate_todo', mode } });
  const deps = { integrateTodo: (mode) => { modes.push(mode); } };
  assert.equal(applyAiQuickReplyAction(sendBar, make('verify'), deps), true);
  assert.equal(applyAiQuickReplyAction(sendBar, make('smart_merge'), deps), true);
  assert.deepEqual(modes, ['verify', 'smart_merge']);
  assert.equal(sendBar.input.value, 'draft');
  assert.equal(applyAiQuickReplyAction(sendBar, make('smart_merge'), {}), false);
});

test('quick replies recover once from a dropped GET while the drawer stays open', async () => {
  let calls = 0;
  const fail = async () => { calls++; throw new TypeError('fetch failed'); };
  const recovered = await loadQuickRepliesWithRetry(() => calls ? Promise.resolve('ok') : fail(), () => true, 0);
  assert.equal(recovered, 'ok');
  await assert.rejects(loadQuickRepliesWithRetry(fail, () => true, 0), TypeError);
  assert.equal(calls, 3);
  let open = true;
  await assert.rejects(loadQuickRepliesWithRetry(fail, () => {
    const current = open;
    open = false;
    return current;
  }, 0), TypeError);
  assert.equal(calls, 4);
  await assert.rejects(loadQuickRepliesWithRetry(async () => {
    calls++;
    throw new DOMException('timeout', 'AbortError');
  }, () => true, 0), { name: 'AbortError' });
  assert.equal(calls, 5);
});
