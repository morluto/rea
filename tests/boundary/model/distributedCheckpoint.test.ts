import { readFileSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { createModelArtifactEvidence } from "../../../src/domain/model/modelArtifactEvidence.js";
import type { ModelArtifact } from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import { MODEL_ARTIFACT_PROVIDER_IDENTITY } from "../../../src/model/ModelArtifactProviderIdentity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { op, pickle, tensorRebuild } from "../../fixtures/model/pytorch.js";

interface DcpOracle {
  readonly torch_version: string;
  readonly cases: readonly {
    readonly name: string;
    readonly byte_length: number;
    readonly metadata_base64: string;
    readonly expected: {
      readonly version: string | null;
      readonly storage_meta: ModelArtifact["distributed_checkpoint"] extends
        | { storage_meta: infer T }
        | undefined
        ? T
        : never;
      readonly tensors: readonly {
        readonly name: string;
        readonly dtype: string;
        readonly shape: readonly string[];
      }[];
      readonly bytes_entries: readonly string[];
      readonly chunks: readonly {
        readonly fqn: string;
        readonly offsets: readonly string[];
        readonly sizes: readonly string[];
      }[];
      readonly storages: readonly {
        readonly fqn: string;
        readonly chunk_offset: readonly string[] | null;
        readonly chunk_index: number | null;
        readonly relative_path: string;
        readonly offset: number;
        readonly length: number;
        readonly transform_descriptors: readonly string[] | null;
      }[];
    };
  }[];
}

const oracle = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../fixtures/dcp-producer/oracle.json"),
    "utf8",
  ),
) as DcpOracle;

const inspectBytes = async (bytes: Buffer, name = "sample.metadata") => {
  const dir = await createTestTempDirectory("rea-dcp-test-");
  const path = join(dir, name);
  await writeFile(path, bytes);
  const provider = new ModelArtifactProvider();
  try {
    const result = await provider.inspect({ path, hash: "header" });
    if (!result.ok) throw result.error;
    return result.value;
  } finally {
    await provider.close();
  }
};

const sizeNode = (dims: readonly number[]) =>
  pickle(
    op.global("torch", "Size"),
    op.mark,
    ...dims.map((dim) => op.int(dim)),
    op.tuple,
    op.tuple1,
    op.reduce,
  );

const newObj = (mod: string, cls: string, state: Buffer) =>
  pickle(op.global(mod, cls), op.emptyTuple, Buffer.of(0x81), state, op.build);

const dictNode = (entries: readonly (readonly [Buffer, Buffer])[]) =>
  pickle(
    op.emptyDict,
    op.mark,
    ...entries.flatMap(([key, value]) => [key, value]),
    op.setitems,
  );

const tensorMeta = (
  dtype: string,
  shape: readonly number[],
  chunks: readonly {
    readonly offsets: readonly number[];
    readonly sizes: readonly number[];
  }[],
) =>
  newObj(
    "torch.distributed.checkpoint.metadata",
    "TensorStorageMetadata",
    dictNode([
      [
        op.shortUnicode("properties"),
        newObj(
          "torch.distributed.checkpoint.metadata",
          "TensorProperties",
          pickle(
            op.mark,
            op.global("torch", dtype),
            op.none,
            op.newFalse,
            op.int(0),
            op.newFalse,
            op.tuple,
          ),
        ),
      ],
      [op.shortUnicode("size"), sizeNode(shape)],
      [
        op.shortUnicode("chunks"),
        pickle(
          op.emptyList,
          op.mark,
          ...chunks.map((chunk) =>
            newObj(
              "torch.distributed.checkpoint.metadata",
              "ChunkStorageMetadata",
              dictNode([
                [op.shortUnicode("offsets"), sizeNode(chunk.offsets)],
                [op.shortUnicode("sizes"), sizeNode(chunk.sizes)],
              ]),
            ),
          ),
          op.appends,
        ),
      ],
    ]),
  );

const storageInfo = (
  relativePath: string,
  offset: number,
  length: number,
  transforms?: readonly string[],
) =>
  newObj(
    "torch.distributed.checkpoint.filesystem",
    "_StorageInfo",
    dictNode([
      [op.shortUnicode("relative_path"), op.shortUnicode(relativePath)],
      [op.shortUnicode("offset"), op.int(offset)],
      [op.shortUnicode("length"), op.int(length)],
      ...(transforms === undefined
        ? []
        : [
            [
              op.shortUnicode("transform_descriptors"),
              pickle(
                op.emptyList,
                op.mark,
                ...transforms.map((t) => op.shortUnicode(t)),
                op.appends,
              ),
            ] as const,
          ]),
    ]),
  );

const metadataIndex = (
  fqn: string,
  offset: readonly number[] | null,
  index: number | null,
) =>
  newObj(
    "torch.distributed.checkpoint.metadata",
    "MetadataIndex",
    dictNode([
      [op.shortUnicode("fqn"), op.shortUnicode(fqn)],
      ...(offset === null
        ? []
        : [[op.shortUnicode("offset"), sizeNode(offset)] as const]),
      [op.shortUnicode("index"), index === null ? op.none : op.int(index)],
    ]),
  );

const buildDcpPickle = (
  rootModule: string,
  rootClass: string,
  stateEntries: readonly (readonly [Buffer, Buffer])[],
) =>
  pickle(
    op.proto(4),
    newObj(rootModule, rootClass, dictNode(stateEntries)),
    op.stop,
  );

describe("PyTorch distributed checkpoint (.metadata) oracle", () => {
  for (const fixture of oracle.cases) {
    it(`matches PyTorch ${oracle.torch_version} read_metadata() for ${fixture.name}`, async () => {
      const raw = Buffer.from(fixture.metadata_base64, "base64");
      expect(raw.length).toBe(fixture.byte_length);

      const report = await inspectBytes(raw, `${fixture.name}.metadata`);
      expect(report.format).toBe("pickle");
      expect(report.coverage.storage_sizes).toBe("partial");
      expect(report.coverage.tensor_ranges).toBe("partial");

      const metaCallable = report.pickle?.callables.find(
        (c) => c.name === "torch.distributed.checkpoint.metadata.Metadata",
      );
      expect(metaCallable?.allow_listed).toBe(false);
      expect(
        report.limitations.some((line) =>
          line.includes("outside the tensor-rebuild allow-list"),
        ),
      ).toBe(true);
      expect(
        report.limitations.some((line) =>
          line.includes("Sibling .distcp shard files were not opened"),
        ),
      ).toBe(true);

      expect(
        report.tensors.map(({ name, type, shape }) => ({
          name,
          dtype: type,
          shape,
        })),
      ).toEqual(fixture.expected.tensors);
      for (const tensor of report.tensors) {
        expect(tensor.data_offset).toBeNull();
        expect(tensor.file_offset).toBeNull();
        expect(tensor.storage_validation).toBe("unknown");
        expect(tensor.byte_length_state).toBe("derived");
        expect(tensor.json_pointer).toBe(
          `/state_dict_metadata/${tensor.name.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        );
      }

      const dcp = report.distributed_checkpoint;
      expect(dcp).toBeDefined();
      expect(dcp?.root_class).toBe(
        "torch.distributed.checkpoint.metadata.Metadata",
      );
      expect(dcp?.version).toBe(fixture.expected.version);
      expect(dcp?.storage_meta).toEqual(fixture.expected.storage_meta);
      expect(dcp?.bytes_entries).toEqual(fixture.expected.bytes_entries);
      expect(
        dcp?.chunks.map(({ fqn, offsets, sizes }) => ({ fqn, offsets, sizes })),
      ).toEqual(fixture.expected.chunks);
      expect(
        dcp?.storages.map(
          ({
            fqn,
            chunk_offset,
            chunk_index,
            relative_path,
            offset,
            length,
            transform_descriptors,
          }) => ({
            fqn,
            chunk_offset,
            chunk_index,
            relative_path,
            offset,
            length,
            transform_descriptors,
          }),
        ),
      ).toEqual(fixture.expected.storages);

      const evidence = createModelArtifactEvidence(
        report,
        MODEL_ARTIFACT_PROVIDER_IDENTITY,
        { path: report.artifact.path, hash: "header" },
      );
      const summary = await inspectAnalysisView(
        {
          source: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
          view: { kind: "summary" },
        },
        (id) => (id === evidence.evidence_id ? evidence : undefined),
      );
      if (!summary.ok) throw summary.error;
      const result = summary.value.normalized_result as {
        summary: { distributed_checkpoint: unknown };
      };
      expect(result.summary.distributed_checkpoint).toEqual({
        root_class: "torch.distributed.checkpoint.metadata.Metadata",
        version: fixture.expected.version,
        storage_meta:
          fixture.expected.storage_meta === null
            ? null
            : {
                ...fixture.expected.storage_meta,
                module_count: fixture.expected.storage_meta.modules.length,
                modules_omitted: 0,
              },
        bytes_entry_count: fixture.expected.bytes_entries.length,
        chunk_count: fixture.expected.chunks.length,
        storage_count: fixture.expected.storages.length,
      });
    });
  }

  it("computes derived parameter counts and per-type byte totals for single-chunk oracle", async () => {
    const fixture = oracle.cases.find((c) => c.name === "single-chunk")!;
    const report = await inspectBytes(
      Buffer.from(fixture.metadata_base64, "base64"),
    );
    expect(report.totals.parameter_count).toBe("17");
    expect(report.totals.tensor_bytes).toBe(58);
    expect(report.totals.by_type).toEqual([
      { type: "float32", tensors: 1, parameter_count: "12", bytes: 48 },
      { type: "bfloat16", tensors: 1, parameter_count: "4", bytes: 8 },
      { type: "float16", tensors: 1, parameter_count: "1", bytes: 2 },
      { type: "int64", tensors: 1, parameter_count: "0", bytes: 0 },
    ]);
    expect(report.limitations.some((line) => line.includes("undeclared"))).toBe(
      false,
    );
    expect(report.limitations.some((line) => line.includes("do not sum"))).toBe(
      false,
    );
    expect(
      report.limitations.some((line) => line.includes("extending past")),
    ).toBe(false);
  });
});

describe("PyTorch distributed checkpoint structure and controls", () => {
  it("recognizes a DCP Metadata subclass with extra fields and WindowsPath checkpoint_id", async () => {
    const bytes = buildDcpPickle(
      "megatron.core.dist_checkpointing.strategies.torch",
      "MCoreMetadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [
              op.shortUnicode("model.weight"),
              tensorMeta(
                "bfloat16",
                [2, 4],
                [{ offsets: [0, 0], sizes: [2, 4] }],
              ),
            ],
            [
              op.shortUnicode("opt.state"),
              newObj(
                "torch.distributed.checkpoint.metadata",
                "BytesStorageMetadata",
                op.emptyDict,
              ),
            ],
          ]),
        ],
        [
          op.shortUnicode("storage_data"),
          dictNode([
            [
              metadataIndex("model.weight", [0, 0], 0),
              storageInfo("__0_0.distcp", 0, 128, ["gzip"]),
            ],
          ]),
        ],
        [
          op.shortUnicode("storage_meta"),
          newObj(
            "torch.distributed.checkpoint.metadata",
            "StorageMeta",
            dictNode([
              [
                op.shortUnicode("checkpoint_id"),
                pickle(
                  op.global("pathlib._local", "WindowsPath"),
                  op.shortUnicode("C:\\ckpt"),
                  op.shortUnicode("run-1"),
                  op.tuple2,
                  op.reduce,
                ),
              ],
              [op.shortUnicode("save_id"), op.shortUnicode("save-1")],
              [
                op.shortUnicode("modules"),
                pickle(
                  op.emptyList,
                  op.mark,
                  op.shortUnicode("megatron.core"),
                  op.appends,
                ),
              ],
            ]),
          ),
        ],
        [op.shortUnicode("version"), op.shortUnicode("1.0.0")],
        [
          op.shortUnicode("mcore_data"),
          dictNode([[op.shortUnicode("k"), op.int(1)]]),
        ],
        [op.shortUnicode("all_local_plans"), op.emptyList],
      ],
    );

    const report = await inspectBytes(bytes);
    expect(report.format).toBe("pickle");
    expect(report.tensors.map((t) => t.name)).toEqual(["model.weight"]);
    expect(report.distributed_checkpoint).toEqual({
      root_class:
        "megatron.core.dist_checkpointing.strategies.torch.MCoreMetadata",
      version: "1.0.0",
      storage_meta: {
        checkpoint_id: "C:\\ckpt\\run-1",
        save_id: "save-1",
        load_id: null,
        modules: ["megatron.core"],
      },
      bytes_entries: ["opt.state"],
      chunks: [
        {
          index: 0,
          fqn: "model.weight",
          offsets: ["0", "0"],
          sizes: ["2", "4"],
        },
      ],
      storages: [
        {
          index: 0,
          fqn: "model.weight",
          chunk_offset: ["0", "0"],
          chunk_index: 0,
          relative_path: "__0_0.distcp",
          offset: 0,
          length: 128,
          transform_descriptors: ["gzip"],
        },
      ],
    });
    expect(
      report.pickle?.callables.some(
        (c) =>
          c.name ===
            "megatron.core.dist_checkpointing.strategies.torch.MCoreMetadata" &&
          !c.allow_listed,
      ),
    ).toBe(true);
  });

  it.each([
    {
      label: "drive-relative two-part",
      parts: ["C:", "run-1"],
      expected: "C:run-1",
    },
    {
      label: "drive-relative multi-part",
      parts: ["C:", "run-1", "sub"],
      expected: "C:run-1\\sub",
    },
    {
      label: "root-relative on existing drive",
      parts: ["C:\\ckpt", "\\abs"],
      expected: "C:\\abs",
    },
    {
      label: "drive override",
      parts: ["C:\\ckpt", "D:other"],
      expected: "D:other",
    },
  ])(
    "preserves Windows checkpoint_id semantics ($label)",
    async ({ parts, expected }) => {
      const pathCall =
        parts.length === 2
          ? pickle(
              op.global("pathlib", "PureWindowsPath"),
              op.shortUnicode(parts[0]!),
              op.shortUnicode(parts[1]!),
              op.tuple2,
              op.reduce,
            )
          : pickle(
              op.global("pathlib", "PureWindowsPath"),
              op.mark,
              ...parts.map((part) => op.shortUnicode(part)),
              op.tuple,
              op.reduce,
            );
      const bytes = buildDcpPickle(
        "torch.distributed.checkpoint.metadata",
        "Metadata",
        [
          [op.shortUnicode("state_dict_metadata"), op.emptyDict],
          [
            op.shortUnicode("storage_meta"),
            newObj(
              "torch.distributed.checkpoint.metadata",
              "StorageMeta",
              dictNode([[op.shortUnicode("checkpoint_id"), pathCall]]),
            ),
          ],
        ],
      );
      const report = await inspectBytes(bytes);
      expect(report.distributed_checkpoint?.storage_meta?.checkpoint_id).toBe(
        expected,
      );
    },
  );

  it("charges shared transform_descriptors expansions against the report budget", async () => {
    const descriptor = op.unicode("d".repeat(2000));
    const sharedInfo = pickle(
      newObj(
        "torch.distributed.checkpoint.filesystem",
        "_StorageInfo",
        dictNode([
          [op.shortUnicode("relative_path"), op.shortUnicode("__0_0.distcp")],
          [op.shortUnicode("offset"), op.int(0)],
          [op.shortUnicode("length"), op.int(64)],
          [
            op.shortUnicode("transform_descriptors"),
            pickle(
              op.emptyList,
              op.mark,
              descriptor,
              op.binput(1),
              ...Array.from({ length: 99 }, () => op.binget(1)),
              op.appends,
            ),
          ],
        ]),
      ),
      op.binput(2),
    );
    const storageEntries: (readonly [Buffer, Buffer])[] = Array.from(
      { length: 120 },
      (_, idx) => [
        metadataIndex(`t.${String(idx)}`, null, null),
        idx === 0 ? sharedInfo : op.binget(2),
      ],
    );
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [op.shortUnicode("state_dict_metadata"), op.emptyDict],
        [op.shortUnicode("storage_data"), dictNode(storageEntries)],
      ],
    );
    const dir = await createTestTempDirectory("rea-dcp-descriptors-budget-");
    const path = join(dir, "sample.metadata");
    await writeFile(path, bytes);
    const provider = new ModelArtifactProvider();
    try {
      const result = await provider.inspect({ path, hash: "header" });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisResourceConstraintError");
      expect(result.error.message).toContain("32 MiB");
    } finally {
      await provider.close();
    }
  });

  it("bounds storage_meta.modules in compact summary and tensor pages while keeping complete Evidence intact", async () => {
    const modules = Array.from(
      { length: 25 },
      (_, i) => `pkg.mod_${String(i)}`,
    );
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [
              op.shortUnicode("w"),
              tensorMeta("float32", [4], [{ offsets: [0], sizes: [4] }]),
            ],
          ]),
        ],
        [
          op.shortUnicode("storage_meta"),
          newObj(
            "torch.distributed.checkpoint.metadata",
            "StorageMeta",
            dictNode([
              [op.shortUnicode("checkpoint_id"), op.shortUnicode("/tmp/ckpt")],
              [
                op.shortUnicode("modules"),
                pickle(
                  op.emptyList,
                  op.mark,
                  ...modules.map((m) => op.shortUnicode(m)),
                  op.appends,
                ),
              ],
            ]),
          ),
        ],
      ],
    );
    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint?.storage_meta?.modules).toEqual(
      modules,
    );

    const evidence = createModelArtifactEvidence(
      report,
      MODEL_ARTIFACT_PROVIDER_IDENTITY,
      { path: report.artifact.path, hash: "header" },
    );
    const summary = await inspectAnalysisView(
      {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "summary" },
      },
      (id) => (id === evidence.evidence_id ? evidence : undefined),
    );
    if (!summary.ok) throw summary.error;
    const summaryResult = summary.value.normalized_result as {
      summary: {
        distributed_checkpoint: {
          storage_meta: {
            modules: string[];
            module_count: number;
            modules_omitted: number;
          };
        };
      };
    };
    expect(
      summaryResult.summary.distributed_checkpoint.storage_meta,
    ).toMatchObject({
      modules: modules.slice(0, 16),
      module_count: 25,
      modules_omitted: 9,
    });

    const page = await inspectAnalysisView(
      {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: {
          kind: "model-artifact",
          collection: "tensors",
          offset: 0,
          limit: 1,
        },
      },
      (id) => (id === evidence.evidence_id ? evidence : undefined),
    );
    if (!page.ok) throw page.error;
    const pageResult = page.value.normalized_result as {
      model: {
        distributed_checkpoint: {
          storage_meta: {
            modules: string[];
            module_count: number;
            modules_omitted: number;
          };
        };
      };
    };
    expect(pageResult.model.distributed_checkpoint.storage_meta).toMatchObject({
      modules: modules.slice(0, 16),
      module_count: 25,
      modules_omitted: 9,
    });
  });

  it("bounds unreadable-chunk diagnostics when many FQNs share invalid chunks", async () => {
    const sharedTensorMeta = pickle(
      newObj(
        "torch.distributed.checkpoint.metadata",
        "TensorStorageMetadata",
        dictNode([
          [
            op.shortUnicode("properties"),
            newObj(
              "torch.distributed.checkpoint.metadata",
              "TensorProperties",
              pickle(
                op.mark,
                op.global("torch", "float32"),
                op.none,
                op.newFalse,
                op.int(0),
                op.newFalse,
                op.tuple,
              ),
            ),
          ],
          [op.shortUnicode("size"), sizeNode([4])],
          [
            op.shortUnicode("chunks"),
            pickle(
              op.emptyList,
              op.mark,
              op.none,
              op.binput(1),
              ...Array.from({ length: 1999 }, () => op.binget(1)),
              op.appends,
            ),
          ],
        ]),
      ),
      op.binput(2),
    );
    const entries: (readonly [Buffer, Buffer])[] = Array.from(
      { length: 400 },
      (_, index) => [
        op.shortUnicode(`t.${String(index)}`),
        index === 0 ? sharedTensorMeta : op.binget(2),
      ],
    );
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [[op.shortUnicode("state_dict_metadata"), dictNode(entries)]],
    );
    const report = await inspectBytes(bytes);
    expect(report.tensors).toHaveLength(400);
    expect(report.distributed_checkpoint?.chunks).toEqual([]);
    const diagnostic = report.limitations.find((line) =>
      line.includes("unreadable chunk declaration(s)"),
    );
    expect(diagnostic).toContain("800000 unreadable chunk declaration(s)");
    expect(diagnostic).toContain("and 799992 more");
  });

  it("disambiguates FQNs whose distinct Python identities decode to the same JS string", async () => {
    const astralUtf8 = Buffer.concat([
      Buffer.from("X"),
      Buffer.of(4, 0, 0, 0),
      Buffer.from("😀", "utf8"),
    ]);
    const surrogateEscape = Buffer.from("V\\ud83d\\ude00\n", "latin1");
    const entry = tensorMeta("float32", [4], [{ offsets: [0], sizes: [4] }]);
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [astralUtf8, entry],
            [surrogateEscape, entry],
            [op.shortUnicode("#0"), entry],
          ]),
        ],
      ],
    );
    const report = await inspectBytes(bytes);
    expect(
      report.tensors.map(({ name, json_pointer }) => ({
        name,
        json_pointer,
      })),
    ).toEqual([
      { name: "##0", json_pointer: null },
      { name: "#1", json_pointer: null },
      { name: "#0", json_pointer: "/state_dict_metadata/#0" },
    ]);
    expect(
      report.limitations.some((line) =>
        line.includes(
          "2 DCP tensor declaration(s) share a decoded JavaScript string name",
        ),
      ),
    ).toBe(true);
  });

  it("rejects non-DCP state_dict_metadata values from another module", async () => {
    const bytes = buildDcpPickle("other.pkg", "FakeMetadata", [
      [
        op.shortUnicode("state_dict_metadata"),
        dictNode([
          [
            op.shortUnicode("w"),
            newObj("other.pkg", "TensorStorageMetadata", op.emptyDict),
          ],
        ]),
      ],
    ]);
    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint).toBeUndefined();
    expect(report.tensors).toEqual([]);
  });

  it("rejects storage_data values from another module", async () => {
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [
              op.shortUnicode("w"),
              tensorMeta("float32", [4], [{ offsets: [0], sizes: [4] }]),
            ],
          ]),
        ],
        [
          op.shortUnicode("storage_data"),
          dictNode([
            [
              metadataIndex("w", [0], 0),
              newObj("other.pkg", "_StorageInfo", op.emptyDict),
            ],
          ]),
        ],
      ],
    );
    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint).toBeUndefined();
    expect(report.tensors).toEqual([]);
  });

  it("rejects empty state_dict_metadata on a non-Metadata root class", async () => {
    const bytes = buildDcpPickle("other.pkg", "Wrapper", [
      [op.shortUnicode("state_dict_metadata"), op.emptyDict],
    ]);
    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint).toBeUndefined();
    expect(report.tensors).toEqual([]);
  });

  it("reports limitations for out-of-bounds chunks, sum mismatches, rank mismatches, and undeclared storage fqns", async () => {
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [
              op.shortUnicode("oob"),
              tensorMeta(
                "float32",
                [4, 3],
                [{ offsets: [2, 0], sizes: [3, 3] }],
              ),
            ],
            [
              op.shortUnicode("short"),
              tensorMeta(
                "float32",
                [4, 3],
                [{ offsets: [0, 0], sizes: [2, 3] }],
              ),
            ],
            [
              op.shortUnicode("bad_rank"),
              tensorMeta("float32", [4, 3], [{ offsets: [0], sizes: [4] }]),
            ],
          ]),
        ],
        [
          op.shortUnicode("storage_data"),
          dictNode([
            [
              metadataIndex("ghost.weight", [0], 0),
              storageInfo("__0_0.distcp", 0, 64),
            ],
            [
              metadataIndex("bad_row", [0], 0),
              storageInfo("__0_0.distcp", -1, 64),
            ],
          ]),
        ],
      ],
    );

    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint).toBeDefined();
    expect(report.coverage.storage_sizes).toBe("partial");
    expect(report.coverage.tensor_ranges).toBe("partial");
    expect(
      report.limitations.some(
        (line) => line.includes("extending past") && line.includes("oob"),
      ),
    ).toBe(true);
    expect(
      report.limitations.some(
        (line) => line.includes("do not sum") && line.includes("short"),
      ),
    ).toBe(true);
    expect(
      report.limitations.some(
        (line) =>
          line.includes("rank does not match") && line.includes("bad_rank"),
      ),
    ).toBe(true);
    expect(
      report.limitations.some(
        (line) =>
          line.includes("not declared in state_dict_metadata") &&
          line.includes("ghost.weight"),
      ),
    ).toBe(true);
    expect(
      report.limitations.some(
        (line) =>
          line.includes("unreadable storage row") && line.includes("bad_row"),
      ),
    ).toBe(true);
  });

  it("keeps rebuild tensor rows and preserves distributed_checkpoint when both appear", async () => {
    const bytes = buildDcpPickle(
      "torch.distributed.checkpoint.metadata",
      "Metadata",
      [
        [
          op.shortUnicode("state_dict_metadata"),
          dictNode([
            [
              op.shortUnicode("dcp.weight"),
              tensorMeta("float32", [4], [{ offsets: [0], sizes: [4] }]),
            ],
          ]),
        ],
        [
          op.shortUnicode("planner_data"),
          tensorRebuild({
            name: "rebuilt",
            storage: "0",
            elements: 4,
            shape: [4],
            stride: [1],
          }),
        ],
      ],
    );
    const report = await inspectBytes(bytes);
    expect(report.distributed_checkpoint).toBeDefined();
    expect(report.tensors).toHaveLength(1);
    expect(report.tensors[0]?.shape).toEqual(["4"]);
    expect(report.tensors[0]?.byte_length_state).toBe("derived");
    expect(report.coverage.storage_sizes).toBe("partial");
    expect(
      report.limitations.some((line) =>
        line.includes(
          "both torch.save tensor rebuild calls and torch.distributed.checkpoint metadata",
        ),
      ),
    ).toBe(true);
  });

  it("retains distributed_checkpoint in partial Evidence when full-file hashing is cancelled", async () => {
    const fixture = oracle.cases[0]!;
    const raw = Buffer.from(fixture.metadata_base64, "base64");
    const dir = await createTestTempDirectory("rea-dcp-cancel-");
    const path = join(dir, "sample.metadata");
    await writeFile(path, Buffer.concat([raw, Buffer.alloc(2 * 1024 * 1024)]));

    const sample = await open(path, "r");
    const prototype = Object.getPrototypeOf(sample) as {
      read: (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => Promise<{ bytesRead: number }>;
    };
    await sample.close();
    const originalRead = prototype.read;
    const controller = new AbortController();
    const spy = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: unknown,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      const result = await originalRead.call(
        this,
        buffer,
        offset,
        length,
        position,
      );
      if (position >= 65536) controller.abort();
      return result;
    });
    const provider = new ModelArtifactProvider();
    try {
      const result = await provider.inspect(
        { path, hash: "full" },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const partial = parseEvidence(result.error.partialObservation);
      const body = partial.normalized_result as Record<string, unknown>;
      expect(body.kind).toBe("model-artifact-partial");
      expect(body.distributed_checkpoint).toMatchObject({
        root_class: "torch.distributed.checkpoint.metadata.Metadata",
        version: fixture.expected.version,
        storage_meta: fixture.expected.storage_meta,
        bytes_entries: fixture.expected.bytes_entries,
      });
    } finally {
      spy.mockRestore();
      await provider.close();
    }
  });
});
