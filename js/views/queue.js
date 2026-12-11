/**
 * Unfollow queue and history view. Owned by Phase 2B (with css/queue.css and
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
import { KEYS } from '../storage.js';
import {
  STATUS,
  OUTCOME,
  addChannels,
  addHistoryEntry,
  buildHistoryEntry,
  channelUrl,
  createQueue,
  currentChannel,
  hasActivity,
  historyCounts,
  isFinished,
  isStillFollowed,
  markDone,
  markOpened,
  markSkipped,
  normalizeChannels,
  parseHistory,
  parseQueue,
  progress,
  removeHistoryEntry,
} from './queue-model.js';

/** Wait this long after the page becomes visible before checking, so focus flapping settles. */
const CHECK_DEBOUNCE_MS = 600;
/** Automatic checks closer together than this are skipped; the Re-check button ignores it. */
const AUTO_CHECK_MIN_INTERVAL_MS = 3000;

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
  let checking = false;
  let lastAutoCheck = 0;
  let checkTimer = null;
  let lastSummary = '';
  let saveWarned = false;
  /** History entries the user has expanded, kept across re-renders. */
  const openEntries = new Set();

  const announcer = el('p', { className: 'queue-sr-only', role: 'status', 'aria-live': 'polite' });
  const queuePanel = el('section', { className: 'queue-panel', 'aria-labelledby': 'queue-heading' });
  const historyPanel = el('section', { className: 'queue-history', 'aria-labelledby': 'queue-history-heading' });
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

  function saveQueue() {
    if (queue) {
      warnSaveFailed(ctx.storage.set(KEYS.queue, queue));
    } else {
      ctx.storage.remove(KEYS.queue);
    }
  }

  function saveHistory() {
    warnSaveFailed(ctx.storage.set(KEYS.history, history));
  }

  /** storage.get returns the fallback for missing and unparseable values alike; keys() tells them apart. */
  function readStored(key) {
    const missing = Symbol('missing');
    const value = ctx.storage.get(key, missing);
    if (value !== missing) return { present: true, value };
    return { present: ctx.storage.keys().includes(key), value: undefined };
  }

  function loadHistory() {
    const stored = readStored(KEYS.history);
    if (!stored.present) return;
    const { entries, dropped } = parseHistory(stored.value);
    history = entries;
    if (dropped > 0) {
      saveHistory();
      ctx.notify('Some saved queue history could not be read and was removed.', { error: true });
    }
  }

  function loadQueue() {
    const stored = readStored(KEYS.queue);
    if (!stored.present) return;
    try {
      queue = parseQueue(stored.value);
    } catch {
      queue = null;
      ctx.storage.remove(KEYS.queue);
      ctx.notify('Your saved unfollow queue could not be read and was discarded.', { error: true });
      return;
    }
    if (isFinished(queue)) {
      // Finished but not yet moved to history (for example the tab closed mid-save).
      finishQueue({ quiet: true });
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
    if (after !== check.channelId) {
      check = { channelId: after ?? null, state: queue?.openedId === after ? 'opened' : 'idle', message: '' };
    }
    renderQueue({ focusCurrent: focusCurrent && before !== after });
  }

  function finishQueue({ quiet = false, ended = false } = {}) {
    if (!queue) return;
    const finished = queue;
    queue = null;
    check = { channelId: null, state: 'idle', message: '' };
    const { done, skipped, pending } = progress(finished);
    if (hasActivity(finished)) {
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
    renderQueue({ focusCurrent: !quiet });
    renderHistory();
    if (!quiet) announce(lastSummary);
  }

  function startQueue(channels, mode) {
    if (mode === 'add' && queue) {
      const { queue: next, added } = addChannels(queue, channels);
      announce(added === 0 ? 'Those channels are already in the queue.' : `Added ${plural(added, 'channel', 'channels')} to the queue.`);
      setQueue(next, { focusCurrent: false });
      return;
    }
    if (mode === 'replace' && queue) {
      finishQueue({ quiet: true, ended: true });
    }
    lastSummary = '';
    const next = createQueue(channels, { id: newId(), now: new Date() });
    setQueue(next);
    const { total } = progress(next);
    announce(`Queue started with ${plural(total, 'channel', 'channels')}.`);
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
    if (!channel || checking) return;
    if (!manual) {
      if (Date.now() - lastAutoCheck < AUTO_CHECK_MIN_INTERVAL_MS) return;
      lastAutoCheck = Date.now();
    }
    checking = true;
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
      checking = false;
      if (isQuietStop(error)) return;
      check = { channelId: channel.id, state: 'error', message: error.message };
      ctx.notify(`Could not check whether you still follow ${channel.displayName}: ${error.message}`, { error: true });
      renderQueue();
      return;
    } finally {
      checking = false;
    }
    if (signal.aborted || !queue) return;

    if (!followed) {
      ctx.bus.dispatchEvent(new CustomEvent(EVENTS.unfollowed, { detail: { ids: [channel.id] } }));
      const next = markDone(queue, channel.id);
      const upcoming = currentChannel(next);
      announce(
        upcoming
          ? `Unfollowed ${channel.displayName}. Next: ${upcoming.displayName}, ${progress(next).position} of ${progress(next).total}.`
          : `Unfollowed ${channel.displayName}.`,
      );
      setQueue(next);
      return;
    }
    if (currentChannel(queue)?.id === channel.id) {
      check = { channelId: channel.id, state: 'followed', message: '' };
      announce(`You still follow ${channel.displayName}.`);
      renderQueue();
    }
  }

  function scheduleAutoCheck() {
    clearTimeout(checkTimer);
    if (!queue?.openedId || document.visibilityState !== 'visible') return;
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
    announce(upcoming ? `Skipped ${channel.displayName}. Next: ${upcoming.displayName}.` : `Skipped ${channel.displayName}.`);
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
      panel.querySelector(`[data-focus-key="${key}"]`)?.focus();
    }
  }

  function renderQueue({ focusCurrent = false } = {}) {
    if (signal.aborted) return;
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
    if (channel) parts.push(buildCurrent(channel));
    parts.push(buildList());
    return parts;
  }

  function buildChoice() {
    const count = pendingStart.length;
    const left = progress(queue).pending;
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
    preservingFocus(historyPanel, buildHistory);
  }

  function buildHistory() {
    const heading = el('h2', { id: 'queue-history-heading', className: 'queue-heading', tabindex: '-1', text: 'History' });
    if (history.length === 0) {
      return [heading, el('p', { className: 'placeholder', text: 'Finished queues show up here, so you can find and re-follow a channel later.' })];
    }
    const list = el('ul', { className: 'history-list' });
    for (const entry of history) {
      const { unfollowed, skipped } = historyCounts(entry);
      const details = el(
        'details',
        { className: 'history-entry', open: openEntries.has(entry.id) },
        el(
          'summary',
          {},
          el('span', { className: 'history-date', text: dateFormat.format(new Date(entry.finishedAt)) }),
          el('span', { className: 'history-counts', text: `${unfollowed} unfollowed, ${skipped} skipped` }),
        ),
      );
      details.addEventListener('toggle', () => {
        if (details.open) openEntries.add(entry.id);
        else openEntries.delete(entry.id);
      });

      const channels = el('ul', { className: 'history-channels' });
      for (const ch of entry.channels) {
        channels.append(
          el(
            'li',
            { className: 'history-channel' },
            avatar(ch.profileImageUrl, 32),
            el('span', { className: 'queue-item-name', text: ch.displayName }),
            el('span', { className: `queue-badge queue-badge-${ch.outcome === OUTCOME.unfollowed ? 'done' : 'skipped'}`, text: OUTCOME_LABEL[ch.outcome] }),
            el('a', {
              className: 'history-link',
              href: channelUrl(ch.login),
              target: '_blank',
              rel: 'noopener noreferrer',
              'aria-label': `${ch.displayName} on Twitch (opens in a new tab)`,
              text: 'Open on Twitch',
            }),
          ),
        );
      }
      const del = el('button', {
        type: 'button',
        className: 'button button-danger history-delete',
        dataset: { focusKey: `delete-${entry.id}` },
        text: 'Delete from history',
      });
      del.addEventListener('click', () => onDeleteEntry(entry));
      details.append(channels, el('div', { className: 'queue-actions' }, del));
      list.append(el('li', {}, details));
    }
    return [heading, list];
  }

  // Wiring.

  loadHistory();
  loadQueue();
  if (queue) {
    const channel = currentChannel(queue);
    check = { channelId: channel?.id ?? null, state: queue.openedId === channel?.id ? 'opened' : 'idle', message: '' };
  }
  renderQueue();
  renderHistory();

  ctx.bus.addEventListener(EVENTS.queueStart, onQueueStart, { signal });
  document.addEventListener('visibilitychange', scheduleAutoCheck, { signal });
  window.addEventListener('focus', scheduleAutoCheck, { signal });
  signal.addEventListener('abort', () => clearTimeout(checkTimer), { once: true });

  // Returning from the Twitch app on mobile often reloads the page; check right away if so.
  scheduleAutoCheck();
}
