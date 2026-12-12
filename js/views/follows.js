/**
 * Follow list view (with css/follows.css and js/views/follows-model.js).
 *
 * Loads Get Followed Channels (all pages), enriches with Get Users and Get Streams (100 ids per
 * call), renders rows as a list or a grid with filter / search / sort and selection, a batch at a time. Each channel's latest VOD
 * is fetched only when the user asks, with runThrottled() and a progress bar. Ticked channels go into
 * ctx.selection, which the Queue tab reviews and starts. EVENTS.unfollowed drops rows.
 *
 * Pure logic lives in follows-model.js. This file only touches the DOM and the API.
 */

import { AuthRequiredError } from '../auth.js';
import { EVENTS } from '../events.js';
import { KEYS } from '../storage.js';
import { TABS } from '../tabs.js';
import { runThrottled } from '../throttle.js';
import { chunk } from '../twitch-api.js';
import {
  BATCH_SIZES,
  FILTERS,
  SORTS,
  VIEWS,
  countSummary,
  followDuration,
  mapVodResult,
  mergeChannels,
  resizedImageUrl,
  selectAllText,
  visibleChannels,
  visibleSelectionState,
} from './follows-model.js';

const TWITCH_CHANNEL_URL = 'https://www.twitch.tv/';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/**
 * @param {string} iso
 * @returns {string}
 */
function formatDate(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? dateFormat.format(ms) : 'unknown date';
}

/**
 * Small element builder: el('p', { className: 'x', textContent: 'y' }, child1, child2).
 * Properties are assigned directly, so API data never goes through innerHTML.
 *
 * @param {string} tag
 * @param {Record<string, any>} [props]
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElement}
 */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('aria-') || key.startsWith('data-') || key === 'for' || key === 'role') {
      node.setAttribute(key, String(value));
    } else {
      node[key] = value;
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

/**
 * An <img> that loads a smaller CDN size first and falls back to the original URL if the smaller
 * one fails.
 *
 * @param {string} original
 * @param {string} small
 * @param {Record<string, any>} props
 * @returns {HTMLImageElement}
 */
function cdnImage(original, small, props) {
  const img = /** @type {HTMLImageElement} */ (
    el('img', { loading: 'lazy', decoding: 'async', ...props })
  );
  img.addEventListener(
    'error',
    () => {
      if (small !== original) img.src = original;
    },
    { once: true },
  );
  img.src = small;
  return img;
}

/** True when an error means "stop quietly" (signed out or session lost). */
function isQuietStop(error, signal) {
  return signal.aborted || error instanceof AuthRequiredError || error?.name === 'AbortError';
}

/**
 * Loads every followed channel with user details and live status.
 *
 * @param {import('../app.js').ViewContext} ctx
 */
async function loadChannels(ctx) {
  const { api, signal } = ctx;
  const follows = await api.getAll('/channels/followed', { user_id: ctx.user.id }, { signal });
  const ids = [...new Set(follows.map((f) => f.broadcaster_id))];
  const batches = chunk(ids, 100);

  const loadUsers = async () => {
    const users = [];
    for (const batch of batches) {
      const body = await api.get('/users', { id: batch }, { signal });
      users.push(...(body.data ?? []));
    }
    return users;
  };
  const loadStreams = async () => {
    const streams = [];
    for (const batch of batches) {
      // Get Streams returns 20 per page by default, so ask for a full page per batch of ids.
      const body = await api.get('/streams', { user_id: batch, first: 100 }, { signal });
      streams.push(...(body.data ?? []));
    }
    return streams;
  };

  const [users, streams] = await Promise.all([loadUsers(), loadStreams()]);
  return mergeChannels(follows, users, streams);
}

/**
 * @param {HTMLElement} root  The #follows-view section. Render only inside it.
 * @param {import('../app.js').ViewContext} ctx
 */
export function initFollowsView(root, ctx) {
  const { signal } = ctx;

  /** @type {import('./follows-model.js').FollowRow[]} */
  let rows = [];
  /** Ids in ctx.selection. */
  let selected = ctx.selection.ids();
  // Channels reported unfollowed, kept so a load that was already in flight can't bring them back.
  const removedIds = new Set();
  const controls = { filter: FILTERS.all, query: '', sort: SORTS.newest };
  let view = ctx.storage.get(KEYS.followsView) === VIEWS.grid ? VIEWS.grid : VIEWS.list;
  /** How many matching channels are on screen at most; "Show more" raises it. */
  let limit = BATCH_SIZES[view];
  /** @type {Map<string, { li: HTMLElement, checkbox: HTMLInputElement, vod: HTMLElement }>} */
  const rowEls = new Map();
  /** Rows matching the filter and search, on screen or not. @type {import('./follows-model.js').FollowRow[]} */
  let visible = [];
  /** The start of `visible` that is on screen. @type {import('./follows-model.js').FollowRow[]} */
  let shown = [];

  // Static structure.
  const heading = el('h2', { className: 'follows-heading', textContent: 'Followed channels' });
  const status = el('p', { className: 'follows-status', textContent: 'Loading your follows...' });

  const searchId = 'follows-search';
  const sortId = 'follows-sort';
  const search = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'search',
      id: searchId,
      className: 'follows-input',
      placeholder: 'Name or login',
      autocomplete: 'off',
      spellcheck: false,
    })
  );
  const sortSelect = /** @type {HTMLSelectElement} */ (
    el(
      'select',
      { id: sortId, className: 'follows-input' },
      el('option', { value: SORTS.newest, textContent: 'Followed: newest first' }),
      el('option', { value: SORTS.oldest, textContent: 'Followed: oldest first' }),
    )
  );

  /** A row of radio buttons that look like chips. */
  const chipGroup = (name, legend, checked, options, onPick) => {
    const group = el(
      'fieldset',
      { className: 'follows-filter' },
      el('legend', { className: 'follows-label', textContent: legend }),
    );
    for (const [value, label] of options) {
      const input = el('input', { type: 'radio', name, value, checked: value === checked });
      input.addEventListener('change', () => onPick(value));
      group.append(el('label', { className: 'follows-chip' }, input, el('span', { textContent: label })));
    }
    return group;
  };
  const filterGroup = chipGroup('follows-filter', 'Show', controls.filter, [
    [FILTERS.all, 'All'],
    [FILTERS.live, 'Live'],
    [FILTERS.offline, 'Offline'],
  ], (value) => {
    controls.filter = value;
    renderFromTop();
  });
  const viewGroup = chipGroup('follows-view', 'View', view, [
    [VIEWS.list, 'List'],
    [VIEWS.grid, 'Grid'],
  ], (value) => {
    view = value;
    ctx.storage.set(KEYS.followsView, view);
    limit = Math.max(limit, BATCH_SIZES[view]);
    render();
  });

  const toolbar = el(
    'div',
    { className: 'follows-toolbar' },
    el(
      'div',
      { className: 'follows-field' },
      el('label', { className: 'follows-label', for: searchId, textContent: 'Search' }),
      search,
    ),
    filterGroup,
    el(
      'div',
      { className: 'follows-field' },
      el('label', { className: 'follows-label', for: sortId, textContent: 'Sort' }),
      sortSelect,
    ),
    viewGroup,
  );

  const selectAll = /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox' }));
  const selectAllName = el('span');
  const selectAllLabel = el('label', { className: 'follows-select-all' }, selectAll, selectAllName);
  const counts = el('p', { className: 'follows-counts', 'aria-live': 'polite' });
  const clearSelection = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Clear selection' })
  );
  const reviewQueue = /** @type {HTMLButtonElement} */ (
    el('button', {
      type: 'button',
      className: 'button button-primary',
      textContent: 'Review queue',
    })
  );
  const selectionBar = el(
    'div',
    { className: 'follows-selection' },
    selectAllLabel,
    counts,
    el('div', { className: 'follows-actions' }, clearSelection, reviewQueue),
  );

  const progress = /** @type {HTMLProgressElement} */ (el('progress', { max: 1, value: 0 }));
  // Focusable by script: it takes over focus from the load button, which hides while loading.
  const progressText = el('span', { className: 'follows-progress-text', tabIndex: -1 });
  const progressBox = el('div', { className: 'follows-progress', hidden: true }, progressText, progress);
  progress.setAttribute('aria-label', 'Latest VOD loading progress');
  const loadVodsButton = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Load latest VODs', 'aria-describedby': 'follows-vod-hint' })
  );
  const vodPrompt = el(
    'div',
    { className: 'follows-progress' },
    loadVodsButton,
    el('span', {
      id: 'follows-vod-hint',
      textContent: 'This may take a few seconds, or longer if you follow a lot of channels.',
    }),
  );

  // Squares have no room for VODs, so this is hidden in the grid.
  const vodBox = el('div', {}, progressBox, vodPrompt);

  const list = el('ul', { className: 'follows-list', 'aria-label': 'Followed channels' });
  const empty = el('p', { className: 'follows-empty', hidden: true });

  const showMore = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Show more' })
  );
  const moreText = el('span');
  const more = el('div', { className: 'follows-more' }, showMore, moreText);

  const body = el('div', { className: 'follows-body', hidden: true }, toolbar, selectionBar, vodBox, list, empty, more);
  root.replaceChildren(heading, status, body);

  // Rendering.

  /** Matches the checkboxes on screen to the selection. */
  function renderTicks() {
    for (const row of shown) {
      const parts = rowEls.get(row.id);
      if (!parts) continue;
      parts.checkbox.checked = selected.has(row.id);
      parts.li.classList.toggle('is-selected', parts.checkbox.checked);
    }
  }

  /**
   * @param {HTMLElement} cell
   * @param {import('./follows-model.js').VodState} vod
   */
  function renderVod(cell, vod) {
    cell.className = `follows-vod is-${vod.status}`;
    cell.removeAttribute('title');
    if (vod.status === 'loading') {
      cell.replaceChildren(el('span', { className: 'follows-spinner', 'aria-hidden': 'true' }), 'Loading VOD...');
    } else if (vod.status === 'none') {
      cell.replaceChildren('No VODs');
    } else if (vod.status === 'found' && !vod.url) {
      cell.replaceChildren(`Latest VOD: ${formatDate(vod.date)}`);
    } else if (vod.status === 'found') {
      const link = el('a', {
        href: vod.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        textContent: formatDate(vod.date),
      });
      if (vod.title) link.title = vod.title;
      cell.replaceChildren('Latest VOD: ', link);
    } else {
      cell.replaceChildren('VOD unavailable');
      cell.title = vod.message;
    }
  }

  /** @param {import('./follows-model.js').FollowRow} row */
  function buildRow(row) {
    const checkbox = /** @type {HTMLInputElement} */ (
      el('input', { type: 'checkbox', className: 'follows-check', value: row.id })
    );
    checkbox.setAttribute('aria-label', `Select ${row.displayName}`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) ctx.selection.add([row]);
      else ctx.selection.remove([row.id]);
    });

    const avatar = row.profileImageUrl
      ? cdnImage(row.profileImageUrl, resizedImageUrl(row.profileImageUrl, '300x300', '70x70'), {
          className: 'follows-avatar',
          alt: `Profile picture of ${row.displayName}`,
          width: 48,
          height: 48,
        })
      : el('span', { className: 'follows-avatar is-placeholder', role: 'img', 'aria-label': `No profile picture for ${row.displayName}` });

    const nameLink = el('a', {
      className: 'follows-name',
      href: TWITCH_CHANNEL_URL + encodeURIComponent(row.login),
      target: '_blank',
      rel: 'noopener noreferrer',
      textContent: row.displayName,
    });
    // The grid shows a plain name, because the whole square is the checkbox, and opens with an icon.
    const tileName = el('span', { className: 'follows-tile-name', textContent: row.displayName });
    const tileLink = el('a', {
      className: 'follows-tile-link',
      href: nameLink.href,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: 'Open on Twitch',
      'aria-label': `Open ${row.displayName} on Twitch (opens in a new tab)`,
    }, el('span', { 'aria-hidden': 'true', textContent: '\u2197' }));
    const showLogin = row.login && row.login.toLowerCase() !== row.displayName.toLowerCase();

    const duration = followDuration(row.followedAt, new Date());

    // Empty until the user loads VODs.
    const vod = el('div', { className: 'follows-vod' });

    const info = el(
      'div',
      { className: 'follows-info' },
      el(
        'div',
        { className: 'follows-title' },
        nameLink,
        tileName,
        showLogin ? el('span', { className: 'follows-login', textContent: row.login }) : null,
        row.live ? el('span', { className: 'follows-live', textContent: 'Live' }) : null,
      ),
      el('div', { className: 'follows-date', textContent: `Followed ${formatDate(row.followedAt)}` }),
      duration ? el('div', { className: 'follows-duration' }, el('span', { className: 'follows-duration-label', textContent: 'Following for ' }), duration) : null,
      vod,
    );

    const offline = row.offlineImageUrl
      ? cdnImage(row.offlineImageUrl, resizedImageUrl(row.offlineImageUrl, '1920x1080', '320x180'), {
          className: 'follows-offline',
          alt: `Offline image for ${row.displayName}`,
          width: 160,
          height: 90,
        })
      : el('span', { className: 'follows-offline is-placeholder', textContent: 'No offline image' });

    const label = el('label', { className: 'follows-check-wrap' }, checkbox);
    const li = el('li', { className: 'follows-row' }, label, avatar, info, offline, tileLink);
    if (row.live) li.classList.add('is-live');
    rowEls.set(row.id, { li, checkbox, vod });
  }

  function updateSelectionUi() {
    const state = visibleSelectionState(selected, visible);
    selectAll.checked = state === 'all';
    selectAll.indeterminate = state === 'some';
    selectAll.disabled = visible.length === 0;
    selectAllName.textContent = selectAllText(visible.length, rows.length);

    const c = countSummary(rows, visible, selected);
    const matches = c.shown === c.total ? `${c.total}` : `${c.shown} matching, ${c.total} total`;
    let text = `Showing ${shown.length} of ${matches} (${c.live} live). ${c.selected} selected`;
    if (c.selectedHidden > 0) text += `, ${c.selectedHidden} hidden by filters`;
    counts.textContent = `${text}.`;

    clearSelection.disabled = c.selected === 0;
    reviewQueue.disabled = c.selected === 0;
  }

  function render() {
    visible = visibleChannels(rows, controls);
    shown = visible.slice(0, limit);
    list.classList.toggle('is-grid', view === VIEWS.grid);
    vodBox.hidden = view === VIEWS.grid;
    list.replaceChildren(...rowNodes(shown));
    renderTicks();

    if (rows.length === 0) {
      empty.textContent = 'You are not following any channels.';
      empty.hidden = false;
    } else if (visible.length === 0) {
      empty.textContent = 'No channels match the current filter and search.';
      empty.hidden = false;
    } else {
      empty.hidden = true;
    }
    updateMore();
    updateSelectionUi();
  }

  const rowNodes = (some) => some.map((row) => rowEls.get(row.id)?.li).filter(Boolean);

  function updateMore() {
    more.hidden = shown.length === visible.length;
    moreText.textContent = `Showing ${shown.length} of ${visible.length}`;
  }

  /** For changes to which rows match, or their order. */
  function renderFromTop() {
    limit = BATCH_SIZES[view];
    render();
  }

  /** Adds the next batch below the rows already on screen, which stay where they are. */
  function onShowMore() {
    const before = shown.length;
    limit = before + BATCH_SIZES[view];
    shown = visible.slice(0, limit);
    const added = shown.slice(before);
    list.append(...rowNodes(added));
    renderTicks();
    updateMore();
    updateSelectionUi();
    // Keyboard users carry on from the first new channel instead of the button, which moved down.
    rowEls.get(added[0]?.id)?.checkbox.focus({ preventScroll: true });
  }

  // Controls.

  search.addEventListener('input', () => {
    controls.query = search.value;
    renderFromTop();
  });
  sortSelect.addEventListener('change', () => {
    controls.sort = sortSelect.value;
    renderFromTop();
  });
  showMore.addEventListener('click', onShowMore);
  selectAll.addEventListener('change', () => {
    // Everything that matches, on screen or not. Channels hidden by filters are left alone.
    if (visibleSelectionState(selected, visible) === 'all') {
      ctx.selection.remove(visible.map((row) => row.id));
    } else {
      ctx.selection.add(visible);
    }
  });
  clearSelection.addEventListener('click', () => ctx.selection.clear());
  reviewQueue.addEventListener('click', () => ctx.tabs.show(TABS.queue, { focus: true }));

  ctx.bus.addEventListener(
    EVENTS.selectionChanged,
    () => {
      selected = ctx.selection.ids();
      renderTicks();
      updateSelectionUi();
    },
    { signal },
  );

  ctx.bus.addEventListener(
    EVENTS.unfollowed,
    (event) => {
      const ids = /** @type {CustomEvent<{ ids: string[] }>} */ (event).detail?.ids ?? [];
      if (ids.length === 0) return;
      for (const id of ids) removedIds.add(id);
      rows = rows.filter((row) => !removedIds.has(row.id));
      ctx.selection.remove(ids);
      for (const id of ids) {
        rowEls.get(id)?.li.remove();
        rowEls.delete(id);
      }
      render();
    },
    { signal },
  );

  // VOD loading, started by the user.

  /** Channels whose latest VOD has been looked up. */
  const vodsLoaded = new Set();

  async function loadVods() {
    // Every channel, starting with the ones that match, in the order shown.
    const targets = [...new Set([...visible, ...rows])].filter((row) => !vodsLoaded.has(row.id));
    let failed = 0;
    for (const row of targets) {
      const parts = rowEls.get(row.id);
      if (parts) renderVod(parts.vod, { status: 'loading' });
    }
    progressBox.hidden = false;
    progress.hidden = false;
    vodPrompt.hidden = true;
    progressText.focus({ preventScroll: true });
    try {
      await runThrottled(
        targets,
        // Skip channels unfollowed since the run started; there is no row left to fill in.
        async (row, { signal: itemSignal }) =>
          removedIds.has(row.id)
            ? null
            : ctx.api.get(
                '/videos',
                { user_id: row.id, first: 1, sort: 'time', type: 'archive' },
                { signal: itemSignal },
              ),
        {
          signal,
          onProgress: ({ done, total }) => {
            progress.max = Math.max(total, 1);
            progress.value = done;
            progressText.textContent = `Loading VODs: ${done} of ${total}`;
          },
          onItem: (row, value, error) => {
            const state = mapVodResult(value, error);
            if (state.status === 'error') failed += 1;
            else vodsLoaded.add(row.id);
            const parts = rowEls.get(row.id);
            if (parts) renderVod(parts.vod, state);
          },
        },
      );
    } catch (error) {
      if (isQuietStop(error, signal)) return;
      progress.hidden = true;
      progressText.textContent = 'Loading VODs stopped.';
      for (const row of targets) {
        const cell = rowEls.get(row.id)?.vod;
        if (cell?.classList.contains('is-loading')) {
          cell.className = 'follows-vod';
          cell.replaceChildren();
        }
      }
      offerVodRetry();
      ctx.notify(`Could not finish loading VODs: ${error.message}`, { error: true });
      return;
    }
    progress.hidden = true;
    progressText.textContent =
      failed === 0
        ? 'Latest VODs loaded.'
        : `Latest VODs loaded. ${failed} could not be loaded.`;
    ctx.announce(progressText.textContent);
    if (failed > 0) offerVodRetry();
  }

  /** Brings the button back for the channels that did not load. */
  function offerVodRetry() {
    loadVodsButton.textContent = 'Try again';
    vodPrompt.hidden = false;
  }

  loadVodsButton.addEventListener('click', loadVods);

  // Initial load.

  async function start() {
    status.hidden = false;
    status.textContent = 'Loading your follows...';
    status.classList.remove('is-error');
    try {
      rows = (await loadChannels(ctx)).filter((row) => !removedIds.has(row.id));
    } catch (error) {
      if (isQuietStop(error, signal)) return;
      status.textContent = 'Could not load your follows.';
      status.classList.add('is-error');
      const retry = el('button', { type: 'button', className: 'button', textContent: 'Try again' });
      retry.addEventListener('click', () => start(), { once: true });
      status.append(' ', retry);
      ctx.notify(`Could not load your follows: ${error.message}`, { error: true });
      return;
    }
    if (signal.aborted) return;
    rowEls.clear();
    for (const row of rows) buildRow(row);
    status.hidden = true;
    body.hidden = false;
    // A saved selection can hold channels unfollowed since the last visit.
    ctx.selection.keepOnly(rows.map((row) => row.id));
    vodPrompt.hidden = rows.length === 0;
    render();
  }

  start();
}
