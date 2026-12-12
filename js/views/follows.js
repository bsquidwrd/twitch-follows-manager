/**
 * Follow list view (with css/follows.css and js/views/follows-model.js).
 *
 * Loads Get Followed Channels (all pages), enriches with Get Users and Get Streams (100 ids per
 * call), renders one page of rows with filter / search / sort and selection, fetches each channel's latest
 * VOD in the background with runThrottled() and shows progress, and dispatches
 * EVENTS.queueStart with the selected channels. EVENTS.unfollowed drops rows. The list collapses
 * while a queue is active (EVENTS.queueActive), with a button to show it again.
 *
 * Pure logic lives in follows-model.js. This file only touches the DOM and the API.
 */

import { AuthRequiredError } from '../auth.js';
import { EVENTS } from '../events.js';
import { runThrottled } from '../throttle.js';
import { chunk } from '../twitch-api.js';
import {
  FILTERS,
  PAGE_SIZES,
  SORTS,
  countSummary,
  followDuration,
  mapVodResult,
  mergeChannels,
  paginate,
  removeChannels,
  resizedImageUrl,
  selectedQueueChannels,
  sortChannels,
  toggleSelectAllVisible,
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

/** True when an error means "stop quietly" (sign-out, clear all, or session lost). */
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
  /** @type {Set<string>} */
  let selected = new Set();
  // Channels reported unfollowed, kept so a load that was already in flight can't bring them back.
  const removedIds = new Set();
  const controls = { filter: FILTERS.all, query: '', sort: SORTS.newest, page: 1, pageSize: PAGE_SIZES[0] };
  /** @type {Map<string, { li: HTMLElement, checkbox: HTMLInputElement, vod: HTMLElement }>} */
  const rowEls = new Map();
  /** Rows matching the filter and search, across all pages. @type {import('./follows-model.js').FollowRow[]} */
  let visible = [];
  /** The page of `visible` on screen. */
  let current = paginate(visible, controls);
  let loaded = false;
  let queueActive = false;
  // Only applies while a queue is active; without one the list always shows.
  let collapsed = false;

  // Static structure.
  const heading = el('h2', { className: 'follows-heading', textContent: 'Followed channels' });
  const toggleList = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', hidden: true })
  );
  const header = el('div', { className: 'follows-header' }, heading, toggleList);
  const status = el('p', { className: 'follows-status', textContent: 'Loading your follows...' });

  const searchId = 'follows-search';
  const sortId = 'follows-sort';
  const pageSizeId = 'follows-page-size';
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

  const pageSizeSelect = /** @type {HTMLSelectElement} */ (
    el(
      'select',
      { id: pageSizeId, className: 'follows-input' },
      ...PAGE_SIZES.map((size) => el('option', { value: String(size), textContent: String(size) })),
    )
  );

  const filterGroup = el(
    'fieldset',
    { className: 'follows-filter' },
    el('legend', { className: 'follows-label', textContent: 'Show' }),
  );
  for (const [value, label] of [
    [FILTERS.all, 'All'],
    [FILTERS.live, 'Live'],
    [FILTERS.offline, 'Offline'],
  ]) {
    const input = el('input', {
      type: 'radio',
      name: 'follows-filter',
      value,
      checked: value === controls.filter,
    });
    filterGroup.append(el('label', { className: 'follows-chip' }, input, el('span', { textContent: label })));
  }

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
    el(
      'div',
      { className: 'follows-field' },
      el('label', { className: 'follows-label', for: pageSizeId, textContent: 'Per page' }),
      pageSizeSelect,
    ),
  );

  const selectAll = /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox' }));
  const selectAllLabel = el(
    'label',
    { className: 'follows-select-all' },
    selectAll,
    el('span', { textContent: 'Select this page' }),
  );
  const counts = el('p', { className: 'follows-counts', 'aria-live': 'polite' });
  const clearSelection = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Clear selection' })
  );
  const startQueue = /** @type {HTMLButtonElement} */ (
    el('button', {
      type: 'button',
      className: 'button button-primary',
      textContent: 'Start unfollow queue',
    })
  );
  const selectionBar = el(
    'div',
    { className: 'follows-selection' },
    selectAllLabel,
    counts,
    el('div', { className: 'follows-actions' }, clearSelection, startQueue),
  );

  const progress = /** @type {HTMLProgressElement} */ (el('progress', { max: 1, value: 0 }));
  const progressText = el('span', { className: 'follows-progress-text' });
  const progressBox = el('div', { className: 'follows-progress', hidden: true }, progressText, progress);
  progress.setAttribute('aria-label', 'Latest VOD loading progress');

  // Focusable by script, so focus lands on the new page's channels after changing pages.
  const list = el('ul', { className: 'follows-list', tabIndex: -1, 'aria-label': 'Channels on this page' });
  const empty = el('p', { className: 'follows-empty', hidden: true });

  const previousPage = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Previous' })
  );
  const nextPage = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'button', textContent: 'Next' })
  );
  const pageText = el('span');
  const pager = el(
    'nav',
    { className: 'follows-pager', 'aria-label': 'Channel list pages' },
    previousPage,
    pageText,
    nextPage,
  );

  const body = el('div', { className: 'follows-body', hidden: true }, toolbar, selectionBar, progressBox, list, empty, pager);
  root.replaceChildren(header, status, body);

  // Rendering.

  function renderCollapsed() {
    const hide = queueActive && collapsed;
    body.hidden = !loaded || hide;
    toggleList.hidden = !loaded || !queueActive;
    toggleList.textContent = hide ? 'Show channel list' : 'Hide channel list';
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
      if (checkbox.checked) selected.add(row.id);
      else selected.delete(row.id);
      li.classList.toggle('is-selected', checkbox.checked);
      updateSelectionUi();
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
    const showLogin = row.login && row.login.toLowerCase() !== row.displayName.toLowerCase();

    const duration = followDuration(row.followedAt, new Date());

    const vod = el('div', { className: 'follows-vod' });
    renderVod(vod, { status: 'loading' });

    const info = el(
      'div',
      { className: 'follows-info' },
      el(
        'div',
        { className: 'follows-title' },
        nameLink,
        showLogin ? el('span', { className: 'follows-login', textContent: row.login }) : null,
        row.live ? el('span', { className: 'follows-live', textContent: 'Live' }) : null,
      ),
      el('div', { className: 'follows-date', textContent: `Followed ${formatDate(row.followedAt)}` }),
      duration ? el('div', { className: 'follows-duration', textContent: `Following for ${duration}` }) : null,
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
    const li = el('li', { className: 'follows-row' }, label, avatar, info, offline);
    if (row.live) li.classList.add('is-live');
    rowEls.set(row.id, { li, checkbox, vod });
  }

  function updateSelectionUi() {
    const state = visibleSelectionState(selected, current.rows);
    selectAll.checked = state === 'all';
    selectAll.indeterminate = state === 'some';
    selectAll.disabled = visible.length === 0;

    const c = countSummary(rows, visible, selected);
    const matches = c.shown === c.total ? `${c.total}` : `${c.shown} matching, ${c.total} total`;
    const range = c.shown === 0 ? '0' : `${current.from} to ${current.to}`;
    let text = `Showing ${range} of ${matches} (${c.live} live). ${c.selected} selected`;
    if (c.selectedHidden > 0) text += `, ${c.selectedHidden} hidden by filters`;
    counts.textContent = `${text}.`;

    clearSelection.disabled = c.selected === 0;
    startQueue.disabled = c.selected === 0;
  }

  function render() {
    visible = visibleChannels(rows, controls);
    current = paginate(visible, controls);
    controls.page = current.page;
    const items = [];
    for (const row of current.rows) {
      const parts = rowEls.get(row.id);
      if (!parts) continue;
      parts.checkbox.checked = selected.has(row.id);
      parts.li.classList.toggle('is-selected', parts.checkbox.checked);
      items.push(parts.li);
    }
    list.replaceChildren(...items);

    if (rows.length === 0) {
      empty.textContent = 'You are not following any channels.';
      empty.hidden = false;
    } else if (visible.length === 0) {
      empty.textContent = 'No channels match the current filter and search.';
      empty.hidden = false;
    } else {
      empty.hidden = true;
    }
    pager.hidden = current.pages === 1;
    previousPage.disabled = current.page === 1;
    nextPage.disabled = current.page === current.pages;
    pageText.textContent = `Page ${current.page} of ${current.pages}`;
    updateSelectionUi();
  }

  /** @param {number} page */
  function goToPage(page) {
    controls.page = page;
    render();
    list.focus({ preventScroll: true });
    list.scrollIntoView({ block: 'start' });
  }

  // Controls. Anything that changes which rows match goes back to the first page.

  search.addEventListener('input', () => {
    controls.query = search.value;
    controls.page = 1;
    render();
  });
  sortSelect.addEventListener('change', () => {
    controls.sort = sortSelect.value;
    controls.page = 1;
    render();
  });
  pageSizeSelect.addEventListener('change', () => {
    controls.pageSize = Number(pageSizeSelect.value);
    controls.page = 1;
    render();
  });
  previousPage.addEventListener('click', () => goToPage(controls.page - 1));
  nextPage.addEventListener('click', () => goToPage(controls.page + 1));
  filterGroup.addEventListener('change', (event) => {
    const target = /** @type {HTMLInputElement} */ (event.target);
    if (target.name === 'follows-filter') {
      controls.filter = target.value;
      controls.page = 1;
      render();
    }
  });
  selectAll.addEventListener('change', () => {
    selected = toggleSelectAllVisible(selected, current.rows);
    render();
  });
  clearSelection.addEventListener('click', () => {
    selected = new Set();
    render();
  });
  startQueue.addEventListener('click', () => {
    // Queue in the order of the current sort, so it matches what the user sees.
    const channels = selectedQueueChannels(sortChannels(rows, controls.sort), selected);
    if (channels.length === 0) return;
    // Collapse before the queue view scrolls itself into view.
    collapsed = true;
    renderCollapsed();
    ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueStart, { detail: { channels } }));
    selected = new Set();
    render();
  });

  toggleList.addEventListener('click', () => {
    collapsed = !collapsed;
    renderCollapsed();
  });

  ctx.bus.addEventListener(
    EVENTS.queueActive,
    (event) => {
      queueActive = /** @type {CustomEvent<{ active: boolean }>} */ (event).detail.active;
      collapsed = queueActive;
      renderCollapsed();
    },
    { signal },
  );

  ctx.bus.addEventListener(
    EVENTS.unfollowed,
    (event) => {
      const ids = /** @type {CustomEvent<{ ids: string[] }>} */ (event).detail?.ids ?? [];
      if (ids.length === 0) return;
      for (const id of ids) removedIds.add(id);
      ({ rows, selected } = removeChannels(rows, selected, ids));
      for (const id of ids) {
        rowEls.get(id)?.li.remove();
        rowEls.delete(id);
      }
      render();
    },
    { signal },
  );

  // Background VOD loading.

  async function loadVods() {
    const targets = visibleChannels(rows, controls);
    if (targets.length === 0) return;
    let failed = 0;
    progressBox.hidden = false;
    progressBox.classList.remove('is-done');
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
            const parts = rowEls.get(row.id);
            if (parts) renderVod(parts.vod, state);
          },
        },
      );
    } catch (error) {
      if (isQuietStop(error, signal)) return;
      progressText.textContent = 'Loading VODs stopped.';
      ctx.notify(`Could not finish loading VODs: ${error.message}`, { error: true });
      return;
    }
    progressBox.classList.add('is-done');
    progress.hidden = true;
    progressText.textContent =
      failed === 0
        ? 'Latest VODs loaded.'
        : `Latest VODs loaded. ${failed} could not be loaded.`;
  }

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
    loaded = true;
    renderCollapsed();
    render();
    loadVods();
  }

  start();
}
