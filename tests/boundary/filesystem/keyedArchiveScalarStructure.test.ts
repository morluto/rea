import { basename, dirname } from "node:path";
import { build, buildBinary } from "plist";
import { expect, it } from "vitest";

import {
  decodeKeyedArchiveBytes,
  inspectBundleKeyedArchive,
} from "../../../src/artifacts/apple/KeyedArchiveReader.js";
import {
  expectKeyedArchivePrototypeKeys,
  keyedArchivePrototypeKeyFixture,
} from "../../fixtures/keyedArchivePrototypeKeys.js";

it.each([
  { name: "data", value: new Uint8Array([0]) },
  { name: "date", value: new Date(0) },
  { name: "real", value: Number.POSITIVE_INFINITY },
])(
  "rejects a $name scalar used as the top-level root dictionary in either encoding",
  ({ value }) => {
    const archive = {
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $objects: ["$null"],
      $top: value,
    };
    for (const encode of [build, buildBinary]) {
      const bytes = Buffer.from(encode(archive));
      expect(() =>
        decodeKeyedArchiveBytes(bytes, { offset: 0, limit: 10 }),
      ).toThrow("Keyed archive has no $top roots");
    }
  },
);

it("keeps literal wrapper-shaped dictionaries as real root maps", () => {
  const top = { $plist_type: "data", base64: "AA==" };
  const archive = {
    $archiver: "NSKeyedArchiver",
    $version: 100000,
    $objects: ["$null"],
    $top: top,
  };
  for (const encode of [build, buildBinary]) {
    const graph = decodeKeyedArchiveBytes(Buffer.from(encode(archive)), {
      offset: 0,
      limit: 10,
    });
    expect(graph.roots).toEqual(top);
    expect(graph.references).toEqual([]);
  }
});

it("retains an own binary dictionary prototype key without changing the decoded prototype", () => {
  const object = Object.fromEntries([
    ["__proto__", { inherited: "not an own fact" }],
    ["payload", "retained"],
  ]);
  const graph = decodeKeyedArchiveBytes(
    Buffer.from(
      buildBinary({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $objects: ["$null", object],
        $top: { root: { UID: 1 } },
      }),
    ),
    { offset: 0, limit: 10 },
  );
  expect(graph.objects[1]).toMatchObject({
    kind: "dictionary",
    value: { payload: "retained" },
  });
  const value = graph.objects[1]?.value;
  expect(value).toEqual(object);
  if (value === null || typeof value !== "object")
    throw new Error("Expected a decoded dictionary");
  expect(Object.hasOwn(value, "__proto__")).toBe(true);
  expect(Object.hasOwn(value, "inherited")).toBe(false);
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  expect(graph.limitations).not.toContainEqual(
    expect.stringContaining("__proto__"),
  );
});

it("decodes formatted XML prototype keys as own keys", async () => {
  const { path, digest } = await keyedArchivePrototypeKeyFixture();
  expectKeyedArchivePrototypeKeys(
    await inspectBundleKeyedArchive({
      bundlePath: dirname(path),
      targetSha256: digest,
      parameters: { path: basename(path) },
    }),
    digest,
  );
});

it("names each object's kind and whether its class is recorded", () => {
  const graph = decodeKeyedArchiveBytes(
    Buffer.from(
      buildBinary({
        $archiver: "NSKeyedArchiver",
        $version: 100000,
        $top: { root: { UID: 2 } },
        $objects: [
          "$null",
          [{ UID: 2 }],
          { $class: { UID: 4 }, payload: { UID: 1 } },
          { $class: { UID: 9 } },
          { $classname: "Holder", $classes: ["Holder", "NSObject"] },
        ],
      }),
    ),
    { offset: 0, limit: 10 },
  );
  expect(
    graph.objects.map(({ kind, status, class_id, class_name }) => [
      kind,
      status,
      class_id,
      class_name,
    ]),
  ).toEqual([
    ["nil", "nil", null, null],
    ["array", "observed", null, null],
    ["archived-object", "unknown-class", 4, "Holder"],
    ["archived-object", "unresolved-class", 9, null],
    ["class-descriptor", "observed", null, null],
  ]);
  expect(graph.references).toContainEqual(
    expect.objectContaining({
      source: 2,
      path: ["payload"],
      target: 1,
      status: "resolved",
    }),
  );
});
