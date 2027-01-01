import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { modelArtifactSchema } from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import {
  JOBLIB_160_DUMP,
  JOBLIB_LIST_START,
  joblibArrayWrapper,
  joblibFile,
  type JoblibArraySpec,
} from "../../fixtures/model/joblib.js";
import {
  op,
  pickle,
  pytorchZipFixture,
  SAMPLE_TENSORS,
  tensorRebuild,
} from "../../fixtures/model/pytorch.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const inspector = async () => {
  const path = join(await createTestTempDirectory("rea-joblib-"), "model");
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  return async (
    bytes: Buffer,
    budgets: { max_pickle_opcodes?: number } = {},
  ) => {
    await writeFile(path, bytes);
    return provider.inspect({ path, hash: "header", ...budgets });
  };
};

const inspected = async (bytes: Buffer) => {
  const result = await (await inspector())(bytes);
  if (!result.ok) throw result.error;
  return modelArtifactSchema.parse(result.value);
};

const refusal = async (bytes: Buffer) => {
  const result = await (await inspector())(bytes);
  if (result.ok) throw new Error("The joblib file was admitted");
  return projectAnalysisError(result.error);
};

const arrayLimitation = (limitations: readonly string[]) =>
  limitations.filter((limitation) => limitation.includes("joblib stored"));

it("reads past the raw arrays in a file joblib 1.6.0 wrote", async () => {
  const report = await inspected(JOBLIB_160_DUMP);
  expect(report).toMatchObject({
    format: "pickle",
    artifact: { file_size: 614, header_length: 614, bytes_read: 614 },
    tensors: [],
    coverage: { tensor_ranges: "partial", storage_sizes: "partial" },
    pickle: {
      streams: [
        { index: 0, role: "data", file_offset: 0, length: 614, protocol: 4 },
        { index: 1, role: "data", file_offset: 355, length: 157, protocol: 5 },
      ],
    },
  });
  expect(arrayLimitation(report.limitations)).toEqual([
    expect.stringMatching(
      /^joblib stored 2 NumPy array\(s\) as 28 raw byte\(s\) between pickle opcodes, the first at file offset 240\./u,
    ),
  ]);
  expect(
    report.pickle?.references
      .filter((reference) => reference.stream === 1)
      .map(({ offset, opcode, name }) => ({ offset, opcode, name })),
  ).toEqual([
    {
      offset: 406,
      opcode: "STACK_GLOBAL",
      name: "numpy._core.multiarray._reconstruct",
    },
    { offset: 426, opcode: "STACK_GLOBAL", name: "numpy.ndarray" },
    {
      offset: 438,
      opcode: "REDUCE",
      name: "numpy._core.multiarray._reconstruct",
    },
    { offset: 457, opcode: "STACK_GLOBAL", name: "numpy.dtype" },
    { offset: 468, opcode: "REDUCE", name: "numpy.dtype" },
    { offset: 494, opcode: "BUILD", name: "numpy.dtype" },
    {
      offset: 510,
      opcode: "BUILD",
      name: "numpy._core.multiarray._reconstruct",
    },
  ]);
});

it("charges the inner pickle to the same opcode budget as the file", async () => {
  const inspect = await inspector();
  const admitted = await inspect(JOBLIB_160_DUMP, { max_pickle_opcodes: 236 });
  if (!admitted.ok) throw admitted.error;
  expect(
    modelArtifactSchema.parse(admitted.value).pickle?.streams,
  ).toMatchObject([{ opcode_count: 168 }, { opcode_count: 68 }]);
  const refused = await inspect(JOBLIB_160_DUMP, { max_pickle_opcodes: 235 });
  if (refused.ok) throw new Error("The opcode budget was exceeded");
  expect(projectAnalysisError(refused.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: { parameter: "max_pickle_opcodes", effective_value: 235 },
    },
  });
});

it("reports every cut of a joblib file as truncated", async () => {
  const inspect = await inspector();
  const kinds = new Set<unknown>();
  for (let length = 1; length < JOBLIB_160_DUMP.length; length++) {
    const result = await inspect(JOBLIB_160_DUMP.subarray(0, length));
    kinds.add(
      result.ok
        ? `admitted ${String(length)}`
        : projectAnalysisError(result.error).details?.["failure_kind"],
    );
  }
  expect([...kinds]).toEqual(["truncated"]);
});

const PADDED = (padding: number, bytes: number) =>
  Buffer.concat([
    Buffer.of(padding),
    Buffer.alloc(padding, 0xff),
    Buffer.alloc(bytes, 0x2e),
  ]);

it.each<[string, JoblibArraySpec, Buffer, number]>([
  ["a full alignment pad", {}, PADDED(16, 12), 12],
  ["no alignment field", { alignment: "omitted" }, Buffer.alloc(12, 0x2e), 12],
  ["a null alignment", { alignment: "none" }, Buffer.alloc(12, 0x2e), 12],
  [
    "scikit-learn's bundled joblib",
    {
      module: "sklearn.externals.joblib.numpy_pickle",
      alignment: "omitted",
    },
    Buffer.alloc(12, 0x2e),
    12,
  ],
  ["a zero-dimensional array", { shape: [] }, PADDED(1, 4), 4],
  ["an empty array", { shape: [0, 4] }, PADDED(1, 0), 0],
  [
    "text counted in characters",
    { dtype: "U5", itemsize: 20, flags: 8 },
    PADDED(1, 60),
    60,
  ],
  [
    "structured records",
    { dtype: "V12", itemsize: 12, flags: 16, shape: [2] },
    PADDED(1, 24),
    24,
  ],
  [
    "an array larger than one read",
    { dtype: "u1", shape: [5_000_000] },
    PADDED(1, 5_000_000),
    5_000_000,
  ],
])("skips raw array data with %s", async (_label, spec, data, bytes) => {
  const wrapper = joblibArrayWrapper(spec);
  const file = joblibFile(wrapper, data);
  const report = await inspected(file);
  const start = JOBLIB_LIST_START + wrapper.length + (data.length - bytes);
  expect(report.artifact.header_length).toBe(file.length);
  expect(report.pickle?.streams).toHaveLength(1);
  expect(arrayLimitation(report.limitations)).toEqual([
    expect.stringContaining(
      `1 NumPy array(s) as ${String(bytes)} raw byte(s) between pickle opcodes, the first at file offset ${String(start)}.`,
    ),
  ]);
});

it("locates array data that the file ends inside", async () => {
  const wrapper = joblibArrayWrapper();
  const offset = JOBLIB_LIST_START + wrapper.length;
  const file = joblibFile(wrapper, PADDED(5, 12));
  for (const [available, required] of [
    [0, 13],
    [3, 18],
    [17, 18],
  ] as const)
    await expect(
      refusal(file.subarray(0, offset + available)),
    ).resolves.toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "truncated",
        offset,
        field: "array_data",
        available_bytes: available,
        required_bytes: required,
      },
    });
});

it("does not call an array malformed when its dtype does not state a size", async () => {
  const wrapper = joblibArrayWrapper({
    dtypeCallable: ["ml_dtypes", "dtype"],
  });
  await expect(
    refusal(joblibFile(wrapper, PADDED(1, 12))),
  ).resolves.toMatchObject({
    code: "unsupported_target",
    details: {
      failure_kind: "unsupported",
      offset: 44,
    },
  });
});

it("refuses an array length beyond exact offsets as a resource constraint", async () => {
  await expect(
    refusal(
      joblibFile(
        joblibArrayWrapper({
          shape: [0x7fff_ffff, 0x7fff_ffff, 0x7fff_ffff],
        }),
      ),
    ),
  ).resolves.toMatchObject({ code: "resource_constraint" });
});

it.each<[string, JoblibArraySpec]>([
  ["an object array", { dtype: "O8", flags: 63 }],
  [
    "a NumPy StringDType array",
    {
      dtypeCallable: [
        "numpy._core._internal",
        "_convert_to_stringdtype_kwargs",
      ],
    },
  ],
])("walks the separate pickle joblib writes for %s", async (_label, spec) => {
  const wrapper = joblibArrayWrapper({ ...spec, shape: [1] });
  const nested = pickle(
    op.proto(2),
    tensorRebuild(SAMPLE_TENSORS[0]!),
    op.stop,
  );
  const file = joblibFile(wrapper, nested);
  const report = await inspected(file);
  expect(report.tensors).toMatchObject([
    { name: "0", type: "float32", shape: ["2", "3"] },
  ]);
  expect(report.pickle?.streams).toMatchObject([
    { persistent_ids: 0, file_offset: 0, length: file.length },
    {
      persistent_ids: 1,
      file_offset: JOBLIB_LIST_START + wrapper.length,
      length: nested.length,
    },
  ]);
  expect(arrayLimitation(report.limitations)).toEqual([]);
});

it("does not apply joblib's layout inside a PyTorch archive", async () => {
  await expect(
    refusal(
      pytorchZipFixture({
        dataPickle: joblibFile(joblibArrayWrapper(), PADDED(1, 12)),
      }),
    ),
  ).resolves.toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "malformed", field: "archive/data.pkl" },
  });
});
