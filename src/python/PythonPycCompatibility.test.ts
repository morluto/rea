import { expect, it } from "vitest";

import { fixtureArtifact } from "../../tests/fixtures/artifactEvidence.js";
import { pythonPycEqualityGolden } from "../../tests/fixtures/python-pyc-equality/golden.js";
import {
  inspectPythonPycInputSchema,
  pythonPycSchema,
} from "../domain/python/pythonPyc.js";
import {
  marshalCode,
  marshalInt32,
  marshalUnicode,
  pythonPycFixture,
  pythonPycWithCode,
} from "./PythonPyc.fixture.js";
import { parsePythonPyc } from "./PythonPycParser.js";

const input = inspectPythonPycInputSchema.parse({ path: "/artifacts/a.pyc" });

const parse = (bytes: Buffer) =>
  pythonPycSchema.parse(
    parsePythonPyc(bytes, fixtureArtifact(input.path, bytes), input),
  );

it("preserves CPython code-member identity", () => {
  const golden = pythonPycEqualityGolden;
  const report = parse(Buffer.from(golden.pyc_base64, "base64"));
  expect(report.header).toMatchObject({
    python_version: "3.12",
    code_layout: "py311",
  });
  expect(report.code_objects[0]?.consts).toEqual(
    golden.cases.map((sample) => ({
      kind: "frozenset",
      length: sample.members,
    })),
  );
  expect(report.code_objects).toHaveLength(golden.code_objects);
  expect(report.coverage.status).toBe("complete");
});

it.each([0x02, 0x03])(
  "preserves the check-source bit and discloses when it is inactive (flags %i)",
  (flags) => {
    const hashBased = flags === 0x03;
    const report = parse(
      pythonPycFixture("py311", {
        header: {
          flags,
          mtime: 7,
          sourceSize: 11,
          sourceHash: Buffer.from("0102030405060708", "hex"),
        },
      }),
    );
    expect(report.header).toMatchObject({
      flags,
      check_source: true,
      hash_based: hashBased,
      source_hash_hex: hashBased ? "0102030405060708" : null,
      source_mtime: hashBased ? null : 7,
      source_size: hashBased ? null : 11,
    });
    expect(
      report.limitations.some((note) =>
        note.includes("check_source bit is set but applies only to hash-based"),
      ),
    ).toBe(!hashBased);
  },
);

it("retains distinct Python 3.13 code objects after STORE_SLICE", () => {
  const pyc = Buffer.from(
    "8w0NCgAAAAAAAAAAAAAAAOMAAAAAAAAAAAAAAAABAAAAAAAAAPMEAAAAlQBnACkCTj4CAAAA4wIAAAAAAAAAAAAAAAQAAAADAAAA8w4AAACVAFgQUwFTAiYAVQAkACkDTukBAAAA6QIAAACpACkC2gFh2gFicwIAAAAgINoKZml4dHVyZS5wedoBZnIKAAAAAQAAAHMQAAAAgADYDQ6AYYgBgEbYCwyASPMAAAAA4wIAAAAAAAAAAAAAAAQAAAADAAAA8w4AAACVAFgQUwFTAiYAVQEkACkDTnIEAAAAcgUAAAByBgAAACkCcgcAAAByCAAAAHMCAAAAICByCQAAAHIKAAAAcgoAAAABAAAAcxAAAACAANgNDoBhiAGARtgLDIBIcgsAAAByBgAAAHIGAAAAcgsAAAByCQAAANoIPG1vZHVsZT5yDgAAAAEAAABzCAAAAPADAQEB2AAEcgsAAAA=",
    "base64",
  );
  const report = parse(pyc);
  expect(report.code_objects).toHaveLength(3);
  expect(report.code_objects[0]).toMatchObject({
    consts: [{ kind: "none" }, { kind: "frozenset", length: 2 }],
    nested_code: [1, 2],
  });
});

it.each([
  {
    version: "3.14.4",
    pythonVersion: "3.14",
    magic: 3627,
    moduleConsts: [
      { kind: "code", name: "f", firstlineno: 1 },
      { kind: "none" },
      { kind: "frozenset", length: 2 },
    ],
    encoded:
      "Kw4NCgAAAAAAAAAAHwAAAOMAAAAAAAAAAAAAAAABAAAAAAAAAPMMAAAAgABSABcAdABSASMAKQNjAQAAAAAAAAAAAAAAAgAAAAMAAADzFAAAAIAAVgBSACwaAAAAAAAAAAAAACMAKQE66QEAAADpCgAAAOkCAAAAqQApAdoBYXMBAAAAJtoKZml4dHVyZS5wedoBZnIJAAAAAQAAAHMMAAAAgADYCwyIVo050AQU8wAAAABOPgIAAADjAgAAAAAAAAAAAAAAAgAAAAMAAADzHgAAAIAAVgBQAAAAAAAAAAAAAAAAAAAAAAAAAFYAMwIjAKkBTqkB2gF4qQJyBwAAANoBYnMCAAAAJiZyCAAAANoIPGxhbWJkYT5yEgAAAAEAAABzDAAAAIAAsAG3A7EDsFGpeHIKAAAA4wIAAAAAAAAAAAAAAAIAAAADAAAA8x4AAACAAFYAUAAAAAAAAAAAAAAAAAAAAAAAAABWATMCIwByDQAAAHIOAAAAchAAAABzAgAAACYmcggAAAByEgAAAHISAAAAAQAAAHMMAAAAgACQcZdzkXOYQZFocgoAAAApAXIJAAAAcgYAAAByCgAAAHIIAAAA2gg8bW9kdWxlPnIVAAAAAQAAAHMKAAAA8AMBAQH0AgEBFXIKAAAA",
  },
  {
    version: "3.15.0b3",
    pythonVersion: "3.15",
    magic: 3666,
    moduleConsts: [
      { kind: "code", name: "f", firstlineno: 1 },
      { kind: "frozenset", length: 2 },
    ],
    encoded:
      "Ug4NCgAAAAAAAAAAHwAAAOMAAAAAAAAAAAAAAAABAAAAAAAAAPMOAAAAgAAAAFEAFQBzAFAHIQApAmMBAAAAAAAAAAAAAAACAAAAAwAAAPMWAAAAgAAAAFUAUQAqGgAAAAAAAAAAAAAhACkBOukBAAAA6QoAAADpAgAAAKkAKQHaAWFzAQAAACbaCmZpeHR1cmUucHnaAWZyCQAAAAEAAABzDAAAAIEA2AsMiFaNOdAEFPMAAAAAPgIAAADjAgAAAAAAAAAAAAAAAgAAAAMAAADzIAAAAIAAAABVAE8AAAAAAAAAAAAAAAAAAAAAAAAAVQAxAiEAKQFOKQHaAXgpAnIHAAAA2gFicwIAAAAmJnIIAAAA2gg8bGFtYmRhPnIPAAAAAQAAAHMMAAAAgQCIYY9jiWOQMYlYcgoAAADjAgAAAAAAAAAAAAAAAgAAAAMAAADzIAAAAIAAAABVAE8AAAAAAAAAAAAAAAAAAAAAAAAAVQExAiEAKQFOKQFyDQAAACkCcgcAAAByDgAAAHMCAAAAJiZyCAAAAHIPAAAAcg8AAAABAAAAcwwAAACBAIhhj2OJY5AxiVhyCgAAACkBcgkAAAByBgAAAHIKAAAAcggAAADaCDxtb2R1bGU+chIAAAABAAAAcwoAAADxAwEBAfQCAQEVcgoAAAA=",
  },
])(
  "reads CPython $version output with a slice constant and distinct lambdas",
  ({ pythonVersion, magic, moduleConsts, encoded }) => {
    const pyc = Buffer.from(encoded, "base64");
    const report = parse(pyc);
    expect(report.header).toMatchObject({
      magic,
      python_version: pythonVersion,
      code_layout: "py311",
    });
    expect(report.code_objects).toHaveLength(4);
    expect(report.code_objects[0]).toMatchObject({
      consts: moduleConsts,
      nested_code: [1, 2, 3],
    });
    expect(report.code_objects[1]).toMatchObject({
      name: "f",
      consts: [{ kind: "slice" }],
    });
    expect(report.code_objects[2]?.name).toBe("<lambda>");
    expect(report.code_objects[3]?.name).toBe("<lambda>");
  },
);

it("reads a CPython 3.15 magic 3666 stdlib pyc", () => {
  const pyc = Buffer.from(
    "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",
    "base64",
  );
  const report = parse(pyc);
  expect(report.header).toMatchObject({
    magic: 3666,
    python_version: "3.15",
    code_layout: "py311",
    flags: 0,
    hash_based: false,
  });
  expect(
    report.code_objects.map((code) => [
      code.qualname,
      code.firstlineno,
      code.bytecode.sha256,
    ]),
  ).toEqual([
    [
      "<module>",
      1,
      "dec009b8d182273295bb1af2572eaf510c5a2c9b79c9ed5b5867acd3ab3f3532",
    ],
    [
      "decode",
      15,
      "fe1a50cda8d8510aee7c6c8a4300c4fb151a360ba9e830b7ac9bd797d4b522f6",
    ],
    [
      "IncrementalEncoder",
      18,
      "32afcda5f0c08dccd01a0e42c4a2b5575247c8ed5723bc704db2dd995511c73b",
    ],
    [
      "IncrementalEncoder.encode",
      19,
      "df5053d342e0600648ddbd48ec64a5f1c4336c6956cde360b8799c61da5d93fe",
    ],
    [
      "IncrementalDecoder",
      22,
      "2d2cf7a62ece3c133ac82e9d59fee2ecfd21eb1a79c31b7d4a6e64a30fc2072d",
    ],
    [
      "StreamWriter",
      25,
      "b77dff0cd7cf304af6ae747b34e03499353b914282cb7d782ec4d8e24e442c67",
    ],
    [
      "StreamReader",
      28,
      "0b21e2f77e98d3f01c2698ed2b9cff5778331afb1a8bdc12b3eb80c389d36861",
    ],
    [
      "getregentry",
      33,
      "98cecbb09af6594440e3caab695700c9ca4d5a1355a3e8a83e2172dd8a9fc6a5",
    ],
  ]);
});

it("matches CPython reference slots for singleton and reference tags", () => {
  const cases = [
    {
      name: "flagged-none",
      consts: "2903cefa01787200000000",
      expected: [
        { kind: "none" },
        { kind: "str", value: "x" },
        { kind: "str", value: "x" },
      ],
    },
    {
      name: "flagged-ref",
      consts: "2904fa0161f200000000fa01627201000000",
      expected: [
        { kind: "str", value: "a" },
        { kind: "str", value: "a" },
        { kind: "str", value: "b" },
        { kind: "str", value: "b" },
      ],
    },
  ];
  for (const testCase of cases) {
    const report = parse(
      pythonPycWithCode(3531, "py311", {
        constsObject: Buffer.from(testCase.consts, "hex"),
      }),
    );
    expect(report.code_objects[0]?.consts).toMatchObject(testCase.expected);
  }
});

it("uses constructor-normalized legacy flags for code keys and preserves raw flags", () => {
  const cases = [
    {
      name: "py37-empty-tables",
      magic: 3394,
      layout: "py37" as const,
      freevars: [],
      cellvars: [],
      lengths: [1, 1],
    },
    {
      name: "py310-nonempty-tables",
      magic: 3439,
      layout: "py38" as const,
      freevars: ["capture"],
      cellvars: [],
      lengths: [1, 1],
    },
    {
      name: "py311-raw-flags",
      magic: 3531,
      layout: "py311" as const,
      freevars: [],
      cellvars: [],
      lengths: [2, 2],
    },
  ];
  for (const testCase of cases) {
    const code = (flags: number) =>
      marshalCode(testCase.layout, {
        name: "f",
        filename: "fixture.py",
        firstlineno: 1,
        flags,
        freevars: testCase.freevars,
        cellvars: testCase.cellvars,
      });
    const first = code(0);
    const second = code(0x40);
    const frozenSet = Buffer.concat([
      Buffer.from([0x3e]),
      Buffer.from([2, 0, 0, 0]),
      first,
      second,
    ]);
    const dict = Buffer.concat([
      Buffer.from([0x7b]),
      first,
      Buffer.from([0x4e]),
      second,
      Buffer.from([0x54, 0x30]),
    ]);
    const report = parse(
      pythonPycWithCode(testCase.magic, testCase.layout, {
        consts: [frozenSet, dict],
      }),
    );
    expect(
      report.code_objects[0]?.consts.map((value) =>
        value.kind === "frozenset" || value.kind === "dict"
          ? value.length
          : null,
      ),
    ).toEqual(testCase.lengths);
    expect(
      report.code_objects
        .filter((object) => object.name === "f")
        .map((object) => object.flags),
    ).toContain(0);

    const raw = parse(
      pythonPycWithCode(testCase.magic, testCase.layout, {
        name: "f",
        flags: 0x40,
        freevars: testCase.freevars,
        cellvars: testCase.cellvars,
      }),
    );
    expect(raw.code_objects[0]?.flags).toBe(0x40);
  }
});

it.each([
  { tail: "no bytes", bytes: Buffer.alloc(0), status: "complete" },
  { tail: "one zero byte", bytes: Buffer.from([0]), status: "partial" },
  {
    tail: "a second marshal object",
    bytes: marshalInt32(7),
    status: "partial",
  },
] as const)("keeps pyc code objects followed by $tail", ({ bytes, status }) => {
  const pyc = pythonPycWithCode(3531, "py311");
  const report = parse(Buffer.concat([pyc, bytes]));
  expect(report.code_objects.map((code) => code.name)).toEqual(["<module>"]);
  expect(report.coverage).toMatchObject({
    status,
    marshal_bytes: pyc.length - 16 + bytes.length,
    trailing_bytes: bytes.length,
  });
  const tail = `${String(bytes.length)} bytes from file offset ${String(pyc.length)} follow the top-level code object and were not decoded. CPython's import loader ignores them.`;
  if (status === "partial") expect(report.limitations).toContain(tail);
  else
    expect(report.limitations.join("\n")).not.toContain(
      "follow the top-level code object",
    );
});

it("preserves whole Unicode scalars in bounded pyc previews", () => {
  const cases = [
    {
      input: "a" + "😀".repeat(40),
      preview: "a" + "😀".repeat(39),
      bytes: 161,
      truncated: true,
    },
    {
      input: "a" + "😀".repeat(40) + "z",
      preview: "a" + "😀".repeat(39),
      bytes: 162,
      truncated: true,
    },
    {
      input: "a" + "😀".repeat(39),
      preview: "a" + "😀".repeat(39),
      bytes: 157,
      truncated: false,
    },
    {
      input: "😀".repeat(40),
      preview: "😀".repeat(40),
      bytes: 160,
      truncated: false,
    },
    {
      input: "z".repeat(81),
      preview: "z".repeat(80),
      bytes: 81,
      truncated: true,
    },
  ];
  const prefix = "a".repeat(79);
  const scalar = Buffer.from(prefix + "𐀀z");
  const separate = Buffer.concat([
    Buffer.from(prefix),
    Buffer.from([0xed, 0xa0, 0x80, 0xed, 0xb0, 0x80]),
    Buffer.from("z"),
  ]);
  const consts = [
    ...cases.map(({ input }) => Buffer.from(input, "utf8")),
    scalar,
    separate,
  ].map(marshalUnicode);
  const bytes = pythonPycWithCode(3531, "py311", { consts });
  const report = parse(bytes);
  expect(report.coverage.status).toBe("complete");
  expect(report.code_objects[0]?.consts).toEqual([
    ...cases.map((entry) => ({
      kind: "str",
      value: entry.preview,
      bytes: entry.bytes,
      truncated: entry.truncated,
    })),
    { kind: "str", value: prefix, bytes: 84, truncated: true },
    { kind: "str", value: prefix + "\ud800", bytes: 86, truncated: true },
  ]);
});
