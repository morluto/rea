import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { isRecord } from "../../../src/kernel/isRecord.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { fc } from "@fast-check/vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { ToolContract } from "../../../src/contracts/toolContractTypes.js";
import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import {
  analysisViewCaptureEvidence,
  analysisViewNativeEvidence,
} from "../../fixtures/analysisView.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  defaultMcpEnvironment,
  servedToolCatalog,
  type ServedTool,
} from "../../fixtures/servedToolCatalog.js";

// What an agent's first, mistaken calls receive. Each served tool is called
// with generated wrong arguments on a session with nothing open, and every
// refusal must keep three promises:
//   I1 every tool the refusal names as a next step is advertised, and a tool
//      that needs an open target names open_binary, whatever the argument
//      error;
//   I2 arguments the served schema accepts never get schema remediation;
//   I3 retryable:true means an identical replay may succeed, so a refusal
//      that a deterministic replay repeats unchanged must not claim it.

type JsonRecord = Record<string, unknown>;

type MistakeKind =
  | "unknown_path_key"
  | "omitted_required"
  | "nothing_open"
  | "missing_file"
  | "unknown_id"
  | "stale_revision"
  | "unusable_selection";

interface WrongCall {
  readonly tool: string;
  readonly kind: MistakeKind;
  readonly args: JsonRecord;
}

type Check =
  | "unadvertised_next_tool"
  | "omits_open_binary"
  | "schema_remediation"
  | "replay_repeats";

interface Finding {
  readonly check: Check;
  readonly tool: string;
  readonly kind: MistakeKind;
  readonly detail: string;
}

const findingKey = ({ check, tool, kind }: Finding): string =>
  `${check} ${tool} ${kind}`;

const contracts: ReadonlyMap<string, ToolContract> = new Map(
  TOOL_CONTRACTS.map((contract) => [contract.name, contract]),
);

const requiresTarget = (tool: string): boolean =>
  contracts.get(tool)?.availability === "active-target";

const reachesOutside = (tool: string): boolean => {
  const effects = contracts.get(tool)?.effects;
  if (effects === undefined) return true;
  return (
    effects.launchesProcess ||
    effects.accessesNetwork ||
    effects.writesFilesystem ||
    effects.executesForeignCode ||
    effects.mutatesDevice ||
    effects.mutatesTarget ||
    effects.changesUiState ||
    effects.mayDiscardData
  );
};

const servedProperties = (tool: ServedTool): JsonRecord =>
  isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};

const servedRequired = (tool: ServedTool): readonly string[] =>
  Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter(
        (name): name is string => typeof name === "string",
      )
    : [];

const isPathField = (field: string, value: unknown): value is string =>
  typeof value === "string" &&
  value.startsWith("/") &&
  /(?:^|_)path$/u.test(field);

interface Values {
  readonly missingFile: string;
  readonly unknownKey: string;
}

const GUESSED_KEYS = ["path", "file", "binary_path", "target"] as const;

const DEFAULT_VALUES: Values = {
  missingFile: "/rea-first-contact/missing/target.bin",
  unknownKey: "path",
};

const wrongCallsFor = (tool: ServedTool, values: Values): WrongCall[] => {
  const contract = contracts.get(tool.name);
  const example = contract?.examples[0]?.input;
  if (contract === undefined || example === undefined) return [];
  const base: JsonRecord = { ...example };
  const properties = servedProperties(tool);
  const required = servedRequired(tool);
  const calls: WrongCall[] = [];
  const add = (kind: MistakeKind, args: JsonRecord) =>
    calls.push({ tool: tool.name, kind, args });
  const unknownKey = [values.unknownKey, ...GUESSED_KEYS].find(
    (key) => !(key in properties),
  );
  if (unknownKey !== undefined)
    add("unknown_path_key", { ...base, [unknownKey]: values.missingFile });
  for (const field of required) {
    const { [field]: _omitted, ...rest } = base;
    add("omitted_required", rest);
  }
  if (requiresTarget(tool.name)) {
    const pathless = Object.fromEntries(
      Object.entries(base).filter(
        ([field, value]) =>
          !isPathField(field, value) || required.includes(field),
      ),
    );
    if (!Object.entries(pathless).some(([f, v]) => isPathField(f, v)))
      add("nothing_open", pathless);
  }
  if (reachesOutside(tool.name)) return calls;
  for (const [field, value] of Object.entries(base)) {
    if (isPathField(field, value))
      add("missing_file", { ...base, [field]: values.missingFile });
    if (typeof value === "string" && field.endsWith("_id"))
      add("unknown_id", base);
  }
  return calls;
};

type Refusal = ReturnType<typeof parseMcpToolError>["error"];

const SCHEMA_REMEDIATION =
  /advertised input schema|Read the declared input schema/iu;

const namedTools = (refusal: Refusal): readonly string[] => {
  const named = new Set<string>();
  for (const [token] of refusal.remediation.action.matchAll(
    /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gu,
  ))
    if (contracts.has(token)) named.add(token);
  if (refusal.recovery !== undefined) named.add(refusal.recovery.operation);
  return [...named];
};

let names: ReadonlySet<string>;
let served: readonly ServedTool[];
let validators: ReadonlyMap<string, (input: unknown) => boolean>;
let client: Client;
let release: () => Promise<void>;

beforeAll(async () => {
  served = await servedToolCatalog();
  names = new Set(served.map((tool) => tool.name));
  const ajv = new Ajv2020({
    strict: false,
    validateFormats: false,
    inlineRefs: false,
    code: { optimize: false },
  });
  validators = new Map(
    served.map((tool) => {
      const compiled = ajv.compile(tool.inputSchema);
      return [tool.name, (input: unknown) => compiled(input)] as const;
    }),
  );
  const session = createTestBinarySession(() => {
    throw new Error("A wrong first call must not start a binary provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: defaultMcpEnvironment(), logger: silentLogger },
  );
  client = new Client(
    { name: "agent-first-contact", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  release = async () => {
    await Promise.allSettled([client.close(), server.close()]);
    await session.close();
  };
});

afterAll(async () => {
  await release();
});

const call = async (tool: string, args: JsonRecord): Promise<CallToolResult> =>
  (await client.callTool({ name: tool, arguments: args })) as CallToolResult;

const judge = async (
  wrong: WrongCall,
): Promise<
  { readonly error: Refusal; readonly findings: readonly Finding[] } | undefined
> => {
  const result = await call(wrong.tool, wrong.args);
  if (result.isError !== true) return undefined;
  const { error } = parseMcpToolError(result);
  const findings: Finding[] = [];
  const found = (check: Check, detail: string) =>
    findings.push({ check, tool: wrong.tool, kind: wrong.kind, detail });
  const next = namedTools(error);
  for (const tool of next)
    if (!names.has(tool))
      found("unadvertised_next_tool", `names unadvertised ${tool}`);
  if (
    requiresTarget(wrong.tool) &&
    wrong.kind !== "missing_file" &&
    !next.includes("open_binary")
  )
    found(
      "omits_open_binary",
      `${error.code} with nothing open omits open_binary`,
    );
  if (
    validators.get(wrong.tool)?.(wrong.args) === true &&
    (error.recovery?.kind === "inspect_input_contract" ||
      SCHEMA_REMEDIATION.test(error.message) ||
      SCHEMA_REMEDIATION.test(error.remediation.action))
  )
    found(
      "schema_remediation",
      `schema-valid ${error.code} gets schema remediation`,
    );
  if (error.retryable) {
    const replay = await call(wrong.tool, wrong.args);
    if (
      replay.isError === true &&
      parseMcpToolError(replay).error.code === error.code
    )
      found(
        "replay_repeats",
        `retryable ${error.code} repeats on an identical replay`,
      );
  }
  return { error, findings };
};

interface KnownFailure {
  readonly reason: string;
  readonly findings: readonly string[];
}

const KNOWN_FAILURES: Readonly<Record<string, KnownFailure>> = {};

const knownEntries = Object.values(KNOWN_FAILURES).flatMap(
  ({ findings }) => findings,
);
const isKnown = (finding: Finding): boolean =>
  knownEntries.includes(findingKey(finding));

const SWEPT_KINDS = [
  "unknown_path_key",
  "omitted_required",
  "nothing_open",
  "missing_file",
  "unknown_id",
] as const satisfies readonly MistakeKind[];

it("keeps recovery promises on every generated wrong first call", async () => {
  const findings: Finding[] = [];
  const checked = new Map<MistakeKind, number>();
  for (const wrong of served.flatMap((tool) =>
    wrongCallsFor(tool, DEFAULT_VALUES),
  )) {
    const judged = await judge(wrong);
    if (judged === undefined) continue;
    checked.set(wrong.kind, (checked.get(wrong.kind) ?? 0) + 1);
    findings.push(...judged.findings);
  }
  for (const kind of SWEPT_KINDS)
    expect(checked.get(kind), kind).toBeGreaterThan(0);
  const keys = [...new Set(findings.map(findingKey))].sort();
  expect(
    findings.filter((finding) => !isKnown(finding)),
    "refusals that break a recovery promise",
  ).toEqual([]);
  expect(
    knownEntries.filter(
      (entry) =>
        SWEPT_KINDS.some((kind) => entry.endsWith(` ${kind}`)) &&
        !keys.includes(entry),
    ),
    "these known failures are fixed; remove them",
  ).toEqual([]);
});

it("keeps recovery promises for generated mistaken values", async () => {
  const segment = fc.stringMatching(/^[a-z][a-z0-9_.-]{0,11}$/u);
  const generated = fc.sample(
    fc.record({
      missingFile: fc
        .array(segment, { minLength: 1, maxLength: 4 })
        .map((parts) => `/rea-first-contact-missing/${parts.join("/")}`),
      unknownKey: fc.constantFrom(...GUESSED_KEYS),
    }),
    { seed: 15_309, numRuns: 2 },
  );
  const calls = served.flatMap((tool) =>
    generated.flatMap((values) => wrongCallsFor(tool, values)),
  );
  const broken = new Set<string>();
  for (const wrong of calls) {
    const findings = (await judge(wrong))?.findings ?? [];
    for (const finding of findings.filter((each) => !isKnown(each)))
      broken.add(findingKey(finding));
  }
  expect([...broken].sort()).toEqual([]);
});

it("reports a structured next step that names no served tool", () => {
  const refusal = {
    remediation: { action: "Call open_binary, then retry with path." },
    recovery: { operation: "open_binray" },
  } as unknown as Refusal;
  const next = namedTools(refusal);
  expect(next).toEqual(["open_binary", "open_binray"]);
  expect(next.filter((tool) => !names.has(tool))).toEqual(["open_binray"]);
});

it("marks a stale revision retryable only when a replay can succeed", async () => {
  const recordExample = contracts.get("record_unknown")?.examples[0]?.input;
  const updateExample = contracts.get("update_unknown")?.examples[0]?.input;
  if (recordExample === undefined || updateExample === undefined)
    throw new Error("Unknown tools have no examples");
  const recorded = await call("record_unknown", { ...recordExample });
  if (recorded.isError === true)
    throw new Error(`record_unknown failed: ${JSON.stringify(recorded)}`);
  const { unknown_id: unknownId } = (
    recorded.structuredContent as { readonly result: { unknown_id: string } }
  ).result;
  const judged = await judge({
    tool: "update_unknown",
    kind: "stale_revision",
    args: { ...updateExample, unknown_id: unknownId, expected_revision: 99 },
  });
  expect(judged?.error.code, JSON.stringify(judged?.error)).toBe(
    "revision_conflict",
  );
  expect(judged?.error.retryable).toBe(false);
  expect(judged?.findings.map(findingKey)).toEqual([]);
});

it("names the next step when a schema-valid selection cannot be used", async () => {
  const root = await createTestTempDirectory("rea-first-contact-selection-");
  const text = join(root, "notes.txt");
  await writeFile(text, "not a LabVIEW or Electron artifact");
  const app = join(root, "Plain.app");
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(app, "Contents", "MacOS", "Plain"), "#!/bin/sh\n");
  const bundle = join(root, "bundle.json");
  const records = [analysisViewNativeEvidence(), analysisViewCaptureEvidence()];
  await writeFile(bundle, JSON.stringify(createEvidenceBundle(records)));
  const cases: readonly (readonly [string, JsonRecord, string, RegExp])[] = [
    [
      "update_analysis_settings",
      {
        ...contracts.get("update_analysis_settings")?.examples[0]?.input,
        expected_revision: 99,
      },
      "invalid_request",
      /^Call inspect_analysis_settings .* expected_revision 0\.$/u,
    ],
    [
      "inspect_electron_fuses",
      { path: app },
      "invalid_request",
      /^Select an Electron executable, an Electron \.app bundle/u,
    ],
    [
      "inspect_analysis_view",
      {
        source: { kind: "evidence-file", path: bundle },
        view: { kind: "summary" },
      },
      "invalid_request",
      /^Retry with source\.evidence_id set to one of the listed records\.$/u,
    ],
    [
      "inspect_labview_artifact",
      { path: text },
      "unsupported_target",
      /^The selected target's labview form is outside what inspect_labview_artifact reads\./u,
    ],
  ];
  for (const [tool, args, code, remediation] of cases) {
    const judged = await judge({ tool, kind: "unusable_selection", args });
    expect(judged?.error.code, tool).toBe(code);
    expect(judged?.error.remediation.action, tool).toMatch(remediation);
    expect(judged?.findings.map(findingKey), tool).toEqual([]);
  }
});
