import { describe, expect, it } from "vitest";
import { MAX_PLIST_DEPTH } from "./plistValue.js";
import {
  keyedArchiveInputSchema,
  projectKeyedArchive,
} from "./keyedArchive.js";
import { UnknownPlistScalar } from "./unknownPlistScalar.js";

const deepValue = (depth: number): unknown => {
  let value: unknown = 1;
  for (let index = 0; index < depth; index += 1) value = { nested: value };
  return value;
};

it("preserves an own root named __proto__ through selection and UID edge projection", () => {
  const input = {
    $archiver: "NSKeyedArchiver",
    $objects: ["$null", { ["__proto__"]: { CF$UID: 0 } }],
    $top: { ["__proto__"]: { CF$UID: 1 }, ordinary: { CF$UID: 1 } },
  };
  const result = projectKeyedArchive(input, {
    root: "__proto__",
    offset: 0,
    limit: 2,
  });
  expect(result.roots).toEqual({ ["__proto__"]: { CF$UID: 1 } });
  expect(result.references).toContainEqual(
    expect.objectContaining({
      source: null,
      path: ["__proto__"],
      target: 1,
      status: "resolved",
    }),
  );
  expect(result.references).toContainEqual(
    expect.objectContaining({
      source: 1,
      path: ["__proto__"],
      target: 0,
      status: "nil",
    }),
  );
});

describe("keyedArchiveInputSchema defaults", () => {
  it("pages objects by default instead of returning the maximum page", () => {
    const input = keyedArchiveInputSchema.parse({});
    expect(input.limit).toBe(256);

    const archive = {
      $archiver: "NSKeyedArchiver",
      $objects: Array.from({ length: 300 }, (_, index) => `value-${index}`),
      $top: { root: { CF$UID: 1 } },
    };
    const result = projectKeyedArchive(archive, {
      offset: input.offset,
      limit: input.limit,
    });
    expect(result.objects).toHaveLength(256);
    expect(result.truncated).toBe(true);
    expect(result.next_offset).toBe(256);
  });
});

describe("projectKeyedArchive input bound", () => {
  it("rejects over-deep decoded input at the plist projection limit", () => {
    expect(() =>
      projectKeyedArchive(deepValue(MAX_PLIST_DEPTH + 1), {
        offset: 0,
        limit: 1,
      }),
    ).toThrow(/128 nesting levels/iu);
  });

  it("refuses a container wider than the per-object budget as its children are queued", () => {
    // Two root references come first. Visiting the array's children before
    // charging them would record a reference for each and exhaust the
    // reference budget; charging them as they are queued refuses the array
    // before any child is visited or given a path.
    const members = Array.from({ length: 200_000 }, () => ({ CF$UID: 0 }));
    expect(() =>
      projectKeyedArchive(
        {
          $archiver: "NSKeyedArchiver",
          $objects: ["$null", members],
          $top: { first: { CF$UID: 1 }, second: { CF$UID: 1 } },
        },
        { offset: 0, limit: 1 },
      ),
    ).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          limit: { name: "keyed-archive-values-per-object", maximum: 200_000 },
        }),
      }),
    );
  });
});

describe("projectKeyedArchive root reference projection", () => {
  it.each(["UID", "CF$UID"])(
    "preserves a sole scalar root named %s as a scalar with or without selection",
    (rootName) => {
      const archive = {
        $archiver: "NSKeyedArchiver",
        $objects: ["$null"],
        $top: { [rootName]: 1 },
      };

      for (const selection of [
        { offset: 0, limit: 1 },
        { root: rootName, offset: 0, limit: 1 },
      ]) {
        const result = projectKeyedArchive(archive, selection);
        expect(result.roots).toEqual({ [rootName]: 1 });
        expect(result.references).toEqual([]);
        expect(result.total_references).toBe(0);
      }
    },
  );

  it("retains real UID references under UID-shaped root names and paths", () => {
    const result = projectKeyedArchive(
      {
        $archiver: "NSKeyedArchiver",
        $objects: ["$null", "target"],
        $top: {
          UID: { CF$UID: 1 },
          CF$UID: { CF$UID: 1 },
        },
      },
      { offset: 0, limit: 2 },
    );

    expect(result.references).toEqual([
      {
        source: null,
        path: ["CF$UID"],
        target: 1,
        raw: { CF$UID: 1 },
        status: "resolved",
      },
      {
        source: null,
        path: ["UID"],
        target: 1,
        raw: { CF$UID: 1 },
        status: "resolved",
      },
    ]);
  });

  it("enforces one traversal budget across root values", () => {
    const values = Array.from({ length: 150_000 }, () => 0);
    expect(() =>
      projectKeyedArchive(
        {
          $archiver: "NSKeyedArchiver",
          $objects: ["$null"],
          $top: { first: values, second: values },
        },
        { offset: 0, limit: 1 },
      ),
    ).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          format: "keyed-archive",
          limit: { name: "keyed-archive-values-per-object", maximum: 200_000 },
        }),
      }),
    );
  });
});

it("keeps generated unknown scalar wrappers scalar and lookalike dictionaries ordinary", () => {
  const result = projectKeyedArchive(
    {
      $archiver: "NSKeyedArchiver",
      $objects: [
        "$null",
        new UnknownPlistScalar(
          "false",
          "false<!-- value -->",
          "unsupported-markup",
        ),
        {
          $plist_type: "unknown",
          element: "false",
          literal: "false<!-- value -->",
          reason: "unsupported-markup",
        },
      ],
      $top: { root: { CF$UID: 1 } },
    },
    { offset: 0, limit: 3 },
  );
  expect(result.unknownScalarCount).toBe(1);
  expect(result.objects[1]).toMatchObject({
    kind: "scalar",
    status: "observed",
    value: {
      $plist_type: "unknown",
      element: "false",
      literal: "false<!-- value -->",
      reason: "unsupported-markup",
    },
  });
  expect(result.objects[2]).toMatchObject({
    kind: "dictionary",
    status: "observed",
    value: { $plist_type: "unknown" },
  });
});
