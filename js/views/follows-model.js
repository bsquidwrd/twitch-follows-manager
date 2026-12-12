/**
 * Pure logic for the follow list view: merging Helix responses into rows, filter / search /
 * sort, selection, and mapping Get Videos results. No DOM access, so it runs under node --test.
 */

/** Filter values for the live/offline control. */
export const FILTERS = Object.freeze({ all: 'all', live: 'live', offline: 'offline' });

/** Sort values: by follow date, newest or oldest first. */
export const SORTS = Object.freeze({ newest: 'newest', oldest: 'oldest' });

/**
 * One row in the follow list.
 *
 * @typedef {object} FollowRow
 * @property {string} id  Broadcaster user id.
 * @property {string} login
 * @property {string} displayName
 * @property {string} profileImageUrl  Empty when unknown.
 * @property {string} offlineImageUrl  Empty when the channel has none.
 * @property {string} followedAt  ISO 8601 timestamp from Get Followed Channels.
 * @property {boolean} live
 */

/**
 * Latest VOD state for one row.
 *
 * @typedef {{ status: 'loading' }
 *   | { status: 'none' }
 *   | { status: 'found', url: string, date: string, title: string }
 *   | { status: 'error', message: string }} VodState
 */

/**
 * Merges Get Followed Channels, Get Users, and Get Streams data into rows. A followed channel
 * missing from Get Users (for example a suspended account) keeps the login and name from the
 * follow record and has no images.
 *
 * @param {Array<{ broadcaster_id: string, broadcaster_login: string, broadcaster_name: string, followed_at: string }>} follows
 * @param {Array<{ id: string, login?: string, display_name?: string, profile_image_url?: string, offline_image_url?: string }>} users
 * @param {Array<{ user_id: string, type?: string }>} streams
 * @returns {FollowRow[]}
 */
export function mergeChannels(follows, users, streams) {
  const usersById = new Map(users.map((u) => [u.id, u]));
  const liveIds = new Set(
    streams.filter((s) => !s.type || s.type === 'live').map((s) => s.user_id),
  );
  const seen = new Set();
  const rows = [];
  for (const follow of follows) {
    const id = follow.broadcaster_id;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const user = usersById.get(id);
    const login = user?.login || follow.broadcaster_login || '';
    rows.push({
      id,
      login,
      displayName: user?.display_name || follow.broadcaster_name || login,
      profileImageUrl: user?.profile_image_url || '',
      offlineImageUrl: user?.offline_image_url || '',
      followedAt: follow.followed_at,
      live: liveIds.has(id),
    });
  }
  return rows;
}

/**
 * True when the row's display name or login contains the query, ignoring case and surrounding
 * whitespace. An empty query matches everything.
 *
 * @param {FollowRow} row
 * @param {string} query
 * @returns {boolean}
 */
export function matchesQuery(row, query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  return row.displayName.toLowerCase().includes(q) || row.login.toLowerCase().includes(q);
}

/**
 * @param {FollowRow[]} rows
 * @param {{ filter?: string, query?: string }} options
 * @returns {FollowRow[]}
 */
export function filterChannels(rows, { filter = FILTERS.all, query = '' } = {}) {
  return rows.filter((row) => {
    if (filter === FILTERS.live && !row.live) return false;
    if (filter === FILTERS.offline && row.live) return false;
    return matchesQuery(row, query);
  });
}

/**
 * Sorts by follow date. Ties fall back to login so the order is stable. Returns a new array.
 *
 * @param {FollowRow[]} rows
 * @param {string} [sort]
 * @returns {FollowRow[]}
 */
export function sortChannels(rows, sort = SORTS.newest) {
  const dir = sort === SORTS.oldest ? 1 : -1;
  return [...rows].sort((a, b) => {
    const diff = Date.parse(a.followedAt) - Date.parse(b.followedAt);
    if (diff !== 0 && Number.isFinite(diff)) {
      return diff * dir;
    }
    return a.login.localeCompare(b.login);
  });
}

/**
 * The rows to show for the current controls, in display order.
 *
 * @param {FollowRow[]} rows
 * @param {{ filter?: string, query?: string, sort?: string }} state
 * @returns {FollowRow[]}
 */
export function visibleChannels(rows, { filter, query, sort } = {}) {
  return sortChannels(filterChannels(rows, { filter, query }), sort);
}

/**
 * How long ago a follow started, in calendar years and months ("3 years, 2 months"), or days
 * under a month. Uses local dates, matching how the follow date is displayed.
 *
 * @param {string} iso
 * @param {Date} now
 * @returns {string}  Empty when the date cannot be read.
 */
export function followDuration(iso, now) {
  const start = new Date(iso);
  if (Number.isNaN(start.getTime())) return '';
  const unit = (n, name) => `${n} ${name}${n === 1 ? '' : 's'}`;

  let months = (now.getFullYear() - start.getFullYear()) * 12 + now.getMonth() - start.getMonth();
  if (now.getDate() < start.getDate()) months -= 1;
  if (months < 1) {
    const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    // Rounded because a day is 23 or 25 hours long when the clocks change.
    const days = Math.round((midnight(now) - midnight(start)) / 86_400_000);
    return days < 1 ? 'less than a day' : unit(days, 'day');
  }
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return [years > 0 && unit(years, 'year'), rest > 0 && unit(rest, 'month')].filter(Boolean).join(', ');
}

/** Page sizes the user can pick; the first is the default. */
export const PAGE_SIZES = Object.freeze([25, 50, 75, 100]);

/**
 * One page of rows. A page past the end (for example after unfollowing the last channels on it)
 * becomes the last page.
 *
 * @param {FollowRow[]} rows
 * @param {{ page: number, pageSize: number }} state  page starts at 1.
 * @returns {{ rows: FollowRow[], page: number, pages: number, from: number, to: number }}
 *   from and to are 1-based positions in rows, both 0 when there are none.
 */
export function paginate(rows, { page, pageSize }) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * pageSize;
  const pageRows = rows.slice(start, start + pageSize);
  return {
    rows: pageRows,
    page: current,
    pages,
    from: pageRows.length === 0 ? 0 : start + 1,
    to: start + pageRows.length,
  };
}

/**
 * Whether every, some, or none of the visible rows is selected. Drives the "select this page"
 * checkbox (checked, indeterminate, unchecked).
 *
 * @param {Set<string>} selected
 * @param {FollowRow[]} visible
 * @returns {'all' | 'some' | 'none'}
 */
export function visibleSelectionState(selected, visible) {
  let count = 0;
  for (const row of visible) {
    if (selected.has(row.id)) count += 1;
  }
  if (count === 0) return 'none';
  return count === visible.length ? 'all' : 'some';
}

/**
 * Selects every visible row, or clears the visible rows when all of them are already selected.
 * Selected rows on other pages or hidden by the current filter or search are left alone. Returns a new Set.
 *
 * @param {Set<string>} selected
 * @param {FollowRow[]} visible
 * @returns {Set<string>}
 */
export function toggleSelectAllVisible(selected, visible) {
  const next = new Set(selected);
  if (visible.length > 0 && visibleSelectionState(selected, visible) === 'all') {
    for (const row of visible) next.delete(row.id);
  } else {
    for (const row of visible) next.add(row.id);
  }
  return next;
}

/**
 * Drops the given ids from the rows and the selection.
 *
 * @param {FollowRow[]} rows
 * @param {Set<string>} selected
 * @param {Iterable<string>} ids
 * @returns {{ rows: FollowRow[], selected: Set<string> }}
 */
export function removeChannels(rows, selected, ids) {
  const drop = new Set(ids);
  const nextSelected = new Set([...selected].filter((id) => !drop.has(id)));
  return { rows: rows.filter((row) => !drop.has(row.id)), selected: nextSelected };
}

/**
 * The selected rows as queue channels ({ id, login, displayName, profileImageUrl }, the shape in
 * js/events.js), in the order given (pass the sorted list so the queue follows the screen).
 *
 * @param {FollowRow[]} rows
 * @param {Set<string>} selected
 * @returns {Array<{ id: string, login: string, displayName: string, profileImageUrl: string }>}
 */
export function selectedQueueChannels(rows, selected) {
  return rows
    .filter((row) => selected.has(row.id))
    .map(({ id, login, displayName, profileImageUrl }) => ({
      id,
      login,
      displayName,
      profileImageUrl,
    }));
}

/**
 * Returns the URL if it is an https link on www.twitch.tv, otherwise an empty string, so data
 * from the API can never become a `javascript:` or off-site link.
 *
 * @param {string} url
 * @returns {string}
 */
export function safeTwitchUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'www.twitch.tv' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * Maps one Get Videos result (or its error) to a VOD state. A found VOD whose URL fails
 * `safeTwitchUrl` keeps its date but gets an empty `url`, and renders without a link.
 *
 * @param {{ data?: Array<{ url?: string, created_at?: string, published_at?: string, title?: string }> } | undefined} body
 * @param {unknown} [error]
 * @returns {VodState}
 */
export function mapVodResult(body, error) {
  if (error !== undefined && error !== null) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'error', message };
  }
  const video = body?.data?.[0];
  if (!video || !video.url) {
    return { status: 'none' };
  }
  return {
    status: 'found',
    url: safeTwitchUrl(video.url),
    date: video.created_at || video.published_at || '',
    title: video.title || '',
  };
}

/**
 * Counts for the summary line.
 *
 * @param {FollowRow[]} rows
 * @param {FollowRow[]} visible
 * @param {Set<string>} selected
 * @returns {{ total: number, shown: number, live: number, selected: number, selectedHidden: number }}
 */
export function countSummary(rows, visible, selected) {
  const visibleIds = new Set(visible.map((r) => r.id));
  let selectedHidden = 0;
  for (const id of selected) {
    if (!visibleIds.has(id)) selectedHidden += 1;
  }
  return {
    total: rows.length,
    shown: visible.length,
    live: rows.filter((r) => r.live).length,
    selected: selected.size,
    selectedHidden,
  };
}

/**
 * Swaps a Twitch CDN image's size suffix for a smaller one the CDN also serves, for example
 * "...-channel_offline_image-1920x1080.png" to "...-320x180.png". URLs that do not end in the
 * expected suffix are returned unchanged.
 *
 * @param {string} url
 * @param {string} from  e.g. "1920x1080"
 * @param {string} to  e.g. "320x180"
 * @returns {string}
 */
export function resizedImageUrl(url, from, to) {
  if (!url) return '';
  const marker = `-${from}.`;
  const at = url.lastIndexOf(marker);
  if (at === -1 || url.indexOf('/', at) !== -1) {
    return url;
  }
  return `${url.slice(0, at)}-${to}.${url.slice(at + marker.length)}`;
}
