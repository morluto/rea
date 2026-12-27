import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build } from "plist";
import { expect, it } from "vitest";

import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { inspectBundleKeyedArchive } from "../../../src/artifacts/apple/KeyedArchiveReader.js";
import type { OpenStepPropertyListCode } from "../../../src/domain/propertyListOpenStep.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { inspectKeyedArchiveBytes } from "../../fixtures/keyedArchiveInspection.js";
import { deeplyNestedXmlPlist } from "../../fixtures/keyedArchiveXmlNesting.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../../../src/domain/xmlDocument.js";

const syntaxLegalDepth = XML_ELEMENT_DEPTH_LIMIT - 2;

it.each([
  ["129 dictionaries", deeplyNestedXmlPlist(129)],
  ["dictionaries at the syntax limit", deeplyNestedXmlPlist(syntaxLegalDepth)],
  [
    "quoted attributes",
    deeplyNestedXmlPlist(syntaxLegalDepth).replaceAll(
      "<dict>",
      '<dict note="/>">',
    ),
  ],
  [
    "plist wrappers",
    "<plist>".repeat(XML_ELEMENT_DEPTH_LIMIT - 1) +
      "<string>x</string>" +
      "</plist>".repeat(XML_ELEMENT_DEPTH_LIMIT - 1),
  ],
])(
  "reports deeply nested XML %s as the keyed archive decode limit",
  async (_name, xml) => {
    const root = await createTestTempDirectory("rea-keyed-depth-");
    await writeFile(join(root, "Deep.plist"), xml);
    const rejected = await inspectBundleKeyedArchive({
      bundlePath: root,
      targetSha256: "a".repeat(64),
      parameters: { path: "Deep.plist" },
      platform: "linux",
    }).catch((cause: unknown) => cause);
    expect(rejected).toMatchObject({
      reason: "limit",
      parserLimit: { name: "plist-nesting-depth", maximum: 128 },
      message: expect.stringMatching(
        /keyed archive.*128 nesting levels.*no runtime override/iu,
      ),
    });
  },
);

it.each([
  ["{key @", "expected_equals", 5],
  ["(x ", "expected_separator", 3],
] as const)(
  "reports OpenStep %s before a deep suffix as %s at %s",
  async (prefix, code: OpenStepPropertyListCode, position) => {
    const root = await createTestTempDirectory("rea-keyed-openstep-malformed-");
    await writeFile(join(root, "Malformed.plist"), prefix + "(".repeat(130));
    const rejected = await inspectBundleKeyedArchive({
      bundlePath: root,
      targetSha256: "a".repeat(64),
      parameters: { path: "Malformed.plist" },
      platform: "linux",
    }).catch((cause: unknown) => cause);
    expect(rejected).toBeInstanceOf(ArtifactReaderFailure);
    expect(rejected).toMatchObject({
      reason: "malformed",
      cause: {
        name: "OpenStepPropertyListError",
        code,
        position,
      },
    });
  },
);

it("retains the limit classification for syntactically valid deep OpenStep values", async () => {
  const root = await createTestTempDirectory("rea-keyed-openstep-limit-");
  await writeFile(
    join(root, "Deep.plist"),
    "(".repeat(129) + "x" + ")".repeat(129),
  );
  const rejected = await inspectBundleKeyedArchive({
    bundlePath: root,
    targetSha256: "a".repeat(64),
    parameters: { path: "Deep.plist" },
    platform: "linux",
  }).catch((cause: unknown) => cause);
  expect(rejected).toMatchObject({
    reason: "limit",
    message: expect.stringMatching(
      /keyed archive.*128 nesting levels.*no runtime override/iu,
    ),
  });
});

it.each([
  ["array sibling", (deep: string) => `((x),${deep})`],
  ["compound dictionary key", (deep: string) => `{(key)=${deep};}`],
] as const)(
  "retains the named OpenStep depth limit after a completed %s",
  async (_name, document) => {
    const root = await createTestTempDirectory(
      "rea-keyed-openstep-sibling-depth-",
    );
    const deep = "(".repeat(30000) + "x" + ")".repeat(30000);
    await writeFile(join(root, "Deep.plist"), document(deep));
    const rejected = await inspectBundleKeyedArchive({
      bundlePath: root,
      targetSha256: "a".repeat(64),
      parameters: { path: "Deep.plist" },
      platform: "linux",
    }).catch((cause: unknown) => cause);
    expect(rejected).toMatchObject({
      reason: "limit",
      message: expect.stringMatching(
        /keyed archive.*128 nesting levels.*no runtime override/iu,
      ),
    });
  },
);

it("decodes a shallow archive with opaque DOCTYPE markup", async () => {
  const archive = build({
    $archiver: "NSKeyedArchiver",
    $version: 100000,
    $objects: ["$null", "leaf"],
    $top: { root: { UID: 1 } },
  }).replace(
    /<!DOCTYPE[^>]*>/u,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "${"<dict>".repeat(130)}">`,
  );
  expect(await inspectKeyedArchiveBytes(Buffer.from(archive))).toMatchObject({
    archive_format: "xml-plist",
    objects: expect.arrayContaining([
      expect.objectContaining({ value: "leaf" }),
    ]),
  });
});
