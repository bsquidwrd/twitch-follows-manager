# Architecture

Ink Sweep is plain HTML, CSS, and ES modules with no build step and no dependencies. `index.html` loads `js/app.js`, which imports everything else. The Content-Security-Policy in `index.html` allows scripts and styles from `'self'` only, so never add inline `<script>`, inline `style="..."` attributes, or `on*=` handler attributes. Setting `element.style` or `element.hidden` from JavaScript is fine.

## Modules

The app has three areas: the shell (sign-in, storage, API client, shared plumbing), the follow list view, and the unfollow queue view. The two views talk only through the shared event bus and never import each other.

| File | Area | Purpose |
| --- | --- | --- |
| `index.html` | Shell | Page skeleton, CSP, mount points `#follows-view` and `#queue-view` |
| `privacy.html` | Shell | Privacy policy. Static, with no scripts and its own stricter CSP. Update it and its date when the app changes what it stores or requests |
| `css/base.css` | Shell | Shared tokens (colors, spacing), header, footer, buttons, notice banner, privacy page text |
| `js/app.js` | Shell | Entry point: sign-in flow, header, "Clear all", builds the `ViewContext` and calls both views |
| `js/config.js` | Shell | Client ID, scope, Twitch URLs, redirect URI |
| `js/auth.js` | Shell | PKCE sign-in, refresh, validate, revoke |
| `js/pkce.js` | Shell | Verifier, S256 challenge, state |
| `js/storage.js` | Shell | Namespaced `localStorage` wrapper and the `KEYS` registry |
| `js/twitch-api.js` | Shell | Helix client: headers, 401 retry, rate limits, paging, `chunk()` |
| `js/throttle.js` | Shell | `runThrottled()` background queue with progress |
| `js/events.js` | Shell | Event names for the shared bus between views |
| `js/time.js` | Shell | Abortable `sleep()` |
| `js/views/follows.js`, `js/views/follows-*.js`, `css/follows.css` | Follow list | Follow list, filters, search, sort, selection, background VOD loading |
| `js/views/queue.js`, `js/views/queue-*.js`, `css/queue.css` | Unfollow queue | Unfollow queue, follow re-check, history |
| `test/follows*.test.js` | Follow list | Tests for the follow list's pure logic |
| `test/queue*.test.js` | Unfollow queue | Tests for the queue's pure logic |

## View interface

`js/app.js` calls each view once after sign-in:

```js
initFollowsView(document.getElementById('follows-view'), ctx); // Follow list
initQueueView(document.getElementById('queue-view'), ctx);     // Unfollow queue
```

Each view renders only inside its root element. `ctx` is a `ViewContext`:

| Field | Type | Notes |
| --- | --- | --- |
| `api` | Helix client | `get(path, params, { signal })`, `pages(...)`, `getAll(...)` |
| `user` | `{ id, login, displayName, profileImageUrl }` | The signed-in user |
| `bus` | `EventTarget` | Shared between the two views; names in `js/events.js` |
| `signal` | `AbortSignal` | Aborts on "Clear all" or when the session ends (including "Clear all" in another tab). Pass it to API calls and `runThrottled`, and remove `window`/`document` listeners when it fires. Treat an abort rejection as a quiet stop, not an error |
| `storage` | `AppStorage` | `get(key, fallback)`, `set(key, value)`, `remove(key)`; use `KEYS.*` |
| `notify` | `(message, { error }) => void` | Shows the shared notice banner |

## Helix client

```js
const body = await ctx.api.get('/users', { id: ids }, { signal: ctx.signal }); // id=1&id=2...
const follows = await ctx.api.getAll('/channels/followed', { user_id: ctx.user.id }, { signal: ctx.signal });
for await (const page of ctx.api.pages('/channels/followed', { user_id: ctx.user.id })) { /* page is data[] */ }
```

- Array params become repeated query params. Use `chunk(ids, 100)` from `js/twitch-api.js` for Get Users and Get Streams.
- `pages` and `getAll` default to `first=100` and follow `pagination.cursor`.
- A 401 retries once: with the stored token when another call already refreshed it, otherwise after a refresh. If the session cannot be recovered the call rejects with `AuthRequiredError` and the shell already shows the sign-in screen, so views can stop quietly.
- Any other non-2xx response rejects with `HelixError` (`status`, `message`).
- The client waits when `Ratelimit-Remaining` is nearly empty and retries 429s after `Ratelimit-Reset`.

## Throttled queue (VOD loading)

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

## Sessions across tabs

- Refresh tokens are single use. Refreshes are single-flight within a tab and serialized across tabs with `navigator.locks` (`inksweep:refresh`) where available. A refresh rejected with 400 or 401 adopts another tab's newer session when one is stored, and otherwise ends the session. Network errors, 5xx, and 429 keep the session.
- Every "sign in again" condition goes through `auth.endSession()`, which clears `KEYS.auth` and fires `onSessionEnded` once, so the shell shows the sign-in screen and aborts `ctx.signal`. Another tab removing `KEYS.auth` ("Clear all" or a session ending) ends this tab's session through the `storage` event.
- "Clear all" stops the views first, clears local data, then revokes the token with a 12 second timeout. Validate and refresh responses that arrive after that are dropped.
- The session is validated at startup, hourly, and when the tab becomes visible after more than an hour.

## Cross-view events

Defined in `js/events.js`. Channels passed between views use `{ id, login, displayName, profileImageUrl }`.

| Event | Direction | `detail` |
| --- | --- | --- |
| `EVENTS.queueStart` | Follow list to queue | `{ channels: Channel[] }` |
| `EVENTS.unfollowed` | Queue to follow list | `{ ids: string[] }` |
| `EVENTS.queueActive` | Queue to follow list | `{ active: boolean }` |

`queueActive` is sent only when the value changes, including at startup when a saved queue is resumed. The follow list collapses while a queue is active. The follow list view must be initialized first so it hears the startup event.

```js
ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueStart, { detail: { channels } }));
ctx.bus.addEventListener(EVENTS.queueStart, (e) => start(e.detail.channels), { signal: ctx.signal });
```

## Storage

All keys are prefixed with `inksweep:` and listed in `KEYS` in `js/storage.js`. "Clear all" removes every prefixed key, so new keys are covered automatically, but add them to `KEYS` so they are documented in one place.

| Key | Area | Contents |
| --- | --- | --- |
| `KEYS.auth` | Shell | Access token, refresh token, expiry, user id, login |
| `KEYS.pkce` | Shell | Verifier and state during the sign-in redirect |
| `KEYS.queue` | Unfollow queue | In-progress unfollow queue, tagged with the Twitch user id it belongs to |
| `KEYS.history` | Unfollow queue | Finished queues, each tagged with its Twitch user id. Only the signed-in account's queue and history are shown |

The follow list is never cached; it reloads on every visit.
