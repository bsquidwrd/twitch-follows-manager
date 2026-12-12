/**
 * PKCE helpers (RFC 7636) and random state generation. Uses only Web Crypto, so it runs the same
 * in the browser and in Node's test runner.
 */

const VERIFIER_BYTES = 32; // 43 base64url characters, the RFC minimum length.
const STATE_BYTES = 16;

/**
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {string} Unpadded base64url.
 */
export function base64UrlEncode(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** @returns {string} A new high-entropy code verifier. */
export function generateVerifier() {
  return randomString(VERIFIER_BYTES);
}

/** @returns {string} A new random OAuth state value. */
export function generateState() {
  return randomString(STATE_BYTES);
}

/**
 * S256 code challenge: base64url(SHA-256(ascii(verifier))).
 *
 * @param {string} verifier
 * @returns {Promise<string>}
 */
export async function challengeFromVerifier(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(digest);
}
