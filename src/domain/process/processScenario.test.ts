import { expect, it } from "vitest";
import { z } from "zod";
import { Ajv2020 } from "ajv/dist/2020.js";

import { refusedAt } from "../../../tests/support/issueFacts.js";
import { projectInputIssues } from "../inputIssueProjection.js";
import { nativeCallObservationInputSchema } from "../native/nativeCallObservation.js";
import {
  digestProcessCommitment,
  PROCESS_TERMINAL_CELL_BUDGET,
  processComparisonContract,
  processScenarioCommitment,
  processScenarioPlanSchema,
  processScenarioSchema,
} from "./processScenario.js";

const baseScenario = { executable: "/usr/bin/true" };

it("advertises the same unsupported PTY environment name as runtime admission", () => {
  const schema = z.toJSONSchema(processScenarioSchema.shape.environment, {
    io: "input",
  });
  const ajv = new Ajv2020({ strict: false });
  const validate = ajv.compile(schema);
  expect(validate(Object.fromEntries([["__proto__", "selected"]]))).toBe(false);
  expect(
    validate({
      constructor: "ordinary",
      prototype: "ordinary",
      NORMAL_CAPTURE_KEY: "control",
    }),
  ).toBe(true);
  expect(validate({ REA_PROCESS_RUN_ID: "reserved" })).toBe(false);
  for (const name of ["", "A=B", "A\0B"]) {
    const environment = { [name]: "value" };
    expect(validate(environment), name).toBe(false);
    expect(
      refusedAt(processScenarioSchema, { ...baseScenario, environment }),
    ).toEqual([`environment.${name}`]);
  }
  for (const name of [
    "REA_PROCESS_RUN_ID_2",
    "REA_PROCESS_RUN",
    "XREA_PROCESS_RUN_ID",
  ]) {
    expect(validate({ [name]: "value" }), name).toBe(true);
    expect(
      refusedAt(processScenarioSchema, {
        ...baseScenario,
        environment: { [name]: "value" },
      }),
    ).toEqual([]);
  }
});

it("defaults the finalization interval to zero without changing committed identity", () => {
  const scenario = processScenarioSchema.parse(baseScenario);

  expect(scenario.finalization_ms).toBe(0);
  expect(
    processScenarioSchema.parse({ ...baseScenario, finalization_ms: 0 }),
  ).toEqual(scenario);
  expect(
    Object.hasOwn(processScenarioCommitment(scenario), "finalization_ms"),
    "full scenario commitment omits a zero interval",
  ).toBe(false);
  expect(
    Object.hasOwn(processComparisonContract(scenario), "finalization_ms"),
    "comparison contract omits a zero interval",
  ).toBe(false);
});

it("keeps the dry-run operation out of capture identity", () => {
  const capture = processScenarioSchema.parse(baseScenario);
  const planned = processScenarioSchema.parse({
    ...baseScenario,
    dry_run: true,
  });

  expect(capture.dry_run).toBe(false);
  expect(planned.dry_run).toBe(true);
  expect(Object.hasOwn(processScenarioCommitment(planned), "dry_run")).toBe(
    false,
  );
  expect(processScenarioCommitment(planned)).toEqual(
    processScenarioCommitment(capture),
  );
  expect(processComparisonContract(planned)).toEqual(
    processComparisonContract(capture),
  );
});

it("commits a positive finalization interval in both identity projections", () => {
  const scenario = processScenarioSchema.parse({
    ...baseScenario,
    finalization_ms: 500,
  });

  expect(
    processScenarioCommitment(scenario),
    "full scenario commitment records the interval",
  ).toMatchObject({ finalization_ms: 500 });
  expect(
    processComparisonContract(scenario),
    "comparison contract records the interval",
  ).toMatchObject({ finalization_ms: 500 });
});

const limit = Number.MAX_SAFE_INTEGER;
const resized = { type: "resize", at_ms: 10, columns: 1_000, rows: 1 };
const widest = {
  columns: 2,
  rows: 1,
  scrollback: PROCESS_TERMINAL_CELL_BUDGET / 2 - 1,
};

it.each<[string, object, string[]]>([
  ["a negative finalization", { finalization_ms: -1 }, ["finalization_ms"]],
  ["a fractional finalization", { finalization_ms: 1.5 }, ["finalization_ms"]],
  [
    "an unsafe finalization",
    { finalization_ms: limit + 1 },
    ["finalization_ms", "timeout_ms"],
  ],
  [
    "a lifecycle at the limit",
    { timeout_ms: limit - 100, settle_ms: 90, finalization_ms: 10 },
    [],
  ],
  ["a timeout that leaves no room", { timeout_ms: limit }, ["timeout_ms"]],
  [
    "parts that only overflow together",
    { timeout_ms: limit - 10, settle_ms: 6, finalization_ms: 5 },
    ["timeout_ms"],
  ],
  [
    "a settle that leaves no room",
    { timeout_ms: 5, settle_ms: limit, finalization_ms: 1 },
    ["timeout_ms"],
  ],
  ["a terminal at the cell budget", { terminal: widest }, []],
  [
    "a terminal past the cell budget",
    { terminal: { columns: 1_000, rows: 1, scrollback: 1_000 } },
    ["terminal"],
  ],
  [
    "a resize that fits without scrollback",
    { terminal: { ...widest, scrollback: 0 }, events: [resized] },
    [],
  ],
  [
    "the same resize with the default scrollback",
    { events: [resized] },
    ["events.0"],
  ],
  [
    "each event after the timeout",
    {
      timeout_ms: 1_000,
      events: [
        { type: "input", at_ms: 1_000, data: "a" },
        { type: "input", at_ms: 1_500, data: "b" },
        { type: "signal", at_ms: 2_000, signal: "SIGINT" },
      ],
    },
    ["events.1", "events.2"],
  ],
])("judges %s", (_scenario, change, refused) => {
  const paths = refusedAt(processScenarioSchema, {
    ...baseScenario,
    ...change,
  });
  expect([...new Set(paths)]).toEqual(refused);
});

it("keeps scenario identity without finalization while versioning corrected port semantics", () => {
  const scenario = processScenarioSchema.parse({
    executable: "/usr/bin/true",
    arguments: ["-x"],
    working_directory: "/tmp",
    environment: { A: "b" },
    filesystem_observation_paths: ["/tmp"],
    timeout_ms: 5_000,
    idle_timeout_ms: 2_000,
    settle_ms: 50,
  });

  expect(
    digestProcessCommitment(processScenarioCommitment(scenario)),
    "the full scenario commitment is unchanged",
  ).toBe("b50005d26269bd1db4a49c79e05bca67c3a18d837b45cd1c8ff591c01eb7623a");
  const comparison = processComparisonContract(scenario);
  expect(comparison.port_normalization_version).toBe("contextual-endpoints-v4");
  expect(comparison).not.toHaveProperty("path_normalization_version");
  expect(comparison).toMatchObject({
    pid_normalization_version: "sampled-identifiers-v2",
    terminal_observation_version: "deferred-rendered-journal-v1",
  });
  expect(digestProcessCommitment(comparison)).toBe(
    "fc35904e6c2781291e215c501658ad9c93760dc4f68588ffd5c6304a8a219c96",
  );
  expect(
    processComparisonContract({
      ...scenario,
      normalization: { ...scenario.normalization, paths: true },
    }),
  ).toEqual({
    ...comparison,
    normalization: { ...scenario.normalization, paths: true },
    path_normalization_version: "path-component-boundaries-v4",
  });
});

it("starts with a terminal well inside the cell budget", () => {
  expect(PROCESS_TERMINAL_CELL_BUDGET).toBe(1_000_000);
  expect(processScenarioSchema.parse(baseScenario).terminal).toEqual({
    columns: 80,
    rows: 24,
    scrollback: 1_000,
  });
});

it.each(["selected-value", 7])(
  "rejects a selected __proto__ PTY environment value instead of omitting %j",
  (value) => {
    const environment = Object.fromEntries([
      ["__proto__", value],
      ["NORMAL_CAPTURE_KEY", "control"],
    ]);
    const parsed = processScenarioSchema.safeParse({
      ...baseScenario,
      environment,
    });
    expect(parsed.success).toBe(false);
    if (parsed.success)
      throw new Error("Expected the unsupported PTY name to be rejected");
    expect(
      projectInputIssues(parsed.error.issues, { ...baseScenario, environment }),
    ).toContainEqual(
      expect.objectContaining({
        path: ["environment", "__proto__"],
        message: expect.stringContaining("PTY backend cannot preserve"),
      }),
    );
  },
);

it("keeps native and PTY environment admission distinct through Standard Schema export", () => {
  const environment = Object.fromEntries([
    ["__proto__", "selected"],
    ["constructor", "ordinary"],
  ]);
  const native = nativeCallObservationInputSchema.shape.environment;
  const parsed = native.parse(environment);
  expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
  expect(JSON.stringify(parsed)).toBe(JSON.stringify(environment));
  const ajv = new Ajv2020({ strict: false });
  const options = { target: "draft-2020-12" as const };
  const nativePublished = native["~standard"].jsonSchema.input(options);
  const ptyPublished =
    processScenarioSchema.shape.environment["~standard"].jsonSchema.input(
      options,
    );
  expect(ajv.compile(nativePublished)(environment)).toBe(true);
  expect(ajv.compile(ptyPublished)(environment)).toBe(false);
});

const interrupt = { at_ms: 20, type: "signal", signal: "SIGINT" };
const redacted = {
  at_ms: 1,
  type: "input",
  data: "",
  sensitive: true,
  input_bytes: 7,
};

it.each<[string, object, string[]]>([
  [
    "the events a producer emits",
    { events: [redacted, { at_ms: 2, type: "input", data: "plain" }] },
    [],
  ],
  [
    "events out of order",
    { events: [interrupt, { ...interrupt, at_ms: 10 }] },
    ["scenario.events.1"],
  ],
  [
    "an event after the timeout",
    { events: [interrupt], timeout_ms: 10 },
    ["scenario.events.0"],
  ],
  [
    "a terminal past the cell budget",
    { terminal: { columns: 65_535, rows: 65_535, scrollback: 1_000 } },
    ["scenario.terminal"],
  ],
  [
    "sensitive input that still carries its data",
    { events: [{ ...redacted, data: "hunter2" }] },
    ["scenario.events.0"],
  ],
  [
    "sensitive input without its byte length",
    { events: [{ ...redacted, input_bytes: undefined }] },
    ["scenario.events.0"],
  ],
])("judges a plan with %s", (_plan, change, refused) => {
  const { dry_run: _dryRun, ...scenario } =
    processScenarioSchema.parse(baseScenario);
  expect(
    refusedAt(processScenarioPlanSchema, {
      status: "planned",
      ambient_environment: "inherited-at-run",
      scenario: { ...scenario, ...change },
    }),
  ).toEqual(refused);
});
