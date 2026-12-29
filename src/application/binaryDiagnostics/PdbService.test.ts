import { expect, it } from "vitest";

import { PDB_PROVIDER } from "../../domain/investigationProviders.js";
import type { Pdb, PdbPeMatch } from "../../domain/native/pdb.js";
import { ok } from "../../domain/result.js";
import { PdbService } from "./PdbService.js";

const PATH = "/artifacts/app.pdb";
const PE_PATH = "/artifacts/app.exe";
const GUID = "7f1ffd11-7e56-4002-b5f3-4deb28ec631a";
const pdb = { guid: GUID, age: 1, dbi_age: null };

const report: Pdb = {
  artifact: { path: PATH, sha256: "a".repeat(64), bytes: 4096 },
  format: "msf-7.00",
  container: {
    block_size: 512,
    block_count: 8,
    free_block_map_block: 1,
    block_map_block: 7,
    directory_bytes: 24,
    trailing_bytes: 0,
  },
  identity: { version: 20000404, signature: 1, age: 1, guid: GUID },
  dbi: null,
  pe_match: null,
  coverage: {
    streams: { status: "complete", total: 2 },
    modules: { status: "complete", total: 0 },
    not_read: [],
  },
  page: {
    view: "streams",
    offset: 0,
    limit: 1,
    returned: 1,
    total: 2,
    next_offset: 1,
  },
  modules: [],
  streams: [{ index: 0, bytes: 40, blocks: 1 }],
  limitations: ["Content was not decoded."],
};

const match: PdbPeMatch = {
  status: "match",
  reason: null,
  differences: [],
  pdb,
  pe: {
    artifact: { path: PE_PATH, sha256: "b".repeat(64), bytes: 1024 },
    machine: 0x8664,
    codeview: { guid: GUID, age: 1, pdb_path: { text: "app.pdb" } },
  },
};

const inspect = (value: Pdb, input: Record<string, unknown> = {}) =>
  new PdbService({
    identity: PDB_PROVIDER,
    inspect: () => Promise.resolve(ok(value)),
  }).inspect({ path: PATH, view: "streams", limit: 1, ...input });

it("records a consistent report and both compared files", async () => {
  const result = await inspect(
    { ...report, pe_match: match },
    { pe_path: PE_PATH },
  );
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    operation: "inspect_pdb",
    subject: { local_path: PATH, identity: { sha256: "a".repeat(64) } },
    locations: [
      { kind: "artifact-path", path: PATH },
      { kind: "artifact-path", path: PE_PATH },
    ],
  });
});

it.each<[string, Partial<Pdb>, Record<string, unknown>]>([
  [
    "blocks that do not add up",
    { artifact: { ...report.artifact, bytes: 1 } },
    {},
  ],
  ["another file", { artifact: { ...report.artifact, path: "/other" } }, {}],
  ["a page past its total", { streams: [], page: report.page }, {}],
  [
    "modules without a DBI stream",
    {
      coverage: {
        ...report.coverage,
        modules: { status: "complete", total: 1 },
      },
    },
    {},
  ],
  ["a dropped comparison", {}, { pe_path: PE_PATH }],
  ["an unrequested comparison", { pe_match: match }, {}],
  [
    "a match its values contradict",
    { pe_match: { ...match, pdb: { ...pdb, age: 1 }, pe: null } },
    { pe_path: PE_PATH },
  ],
  [
    "a mismatch its values contradict",
    { pe_match: { ...match, status: "mismatch", differences: ["guid"] } },
    { pe_path: PE_PATH },
  ],
  [
    "a comparison with another PDB identity",
    { pe_match: { ...match, pdb: { ...pdb, age: 2 } } },
    { pe_path: PE_PATH },
  ],
])("refuses a provider report with %s", async (_name, change, input) => {
  const result = await inspect({ ...report, ...change }, input);
  if (result.ok) throw new Error("Expected an invalid provider report");
  expect(result.error._tag).toBe("AnalysisOutputError");
});
