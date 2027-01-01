import { expect, it } from "vitest";

import {
  parsePythonWheelEntryPoints,
  parsePythonWheelHeaders,
  PYTHON_WHEEL_RECORD_CHECKPOINT,
  pythonWheelRecordSteps,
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
  const missing: string[] = [];
  expect(unparsedLines).toBe(0);
  expect(pythonWheelHeaderValue(fields, "name", repeated, missing)).toBe(
    "demo",
  );
  expect(pythonWheelHeaderValue(fields, "summary", repeated)).toBe(
    "first\nsecond line",
  );
  expect(
    pythonWheelHeaderValue(fields, "version", repeated, missing),
  ).toBeNull();
  expect(pythonWheelHeaderValue(fields, "license", repeated)).toBeNull();
  expect(missing).toEqual(["version"]);
  expect(pythonWheelHeaderValues(fields, "requires-dist")).toEqual([
    "a",
    "b ; extra == 'x'",
  ]);
  expect(repeated).toEqual([]);
});

it("keeps the whitespace on both sides of a folded license path", () => {
  const { fields } = parsePythonWheelHeaders(
    "License-File: vendor/first \n second\n\tcopy.txt\n\nLicense-File: ignored",
  );
  expect(pythonWheelHeaderValues(fields, "license-file")).toEqual([
    "vendor/first  second\tcopy.txt",
  ]);
});

it("preserves edge whitespace in a license path after removing the header separator", () => {
  const path = "\u00a0vendor/COPYING \u00a0";
  const { fields } = parsePythonWheelHeaders(`License-File:\t ${path}\r\n`);
  expect(pythonWheelHeaderValues(fields, "license-file")).toEqual([path]);
});

it("removes a folded separator before the first license path character", () => {
  const { fields } = parsePythonWheelHeaders(
    "License-File: \r\n\tvendor/COPYING \r\nLicense-File:\n \t\n\n",
  );
  expect(pythonWheelHeaderValues(fields, "license-file")).toEqual([
    "vendor/COPYING ",
  ]);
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
        "Demo = demo.cli:other",
        "spaced name=demo.cli:other [extra]",
        "no equals sign",
        "[]",
        "ignored = after.empty:group",
        "[ demo.plugins ]",
        "demo = demo.plugins:main",
        "empty =",
      ].join("\n"),
    ),
  ).toEqual({
    entries: [
      { group: "console_scripts", name: "demo", value: "demo.cli:main" },
      { group: "console_scripts", name: "Demo", value: "demo.cli:other" },
      {
        group: "console_scripts",
        name: "spaced name",
        value: "demo.cli:other [extra]",
      },
      { group: "demo.plugins", name: "demo", value: "demo.plugins:main" },
      { group: "demo.plugins", name: "empty", value: "" },
    ],
    duplicates: undefined,
    sharedScripts: undefined,
    unparsedLines: 4,
  });
});

it("indexes repeats among parsed entries and counts them across groups", () => {
  const result = parsePythonWheelEntryPoints(
    "[a]\nx = a:one\ninvalid\n[b]\ny = b:other\nx = b:one\nx = b:two\n[a]\nx = a:one\n",
  );
  expect(result.unparsedLines).toBe(1);
  expect(result.duplicates).toEqual({ count: 2, firstIndex: 3 });
});

it("counts distinct shared script names separately from repeats within a group", () => {
  const result = parsePythonWheelEntryPoints(
    [
      "[console_scripts]",
      "run = a:run",
      "view = a:view",
      "[demo.plugins]",
      "run = plugin:run",
      "[gui_scripts]",
      "Run = b:run",
      "view = b:view",
      "view = c:view",
      "[console_scripts]",
      "view = d:view",
      "[gui_scripts]",
      "run = b:run",
    ].join("\n"),
  );
  expect(result.duplicates).toEqual({ count: 2, firstIndex: 5 });
  expect(result.sharedScripts).toEqual({ count: 2, firstIndex: 4 });
});

const readRecord = (text: string) => {
  const rows = [...pythonWheelRecordSteps(text)].filter(
    (row) => row !== PYTHON_WHEEL_RECORD_CHECKPOINT,
  );
  return {
    rows: rows.filter((row) => row !== undefined),
    malformedRows: rows.filter((row) => row === undefined).length,
  };
};

it("reads RECORD rows with quoted paths, empty hashes and padded digests", () => {
  expect(
    readRecord(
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
  ['demo/a"b".py,sha256=AAAA,1', 'demo/a"b".py'],
  ['"demo/a,b ""c"".py",sha256=AAAA,1', 'demo/a,b "c".py'],
  ['"ab"c,sha256=AAAA,1', "abc"],
  ['"q"x"y",sha256=AAAA,1', 'qx"y"'],
  ["a b,sha256=AAAA,1", "a b"],
])("reads the path of %s as Python's csv.reader does", (row, path) => {
  expect(readRecord(`${row}\n`)).toMatchObject({
    rows: [{ path }],
    malformedRows: 0,
  });
});

it.each([
  ["too few fields", "demo/a.py,sha256=AAAA"],
  ["too many fields", "demo/a.py,sha256=AAAA,1,extra"],
  ["very many fields", `demo/a.py${",".repeat(100_000)}`],
  ["an empty path", ",sha256=AAAA,1"],
  ["a hash without an algorithm", "demo/a.py,=AAAA,1"],
  ["a hash without a digest", "demo/a.py,sha256=,1"],
  ["a hash without a separator", "demo/a.py,AAAA,1"],
])("omits and counts a RECORD row with %s", (_label, row) => {
  expect(readRecord(`${row}\n`)).toEqual({ rows: [], malformedRows: 1 });
});

it("yields within a long quoted RECORD field without dropping the following row", () => {
  const path = `demo/${"a".repeat(12_000)},name.py`;
  const steps = pythonWheelRecordSteps(`"${path}",,\r\ndemo/b.py,,\r\n`);
  expect(steps.next().value).toBe(PYTHON_WHEEL_RECORD_CHECKPOINT);
  expect(
    [...steps].filter((row) => row !== PYTHON_WHEEL_RECORD_CHECKPOINT),
  ).toEqual([
    { path, algorithm: null, digest: null, size: null },
    { path: "demo/b.py", algorithm: null, digest: null, size: null },
  ]);
});

it("yields rows one at a time, so a caller can stop before the rest are built", () => {
  const rows = pythonWheelRecordSteps("x,,\n".repeat(1_000_000));
  expect(rows.next().value).toMatchObject({ path: "x" });
  expect(rows.next().done).toBe(false);
});
