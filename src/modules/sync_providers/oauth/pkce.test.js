/** PKCE (RFC 7636): the verifier, its S256 challenge, and the state value. */
import { describe, expect, it } from "vitest";
import { base64url, challengeS256, randomState, randomVerifier } from "./pkce.js";

describe("PKCE", () => {
  it("derives the challenge the way RFC 7636 appendix B does", async () => {
    // The published test vector
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await challengeS256(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("makes a verifier of 43 to 128 unreserved characters (RFC 7636 section 4.1)", () => {
    for (let i = 0; i < 20; i++) {
      const verifier = randomVerifier();
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      expect(verifier.length).toBeLessThanOrEqual(128);
      expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
    }
  });

  it("never makes the same verifier or state twice", () => {
    const verifiers = new Set(Array.from({ length: 50 }, () => randomVerifier()));
    const states = new Set(Array.from({ length: 50 }, () => randomState()));
    expect(verifiers.size).toBe(50);
    expect(states.size).toBe(50);
  });

  it("encodes base64url without padding or + and /", () => {
    expect(base64url(new Uint8Array([251, 255, 254]))).toBe("-__-");
    expect(base64url(new Uint8Array([1]))).toBe("AQ");
  });

  it("gives a different challenge for a different verifier", async () => {
    expect(await challengeS256("a".repeat(43))).not.toBe(await challengeS256("b".repeat(43)));
  });
});
