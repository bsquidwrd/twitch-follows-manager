import { test } from 'node:test';
import assert from 'node:assert/strict';

import { base64UrlEncode, challengeFromVerifier, generateState, generateVerifier } from '../js/pkce.js';

const BASE64URL = /^[A-Za-z0-9_-]+$/;

test('S256 challenge matches the RFC 7636 appendix B example', async () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.equal(await challengeFromVerifier(verifier), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('verifier is 43 to 128 unreserved characters and unique', () => {
  const a = generateVerifier();
  const b = generateVerifier();
  assert.match(a, BASE64URL);
  assert.ok(a.length >= 43 && a.length <= 128, `length ${a.length}`);
  assert.notEqual(a, b);
});

test('state is random base64url', () => {
  const a = generateState();
  assert.match(a, BASE64URL);
  assert.ok(a.length >= 20);
  assert.notEqual(a, generateState());
});

test('base64UrlEncode strips padding and swaps +/ for -_', () => {
  assert.equal(base64UrlEncode(new Uint8Array([0xfb, 0xff])), '-_8');
  assert.equal(base64UrlEncode(new Uint8Array([])), '');
});
