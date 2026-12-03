import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createModelArtifactService } from "../../../src/composition/model.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { modelArtifactSchema } from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  legacyCheckpointFixture,
  op,
  pickle,
  pytorchZipFixture,
  SAMPLE_TENSORS,
  stateDictPickle,
  storedZip,
} from "../../fixtures/model/pytorch.js";

const inspect = async (
  bytes: Buffer,
  options: {
    readonly hash?: "header" | "full";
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

it("reads a PyTorch ZIP checkpoint's records, storages and state-dict tensors without unpickling", async () => {
  const bytes = pytorchZipFixture();
  const report = await inspected(bytes);
  expect(report).toMatchObject({
    format: "pytorch-zip",
    version: 3,
    byte_order: "little",
    tensor_data_offset: null,
    artifact: {
      header_length: stateDictPickle(SAMPLE_TENSORS).length,
      header_sha256: createHash("sha256")
        .update(stateDictPickle(SAMPLE_TENSORS))
        .digest("hex"),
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
    sha256: createHash("sha256").update(bytes).digest("hex"),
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

it("reports a non-allow-listed GLOBAL with its offset as an observation of what loading would call", async () => {
  // A protocol 2 pickle of posix.system("id"): the classic __reduce__ shape.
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
  // The same list sits under two keys, so its tensor has no single path.
  const tensor = stateDictPickle([SAMPLE_TENSORS[0]!]);
  const body = tensor.subarray(2, tensor.length - 1); // drop PROTO and STOP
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
