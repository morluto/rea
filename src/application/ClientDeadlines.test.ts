import { describe, expect, it } from "vitest";

import {
  CLIENT_DEADLINE_EXPRESSION,
  clientDeadlineAdvisories,
  planClientDeadlines,
} from "./ClientDeadlines.js";
import { clientDeadlines } from "./SupportedClients.js";

const inputs = {
  analysisProvider: "ghidra",
  ghidraStartupTimeoutMs: 330_000,
  hopperStartupTimeoutMs: 120_000,
} as const;
const zed = clientDeadlines({ name: "zed" });

describe("client deadline planning", () => {
  it("raises a default below REA's recommendation within the client's maximum", () => {
    expect(planClientDeadlines(zed, {}, inputs)).toMatchObject([
      {
        current: { kind: "default", ms: 60_000 },
        requiredMs: 450_000,
        write: { setting: { key: "timeout" }, value: 450 },
      },
    ]);
    expect(
      planClientDeadlines(zed, { timeout: 450 }, inputs)[0],
    ).not.toHaveProperty("write");
  });

  it("names the provider setting when the client's maximum is too short", () => {
    const long = { ...inputs, ghidraStartupTimeoutMs: 2_700_000 };
    const [raised] = planClientDeadlines(zed, { timeout: 60 }, long);
    expect(raised).toMatchObject({
      write: { value: 600 },
      shortfallMs: 600_000,
    });
    const [capped] = planClientDeadlines(zed, { timeout: 900 }, long);
    expect(capped).toMatchObject({
      current: { kind: "configured", ms: 600_000 },
      shortfallMs: 600_000,
    });
    expect(capped).not.toHaveProperty("write");
    expect(clientDeadlineAdvisories("Zed", [capped!], long)).toEqual([
      "The effective timeout (600 seconds, configured as 900 seconds) is shorter than the 2820 seconds REA recommends: its known provider allowance (2700000 ms) plus 120 seconds of operation headroom. Zed caps timeout at 600 seconds, so lower ghidra.startup_timeout_ms or split long work into smaller calls.",
    ]);
  });

  it("distinguishes a fractional timeout from the whole seconds setup writes", () => {
    const plans = planClientDeadlines(zed, { timeout: 449.5 }, inputs);
    expect(plans[0]?.write?.value).toBe(450);
    expect(clientDeadlineAdvisories("Zed", plans, inputs)[0]).toContain(
      "The configured timeout (449.5 seconds) is shorter than the 450 seconds",
    );
  });

  it("reads the client's first present key and keeps a longer value", () => {
    const codex = clientDeadlines({ name: "codex" });
    expect(
      planClientDeadlines(
        codex,
        { startup_timeout_ms: 75_500n, tool_timeout_sec: 4_500n },
        inputs,
      ).map(({ write }) => write),
    ).toEqual([undefined, undefined]);
    expect(
      planClientDeadlines(
        codex,
        { startup_timeout_sec: 5, startup_timeout_ms: 75_500n },
        inputs,
      )[0]?.write,
    ).toEqual({
      setting: { key: "startup_timeout_sec", unit: "seconds" },
      value: 30,
    });
  });

  it("keeps an expression and reports its value unknown", () => {
    const [plan] = planClientDeadlines(
      clientDeadlines({ name: "dsh" }),
      { toolCallTimeoutMs: CLIENT_DEADLINE_EXPRESSION },
      inputs,
    );
    expect(plan).not.toHaveProperty("write");
    expect(
      clientDeadlineAdvisories("DeepSeek Harness", [plan!], inputs),
    ).toEqual([
      "The effective timeout is unknown because toolCallTimeoutMs is a caller-owned expression.",
    ]);
  });

  it("leaves a client whose default covers the recommendation unchanged", () => {
    expect(
      planClientDeadlines(clientDeadlines({ name: "gemini_cli" }), {}, inputs),
    ).toMatchObject([{ current: { kind: "default", ms: 600_000 } }]);
    expect(
      planClientDeadlines(
        clientDeadlines({ name: "gemini_cli" }),
        {},
        inputs,
      )[0],
    ).not.toHaveProperty("write");
    expect(clientDeadlines({ name: "unlisted" })).toEqual([]);
  });
});
