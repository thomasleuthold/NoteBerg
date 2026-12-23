/**
 * The OneDrive SyncProvider against the shared contract, with the Graph mock
 * standing in for OneDrive and Microsoft's token endpoint.
 */
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { createGraphHarness } from "./graphTestHarness.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

describeProviderContract("onedrive", createGraphHarness, { describe, it, beforeEach, afterEach });
