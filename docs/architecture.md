# Architecture

Ink Sweep is plain HTML, CSS, and ES modules with no build step and no dependencies. `index.html` loads `js/app.js`, which imports everything else. The Content-Security-Policy in `index.html` allows scripts and styles from `'self'` only, so never add inline `<script>`, inline `style="..."` attributes, or `on*=` handler attributes. Setting `element.style` or `element.hidden` from JavaScript is fine.

## Modules

The app has three areas: the shell (sign-in, storage, API client, shared plumbing), the follow list view, and the unfollow queue view. The two views share the event bus and the selection, and never import each other.

| File | Area | Purpose |
| --- | --- | --- |
| `index.html` | Shell | Page skeleton, CSP, the tab bar, and the panels `#follows-view`, `#queue-view`, and `#history-view` |
| `privacy.html` | Shell | Privacy policy. Static, with no scripts and its own stricter CSP. Update it and its date when the app changes what it stores or requests |
| `css/base.css` | Shell | Shared tokens (colors, spacing), header, tabs, footer, buttons, modal, notice banner, privacy page text |
| `js/app.js` | Shell | Entry point: sign-in flow, header, "Sign out", builds the `ViewContext` and calls both views |
| `js/config.js` | Shell | Client ID, scopes, Twitch URLs, redirect URI |
| `js/auth.js` | Shell | PKCE sign-in, refresh, validate, revoke |
| `js/pkce.js` | Shell | Verifier, S256 challenge, state |
| `js/storage.js` | Shell | Namespaced `localStorage` wrapper and the `KEYS` registry |
| `js/twitch-api.js` | Shell | Helix client: headers, 401 retry, rate limits, paging, `chunk()` |
| `js/throttle.js` | Shell | `runThrottled()` background queue with progress |
| `js/dialog.js` | Shell | `confirmDialog()`, the confirmation modal |
| `js/events.js` | Shell | Event names for the shared bus between views |
| `js/selection.js` | Shell | The selected channels, shared by both views and saved in the browser |
| `js/tabs.js` | Shell | Follows, Queue, and History tabs |
| `js/time.js` | Shell | Abortable `sleep()` |
| `js/views/follows.js`, `js/views/follows-*.js`, `css/follows.css` | Follow list | Follow list and grid, filters, search, sort, checkboxes, VOD loading |
| `js/views/queue.js`, `js/views/queue-*.js`, `css/queue.css` | Unfollow queue | Selection review, unfollow queue, follow re-check, automatic unfollowing (`queue-auto.js`), history, history export and import |
| `test/follows*.test.js` | Follow list | Tests for the follow list's pure logic |
| `test/queue*.test.js` | Unfollow queue | Tests for the queue's pure logic |

## View interface

`js/app.js` calls each view once after sign-in:

```js
initFollowsView(followsPanel, ctx);                                       // Follow list
initQueueView({ queueRoot: queuePanel, historyRoot: historyPanel }, ctx); // Queue and History tabs
```

Each view renders only inside the panels it is given. `ctx` is a `ViewContext`:

| Field | Type | Notes |
| --- | --- | --- |
| `api` | Helix client | `get(path, params, { signal })`, `put(...)`, `del(...)`, `pages(...)`, `getAll(...)` |
| `blocks` | `{ allowed, request, drop, grantedFor }` | Optional permission to manage the block list; see Automatic unfollowing |
| `user` | `{ id, login, displayName, profileImageUrl }` | The signed-in user |
| `bus` | `EventTarget` | Shared between the two views; names in `js/events.js` |
| `signal` | `AbortSignal` | Aborts on "Sign out" or when the session ends (including "Sign out" in another tab). Pass it to API calls and `runThrottled`, and remove `window`/`document` listeners when it fires. Treat an abort rejection as a quiet stop, not an error |
| `storage` | `AppStorage` | `get(key, fallback)`, `set(key, value)`, `remove(key)`; use `KEYS.*` |
| `selection` | `Selection` | `channels()`, `ids()`, `add(channels)`, `remove(ids)`, `keepOnly(ids)`, `clear()`; see Cross-view events |
| `tabs` | `{ show, setLabel }` | `show(TABS.queue, { focus: true })` opens a tab and focuses its heading |
| `confirm` | `({ title, body, confirm, danger }) => Promise<boolean>` | Asks in a modal. The page keeps running while it is open, so re-check state after the answer. Use it instead of `window.confirm` |
| `notify` | `(message, { error }) => void` | Shows the shared notice banner |
| `announce` | `(message) => void` | Reads a message out to screen readers, whichever tab is open |

## Helix client

```js
const body = await ctx.api.get('/users', { id: ids }, { signal: ctx.signal }); // id=1&id=2...
const follows = await ctx.api.getAll('/channels/followed', { user_id: ctx.user.id }, { signal: ctx.signal });
for await (const page of ctx.api.pages('/channels/followed', { user_id: ctx.user.id })) { /* page is data[] */ }
```

- Array params become repeated query params. Use `chunk(ids, 100)` from `js/twitch-api.js` for Get Users and Get Streams.
- `pages` and `getAll` default to `first=100` and follow `pagination.cursor`.
- A 401 retries once: with the stored token when another call already refreshed it, otherwise after a refresh. If the session cannot be recovered the call rejects with `AuthRequiredError` and the shell already shows the sign-in screen, so views can stop quietly.
- `put` and `del` take the same arguments as `get`. A 204 resolves to `null`.
- Any other non-2xx response rejects with `HelixError` (`status`, `message`).
- The client waits when `Ratelimit-Remaining` is nearly empty and retries 429s after `Ratelimit-Reset`.

## Throttled queue (VOD loading)

VODs load only when the user clicks "Load latest VODs", because it takes one request per channel.

```js
import { runThrottled } from '../throttle.js';

runThrottled(channels, (ch, { signal }) =>
  ctx.api.get('/videos', { user_id: ch.id, first: 1, sort: 'time', type: 'archive' }, { signal }), {
    signal: ctx.signal,
    onProgress: ({ done, total }) => { /* "Loading VODs: done of total" */ },
    onItem: (ch, body, error) => { /* update one row */ },
  });
```

Defaults: 600 starts per minute and 4 at a time, which leaves room under Twitch's 800 points per minute for the rest of the app. A failed item is reported through `onItem` and the run continues. `AuthRequiredError`, an abort, or an exception thrown from `onItem` or `onProgress` stops the run: no lane starts another item, the `signal` handed to in-flight workers aborts with that error, and the run rejects with it once every lane has stopped. Keep `onItem` and `onProgress` from throwing unless stopping the run is what you want.

## Automatic unfollowing

Twitch has no unfollow endpoint. Blocking a channel removes the follow in both directions, and unblocking does not restore it, so `autoUnfollow()` in `js/views/queue-auto.js` blocks, polls Get Followed Channels until the follow is gone, then unblocks. Twitch does not document that side effect, so the follow check is what decides success.

- **Permission.** `user:manage:blocked_users` is never part of a normal sign-in. `ctx.blocks.request(tab)` sends the user to Twitch for it and comes back to that tab (`grantedFor`). `ctx.blocks.drop()` revokes the token and signs in again with read-only access. Check `ctx.blocks.allowed()` before any `/users/blocks` call: a missing scope is a 401, which would end the session.
- **Nothing is left blocked silently.** A channel's `block` (`BLOCK` in `queue-model.js`) is saved to `KEYS.queue` before the block is sent. If the run is cut off, the queue comes back paused and resuming finishes the unblock. `existing` marks channels the user had already blocked, which are never unblocked. Once `block` is saved, never read the block list to decide whether a block is the user's own.
- **The user starts every run.** A queue runs only after a confirmation, or Resume after a reload. Any error pauses it.
- **One tab at a time.** `navigator.locks` (`inksweep:auto-unfollow`) keeps two tabs from running the same queue.
- **History.** `blocked` on a history channel is the last known state. With permission, it is refreshed from Twitch when the app loads.

## Sessions across tabs

- Refresh tokens are single use. Refreshes are single-flight within a tab and serialized across tabs with `navigator.locks` (`inksweep:refresh`) where available. A refresh rejected with 400 or 401 adopts another tab's newer session when one is stored, and otherwise ends the session. Network errors, 5xx, and 429 keep the session.
- Every "sign in again" condition goes through `auth.endSession()`, which clears `KEYS.auth` and fires `onSessionEnded` once, so the shell shows the sign-in screen and aborts `ctx.signal`. Another tab removing `KEYS.auth` ("Sign out" or a session ending) ends this tab's session through the `storage` event.
- "Sign out" stops the views first, clears local data, then revokes the token with a 12 second timeout. Validate and refresh responses that arrive after that are dropped.
- The session is validated at startup, hourly, and when the tab becomes visible after more than an hour.

## Cross-view events

Defined in `js/events.js`. Channels shared between views use `{ id, login, displayName, profileImageUrl }`.

| Event | Direction | `detail` |
| --- | --- | --- |
| `EVENTS.selectionChanged` | Selection to both views | None; read `ctx.selection` |
| `EVENTS.unfollowed` | Queue to follow list | `{ ids: string[] }` |

The selection is not passed in events. It lives in `ctx.selection` (`js/selection.js`): the follow list adds and removes channels, the Queue tab lists them for review, and starting a queue or adding to one empties it. Both views re-read it on `selectionChanged`, so there is never a second copy to keep in step.

```js
ctx.selection.add([channel]);
ctx.bus.addEventListener(EVENTS.selectionChanged, () => render(ctx.selection.channels()), { signal: ctx.signal });
```

## Tabs

`js/tabs.js` switches between the Follows, Queue, and History panels by setting `hidden`. Panels are never rebuilt on a switch, so search text, filters, and how far the follow list is expanded stay as they were. The shell opens Follows after sign-in, and the queue view opens Queue instead when it resumes a saved queue. The queue view also sets the Queue tab's label.

Live regions inside a hidden panel are never read out, so use `ctx.announce` for screen reader messages that can arrive while another tab is open.

## Storage

All keys are prefixed with `inksweep:` and listed in `KEYS` in `js/storage.js`. "Sign out" removes every prefixed key, so new keys are covered automatically, but add them to `KEYS` so they are documented in one place.

| Key | Area | Contents |
| --- | --- | --- |
| `KEYS.auth` | Shell | Access token, refresh token, expiry, user id, login |
| `KEYS.pkce` | Shell | Verifier and state during the sign-in redirect |
| `KEYS.selection` | Shell | Channels selected but not yet in a queue, tagged with the Twitch user id they belong to. Removed when nothing is selected |
| `KEYS.followsView` | Follow list | `list` or `grid` |
| `KEYS.queue` | Unfollow queue | In-progress unfollow queue, tagged with the Twitch user id it belongs to |
| `KEYS.history` | Unfollow queue | Finished queues, each tagged with its Twitch user id. Only the signed-in account's queue and history are shown |

History export and import use a JSON file with the signed-in account's entries (`buildHistoryFile()` and `parseHistoryFile()` in `js/views/queue-model.js`). Import only adds: an entry already in history keeps its stored copy, and entries from another Twitch account are refused. Treat a file as untrusted input and validate it through `parseHistoryFile()`.

The follow list is never cached; it reloads on every visit. Once it has loaded, saved selections the user no longer follows are dropped.
