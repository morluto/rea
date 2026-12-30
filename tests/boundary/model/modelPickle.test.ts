import { sha256 } from "../../support/sha256.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createModelArtifactService } from "../../../src/composition/model.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  modelArtifactSchema,
  pickleSchema,
} from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import {
  PickleWalker,
  PickleWork,
} from "../../../src/domain/pickle/PickleWalker.js";
import {
  MODEL_FORMAT,
  ModelReportBudget,
} from "../../../src/model/ModelFormat.js";
import * as expansion from "../../../src/domain/artifactExpansionBudget.js";
import {
  zstandardWindowFrameFixture,
  zstandardZipFixture,
} from "../../fixtures/zipZstandard.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { ggufFixture } from "../../fixtures/model/model.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  legacyCheckpointFixture,
  op,
  pickle,
  pytorchZipFixture,
  python2StateDictPickle,
  SAMPLE_TENSORS,
  stateDictPickle,
  storedZip,
  tensorRebuild,
} from "../../fixtures/model/pytorch.js";
import { interceptFileHandles } from "../../support/interceptFileHandles.js";

const inspect = async (
  bytes: Buffer,
  options: {
    readonly hash?: "header" | "full";
    readonly max_report_bytes?: number;
    readonly max_pickle_opcodes?: number;
    readonly max_pickle_memo_entries?: number;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-model-pickle-");
  const path = join(root, "content.without-format-extension");
  await writeFile(path, bytes);
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  return {
    path,
    result: await provider.inspect({ path, hash: "header", ...options }),
  };
};

const inspected = async (
  bytes: Buffer,
  options?: Parameters<typeof inspect>[1],
) => {
  const { result } = await inspect(bytes, options);
  if (!result.ok) throw result.error;
  return modelArtifactSchema.parse(result.value);
};

const refusal = async (
  bytes: Buffer,
  options?: Parameters<typeof inspect>[1],
) => {
  const { result } = await inspect(bytes, options);
  if (result.ok) throw new Error("Malformed pickle was admitted");
  return projectAnalysisError(result.error);
};

const SAMPLE_ROWS = [
  {
    name: "encoder.weight",
    type: "float32",
    shape: ["2", "3"],
    data_offset: 0,
    byte_length: 24,
    parameter_count: "6",
    storage_validation: "consistent",
    json_pointer: "/encoder.weight",
  },
  {
    name: "encoder.bias",
    type: "float16",
    shape: ["3"],
    data_offset: 2,
    byte_length: 6,
    parameter_count: "3",
    storage_validation: "consistent",
    json_pointer: "/encoder.bias",
  },
];

it.each(["legacy", "pickle", "zip"] as const)(
  "preserves Python 2 OrderedDict tensor names in a %s artifact",
  async (format) => {
    const dataPickle = python2StateDictPickle(SAMPLE_TENSORS);
    const bytes =
      format === "legacy"
        ? legacyCheckpointFixture({ dataPickle }).bytes
        : format === "zip"
          ? pytorchZipFixture({ dataPickle })
          : dataPickle;
    const report = await inspected(bytes);
    expect(report.format).toBe(
      format === "pickle" ? "pickle" : `pytorch-${format}`,
    );
    expect(report.tensors).toMatchObject(
      SAMPLE_ROWS.map((row) => ({
        ...row,
        storage_validation: format === "pickle" ? "unknown" : "consistent",
      })),
    );
    expect(report.tensors).toHaveLength(2);
  },
);

const pairList = (...pairs: Buffer[]) =>
  pickle(op.emptyList, op.mark, ...pairs, op.appends);
const tensorPair = (key: Buffer, tensor = SAMPLE_TENSORS[0]!) =>
  pairList(key, tensorRebuild(tensor));
const orderedPairs = (...pairs: Buffer[]) =>
  pickle(
    op.proto(2),
    op.global("collections", "OrderedDict"),
    pairList(...pairs),
    op.tuple1,
    op.reduce,
  );

it("keeps the last Python 2 constructor pair for a repeated key", async () => {
  const report = await inspected(
    pickle(
      orderedPairs(
        tensorPair(op.unicode("w")),
        tensorPair(op.unicode("w"), SAMPLE_TENSORS[1]!),
      ),
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "w", json_pointer: "/w", type: "float16", parameter_count: "3" },
  ]);
  expect(report.tensors).toHaveLength(1);
});

it("applies later SETITEMS to Python 2 constructor entries and keeps the first equal key", async () => {
  const report = await inspected(
    pickle(
      orderedPairs(tensorPair(op.int(1)), tensorPair(op.unicode("keep"))),
      op.mark,
      op.newTrue,
      tensorRebuild(SAMPLE_TENSORS[1]!),
      op.setitems,
      op.stop,
    ),
  );
  expect(
    [...report.tensors].sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
  ).toMatchObject([
    { name: "1", json_pointer: "/1", type: "float16", parameter_count: "3" },
    {
      name: "keep",
      json_pointer: "/keep",
      type: "float32",
      parameter_count: "6",
    },
  ]);
  expect(report.tensors).toHaveLength(2);
});

it("accepts tuple pairs and preserves escaped string and integer keys", async () => {
  const report = await inspected(
    pickle(
      orderedPairs(
        pickle(
          op.unicode("a/b~c"),
          tensorRebuild(SAMPLE_TENSORS[0]!),
          op.tuple2,
        ),
        tensorPair(op.int(-7), SAMPLE_TENSORS[1]!),
      ),
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "a/b~c", json_pointer: "/a~1b~0c", parameter_count: "6" },
    { name: "-7", json_pointer: "/-7", parameter_count: "3" },
  ]);
});

it("retains constructor-time entries when its argument list is later changed", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.global("collections", "OrderedDict"),
      op.emptyList,
      op.binput(8),
      op.mark,
      tensorPair(op.unicode("before")),
      op.appends,
      op.tuple1,
      op.reduce,
      op.binget(8),
      op.mark,
      tensorPair(op.unicode("after"), SAMPLE_TENSORS[1]!),
      op.appends,
      Buffer.from("0"),
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "before", parameter_count: "6" },
  ]);
  expect(report.tensors).toHaveLength(1);
});

it("does not name tensors through a shared Python 2 OrderedDict", async () => {
  const constructor = orderedPairs(tensorPair(op.unicode("w"))).subarray(2);
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyList,
      op.mark,
      constructor,
      op.binput(8),
      op.binget(8),
      op.appends,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([{ name: "#0", json_pointer: null }]);
});

it("bounds constructor expansion when many OrderedDicts reuse a memoized pair list", async () => {
  const fixture = (copies: number, module = "collections") =>
    pickle(
      op.proto(2),
      op.global(module, "OrderedDict"),
      op.binput(0),
      Buffer.from("0"),
      pairList(
        ...Array.from({ length: 1024 }, (_, index) =>
          pairList(op.int(index), op.none),
        ),
      ),
      op.binput(1),
      Buffer.from("0"),
      op.emptyList,
      op.mark,
      ...Array.from({ length: copies }, () =>
        pickle(op.binget(0), op.binget(1), op.tuple1, op.reduce),
      ),
      op.appends,
      op.stop,
    );
  expect((await inspected(fixture(254))).tensors).toHaveLength(0);
  expect((await inspected(fixture(256, "other"))).tensors).toHaveLength(0);
  const error = await refusal(fixture(256));
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: {
      resource: "memory",
      reported_limits: { max_report_bytes: 32 * 1024 * 1024 },
    },
  });
});

it("does not charge discarded duplicate constructor pairs as retained mappings", async () => {
  const repeated = pickle(
    op.emptyList,
    op.mark,
    Buffer.concat(Array.from({ length: 262145 }, () => op.binget(2))),
    op.appends,
  );
  const report = await inspected(
    pickle(
      op.proto(2),
      op.global("collections", "OrderedDict"),
      tensorPair(op.unicode("w")),
      op.binput(2),
      Buffer.from("0"),
      repeated,
      op.tuple1,
      op.reduce,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([{ name: "w", parameter_count: "6" }]);
  expect(report.tensors).toHaveLength(1);
});

it("reuses a failed constructor shape check without rescanning its pair list", () => {
  const prefix = pickle(
    op.proto(2),
    op.global("collections", "OrderedDict"),
    op.binput(0),
    Buffer.from("0"),
    pairList(pairList(op.unicode("w"), op.none), op.none),
    op.binput(1),
    op.binpersid,
    Buffer.from("0"),
    op.binget(0),
    op.binget(1),
    op.tuple1,
    op.reduce,
    Buffer.from("0"),
  );
  const walker = new PickleWalker(
    { fileOffset: 0, member: null },
    new PickleWork(
      {
        max_pickle_opcodes: 10000,
        max_pickle_memo_entries: 10000,
      },
      MODEL_FORMAT,
      new ModelReportBudget(),
    ),
  );
  expect(walker.feed(prefix, false)).toBe(false);
  const id = walker.persistent[0];
  if (id?.kind !== "persistent" || id.pid.kind !== "list")
    throw new Error("Expected the observed list");
  const pair = id.pid.items[0]!;
  let reads = 0;
  Object.defineProperty(pair, "kind", {
    get: () => {
      reads++;
      return "list";
    },
  });
  const suffix = pickle(
    op.emptyList,
    op.mark,
    ...Array.from({ length: 1000 }, () =>
      pickle(op.binget(0), op.binget(1), op.tuple1, op.reduce),
    ),
    op.appends,
    op.stop,
  );
  expect(walker.feed(pickle(prefix, suffix), true)).toBe(true);
  expect(reads).toBe(0);
});

it.each([
  Buffer.of(0x55, 1, 0xe9),
  Buffer.of(0x54, 1, 0, 0, 0, 0xe9),
  Buffer.from("S'\\xe9'\n"),
])(
  "keeps Python 2 non-ASCII byte keys distinct from Unicode keys (%j)",
  async (key) => {
    const report = await inspected(
      pickle(
        orderedPairs(
          tensorPair(key),
          tensorPair(op.unicode("é"), SAMPLE_TENSORS[1]!),
        ),
        op.stop,
      ),
    );
    expect(report.tensors).toMatchObject([
      { name: "#0", type: "float32", parameter_count: "6" },
      { name: "#1", type: "float16", parameter_count: "3" },
    ]);
    expect(report.tensors).toHaveLength(2);
  },
);

it("still replaces equal Python 2 ASCII byte and Unicode keys", async () => {
  const report = await inspected(
    pickle(
      orderedPairs(
        tensorPair(Buffer.from("U\x01w", "latin1")),
        tensorPair(op.unicode("w"), SAMPLE_TENSORS[1]!),
      ),
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "w", type: "float16", parameter_count: "3" },
  ]);
  expect(report.tensors).toHaveLength(1);
});

it.each([
  op.newTrue,
  pickle(Buffer.of(0x8b, 65, 0, 0, 0), Buffer.alloc(65, 1)),
])(
  "keeps every sibling unnamed when a constructor key has no supported identity (%j)",
  async (key) => {
    const report = await inspected(
      pickle(
        orderedPairs(
          tensorPair(op.unicode("valid")),
          tensorPair(key, SAMPLE_TENSORS[1]!),
        ),
        op.stop,
      ),
    );
    expect(report.tensors).toMatchObject([{ name: "#0" }, { name: "#1" }]);
    expect(report.tensors).toHaveLength(2);
  },
);

it("extends cached constructor facts when its outer list grows", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.global("collections", "OrderedDict"),
      op.binput(0),
      pairList(tensorPair(op.unicode("before"))),
      op.binput(1),
      op.tuple1,
      op.reduce,
      Buffer.from("0"),
      op.binget(1),
      op.mark,
      tensorPair(op.unicode("after"), SAMPLE_TENSORS[1]!),
      op.appends,
      Buffer.from("0"),
      op.binget(0),
      op.binget(1),
      op.tuple1,
      op.reduce,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([{ name: "before" }, { name: "after" }]);
  expect(report.tensors).toHaveLength(2);
});

it.each([true, false])(
  "keeps checked pair facts aligned with APPENDS (grows=%s)",
  async (grows) => {
    const report = await inspected(
      pickle(
        op.proto(2),
        op.global("collections", "OrderedDict"),
        op.binput(0),
        pairList(pickle(tensorPair(op.unicode("w")), op.binput(2))),
        op.binput(1),
        op.tuple1,
        op.reduce,
        Buffer.from("0"),
        op.binget(2),
        op.mark,
        ...(grows ? [op.none] : []),
        op.appends,
        Buffer.from("0"),
        op.binget(0),
        op.binget(1),
        op.tuple1,
        op.reduce,
        op.stop,
      ),
    );
    expect(report.tensors).toMatchObject([
      { name: grows ? "#0" : "w", json_pointer: grows ? null : "/w" },
    ]);
  },
);

it("resumes a constructor shape check after an incomplete pair is filled", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.global("collections", "OrderedDict"),
      op.binput(0),
      pairList(pickle(pairList(op.unicode("w")), op.binput(2))),
      op.binput(1),
      op.tuple1,
      op.reduce,
      Buffer.from("0"),
      op.binget(2),
      op.mark,
      tensorRebuild(SAMPLE_TENSORS[0]!),
      op.appends,
      Buffer.from("0"),
      op.binget(0),
      op.binget(1),
      op.tuple1,
      op.reduce,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([{ name: "w", json_pointer: "/w" }]);
});

it.each([0, 40000])(
  "completes 40000 shared constructor owners with %i pair appends",
  async (appends) => {
    const owner = pickle(
      op.binget(0),
      pairList(op.binget(2)),
      op.tuple1,
      op.reduce,
      Buffer.from("0"),
    );
    const report = await inspected(
      pickle(
        op.proto(2),
        op.global("collections", "OrderedDict"),
        op.binput(0),
        Buffer.from("0"),
        pairList(op.unicode("w"), op.none),
        op.binput(2),
        Buffer.from("0"),
        Buffer.concat(Array.from({ length: 40000 }, () => owner)),
        op.binget(2),
        Buffer.from("Na".repeat(appends), "latin1"),
        Buffer.from("0N."),
      ),
    );
    expect(report.format).toBe("pickle");
    expect(report.tensors).toEqual([]);
    expect(report.pickle?.streams).toMatchObject([
      { opcode_count: 320015 + 2 * appends, trailing_values: 0 },
    ]);
  },
);

it.each([
  [
    "a foreign callable",
    op.global("other", "OrderedDict"),
    pairList(tensorPair(op.unicode("w"))),
    op.tuple1,
    op.reduce,
  ],
  [
    "two constructor arguments",
    op.global("collections", "OrderedDict"),
    pairList(tensorPair(op.unicode("w"))),
    pickle(op.none, op.tuple2),
    op.reduce,
  ],
  [
    "a tuple instead of the pair list",
    op.global("collections", "OrderedDict"),
    pickle(tensorPair(op.unicode("w")), op.tuple1),
    op.tuple1,
    op.reduce,
  ],
  [
    "a non-sequence pair",
    op.global("collections", "OrderedDict"),
    pairList(
      pickle(
        op.emptyDict,
        op.unicode("w"),
        tensorRebuild(SAMPLE_TENSORS[0]!),
        op.setitem,
      ),
    ),
    op.tuple1,
    op.reduce,
  ],
  [
    "a one-item pair",
    op.global("collections", "OrderedDict"),
    pairList(pairList(tensorRebuild(SAMPLE_TENSORS[0]!))),
    op.tuple1,
    op.reduce,
  ],
  [
    "a three-item pair",
    op.global("collections", "OrderedDict"),
    pairList(
      pairList(op.unicode("w"), tensorRebuild(SAMPLE_TENSORS[0]!), op.none),
    ),
    op.tuple1,
    op.reduce,
  ],
  [
    "a boolean constructor key",
    op.global("collections", "OrderedDict"),
    pairList(tensorPair(op.newTrue)),
    op.tuple1,
    op.reduce,
  ],
  [
    "an inexact integer key",
    op.global("collections", "OrderedDict"),
    pairList(
      tensorPair(pickle(Buffer.of(0x8b, 1, 16, 0, 0), Buffer.alloc(4097, 1))),
    ),
    op.tuple1,
    op.reduce,
  ],
  [
    "NEWOBJ instead of REDUCE",
    op.global("collections", "OrderedDict"),
    pairList(tensorPair(op.unicode("w"))),
    op.tuple1,
    Buffer.of(0x81),
  ],
] as const)(
  "keeps unknown tensor names for %s",
  async (_label, callable, pairs, args, reduce) => {
    const report = await inspected(
      pickle(op.proto(2), callable, pairs, args, reduce, op.stop),
    );
    expect(report.tensors).toMatchObject([{ name: "#0", json_pointer: null }]);
    expect(report.tensors).toHaveLength(1);
  },
);

it("reads a PyTorch ZIP checkpoint's records, storages and state-dict tensors without unpickling", async () => {
  const bytes = pytorchZipFixture();
  const header = stateDictPickle(SAMPLE_TENSORS);
  const report = await inspected(bytes);
  expect(report).toMatchObject({
    format: "pytorch-zip",
    version: 3,
    byte_order: "little",
    tensor_data_offset: null,
    artifact: {
      header_length: header.length,
      header_sha256: sha256(header),
      sha256: null,
    },
    totals: { parameter_count: "9", tensor_bytes: 30 },
    coverage: { storage_sizes: "complete", tensor_ranges: "complete" },
    pytorch: {
      layout: "zip",
      archive_prefix: "archive",
      storages: [
        {
          key: "0",
          storage_type: "torch.FloatStorage",
          dtype: "float32",
          element_count: "6",
          byte_length: 24,
          record: "archive/data/0",
          record_bytes: 24,
          validation: "consistent",
        },
        {
          key: "1",
          dtype: "float16",
          byte_length: 8,
          record: "archive/data/1",
          validation: "consistent",
        },
      ],
    },
  });
  expect(report.tensors).toMatchObject(SAMPLE_ROWS);
  expect(report.tensors.every((row) => row.file_offset === null)).toBe(true);
  expect(
    report.pytorch?.records.map(({ name, role, value }) => [name, role, value]),
  ).toEqual([
    ["archive/data.pkl", "data-pickle", null],
    ["archive/byteorder", "byteorder", "little"],
    ["archive/version", "version", "3"],
    ["archive/.data/serialization_id", "serialization-id", "1234567890"],
  ]);
  expect(report.pickle?.streams).toEqual([
    expect.objectContaining({
      role: "data",
      member: "archive/data.pkl",
      file_offset: null,
      protocol: 2,
      persistent_ids: 2,
      trailing_values: 0,
    }),
  ]);
  expect(report.pickle?.callables).toEqual([
    expect.objectContaining({
      name: "collections.OrderedDict",
      allow_listed: true,
      first_offset: 2,
    }),
    expect.objectContaining({
      name: "torch._utils._rebuild_tensor_v2",
      allow_listed: true,
    }),
    expect.objectContaining({ name: "torch.FloatStorage", allow_listed: true }),
    expect.objectContaining({ name: "torch.HalfStorage", allow_listed: true }),
  ]);
  expect(
    report.pickle?.references.filter(({ opcode }) => opcode === "REDUCE"),
  ).toHaveLength(6);
  expect(
    report.pickle?.references.filter(({ opcode }) => opcode === "BUILD"),
  ).toEqual([
    expect.objectContaining({
      name: "collections.OrderedDict",
      allow_listed: true,
    }),
  ]);
  expect(report.limitations).toContain(
    "Storage bytes are ZIP records, so tensor file_offset is null; data_offset is relative to the storage record and source_offset is relative to data.pkl.",
  );

  const full = await inspected(bytes, { hash: "full" });
  expect(full.artifact).toMatchObject({
    sha256: sha256(bytes),
    bytes_read: bytes.length,
    read_scope: "full-file",
  });
});

it("reads a legacy torch.save checkpoint and locates each storage in the file", async () => {
  const { bytes, dataStart } = legacyCheckpointFixture();
  const report = await inspected(bytes);
  expect(report).toMatchObject({
    format: "pytorch-legacy",
    version: 1001,
    byte_order: "little",
    tensor_data_offset: dataStart,
    artifact: { header_length: dataStart },
    pytorch: {
      layout: "legacy",
      storages: [
        { key: "0", file_offset: dataStart + 8, validation: "consistent" },
        {
          key: "1",
          file_offset: dataStart + 8 + 24 + 8,
          validation: "consistent",
        },
      ],
    },
  });
  expect(report.pickle?.streams.map(({ role }) => role)).toEqual([
    "magic",
    "protocol",
    "sys-info",
    "data",
    "storage-keys",
  ]);
  expect(report.tensors).toMatchObject(SAMPLE_ROWS);
  expect(report.tensors.map(({ file_offset }) => file_offset)).toEqual([
    dataStart + 8,
    dataStart + 8 + 24 + 8 + 2,
  ]);
});

it.each([
  ["without tensors", [], "empty legacy storage key list"],
  ["with tensors", SAMPLE_TENSORS, "last legacy storage"],
] as const)(
  "reports a second torch.save appended to a legacy file %s",
  async (_name, tensors, owner) => {
    const { bytes: first } = legacyCheckpointFixture({ tensors });
    const { bytes: second } = legacyCheckpointFixture();
    const alone = await inspected(first);
    expect(alone.tensors).toHaveLength(tensors.length);
    expect(alone.limitations.join()).not.toContain("follow the");

    const report = await inspected(Buffer.concat([first, second]));
    expect(report.tensors).toEqual(alone.tensors);
    expect(report.limitations).toEqual([
      ...alone.limitations,
      `${String(second.length)} byte(s) follow the ${owner} and were not interpreted.`,
    ]);
  },
);

it("does not count bytes after legacy storages it cannot locate", async () => {
  const { bytes } = legacyCheckpointFixture();
  const storage = Buffer.from("FloatStorage");
  const storageOffset = bytes.indexOf(storage);
  expect(storageOffset).toBeGreaterThanOrEqual(0);
  bytes.write("OtherStorage", storageOffset);

  const { limitations } = await inspected(bytes);
  expect(limitations).toContain(
    "Legacy storage 0 has unknown element size; file offsets of it and 1 later storage(s) are unknown.",
  );
  expect(limitations.join()).not.toContain("follow the");
});

it("reads little-endian legacy storage counts when sys_info declares a big-endian host", async () => {
  const { bytes, dataStart } = legacyCheckpointFixture();
  const key = Buffer.from("little_endian");
  const keyOffset = bytes.indexOf(key);
  expect(keyOffset).toBeGreaterThanOrEqual(0);
  const flagOffset = keyOffset + key.length;
  expect(bytes[flagOffset]).toBe(0x88); // NEWTRUE
  bytes[flagOffset] = 0x89; // NEWFALSE

  const report = await inspected(bytes);
  expect(report).toMatchObject({
    byte_order: "big",
    pytorch: {
      storages: [
        { key: "0", file_offset: dataStart + 8, validation: "consistent" },
        {
          key: "1",
          file_offset: dataStart + 8 + 24 + 8,
          validation: "consistent",
        },
      ],
    },
  });
});

const V3_TENSORS = [
  {
    name: "weight",
    storage: "0",
    dtype: "float8_e4m3fn",
    elements: 32,
    shape: [4, 8],
    stride: [8, 1],
  },
  {
    name: "ids",
    storage: "1",
    dtype: "uint16",
    elements: 40,
    offset: 5,
    shape: [2, 3],
    stride: [5, 2],
  },
  { name: "scale", storage: "2", elements: 4, shape: [4], stride: [1] },
];

const V3_ROWS = [
  {
    name: "weight",
    type: "float8_e4m3fn",
    shape: ["4", "8"],
    data_offset: 0,
    byte_length: 32,
    parameter_count: "32",
    storage_validation: "consistent",
  },
  {
    name: "ids",
    type: "uint16",
    shape: ["2", "3"],
    data_offset: 10,
    byte_length: 20,
    parameter_count: "6",
    storage_validation: "consistent",
  },
  {
    name: "scale",
    type: "float32",
    data_offset: 0,
    byte_length: 16,
    storage_validation: "consistent",
  },
];

it("reads tensors torch.save writes through UntypedStorage and _rebuild_tensor_v3", async () => {
  const report = await inspected(
    storedZip([
      ["archive/data.pkl", stateDictPickle(V3_TENSORS)],
      ["archive/data/0", Buffer.alloc(32)],
      ["archive/data/1", Buffer.alloc(40)],
      ["archive/data/2", Buffer.alloc(16)],
      ["archive/version", Buffer.from("3\n")],
    ]),
  );
  expect(report.tensors).toMatchObject(V3_ROWS);
  expect(report).toMatchObject({
    totals: { parameter_count: "42", tensor_bytes: 68 },
    coverage: { storage_sizes: "complete", tensor_ranges: "complete" },
    pytorch: {
      storages: [
        {
          key: "0",
          storage_type: "torch.storage.UntypedStorage",
          dtype: "uint8",
          element_count: "32",
          byte_length: 32,
          validation: "consistent",
        },
        { key: "1", byte_length: 40, validation: "consistent" },
        { key: "2", dtype: "float32", validation: "consistent" },
      ],
    },
  });
  expect(
    report.pickle?.callables.map(({ name, allow_listed }) => [
      name,
      allow_listed,
    ]),
  ).toEqual([
    ["collections.OrderedDict", true],
    ["torch._utils._rebuild_tensor_v3", true],
    ["torch.storage.UntypedStorage", true],
    ["torch.float8_e4m3fn", true],
    ["torch.uint16", true],
    ["torch._utils._rebuild_tensor_v2", true],
    ["torch.FloatStorage", true],
  ]);
  expect(
    report.limitations.some((text) => text.includes("would import or call")),
  ).toBe(false);
});

it("locates legacy UntypedStorage bytes and the storages after them", async () => {
  const { bytes, dataStart } = legacyCheckpointFixture({ tensors: V3_TENSORS });
  const report = await inspected(bytes);
  expect(report.tensors).toMatchObject(V3_ROWS);
  expect(report.tensors.map(({ file_offset }) => file_offset)).toEqual([
    dataStart + 8,
    dataStart + 48 + 10,
    dataStart + 96,
  ]);
  expect(
    report.pytorch?.storages.map(({ file_offset }) => file_offset),
  ).toEqual([dataStart + 8, dataStart + 48, dataStart + 96]);
});

it("refuses a _rebuild_tensor_v3 tensor that extends past its byte storage", async () => {
  const error = await refusal(
    stateDictPickle([
      {
        name: "ids",
        storage: "0",
        dtype: "uint16",
        elements: 8,
        shape: [5],
        stride: [1],
      },
    ]),
  );
  expect(error).toMatchObject({
    details: {
      failure_kind: "malformed",
      reason: "PyTorch tensor ids extends past its 8-byte storage 0",
    },
  });
});

it("leaves a _rebuild_tensor_v3 tensor of an unknown dtype unchecked against its consistent storage", async () => {
  const report = await inspected(
    storedZip([
      [
        "archive/data.pkl",
        stateDictPickle([
          {
            name: "w",
            storage: "0",
            dtype: "float6_e3m2fn",
            elements: 64,
            shape: [4],
            stride: [1],
          },
        ]),
      ],
      ["archive/data/0", Buffer.alloc(64)],
      ["archive/version", Buffer.from("3\n")],
    ]),
  );
  expect(report.tensors).toMatchObject([
    {
      name: "w",
      type: "torch.float6_e3m2fn",
      byte_length: null,
      storage_validation: "unknown",
    },
  ]);
  expect(report.pytorch?.storages).toMatchObject([
    { key: "0", validation: "consistent" },
  ]);
  expect(report.coverage).toMatchObject({
    storage_sizes: "partial",
    tensor_ranges: "partial",
  });
});

const quantizedRebuild = (
  storageType: string,
  elements = 6,
  offset = 0,
  quantizer?: Buffer,
  shape = pickle(op.int(2), op.int(3), op.tuple2),
) => {
  const binfloat = (value: number) => {
    const bytes = Buffer.alloc(9);
    bytes.write("G");
    bytes.writeDoubleBE(value, 1);
    return bytes;
  };
  return pickle(
    op.global("torch._utils", "_rebuild_qtensor"),
    op.mark,
    op.mark,
    op.unicode("storage"),
    op.global("torch", storageType),
    op.unicode("0"),
    op.unicode("cpu"),
    op.int(elements),
    op.tuple,
    op.binpersid,
    op.int(offset),
    shape,
    pickle(op.int(3), op.int(1), op.tuple2),
    quantizer ??
      pickle(
        op.global("torch", "per_tensor_affine"),
        binfloat(0.5),
        op.int(1),
        Buffer.of(0x87),
      ),
    op.newFalse,
    op.global("collections", "OrderedDict"),
    op.emptyTuple,
    op.reduce,
    op.tuple,
    op.reduce,
  );
};

const quantizedPickle = (tensor: Buffer) =>
  pickle(
    op.proto(2),
    op.emptyDict,
    op.unicode("weight"),
    tensor,
    op.setitem,
    op.stop,
  );

it.each([
  ["QInt8Storage", "qint8", 1],
  ["QUInt8Storage", "quint8", 1],
  ["QInt32Storage", "qint32", 4],
] as const)(
  "reads quantized tensor offsets and spans in %s",
  async (storage, type, bytes) => {
    const report = await inspected(
      storedZip([
        ["archive/data.pkl", quantizedPickle(quantizedRebuild(storage, 8, 2))],
        ["archive/data/0", Buffer.alloc(8 * bytes)],
        ["archive/version", Buffer.from("3\n")],
      ]),
    );
    expect(report.tensors).toMatchObject([
      {
        name: "weight",
        json_pointer: "/weight",
        type,
        shape: ["2", "3"],
        data_offset: 2 * bytes,
        byte_length: 6 * bytes,
        parameter_count: "6",
        storage_validation: "consistent",
      },
    ]);
    expect(report.coverage.tensor_ranges).toBe("complete");
  },
);

const perChannelQuantizer = () =>
  pickle(
    op.mark,
    op.global("torch", "per_channel_affine"),
    tensorRebuild({
      name: "scales",
      storage: "1",
      storageType: "DoubleStorage",
      elements: 2,
      shape: [2],
      stride: [1],
    }),
    tensorRebuild({
      name: "zeros",
      storage: "2",
      storageType: "LongStorage",
      elements: 2,
      shape: [2],
      stride: [1],
    }),
    op.int(0),
    op.tuple,
  );

it("keeps scales and zero points inside a per-channel quantized tensor", async () => {
  const report = await inspected(
    quantizedPickle(
      quantizedRebuild("QInt8Storage", 6, 0, perChannelQuantizer()),
    ),
  );
  expect(report.tensors).toMatchObject([
    { type: "float64", json_pointer: null },
    { type: "int64", json_pointer: null },
    { name: "weight", type: "qint8", json_pointer: "/weight" },
  ]);
});

const quantizedParameter = (tensor: Buffer) =>
  pickle(
    op.global("torch._utils", "_rebuild_parameter"),
    op.mark,
    tensor,
    op.newFalse,
    op.none,
    op.tuple,
    op.reduce,
  );

it.each([
  ["direct tensor", (tensor: Buffer) => tensor],
  ["parameter", quantizedParameter],
] as const)(
  "keeps readable quantizer tensors for an unreadable %s",
  async (_, wrap) => {
    const report = await inspected(
      quantizedPickle(
        wrap(
          quantizedRebuild(
            "QInt8Storage",
            6,
            0,
            perChannelQuantizer(),
            op.none,
          ),
        ),
      ),
    );
    expect(report.tensors).toMatchObject([
      { type: "float64", json_pointer: null },
      { type: "int64", json_pointer: null },
    ]);
    expect(report.coverage.tensor_ranges).toBe("partial");
  },
);

it("does not name quantizer tensors through a shared parameters tuple", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      op.unicode("params"),
      perChannelQuantizer(),
      op.binput(9),
      op.unicode("weight"),
      quantizedParameter(quantizedRebuild("QInt8Storage", 6, 0, op.binget(9))),
      op.setitems,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { type: "float64", json_pointer: null },
    { type: "int64", json_pointer: null },
    { name: "weight", type: "qint8", json_pointer: "/weight" },
  ]);
});

it("leaves an incomplete quantizer tuple unread", async () => {
  const params = pickle(op.global("torch", "per_tensor_affine"), op.tuple1);
  const report = await inspected(
    quantizedPickle(quantizedRebuild("QInt8Storage", 6, 0, params)),
  );
  expect(report.tensors).toEqual([]);
  expect(report.coverage.tensor_ranges).toBe("partial");
});

it("refuses a quantized tensor whose slice exceeds storage", async () => {
  const error = await refusal(
    quantizedPickle(quantizedRebuild("QInt32Storage", 6, 1)),
  );
  expect(error).toMatchObject({
    details: {
      failure_kind: "malformed",
      reason: "PyTorch tensor weight extends past its 6-element storage 0",
    },
  });
});

it.each(["QUInt4x2Storage", "QUInt2x4Storage", "FloatStorage"])(
  "leaves %s quantized tensor layout unknown",
  async (storage) => {
    const report = await inspected(quantizedPickle(quantizedRebuild(storage)));
    expect(report.tensors).toEqual([]);
    expect(report.coverage.tensor_ranges).toBe("partial");
    expect(report.limitations).toContainEqual(
      expect.stringContaining("_rebuild_qtensor"),
    );
  },
);

const sparseTensor = () =>
  pickle(
    op.global("torch._utils", "_rebuild_sparse_tensor"),
    op.global("torch.serialization", "_get_layout"),
    op.unicode("torch.sparse_coo"),
    op.tuple1,
    op.reduce,
    op.mark,
    tensorRebuild({
      name: "values",
      storage: "1",
      elements: 2,
      shape: [2],
      stride: [1],
    }),
    op.tuple,
    op.tuple2,
    op.reduce,
  );

it("reports tensors PyTorch rebuilds with functions REA does not read, keeping tensors stored inside them", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      op.unicode("q"),
      quantizedRebuild("QUInt4x2Storage"),
      op.unicode("s"),
      sparseTensor(),
      op.setitems,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "#0", type: "float32", shape: ["2"], byte_length: 8 },
  ]);
  expect(report.coverage).toMatchObject({
    storage_sizes: "partial",
    tensor_ranges: "partial",
  });
  expect(report.limitations).toContain(
    "PyTorch rebuilds 1 tensor(s) with torch._utils._rebuild_qtensor, 1 tensor(s) with torch._utils._rebuild_sparse_tensor; REA does not read these tensors, so they have no tensor rows. Tensors stored inside them have their own rows.",
  );
  expect(
    report.pickle?.callables.filter(({ allow_listed }) => !allow_listed),
  ).toEqual([]);
});

const fromTypeV2 = (
  type: Buffer,
  rebuilder: string,
  args: Buffer,
  state: Buffer,
) =>
  pickle(
    op.global("torch._tensor", "_rebuild_from_type_v2"),
    op.mark,
    op.global("torch._utils", rebuilder),
    type,
    args,
    state,
    op.tuple,
    op.reduce,
  );

const fromTypeV2StateDict = (type: Buffer, rebuilder: string) =>
  pytorchZipFixture({
    dataPickle: pickle(
      op.proto(2),
      op.global("collections", "OrderedDict"),
      op.emptyTuple,
      op.reduce,
      op.mark,
      ...SAMPLE_TENSORS.flatMap((tensor) => [
        op.unicode(tensor.name),
        fromTypeV2(
          type,
          rebuilder,
          tensorRebuild(tensor, { rebuild: Buffer.alloc(0) }).subarray(0, -1),
          pickle(
            op.emptyDict,
            op.unicode("_has_been_cloned"),
            op.newTrue,
            op.setitem,
          ),
        ),
      ]),
      op.setitems,
      op.stop,
    ),
  });

it("reads plain tensors torch.save writes with Python attributes through _rebuild_from_type_v2", async () => {
  const report = await inspected(
    fromTypeV2StateDict(op.global("torch", "Tensor"), "_rebuild_tensor_v2"),
  );
  expect(report.tensors).toMatchObject(SAMPLE_ROWS);
  expect(report).toMatchObject({
    totals: { parameter_count: "9", tensor_bytes: 30 },
    coverage: { storage_sizes: "complete", tensor_ranges: "complete" },
  });
  expect(
    report.limitations.filter((text) => text.includes("_rebuild_from_type_v2")),
  ).toEqual([]);
});

it.each([
  ["_rebuild_tensor_v2", "float32", tensorRebuild(SAMPLE_TENSORS[0]!)],
  ["_rebuild_qtensor", "qint8", quantizedRebuild("QInt8Storage")],
] as const)(
  "keeps tensors stored in the attributes of a %s tensor",
  async (rebuilder, type, rebuild) => {
    const callable = op.global("torch._utils", rebuilder);
    const report = await inspected(
      quantizedPickle(
        fromTypeV2(
          op.global("torch", "Tensor"),
          rebuilder,
          rebuild.subarray(callable.length, -1),
          pickle(
            op.emptyDict,
            op.mark,
            op.unicode("extra"),
            tensorRebuild({
              name: "extra",
              storage: "2",
              elements: 3,
              shape: [3],
              stride: [1],
            }),
            op.unicode("mask"),
            sparseTensor(),
            op.setitems,
          ),
        ),
      ),
    );
    expect(report.tensors).toMatchObject([
      { json_pointer: null, type: "float32", shape: ["3"] },
      { json_pointer: null, type: "float32", shape: ["2"] },
      { json_pointer: "/weight", type, shape: ["2", "3"] },
    ]);
    expect(report.coverage.tensor_ranges).toBe("partial");
    expect(
      report.limitations.filter((text) => text.includes("PyTorch rebuilds")),
    ).toEqual([expect.stringContaining("torch._utils._rebuild_sparse_tensor")]);
  },
);

it.each([
  ["a tensor subclass", op.global("__main__", "Masked"), "_rebuild_tensor_v2"],
  [
    "an unread inner rebuilder",
    op.global("torch", "Tensor"),
    "_rebuild_sparse_tensor",
  ],
] as const)(
  "keeps _rebuild_from_type_v2 unread for %s",
  async (_label, type, rebuilder) => {
    const report = await inspected(fromTypeV2StateDict(type, rebuilder));
    expect(report.tensors).toEqual([]);
    expect(report.coverage).toMatchObject({
      storage_sizes: "partial",
      tensor_ranges: "partial",
    });
    expect(report.limitations).toContain(
      "PyTorch rebuilds 2 tensor(s) with torch._tensor._rebuild_from_type_v2; REA does not read these tensors, so they have no tensor rows. Tensors stored inside them have their own rows.",
    );
  },
);

it("reports a non-allow-listed GLOBAL with its offset as an observation of what loading would call", async () => {
  const bytes = pickle(
    op.proto(2),
    op.global("posix", "system"),
    op.unicode("id"),
    op.tuple1,
    op.reduce,
    op.stop,
  );
  const report = await inspected(bytes);
  expect(report).toMatchObject({
    format: "pickle",
    byte_order: null,
    tensors: [],
    pickle: {
      references: [
        {
          offset: 2,
          opcode: "GLOBAL",
          name: "posix.system",
          allow_listed: false,
        },
        {
          offset: 24,
          opcode: "REDUCE",
          name: "posix.system",
          allow_listed: false,
        },
      ],
      callables: [
        {
          name: "posix.system",
          allow_listed: false,
          references: 2,
          first_stream: 0,
          first_offset: 2,
        },
      ],
    },
  });
  expect(report.limitations).toContainEqual(
    expect.stringContaining(
      "would import or call 1 callable(s) outside the tensor-rebuild allow-list: posix.system (stream 0, offset 2)",
    ),
  );
  expect(report.pytorch).toBeUndefined();
});

it("resolves STACK_GLOBAL names from memoized strings in protocol 4 streams", async () => {
  const report = await inspected(
    pickle(
      op.proto(4),
      op.shortUnicode("builtins"),
      op.memoize,
      op.shortUnicode("eval"),
      op.memoize,
      op.stackGlobal,
      op.memoize,
      op.stop,
    ),
  );
  expect(report.pickle?.references).toEqual([
    expect.objectContaining({
      opcode: "STACK_GLOBAL",
      name: "builtins.eval",
      allow_listed: false,
      offset: 20,
    }),
  ]);
  expect(report.pickle?.streams[0]).toMatchObject({ protocol: 4 });
});

it.each([
  [
    "a truncated stream",
    stateDictPickle(SAMPLE_TENSORS).subarray(0, 40),
    { failure_kind: "truncated", offset: 34 },
  ],
  [
    "a stream without STOP",
    pickle(op.proto(2), op.none),
    { failure_kind: "truncated", offset: 3 },
  ],
  [
    "an unknown opcode",
    pickle(op.proto(2), Buffer.of(0xff), op.stop),
    { failure_kind: "malformed", offset: 2 },
  ],
  [
    "a GET of an undefined memo key",
    pickle(op.proto(2), op.binget(5), op.stop),
    { failure_kind: "malformed", offset: 2 },
  ],
  [
    "an empty-stack REDUCE",
    pickle(op.proto(2), op.reduce, op.stop),
    { failure_kind: "malformed", offset: 2 },
  ],
] as const)("reports %s with its offset", async (_name, bytes, expected) => {
  const error = await refusal(bytes);
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: expected,
  });
});

it("reports a lone pickle protocol marker as a truncated pickle header", async () => {
  const error = await refusal(Buffer.from([0x80]));
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: {
      operation: "inspect_model_artifact",
      reason: "Pickle PROTO at file offset 0 is truncated",
      failure_kind: "truncated",
      format: "model",
      offset: 0,
    },
  });
});

it("keeps a one-byte non-pickle prefix unrecognized", async () => {
  const error = await refusal(Buffer.from([0x7f]));
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: {
      operation: "inspect_model_artifact",
      failure_kind: "unrecognized",
      format: "model",
      reason: "File does not contain a GGUF or safetensors header",
    },
  });
});

it.each([1, 2, 3])(
  "reports a model artifact cut to %i ZIP signature bytes as truncated",
  async (length) => {
    const { result } = await inspect(
      Buffer.from([0x50, 0x4b, 0x03, 0x04]).subarray(0, length),
    );
    if (result.ok) throw new Error("Cut ZIP signature was admitted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_model_artifact",
      failure: {
        kind: "truncated",
        format: "model",
        detail: "File ends inside the four-byte ZIP local header signature.",
        offset: 0,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 4 },
      },
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "truncated",
        format: "model",
        offset: 0,
        field: "header",
        available_bytes: length,
        required_bytes: 4,
      },
    });
  },
);

it("keeps a longer file that only starts like a ZIP signature unrecognized", async () => {
  const { result } = await inspect(
    Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]),
  );
  if (result.ok) throw new Error("Non-checkpoint prefix was admitted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    failure: {
      kind: "unrecognized",
      format: "model",
      detail: "File does not contain a GGUF or safetensors header",
    },
  });
});

it("names the archive record of a malformed opcode inside data.pkl", async () => {
  const error = await refusal(
    pytorchZipFixture({
      dataPickle: pickle(op.proto(2), op.binget(9), op.stop),
    }),
  );
  expect(error).toMatchObject({
    details: {
      failure_kind: "malformed",
      offset: 2,
      field: "archive/data.pkl",
    },
  });
});

it.each(["little\n", " little", "big\r\n", "Big"])(
  "refuses a byteorder record of %j, which torch.load rejects",
  async (byteorder) => {
    const error = await refusal(pytorchZipFixture({ byteorder }));
    expect(error).toMatchObject({
      details: { failure_kind: "malformed" },
    });
    expect(error.message).toContain(
      `PyTorch byteorder record states ${JSON.stringify(byteorder)}; expected little or big`,
    );
  },
);

it.each([
  {
    name: "absent",
    options: { omit: ["archive/byteorder"] },
    limitation:
      "The archive omits the byteorder record. Its byte order is unknown.",
  },
  {
    name: "oversized",
    options: { byteorder: "x".repeat(4097) },
    limitation:
      "PyTorch archive record archive/byteorder exceeds 4096 bytes; its value was not read.",
  },
])(
  "reports unknown byte order when the record is $name",
  async ({ options, limitation }) => {
    const report = await inspected(pytorchZipFixture(options));
    expect(report.byte_order).toBeNull();
    expect(report.limitations).toContain(limitation);
  },
);

it("refuses a referenced storage record the archive lacks", async () => {
  const error = await refusal(pytorchZipFixture({ omit: ["archive/data/1"] }));
  expect(error).toMatchObject({
    details: { failure_kind: "malformed" },
  });
});

it("keeps a ZIP without <name>/data.pkl an unsupported target", async () => {
  const error = await refusal(
    storedZip([["model/weights.bin", Buffer.alloc(4)]]),
  );
  expect(error).toMatchObject({ code: "unsupported_target" });
});

it.each([
  ["max_pickle_opcodes", { max_pickle_opcodes: 3 }],
  ["max_pickle_memo_entries", { max_pickle_memo_entries: 1 }],
] as const)(
  "stops at %s and names that per-call parameter",
  async (parameter, options) => {
    const error = await refusal(stateDictPickle(SAMPLE_TENSORS), options);
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        limit: {
          control_kind: "parameter",
          parameter,
          effective_value: Object.values(options)[0],
        },
      },
    });
  },
);

it("names tensors unknown when a shared container hides their key path", async () => {
  const tensor = stateDictPickle([SAMPLE_TENSORS[0]!]);
  const body = tensor.subarray(2, tensor.length - 1);
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      op.unicode("left"),
      op.emptyList,
      Buffer.of(0x71, 9), // BINPUT 9
      op.mark,
      body,
      op.appends,
      op.unicode("right"),
      op.binget(9),
      op.setitems,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "#0", json_pointer: null, parameter_count: "6" },
  ]);
  expect(report.limitations).toContainEqual(
    expect.stringContaining(
      "1 tensor(s) are not reached through one unshared chain",
    ),
  );
});

it("keeps every reference in complete Evidence and records only caller-set pickle budgets", async () => {
  const root = await createTestTempDirectory("rea-model-pickle-summary-");
  const path = join(root, "checkpoint.pt");
  await writeFile(path, pytorchZipFixture());
  const service = createModelArtifactService();
  onTestFinished(() => service.close());
  const complete = await service.inspect({ path, detail: "complete" });
  if (!complete.ok) throw complete.error;
  expect(complete.value.parameters).toEqual({ path, hash: "header" });
  const result = complete.value.normalized_result as {
    pickle: { references: unknown[] };
  };
  expect(result.pickle.references).toHaveLength(11);
  const budgeted = await service.inspect({
    path,
    detail: "complete",
    max_pickle_opcodes: 1000,
  });
  if (!budgeted.ok) throw budgeted.error;
  expect(budgeted.value.parameters).toEqual({
    path,
    hash: "header",
    max_pickle_opcodes: 1000,
  });
});

it("walks a 200,000-value APPENDS without spreading it onto the call stack", async () => {
  const count = 200_000;
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyList,
      op.mark,
      Buffer.alloc(count, op.none[0]!),
      op.appends,
      op.stop,
    ),
  );
  expect(report.pickle?.streams[0]).toMatchObject({ opcode_count: count + 5 });
});

it.each(["_rebuild_parameter", "_rebuild_parameter_with_state"] as const)(
  "unwraps a deep %s chain without recursion",
  async (rebuilder) => {
    const depth = 20_000;
    const wrapper = op.global("torch._utils", rebuilder);
    const report = await inspected(
      pickle(
        op.proto(2),
        wrapper,
        op.binput(3),
        op.mark,
        ...Array.from({ length: depth - 1 }, () =>
          pickle(op.binget(3), op.mark),
        ),
        tensorRebuild(SAMPLE_TENSORS[0]!),
        ...Array.from({ length: depth }, () =>
          pickle(op.newFalse, op.emptyDict, op.emptyDict, op.tuple, op.reduce),
        ),
        op.stop,
      ),
    );
    expect(report.tensors).toMatchObject([
      { name: "#0", type: "float32", parameter_count: "6" },
    ]);
  },
);

const stateTensor = (storage: string, count: number) =>
  tensorRebuild({
    name: storage,
    storage,
    elements: count,
    shape: [count],
    stride: [1],
  });

const attribute = (name: string, value: Buffer) =>
  pickle(op.emptyDict, op.unicode(name), value, op.setitem);

const parameterWithState = (state: Buffer, data = stateTensor("0", 6)) =>
  pickle(
    op.global("torch._utils", "_rebuild_parameter_with_state"),
    op.mark,
    data,
    op.newTrue,
    op.global("collections", "OrderedDict"),
    op.emptyTuple,
    op.reduce,
    state,
    op.tuple,
    op.reduce,
  );

const parameterArchive = (...entries: Buffer[]) =>
  storedZip([
    [
      "archive/data.pkl",
      pickle(
        op.proto(2),
        op.emptyDict,
        op.mark,
        ...entries,
        op.setitems,
        op.stop,
      ),
    ],
    ["archive/data/0", Buffer.alloc(24)],
    ["archive/data/1", Buffer.alloc(16)],
    ["archive/data/2", Buffer.alloc(12)],
    ["archive/version", Buffer.from("3\n")],
  ]);

const PARAMETER_ROW = {
  name: "weight",
  json_pointer: "/weight",
  type: "float32",
  shape: ["6"],
};

it.each([
  ["dict", attribute("ema", stateTensor("1", 4)), [["4"]]],
  [
    "dict and slots",
    pickle(
      attribute("mask", stateTensor("2", 3)),
      attribute("ema", stateTensor("1", 4)),
      op.tuple2,
    ),
    [["3"], ["4"]],
  ],
  [
    "slots only",
    pickle(op.none, attribute("ema", stateTensor("1", 4)), op.tuple2),
    [["4"]],
  ],
  [
    "nested Parameter",
    attribute(
      "ema",
      parameterWithState(
        attribute("mask", stateTensor("2", 3)),
        stateTensor("1", 4),
      ),
    ),
    [["3"], ["4"]],
  ],
] as const)(
  "reports tensors stored in the %s state of a Parameter",
  async (_, state, shapes) => {
    const report = await inspected(
      parameterArchive(op.unicode("weight"), parameterWithState(state)),
    );
    const attributes = report.tensors.filter(
      ({ json_pointer }) => json_pointer === null,
    );
    expect(attributes.map(({ shape }) => shape).sort()).toEqual(shapes);
    expect(
      attributes.map(({ storage_validation }) => storage_validation),
    ).toEqual(shapes.map(() => "consistent"));
    expect(
      report.tensors.filter(({ json_pointer }) => json_pointer !== null),
    ).toMatchObject([PARAMETER_ROW]);
    expect(report.totals.parameter_count).toBe(
      String(6 + shapes.reduce((sum, [count]) => sum + Number(count), 0)),
    );
    expect(report.coverage).toMatchObject({
      storage_sizes: "complete",
      tensor_ranges: "complete",
    });
  },
);

it("keeps the key path of a tensor that a Parameter's state also holds", async () => {
  const report = await inspected(
    parameterArchive(
      op.unicode("ema"),
      stateTensor("1", 4),
      op.binput(9),
      op.unicode("weight"),
      parameterWithState(attribute("ema", op.binget(9))),
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "ema", json_pointer: "/ema", shape: ["4"] },
    PARAMETER_ROW,
  ]);
  expect(report.tensors).toHaveLength(2);
});

it("reports a tensor in a Parameter's state that REA does not read", async () => {
  const report = await inspected(
    parameterArchive(
      op.unicode("weight"),
      parameterWithState(attribute("packed", quantizedRebuild("FloatStorage"))),
    ),
  );
  expect(report.tensors).toMatchObject([PARAMETER_ROW]);
  expect(report.coverage).toMatchObject({
    storage_sizes: "partial",
    tensor_ranges: "partial",
  });
  expect(report.limitations).toContainEqual(
    expect.stringContaining("1 tensor(s) with torch._utils._rebuild_qtensor"),
  );
});

it("reports tensors in the state of a Parameter whose data cannot be read", async () => {
  const report = await inspected(
    parameterArchive(
      op.unicode("weight"),
      parameterWithState(attribute("ema", stateTensor("1", 4)), op.none),
    ),
  );
  expect(report.tensors).toMatchObject([{ json_pointer: null, shape: ["4"] }]);
  expect(report.coverage.tensor_ranges).toBe("partial");
});

it("refuses a tensor in a Parameter's state that extends past its storage", async () => {
  const oversized = tensorRebuild({
    name: "ema",
    storage: "1",
    elements: 4,
    shape: [5],
    stride: [1],
  });
  const error = await refusal(
    parameterArchive(
      op.unicode("weight"),
      parameterWithState(attribute("ema", oversized)),
    ),
  );
  expect(error).toMatchObject({ details: { failure_kind: "malformed" } });
});

it("adds no row for a Parameter state without tensors", async () => {
  const report = await inspected(
    parameterArchive(
      op.unicode("weight"),
      parameterWithState(attribute("tag", op.unicode("x"))),
    ),
  );
  expect(report.tensors).toMatchObject([PARAMETER_ROW]);
  expect(report.tensors).toHaveLength(1);
  expect(report.coverage.tensor_ranges).toBe("complete");
});

it("reports the state of a Parameter shared by two keys once", async () => {
  const report = await inspected(
    parameterArchive(
      op.unicode("weight"),
      parameterWithState(attribute("ema", stateTensor("1", 4))),
      op.binput(9),
      op.unicode("tied"),
      op.binget(9),
    ),
  );
  expect(report.tensors.map(({ shape }) => shape)).toEqual([["4"], ["6"]]);
});

it("names a tensor at the end of a deep key path in linear work", async () => {
  const depth = 20_000;
  const report = await inspected(
    pickle(
      op.proto(2),
      ...Array.from({ length: depth }, () =>
        pickle(op.emptyDict, op.shortUnicode("a")),
      ),
      tensorRebuild(SAMPLE_TENSORS[0]!),
      Buffer.alloc(depth, op.setitem[0]!),
      op.stop,
    ),
  );
  const name = Array.from({ length: depth }, () => "a").join(".");
  expect(report.tensors).toMatchObject([
    { name, json_pointer: `/${name.replaceAll(".", "/")}` },
  ]);
});

it("keeps the last value of a repeated dict key, as unpickling would", async () => {
  const [first, second] = SAMPLE_TENSORS;
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      op.unicode("w"),
      tensorRebuild(first!),
      op.unicode("w"),
      tensorRebuild(second!),
      op.setitems,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "w", json_pointer: "/w", type: "float16", parameter_count: "3" },
  ]);
});

const directStorage = pickle(
  op.proto(2),
  op.mark,
  op.unicode("storage"),
  op.global("torch", "FloatStorage"),
  op.unicode("7"),
  op.unicode("cpu"),
  op.int(2),
  op.tuple,
  op.binpersid,
  op.stop,
);

it("inventories a storage the pickle saves without a tensor", async () => {
  const report = await inspected(
    storedZip([
      ["archive/data.pkl", directStorage],
      ["archive/data/7", Buffer.alloc(8)],
      ["archive/version", Buffer.from("3\n")],
    ]),
  );
  expect(report.tensors).toEqual([]);
  expect(report.pytorch?.storages).toMatchObject([
    {
      key: "7",
      dtype: "float32",
      element_count: "2",
      byte_length: 8,
      record: "archive/data/7",
      record_bytes: 8,
      validation: "consistent",
    },
  ]);
});

it("refuses a tensor-less storage the archive lacks", async () => {
  const error = await refusal(
    storedZip([
      ["archive/data.pkl", directStorage],
      ["archive/version", Buffer.from("3\n")],
    ]),
  );
  expect(error).toMatchObject({ details: { failure_kind: "malformed" } });
});

it.each([
  [
    "a FRAME longer than the stream",
    pickle(op.proto(4), Buffer.of(0x95, 100, 0, 0, 0, 0, 0, 0, 0), op.stop),
    "truncated",
  ],
  [
    "a \\U escape past U+10FFFF",
    pickle(op.proto(2), Buffer.from("V\\U00110000\n"), op.stop),
    "malformed",
  ],
  [
    "a short \\u escape",
    pickle(op.proto(2), Buffer.from("V\\u12\n"), op.stop),
    "malformed",
  ],
  [
    "BINUNICODE that is not UTF-8",
    pickle(op.proto(2), Buffer.of(0x8c, 2, 0xc3, 0x28), op.stop),
    "malformed",
  ],
] as const)("refuses %s", async (_name, bytes, failure_kind) => {
  const error = await refusal(bytes);
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind },
  });
});

it.each([
  [
    "a lone surrogate in BINUNICODE, which pickle writes with surrogatepass",
    pickle(op.proto(2), Buffer.of(0x8c, 3, 0xed, 0xa0, 0x80), op.stop),
  ],
  [
    "an escaped backslash before u in raw-unicode-escape text",
    pickle(op.proto(2), Buffer.from("V\\\\u12\n"), op.stop),
  ],
] as const)("admits %s", async (_name, bytes) => {
  const report = await inspected(bytes);
  expect(report.format).toBe("pickle");
});

it("keeps a LONG with more digits than an exact long as an unknown integer", async () => {
  const report = await inspected(
    pickle(op.proto(2), Buffer.from(`L${"9".repeat(100_000)}L\n`), op.stop),
  );
  expect(report.format).toBe("pickle");
});

it("refuses a protocol 0 memo key that exceeds exact precision", async () => {
  const error = await refusal(
    pickle(op.proto(2), op.none, Buffer.from(`p${"1".repeat(200)}\n`), op.stop),
  );
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "malformed", offset: 3 },
  });
});

it("decodes STRING keys with Python's escapes, keeping unknown escapes", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      Buffer.from("S'left\\fright\\q'\n"),
      tensorRebuild(SAMPLE_TENSORS[0]!),
      op.setitems,
      op.stop,
    ),
  );
  expect(report.tensors).toMatchObject([{ name: "left\fright\\q" }]);
});

it("marks tensor coverage partial when a rebuild call cannot be read", async () => {
  const report = await inspected(
    pickle(
      op.proto(2),
      op.global("torch._utils", "_rebuild_tensor_v2"),
      op.mark,
      op.none,
      op.tuple,
      op.reduce,
      op.stop,
    ),
  );
  expect(report.tensors).toEqual([]);
  expect(report.coverage).toMatchObject({
    storage_sizes: "partial",
    tensor_ranges: "partial",
  });
});

it.each([
  {
    case: "references constant storages",
    constants: [
      ["archive/constants.pkl", stateDictPickle(SAMPLE_TENSORS)],
      ["archive/constants/0", Buffer.alloc(24)],
      ["archive/constants/1", Buffer.alloc(8)],
    ],
  },
  {
    case: "is the empty tuple torch.jit.save writes without constant tensors",
    constants: [
      ["archive/constants.pkl", pickle(op.proto(2), op.emptyTuple, op.stop)],
    ],
  },
] as const)(
  "keeps data tensors available at the data opcode budget when constants.pkl $case",
  async ({ constants }) => {
    const members = [
      ["archive/data.pkl", stateDictPickle(SAMPLE_TENSORS)],
      ["archive/data/0", Buffer.alloc(24)],
      ["archive/data/1", Buffer.alloc(8)],
      ["archive/version", Buffer.from("3\n")],
    ] as const;
    const control = await inspected(storedZip(members));
    expect(control.coverage).toMatchObject({
      storage_sizes: "complete",
      tensor_ranges: "complete",
    });
    const opcodeBudget = control.pickle?.streams[0]?.opcode_count;
    if (opcodeBudget === undefined)
      throw new Error("Missing data pickle facts");
    const report = await inspected(storedZip([...members, ...constants]), {
      max_pickle_opcodes: opcodeBudget,
    });
    expect(report.tensors.map((row) => row.name)).toEqual(
      control.tensors.map((row) => row.name),
    );
    expect(report.coverage).toMatchObject({
      storage_sizes: "partial",
      tensor_ranges: "partial",
    });
    expect(report.limitations).toContain(
      "REA skipped archive/constants.pkl. Tensor and storage coverage excludes that stream.",
    );
  },
);

it("classifies a model whose first positional read returns fewer bytes", async () => {
  const root = await createTestTempDirectory("rea-model-short-peek-");
  const path = join(root, "model.bin");
  await writeFile(path, ggufFixture().bytes);
  interceptFileHandles(
    "read",
    ({ args: [buffer, offset, length, position], run }) => {
      return run(
        buffer,
        offset,
        position === 0 ? Math.min(length, 3) : length,
        position,
      );
    },
  );
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect({ path, hash: "header" });
  expect(result).toMatchObject({ ok: true, value: { format: "gguf" } });
});

it("retains completed pickle facts when full-file hashing is cancelled", async () => {
  const root = await createTestTempDirectory("rea-model-pickle-partial-");
  const path = join(root, "checkpoint.pt");
  const tail = 32 * 1024 * 1024;
  await writeFile(
    path,
    Buffer.concat([stateDictPickle(SAMPLE_TENSORS), Buffer.alloc(tail)]),
  );
  const controller = new AbortController();
  const reason = { marker: "cancel-during-full-hash" };
  interceptFileHandles("read", async ({ args, run }) => {
    const result = await run(...args);
    if ((args[3] as number) > tail / 2) controller.abort(reason);
    return result;
  });
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect(
    { path, hash: "full" },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected hashing cancellation");
  expect(result.error.cause).toBe(reason);
  const evidence = parseEvidence(result.error.partialObservation);
  expect(evidence.normalized_result).toMatchObject({
    kind: "model-artifact-partial",
    format: "pickle",
    artifact: { sha256: null, file_identity: "unverified" },
    coverage: { header: "complete", tensors: "complete" },
    tensors: [{ name: "encoder.weight" }, { name: "encoder.bias" }],
    pickle: { streams: [{ role: "data" }] },
  });
});

it.each([false, true])(
  "keeps the declared PyTorch ZIP expansion measurement (remaining entries: %s)",
  async (more) => {
    const size = vi
      .spyOn(expansion, "artifactExpansionBudgetBytes")
      .mockReturnValue(4);
    onTestFinished(() => {
      size.mockRestore();
    });
    const files: [string, Buffer][] = [
      ["archive/data.pkl", Buffer.alloc(2)],
      ["archive/version", Buffer.alloc(3)],
    ];
    if (more) files.push(["archive/extra", Buffer.alloc(2)]);
    const error = await refusal(storedZip(files));
    expect(error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        resource: "capacity",
        refusal: {
          kind: "fixed_ceiling",
          allowance_kind: "parser",
          limit: 4,
          unit: "bytes",
        },
      },
    });
    expect(error.details?.reported_limits).toEqual({
      max_expanded_bytes: 4,
      ...(more
        ? { expanded_bytes_lower_bound: 5 }
        : { required_expanded_bytes: 5 }),
    });
    expect(error.message).not.toContain("artifact_limits");
    expect(error.message.includes("at least")).toBe(more);
    expect(error.details).not.toHaveProperty("limit");
  },
);

it("bounds the PyTorch ZIP directory read with max_report_bytes", async () => {
  const error = await refusal(pytorchZipFixture(), { max_report_bytes: 4 });
  expect(error).toMatchObject({
    code: "resource_constraint",
    message: expect.stringContaining("The PyTorch ZIP directory"),
    details: {
      reported_limits: { max_report_bytes: 4 },
      limit: { parameter: "max_report_bytes", effective_value: 4 },
    },
  });
});

it("keeps the ZIP decoder window refusal for PyTorch records", async () => {
  const { content, compressed } = zstandardWindowFrameFixture(0x90);
  const error = await refusal(
    zstandardZipFixture(content, { compressed, name: "archive/data.pkl" }),
  );
  expect(error).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      refusal: {
        kind: "fixed_ceiling",
        allowance: "The ZIP Zstandard decoder window allowance",
        limit: 2 ** 27,
      },
    },
  });
});

it("applies the session ZIP member count to PyTorch archives", async () => {
  vi.stubEnv("REA_ARTIFACT_MEMBER_COUNT", "2");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const error = await refusal(pytorchZipFixture());
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: { setting: "artifact.member_count", effective_value: 2 },
    },
  });
});

const keyed = (...pairs: (readonly [Buffer, Buffer])[]) =>
  pickle(
    op.proto(2),
    op.emptyDict,
    op.mark,
    ...pairs.flat(),
    op.setitems,
    op.stop,
  );

it("keeps an astral character and its surrogate pair as distinct dict keys", async () => {
  const report = await inspected(
    keyed(
      [
        Buffer.of(0x8c, 4, 0xf0, 0x9f, 0x98, 0x80),
        tensorRebuild(SAMPLE_TENSORS[0]!),
      ],
      [
        Buffer.of(0x8c, 6, 0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80),
        tensorRebuild(SAMPLE_TENSORS[1]!),
      ],
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "#0", parameter_count: "6" },
    { name: "#1", parameter_count: "3" },
  ]);
});

it("treats raw-unicode-escape and surrogatepass surrogates as one key", async () => {
  const report = await inspected(
    keyed(
      [Buffer.from("V\\ud83d\\ude00\n"), tensorRebuild(SAMPLE_TENSORS[0]!)],
      [
        Buffer.of(0x8c, 6, 0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80),
        tensorRebuild(SAMPLE_TENSORS[1]!),
      ],
    ),
  );
  expect(report.tensors).toMatchObject([{ parameter_count: "3" }]);
});

it("keeps the first equal key when a later key replaces its value", async () => {
  const report = await inspected(
    keyed(
      [op.int(1), tensorRebuild(SAMPLE_TENSORS[0]!)],
      [op.newTrue, tensorRebuild(SAMPLE_TENSORS[1]!)],
    ),
  );
  expect(report.tensors).toMatchObject([
    { name: "1", json_pointer: "/1", type: "float16" },
  ]);
});

it("decodes UNICODE text full of literal backslashes in bounded slices", async () => {
  const report = await inspected(
    pickle(op.proto(2), Buffer.from(`V${"\\x".repeat(4_000_000)}\n`), op.stop),
  );
  expect(report.format).toBe("pickle");
});

it("writes a memoized 1 MiB key many times without rebuilding its identity", async () => {
  const writes = 100_000;
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.unicode("k".repeat(1024 * 1024)),
      op.binput(1),
      op.none,
      op.setitem,
      ...Array.from({ length: writes }, () =>
        pickle(op.binget(1), op.none, op.setitem),
      ),
      op.stop,
    ),
  );
  expect(report.pickle?.streams[0]).toMatchObject({
    opcode_count: 7 + 3 * writes,
  });
}, 20_000);

it("refuses a tensor whose shape product exceeds its storage without building an unbounded count", async () => {
  const huge = (1n << 511n) - 1n;
  const shape = pickle(
    op.mark,
    ...Array.from({ length: 64 }, () => op.binget(1)),
    op.tuple,
  );
  const stride = pickle(
    op.mark,
    ...Array.from({ length: 64 }, () => op.int(0)),
    op.tuple,
  );
  const bytes = pickle(
    op.proto(2),
    op.long1(huge),
    op.binput(1),
    op.global("torch._utils", "_rebuild_tensor_v2"),
    op.mark,
    op.mark,
    op.unicode("storage"),
    op.global("torch", "FloatStorage"),
    op.unicode("0"),
    op.unicode("cpu"),
    op.int(1),
    op.tuple,
    op.binpersid,
    op.int(0),
    shape,
    stride,
    op.newFalse,
    op.global("collections", "OrderedDict"),
    op.emptyTuple,
    op.reduce,
    op.tuple,
    op.reduce,
    op.stop,
  );
  const error = await refusal(bytes);
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: {
      reason:
        "PyTorch tensor element count exceeds exact host offset precision",
    },
  });
});

it("reads an expanded tensor view and an empty tensor", async () => {
  const expanded = await inspected(
    stateDictPickle([
      {
        name: "expanded",
        storage: "0",
        elements: 1,
        shape: [8],
        stride: [0],
      },
    ]),
  );
  expect(expanded.tensors).toMatchObject([
    { name: "expanded", parameter_count: "8", byte_length: 4 },
  ]);
  const empty = await inspected(
    stateDictPickle([
      {
        name: "empty",
        storage: "0",
        elements: 0,
        shape: [2, 0],
        stride: [0, 1],
      },
    ]),
  );
  expect(empty.tensors).toMatchObject([
    { name: "empty", parameter_count: "0", byte_length: 0 },
  ]);
});

it("refuses a malformed FLOAT operand", async () => {
  const error = await refusal(
    pickle(op.proto(2), Buffer.from("Fnot-a-number\n"), op.stop),
  );
  expect(error).toMatchObject({ details: { failure_kind: "malformed" } });
});

it("does not report BUILD or EXT references as foreign callables", async () => {
  const built = await inspected(
    pickle(op.proto(2), op.emptyDict, op.none, op.build, op.stop),
  );
  expect(
    built.limitations.some((text) => text.includes("would import or call")),
  ).toBe(false);
  const extended = await inspected(
    pickle(op.proto(2), Buffer.of(0x82, 5), op.stop),
  );
  expect(
    extended.limitations.some((text) => text.includes("would import or call")),
  ).toBe(false);
});

const extensionCalls = pickle(
  op.proto(2),
  op.emptyList,
  op.mark,
  Buffer.of(0x82, 240),
  op.emptyTuple,
  op.reduce,
  Buffer.of(0x83, 0x70, 0x11),
  op.emptyTuple,
  op.reduce,
  op.emptyDict,
  op.build,
  Buffer.of(0x84, 0xff, 0xff, 0xff, 0x7f),
  op.emptyTuple,
  op.reduce,
  Buffer.of(0x82, 240),
  op.emptyTuple,
  op.reduce,
  op.appends,
  op.stop,
);

it("keeps the extension code that states a callable and reports it as unknown", async () => {
  const report = await inspected(extensionCalls);
  expect(
    report.pickle?.references.map(({ offset, opcode, extension_code }) => [
      offset,
      opcode,
      extension_code,
    ]),
  ).toEqual([
    [4, "EXT1", 240],
    [7, "REDUCE", 240],
    [8, "EXT2", 4464],
    [12, "REDUCE", 4464],
    [14, "BUILD", 4464],
    [15, "EXT4", 0x7fffffff],
    [21, "REDUCE", 0x7fffffff],
    [22, "EXT1", 240],
    [25, "REDUCE", 240],
  ]);
  expect(report.pickle?.callables).toEqual([
    {
      name: null,
      extension_code: 240,
      allow_listed: false,
      references: 4,
      first_stream: 0,
      first_offset: 4,
    },
    {
      name: null,
      extension_code: 4464,
      allow_listed: false,
      references: 3,
      first_stream: 0,
      first_offset: 8,
    },
    {
      name: null,
      extension_code: 0x7fffffff,
      allow_listed: false,
      references: 2,
      first_stream: 0,
      first_offset: 15,
    },
  ]);
  expect(report.limitations).toContainEqual(
    expect.stringContaining(
      "The pickle states 3 callable(s) by copyreg extension code instead of by name: code 240 (stream 0, offset 4), code 4464 (stream 0, offset 8), code 2147483647 (stream 0, offset 15).",
    ),
  );
  const named = await inspected(
    pickle(op.proto(2), op.global("posix", "system"), op.stop),
  );
  expect(named.pickle?.references[0]).not.toHaveProperty("extension_code");
  expect(
    named.limitations.some((text) => text.includes("extension code")),
  ).toBe(false);
});

it.each([
  ["EXT1", 0, Buffer.of(0x82, 0)],
  ["EXT2", 0, Buffer.of(0x83, 0, 0)],
  ["EXT4", 0, Buffer.of(0x84, 0, 0, 0, 0)],
  ["EXT4", -0x80000000, Buffer.of(0x84, 0, 0, 0, 0x80)],
  ["EXT4", -1, Buffer.of(0x84, 0xff, 0xff, 0xff, 0xff)],
] as const)(
  "refuses %s code %i, which unpicklers refuse as <= 0",
  async (opcode, code, ext) => {
    const error = await refusal(
      pickle(op.proto(2), ext, op.emptyTuple, op.reduce, op.stop),
    );
    expect(error).toMatchObject({
      code: "unsupported_target",
      details: { failure_kind: "malformed", offset: 2 },
    });
    expect(error.message).toContain(
      `Pickle ${opcode} specifies extension code ${String(code)}, but unpicklers refuse a code <= 0`,
    );
  },
);

it("reads model Evidence recorded before extension codes were reported", () => {
  expect(
    pickleSchema.parse({
      streams: [],
      opcodes: [],
      references: [
        {
          index: 0,
          stream: 0,
          offset: 2,
          opcode: "EXT1",
          name: null,
          allow_listed: false,
        },
      ],
      callables: [
        {
          name: null,
          allow_listed: false,
          references: 1,
          first_stream: 0,
          first_offset: 2,
        },
      ],
    }).references[0],
  ).not.toHaveProperty("extension_code");
});

it("refuses a referenced storage record the archive lacks, naming the record", async () => {
  const error = await refusal(pytorchZipFixture({ omit: ["archive/data/1"] }));
  expect(error).toMatchObject({
    details: { failure_kind: "malformed", field: "archive/data/1" },
  });
});

it.each([
  ["shorter", 20],
  ["longer", 28],
] as const)(
  "refuses a storage record %s than the bytes its persistent ID declares",
  async (_case, recordBytes) => {
    const archive = (bytes: number) =>
      storedZip([
        ["archive/data.pkl", stateDictPickle(SAMPLE_TENSORS)],
        ["archive/data/0", Buffer.alloc(bytes)],
        ["archive/data/1", Buffer.alloc(8)],
        ["archive/version", Buffer.from("3\n")],
      ]);
    const control = await inspected(archive(24));
    expect(control.pytorch?.storages[0]).toMatchObject({
      key: "0",
      byte_length: 24,
      record_bytes: 24,
      validation: "consistent",
    });
    const error = await refusal(archive(recordBytes));
    expect(error).toMatchObject({
      details: { failure_kind: "malformed", field: "archive/data/0" },
    });
    expect(error.message).toContain(
      `archive/data/0 has ${String(recordBytes)} bytes; its persistent ID declares 24 bytes`,
    );
  },
);

it("scans a long backslash run in UNICODE text once", async () => {
  const report = await inspected(
    pickle(op.proto(2), Buffer.from(`V${"\\".repeat(200_000)}x\n`), op.stop),
  );
  expect(report.format).toBe("pickle");
});

it.each([
  ["BININT", Buffer.of(0x4a, 1, 2), 5],
  ["BINUNICODE length", Buffer.of(0x58, 5, 0), 5],
  ["BINUNICODE payload", Buffer.of(0x58, 5, 0, 0, 0, 97, 98), 10],
  ["FRAME payload", Buffer.of(0x95, 4, 0, 0, 0, 0, 0, 0, 0, 0x4e), 13],
] as const)(
  "measures a short %s from the opcode start",
  async (_, operand, required) => {
    const error = await refusal(pickle(op.proto(4), operand));
    expect(error).toMatchObject({
      details: {
        failure_kind: "truncated",
        offset: 2,
        available_bytes: operand.length,
        required_bytes: required,
      },
    });
  },
);

it.each([
  [0, 0, 8, "storage_count"],
  [0, 7, 8, "storage_count"],
  [0, 8, 32, "storage_record"],
  [0, 31, 32, "storage_record"],
  [32, 7, 8, "storage_count"],
] as const)(
  "bounds a legacy storage at relative offset %i with %i bytes available",
  async (relative, available, required, field) => {
    const { bytes, dataStart } = legacyCheckpointFixture();
    const offset = dataStart + relative;
    const error = await refusal(bytes.subarray(0, offset + available));
    expect(error).toMatchObject({
      details: {
        failure_kind: "truncated",
        format: "model",
        offset,
        field,
        available_bytes: available,
        required_bytes: required,
      },
    });
  },
);

it("omits unsafe legacy record byte counts while retaining the storage offset", async () => {
  const elements = BigInt(Number.MAX_SAFE_INTEGER) - 6n;
  const dataPickle = pickle(
    op.proto(2),
    op.mark,
    op.unicode("storage"),
    op.global("torch", "ByteStorage"),
    op.unicode("0"),
    op.unicode("cpu"),
    op.long1(elements),
    op.none,
    op.tuple,
    op.binpersid,
    op.stop,
  );
  const { bytes, dataStart } = legacyCheckpointFixture({
    dataPickle,
    tensors: [
      {
        name: "weight",
        storage: "0",
        storageType: "ByteStorage",
        elements: 0,
        shape: [0],
        stride: [1],
      },
    ],
  });
  bytes.writeBigUInt64LE(elements, dataStart);
  const { details } = await refusal(bytes);
  expect(details).toMatchObject({
    failure_kind: "truncated",
    format: "model",
    field: "storage_record",
    offset: dataStart,
  });
  expect(details).not.toHaveProperty("available_bytes");
  expect(details).not.toHaveProperty("required_bytes");
});

it.each([
  ["byteorder", "little", "big"],
  ["data/0", "0", "01"],
] as const)(
  "keeps distinct archive members named %s from replacing each other after path normalization",
  async (name, first, second) => {
    const original = `archive/${name}`;
    const alias = `archive/./${name}`;
    const checkpoint = [
      "archive/data.pkl",
      pickle(op.proto(2), op.emptyDict, op.stop),
    ] as const;
    expect(
      await inspected(storedZip([checkpoint, [alias, Buffer.from(second)]])),
    ).toMatchObject({
      format: "pytorch-zip",
      pytorch: {
        records: expect.arrayContaining([
          expect.objectContaining({ name: original, bytes: second.length }),
        ]),
      },
      ...(name === "byteorder" ? { byte_order: "big" } : {}),
    });
    const duplicate = await refusal(
      storedZip([
        checkpoint,
        [original, Buffer.from(first)],
        [alias, Buffer.from(second)],
      ]),
    );
    expect(duplicate).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "malformed",
        field: original,
      },
    });
    expect(JSON.stringify(duplicate)).toContain(alias);
  },
);
