import { setImmediate } from "node:timers/promises";
import { ParseFailureError } from "../domain/parseFailure.js";
import type {
  ModelDimension,
  ModelGraphValue,
  ModelMetadata,
  ModelOperator,
  ModelTensor,
} from "../domain/model/modelArtifact.js";
import { assertArtifactReadActive } from "../resources/index.js";
import { ModelHeaderReader } from "./ModelHeaderReader.js";
import { ModelReportBudget, rejectModel } from "./ModelFormat.js";
import {
  OrtFlatBuffer,
  type OrtTable,
  type OrtVector,
} from "./OrtFlatBuffer.js";

// ONNX Runtime's published ort.fbs TensorDataType values. Unknown IDs remain
// observed IDs; they do not acquire a storage width from the payload length.
const TYPES: Readonly<Record<number, readonly [string, number | null]>> = {
  0: ["UNDEFINED", null],
  1: ["FLOAT", 4],
  2: ["UINT8", 1],
  3: ["INT8", 1],
  4: ["UINT16", 2],
  5: ["INT16", 2],
  6: ["INT32", 4],
  7: ["INT64", 8],
  8: ["STRING", null],
  9: ["BOOL", 1],
  10: ["FLOAT16", 2],
  11: ["DOUBLE", 8],
  12: ["UINT32", 4],
  13: ["UINT64", 8],
  14: ["COMPLEX64", 8],
  15: ["COMPLEX128", 16],
  16: ["BFLOAT16", 2],
  17: ["FLOAT8E4M3FN", 1],
  18: ["FLOAT8E4M3FNUZ", 1],
  19: ["FLOAT8E5M2", 1],
  20: ["FLOAT8E5M2FNUZ", 1],
};

type Facet = "inputs" | "outputs" | "operators" | "initializers";
const DIMENSION_YIELD_INTERVAL = 256;

export interface OrtHeaderResult {
  version: null;
  ort_version: string | null;
  file_identifier: "ORTM";
  byte_order: "little";
  alignment: null;
  tensor_data_offset: null;
  metadata: ModelMetadata[];
  tensors: ModelTensor[];
  inputs: ModelGraphValue[];
  outputs: ModelGraphValue[];
  operators: ModelOperator[];
  declared_tensor_count: number | null;
  ort_coverage: Record<Facet | "header", "complete" | "partial">;
  limitations: string[];
}

/** Published ORT schema field slots, including the TypeInfo union discriminator.
 * https://github.com/microsoft/onnxruntime/blob/main/onnxruntime/core/flatbuffers/schema/ort.fbs
 * No runtime, external files, graph execution, or tensor values are consulted.
 */
class OrtDeclarations {
  readonly result: OrtHeaderResult = {
    version: null,
    ort_version: null,
    file_identifier: "ORTM",
    byte_order: "little",
    alignment: null,
    tensor_data_offset: null,
    metadata: [],
    tensors: [],
    inputs: [],
    outputs: [],
    operators: [],
    declared_tensor_count: null,
    ort_coverage: {
      header: "complete",
      inputs: "complete",
      outputs: "complete",
      operators: "complete",
      initializers: "complete",
    },
    limitations: [
      "ORT tables and tensor payloads are interleaved. Header inspection reads the complete FlatBuffer under the 100,000,000-byte allowance; payload values are not interpreted.",
      "ORT inventories describe the top-level graph. Runtime optimization records, kernel resolvers, attributes, and nested graphs are not interpreted; runtime compatibility is not established.",
      "ORT model metadata properties are not interpreted.",
    ],
  };
  readonly #values = new Map<string, ModelGraphValue | null>();
  readonly #completed = new Set<Facet>();
  #steps = 0;
  constructor(
    readonly fb: OrtFlatBuffer,
    readonly signal?: AbortSignal,
    readonly onProgress?: (progress: OrtHeaderResult) => void,
  ) {}

  #progress(): void {
    if (this.onProgress === undefined) return;
    const coverage = { ...this.result.ort_coverage };
    for (const facet of [
      "inputs",
      "outputs",
      "operators",
      "initializers",
    ] as const)
      if (!this.#completed.has(facet)) {
        coverage[facet] = "partial";
        coverage.header = "partial";
      }
    this.onProgress({ ...this.result, ort_coverage: coverage });
  }

  #partial(facet: Facet | "header", reason: string): void {
    this.result.ort_coverage[facet] = "partial";
    this.result.ort_coverage.header = "partial";
    this.#limitation(reason);
  }

  #facetPartial(facet: Facet, reason: string): void {
    this.result.ort_coverage[facet] = "partial";
    this.#limitation(reason);
  }

  #limitation(reason: string): void {
    if (!this.result.limitations.includes(reason)) {
      this.fb.budget.charge(6 * reason.length + 64);
      this.result.limitations.push(reason);
    }
  }

  async #attempt<T>(
    facet: Facet | "header",
    read: () => T | Promise<T>,
  ): Promise<T | undefined> {
    const budget = this.fb.budget.mark();
    const limitations = this.result.limitations.length;
    try {
      return await read();
    } catch (cause) {
      if (!(cause instanceof ParseFailureError) || cause.kind !== "malformed")
        throw cause;
      // A malformed row is not retained. Release its strings and row
      // reservation, and remove any limitations derived only from its
      // discarded fields. The durable partial-coverage limitation is charged
      // after the rollback.
      this.result.limitations.length = limitations;
      this.fb.budget.restore(budget);
      this.#partial(
        facet,
        `ORT ${facet}: ${cause.message}. Readable sibling declarations are retained.`,
      );
      return undefined;
    }
  }

  async #checkpoint(): Promise<void> {
    // Parsing work is not a retained report fact and cannot be rolled back
    // when the current row is discarded.
    this.fb.chargeWork();
    this.#progress();
    if (++this.#steps % 256 === 0) await setImmediate();
    assertArtifactReadActive(this.signal);
  }

  async #each(
    table: OrtTable,
    slot: number,
    facet: Facet | "header",
    read: (entry: number) => void | Promise<void>,
  ): Promise<void> {
    const vector = await this.#attempt(facet, () =>
      this.fb.vector(table, slot, 4),
    );
    await this.#entries(vector, facet, read);
  }

  async #entries(
    vector: OrtVector | null | undefined,
    facet: Facet | "header",
    read: (entry: number) => void | Promise<void>,
  ): Promise<void> {
    // Empty or absent vectors are still collection boundaries: cancellation
    // must not depend on a model having at least one retained row.
    await this.#checkpoint();
    if (!vector) return;
    for (let index = 0; index < vector.count; index++) {
      await this.#checkpoint();
      await this.#attempt(facet, () => {
        // Commit the row reservation only when the row is retained. A
        // malformed row restores this charge in #attempt.
        this.fb.budget.charge(192);
        return read(vector.offset + index * 4);
      });
    }
  }

  async #duplicateInitializerNames(
    vector: OrtVector | null | undefined,
  ): Promise<Set<string>> {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    if (!vector) return duplicates;
    for (let index = 0; index < vector.count; index++) {
      await this.#checkpoint();
      const budget = this.fb.budget.mark();
      const name = await this.#attempt("initializers", () => {
        const table = this.fb.table(
          this.fb.reference(vector.offset + index * 4),
        );
        const value = this.fb.text(table, 0);
        if (value === null) rejectModel("ORT initializer is missing its name");
        return value;
      });
      if (name === undefined) continue;
      // This pass retains only duplicate identity, not a report row. The
      // validated string stays decode-cached so the second pass does not repeat
      // work, while its report charge is reserved again only if a row survives.
      this.fb.budget.restore(budget);
      if (seen.has(name)) duplicates.add(name);
      else seen.add(name);
    }
    return duplicates;
  }

  #typeId(table: OrtTable, slot: number): number {
    const id = this.fb.int(table, slot);
    if (id < 0) rejectModel("ORT tensor element type ID is negative");
    return id;
  }

  async #shape(table: OrtTable): Promise<ModelDimension[] | null> {
    const shape = this.fb.child(table, 1);
    if (shape === null) return null;
    const vector = this.fb.vector(shape, 0, 4);
    if (vector === null) return [];
    this.fb.budget.charge(vector.count * 128);
    const result: ModelDimension[] = [];
    for (let index = 0; index < vector.count; index++) {
      if (index !== 0 && index % DIMENSION_YIELD_INTERVAL === 0) {
        await setImmediate();
        assertArtifactReadActive(this.signal);
      }
      const dimension = this.fb.table(
        this.fb.reference(vector.offset + index * 4),
      );
      const value = this.fb.child(dimension, 0);
      if (value === null) {
        result.push({ kind: "unknown" });
        continue;
      }
      switch (this.fb.byte(value, 0)) {
        case 1: {
          const number = this.fb.long(value, 1);
          result.push(
            number < 0n
              ? { kind: "unknown" }
              : { kind: "value", value: String(number) },
          );
          break;
        }
        case 2: {
          const symbol = this.fb.text(value, 2);
          result.push(
            symbol === null ? { kind: "unknown" } : { kind: "symbol", symbol },
          );
          break;
        }
        default:
          result.push({ kind: "unknown" });
      }
    }
    return result;
  }

  async #value(table: OrtTable, name: string): Promise<ModelGraphValue> {
    const result: ModelGraphValue = {
      index: 0,
      name,
      type: null,
      type_id: null,
      type_kind: "unknown",
      shape: null,
      ...this.fb.source(table),
    };
    const type = this.fb.child(table, 2);
    if (type === null) return result;
    // A FlatBuffers union occupies two slots: discriminator 1, table 2.
    const kind = this.fb.byte(type, 1);
    if (kind !== 1) {
      result.type_kind =
        kind === 2 ? "sequence" : kind === 3 ? "map" : "unknown";
      return result;
    }
    const tensor = this.fb.child(type, 2);
    if (tensor === null) return result;
    result.type_kind = "tensor";
    result.type_id = this.#typeId(tensor, 0);
    result.type = TYPES[result.type_id]?.[0] ?? null;
    result.shape = await this.#shape(tensor);
    if (result.type === null)
      this.#limitation(
        "Unknown ORT graph tensor element type IDs retain their numeric identity; no element type name or storage width is inferred.",
      );
    return result;
  }

  async #io(
    graph: OrtTable,
    slot: number,
    facet: "inputs" | "outputs",
  ): Promise<void> {
    const names = new Set<string>();
    await this.#each(graph, slot, facet, (entry) => {
      const name = this.fb.textAt(entry);
      if (names.has(name))
        rejectModel("ORT graph contains a duplicate I/O name");
      names.add(name);
      const value = this.#values.get(name);
      const row: ModelGraphValue =
        value === undefined || value === null
          ? {
              index: this.result[facet].length,
              name,
              type: null,
              type_id: null,
              type_kind: "unknown",
              shape: null,
              source_offset: entry,
              source_length: 4,
              json_pointer: null,
            }
          : { ...value, index: this.result[facet].length };
      if (value === undefined || value === null)
        this.#partial(
          facet,
          `ORT ${facet} include names without uniquely readable ValueInfo declarations; their types and shapes remain unknown.`,
        );
      else if (row.type_kind !== "tensor")
        this.#facetPartial(
          facet,
          row.type_kind === "unknown"
            ? "Unknown ORT graph value type unions remain unresolved rather than being treated as tensors."
            : "ORT sequence and map graph value types retain their kind, but nested type declarations are not interpreted.",
        );
      this.result[facet].push(row);
    });
    this.#completed.add(facet);
  }

  async #tensor(
    table: OrtTable,
    duplicateNames: ReadonlySet<string>,
  ): Promise<ModelTensor> {
    const name = this.fb.text(table, 0);
    if (name === null) rejectModel("ORT initializer is missing its name");
    if (duplicateNames.has(name))
      rejectModel("ORT initializer names are not unique");
    const dimensions = this.fb.vector(table, 2, 8);
    const shape: string[] = [];
    let parameters = 1n;
    this.fb.budget.charge((dimensions?.count ?? 0) * 64 + 512);
    for (let index = 0; index < (dimensions?.count ?? 0); index++) {
      if (index !== 0 && index % DIMENSION_YIELD_INTERVAL === 0) {
        await setImmediate();
        assertArtifactReadActive(this.signal);
      }
      const dimension = this.fb.longAt(dimensions!.offset + index * 8);
      if (dimension < 0n) rejectModel("ORT initializer dimension is negative");
      parameters *= dimension;
      if (parameters > 0xffffffffffffffffn)
        rejectModel("ORT initializer parameter count exceeds uint64");
      shape.push(String(dimension));
    }
    const typeId = this.#typeId(table, 3);
    const type = TYPES[typeId];
    const raw = this.fb.vector(table, 4, 1);
    const strings = this.fb.vector(table, 5, 4);
    const external = this.fb.long(table, 6, -1n);
    if (external < -1n)
      rejectModel("ORT external initializer offset is invalid");
    const local = external === -1n && typeId !== 8 && raw !== null;
    const width = type?.[1];
    const consistent =
      local &&
      width != null &&
      BigInt(raw.count) === parameters * BigInt(width);
    if (local && width != null && !consistent)
      this.#limitation(
        "ORT initializer byte lengths disagree with their element types and shapes; observed extents are retained without storage validation.",
      );
    if (external >= 0n)
      this.#limitation(
        "ORT external initializer offsets are retained as declarations; external files, byte lengths, and contents are not read.",
      );
    if (typeId === 8 || strings !== null)
      this.#limitation(
        "ORT string initializer payloads are not interpreted and have no single reported contiguous byte extent.",
      );
    if (type === undefined)
      this.#limitation(
        "Unknown ORT initializer element type IDs retain their numeric identity and declared local byte extents; storage sizes are unverified.",
      );
    return {
      index: this.result.tensors.length,
      name,
      type: type?.[0] ?? `UNKNOWN_${String(typeId)}`,
      type_id: typeId,
      shape,
      data_offset: null,
      file_offset: local ? raw.offset : null,
      byte_length: local ? raw.count : null,
      parameter_count: String(parameters),
      byte_length_state: local ? "declared" : "unknown",
      storage_validation: consistent ? "consistent" : "unknown",
      external_data_offset: external >= 0n ? String(external) : null,
      ...this.fb.source(table),
    };
  }

  async read(): Promise<OrtHeaderResult> {
    const session = this.fb.table(this.fb.reference(0));
    this.result.ort_version =
      (await this.#attempt("header", () => this.fb.text(session, 0))) ?? null;
    if (this.result.ort_version === null)
      this.#partial(
        "header",
        "ORT format version is unreadable or absent; compatibility with any ORT runtime is unknown.",
      );
    await this.#checkpoint();
    const model = await this.#attempt("header", () =>
      this.fb.child(session, 1),
    );
    const graph =
      model && (await this.#attempt("header", () => this.fb.child(model, 7)));
    if (!graph) {
      for (const facet of [
        "inputs",
        "outputs",
        "operators",
        "initializers",
      ] as const)
        this.#partial(
          facet,
          "ORT model graph is unreadable or absent; graph inventories are unknown.",
        );
      await this.#checkpoint();
      return this.result;
    }
    const initializers = await this.#attempt("initializers", () =>
      this.fb.vector(graph, 0, 4),
    );
    if (initializers !== undefined)
      this.result.declared_tensor_count = initializers?.count ?? 0;
    const duplicateInitializers =
      await this.#duplicateInitializerNames(initializers);
    let duplicateValues = false;
    await this.#each(graph, 1, "header", async (entry) => {
      const table = this.fb.table(this.fb.reference(entry));
      const name = this.fb.text(table, 0);
      if (name === null) rejectModel("ORT ValueInfo is missing its name");
      const duplicate = this.#values.has(name);
      // Reserve the readable identity before parsing fallible type and shape
      // details. A failure leaves the match explicitly unresolved.
      this.#values.set(name, null);
      if (duplicate) duplicateValues = true;
      const value = await this.#value(table, name);
      if (!duplicate) this.#values.set(name, value);
    });
    if (duplicateValues)
      this.#partial(
        "header",
        "ORT contains duplicate ValueInfo names; matching I/O types and shapes remain unknown.",
      );
    await this.#io(graph, 5, "inputs");
    await this.#io(graph, 6, "outputs");
    await this.#each(graph, 2, "operators", (entry) => {
      const node = this.fb.table(this.fb.reference(entry));
      const since = this.fb.intOrNull(node, 3);
      const operator: ModelOperator = {
        index: this.result.operators.length,
        name: this.fb.text(node, 0),
        op_type: this.fb.text(node, 5),
        domain: this.fb.text(node, 2),
        since_version: since !== null && since >= 0 ? since : null,
        ...this.fb.source(node),
      };
      this.result.operators.push(operator);
      if (
        operator.op_type === null ||
        operator.domain === null ||
        operator.since_version === null
      )
        this.#partial(
          "operators",
          "ORT operator declarations contain unresolved names, domains, or versions; missing values remain unknown.",
        );
    });
    this.#completed.add("operators");
    await this.#entries(initializers, "initializers", async (entry) => {
      this.result.tensors.push(
        await this.#tensor(
          this.fb.table(this.fb.reference(entry)),
          duplicateInitializers,
        ),
      );
    });
    const sparse: OrtVector | null | undefined = await this.#attempt(
      "initializers",
      () => this.fb.vector(graph, 7, 4),
    );
    if (sparse && sparse.count > 0)
      this.#facetPartial(
        "initializers",
        "ORT sparse initializers are present but are not included in the dense initializer inventory.",
      );
    this.#completed.add("initializers");
    await this.#checkpoint();
    return this.result;
  }
}

/** `first` is the already-read eight-byte ORTM prefix. */
export const readOrtHeader = async (
  reader: ModelHeaderReader,
  first: Buffer,
  onProgress?: (progress: OrtHeaderResult) => void,
): Promise<OrtHeaderResult> => {
  if (
    reader.position !== 8 ||
    first.length !== 8 ||
    !first.subarray(4, 8).equals(Buffer.from("ORTM"))
  )
    rejectModel("Invalid ORTM FlatBuffers prefix");
  reader.guarantee(reader.size - 8);
  const bytes = Buffer.concat([first, await reader.take(reader.size - 8)]);
  const parser = new OrtDeclarations(
    new OrtFlatBuffer(bytes, new ModelReportBudget()),
    reader.signal,
    onProgress,
  );
  return parser.read();
};
