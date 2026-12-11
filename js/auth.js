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
 * share one request) and always saves the new refresh token. When a refresh fails the session is
 * dropped and onSessionEnded fires, which sends the user back to the sign-in screen.
 *
 * Everything that touches the browser (fetch, location, history, storage, clock) is injected so
 * the logic can run under node --test.
 */

import {
  AUTHORIZE_URL,
  CLIENT_ID,
  REVOKE_URL,
  SCOPES,
  TOKEN_URL,
  VALIDATE_URL,
  redirectUri,
} from './config.js';
import { KEYS } from './storage.js';
import { challengeFromVerifier, generateState, generateVerifier } from './pkce.js';

/** Refresh this long before the access token's stated expiry. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** A pending sign-in older than this is ignored (Twitch codes expire after 10 minutes). */
const PKCE_MAX_AGE_MS = 15 * 60 * 1000;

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
 * @param {(error: AuthRequiredError) => void} [deps.onSessionEnded]  Called once whenever a stored
 *   session is dropped because it could not be refreshed.
 */
export function createAuth({
  storage,
  fetch: fetchFn = (...args) => globalThis.fetch(...args),
  location = globalThis.location,
  history = globalThis.history,
  now = () => Date.now(),
  onSessionEnded = () => {},
}) {
  /** @type {Promise<Session> | null} */
  let refreshing = null;

  /** @returns {Session | null} */
  function getSession() {
    const session = storage.get(KEYS.auth);
    if (!session || typeof session.accessToken !== 'string' || typeof session.refreshToken !== 'string') {
      return null;
    }
    return session;
  }

  function saveTokens(body, previous = null) {
    /** @type {Session} */
    const session = {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
      scopes: Array.isArray(body.scope) ? body.scope : SCOPES,
      userId: previous?.userId ?? null,
      login: previous?.login ?? null,
    };
    storage.set(KEYS.auth, session);
    return session;
  }

  function endSession(error = new AuthRequiredError()) {
    const hadSession = getSession() !== null;
    storage.remove(KEYS.auth);
    if (hadSession) {
      onSessionEnded(error);
    }
    return error;
  }

  async function postForm(url, fields) {
    return fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  }

  async function beginSignIn() {
    const verifier = generateVerifier();
    const state = generateState();
    const challenge = await challengeFromVerifier(verifier);
    storage.set(KEYS.pkce, { verifier, state, createdAt: now() });
    location.assign(
      buildAuthorizeUrl({
        clientId: CLIENT_ID,
        redirectUri: redirectUri(location),
        state,
        challenge,
        scopes: SCOPES,
      }),
    );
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

  /** @returns {Promise<Session>} Throws AuthRequiredError when the user must sign in again. */
  function refresh() {
    if (refreshing) {
      return refreshing;
    }
    refreshing = (async () => {
      const current = getSession();
      if (!current) {
        throw new AuthRequiredError();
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
      if (!res.ok) {
        throw endSession();
      }
      return saveTokens(await res.json(), current);
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  /**
   * A usable access token, refreshing first when it has expired or is about to.
   *
   * @returns {Promise<string>}
   */
  async function getAccessToken() {
    const session = getSession();
    if (!session) {
      throw new AuthRequiredError('You are not signed in.');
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
    let session = getSession();
    if (!session) {
      throw new AuthRequiredError('You are not signed in.');
    }
    let res;
    try {
      res = await requestValidation(session.accessToken);
      if (res.status === 401) {
        session = await refresh();
        res = await requestValidation(session.accessToken);
      }
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        throw error;
      }
      return null;
    }
    if (res.status === 401) {
      throw endSession();
    }
    if (!res.ok) {
      return null;
    }
    const body = await res.json();
    const latest = getSession() ?? session;
    storage.set(KEYS.auth, {
      ...latest,
      userId: body.user_id,
      login: body.login,
      scopes: body.scopes ?? latest.scopes,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
    });
    return {
      userId: body.user_id,
      login: body.login,
      scopes: body.scopes ?? [],
      expiresIn: Number(body.expires_in ?? 0),
    };
  }

  /** Drops the stored session without contacting Twitch. */
  function signOut() {
    storage.remove(KEYS.auth);
  }

  /**
   * "Clear all": revoke the access token with Twitch, then remove every app key. Local data is
   * cleared even when the revoke fails.
   *
   * @returns {Promise<{ revoked: boolean }>} revoked is false when a token existed but Twitch
   *   could not revoke it (also true when there was nothing to revoke).
   */
  async function clearAll() {
    const session = getSession();
    let revoked = true;
    if (session) {
      try {
        const res = await postForm(REVOKE_URL, { client_id: CLIENT_ID, token: session.accessToken });
        // 400 "Invalid token" means the token is already unusable, which is the goal.
        revoked = res.ok || res.status === 400;
      } catch {
        revoked = false;
      }
    }
    storage.clearAll();
    return { revoked };
  }

  return {
    beginSignIn,
    completeSignIn,
    getSession,
    getAccessToken,
    refresh,
    validate,
    signOut,
    clearAll,
  };
}
