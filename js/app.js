/**
 * App shell and entry point. Owned by the foundation; Phase 2 views should not need to edit it.
 *
 * Startup: finish a sign-in redirect if present, validate the session (and hourly after),
 * load the signed-in user, show the header, then call each view's init function with a
 * ViewContext. Signing out or "Clear all" aborts ctx.signal so views stop background work.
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
 * @property {AbortSignal} signal  Aborts on sign-out or "Clear all". Pass it to api calls and
 *   runThrottled, and remove any window/document listeners when it fires.
 * @property {import('./storage.js').AppStorage} storage  Namespaced storage; keys in KEYS.
 * @property {(message: string, options?: { error?: boolean }) => void} notify  Shows a banner.
 */

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const els = {
  account: $('account'),
  accountAvatar: /** @type {HTMLImageElement} */ ($('account-avatar')),
  accountName: $('account-name'),
  clearAll: /** @type {HTMLButtonElement} */ ($('clear-all')),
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

function startValidationTimer() {
  validateTimer = setInterval(() => {
    // AuthRequiredError already triggers onSessionEnded; network failures keep the session.
    auth.validate().catch(() => {});
  }, VALIDATE_INTERVAL_MS);
}

async function startSignedIn() {
  els.loading.hidden = false;
  let validation;
  try {
    validation = await auth.validate();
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
      els.loading.hidden = true;
      notify(`Could not load your Twitch account: ${error.message}`, { error: true });
    }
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
  const { revoked } = await auth.clearAll();
  els.clearAll.disabled = false;
  if (revoked) {
    showSignedOut('All data cleared and you are signed out.');
  } else {
    showSignedOut(
      'Local data cleared and you are signed out, but Twitch could not be reached to revoke access. You can disconnect Ink Sweep under Connections in your Twitch settings.',
      { error: true },
    );
  }
}

async function main() {
  els.signIn.addEventListener('click', onSignIn);
  els.clearAll.addEventListener('click', onClearAll);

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
