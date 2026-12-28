import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { TOOL_CONTRACTS } from "./toolContracts.js";
import { annotationsFromEffects, type ToolEffects } from "./toolEffects.js";

const REVIEWED_DESTRUCTIVE_TOOLS = JSON.parse(
  readFileSync(
    new URL("./destructiveTools.baseline.json", import.meta.url),
    "utf8",
  ),
) as readonly string[];

const contracts = new Map<string, (typeof TOOL_CONTRACTS)[number]>(
  TOOL_CONTRACTS.map((contract) => [contract.name, contract]),
);

const contractNamed = (name: string) => {
  const contract = contracts.get(name);
  if (contract === undefined) throw new Error(`Missing contract for ${name}`);
  return contract;
};

describe("tool effects", () => {
  it("keeps every reviewed destructive tool destructive", () => {
    expect(REVIEWED_DESTRUCTIVE_TOOLS).toEqual(
      [...new Set(REVIEWED_DESTRUCTIVE_TOOLS)].sort(),
    );
    for (const name of REVIEWED_DESTRUCTIVE_TOOLS) {
      const contract = contractNamed(name);
      expect(contract.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }
  });

  it("declares the web bundle worker's private file and child process effects", () => {
    const contract = contractNamed("analyze_web_bundle");
    expect(contract.effects).toMatchObject({
      mutatesSession: true,
      accessesNetwork: true,
      launchesProcess: true,
      writesFilesystem: true,
      executesForeignCode: false,
      mutatesTarget: false,
    });
  });

  it("derives destructiveHint from each destructive effect alone", () => {
    const base: ToolEffects = {
      mutatesTarget: false,
      mutatesSession: false,
      writesFilesystem: false,
      launchesProcess: false,
      accessesNetwork: false,
      changesUiState: false,
      mayDiscardData: false,
      executesForeignCode: false,
      mutatesDevice: false,
      idempotent: true,
    };
    expect(annotationsFromEffects(base)).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    for (const flag of [
      "mayDiscardData",
      "executesForeignCode",
      "mutatesDevice",
    ] as const)
      expect(annotationsFromEffects({ ...base, [flag]: true }), flag).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
  });

  it("marks automatic GDB detach as destructive target execution", () => {
    const effects = contractNamed("close_gdb_session").effects;
    expect(effects).toMatchObject({
      mutatesTarget: true,
      executesForeignCode: true,
    });
    expect(annotationsFromEffects(effects).destructiveHint).toBe(true);
  });

  it("publishes the advertised annotations derived from canonical effects", () => {
    for (const contract of TOOL_CONTRACTS)
      expect(contract.annotations, contract.name).toEqual(
        annotationsFromEffects(contract.effects),
      );
  });
});

it("advertises IDA provider effects while retaining session bases", () => {
  for (const name of [
    "procedure_pseudo_code",
    "procedure_assembly",
    "read_function_instructions",
    "analyze_function",
  ]) {
    const contract = contractNamed(name);
    expect(contract.effects, name).toMatchObject({
      mutatesSession: true,
      changesUiState: true,
      accessesNetwork: true,
    });
    expect(contract.sessionEffects, name).toMatchObject({
      mutatesSession: true,
      changesUiState: false,
      accessesNetwork: false,
    });
    expect(contract.annotations, name).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  }
  for (const name of [
    "batch_decompile",
    "decompile_all",
    "trace_native_values",
    "inspect_native_api",
  ]) {
    const contract = contractNamed(name);
    expect(contract.effects, name).toMatchObject({
      changesUiState: true,
      accessesNetwork: true,
    });
    expect(contract.sessionEffects, name).toMatchObject({
      changesUiState: false,
      accessesNetwork: false,
    });
  }
});

it("advertises network provider effects for read_bytes while retaining its session base", () => {
  const contract = contractNamed("read_bytes");
  expect(contract.effects).toMatchObject({
    mutatesSession: true,
    accessesNetwork: true,
    launchesProcess: true,
    writesFilesystem: true,
    changesUiState: false,
  });
  expect(contract.sessionEffects).toMatchObject({
    accessesNetwork: false,
    launchesProcess: false,
    writesFilesystem: false,
  });
  expect(contract.annotations).toMatchObject({ openWorldHint: true });
});

it("audits network access during lifecycle cleanup across provider changes", () => {
  for (const name of [
    "open_binary",
    "open_bundle_resources",
    "close_binary",
    "reset_investigation",
    "start_rizin_debug_session",
    "close_rizin_debug_session",
    "close_gdb_session",
  ]) {
    const contract = contractNamed(name);
    expect(contract.sessionEffects.accessesNetwork, name).toBe(true);
    expect(contract.effects.accessesNetwork, name).toBe(true);
    expect(contract.annotations.openWorldHint, name).toBe(true);
  }
});

it.each(["inspect_signature", "inspect_macho"])(
  "advertises temporary file writes without target mutation for %s",
  (name) => {
    expect(contractNamed(name).effects).toMatchObject({
      writesFilesystem: true,
      mutatesTarget: false,
      launchesProcess: true,
    });
  },
);

it("advertises search_instructions with search_bytes' evidence-only effects", () => {
  const contract = contractNamed("search_instructions");
  expect(contract.effects).toEqual(contractNamed("search_bytes").effects);
  expect(contract.effects).toMatchObject({
    mutatesTarget: false,
    mayDiscardData: false,
  });
  expect(contract.annotations.destructiveHint).toBe(false);
});
