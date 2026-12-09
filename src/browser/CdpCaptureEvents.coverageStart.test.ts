import { afterEach, expect, it, vi } from "vitest";
import { inspectWebPageInputSchema } from "../domain/browserObservation.js";
import { CdpCaptureEvents } from "./CdpCaptureEvents.js";
import { CdpTargetDocument } from "./CdpTargetDocument.js";
import { receiveCdpEvent } from "./CdpConnection.js";

afterEach(() => vi.useRealTimers());

it("starts each domain at its first event or enable acknowledgment, preserving events before the reply", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-24T00:00:00.000Z"));
  const events = new CdpCaptureEvents(
    inspectWebPageInputSchema.parse({
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page",
      allowed_origins: ["https://example.test"],
    }),
    new Set(["https://example.test"]),
  );
  const networkEvent = receiveCdpEvent({
    method: "Network.loadingFinished",
    params: { requestId: "unobserved", encodedDataLength: 0 },
  });
  events.ingest(networkEvent);
  expect(() => events.coverageStartedAt("Network")).toThrow(
    "Network observation has not been enabled",
  );

  events.beginAuthorizedFrame(new CdpTargetDocument({ frameId: "main" }));
  vi.setSystemTime(new Date("2026-10-24T00:00:01.000Z"));
  events.ingest(networkEvent);
  vi.setSystemTime(new Date("2026-10-24T00:00:02.000Z"));
  events.markDomainEnabled("Network");
  events.markDomainEnabled("Runtime");
  expect(events.coverageStartedAt("Network")).toBe("2026-10-24T00:00:01.000Z");
  expect(events.coverageStartedAt("Runtime")).toBe("2026-10-24T00:00:02.000Z");

  vi.setSystemTime(new Date("2026-10-24T00:00:03.000Z"));
  events.ingest(
    receiveCdpEvent({ method: "Runtime.executionContextsCleared", params: {} }),
  );
  expect(events.coverageStartedAt("Runtime")).toBe("2026-10-24T00:00:02.000Z");

  events.beginAuthorizedFrame(new CdpTargetDocument({ frameId: "next" }));
  expect(() => events.coverageStartedAt("Runtime")).toThrow(
    "Runtime observation has not been enabled",
  );
  events.ingest(networkEvent);
  expect(events.coverageStartedAt("Network")).toBe("2026-10-24T00:00:03.000Z");
});
