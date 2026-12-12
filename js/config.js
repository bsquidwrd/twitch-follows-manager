/**
 * App-wide constants. Nothing here is secret: Ink Sweep is a Twitch "Public" client, so the
 * Client ID is meant to be shipped to the browser and no client secret exists.
 */

export const CLIENT_ID = 'dc7z1zwyfw2rjpaaswi5hls4kr5tzv';

/** What a normal sign-in asks for. */
export const SCOPES = ['user:read:follows'];

/** Asked for only when the user turns on automatic unfollowing, or blocks or unblocks from History. */
export const BLOCK_SCOPE = 'user:manage:blocked_users';

export const AUTHORIZE_URL = 'https://id.twitch.tv/oauth2/authorize';
export const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
export const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
export const REVOKE_URL = 'https://id.twitch.tv/oauth2/revoke';
export const HELIX_BASE_URL = 'https://api.twitch.tv/helix';

/** Twitch requires validating a kept OAuth session at startup and hourly. */
export const VALIDATE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The registered redirect URI is the page origin plus "/" (https://follows.bsquidwrd.dev/ and
 * http://localhost:8080/). It must match the registration exactly, so it ignores the path.
 *
 * @param {{ origin: string }} location
 * @returns {string}
 */
export function redirectUri(location) {
  return `${location.origin}/`;
}
