/**
 * The Google Drive SyncProvider against the shared contract, with the Drive mock
 * standing in for Google Drive and Google's token endpoint.
 */
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { createDriveHarness } from "./driveTestHarness.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

describeProviderContract("googledrive", createDriveHarness, {
  describe,
  it,
  beforeEach,
  afterEach,
});
