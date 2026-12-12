import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FILTERS,
  PAGE_SIZES,
  SORTS,
  countSummary,
  filterChannels,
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
} from '../js/views/follows-model.js';

const follows = [
  { broadcaster_id: '1', broadcaster_login: 'alpha', broadcaster_name: 'Alpha', followed_at: '2022-01-01T00:00:00Z' },
  { broadcaster_id: '2', broadcaster_login: 'bravo', broadcaster_name: 'Bravo', followed_at: '2024-06-01T00:00:00Z' },
  { broadcaster_id: '3', broadcaster_login: 'charlie_tv', broadcaster_name: 'Charlie', followed_at: '2020-03-15T00:00:00Z' },
  { broadcaster_id: '4', broadcaster_login: 'gone', broadcaster_name: 'Gone', followed_at: '2023-02-02T00:00:00Z' },
];

const users = [
  { id: '1', login: 'alpha', display_name: 'Alpha', profile_image_url: 'https://static-cdn.jtvnw.net/a-profile_image-300x300.png', offline_image_url: 'https://static-cdn.jtvnw.net/a-channel_offline_image-1920x1080.png' },
  { id: '2', login: 'bravo', display_name: 'BravoTV', profile_image_url: 'https://static-cdn.jtvnw.net/b.png', offline_image_url: '' },
  { id: '3', login: 'charlie_tv', display_name: 'Charlie', profile_image_url: '', offline_image_url: '' },
];

const streams = [{ user_id: '2', type: 'live' }];

function rows() {
  return mergeChannels(follows, users, streams);
}

test('mergeChannels joins follows, users, and live status', () => {
  const merged = rows();
  assert.equal(merged.length, 4);
  assert.deepEqual(merged[0], {
    id: '1',
    login: 'alpha',
    displayName: 'Alpha',
    profileImageUrl: users[0].profile_image_url,
    offlineImageUrl: users[0].offline_image_url,
    followedAt: '2022-01-01T00:00:00Z',
    live: false,
  });
  assert.equal(merged[1].displayName, 'BravoTV');
  assert.equal(merged[1].live, true);
  assert.equal(merged[1].offlineImageUrl, '');
});

test('mergeChannels falls back to follow data when Get Users omits a channel', () => {
  const gone = rows().find((r) => r.id === '4');
  assert.deepEqual(gone, {
    id: '4',
    login: 'gone',
    displayName: 'Gone',
    profileImageUrl: '',
    offlineImageUrl: '',
    followedAt: '2023-02-02T00:00:00Z',
    live: false,
  });
});

test('mergeChannels drops duplicate follows and ignores non-live stream types', () => {
  const merged = mergeChannels([...follows, follows[0]], users, [{ user_id: '1', type: '' }, { user_id: '3', type: 'rerun' }]);
  assert.equal(merged.length, 4);
  assert.equal(merged.find((r) => r.id === '1').live, true);
  assert.equal(merged.find((r) => r.id === '3').live, false);
});

test('filterChannels filters by live status', () => {
  assert.deepEqual(filterChannels(rows(), { filter: FILTERS.live }).map((r) => r.id), ['2']);
  assert.deepEqual(filterChannels(rows(), { filter: FILTERS.offline }).map((r) => r.id), ['1', '3', '4']);
  assert.equal(filterChannels(rows(), { filter: FILTERS.all }).length, 4);
});

test('filterChannels searches display name and login, ignoring case and whitespace', () => {
  assert.deepEqual(filterChannels(rows(), { query: '  BRAVOtv ' }).map((r) => r.id), ['2']);
  assert.deepEqual(filterChannels(rows(), { query: '_tv' }).map((r) => r.id), ['3']);
  assert.deepEqual(filterChannels(rows(), { query: 'bravo' }).map((r) => r.id), ['2']);
  assert.equal(filterChannels(rows(), { query: 'zzz' }).length, 0);
  assert.equal(filterChannels(rows(), { query: '' }).length, 4);
});

test('filterChannels combines filter and search', () => {
  assert.deepEqual(filterChannels(rows(), { filter: FILTERS.live, query: 'alpha' }), []);
  assert.deepEqual(filterChannels(rows(), { filter: FILTERS.offline, query: 'a' }).map((r) => r.id), ['1', '3']);
});

test('sortChannels orders by follow date in both directions without mutating input', () => {
  const input = rows();
  const before = input.map((r) => r.id);
  assert.deepEqual(sortChannels(input, SORTS.newest).map((r) => r.id), ['2', '4', '1', '3']);
  assert.deepEqual(sortChannels(input, SORTS.oldest).map((r) => r.id), ['3', '1', '4', '2']);
  assert.deepEqual(input.map((r) => r.id), before);
});

test('sortChannels breaks ties by login', () => {
  const tied = mergeChannels(
    [
      { broadcaster_id: '9', broadcaster_login: 'zed', broadcaster_name: 'Zed', followed_at: '2022-01-01T00:00:00Z' },
      { broadcaster_id: '8', broadcaster_login: 'amy', broadcaster_name: 'Amy', followed_at: '2022-01-01T00:00:00Z' },
    ],
    [],
    [],
  );
  assert.deepEqual(sortChannels(tied, SORTS.newest).map((r) => r.login), ['amy', 'zed']);
});

test('visibleChannels filters then sorts', () => {
  const visible = visibleChannels(rows(), { filter: FILTERS.offline, query: '', sort: SORTS.oldest });
  assert.deepEqual(visible.map((r) => r.id), ['3', '1', '4']);
});

test('toggleSelectAllVisible selects only visible rows and keeps hidden selections', () => {
  const all = rows();
  const visible = filterChannels(all, { filter: FILTERS.offline });
  const start = new Set(['2']);
  const next = toggleSelectAllVisible(start, visible);
  assert.deepEqual([...next].sort(), ['1', '2', '3', '4']);
  assert.deepEqual([...start], ['2'], 'input set is not mutated');
});

test('toggleSelectAllVisible clears visible rows when all are selected', () => {
  const visible = filterChannels(rows(), { filter: FILTERS.offline });
  const next = toggleSelectAllVisible(new Set(['1', '2', '3', '4']), visible);
  assert.deepEqual([...next], ['2']);
});

test('toggleSelectAllVisible selects the rest when only some are selected', () => {
  const visible = filterChannels(rows(), { filter: FILTERS.offline });
  const next = toggleSelectAllVisible(new Set(['1']), visible);
  assert.deepEqual([...next].sort(), ['1', '3', '4']);
});

test('toggleSelectAllVisible with nothing visible changes nothing', () => {
  const next = toggleSelectAllVisible(new Set(['1']), []);
  assert.deepEqual([...next], ['1']);
});

test('visibleSelectionState reports all, some, or none', () => {
  const visible = filterChannels(rows(), { filter: FILTERS.offline });
  assert.equal(visibleSelectionState(new Set(), visible), 'none');
  assert.equal(visibleSelectionState(new Set(['2']), visible), 'none');
  assert.equal(visibleSelectionState(new Set(['1']), visible), 'some');
  assert.equal(visibleSelectionState(new Set(['1', '3', '4']), visible), 'all');
  assert.equal(visibleSelectionState(new Set(), []), 'none');
});

test('removeChannels drops rows and selection entries', () => {
  const { rows: left, selected } = removeChannels(rows(), new Set(['1', '2']), ['2', '3']);
  assert.deepEqual(left.map((r) => r.id), ['1', '4']);
  assert.deepEqual([...selected], ['1']);
});

test('selectedQueueChannels returns the cross-view channel shape in the given order', () => {
  const sorted = sortChannels(rows(), SORTS.newest);
  const channels = selectedQueueChannels(sorted, new Set(['1', '2']));
  assert.deepEqual(channels, [
    { id: '2', login: 'bravo', displayName: 'BravoTV', profileImageUrl: 'https://static-cdn.jtvnw.net/b.png' },
    { id: '1', login: 'alpha', displayName: 'Alpha', profileImageUrl: users[0].profile_image_url },
  ]);
});

test('countSummary counts shown, live, selected, and selected-but-hidden', () => {
  const all = rows();
  const visible = filterChannels(all, { filter: FILTERS.live });
  assert.deepEqual(countSummary(all, visible, new Set(['1', '2'])), {
    total: 4,
    shown: 1,
    live: 1,
    selected: 2,
    selectedHidden: 1,
  });
});

test('followDuration counts calendar years, months, and days', () => {
  const now = new Date(2026, 11, 12, 9);
  const since = (...date) => followDuration(new Date(...date).toISOString(), now);
  assert.equal(since(2023, 9, 12, 20), '3 years, 2 months');
  assert.equal(since(2023, 9, 13), '3 years, 1 month');
  assert.equal(since(2024, 11, 12), '2 years');
  assert.equal(since(2025, 11, 13), '11 months');
  assert.equal(since(2025, 10, 12), '1 year, 1 month');
  assert.equal(since(2026, 10, 12), '1 month');
  assert.equal(since(2026, 10, 13), '29 days');
  assert.equal(since(2026, 11, 11, 23), '1 day');
  assert.equal(since(2026, 11, 12, 1), 'less than a day');
  assert.equal(since(2026, 11, 13), 'less than a day');
  assert.equal(followDuration('', now), '');
});

test('paginate slices pages and reports positions', () => {
  const many = Array.from({ length: 179 }, (_, i) => ({ id: String(i + 1) }));
  assert.equal(PAGE_SIZES[0], 25);

  const first = paginate(many, { page: 1, pageSize: 25 });
  assert.deepEqual(
    { ...first, rows: first.rows.length },
    { rows: 25, page: 1, pages: 8, from: 1, to: 25 },
  );
  const last = paginate(many, { page: 8, pageSize: 25 });
  assert.deepEqual(last.rows.map((r) => r.id), ['176', '177', '178', '179']);
  assert.deepEqual([last.from, last.to], [176, 179]);
  assert.equal(paginate(many, { page: 1, pageSize: 100 }).pages, 2);
});

test('paginate clamps a page past the end and handles an empty list', () => {
  const rows25 = Array.from({ length: 25 }, (_, i) => ({ id: String(i) }));
  assert.equal(paginate(rows25, { page: 2, pageSize: 25 }).page, 1);
  assert.deepEqual(paginate([], { page: 3, pageSize: 25 }), { rows: [], page: 1, pages: 1, from: 0, to: 0 });
});

test('mapVodResult maps a found VOD', () => {
  const body = {
    data: [
      {
        id: '2277656159',
        url: 'https://www.twitch.tv/videos/2277656159',
        created_at: '2024-10-16T18:31:23Z',
        published_at: '2024-10-16T18:31:24Z',
        title: 'Standard Output',
        type: 'archive',
      },
    ],
    pagination: {},
  };
  assert.deepEqual(mapVodResult(body), {
    status: 'found',
    url: 'https://www.twitch.tv/videos/2277656159',
    date: '2024-10-16T18:31:23Z',
    title: 'Standard Output',
  });
});

test('mapVodResult drops VOD links that are not https on www.twitch.tv', () => {
  for (const url of [
    'javascript:alert(1)',
    'http://www.twitch.tv/videos/1',
    'https://evil.invalid/videos/1',
    'not a url',
  ]) {
    const state = mapVodResult({ data: [{ url, created_at: '2026-12-01T00:00:00Z' }] });
    assert.equal(state.status, 'found');
    assert.equal(state.url, '');
    assert.equal(state.date, '2026-12-01T00:00:00Z');
  }
});

test('mapVodResult maps an empty response to none', () => {
  assert.deepEqual(mapVodResult({ data: [], pagination: {} }), { status: 'none' });
  assert.deepEqual(mapVodResult({}), { status: 'none' });
  assert.deepEqual(mapVodResult(undefined), { status: 'none' });
});

test('mapVodResult maps an error', () => {
  assert.deepEqual(mapVodResult(undefined, new Error('Twitch API error (HTTP 500)')), {
    status: 'error',
    message: 'Twitch API error (HTTP 500)',
  });
  assert.deepEqual(mapVodResult(undefined, 'boom'), { status: 'error', message: 'boom' });
});

test('resizedImageUrl swaps a known size suffix and leaves others alone', () => {
  assert.equal(
    resizedImageUrl('https://static-cdn.jtvnw.net/jtv_user_pictures/x-channel_offline_image-1920x1080.jpeg', '1920x1080', '320x180'),
    'https://static-cdn.jtvnw.net/jtv_user_pictures/x-channel_offline_image-320x180.jpeg',
  );
  assert.equal(
    resizedImageUrl('https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-300x300.png', '300x300', '70x70'),
    'https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-70x70.png',
  );
  assert.equal(resizedImageUrl('https://static-cdn.jtvnw.net/other.png', '300x300', '70x70'), 'https://static-cdn.jtvnw.net/other.png');
  assert.equal(resizedImageUrl('https://example.test/-300x300.d/file.png', '300x300', '70x70'), 'https://example.test/-300x300.d/file.png');
  assert.equal(resizedImageUrl('', '300x300', '70x70'), '');
});
