import { expect, it, vi } from "vitest";

import type { CapaMatches } from "../../domain/capa/capaMatches.js";
import { ok } from "../../domain/result.js";
import type { CapaMatchesPort } from "../../ports/capa/CapaMatchesPort.js";
import { CapaMatchesService } from "./CapaMatchesService.js";

const SHA = "a".repeat(64);

const report = (path: string): CapaMatches => ({
  artifact: { path, sha256: SHA, bytes: 4 },
  rules_path: null,
  rule_set: null,
  format: null,
  capa: {
    version: "7.4.0",
    flavor: "static",
    format: "pe",
    arch: "amd64",
    os: "windows",
    base_address: { type: "absolute", value: 0x400000 },
  },
  rules: [
    {
      name: "create process",
      namespace: "host-interaction/process/create",
      scopes: { static: "function", dynamic: null },
      attack: [],
      mbc: [],
      match_count: 1,
      match_addresses: [{ type: "absolute", value: 0x401000 }],
    },
  ],
  coverage: {
    status: "complete",
    matched_rules: 1,
    library_rules: 0,
    match_addresses: 1,
    listed_match_addresses: 1,
    file_limitation_rules: [],
  },
  limits: {
    max_matches_per_rule: { value: 16, source: "default" },
    max_output_bytes: { value: 64 * 1024 * 1024, source: "default" },
    command_timeout_ms: { value: 600_000, source: "default" },
    max_file_bytes: 512 * 1024 * 1024,
    max_rule_files: 20_000,
    max_rule_bytes: 64 * 1024 * 1024,
  },
  limitations: ["observed"],
});

const provider = (value: CapaMatches) => {
  const inspect = vi.fn<CapaMatchesPort["inspect"]>(async () => ok(value));
  const port: CapaMatchesPort = {
    identity: { id: "capa.command", name: "capa command", version: null },
    close: async () => {},
    inspect,
  };
  return { port, inspect };
};

const INPUT = { path: "/work/sample.exe" };

it("records only the caller's selections as Evidence parameters", async () => {
  const observed = report(INPUT.path);
  const { port, inspect } = provider({
    ...observed,
    limits: {
      ...observed.limits,
      max_matches_per_rule: { value: 16, source: "runtime" },
    },
  });
  const service = new CapaMatchesService(port, {}, () => ({
    revision: 1,
    overrides: { "capa.max_matches_per_rule": 16 },
  }));
  const result = await service.inspect(INPUT);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.parameters).toEqual(INPUT);
  expect(inspect.mock.calls[0]?.[0].settings.max_matches_per_rule).toEqual({
    value: 16,
    source: "runtime",
  });
});

it("refuses a report whose path, limits or coverage differ from what it lists", async () => {
  const moved = new CapaMatchesService(
    provider(report("/work/other.exe")).port,
    {},
  );
  const result = await moved.inspect(INPUT);
  expect(!result.ok && result.error._tag).toBe("AnalysisOutputError");
  const seeded = new CapaMatchesService(provider(report(INPUT.path)).port, {
    REA_CAPA_MAX_MATCHES_PER_RULE: "5",
  });
  const limited = await seeded.inspect(INPUT);
  expect(!limited.ok && limited.error._tag).toBe("AnalysisOutputError");
  const observed = report(INPUT.path);
  const miscounted = new CapaMatchesService(
    provider({
      ...observed,
      coverage: { ...observed.coverage, match_addresses: 2 },
    }).port,
    {},
  );
  const wrong = await miscounted.inspect(INPUT);
  expect(!wrong.ok && wrong.error._tag).toBe("AnalysisOutputError");
  const limitedFile = {
    ...observed,
    coverage: {
      ...observed.coverage,
      file_limitation_rules: ["(internal) packer file limitation"],
    },
  };
  const overstated = await new CapaMatchesService(
    provider(limitedFile).port,
    {},
  ).inspect(INPUT);
  expect(!overstated.ok && overstated.error._tag).toBe("AnalysisOutputError");
  const partial = await new CapaMatchesService(
    provider({
      ...limitedFile,
      coverage: { ...limitedFile.coverage, status: "partial" },
    }).port,
    {},
  ).inspect(INPUT);
  expect(partial.ok).toBe(true);
});

it("refuses an invalid launch seed before calling the provider", async () => {
  const { port, inspect } = provider(report(INPUT.path));
  const service = new CapaMatchesService(port, {
    REA_CAPA_COMMAND_TIMEOUT_MS: "soon",
  });
  const result = await service.inspect(INPUT);
  expect(!result.ok && result.error._tag).toBe("ConfigurationError");
  expect(inspect).not.toHaveBeenCalled();
});

it("returns cancellation without calling the provider", async () => {
  const { port, inspect } = provider(report(INPUT.path));
  const controller = new AbortController();
  controller.abort();
  const result = await new CapaMatchesService(port, {}).inspect(INPUT, {
    signal: controller.signal,
  });
  expect(!result.ok && result.error._tag).toBe("AnalysisCancelledError");
  expect(inspect).not.toHaveBeenCalled();
});
