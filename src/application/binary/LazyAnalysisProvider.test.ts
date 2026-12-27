import { expect, it } from "vitest";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";

import { nativeMachoTarget } from "../../../tests/fixtures/nativeCommands.js";
import type {
  AnalysisProvider,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { LazyAnalysisProvider } from "./LazyAnalysisProvider.js";
import { ok as resultOk } from "../../domain/result.js";

const identity: ProviderIdentity = {
  id: "test-provider",
  name: "Test provider",
  version: "1",
};

const providerWithClient = (
  onCreate: () => void = () => undefined,
): AnalysisProvider => ({
  identity: () => identity,
  capabilities: () => [],
  createClient: () => {
    onCreate();
    return {
      execute: async () => resultOk(createAnalysisExecution(null, identity)),
      close: async () => resultOk(null),
    };
  },
});

const target = nativeMachoTarget("/fixture/unused");
const lazy = (load: () => Promise<AnalysisProvider>) =>
  new LazyAnalysisProvider({ identity, capabilities: [], load });

it("reports the failed import and lets the same client recover on the next call", async () => {
  let available = false;
  const client = lazy(async () => {
    if (!available) throw new Error("provider module unavailable");
    return providerWithClient();
  }).createClient(target);
  try {
    expect(await client.execute("health", {})).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        providerId: "test-provider",
        operation: "health",
      },
    });
    available = true;
    expect((await client.execute("health", {})).ok).toBe(true);
  } finally {
    expect(await client.close()).toEqual(resultOk(null));
  }
});

it("joins a cancelled unabortable module load and refuses late client acquisition", async () => {
  const loading = phaseGate<void, AnalysisProvider>();
  let creates = 0;
  const controller = new AbortController();
  const reason = { request: "cancel during import" };
  const client = lazy(() => loading.hold()).createClient(target);
  let settled = false;
  const pending = client
    .execute("health", {}, { signal: controller.signal })
    .then((value) => {
      settled = true;
      return value;
    });
  await withVerifierCleanup(async () => {
    await loading.reached(pending, "provider module load");
    controller.abort(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    loading.release(
      providerWithClient(() => {
        creates++;
      }),
    );
    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "health" },
    });
    if (result.ok) throw new Error("Cancellation unexpectedly succeeded");
    expect(result.error.cause).toBe(reason);
    expect(creates).toBe(0);
    expect(await client.close()).toEqual(resultOk(null));
  }, [
    () => controller.abort(),
    () => loading.release(providerWithClient()),
    () => pending,
    async () => {
      const closed = await client.close();
      if (!closed.ok) throw closed.error;
    },
  ]);
});

it("reports that a lazy client was closed before its first operation", async () => {
  const client = lazy(async () => {
    throw new Error("closed client must not load");
  }).createClient(target);
  expect(await client.close()).toEqual(resultOk(null));

  expect(await client.execute("health", {})).toMatchObject({
    ok: false,
    error: {
      _tag: "ProviderAdapterError",
      operation: "health",
      diagnostics: { reason: "client_closed" },
    },
  });
});
