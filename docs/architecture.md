# Architecture

Ink Sweep is plain HTML, CSS, and ES modules with no build step and no dependencies. `index.html` loads `js/app.js`, which imports everything else. The Content-Security-Policy in `index.html` allows scripts and styles from `'self'` only, so never add inline `<script>`, inline `style="..."` attributes, or `on*=` handler attributes. Setting `element.style` or `element.hidden` from JavaScript is fine.

## File ownership

Phase 2A and Phase 2B work in parallel. Each owns its own files and should not edit the other's or the foundation's. If a foundation change is needed, keep it minimal and call it out.

| File | Owner | Purpose |
| --- | --- | --- |
| `index.html` | Foundation | Page skeleton, CSP, mount points `#follows-view` and `#queue-view` |
| `css/base.css` | Foundation | Shared tokens (colors, spacing), header, buttons, notice banner |
| `js/app.js` | Foundation | Entry point: sign-in flow, header, "Clear all", builds the `ViewContext` and calls both views |
| `js/config.js` | Foundation | Client ID, scope, Twitch URLs, redirect URI |
| `js/auth.js` | Foundation | PKCE sign-in, refresh, validate, revoke |
| `js/pkce.js` | Foundation | Verifier, S256 challenge, state |
| `js/storage.js` | Foundation | Namespaced `localStorage` wrapper and the `KEYS` registry |
| `js/twitch-api.js` | Foundation | Helix client: headers, 401 retry, rate limits, paging, `chunk()` |
| `js/throttle.js` | Foundation | `runThrottled()` background queue with progress |
| `js/events.js` | Foundation | Event names for the shared bus between views |
| `js/time.js` | Foundation | Abortable `sleep()` |
| `js/views/follows.js`, `js/views/follows-*.js`, `css/follows.css` | Phase 2A | Follow list, filters, search, sort, selection, background VOD loading |
| `js/views/queue.js`, `js/views/queue-*.js`, `css/queue.css` | Phase 2B | Unfollow queue, follow re-check, history |
| `test/follows*.test.js` | Phase 2A | Tests for 2A's pure logic |
| `test/queue*.test.js` | Phase 2B | Tests for 2B's pure logic |

## View interface

`js/app.js` calls each view once after sign-in:

```js
initFollowsView(document.getElementById('follows-view'), ctx); // Phase 2A
initQueueView(document.getElementById('queue-view'), ctx);     // Phase 2B
```

Each view renders only inside its root element. `ctx` is a `ViewContext`:

| Field | Type | Notes |
| --- | --- | --- |
| `api` | Helix client | `get(path, params, { signal })`, `pages(...)`, `getAll(...)` |
| `user` | `{ id, login, displayName, profileImageUrl }` | The signed-in user |
| `bus` | `EventTarget` | Shared between the two views; names in `js/events.js` |
| `signal` | `AbortSignal` | Aborts on sign-out, "Clear all", or when the session ends (including sign-out or "Clear all" in another tab). Pass it to API calls and `runThrottled`, and remove `window`/`document` listeners when it fires. Treat an abort rejection as a quiet stop, not an error |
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

## Throttled queue (Phase 2A VOD loading)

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
- Every "sign in again" condition goes through `auth.endSession()`, which clears `KEYS.auth` and fires `onSessionEnded` once, so the shell shows the sign-in screen and aborts `ctx.signal`. Another tab removing `KEYS.auth` (sign-out or "Clear all") ends this tab's session through the `storage` event.
- "Clear all" stops the views first, clears local data, then revokes the token with a 12 second timeout. Validate and refresh responses that arrive after that are dropped.
- The session is validated at startup, hourly, and when the tab becomes visible after more than an hour.

## Cross-view events

Defined in `js/events.js`. Channels passed between views use `{ id, login, displayName, profileImageUrl }`.

| Event | Direction | `detail` |
| --- | --- | --- |
| `EVENTS.queueStart` | 2A to 2B | `{ channels: Channel[] }` |
| `EVENTS.unfollowed` | 2B to 2A | `{ ids: string[] }` |

```js
ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueStart, { detail: { channels } }));
ctx.bus.addEventListener(EVENTS.queueStart, (e) => start(e.detail.channels), { signal: ctx.signal });
```

## Storage

All keys are prefixed with `inksweep:` and listed in `KEYS` in `js/storage.js`. "Clear all" removes every prefixed key, so new keys are covered automatically, but add them to `KEYS` so they are documented in one place.

| Key | Owner | Contents |
| --- | --- | --- |
| `KEYS.auth` | Foundation | Access token, refresh token, expiry, user id, login |
| `KEYS.pkce` | Foundation | Verifier and state during the sign-in redirect |
| `KEYS.queue` | Phase 2B | In-progress unfollow queue |
| `KEYS.history` | Phase 2B | Finished queues |

The follow list is never cached; it reloads on every visit.
