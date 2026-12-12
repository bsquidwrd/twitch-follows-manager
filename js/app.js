/**
 * App shell and entry point.
 *
 * Startup: finish a sign-in redirect if present, validate the session (hourly after, and when
 * the tab becomes visible if an hour has passed, since background timers drift), load the
 * signed-in user, show the header, then call each view's init function with a ViewContext.
 * "Clear all", the session ending, or "Clear all" in another tab aborts ctx.signal so views stop
 * background work. If the user cannot be loaded, the header still shows "Clear all" and a Retry
 * button.
 */

import { CLIENT_ID, VALIDATE_INTERVAL_MS } from './config.js';
import { storage } from './storage.js';
import { AuthRequiredError, createAuth } from './auth.js';
import { createHelixClient } from './twitch-api.js';
import { initFollowsView } from './views/follows.js';
import { initQueueView } from './views/queue.js';

/**
 * Everything a view gets. Views render only inside their own root element.
 *
 * @typedef {object} ViewContext
 * @property {ReturnType<typeof createHelixClient>} api  Helix client (get, pages, getAll).
 * @property {{ id: string, login: string, displayName: string, profileImageUrl: string }} user
 *   The signed-in user.
 * @property {EventTarget} bus  Shared event bus; event names are in js/events.js.
 * @property {AbortSignal} signal  Aborts on "Clear all" or when the session ends. Pass it to api calls and
 *   runThrottled, and remove any window/document listeners when it fires.
 * @property {import('./storage.js').AppStorage} storage  Namespaced storage; keys in KEYS.
 * @property {(message: string, options?: { error?: boolean }) => void} notify  Shows a banner.
 */

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const els = {
  brand: $('brand'),
  toTop: /** @type {HTMLButtonElement} */ ($('to-top')),
  account: $('account'),
  accountAvatar: /** @type {HTMLImageElement} */ ($('account-avatar')),
  accountName: $('account-name'),
  clearAll: /** @type {HTMLButtonElement} */ ($('clear-all')),
  retry: /** @type {HTMLButtonElement} */ ($('retry')),
  notice: $('notice'),
  signedOut: $('signed-out'),
  signIn: /** @type {HTMLButtonElement} */ ($('sign-in')),
  loading: $('loading'),
  signedIn: $('signed-in'),
  followsView: $('follows-view'),
  queueView: $('queue-view'),
};

/** @type {AbortController | null} */
let appSession = null;
/** @type {ReturnType<typeof setInterval> | null} */
let validateTimer = null;
/** When the session was last validated (epoch ms). */
let lastValidatedAt = 0;

const auth = createAuth({
  storage,
  onSessionEnded: (error) => showSignedOut(error.message, { error: true }),
});
const api = createHelixClient({ auth, clientId: CLIENT_ID });

function notify(message, { error = false } = {}) {
  els.notice.textContent = message;
  els.notice.classList.toggle('is-error', error);
  els.notice.hidden = !message;
}

function endAppSession() {
  if (validateTimer !== null) {
    clearInterval(validateTimer);
    validateTimer = null;
  }
  appSession?.abort(new AuthRequiredError('Signed out.'));
  appSession = null;
  els.followsView.replaceChildren();
  els.queueView.replaceChildren();
}

function showSignedOut(message = '', { error = false } = {}) {
  endAppSession();
  els.loading.hidden = true;
  els.account.hidden = true;
  els.retry.hidden = true;
  els.signedIn.hidden = true;
  els.signedOut.hidden = false;
  els.signIn.disabled = false;
  if (message) {
    notify(message, { error });
  }
}

function showSignedIn(user) {
  els.loading.hidden = true;
  els.signedOut.hidden = true;
  els.retry.hidden = true;
  els.accountName.textContent = user.displayName;
  if (user.profileImageUrl) {
    els.accountAvatar.src = user.profileImageUrl;
    els.accountAvatar.hidden = false;
  } else {
    els.accountAvatar.hidden = true;
  }
  els.account.hidden = false;
  els.signedIn.hidden = false;
}

async function loadUser() {
  const body = await api.get('/users');
  const raw = body.data?.[0];
  if (!raw) {
    throw new Error('Twitch did not return your account details.');
  }
  return {
    id: raw.id,
    login: raw.login,
    displayName: raw.display_name || raw.login,
    profileImageUrl: raw.profile_image_url || '',
  };
}

/** Account area without a loaded user: just "Clear all" and Retry, so the page is never stuck. */
function showUserLoadFailed() {
  els.loading.hidden = true;
  els.signedOut.hidden = true;
  els.accountAvatar.hidden = true;
  els.accountName.textContent = '';
  els.retry.hidden = false;
  els.retry.disabled = false;
  els.account.hidden = false;
}

function validateNow() {
  lastValidatedAt = Date.now();
  return auth.validate();
}

function startValidationTimer() {
  validateTimer = setInterval(() => {
    // AuthRequiredError already triggers onSessionEnded; network failures keep the session.
    validateNow().catch(() => {});
  }, VALIDATE_INTERVAL_MS);
}

function onVisibilityChange() {
  if (document.visibilityState !== 'visible' || appSession === null) {
    return;
  }
  if (Date.now() - lastValidatedAt >= VALIDATE_INTERVAL_MS) {
    validateNow().catch(() => {});
  }
}

async function startSignedIn() {
  els.loading.hidden = false;
  let validation;
  try {
    validation = await validateNow();
  } catch (error) {
    showSignedOut(error.message, { error: true });
    return;
  }
  if (validation === null) {
    notify('Could not reach Twitch to check your sign-in. Some data may not load.', { error: true });
  }

  let user;
  try {
    user = await loadUser();
  } catch (error) {
    if (error instanceof AuthRequiredError) {
      showSignedOut(error.message, { error: true });
    } else {
      showUserLoadFailed();
      notify(`Could not load your Twitch account: ${error.message}`, { error: true });
    }
    return;
  }
  if (auth.getSession() === null) {
    // The session ended (for example in another tab) while the user was loading.
    showSignedOut();
    return;
  }

  appSession = new AbortController();
  startValidationTimer();
  showSignedIn(user);

  /** @type {ViewContext} */
  const ctx = {
    api,
    user,
    bus: new EventTarget(),
    signal: appSession.signal,
    storage,
    notify,
  };
  initFollowsView(els.followsView, ctx);
  initQueueView(els.queueView, ctx);
}

async function onSignIn() {
  els.signIn.disabled = true;
  try {
    await auth.beginSignIn();
  } catch (error) {
    els.signIn.disabled = false;
    notify(`Could not start sign-in: ${error.message}`, { error: true });
  }
}

async function onClearAll() {
  const ok = window.confirm(
    'Clear all? This signs you out, revokes Ink Sweep\'s access with Twitch, and deletes any saved queue and history.',
  );
  if (!ok) {
    return;
  }
  els.clearAll.disabled = true;
  // Stop views and the validate timer before anything is awaited, so nothing in flight keeps
  // using the session while it is being cleared.
  endAppSession();
  let revoked = false;
  try {
    ({ revoked } = await auth.clearAll());
  } finally {
    els.clearAll.disabled = false;
  }
  if (revoked) {
    showSignedOut('All data cleared, Ink Sweep\'s access token revoked (or already expired), and you are signed out.');
  } else {
    showSignedOut(
      'Local data cleared and you are signed out, but Twitch could not be reached to revoke access. You can disconnect Ink Sweep under Connections in your Twitch settings.',
      { error: true },
    );
  }
}

async function onRetry() {
  els.retry.disabled = true;
  notify('');
  if (auth.getSession() === null) {
    showSignedOut();
    return;
  }
  els.account.hidden = true;
  await startSignedIn();
}

/** Shows "Back to top" once the page is scrolled by more than one window height. */
function updateToTop() {
  els.toTop.hidden = window.scrollY <= window.innerHeight;
}

function onToTop() {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // The button hides itself at the top, so move keyboard focus somewhere that stays.
  els.brand.focus({ preventScroll: true });
  window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}

async function main() {
  els.toTop.addEventListener('click', onToTop);
  window.addEventListener('scroll', updateToTop, { passive: true });
  window.addEventListener('resize', updateToTop);
  els.signIn.addEventListener('click', onSignIn);
  els.clearAll.addEventListener('click', onClearAll);
  els.retry.addEventListener('click', onRetry);
  document.addEventListener('visibilitychange', onVisibilityChange);

  try {
    await auth.completeSignIn();
  } catch (error) {
    showSignedOut(error.message, { error: true });
    return;
  }

  if (auth.getSession() === null) {
    showSignedOut();
    return;
  }
  await startSignedIn();
}

main();
