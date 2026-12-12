/**
 * Twitch sign-in: PKCE Authorization Code flow for a Public client (no client secret).
 *
 * Flow:
 *   1. beginSignIn() stores a code verifier and random state, then navigates to Twitch.
 *   2. Twitch redirects back to the page origin + "/" with ?code=...&state=...
 *   3. completeSignIn() checks the state, exchanges the code, saves the session, and strips the
 *      OAuth parameters from the address bar.
 *
 * Public-client refresh tokens are single use, so refresh() is single-flight (concurrent callers
 * share one request), serialized across tabs with navigator.locks when available, and always
 * saves the new refresh token. A refresh that Twitch rejects with 400 or 401 ends the session,
 * unless another tab already rotated the token, in which case that tab's session is adopted.
 * Other failures (network, 5xx, 429) keep the session so a later call can retry.
 *
 * Every "you must sign in again" condition goes through endSession(), which removes the session
 * and fires onSessionEnded once. Another tab removing the session (Sign out) is
 * picked up through the storage event and ends this tab's session the same way.
 *
 * A generation counter moves whenever the session is ended, signed out, or cleared. Validate
 * and refresh results that arrive after it moved are dropped, so a slow response can never
 * write tokens back after Sign out.
 *
 * Everything that touches the browser (fetch, location, history, storage, clock) is injected so
 * the logic can run under node --test.
 */

import {
  AUTHORIZE_URL,
  BLOCK_SCOPE,
  CLIENT_ID,
  REVOKE_URL,
  SCOPES,
  TOKEN_URL,
  VALIDATE_URL,
  redirectUri,
} from './config.js';
import { KEYS, PREFIX } from './storage.js';
import { challengeFromVerifier, generateState, generateVerifier } from './pkce.js';

/** Refresh this long before the access token's stated expiry. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** A pending sign-in older than this is ignored (Twitch codes expire after 10 minutes). */
const PKCE_MAX_AGE_MS = 15 * 60 * 1000;

/** Give up on the revoke call after this long so Sign out can always finish. */
const REVOKE_TIMEOUT_MS = 12 * 1000;

/** navigator.locks name that serializes token refreshes across tabs. */
const REFRESH_LOCK = 'inksweep:refresh';

/** Thrown when the user has to sign in again. `message` is safe to show. */
export class AuthRequiredError extends Error {
  constructor(message = 'Your Twitch session ended. Sign in again to continue.') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

/**
 * @typedef {object} Session
 * @property {string} accessToken
 * @property {string} refreshToken
 * @property {number} expiresAt  Epoch milliseconds.
 * @property {string[]} scopes
 * @property {string | null} userId
 * @property {string | null} login
 */

/**
 * @param {{ clientId: string, redirectUri: string, state: string, challenge: string, scopes: string[] }} p
 * @returns {string}
 */
export function buildAuthorizeUrl({ clientId, redirectUri: redirect, state, challenge, scopes }) {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirect,
    scope: scopes.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

/**
 * Reads the OAuth parameters Twitch adds on redirect.
 *
 * @param {string} href
 * @returns {null | { code: string | null, state: string | null, error: string | null, errorDescription: string | null }}
 *   null when the URL carries no OAuth response.
 */
export function parseRedirect(href) {
  const params = new URL(href).searchParams;
  const code = params.get('code');
  const error = params.get('error');
  if (code === null && error === null) {
    return null;
  }
  return {
    code,
    state: params.get('state'),
    error,
    errorDescription: params.get('error_description'),
  };
}

/**
 * Constant-shape comparison of the stored and returned state. Both must be non-empty.
 *
 * @param {unknown} expected
 * @param {unknown} received
 * @returns {boolean}
 */
export function statesMatch(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string') {
    return false;
  }
  if (expected.length === 0 || expected.length !== received.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Returns the URL with OAuth response parameters removed, keeping any others and the hash.
 *
 * @param {string} href
 * @returns {string}
 */
export function stripOAuthParams(href) {
  const url = new URL(href);
  for (const name of ['code', 'state', 'scope', 'error', 'error_description']) {
    url.searchParams.delete(name);
  }
  return url.pathname + url.search + url.hash;
}

/**
 * @param {object} deps
 * @param {import('./storage.js').AppStorage} deps.storage
 * @param {typeof fetch} [deps.fetch]
 * @param {{ href: string, origin: string, assign: (url: string) => void }} [deps.location]
 * @param {{ replaceState: (data: any, unused: string, url: string) => void }} [deps.history]
 * @param {() => number} [deps.now]
 * @param {(error: AuthRequiredError) => void} [deps.onSessionEnded]  Called once when a session
 *   this tab was using ends without the user asking (refresh rejected, token revoked, or signed
 *   out in another tab). Not called for signOut() or clearAll().
 * @param {{ request: (name: string, callback: () => Promise<any>) => Promise<any> } | null} [deps.locks]
 *   navigator.locks, used to serialize refreshes across tabs. Refreshes are only single-flight
 *   within this tab when it is missing.
 * @param {EventTarget | null} [deps.events]  Where "storage" events arrive (window).
 * @param {number} [deps.revokeTimeoutMs]
 */
export function createAuth({
  storage,
  fetch: fetchFn = (...args) => globalThis.fetch(...args),
  location = globalThis.location,
  history = globalThis.history,
  now = () => Date.now(),
  onSessionEnded = () => {},
  locks = globalThis.navigator?.locks ?? null,
  events = typeof globalThis.addEventListener === 'function' ? globalThis : null,
  revokeTimeoutMs = REVOKE_TIMEOUT_MS,
}) {
  /** @type {Promise<Session> | null} */
  let refreshing = null;
  /** Moves on endSession, signOut, and clearAll; stale async results compare against it. */
  let generation = 0;
  /** True while this tab has seen a session that has not ended; makes onSessionEnded fire once. */
  let live = false;

  /** @returns {Session | null} */
  function getSession() {
    const session = storage.get(KEYS.auth);
    if (!session || typeof session.accessToken !== 'string' || typeof session.refreshToken !== 'string') {
      return null;
    }
    live = true;
    return session;
  }

  function saveTokens(body, previous = null) {
    /** @type {Session} */
    const session = {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
      scopes: Array.isArray(body.scope) ? body.scope : (previous?.scopes ?? SCOPES),
      userId: previous?.userId ?? null,
      login: previous?.login ?? null,
    };
    storage.set(KEYS.auth, session);
    live = true;
    return session;
  }

  /**
   * The one path for "the user must sign in again": removes the stored session and fires
   * onSessionEnded once for the session this tab was using.
   *
   * @param {AuthRequiredError} [error]
   * @returns {AuthRequiredError} The error, so callers can `throw endSession()`.
   */
  function endSession(error = new AuthRequiredError()) {
    const wasLive = live || getSession() !== null;
    generation += 1;
    live = false;
    storage.remove(KEYS.auth);
    if (wasLive) {
      onSessionEnded(error);
    }
    return error;
  }

  events?.addEventListener('storage', (event) => {
    // key is null when another tab called localStorage.clear().
    const key = /** @type {StorageEvent} */ (event).key;
    if ((key === PREFIX + KEYS.auth || key === null) && getSessionQuietly() === null) {
      endSession(new AuthRequiredError('You were signed out in another tab. Sign in again to continue.'));
    }
  });

  /** Reads the stored session without marking it as live. */
  function getSessionQuietly() {
    const wasLive = live;
    const session = getSession();
    live = wasLive;
    return session;
  }

  async function postForm(url, fields, signal) {
    return fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
      signal,
    });
  }

  /** True when the user has allowed Ink Sweep to manage their block list. */
  function canManageBlocks() {
    return getSession()?.scopes?.includes(BLOCK_SCOPE) ?? false;
  }

  /**
   * @param {{ blocksFor?: string }} [options]  Also ask for permission to manage the block list.
   *   `blocksFor` names the tab that needs it, and comes back from pendingBlocksFor().
   */
  async function beginSignIn({ blocksFor } = {}) {
    const verifier = generateVerifier();
    const state = generateState();
    const challenge = await challengeFromVerifier(verifier);
    storage.set(KEYS.pkce, { verifier, state, createdAt: now(), ...(blocksFor ? { blocksFor } : {}) });
    location.assign(
      buildAuthorizeUrl({
        clientId: CLIENT_ID,
        redirectUri: redirectUri(location),
        state,
        challenge,
        scopes: blocksFor ? [...SCOPES, BLOCK_SCOPE] : SCOPES,
      }),
    );
  }

  /** The tab a pending sign-in asked for block permission for. Read it before completeSignIn(). */
  function pendingBlocksFor() {
    return storage.get(KEYS.pkce)?.blocksFor ?? null;
  }

  /**
   * Finishes a sign-in if the current URL is a Twitch redirect.
   *
   * @returns {Promise<boolean>} true when a new session was saved, false when the URL had no
   *   OAuth response. Throws an Error with a user-facing message when the response was bad.
   */
  async function completeSignIn() {
    const response = parseRedirect(location.href);
    if (response === null) {
      return false;
    }

    const pending = storage.get(KEYS.pkce);
    storage.remove(KEYS.pkce);
    history.replaceState(null, '', stripOAuthParams(location.href));

    if (response.error) {
      if (response.error === 'access_denied') {
        throw new Error('Sign-in was cancelled.');
      }
      throw new Error(`Twitch sign-in failed: ${response.errorDescription || response.error}`);
    }
    if (!pending || now() - Number(pending.createdAt) > PKCE_MAX_AGE_MS) {
      throw new Error('That sign-in link has expired. Sign in again.');
    }
    if (!statesMatch(pending.state, response.state)) {
      throw new Error('Sign-in could not be verified (state mismatch). Sign in again.');
    }

    const res = await postForm(TOKEN_URL, {
      client_id: CLIENT_ID,
      code: response.code,
      code_verifier: pending.verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(location),
    });
    if (!res.ok) {
      throw new Error(`Twitch sign-in failed (HTTP ${res.status}). Sign in again.`);
    }
    saveTokens(await res.json());
    return true;
  }

  /**
   * Gets a new access token with the stored refresh token.
   *
   * @returns {Promise<Session>} Throws AuthRequiredError when the user must sign in again, or a
   *   plain Error when Twitch could not be reached or answered with a retryable status.
   */
  function refresh() {
    if (refreshing) {
      return refreshing;
    }
    const gen = generation;
    const seen = getSession();
    const run = () => refreshLocked(gen, seen);
    refreshing = (locks ? locks.request(REFRESH_LOCK, run) : run()).finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  /**
   * @param {number} gen  The generation when refresh() was called.
   * @param {Session | null} seen  The session when refresh() was called, before waiting for the lock.
   */
  async function refreshLocked(gen, seen) {
    if (gen !== generation) {
      throw new AuthRequiredError();
    }
    const current = getSession();
    if (!current) {
      throw endSession();
    }
    if (seen && current.refreshToken !== seen.refreshToken) {
      // Another tab refreshed while this one waited for the lock.
      return current;
    }
    let res;
    try {
      res = await postForm(TOKEN_URL, {
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
      });
    } catch {
      // Network failure: keep the session so a later attempt can still use the refresh token.
      throw new Error('Could not reach Twitch to refresh your sign-in.');
    }
    if (gen !== generation) {
      throw new AuthRequiredError();
    }
    if (res.status === 400 || res.status === 401) {
      const latest = getSession();
      if (latest && latest.refreshToken !== current.refreshToken) {
        // Refresh tokens are single use: another tab spent this one first and stored the result.
        return latest;
      }
      throw endSession();
    }
    if (!res.ok) {
      throw new Error(`Twitch could not refresh your sign-in (HTTP ${res.status}). Try again shortly.`);
    }
    const body = await res.json();
    if (gen !== generation) {
      throw new AuthRequiredError();
    }
    const latest = getSession();
    if (!latest) {
      throw endSession();
    }
    if (latest.refreshToken !== current.refreshToken) {
      return latest;
    }
    return saveTokens(body, latest);
  }

  /**
   * A usable access token, refreshing first when it has expired or is about to.
   *
   * @returns {Promise<string>}
   */
  async function getAccessToken() {
    const session = getSession();
    if (!session) {
      throw endSession(new AuthRequiredError('You are not signed in.'));
    }
    if (now() >= session.expiresAt - EXPIRY_MARGIN_MS) {
      return (await refresh()).accessToken;
    }
    return session.accessToken;
  }

  async function requestValidation(token) {
    return fetchFn(VALIDATE_URL, { headers: { Authorization: `OAuth ${token}` } });
  }

  /**
   * Calls /oauth2/validate (required at startup and hourly). On 401 it refreshes once and tries
   * again. Updates the stored user id, login, and expiry.
   *
   * @returns {Promise<null | { userId: string, login: string, scopes: string[], expiresIn: number }>}
   *   null when Twitch could not be reached (the session is kept). Throws AuthRequiredError when
   *   the session is no longer valid.
   */
  async function validate() {
    const gen = generation;
    let session = getSession();
    if (!session) {
      throw endSession(new AuthRequiredError('You are not signed in.'));
    }
    let res;
    try {
      res = await requestValidation(session.accessToken);
      if (res.status === 401 && gen === generation) {
        const stored = getSession();
        // Another call may already have refreshed; try its token before spending the refresh token.
        session = stored && stored.accessToken !== session.accessToken ? stored : await refresh();
        res = await requestValidation(session.accessToken);
      }
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        throw error;
      }
      return null;
    }
    if (gen !== generation) {
      throw new AuthRequiredError();
    }
    if (res.status === 401) {
      throw endSession();
    }
    if (!res.ok) {
      return null;
    }
    const body = await res.json();
    const info = {
      userId: body.user_id,
      login: body.login,
      scopes: body.scopes ?? [],
      expiresIn: Number(body.expires_in ?? 0),
    };
    const latest = getSession();
    if (gen !== generation || !latest) {
      throw new AuthRequiredError();
    }
    // Only record the expiry when the stored token is still the one that was validated.
    if (latest.accessToken === session.accessToken) {
      storage.set(KEYS.auth, {
        ...latest,
        userId: body.user_id,
        login: body.login,
        scopes: body.scopes ?? latest.scopes,
        expiresAt: now() + info.expiresIn * 1000,
      });
    }
    return info;
  }

  /** @returns {Promise<boolean>} false when Twitch could not revoke the token. */
  async function revoke(token) {
    try {
      const res = await postForm(REVOKE_URL, { client_id: CLIENT_ID, token }, AbortSignal.timeout(revokeTimeoutMs));
      // 400 "Invalid token" means the token is already unusable, which is the goal.
      return res.ok || res.status === 400;
    } catch {
      return false;
    }
  }

  /**
   * Gives up the block list permission: revokes the current token, then signs in again with
   * read-only access. Keeps the session and throws when Twitch cannot revoke the token.
   */
  async function dropBlockPermission() {
    const session = getSession();
    if (session && !(await revoke(session.accessToken))) {
      throw new Error('Twitch could not be reached to remove the permission. Try again shortly.');
    }
    signOut();
    await beginSignIn();
  }

  /** Drops the stored session without contacting Twitch. */
  function signOut() {
    generation += 1;
    live = false;
    storage.remove(KEYS.auth);
  }

  /**
   * "Sign out": remove every app key, then revoke the access token with Twitch. Local data is
   * cleared first, so it is gone even when the revoke fails or hangs (it times out after
   * revokeTimeoutMs).
   *
   * @returns {Promise<{ revoked: boolean }>} revoked is false when a token existed but Twitch
   *   could not revoke it (also true when there was nothing to revoke).
   */
  async function clearAll() {
    const session = getSessionQuietly();
    generation += 1;
    live = false;
    storage.clearAll();
    return { revoked: session ? await revoke(session.accessToken) : true };
  }

  return {
    beginSignIn,
    pendingBlocksFor,
    canManageBlocks,
    dropBlockPermission,
    completeSignIn,
    getSession,
    getAccessToken,
    refresh,
    validate,
    endSession,
    signOut,
    clearAll,
  };
}
