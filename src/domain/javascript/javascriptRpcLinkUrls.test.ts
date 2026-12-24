import { describe, expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { analyzeWebBundleFixture } from "../../../tests/support/browser/analyzeWebBundleFixture.js";
import { createWebPageInspection } from "../../../tests/support/browser/webPageInspection.js";

const applicationEndpoints = (source: string) =>
  analyzeJavaScriptStaticSource(source).endpoints;

const bundleEndpoints = (source: string) =>
  analyzeWebBundleFixture(
    createWebPageInspection([
      {
        scriptKey: `scr_${"1".repeat(64)}`,
        url: "https://app.example.test/assets/app.js",
        origin: "https://app.example.test",
        cdpHash: "a".repeat(40),
        source,
      },
    ]),
  ).observations.endpoints;

describe.each([
  ["application analysis", applicationEndpoints],
  ["web bundle analysis", bundleEndpoints],
] as const)("tRPC transport URLs in %s", (_name, analyze) => {
  it("reports WebSocket client and unstable-named link URLs without an HTTP method", () => {
    const found = analyze(`
      import {
        createTRPCClient, createWSClient, splitLink, wsLink,
        unstable_httpBatchStreamLink, unstable_httpSubscriptionLink,
      } from "@trpc/client";
      const socket = createWSClient({ url: "wss://example.test/trpc" });
      createTRPCClient({ links: [splitLink({
        condition: (op) => op.type === "subscription",
        true: wsLink({ client: socket }),
        false: unstable_httpBatchStreamLink({ url: "/api/stream" }),
      })] });
      unstable_httpSubscriptionLink({ url: "/api/events" });
      (0, t.createWSClient)({ url: "wss://example.test/bundled" });
    `);

    expect(
      found
        .map(({ value, mechanism }) => `${mechanism} ${value}`)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      "trpc:link:createWSClient wss://example.test/bundled",
      "trpc:link:createWSClient wss://example.test/trpc",
      "trpc:link:unstable_httpBatchStreamLink /api/stream",
      "trpc:link:unstable_httpSubscriptionLink /api/events",
    ]);
    for (const endpoint of found) expect(endpoint).not.toHaveProperty("method");
  });

  it("reads a stable options object as a link URL", () => {
    const found = analyze(`
      import {
        createTRPCClient, createWSClient, unstable_httpBatchStreamLink,
      } from "@trpc/client";
      const socketOptions = { url: "wss://example.test/trpc" };
      const streamOptions = { url: "/api/stream" };
      createTRPCClient({ links: [unstable_httpBatchStreamLink(streamOptions)] });
      createWSClient(socketOptions);
    `);

    expect(
      found
        .map(({ value, mechanism }) => `${mechanism} ${value}`)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      "trpc:link:createWSClient wss://example.test/trpc",
      "trpc:link:unstable_httpBatchStreamLink /api/stream",
    ]);
  });

  it("omits a WebSocket client URL that is not known statically", () => {
    expect(
      analyze(`
        createWSClient({ url: runtimeUrl });
        createWSClient({ url: "wss://example.test/old", ...options });
        const changedOptions = { url: "wss://example.test/old" };
        changedOptions.url = runtimeUrl;
        createWSClient(changedOptions);
        createWSClient(options);
        wsLink({ client: socket });
      `),
    ).toEqual([]);
  });
});
