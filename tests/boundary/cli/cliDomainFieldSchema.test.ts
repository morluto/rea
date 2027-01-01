import { cliCommand } from "../../../src/cli/commandRegistry.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { z } from "zod";
import { expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

type CliInstance = ReturnType<typeof createCli>;

const serve = async (cli: CliInstance, argv: readonly string[]) => {
  const { stdout, exitCode } = await serveInProcessCli(cli, argv);
  expect(exitCode, argv.join(" ")).toBe(0);
  const fieldGroup = () =>
    z
      .object({ properties: z.record(z.string(), z.unknown()) })
      .passthrough()
      .optional();
  return z
    .object({ args: fieldGroup(), options: fieldGroup() })
    .parse(JSON.parse(stdout));
};

const absoluteMapping =
  process.platform === "win32" ? "C:\\mapping.txt" : "/tmp/mapping.txt";

const androidClass = { path: "app.apk", className: "com.example.Main" };
const adbSetting = {
  serial: "emulator-5554",
  namespace: "system",
  key: "airplane_mode_on",
};
const page = { endpoint: "http://127.0.0.1:9222", targetId: "page" };
const listener = { ...page, selector: "button" };

it.each([
  {
    command: "inspect-android-class",
    group: "args",
    valid: androidClass,
    invalid: [{ path: "" }, { className: "" }],
  },
  {
    command: "inspect-android-class",
    group: "options",
    valid: { mappingPath: absoluteMapping },
    invalid: [{ mappingPath: "mapping.txt" }],
  },
  {
    command: "inspect-android-method",
    group: "args",
    valid: { ...androidClass, methodName: "run" },
    invalid: [{ methodName: "" }],
  },
  {
    command: "read-adb-setting",
    group: "args",
    valid: adbSetting,
    invalid: [{ key: "key with space" }, { key: "k".repeat(257) }],
  },
  {
    command: "list-adb-directory",
    group: "args",
    valid: { serial: "emulator-5554", "device-path": "/sdcard/notes" },
    invalid: [{ "device-path": "sdcard/notes" }],
  },
  {
    command: "pull-adb-file",
    group: "args",
    valid: { serial: "emulator-5554", "device-path": "/sdcard/notes" },
    invalid: [{ "device-path": "sdcard/notes" }],
  },
  {
    command: "push-adb-file",
    group: "args",
    valid: {
      serial: "emulator-5554",
      "local-path": "payload.bin",
      "device-path": "/data/payload.bin",
    },
    invalid: [{ "device-path": "data/payload.bin" }],
  },
  {
    command: "resolve-adb-packages",
    group: "args",
    valid: { serial: "emulator-5554", query: "a".repeat(256) },
    invalid: [{ query: "a".repeat(257) }],
  },
  {
    command: "inspect-web-event-listeners",
    group: "args",
    valid: listener,
    invalid: [{ endpoint: "" }, { targetId: "" }, { selector: "" }],
  },
  {
    command: "capture-web-screenshot",
    group: "args",
    valid: page,
    invalid: [{ endpoint: "" }],
  },
] as const)(
  "advertises the domain constraints of $command $group",
  async ({ command, group, valid, invalid }) => {
    const advertised = await serve(createCli({}), [
      command,
      "--schema",
      "--json",
    ]);
    expect(advertised[group]).toBeDefined();
    const accepts = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(advertised[group] as AnySchema);
    expect(accepts(valid)).toBe(true);
    for (const change of invalid)
      expect(accepts({ ...valid, ...change }), JSON.stringify(change)).toBe(
        false,
      );
  },
);

it("parses arguments with the advertised domain constraints", () => {
  const parser = cliCommand(createCli({}), "inspect-android-class")?.definition;
  if (!parser || !("args" in parser) || !(parser.args instanceof z.ZodObject))
    throw new Error("Expected an argument schema");
  expect(parser.args.safeParse(androidClass).success).toBe(true);
  expect(
    parser.args.safeParse({ ...androidClass, className: "" }).success,
  ).toBe(false);
});

it("advertises selection dependencies after omittable-default projection", async () => {
  const cli = createCli({});
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  for (const [command, invalid, valid] of [
    [
      "inspect-packet-fields",
      { all: true, limit: 1 },
      { all: false, limit: 1 },
    ],
    [
      "inspect-signal-decoders",
      { all: true, limit: 1 },
      { all: false, limit: 1 },
    ],
    [
      "inspect-packet-capture",
      { fields: ["ip.src"], all_matches: true, match_limit: 1 },
      { fields: ["ip.src"], all_matches: false, match_limit: 1 },
    ],
    [
      "decode-signal-recording",
      { decoders: "uart", all_lines: true, line_limit: 1 },
      { decoders: "uart", all_lines: false, line_limit: 1 },
    ],
    [
      "inspect-il2cpp-metadata",
      { genericInstances: true },
      { genericInstances: false },
    ],
    [
      "inspect-il2cpp-metadata",
      { architecture: "arm64" },
      { binary: "lib.dylib", architecture: "arm64" },
    ],
    [
      "inspect-il2cpp-metadata",
      { ghidraSeeds: "seeds.txt" },
      { binary: "lib.so", ghidraSeeds: "seeds.txt" },
    ],
    [
      "inspect-il2cpp-metadata",
      { seedBase: "0x1000" },
      { binary: "lib.so", ghidraSeeds: "seeds.txt", seedBase: "0x1000" },
    ],
    [
      "import-reference-source",
      { outlineDepth: 2, detail: "full" },
      { outlineDepth: 2, detail: "summary" },
    ],
  ] as const) {
    const schema = (await serve(cli, [command, "--schema", "--json"])).options;
    expect(schema, command).toBeDefined();
    const validate = ajv.compile(schema as AnySchema);
    expect(
      validate(invalid),
      `${command} invalid ${JSON.stringify(invalid)}`,
    ).toBe(false);
    expect(validate(valid), `${command} valid ${JSON.stringify(valid)}`).toBe(
      true,
    );
  }
});

it("publishes the decoded JAR selector and its required fields in --schema", async () => {
  const { options } = await serve(createCli({}), [
    "extract-artifact",
    "--schema",
    "--json",
  ]);
  const selector = options?.properties.jarClass;
  expect(selector).toBeDefined();
  const validate = new Ajv2020({ strict: false }).compile(
    selector as AnySchema,
  );
  expect(validate({ internal_name: "app/Main", java_release: 8 })).toBe(true);
  expect(
    validate({
      internal_name: ["app/Main", "app/Main$Options"],
      java_release: 17,
    }),
  ).toBe(true);
  for (const internal_name of [
    [],
    ["app/Main", "app/Main"],
    ["app/Main", ""],
    [null],
  ])
    expect(validate({ internal_name, java_release: 17 })).toBe(false);
  expect(validate({ internal_name: "app/Main" })).toBe(false);
  expect(validate({ java_release: 21 })).toBe(false);
  expect(validate({ internal_name: "", java_release: 21 })).toBe(false);
  expect(validate({ internal_name: "app/Main", java_release: 7 })).toBe(false);
  expect(validate({ internal_name: "app/Main", java_release: 8.5 })).toBe(
    false,
  );
  expect(
    validate({ internal_name: "app/Main", java_release: 2_147_483_648 }),
  ).toBe(false);
});

it("rejects invalid selected paths before inspecting a target", async () => {
  const cli = createCli({});
  for (const [args, field, code] of [
    [
      ["inspect-apple-ips", "missing.ips", "--join-path="],
      "joinPath",
      "too_small",
    ],
    [
      ["match-native-functions", "missing.json", "--evidence_output="],
      "evidence_output",
      "too_small",
    ],
    [
      ["match-native-functions", "missing.json", "--evidence_output=bad\0path"],
      "evidence_output",
      "invalid_format",
    ],
    [
      [
        "match-native-functions",
        "missing.json",
        "--evidence_output=bad\ud800path",
      ],
      "evidence_output",
      "invalid_format",
    ],
    [
      ["match-native-functions", "missing.json", "--source_bundle="],
      "source_bundle.0",
      "too_small",
    ],
    [["import-reference-source", ""], "root", "too_small"],
  ] as const) {
    const { stdout } = await serveInProcessCli(cli, [...args, "--json"]);
    expect(JSON.parse(stdout), args.join(" ")).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [{ path: field, code }],
    });
  }
});
