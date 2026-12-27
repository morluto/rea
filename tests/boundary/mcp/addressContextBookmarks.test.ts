import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { createFixtureProviderIdentity } from "../../fixtures/analysisExecution.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisCancelledError,
  AnalysisProtocolError,
} from "../../../src/domain/analysisErrorCore.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { err, ok } from "../../../src/domain/result.js";
import { nativeAddressCoordinateInputSchema } from "../../../src/domain/native/nativeAddress.js";
import { createServer } from "../../../src/server/createServer.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const openAddressContext = async (
  bookmarks: { address: string; name: string | null }[],
  resolves: boolean,
) => {
  const identity = createFixtureProviderIdentity();
  const directory = await createTestTempDirectory("rea-address-bookmark-");
  const target = join(directory, "fixture.com");
  await writeFile(target, Buffer.from([0xb8, 0x00, 0x4c, 0xcd, 0x21]));
  const session = createTestBinarySession(() => ({
    execute: async (operation) => {
      if (operation === "resolve_containing_procedure" && !resolves)
        return err(new AnalysisProtocolError("containment read failed"));
      const value =
        operation === "resolve_containing_procedure"
          ? {
              query_address: "0x401000",
              found: false,
              procedure: null,
              reason: "not_in_procedure",
            }
          : operation === "list_bookmarks"
            ? bookmarks
            : operation === "address_name"
              ? "entry"
              : null;
      return ok(createAnalysisExecution(value, identity));
    },
    close: async () => ok(null),
  }));
  const server = closedAfterTest(createServer({ kind: "session", session }));
  const client = closedAfterTest(
    await linkFixtureClient(server, {
      name: "bookmark-verifier",
      version: "1",
    }),
  );
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: target, format: "dos-com" },
  });
  expect(opened.isError).not.toBe(true);
  return client;
};

it.each([
  ["resolved padded", true, "0x00401000", "0x401000", "available"],
  ["provider padded", true, "0x401000", "0x00401000", "available"],
  ["failed padded", false, "0x00401000", "0x401000", "available"],
  ["failed canonical", false, "0x401000", "0x401000", "available"],
  ["unknown identity", false, "entry", "0x401000", "unavailable"],
  ["unknown default space", false, "0x401000", "ram:0x401000", "unavailable"],
  [
    "different named spaces",
    false,
    "rom:0x401000",
    "ram:0x401000",
    "unavailable",
  ],
] as const)(
  "preserves bookmark identity: %s",
  async (_label, resolves, address, bookmarkAddress, state) => {
    const bookmark = { address: bookmarkAddress, name: "review" };
    const client = await openAddressContext(
      [bookmark, { address: "0x402000", name: "other" }],
      resolves,
    );
    const response = await client.callTool({
      name: "inspect_address_context",
      arguments: { address, document: "fixture" },
    });
    expect(response.isError).not.toBe(true);
    const body = response.structuredContent as {
      result: { bookmarks: { state: string; value?: unknown } };
    };
    expect(body.result.bookmarks.state).toBe(state);
    if (state === "available")
      expect(body.result.bookmarks.value).toEqual([bookmark]);
  },
);

it("stops comparing bookmark addresses after SDK cancellation", async () => {
  const unrelated = Array.from({ length: 520 }, (_, index) => ({
    address: `0x${(0x500000 + index).toString(16)}`,
    name: null,
  }));
  const unrelatedAddresses = new Set(unrelated.map(({ address }) => address));
  const match = { address: "0x00401000", name: "review" };
  const client = await openAddressContext([...unrelated, match], true);
  const request = {
    name: "inspect_address_context",
    arguments: { address: "0x401000", document: "fixture" },
  };
  const controller = new AbortController();
  const parseCoordinate = nativeAddressCoordinateInputSchema.safeParse.bind(
    nativeAddressCoordinateInputSchema,
  );
  let compared = 0;
  const parsing = vi
    .spyOn(nativeAddressCoordinateInputSchema, "safeParse")
    .mockImplementation((...args) => {
      const [address] = args;
      if (typeof address === "string" && unrelatedAddresses.has(address)) {
        compared++;
        if (compared === 1) setImmediate(() => controller.abort());
      }
      return parseCoordinate(...args);
    });
  const observed = observeToolCall(request.name, { kind: "none" });
  const serverSettlement = new Promise<never>(() => undefined);
  try {
    const outcome = await observeOutcome(
      client.callTool(request, { signal: controller.signal }),
    );
    await observed.settled(serverSettlement, "cancelled bookmark comparison");
    expect(compared).toBeGreaterThan(0);
    expect(compared).toBeLessThan(unrelated.length);
    expect(outcome.ok).toBe(false);
    await observed.cancelled(serverSettlement, "SDK bookmark cancellation");
    expect(observed.replies).toEqual([]);
  } finally {
    controller.abort();
    observed.restore();
    parsing.mockRestore();
  }

  await expect(client.ping()).resolves.toEqual({});
  const retry = await client.callTool(request);
  expect(retry.isError).not.toBe(true);
  expect(retry.structuredContent).toMatchObject({
    result: { bookmarks: { state: "available", value: [match] } },
  });
});

it.each([false, true])(
  "reports each unresolved facet cleanup over MCP (cancellation=%s)",
  async (cancelled) => {
    const identity = { id: "fixture", name: "Fixture", version: "1" };
    const directory = await createTestTempDirectory("rea-context-cleanup-");
    const target = join(directory, "fixture.com");
    await writeFile(target, Buffer.from([0xb8, 0x00, 0x4c, 0xcd, 0x21]));
    const session = createTestBinarySession(() => ({
      execute: async (operation) => {
        if (cancelled && operation === "resolve_containing_procedure")
          return err(new AnalysisCancelledError(operation));
        if (operation === "comment" || operation === "inline_comment")
          return err(
            new AnalysisCapabilityUnavailableError(
              identity.id,
              operation,
              "controlled failure",
              {
                cleanup: {
                  reason: "controlled cleanup failure",
                  resources: [operation],
                },
              },
            ),
          );
        return ok(createAnalysisExecution(null, identity));
      },
      close: async () => ok(null),
    }));
    const server = closedAfterTest(createServer({ kind: "session", session }));
    const client = closedAfterTest(
      await linkFixtureClient(server, {
        name: "context-cleanup",
        version: "1",
      }),
    );
    expect(
      (
        await client.callTool({
          name: "open_binary",
          arguments: { path: target, format: "dos-com" },
        })
      ).isError,
    ).not.toBe(true);
    const response = await client.callTool({
      name: "inspect_address_context",
      arguments: { address: "0x401001", document: "fixture" },
    });
    expect(response.isError).toBe(true);
    expect(parseMcpToolError(response)).toMatchObject({
      error: {
        code: "cleanup_incomplete",
        details: {
          cleanup: "incomplete",
          resources: expect.arrayContaining(["comment", "inline_comment"]),
        },
      },
    });
  },
);
