import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { modelArtifactSchema } from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import {
  op,
  pickle,
  pytorchZipFixture,
  SAMPLE_TENSORS,
  tensorRebuild,
} from "../../fixtures/model/pytorch.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const LONG_KEY: Parameters<typeof tensorRebuild>[0] = {
  name: "key",
  storage: "1",
  storageType: "LongStorage",
  elements: 1,
  shape: [1],
  stride: [1],
};

const inspected = async (dataPickle: Buffer) => {
  const root = await createTestTempDirectory("rea-model-pickle-key-");
  const path = join(root, "key.pt");
  await writeFile(path, pytorchZipFixture({ dataPickle }));
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect({ path, hash: "header" });
  if (!result.ok) throw result.error;
  return modelArtifactSchema.parse(result.value);
};

const mappings = [
  ["dict", op.emptyDict],
  [
    "OrderedDict",
    pickle(op.global("collections", "OrderedDict"), op.emptyTuple, op.reduce),
  ],
] as const;

it.each(mappings)(
  "reports an unnamed tensor used as a %s key",
  async (_container, mapping) => {
    const report = await inspected(
      pickle(
        op.proto(2),
        mapping,
        tensorRebuild(LONG_KEY),
        op.unicode("label"),
        op.setitem,
        op.stop,
      ),
    );
    expect(report.tensors).toHaveLength(1);
    expect(report.tensors[0]).toMatchObject({
      type: "int64",
      shape: ["1"],
      byte_length: 8,
      storage_validation: "consistent",
      json_pointer: null,
    });
    expect(report.coverage).toMatchObject({
      storage_sizes: "complete",
      tensor_ranges: "complete",
    });
  },
);

it("keeps the name of a tensor value whose key is also a tensor", async () => {
  const value = SAMPLE_TENSORS[0]!;
  const report = await inspected(
    pickle(
      op.proto(2),
      op.emptyDict,
      op.unicode(value.name),
      tensorRebuild(value),
      op.setitem,
      tensorRebuild(LONG_KEY),
      op.unicode("label"),
      op.setitem,
      op.stop,
    ),
  );
  expect(report.tensors).toHaveLength(2);
  expect(report.tensors).toContainEqual(
    expect.objectContaining({
      name: value.name,
      type: "float32",
      shape: ["2", "3"],
      json_pointer: `/${value.name}`,
    }),
  );
  expect(report.tensors).toContainEqual(
    expect.objectContaining({
      type: "int64",
      shape: ["1"],
      json_pointer: null,
    }),
  );
});

it.each(mappings)(
  "keeps the value pointer when the tensor also appears in %s keys",
  async (_container, mapping) => {
    const value = SAMPLE_TENSORS[0]!;
    const report = await inspected(
      pickle(
        op.proto(2),
        mapping,
        op.unicode(value.name),
        tensorRebuild(value),
        op.binput(19),
        op.setitem,
        op.binget(19),
        op.unicode("direct"),
        op.setitem,
        op.binget(19),
        op.tuple1,
        op.unicode("tuple"),
        op.setitem,
        tensorRebuild(LONG_KEY),
        op.tuple1,
        op.unicode("key only"),
        op.setitem,
        op.stop,
      ),
    );
    expect(report.tensors).toHaveLength(2);
    expect(report.tensors).toContainEqual(
      expect.objectContaining({
        name: value.name,
        type: "float32",
        json_pointer: `/${value.name}`,
      }),
    );
    expect(report.tensors).toContainEqual(
      expect.objectContaining({ type: "int64", json_pointer: null }),
    );
  },
);
