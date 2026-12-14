import { expect, it } from "vitest";

import {
  parsePythonWheelEntryPoints,
  parsePythonWheelHeaders,
  parsePythonWheelRecord,
  pythonWheelHeaderValue,
  pythonWheelHeaderValues,
} from "./wheelMetadataText.js";

it("reads header fields up to the description body and folds continuations", () => {
  const { fields, unparsedLines } = parsePythonWheelHeaders(
    [
      "Metadata-Version: 2.1",
      "NAME:demo",
      "Summary: first",
      "\tsecond line",
      "Requires-Dist: a",
      "Requires-Dist:",
      "Requires-Dist: b ; extra == 'x'",
      "",
      "Name: from-the-description-body",
    ].join("\r\n"),
  );
  const repeated: string[] = [];
  expect(unparsedLines).toBe(0);
  expect(pythonWheelHeaderValue(fields, "name", repeated)).toBe("demo");
  expect(pythonWheelHeaderValue(fields, "summary", repeated)).toBe(
    "first\nsecond line",
  );
  expect(pythonWheelHeaderValue(fields, "version", repeated)).toBeNull();
  expect(pythonWheelHeaderValues(fields, "requires-dist")).toEqual([
    "a",
    "b ; extra == 'x'",
  ]);
  expect(repeated).toEqual([]);
});

it("leaves a repeated single-use field unread and names it", () => {
  const { fields } = parsePythonWheelHeaders("Name: one\nName: two\n");
  const repeated: string[] = [];
  expect(pythonWheelHeaderValue(fields, "name", repeated)).toBeNull();
  expect(repeated).toEqual(["name"]);
});

it("counts lines that are neither a field nor a continuation", () => {
  const { fields, unparsedLines } = parsePythonWheelHeaders(
    " orphan continuation\nno colon here\nBad Name: x\nTag: py3-none-any\n",
  );
  expect(unparsedLines).toBe(3);
  expect(pythonWheelHeaderValues(fields, "tag")).toEqual(["py3-none-any"]);
});

it("reads entry point groups as declared text", () => {
  expect(
    parsePythonWheelEntryPoints(
      [
        "# comment",
        "; comment",
        "orphan = before.any:group",
        "[console_scripts]",
        "demo = demo.cli:main",
        "spaced name=demo.cli:other [extra]",
        "no equals sign",
        "[]",
        "ignored = after.empty:group",
        "[ demo.plugins ]",
        "empty =",
      ].join("\n"),
    ),
  ).toEqual({
    entries: [
      { group: "console_scripts", name: "demo", value: "demo.cli:main" },
      {
        group: "console_scripts",
        name: "spaced name",
        value: "demo.cli:other [extra]",
      },
      { group: "demo.plugins", name: "empty", value: "" },
    ],
    unparsedLines: 4,
  });
});

it("reads RECORD rows with quoted paths, empty hashes and padded digests", () => {
  expect(
    parsePythonWheelRecord(
      [
        "demo/__init__.py,sha256=AAAA,12",
        '"demo/a,b ""c"".py",SHA256=BBBB==,3',
        "demo-1.0.dist-info/RECORD,,",
        "",
        "demo/unsized.py,sha256=CCCC,",
        "demo/odd-size.py,sha256=DDDD,-1",
      ].join("\r\n"),
    ),
  ).toEqual({
    rows: [
      {
        path: "demo/__init__.py",
        algorithm: "sha256",
        digest: "AAAA",
        size: 12,
      },
      {
        path: 'demo/a,b "c".py',
        algorithm: "sha256",
        digest: "BBBB",
        size: 3,
      },
      {
        path: "demo-1.0.dist-info/RECORD",
        algorithm: null,
        digest: null,
        size: null,
      },
      {
        path: "demo/unsized.py",
        algorithm: "sha256",
        digest: "CCCC",
        size: null,
      },
      {
        path: "demo/odd-size.py",
        algorithm: "sha256",
        digest: "DDDD",
        size: null,
      },
    ],
    malformedRows: 0,
  });
});

it.each([
  ["too few fields", "demo/a.py,sha256=AAAA"],
  ["too many fields", "demo/a.py,sha256=AAAA,1,extra"],
  ["an empty path", ",sha256=AAAA,1"],
  ["a hash without an algorithm", "demo/a.py,=AAAA,1"],
  ["a hash without a digest", "demo/a.py,sha256=,1"],
  ["a hash without a separator", "demo/a.py,AAAA,1"],
])("omits and counts a RECORD row with %s", (_label, row) => {
  expect(parsePythonWheelRecord(`${row}\n`)).toEqual({
    rows: [],
    malformedRows: 1,
  });
});
