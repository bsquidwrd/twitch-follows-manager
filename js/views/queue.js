/**
 * Unfollow queue and history view (with css/queue.css and
 * js/views/queue-model.js, which holds the pure state logic).
 *
 * Flow: the Queue tab lists ctx.selection for review, and starting moves it into a queue saved under
 * KEYS.queue. Channels selected while a queue runs are listed as not added yet. For the current
 * channel the user opens https://www.twitch.tv/<login> in a new tab (or the Twitch app on mobile)
 * and unfollows there. When this page becomes visible again, Get Followed Channels with user_id
 * and broadcaster_id says whether the follow is gone: if so the channel is marked done,
 * EVENTS.unfollowed fires, and the queue moves on. Finished or ended queues go to KEYS.history.
 *
 * An automatic queue (js/views/queue-auto.js) instead blocks each channel, which removes the follow,
 * then unblocks them unless the user ticked "Keep blocked". It needs an extra permission (ctx.blocks),
 * starts only after a confirmation, and after a reload waits for the user to resume it. History can
 * block and unblock channels with the same permission, and can be exported to a file and imported again.
 *
 * @param {{ queueRoot: HTMLElement, historyRoot: HTMLElement }} roots  The #queue-view and
 *   #history-view tab panels. Render only inside them.
 * @param {import('../app.js').ViewContext} ctx
 */

import { AuthRequiredError } from '../auth.js';
import { EVENTS } from '../events.js';
import { KEYS, PREFIX } from '../storage.js';
import { TABS } from '../tabs.js';
import { sleep } from '../time.js';
import { chunk } from '../twitch-api.js';
import { autoUnfollow, readBlockedIds } from './queue-auto.js';
import {
  BLOCK,
  STATUS,
  OUTCOME,
  addChannels,
  addHistoryEntry,
  belongsTo,
  buildHistoryEntry,
  buildHistoryFile,
  channelUrl,
  confirmUnfollowed,
  createCheckGate,
  createQueue,
  currentChannel,
  hasActivity,
  historyCounts,
  historyFileName,
  isAuto,
  isCurrent,
  isFinished,
  isStillFollowed,
  markDone,
  markHistoryUnfollowed,
  markOpened,
  markSkipped,
  mergeHistory,
  needsUnblock,
  parseHistory,
  parseHistoryFile,
  parseQueueText,
  parseStoredQueue,
  progress,
  queueTabLabel,
  removeHistoryEntry,
  searchHistory,
  setBlock,
  setHistoryBlocked,
  toManual,
} from './queue-model.js';

/** Wait this long after the page becomes visible before checking, so focus flapping settles. */
const CHECK_DEBOUNCE_MS = 600;
/** Automatic checks closer together than this are skipped; the Re-check button ignores it. */
const AUTO_CHECK_MIN_INTERVAL_MS = 3000;
/** Most history search results shown at once; a longer list asks for a narrower search. */
const SEARCH_LIMIT = 60;
/** Channel names shown on a collapsed history entry. */
const PREVIEW_NAMES = 4;
/** navigator.locks name that keeps automatic unfollowing to one browser tab. */
const AUTO_LOCK = 'inksweep:auto-unfollow';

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

export function initQueueView({ queueRoot, historyRoot }, ctx) {
  const { signal } = ctx;

  /** @type {import('./queue-model.js').Queue | null} */
  let queue = null;
  /** @type {import('./queue-model.js').HistoryEntry[]} */
  let history = [];
  /** In-memory state of the current channel's follow check. */
  let check = { channelId: null, state: 'idle', message: '' };
  const checks = createCheckGate({ minIntervalMs: AUTO_CHECK_MIN_INTERVAL_MS });
  let checkTimer = null;
  /** How the last queue ended, shown until the next one starts. @type {{ text: string, saved: boolean } | null} */
  let lastSummary = null;
  let saveWarned = false;
  /** How the next queue will run. Never starts as automatic unless the user just allowed it on Twitch. */
  let autoMode = ctx.blocks.grantedFor === TABS.queue;
  /** Selected channels ticked "Keep blocked", for automatic queues. @type {Set<string>} */
  const keepBlocked = new Set();
  /** This tab's automatic run. `error` says why it paused. */
  const auto = { running: false, stopping: false, error: '' };
  /** Channels with a Block or Unblock request from History under way. @type {Set<string>} */
  const blockRequests = new Set();
  /** Channels whose block changed here, so a block list that was already loading cannot undo it. */
  const changedBlocks = new Set();
  /** History entries (and their skipped lists) the user has expanded, kept across re-renders. */
  const openEntries = new Set();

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
  const historyExport = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', text: 'Export history' })
  );
  const historyImport = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', text: 'Import history' })
  );
  // Opened by the Import button, so it needs no focus or label of its own.
  const historyFile = /** @type {HTMLInputElement} */ (
    el('input', { type: 'file', accept: '.json,application/json', hidden: true })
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
    el(
      'div',
      { className: 'history-transfer' },
      el('p', { text: 'History is saved only in this browser. Export it to keep a copy, then import that file to bring it back.' }),
      el('div', { className: 'queue-actions' }, historyExport, historyImport, historyFile),
    ),
    historyStatus,
    historyBody,
  );
  queueRoot.replaceChildren(queuePanel);
  historyRoot.replaceChildren(historyPanel);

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
   * False once the session is gone (Sign out here or in another tab), so a check that resolves
   * late can never write app data back after Sign out emptied storage.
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
      lastSummary = { text: 'The queue was finished or ended in another browser tab.', saved: true };
      check = { channelId: null, state: 'idle', message: '' };
    }
    syncCheckState();
    renderQueue();
  }

  /**
   * A removed queue key means another tab finished or ended the queue, or ran Sign out. Sign out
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
        // Let the auth layer see a Sign out first; it removes the session in the same sweep.
        setTimeout(adoptRemovedQueue, 0);
        return;
      }
      const parsed = parseQueueText(event.newValue);
      if (!parsed.error) adoptQueue(parsed.queue);
    } else if (event.key === PREFIX + KEYS.history) {
      // Removed only by Sign out, which ends the session; nothing to adopt.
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
    if (hasActivity(finished)) {
      refreshHistory();
      const entry = buildHistoryEntry(finished, { now: new Date() });
      const { unfollowed, skipped, blocked } = historyCounts(entry);
      history = addHistoryEntry(history, entry);
      saveHistory();
      openEntries.add(finished.id);
      lastSummary = {
        text: `${ended ? 'Queue ended' : 'Queue finished'}: ${plural(unfollowed, 'channel', 'channels')} unfollowed, ${
          plural(skipped, 'channel', 'channels')
        } skipped${blocked > 0 ? `, ${blocked} left blocked` : ''}.`,
        saved: true,
      };
    } else {
      lastSummary = { text: 'Queue ended. Nothing was unfollowed or skipped, so it was not saved to history.', saved: false };
    }
    saveQueue();
    renderHistory();
    renderQueue({ focusCurrent: !quiet });
    if (!quiet) ctx.announce(lastSummary.text);
  }

  async function onStart() {
    // Another tab may have started a queue; then the selection is offered as an addition to it.
    syncQueueFromStorage();
    let channels = ctx.selection.channels();
    if (queue || channels.length === 0) return;
    if (autoMode) {
      if (!ctx.blocks.allowed() || !(await confirmAuto(channels))) return;
      // Another tab may have started a queue or changed the selection while the question was open.
      syncQueueFromStorage();
      const still = ctx.selection.ids();
      channels = channels.filter((ch) => still.has(ch.id));
      if (queue || channels.length === 0) return;
    }
    lastSummary = null;
    auto.error = '';
    setQueue(
      createQueue(channels, { id: newId(), now: new Date(), userId: ctx.user.id, auto: autoMode, keepBlocked }),
    );
    autoMode = false;
    ctx.selection.remove(channels.map((ch) => ch.id));
    ctx.announce(`Queue started with ${plural(channels.length, 'channel', 'channels')}.`);
    runAuto();
  }

  /** The last check before channels are blocked: how many, and what happens to them. */
  function confirmAuto(channels) {
    const kept = channels.filter((ch) => keepBlocked.has(ch.id)).length;
    const count = plural(channels.length, 'channel', 'channels');
    const all = kept === channels.length;
    const body = [
      `Ink Sweep will block ${channels.length === 1 ? 'this channel' : 'each channel'} on Twitch. Blocking makes you both unfollow each other: you stop following them, and if they follow you, they stop following you.`,
    ];
    if (all) {
      body.push(`You chose "Keep blocked" for ${kept === 1 ? 'this channel' : 'all of them'}, so they stay blocked afterwards.`);
    } else if (kept > 0) {
      body.push(
        `You chose "Keep blocked" for ${plural(kept, 'channel', 'channels')}, so they stay blocked afterwards.`,
        'The rest are unblocked once the follow is gone. Unblocking doesn\'t bring back either follow.',
      );
    } else {
      body.push(
        `${channels.length === 1 ? 'They are' : 'Each one is'} then unblocked once the follow is gone. Unblocking doesn't bring back either follow.`,
      );
    }
    return ctx.confirm({
      title: `Unfollow ${count} automatically?`,
      body,
      confirm: `Unfollow ${count}`,
    });
  }

  async function onAdd() {
    // Another tab may have finished the queue; then the selection is offered as a new one.
    syncQueueFromStorage();
    if (!queue) return;
    const queueId = queue.id;
    const queued = new Set(queue.channels.map((ch) => ch.id));
    const channels = ctx.selection.channels();
    const fresh = channels.filter((ch) => !queued.has(ch.id));
    if (isAuto(queue) && fresh.length > 0) {
      if (!(await confirmAuto(fresh))) return;
      if (queue?.id !== queueId) {
        ctx.notify('The queue finished before those channels were added. They are still selected, so you can start a new queue.');
        return;
      }
    }
    const { queue: next, added } = addChannels(queue, fresh, isAuto(queue) ? keepBlocked : undefined);
    setQueue(next, { focusCurrent: false });
    ctx.selection.remove(channels.map((ch) => ch.id));
    queuePanel.querySelector('#queue-heading')?.focus();
    ctx.announce(
      added === 0 ? 'Those channels are already in the queue.' : `Added ${plural(added, 'channel', 'channels')} to the queue.`,
    );
  }

  function onRemove(channel) {
    const channels = ctx.selection.channels();
    const index = channels.findIndex((ch) => ch.id === channel.id);
    const neighbor = channels[index + 1] ?? channels[index - 1];
    ctx.selection.remove([channel.id]);
    // The button is gone, so move focus to the next one in the list.
    const next = neighbor && queuePanel.querySelector(`[data-focus-key="${CSS.escape(`remove-${neighbor.id}`)}"]`);
    (next ?? queuePanel.querySelector('#queue-heading'))?.focus();
    ctx.announce(`Removed ${channel.displayName}. ${ctx.selection.channels().length} selected.`);
  }

  function onClearSelection() {
    keepBlocked.clear();
    ctx.selection.clear();
    queuePanel.querySelector('#queue-heading')?.focus();
    ctx.announce('Selection cleared.');
  }

  // Automatic unfollowing.

  /** Runs `task` unless another browser tab is already running an automatic queue. */
  async function withAutoLock(task) {
    if (!navigator.locks) return task();
    return navigator.locks.request(AUTO_LOCK, { ifAvailable: true }, (lock) => {
      if (lock) return task();
      auto.error = 'This queue is already running in another browser tab.';
      return undefined;
    });
  }

  /**
   * Works through an automatic queue until it finishes, the user stops it, or a step fails.
   *
   * @param {{ once?: boolean }} [options]  `once`: stop after the current channel.
   */
  async function runAuto({ once = false } = {}) {
    if (auto.running || !isAuto(queue) || !ctx.blocks.allowed()) return;
    Object.assign(auto, { running: true, stopping: once, error: '' });
    renderQueue();
    renderHistory();
    try {
      await withAutoLock(async () => {
        // Another tab may have worked on this queue since it was last read.
        syncQueueFromStorage();
        do {
          const channel = isAuto(queue) ? currentChannel(queue) : null;
          if (!channel) break;
          await runAutoChannel(channel, queue.id);
        } while (!auto.stopping && !signal.aborted);
      });
    } catch (error) {
      if (isQuietStop(error)) return;
      auto.error = error.message;
    } finally {
      auto.running = false;
      auto.stopping = false;
    }
    if (signal.aborted) return;
    if (auto.error && queue) ctx.announce(`Automatic unfollowing paused. ${auto.error}`);
    else if (queue) ctx.announce('Automatic unfollowing stopped.');
    renderQueue();
    renderHistory();
  }

  async function runAutoChannel(channel, queueId) {
    let gone = false;
    const { block } = await autoUnfollow(channel, {
      api: ctx.api,
      userId: ctx.user.id,
      signal,
      sleep,
      saveBlock: (next) => {
        const updated = queue?.id === queueId ? setBlock(queue, channel.id, next) : null;
        if (updated) {
          queue = updated;
          saveQueue();
        }
        // Without a saved record, a closed tab could leave the channel blocked with no trace.
        if (next === BLOCK.started && (!isCurrent(updated, channel.id) || saveWarned)) {
          throw new Error(
            saveWarned
              ? 'This browser is not saving data, so automatic unfollowing is unavailable. Switch to manual to continue.'
              : 'The queue changed in another browser tab.',
          );
        }
      },
      onUnfollowed: () => {
        gone = true;
        ctx.bus.dispatchEvent(new CustomEvent(EVENTS.unfollowed, { detail: { ids: [channel.id] } }));
      },
    });
    if (signal.aborted || !gone) return;

    const updated = queue?.id === queueId ? setBlock(queue, channel.id, block) : null;
    if (updated) {
      // Another tab may have skipped them meanwhile, but the unfollow happened.
      setQueue(confirmUnfollowed(updated, channel.id).queue, { focusCurrent: false });
    } else {
      // Another tab ended the queue meanwhile; fix its history entry.
      refreshHistory();
      history = markHistoryUnfollowed(history, queueId, channel.id).entries;
      saveHistory();
    }
    recordBlocked(new Map([[channel.id, block !== null]]));
  }

  function onStopAuto() {
    auto.stopping = true;
    renderQueue();
  }

  function onSwitchToManual() {
    if (!queue || auto.running || needsUnblock(currentChannel(queue))) return;
    auto.error = '';
    setQueue(toManual(queue));
    renderQueue({ focusCurrent: true });
    ctx.announce('Switched to manual. The remaining channels will not be blocked.');
  }

  async function requestBlocks(tab) {
    try {
      await ctx.blocks.request(tab);
    } catch (error) {
      ctx.notify(`Could not open Twitch to ask for permission: ${error.message}`, { error: true });
    }
  }

  async function onDropBlocks() {
    const ok = await ctx.confirm({
      title: 'Go back to read-only access?',
      body: [
        'This removes Ink Sweep\'s permission to manage your block list and sends you to Twitch to sign in again.',
        'Your selection and history stay in this browser.',
      ],
      confirm: 'Continue to Twitch',
    });
    if (!ok) return;
    try {
      await ctx.blocks.drop();
    } catch (error) {
      ctx.notify(error.message, { error: true });
    }
  }

  // Blocked channels in History.

  /** Saves which channels are blocked now. @param {Map<string, boolean>} blocked */
  function recordBlocked(blocked, { changedHere = true } = {}) {
    if (changedHere) for (const id of blocked.keys()) changedBlocks.add(id);
    refreshHistory();
    const updated = setHistoryBlocked(history, ctx.user.id, blocked);
    if (updated.changed) {
      history = updated.entries;
      saveHistory();
    }
    renderHistory();
  }

  /** Channels may have been blocked or unblocked on Twitch since the last visit, or since an export. */
  async function loadBlocked() {
    if (!ctx.blocks.allowed()) return;
    changedBlocks.clear();
    const ids = new Set(
      history.filter((entry) => belongsTo(entry, ctx.user.id)).flatMap((entry) => entry.channels.map((ch) => ch.id)),
    );
    const blocked = new Map();
    try {
      for (const group of chunk([...ids])) {
        const body = await ctx.api.get('/users/blocks', { broadcaster_id: ctx.user.id, user_id: group }, { signal });
        const found = readBlockedIds(body);
        for (const id of group) blocked.set(id, found.has(id));
      }
    } catch (error) {
      if (!isQuietStop(error)) {
        ctx.notify(`Could not check which channels in your history are blocked: ${error.message}`, { error: true });
      }
      return;
    }
    if (signal.aborted) return;
    for (const id of changedBlocks) blocked.delete(id);
    recordBlocked(blocked, { changedHere: false });
  }

  async function onToggleBlock(channel) {
    if (blockRequests.has(channel.id)) return;
    const block = !channel.blocked;
    if (!ctx.blocks.allowed()) {
      const ok = await ctx.confirm({
        title: 'Allow Ink Sweep to manage your block list?',
        body: [
          `${block ? 'Blocking' : 'Unblocking'} ${channel.displayName} needs a permission that only Twitch can ask you for.`,
          `You'll come back to History afterwards, where you can ${block ? 'block' : 'unblock'} ${channel.displayName}.`,
        ],
        confirm: 'Continue to Twitch',
      });
      if (ok) await requestBlocks(TABS.history);
      return;
    }
    if (block) {
      const ok = await ctx.confirm({
        title: `Block ${channel.displayName}?`,
        body: ['This removes your follow, and if they follow you, it removes theirs too. Unblocking them later doesn\'t bring back either follow.'],
        confirm: `Block ${channel.displayName}`,
        danger: true,
      });
      if (!ok) return;
      if (isInRun(channel.id)) {
        ctx.notify(`${channel.displayName} is being unfollowed right now. Try again in a moment.`);
        return;
      }
    }
    blockRequests.add(channel.id);
    renderHistory();
    try {
      await ctx.api[block ? 'put' : 'del']('/users/blocks', { target_user_id: channel.id }, { signal });
    } catch (error) {
      if (isQuietStop(error)) return;
      blockRequests.delete(channel.id);
      ctx.notify(`Could not ${block ? 'block' : 'unblock'} ${channel.displayName}: ${error.message}`, { error: true });
      renderHistory();
      return;
    }
    if (signal.aborted) return;
    blockRequests.delete(channel.id);
    recordBlocked(new Map([[channel.id, block]]));
    if (block) ctx.bus.dispatchEvent(new CustomEvent(EVENTS.unfollowed, { detail: { ids: [channel.id] } }));
    ctx.announce(`${block ? 'Blocked' : 'Unblocked'} ${channel.displayName}.`);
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
        ctx.announce(`You still follow ${channel.displayName}.`);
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
        ctx.announce(`Unfollowed ${channel.displayName}. Next: ${upcoming.displayName}, ${stats.position} of ${stats.total}.`);
      }
      setQueue(next);
    } else if (outcome === 'upgraded') {
      // Skipped while the check ran, but the unfollow went through: record it as unfollowed.
      ctx.announce(`${channel.displayName} was unfollowed, so they are marked as unfollowed instead of skipped.`);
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
    auto.error = '';
    // An automatic run can pause after the follow is gone but before the unblock.
    const next = channel.block === BLOCK.removed ? markDone(queue, channel.id) : markSkipped(queue, channel.id);
    const upcoming = currentChannel(next);
    // When this was the last channel the finish summary is announced instead.
    if (upcoming) ctx.announce(`Skipped ${channel.displayName}. Next: ${upcoming.displayName}.`);
    setQueue(next);
  }

  async function onEnd() {
    if (!queue) return;
    const queueId = queue.id;
    const current = currentChannel(queue);
    const ok = await ctx.confirm({
      title: 'End this queue now?',
      body: [
        'Channels you haven\'t reached yet are saved to history as skipped.',
        ...(needsUnblock(current) ? [`${current.displayName} may still be blocked. You can unblock them from History.`] : []),
      ],
      confirm: 'End queue',
      danger: true,
    });
    // Another tab may have finished it while the question was open.
    if (ok && queue?.id === queueId) finishQueue({ ended: true });
  }

  async function onDeleteEntry(entry) {
    const ok = await ctx.confirm({
      title: 'Delete this queue from history?',
      body: [`The queue from ${dateFormat.format(new Date(entry.finishedAt))} is removed from this browser. Nothing changes on Twitch.`],
      confirm: 'Delete from history',
      danger: true,
    });
    if (!ok) return;
    refreshHistory();
    history = removeHistoryEntry(history, entry.id);
    openEntries.delete(entry.id);
    saveHistory();
    renderHistory();
    ctx.announce('History entry deleted.');
    historyPanel.querySelector('h2')?.focus();
  }

  function onExportHistory() {
    refreshHistory();
    const now = new Date();
    const text = buildHistoryFile(history, { userId: ctx.user.id, now });
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    el('a', { href: url, download: historyFileName(ctx.user.login, now) }).click();
    // Some browsers start reading the file only after the click has returned.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function onImportHistory() {
    const file = historyFile.files?.[0];
    if (!file) return;
    let imported;
    try {
      const text = await file.text();
      imported = parseHistoryFile(text, ctx.user.id);
    } catch (error) {
      if (!signal.aborted) ctx.notify(`Could not import history. ${error.message}`, { error: true });
      return;
    } finally {
      // Lets the same file be picked again.
      historyFile.value = '';
    }
    if (!canSave()) return;
    refreshHistory();
    const { entries, added } = mergeHistory(history, imported.entries);
    if (added > 0) {
      // Saved before it is shown, so a file too big for this browser leaves history as it was.
      if (!ctx.storage.set(KEYS.history, entries)) {
        ctx.notify('Could not import history. This browser\'s storage is full or unavailable.', { error: true });
        return;
      }
      history = entries;
      renderHistory();
      loadBlocked();
    }
    const { dropped, foreign } = imported;
    const known = imported.entries.length - added;
    const parts = [added > 0 ? `Imported ${plural(added, 'queue', 'queues')}.` : 'Nothing was imported.'];
    if (known > 0) parts.push(`${plural(known, 'queue was', 'queues were')} already in your history.`);
    if (foreign > 0) {
      parts.push(`${plural(foreign, 'queue belongs', 'queues belong')} to another Twitch account. Sign in with that account to import ${foreign === 1 ? 'it' : 'them'}.`);
    }
    if (dropped > 0) parts.push(`${plural(dropped, 'queue', 'queues')} could not be read.`);
    if (parts.length === 1 && added === 0) parts.push('That file has no history in it.');
    ctx.notify(parts.join(' '), { error: foreign > 0 || dropped > 0 });
  }

  // Rendering.

  /** Re-renders, keeping focus on the same control when it still exists. */
  function preservingFocus(panel, build, { focusSelector } = {}) {
    const active = document.activeElement;
    const key = active instanceof HTMLElement && panel.contains(active) ? active.dataset.focusKey : undefined;
    const hadFocus = active === document.body || active === null || queueRoot.contains(active);
    panel.replaceChildren(...build());
    if (focusSelector && hadFocus) {
      panel.querySelector(focusSelector)?.focus();
    } else if (key) {
      panel.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
    }
  }

  function renderQueue({ focusCurrent = false } = {}) {
    if (signal.aborted) return;
    ctx.tabs.setLabel(TABS.queue, queueTabLabel(queue, ctx.selection.channels().length));
    preservingFocus(queuePanel, buildQueue, {
      focusSelector: focusCurrent ? (queue ? '.queue-open, .queue-auto-primary' : '#queue-heading') : undefined,
    });
  }

  function buildQueue() {
    const heading = el('h2', { id: 'queue-heading', className: 'queue-heading', tabindex: '-1', text: 'Unfollow queue' });
    const parts = [heading];

    const selected = ctx.selection.channels();

    if (!queue) {
      if (lastSummary) parts.push(buildSummary(lastSummary));
      if (selected.length > 0) {
        parts.push(buildSelection(selected));
      } else if (!lastSummary) {
        parts.push(
          el('p', { className: 'placeholder', text: 'No channels selected. Select channels in the Follows tab, then review them here and start a queue to unfollow them.' }),
        );
      }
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
    if (channel) parts.push(isAuto(queue) ? buildAutoCurrent(channel) : buildCurrent(channel));
    if (selected.length > 0) parts.push(buildSelection(selected));
    parts.push(buildList());
    return parts;
  }

  /** Selected channels that are not in a queue yet, to review before starting or adding them. */
  function buildSelection(channels) {
    const queued = new Set(queue?.channels.map((ch) => ch.id));
    const automatic = queue ? isAuto(queue) : autoMode;
    const needsPermission = !queue && automatic && !ctx.blocks.allowed();
    const go = el('button', {
      type: 'button',
      className: 'button button-primary',
      dataset: { focusKey: 'selection-go' },
      text: queue ? 'Add to queue' : needsPermission ? 'Allow on Twitch' : automatic ? 'Start automatic queue' : 'Start queue',
    });
    go.addEventListener('click', queue ? onAdd : needsPermission ? () => requestBlocks(TABS.queue) : onStart);
    const clear = el('button', { type: 'button', className: 'button', dataset: { focusKey: 'selection-clear' }, text: 'Clear selection' });
    clear.addEventListener('click', onClearSelection);

    const list = el('ul', { className: 'queue-list', 'aria-label': 'Selected channels' });
    for (const ch of channels) {
      const remove = el('button', {
        type: 'button',
        className: 'button',
        dataset: { focusKey: `remove-${ch.id}` },
        'aria-label': `Remove ${ch.displayName}`,
        text: 'Remove',
      });
      remove.addEventListener('click', () => onRemove(ch));
      list.append(
        el(
          'li',
          { className: 'queue-item' },
          avatar(ch.profileImageUrl, 32),
          el('span', { className: 'queue-item-name', text: ch.displayName }),
          queued.has(ch.id) ? el('span', { className: 'queue-badge', text: 'Already in queue' }) : null,
          automatic && !needsPermission && !queued.has(ch.id) ? buildKeepBlocked(ch) : null,
          remove,
        ),
      );
    }

    const count = plural(channels.length, 'channel', 'channels');
    return el(
      'div',
      { className: 'queue-selection' },
      queue ? el('h3', { className: 'queue-subheading', text: 'Not added yet' }) : null,
      el('p', {
        text: queue
          ? `You selected ${count} while this queue was running.`
          : `${count} selected. Remove any you want to keep following, then start the queue.`,
      }),
      queue ? null : buildModes(),
      el('div', { className: 'queue-actions' }, go, clear),
      list,
    );
  }

  function buildKeepBlocked(channel) {
    const box = /** @type {HTMLInputElement} */ (
      el('input', { type: 'checkbox', checked: keepBlocked.has(channel.id), dataset: { focusKey: `keep-${channel.id}` } })
    );
    box.addEventListener('change', () => {
      if (box.checked) keepBlocked.add(channel.id);
      else keepBlocked.delete(channel.id);
    });
    return el(
      'label',
      { className: 'queue-keep' },
      box,
      el('span', {}, 'Keep blocked', el('span', { className: 'sr-only', text: `: ${channel.displayName}` })),
    );
  }

  /** Manual or automatic, with what automatic does to the user's account spelled out. */
  function buildModes() {
    const option = (automatic, label, hint) => {
      const radio = el('input', {
        type: 'radio',
        name: 'queue-mode',
        checked: autoMode === automatic,
        'aria-describedby': automatic && autoMode ? 'queue-auto-info' : undefined,
        dataset: { focusKey: `mode-${automatic ? 'auto' : 'manual'}` },
      });
      radio.addEventListener('change', () => {
        autoMode = automatic;
        renderQueue();
      });
      return el('label', { className: 'queue-mode' }, radio, el('span', {}, el('strong', { text: label }), ` ${hint}`));
    };
    const allowed = ctx.blocks.allowed();
    let drop = null;
    if (allowed) {
      drop = el('button', { type: 'button', className: 'queue-text-link', dataset: { focusKey: 'drop' }, text: 'Go back to read-only access' });
      drop.addEventListener('click', onDropBlocks);
    }
    return el(
      'div',
      { className: 'queue-modes' },
      el(
        'fieldset',
        {},
        el('legend', { text: 'How to unfollow' }),
        option(false, 'Manually.', 'Open each channel on Twitch and unfollow them yourself.'),
        option(true, 'Automatically.', 'Ink Sweep blocks each channel, which makes you both unfollow each other, then unblocks them unless you tick "Keep blocked".'),
      ),
      autoMode ? buildAutoInfo(allowed) : null,
      allowed ? el('p', { className: 'queue-counts' }, 'Ink Sweep can manage your block list. ', drop) : null,
    );
  }

  function buildAutoInfo(allowed) {
    return el(
      'div',
      { className: 'queue-auto-info', id: 'queue-auto-info' },
      el('h3', { className: 'queue-subheading', text: 'How automatic unfollowing works' }),
      el('p', {
        text: 'Twitch doesn\'t let apps unfollow channels for you, so Ink Sweep blocks each one instead. For each channel:',
      }),
      el(
        'ol',
        {},
        el('li', { text: 'Ink Sweep blocks them on your Twitch account.' }),
        el('li', {}, el('strong', { text: 'You both unfollow each other.' }), ' You stop following them, and if they follow you, they stop following you.'),
        el('li', { text: 'Ink Sweep then unblocks them, unless you ticked "Keep blocked" or had already blocked them yourself. Unblocking doesn\'t bring back either follow.' }),
      ),
      el('p', { text: 'You can unblock channels you kept blocked at any time, in the History tab or on Twitch.' }),
      allowed ? null : el('p', { text: 'Ink Sweep needs permission to manage your block list. Twitch will ask you to approve it.' }),
      el('p', { text: 'Prefer not to? Manual mode never blocks anyone.' }),
    );
  }

  /** The current channel of an automatic queue, running or paused. */
  function buildAutoCurrent(channel) {
    const { running, stopping, error } = auto;
    const allowed = ctx.blocks.allowed();
    const unblock = needsUnblock(channel);
    const button = (key, text, onClick, className = 'button') => {
      const node = el('button', { type: 'button', className, dataset: { focusKey: key }, text });
      node.addEventListener('click', onClick);
      return node;
    };

    let status;
    if (running) {
      status = stopping ? 'Finishing this channel, then stopping.' : 'Unfollowing automatically. Keep this page open.';
    } else {
      status = [
        error || 'Paused.',
        channel.block && (unblock || channel.keepBlocked) ? `${channel.displayName} may be blocked right now.` : '',
        !allowed ? 'Ink Sweep needs permission to manage your block list to continue.' : '',
      ].filter(Boolean).join(' ');
    }

    const primary = 'button button-primary queue-auto-primary';
    const actions = running
      ? [button('auto-primary', stopping ? 'Stopping...' : 'Stop', onStopAuto, 'button queue-auto-primary')]
      : [
          allowed
            ? button('auto-primary', error ? 'Retry' : 'Resume', () => runAuto(), primary)
            : button('auto-primary', 'Allow on Twitch', () => requestBlocks(TABS.queue), primary),
          allowed && unblock ? button('auto-once', 'Finish and unblock this one only', () => runAuto({ once: true })) : null,
          button('skip', channel.block ? 'Skip and leave blocked' : 'Skip', () => onSkip(channel)),
          unblock ? null : button('auto-manual', 'Switch to manual', onSwitchToManual),
          button('end', 'End queue', onEnd, 'button button-danger'),
        ];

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
          channel.keepBlocked ? el('p', { className: 'queue-login', text: 'Will stay blocked' }) : null,
        ),
      ),
      el('p', { className: `queue-status${error && !running ? ' queue-status-error' : ''}`, text: status }),
      el('div', { className: 'queue-actions' }, ...actions),
    );
  }

  /** What happened to the last queue, with a link to History when it may have been saved there. */
  function buildSummary({ text, saved }) {
    const summary = el('p', { className: 'queue-summary', text });
    if (saved) {
      const link = el('button', { type: 'button', className: 'queue-text-link', dataset: { focusKey: 'history' }, text: 'See it in History' });
      link.addEventListener('click', () => ctx.tabs.show(TABS.history, { focus: true }));
      summary.append(' ', link);
    }
    return summary;
  }

  function checkMessage(channel) {
    const state = check.channelId === channel.id ? check.state : 'idle';
    switch (state) {
      case 'opened':
        return 'Unfollow on Twitch, then come back here. Ink Sweep checks automatically when you return.';
      case 'checking':
        return 'Checking whether you still follow this channel...';
      case 'followed':
        return 'You still follow this channel. Unfollow on Twitch and come back, re-check, or skip them.';
      case 'error':
        return 'The follow check failed. Try Re-check, or skip this channel.';
      default:
        return 'Open the channel on Twitch, unfollow them there, then come back to this page.';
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
          ch.status !== STATUS.pending && ch.block
            ? el('span', { className: 'queue-badge', text: 'Blocked' })
            : ch.status === STATUS.pending && ch.keepBlocked
              ? el('span', { className: 'queue-badge', text: 'Keep blocked' })
              : null,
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
    historyExport.disabled = entries.length === 0;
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
    const { unfollowed: unfollowedCount, skipped: skippedCount, blocked } = historyCounts(entry);
    const unfollowed = entry.channels.filter((ch) => ch.outcome === OUTCOME.unfollowed);
    const skipped = entry.channels.filter((ch) => ch.outcome === OUTCOME.skipped);

    const names = unfollowed.slice(0, PREVIEW_NAMES).map((ch) => ch.displayName).join(', ');
    const more = unfollowedCount - PREVIEW_NAMES;
    const summary = el(
      'summary',
      { dataset: { focusKey: `entry-${entry.id}` } },
      el('span', { className: 'history-date', text: dateFormat.format(new Date(entry.finishedAt)) }),
      el('span', { className: 'history-counts', text: `${unfollowedCount} unfollowed, ${skippedCount} skipped${blocked > 0 ? `, ${blocked} blocked` : ''}` }),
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
            ch.blocked ? el('span', { className: 'history-detail', text: 'Blocked' }) : null,
          ),
          el('a', {
            className: 'history-link',
            href: channelUrl(ch.login),
            target: '_blank',
            rel: 'noopener noreferrer',
            'aria-label': `${gone ? 'Re-follow' : 'Open'} ${ch.displayName} on Twitch (opens in a new tab)`,
            text: gone ? 'Re-follow' : 'Open',
          }),
          // A skipped channel is one the user kept following, so they can only be unblocked.
          gone || ch.blocked ? buildBlockToggle(ch) : null,
        ),
      );
    }
    return list;
  }

  /** True while the automatic run is blocking or unblocking this channel. */
  function isInRun(channelId) {
    return auto.running && isCurrent(queue, channelId);
  }

  function buildBlockToggle(channel) {
    const text = channel.blocked ? 'Unblock' : 'Block';
    const toggle = el('button', {
      type: 'button',
      className: 'button history-block',
      disabled: isInRun(channel.id) || blockRequests.has(channel.id),
      'aria-label': `${text} ${channel.displayName}`,
      dataset: { focusKey: `block-${channel.id}` },
      text,
    });
    toggle.addEventListener('click', () => onToggleBlock(channel));
    return toggle;
  }

  /** Closing the page between a block and its unblock is recoverable, but better avoided. */
  function onBeforeUnload(event) {
    if (auto.running && queue && needsUnblock(currentChannel(queue))) event.preventDefault();
  }

  // Wiring.

  loadHistory();
  loadQueue();
  syncCheckState();
  renderQueue();
  renderHistory();
  // For example after coming back from the Twitch app on mobile, which often reloads the page.
  if (queue) ctx.tabs.show(TABS.queue);

  ctx.bus.addEventListener(
    EVENTS.selectionChanged,
    () => {
      const ids = ctx.selection.ids();
      for (const id of keepBlocked) if (!ids.has(id)) keepBlocked.delete(id);
      renderQueue();
    },
    { signal },
  );
  historySearch.addEventListener('input', renderHistory);
  historyExport.addEventListener('click', onExportHistory);
  historyImport.addEventListener('click', () => historyFile.click());
  historyFile.addEventListener('change', onImportHistory);
  document.addEventListener('visibilitychange', scheduleAutoCheck, { signal });
  window.addEventListener('focus', scheduleAutoCheck, { signal });
  window.addEventListener('storage', onStorage, { signal });
  window.addEventListener('beforeunload', onBeforeUnload, { signal });
  signal.addEventListener('abort', () => clearTimeout(checkTimer), { once: true });

  // Returning from the Twitch app on mobile often reloads the page; check right away if so.
  scheduleAutoCheck();
  loadBlocked();
}
