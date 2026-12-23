/**
 * The Nextcloud build's side of the plain-http rule. Runs under
 * vitest.config.nextcloud.js (`npm run test:nextcloud`), which defines
 * VITE_PLATFORM the same way the real Nextcloud build does.
 */

import { describe, expect, it } from "vitest";
import {
  allowsInsecureHttp,
  isAllowedDestination,
  validateEndpoint,
} from "./endpointValidation.js";

describe("the Nextcloud build defers plain http to the administrator", () => {
  it("starts permissive: the server-side allowlist is the authority there", () => {
    expect(allowsInsecureHttp()).toBe(true);
    expect(validateEndpoint("http://ai.example.com/v1").valid).toBe(true);
    expect(isAllowedDestination("http://ai.example.com/v1/chat", "http://ai.example.com/v1")).toBe(
      true,
    );
  });
});
