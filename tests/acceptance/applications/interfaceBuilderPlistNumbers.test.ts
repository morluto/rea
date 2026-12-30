import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build, buildBinary } from "plist";
import { expect, it } from "vitest";

import { analyzeInterfaceBuilderBundle } from "../../../src/artifacts/apple/InterfaceBuilderAnalysis.js";
import { interfaceBuilderAnalysisSchema } from "../../../src/domain/apple/interfaceBuilderGraph.js";
import { writeInterfaceBuilderBundle } from "../../fixtures/interfaceBuilderBundle.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const exactInteger = { $plist_type: "integer", decimal: "9007199254740993" };
const exactNote = "1 unambiguous integer value";
const lossNote = "integer precision loss remains possible";
const decimalInteger = "<integer>9007199254740993</integer>";

const scenarios: readonly {
  readonly name: string;
  readonly literal?: string;
  readonly other?: string;
  readonly large: unknown;
  readonly note: string | null;
}[] = [
  {
    name: "XML",
    literal: decimalInteger,
    large: exactInteger,
    note: exactNote,
  },
  { name: "binary", large: exactInteger, note: exactNote },
  {
    name: "integer collision",
    literal: decimalInteger,
    other: "<integer>9007199254740992</integer>",
    large: 9007199254740992,
    note: lossNote,
  },
  {
    name: "integer-real collision",
    literal: decimalInteger,
    other: "<real>9007199254740992</real>",
    large: 9007199254740992,
    note: lossNote,
  },
  {
    name: "real",
    literal: "<real>9007199254740992</real>",
    large: 9007199254740992,
    note: null,
  },
  {
    name: "CDATA real",
    literal: "<real>9007199254<![CDATA[740992]]></real>",
    large: 9007199254740992,
    note: null,
  },
  {
    name: "hexadecimal",
    literal: "<integer>0x20000000000001</integer>",
    large: exactInteger,
    note: exactNote,
  },
  {
    name: "mixed XML",
    literal: "<integer>9007199254740992<!-- split -->3</integer>",
    large: {
      $plist_type: "unknown",
      element: "integer",
      literal: "9007199254740992<!-- split -->3",
      reason: "unsupported-markup",
    },
    note: "1 XML scalar",
  },
];

const writeBinaryInteger = (
  bytes: Buffer,
  placeholder: number,
  value: bigint,
) => {
  const marker = Buffer.alloc(9);
  marker[0] = 0x23;
  marker.writeDoubleBE(placeholder, 1);
  const offset = bytes.indexOf(marker);
  expect(offset).toBeGreaterThan(0);
  expect(bytes.indexOf(marker, offset + marker.length)).toBe(-1);
  bytes[offset] = 0x13;
  bytes.writeBigInt64BE(value, offset + 1);
};

const numericArchive = ({
  literal,
  other,
}: Pick<(typeof scenarios)[number], "literal" | "other">): Buffer => {
  const uid = (value: number) =>
    literal === undefined ? { UID: value } : { CF$UID: value };
  const source = {
    $archiver: "NSKeyedArchiver",
    $version: 100000,
    $top: { root: uid(1) },
    $objects: [
      "$null",
      {
        $class: uid(3),
        large: literal === undefined ? 9007199254740992 : "__INTEGER__",
        safe: 42,
        children: [uid(2)],
        ...(other === undefined ? {} : { other: "__OTHER__" }),
      },
      { $class: uid(3), label: "Child" },
      { $classname: "UIView", $classes: ["UIView", "NSObject"] },
    ],
  };
  if (literal === undefined) {
    const bytes = Buffer.from(buildBinary(source));
    writeBinaryInteger(bytes, 9007199254740992, 9007199254740993n);
    return bytes;
  }
  return Buffer.from(
    build(source)
      .replace("<string>__INTEGER__</string>", literal)
      .replace("<string>__OTHER__</string>", other ?? ""),
  );
};

const writeApp = async (bytes: Buffer, plist: string) => {
  const root = await createTestTempDirectory("rea-ib-plist-numbers-");
  const app = join(root, "Numbers.app");
  const resources = await writeInterfaceBuilderBundle(app, "Fixture", plist);
  await writeFile(join(resources, "Main.nib"), bytes);
  return app;
};

const expectNumericMeaning = (
  result: ReturnType<typeof interfaceBuilderAnalysisSchema.parse>,
  bytes: Buffer,
  { large, note }: Pick<(typeof scenarios)[number], "large" | "note">,
) => {
  expect(result.documents).toEqual([
    expect.objectContaining({
      archive_sha256: createHash("sha256").update(bytes).digest("hex"),
      object_count: 2,
    }),
  ]);
  expect(
    result.graph.nodes.find(
      ({ attributes }) => attributes.interface_builder_object_id === "1",
    ),
  ).toMatchObject({
    id: 'ib:"Contents/Resources/Main.nib":object:["1"]',
    attributes: {
      large,
      safe: 42,
      children: [{ archiveUID: 2, className: "UIView" }],
      interface_builder_object_id: "1",
      class_name: "UIView",
    },
  });
  expect(result.graph.nodes).toHaveLength(3);
  expect(result.graph.edges).toContainEqual(
    expect.objectContaining({
      from: 'ib:"Contents/Resources/Main.nib":object:["1"]',
      to: 'ib:"Contents/Resources/Main.nib":object:["2"]',
      relation: "contains",
    }),
  );
  if (note === null)
    expect(result.limitations.join("\n")).not.toContain("integer precision");
  else expect(result.limitations.join("\n")).toContain(note);
  expect(result.graph.truncated).toBe(false);
};

it.each(scenarios)(
  "preserves numeric meaning and graph identity for $name attributes",
  async (scenario) => {
    const bytes = numericArchive(scenario);
    const app = await writeApp(bytes, build({ CFBundleExecutable: "Fixture" }));
    expectNumericMeaning(
      await analyzeInterfaceBuilderBundle({
        bundlePath: app,
        targetSha256: "a".repeat(64),
      }),
      bytes,
      scenario,
    );
  },
);

cliTest(
  "preserves integers behind segmented plist keys through the CLI",
  async ({ cli }) => {
    const bytes = Buffer.from(
      numericArchive({ literal: decimalInteger })
        .toString("utf8")
        .replaceAll("<key>$class</key>", "<key>$cl<![CDATA[ass]]></key>")
        .replaceAll("<key>children</key>", "<key>chil<![CDATA[dren]]></key>")
        .replaceAll("<key>safe</key>", "<key>sa<![CDATA[fe]]></key>"),
    );
    const app = await writeApp(
      bytes,
      "<plist><dict><key>CFBundle<![CDATA[Executable]]></key><string>Fixture</string></dict></plist>",
    );
    const output = await cli.run({
      arguments: ["decode-interface-builder", app, "--json"],
      environment: { REA_LOG_LEVEL: "silent", REA_ANALYSIS_PROVIDER: "auto" },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    expectNumericMeaning(
      interfaceBuilderAnalysisSchema.parse(
        parseEvidence(output.json).normalized_result,
      ),
      bytes,
      { large: exactInteger, note: exactNote },
    );
  },
);

it("preserves distinct binary integers through references and limits", async () => {
  const first = 9007199254740992n;
  const second = first + 1n;
  const referenced = 1152921504606846979n;
  const omitted = referenced + 1n;
  const exact = (value: bigint) => ({
    $plist_type: "integer",
    decimal: value.toString(),
  });
  const [firstMarker, secondMarker, referencedMarker, omittedMarker] = [
    2 ** 54,
    2 ** 55,
    2 ** 56,
    2 ** 57,
  ] as const;
  const uid = (value: number) => ({ UID: value });
  const bytes = Buffer.from(
    buildBinary({
      $archiver: "NSKeyedArchiver",
      $top: { root: uid(1) },
      $objects: [
        "$null",
        {
          $class: uid(3),
          inline: [firstMarker, secondMarker, Number(first)],
          referenced: uid(4),
          authored: uid(5),
          children: [uid(2), uid(4)],
        },
        { $class: uid(3), omitted: omittedMarker },
        { $classname: "UIView", $classes: ["UIView", "NSObject"] },
        referencedMarker,
        exact(referenced),
      ],
    }),
  );
  for (const [placeholder, integer] of [
    [firstMarker, first],
    [secondMarker, second],
    [referencedMarker, referenced],
    [omittedMarker, omitted],
  ] as const)
    writeBinaryInteger(bytes, placeholder, integer);
  const app = await writeApp(bytes, build({ CFBundleExecutable: "Fixture" }));

  const result = await analyzeInterfaceBuilderBundle({
    bundlePath: app,
    targetSha256: "a".repeat(64),
    limits: { max_objects: 2 },
  });

  expect(result.graph.nodes).toHaveLength(2);
  const object = result.graph.nodes.find(
    ({ attributes }) => attributes.interface_builder_object_id === "1",
  );
  expect(object?.attributes).toMatchObject({
    interface_builder_object_id: "1",
    inline: [exact(first), exact(second), Number(first)],
    referenced: exact(referenced),
    authored: { archiveUID: 5, className: null },
    children: [{ archiveUID: 2, className: "UIView" }, exact(referenced)],
  });
  expect(result.limitations).toContainEqual(
    expect.stringContaining("4 unambiguous integer value"),
  );
  expect(result.limitations).not.toContainEqual(
    expect.stringContaining("integer precision loss remains possible"),
  );
  expect(result.graph.truncated).toBe(true);
});
