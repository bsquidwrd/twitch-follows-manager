/**
 * Unfollow queue and history view (with css/queue.css and
 * js/views/queue-model.js, which holds the pure state logic).
 *
 * Flow: EVENTS.queueStart creates (or extends) a queue saved under KEYS.queue. For the current
 * channel the user opens https://www.twitch.tv/<login> in a new tab (or the Twitch app on mobile)
 * and unfollows there. When this page becomes visible again, Get Followed Channels with user_id
 * and broadcaster_id says whether the follow is gone: if so the channel is marked done,
 * EVENTS.unfollowed fires, and the queue moves on. Finished or ended queues go to KEYS.history.
 *
 * @param {HTMLElement} root  The #queue-view section. Render only inside it.
 * @param {import('../app.js').ViewContext} ctx
 */

import { AuthRequiredError } from '../auth.js';
import { EVENTS } from '../events.js';
import { KEYS, PREFIX } from '../storage.js';
import {
  STATUS,
  OUTCOME,
  addHistoryEntry,
  belongsTo,
  buildHistoryEntry,
  channelUrl,
  confirmUnfollowed,
  createCheckGate,
  currentChannel,
  hasActivity,
  historyCounts,
  isCurrent,
  isFinished,
  isStillFollowed,
  markHistoryUnfollowed,
  markOpened,
  markSkipped,
  normalizeChannels,
  parseHistory,
  parseQueueText,
  parseStoredQueue,
  planStart,
  progress,
  removeHistoryEntry,
  searchHistory,
} from './queue-model.js';

/** Wait this long after the page becomes visible before checking, so focus flapping settles. */
const CHECK_DEBOUNCE_MS = 600;
/** Automatic checks closer together than this are skipped; the Re-check button ignores it. */
const AUTO_CHECK_MIN_INTERVAL_MS = 3000;
/** Most history search results shown at once; a longer list asks for a narrower search. */
const SEARCH_LIMIT = 60;
/** Channel names shown on a collapsed history entry. */
const PREVIEW_NAMES = 4;

const STATUS_LABEL = {
  [STATUS.pending]: 'Pending',
  [STATUS.done]: 'Unfollowed',
  [STATUS.skipped]: 'Skipped',
};

const OUTCOME_LABEL = {
  [OUTCOME.unfollowed]: 'Unfollowed',
  [OUTCOME.skipped]: 'Skipped',
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/**
 * Small element builder: el('p', { className: 'x', text: 'hi' }, child1, child2).
 * Text always goes through textContent; attributes through setAttribute.
 */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'text') node.textContent = value;
    else if (name === 'className') node.className = value;
    else if (name === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.filter(Boolean));
  return node;
}

function avatar(url, size) {
  if (!url) {
    return el('span', { className: 'queue-avatar queue-avatar-empty', 'aria-hidden': 'true' });
  }
  return el('img', {
    className: 'queue-avatar',
    src: url,
    alt: '',
    width: size,
    height: size,
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
  });
}

function newId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

export function initQueueView(root, ctx) {
  const { signal } = ctx;

  /** @type {import('./queue-model.js').Queue | null} */
  let queue = null;
  /** @type {import('./queue-model.js').HistoryEntry[]} */
  let history = [];
  /** Channels waiting on the replace / add choice. */
  let pendingStart = null;
  /** In-memory state of the current channel's follow check. */
  let check = { channelId: null, state: 'idle', message: '' };
  const checks = createCheckGate({ minIntervalMs: AUTO_CHECK_MIN_INTERVAL_MS });
  let checkTimer = null;
  let lastSummary = '';
  let saveWarned = false;
  /** Last value sent with EVENTS.queueActive. */
  let announcedActive = false;
  /** History entries (and their skipped lists) the user has expanded, kept across re-renders. */
  const openEntries = new Set();

  const announcer = el('p', { className: 'queue-sr-only', role: 'status', 'aria-live': 'polite' });
  const queuePanel = el('section', { className: 'queue-panel', 'aria-labelledby': 'queue-heading' });
  const historyPanel = el('section', { className: 'queue-history', 'aria-labelledby': 'queue-history-heading' });
  // The search box lives outside the re-rendered part, so typing never loses focus or the caret.
  const historySearch = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'search',
      id: 'history-search',
      className: 'history-input',
      placeholder: 'Display name or login',
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
    })
  );
  const historySearchField = el(
    'div',
    { className: 'history-search' },
    el('label', { className: 'history-label', for: 'history-search', text: 'Search history' }),
    historySearch,
  );
  const historyStatus = el('p', { className: 'history-status', role: 'status' });
  const historyBody = el('div', { className: 'history-body' });
  historyPanel.append(
    el(
      'div',
      { className: 'history-header' },
      el('h2', { id: 'queue-history-heading', className: 'queue-heading', tabindex: '-1', text: 'History' }),
      historySearchField,
    ),
    historyStatus,
    historyBody,
  );
  root.replaceChildren(announcer, queuePanel, historyPanel);

  function announce(message) {
    // Clearing first makes screen readers repeat an identical message.
    announcer.textContent = '';
    setTimeout(() => {
      if (!signal.aborted) announcer.textContent = message;
    }, 50);
  }

  function isQuietStop(error) {
    return signal.aborted || error instanceof AuthRequiredError || error?.name === 'AbortError';
  }

  // Storage.

  function warnSaveFailed(ok) {
    if (!ok && !saveWarned) {
      saveWarned = true;
      ctx.notify('Could not save to this browser\'s storage. The queue will be lost if you reload the page.', {
        error: true,
      });
    }
  }

  /**
   * False once the session is gone (Clear all here or in another tab), so a check that resolves
   * late can never write app data back after Clear all emptied storage.
   */
  function canSave() {
    return !signal.aborted && ctx.storage.keys().includes(KEYS.auth);
  }

  function saveQueue() {
    if (!canSave()) return;
    if (queue) {
      warnSaveFailed(ctx.storage.set(KEYS.queue, queue));
    } else {
      ctx.storage.remove(KEYS.queue);
    }
  }

  function saveHistory() {
    if (!canSave()) return;
    warnSaveFailed(ctx.storage.set(KEYS.history, history));
  }

  /** storage.get returns the fallback for missing and unparseable values alike; keys() tells them apart. */
  function readStored(key) {
    const missing = Symbol('missing');
    const value = ctx.storage.get(key, missing);
    if (value !== missing) return { present: true, value };
    return { present: ctx.storage.keys().includes(key), value: undefined };
  }

  function loadHistory({ quiet = false } = {}) {
    const stored = readStored(KEYS.history);
    if (!stored.present) return;
    const { entries, dropped } = parseHistory(stored.value);
    history = entries;
    if (dropped > 0 && !quiet) {
      saveHistory();
      ctx.notify('Some saved queue history could not be read and was removed.', { error: true });
    }
  }

  /** Re-reads history before changing it, so a write never drops entries another tab added. */
  function refreshHistory() {
    if (!saveWarned) loadHistory({ quiet: true });
  }

  function loadQueue() {
    const stored = readStored(KEYS.queue);
    if (!stored.present) return;
    const parsed = parseStoredQueue(stored.value);
    if (parsed.error) {
      queue = null;
      ctx.storage.remove(KEYS.queue);
      ctx.notify('Your saved unfollow queue could not be read and was discarded.', { error: true });
      return;
    }
    // A queue saved by another Twitch account on this browser is left in storage but not used.
    queue = belongsTo(parsed.queue, ctx.user.id) ? parsed.queue : null;
    if (queue && isFinished(queue)) {
      // Finished but not yet moved to history (for example the tab closed mid-save).
      finishQueue({ quiet: true });
    }
  }

  // Other tabs.

  function sameQueue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /** Points the check state at the current channel when the current channel changed. */
  function syncCheckState() {
    const id = (queue && currentChannel(queue)?.id) ?? null;
    if (id !== check.channelId) {
      check = { channelId: id, state: queue?.openedId === id && id !== null ? 'opened' : 'idle', message: '' };
    }
  }

  /** Takes over a queue another tab saved (or null when that tab finished or ended it). */
  function adoptQueue(next) {
    if (next && !belongsTo(next, ctx.user.id)) return;
    if (sameQueue(queue, next)) return;
    if (next && isFinished(next)) {
      queue = next;
      finishQueue({ quiet: true });
      return;
    }
    queue = next;
    if (!queue) {
      lastSummary = 'The queue was finished or ended in another tab. See history below.';
      check = { channelId: null, state: 'idle', message: '' };
      if (startPending()) return;
    }
    syncCheckState();
    renderQueue();
  }

  /**
   * A removed queue key means another tab finished or ended the queue, or ran Clear all. Clear all
   * also removes the session, and the auth layer ends this tab's session for that, so the removal
   * is only adopted while a session is still stored.
   */
  function adoptRemovedQueue() {
    if (signal.aborted || !queue || !ctx.storage.keys().includes(KEYS.auth)) return;
    adoptQueue(null);
  }

  /** Re-reads the stored queue, for example when the tab becomes visible again. */
  function syncQueueFromStorage() {
    // After a failed save, storage does not hold this tab's queue, so it is not a source of truth.
    if (saveWarned || signal.aborted) return;
    const stored = readStored(KEYS.queue);
    if (!stored.present) {
      adoptRemovedQueue();
      return;
    }
    const parsed = parseStoredQueue(stored.value);
    if (!parsed.error) adoptQueue(parsed.queue);
  }

  function onStorage(event) {
    if (event.key === PREFIX + KEYS.queue) {
      if (event.newValue === null) {
        // Let the auth layer see a Clear all first; it removes the session in the same sweep.
        setTimeout(adoptRemovedQueue, 0);
        return;
      }
      const parsed = parseQueueText(event.newValue);
      if (!parsed.error) adoptQueue(parsed.queue);
    } else if (event.key === PREFIX + KEYS.history) {
      // Removed only by Clear all, which ends the session; nothing to adopt.
      if (event.newValue === null) return;
      let raw;
      try {
        raw = JSON.parse(event.newValue);
      } catch {
        return;
      }
      history = parseHistory(raw).entries;
      renderHistory();
    }
  }

  // Queue transitions.

  function setQueue(next, { focusCurrent = true } = {}) {
    const before = queue && currentChannel(queue)?.id;
    queue = next;
    if (queue && isFinished(queue)) {
      finishQueue();
      return;
    }
    saveQueue();
    const after = queue && currentChannel(queue)?.id;
    syncCheckState();
    renderQueue({ focusCurrent: focusCurrent && before !== after });
  }

  function finishQueue({ quiet = false, ended = false } = {}) {
    if (!queue) return;
    const finished = queue;
    queue = null;
    check = { channelId: null, state: 'idle', message: '' };
    const { done, skipped, pending } = progress(finished);
    if (hasActivity(finished)) {
      refreshHistory();
      history = addHistoryEntry(history, buildHistoryEntry(finished, { now: new Date() }));
      saveHistory();
      openEntries.add(finished.id);
      lastSummary = `${ended ? 'Queue ended' : 'Queue finished'}: ${plural(done, 'channel', 'channels')} unfollowed, ${
        plural(skipped + pending, 'channel', 'channels')
      } skipped. Saved to history below.`;
    } else {
      lastSummary = 'Queue ended. Nothing was unfollowed or skipped, so it was not saved to history.';
    }
    saveQueue();
    renderHistory();
    // The queue finished while the replace-or-add choice was showing: there is nothing left to add
    // to or replace, so the selected channels simply start a new queue.
    if (startPending({ prefix: quiet ? '' : lastSummary })) return;
    renderQueue({ focusCurrent: !quiet });
    if (!quiet) announce(lastSummary);
  }

  /** Starts the channels waiting on the replace-or-add choice, if any. */
  function startPending({ prefix = '' } = {}) {
    if (!pendingStart) return false;
    const channels = pendingStart;
    pendingStart = null;
    startQueue(channels, 'new', { prefix });
    return true;
  }

  function startQueue(channels, mode, { prefix = '' } = {}) {
    const plan = planStart(queue, channels, mode, { id: newId(), now: new Date(), userId: ctx.user.id });
    if (plan.added !== null) {
      announce(
        plan.added === 0 ? 'Those channels are already in the queue.' : `Added ${plural(plan.added, 'channel', 'channels')} to the queue.`,
      );
      setQueue(plan.queue, { focusCurrent: false });
      return;
    }
    if (plan.ended) {
      finishQueue({ quiet: true, ended: true });
    }
    lastSummary = '';
    setQueue(plan.queue);
    const { total } = progress(plan.queue);
    announce(`${prefix ? `${prefix} ` : ''}Queue started with ${plural(total, 'channel', 'channels')}.`);
  }

  function onQueueStart(event) {
    const channels = normalizeChannels(event.detail?.channels);
    if (channels.length === 0) {
      ctx.notify('No channels were selected for the unfollow queue.', { error: true });
      return;
    }
    if (queue) {
      pendingStart = channels;
      renderQueue();
      queuePanel.querySelector('.queue-choice-heading')?.focus();
    } else {
      startQueue(channels, 'new');
      queuePanel.querySelector('.queue-open')?.focus({ preventScroll: true });
    }
    queuePanel.scrollIntoView({ block: 'start' });
  }

  // Follow checks.

  async function runCheck({ manual = false } = {}) {
    const channel = queue && currentChannel(queue);
    if (!channel || !checks.tryStart(channel.id, { manual, now: Date.now() })) return;
    const queueId = queue.id;
    check = { channelId: channel.id, state: 'checking', message: '' };
    renderQueue();
    let followed;
    try {
      const body = await ctx.api.get(
        '/channels/followed',
        { user_id: ctx.user.id, broadcaster_id: channel.id },
        { signal },
      );
      followed = isStillFollowed(body, channel.id);
    } catch (error) {
      if (isQuietStop(error)) return;
      // The user may have skipped this channel or replaced the queue while the check ran.
      if (!isCurrent(queue, channel.id)) return;
      check = { channelId: channel.id, state: 'error', message: error.message };
      ctx.notify(`Could not check whether you still follow ${channel.displayName}: ${error.message}`, { error: true });
      renderQueue();
      return;
    } finally {
      checks.finish(channel.id);
    }
    if (signal.aborted) return;

    if (followed) {
      if (isCurrent(queue, channel.id)) {
        check = { channelId: channel.id, state: 'followed', message: '' };
        announce(`You still follow ${channel.displayName}.`);
        renderQueue();
      }
      return;
    }

    ctx.bus.dispatchEvent(new CustomEvent(EVENTS.unfollowed, { detail: { ids: [channel.id] } }));
    // Look the channel up in the queue as it is now, not as it was when the check started.
    const replaced = queue?.id !== queueId;
    const { queue: next, outcome } = confirmUnfollowed(queue, channel.id);
    if (outcome === 'done') {
      const upcoming = currentChannel(next);
      // When this was the last channel the finish summary is announced instead.
      if (upcoming) {
        const stats = progress(next);
        announce(`Unfollowed ${channel.displayName}. Next: ${upcoming.displayName}, ${stats.position} of ${stats.total}.`);
      }
      setQueue(next);
    } else if (outcome === 'upgraded') {
      // Skipped while the check ran, but the unfollow went through: record it as unfollowed.
      announce(`${channel.displayName} was unfollowed, so it is marked as unfollowed instead of skipped.`);
      setQueue(next, { focusCurrent: false });
    }
    if (replaced) {
      // The queue the check started under finished or was replaced meanwhile; fix its saved
      // history entry quietly.
      refreshHistory();
      const updated = markHistoryUnfollowed(history, queueId, channel.id);
      if (updated.changed) {
        history = updated.entries;
        saveHistory();
        renderHistory();
      }
    }
  }

  function scheduleAutoCheck() {
    clearTimeout(checkTimer);
    if (document.visibilityState !== 'visible') return;
    // Another tab may have moved the queue on while this one was hidden.
    syncQueueFromStorage();
    if (!queue?.openedId) return;
    checkTimer = setTimeout(() => {
      if (queue?.openedId && queue.openedId === currentChannel(queue)?.id && document.visibilityState === 'visible') {
        runCheck();
      }
    }, CHECK_DEBOUNCE_MS);
  }

  // Actions.

  function onOpen(channel) {
    lastSummary = '';
    if (!queue) return;
    check = { channelId: channel.id, state: 'opened', message: '' };
    const next = markOpened(queue, channel.id);
    queue = next;
    saveQueue();
    // Defer the re-render so the browser follows the link before the element is replaced.
    setTimeout(() => renderQueue(), 0);
  }

  function onSkip(channel) {
    if (!queue) return;
    const next = markSkipped(queue, channel.id);
    const upcoming = currentChannel(next);
    // When this was the last channel the finish summary is announced instead.
    if (upcoming) announce(`Skipped ${channel.displayName}. Next: ${upcoming.displayName}.`);
    setQueue(next);
  }

  function onEnd() {
    if (!queue) return;
    const ok = window.confirm(
      'End this queue now? Channels you have not reached yet are saved to history as skipped.',
    );
    if (ok) finishQueue({ ended: true });
  }

  function onDeleteEntry(entry) {
    const ok = window.confirm(`Delete the queue from ${dateFormat.format(new Date(entry.finishedAt))} from history?`);
    if (!ok) return;
    refreshHistory();
    history = removeHistoryEntry(history, entry.id);
    openEntries.delete(entry.id);
    saveHistory();
    renderHistory();
    announce('History entry deleted.');
    historyPanel.querySelector('h2')?.focus();
  }

  // Rendering.

  /** Re-renders, keeping focus on the same control when it still exists. */
  function preservingFocus(panel, build, { focusSelector } = {}) {
    const active = document.activeElement;
    const key = active instanceof HTMLElement && panel.contains(active) ? active.dataset.focusKey : undefined;
    const hadFocus = active === document.body || active === null || root.contains(active);
    panel.replaceChildren(...build());
    if (focusSelector && hadFocus) {
      panel.querySelector(focusSelector)?.focus();
    } else if (key) {
      panel.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
    }
  }

  function renderQueue({ focusCurrent = false } = {}) {
    if (signal.aborted) return;
    // Before rendering, so the follow list has collapsed or expanded by the time focus scrolls.
    const active = queue !== null;
    if (active !== announcedActive) {
      announcedActive = active;
      ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueActive, { detail: { active } }));
    }
    preservingFocus(queuePanel, buildQueue, {
      focusSelector: focusCurrent ? (queue ? '.queue-open' : '#queue-heading') : undefined,
    });
  }

  function buildQueue() {
    const heading = el('h2', { id: 'queue-heading', className: 'queue-heading', tabindex: '-1', text: 'Unfollow queue' });
    const parts = [heading];

    if (pendingStart) {
      parts.push(buildChoice());
    }

    if (!queue) {
      parts.push(
        el('p', { className: 'placeholder', text: lastSummary || 'Select channels in the list and start a queue to work through unfollowing them one at a time.' }),
      );
      return parts;
    }

    const channel = currentChannel(queue);
    const stats = progress(queue);
    parts.push(
      el('p', { className: 'queue-progress-text', text: `Channel ${stats.position} of ${stats.total}` }),
      el('progress', {
        className: 'queue-progress',
        max: stats.total,
        value: stats.done + stats.skipped,
        'aria-label': `${stats.done + stats.skipped} of ${stats.total} channels handled`,
      }),
      el('p', {
        className: 'queue-counts',
        text: `${stats.done} unfollowed, ${stats.skipped} skipped, ${stats.pending} left`,
      }),
    );
    // While the replace-or-add choice shows, the channel controls are hidden so the queue cannot
    // be skipped or ended underneath the choice.
    if (channel && !pendingStart) parts.push(buildCurrent(channel));
    parts.push(buildList());
    return parts;
  }

  function buildChoice() {
    const count = pendingStart.length;
    const left = queue ? progress(queue).pending : 0;
    const box = el(
      'div',
      { className: 'queue-choice', role: 'group', 'aria-labelledby': 'queue-choice-heading' },
      el('h3', { id: 'queue-choice-heading', className: 'queue-choice-heading', tabindex: '-1', text: 'A queue is already in progress' }),
      el('p', {
        text: `It has ${plural(left, 'channel', 'channels')} left. Add the ${plural(count, 'selected channel', 'selected channels')} to it, or replace it? Replacing saves the current queue to history.`,
      }),
    );
    const add = el('button', { type: 'button', className: 'button button-primary', dataset: { focusKey: 'choice-add' }, text: 'Add to queue' });
    const replace = el('button', { type: 'button', className: 'button', dataset: { focusKey: 'choice-replace' }, text: 'Replace queue' });
    const cancel = el('button', { type: 'button', className: 'button', dataset: { focusKey: 'choice-cancel' }, text: 'Cancel' });
    const choose = (mode) => {
      const channels = pendingStart;
      pendingStart = null;
      if (mode === 'cancel') {
        renderQueue({ focusCurrent: true });
        return;
      }
      startQueue(channels, mode);
      (queuePanel.querySelector('.queue-open') ?? queuePanel.querySelector('#queue-heading'))?.focus();
    };
    add.addEventListener('click', () => choose('add'));
    replace.addEventListener('click', () => choose('replace'));
    cancel.addEventListener('click', () => choose('cancel'));
    box.append(el('div', { className: 'queue-actions' }, add, replace, cancel));
    return box;
  }

  function checkMessage(channel) {
    const state = check.channelId === channel.id ? check.state : 'idle';
    switch (state) {
      case 'opened':
        return 'Unfollow on Twitch, then come back here. Ink Sweep checks automatically when you return.';
      case 'checking':
        return 'Checking whether you still follow this channel...';
      case 'followed':
        return 'You still follow this channel. Unfollow on Twitch and come back, re-check, or skip it.';
      case 'error':
        return 'The follow check failed. Try Re-check, or skip this channel.';
      default:
        return 'Open the channel on Twitch, unfollow it there, then come back to this page.';
    }
  }

  function buildCurrent(channel) {
    const opened = queue.openedId === channel.id;
    const state = check.channelId === channel.id ? check.state : 'idle';
    const busy = state === 'checking';

    const open = el('a', {
      className: opened ? 'button queue-open' : 'button button-primary queue-open',
      href: channelUrl(channel.login),
      target: '_blank',
      rel: 'noopener noreferrer',
      'aria-label': `${opened ? 'Open again' : 'Open channel'}: ${channel.displayName} on Twitch (opens in a new tab)`,
      dataset: { focusKey: 'open' },
      text: opened ? 'Open again' : 'Open channel',
    });
    open.addEventListener('click', () => onOpen(channel));
    open.addEventListener('auxclick', (event) => {
      if (event.button === 1) onOpen(channel);
    });
    // Right-click or a long-press on mobile, for "Open in new tab" from the menu.
    open.addEventListener('contextmenu', () => onOpen(channel));

    const recheck = el('button', {
      type: 'button',
      className: state === 'followed' || state === 'error' ? 'button button-primary' : 'button',
      disabled: busy,
      dataset: { focusKey: 'recheck' },
      'aria-label': `Re-check whether you still follow ${channel.displayName}`,
      text: busy ? 'Checking...' : 'Re-check',
    });
    recheck.addEventListener('click', () => runCheck({ manual: true }));

    const skip = el('button', {
      type: 'button',
      className: 'button',
      dataset: { focusKey: 'skip' },
      'aria-label': `Skip ${channel.displayName}`,
      text: 'Skip',
    });
    skip.addEventListener('click', () => onSkip(channel));

    const end = el('button', { type: 'button', className: 'button button-danger', dataset: { focusKey: 'end' }, text: 'End queue' });
    end.addEventListener('click', onEnd);

    return el(
      'div',
      { className: 'queue-current' },
      el(
        'div',
        { className: 'queue-current-channel' },
        avatar(channel.profileImageUrl, 72),
        el(
          'div',
          { className: 'queue-current-names' },
          el('h3', { className: 'queue-current-name', text: channel.displayName }),
          channel.displayName.toLowerCase() !== channel.login.toLowerCase()
            ? el('p', { className: 'queue-login', text: channel.login })
            : null,
        ),
      ),
      el('p', { className: `queue-status queue-status-${state}`, text: checkMessage(channel) }),
      el('div', { className: 'queue-actions' }, open, recheck, skip, end),
    );
  }

  function buildList() {
    const current = currentChannel(queue);
    const list = el('ol', { className: 'queue-list', 'aria-label': 'Channels in this queue' });
    for (const ch of queue.channels) {
      const isCurrent = current?.id === ch.id;
      list.append(
        el(
          'li',
          {
            className: `queue-item queue-item-${ch.status}${isCurrent ? ' is-current' : ''}`,
            'aria-current': isCurrent ? 'step' : undefined,
          },
          avatar(ch.profileImageUrl, 32),
          el('span', { className: 'queue-item-name', text: ch.displayName }),
          el('span', { className: `queue-badge queue-badge-${ch.status}`, text: isCurrent ? 'Current' : STATUS_LABEL[ch.status] }),
        ),
      );
    }
    return el('details', { className: 'queue-list-wrap', open: queue.channels.length <= 30 }, el('summary', { text: 'All channels in this queue' }), list);
  }

  function renderHistory() {
    if (signal.aborted) return;
    preservingFocus(historyBody, buildHistory);
  }

  function buildHistory() {
    // History is shared storage for this browser; show only the signed-in account's entries.
    const entries = history.filter((entry) => belongsTo(entry, ctx.user.id));
    historySearchField.hidden = entries.length === 0;
    if (entries.length === 0) {
      historySearch.value = '';
      historyStatus.textContent = '';
      return [el('p', { className: 'placeholder', text: 'Finished queues show up here, so you can find and re-follow a channel later.' })];
    }
    const query = historySearch.value.trim();
    if (query) return buildSearchResults(entries, query);
    historyStatus.textContent = '';
    return [el('ul', { className: 'history-list' }, ...entries.map((entry) => el('li', {}, buildHistoryEntryCard(entry))))];
  }

  function buildSearchResults(entries, query) {
    const results = searchHistory(entries, query);
    if (results.length === 0) {
      historyStatus.textContent = `No channels in your history match "${query}".`;
      return [];
    }
    historyStatus.textContent =
      results.length > SEARCH_LIMIT
        ? `Showing the ${SEARCH_LIMIT} most recent of ${results.length} matches. Type more to narrow it down.`
        : plural(results.length, 'channel found', 'channels found');
    const shown = results.slice(0, SEARCH_LIMIT);
    return [
      buildHistoryChannels(shown, 'Search results', (ch) => `${OUTCOME_LABEL[ch.outcome]} ${dayFormat.format(new Date(ch.finishedAt))}`),
    ];
  }

  /** A collapsible block that stays open or closed across re-renders, remembered under `key`. */
  function buildDisclosure(key, className, summary, ...children) {
    const details = el('details', { className, open: openEntries.has(key) }, summary, ...children);
    details.addEventListener('toggle', () => {
      if (details.open) openEntries.add(key);
      else openEntries.delete(key);
    });
    return details;
  }

  /** One finished queue: what was unfollowed up front, what was skipped folded away. */
  function buildHistoryEntryCard(entry) {
    const { unfollowed: unfollowedCount, skipped: skippedCount } = historyCounts(entry);
    const unfollowed = entry.channels.filter((ch) => ch.outcome === OUTCOME.unfollowed);
    const skipped = entry.channels.filter((ch) => ch.outcome === OUTCOME.skipped);

    const names = unfollowed.slice(0, PREVIEW_NAMES).map((ch) => ch.displayName).join(', ');
    const more = unfollowedCount - PREVIEW_NAMES;
    const summary = el(
      'summary',
      { dataset: { focusKey: `entry-${entry.id}` } },
      el('span', { className: 'history-date', text: dateFormat.format(new Date(entry.finishedAt)) }),
      el('span', { className: 'history-counts', text: `${unfollowedCount} unfollowed, ${skippedCount} skipped` }),
      names ? el('span', { className: 'history-preview', text: more > 0 ? `${names}, and ${more} more` : names }) : null,
    );

    const del = el('button', {
      type: 'button',
      className: 'button button-danger',
      dataset: { focusKey: `delete-${entry.id}` },
      text: 'Delete from history',
    });
    del.addEventListener('click', () => onDeleteEntry(entry));

    return buildDisclosure(
      entry.id,
      'history-entry',
      summary,
      unfollowedCount > 0 ? buildHistoryChannels(unfollowed, 'Unfollowed channels') : null,
      skippedCount > 0
        ? buildDisclosure(
            `${entry.id}:skipped`,
            'history-skipped',
            el('summary', { dataset: { focusKey: `skipped-${entry.id}` }, text: plural(skippedCount, 'skipped channel', 'skipped channels') }),
            buildHistoryChannels(skipped, 'Skipped channels'),
          )
        : null,
      el('div', { className: 'queue-actions' }, del),
    );
  }

  /**
   * @param {import('./queue-model.js').HistoryChannel[]} channels
   * @param {string} label  Accessible name of the list.
   * @param {(ch: any) => string} [describe]  Extra line under the name.
   */
  function buildHistoryChannels(channels, label, describe) {
    const list = el('ul', { className: 'history-channels', 'aria-label': label });
    for (const ch of channels) {
      const gone = ch.outcome === OUTCOME.unfollowed;
      list.append(
        el(
          'li',
          { className: 'history-channel' },
          avatar(ch.profileImageUrl, 40),
          el(
            'div',
            { className: 'history-names' },
            el('span', { className: 'history-name', text: ch.displayName }),
            ch.displayName.toLowerCase() !== ch.login.toLowerCase() ? el('span', { className: 'history-detail', text: ch.login }) : null,
            describe ? el('span', { className: 'history-detail', text: describe(ch) }) : null,
          ),
          el('a', {
            className: 'history-link',
            href: channelUrl(ch.login),
            target: '_blank',
            rel: 'noopener noreferrer',
            'aria-label': `${gone ? 'Re-follow' : 'Open'} ${ch.displayName} on Twitch (opens in a new tab)`,
            text: gone ? 'Re-follow' : 'Open',
          }),
        ),
      );
    }
    return list;
  }

  // Wiring.

  loadHistory();
  loadQueue();
  syncCheckState();
  renderQueue();
  renderHistory();

  ctx.bus.addEventListener(EVENTS.queueStart, onQueueStart, { signal });
  historySearch.addEventListener('input', renderHistory);
  document.addEventListener('visibilitychange', scheduleAutoCheck, { signal });
  window.addEventListener('focus', scheduleAutoCheck, { signal });
  window.addEventListener('storage', onStorage, { signal });
  signal.addEventListener('abort', () => clearTimeout(checkTimer), { once: true });

  // Returning from the Twitch app on mobile often reloads the page; check right away if so.
  scheduleAutoCheck();
}
