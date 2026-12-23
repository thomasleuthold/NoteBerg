/**
 * PKCE (RFC 7636) for the OAuth authorization-code flow of a public client:
 * the app has no client secret, so the code is bound to a secret only this
 * sign-in knows.
 */

import { base64url } from "../utils.js";

export { base64url };

function randomBase64url(byteLength) {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** A fresh code verifier: 64 characters from 48 random bytes. */
export function randomVerifier() {
  return randomBase64url(48);
}

/** The `state` value that ties the redirect to the sign-in that started it. */
export function randomState() {
  return randomBase64url(16);
}

/** BASE64URL(SHA256(verifier)) */
export async function challengeS256(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}
