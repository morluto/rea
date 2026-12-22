import { escapeJsonPointerToken } from "../domain/jsonPointer.js";
import type {
  DistributedCheckpointFacts,
  ModelTensor,
} from "../domain/model/modelArtifact.js";
import { modelCapacityFailure, type ModelReportBudget } from "./ModelFormat.js";
import {
  boundedProduct,
  disambiguateTensorNames,
  dtypeType,
  safe,
} from "./PickleInspection.js";
import {
  calleeName,
  exactInt,
  type PickleCall,
  type PickleNode,
} from "./PickleWalker.js";

const DCP_METADATA = "torch.distributed.checkpoint.metadata.Metadata";
const DCP_TENSOR_METADATA =
  "torch.distributed.checkpoint.metadata.TensorStorageMetadata";
const DCP_BYTES_METADATA =
  "torch.distributed.checkpoint.metadata.BytesStorageMetadata";
const DCP_TENSOR_PROPERTIES =
  "torch.distributed.checkpoint.metadata.TensorProperties";
const DCP_CHUNK_METADATA =
  "torch.distributed.checkpoint.metadata.ChunkStorageMetadata";
const DCP_METADATA_INDEX =
  "torch.distributed.checkpoint.metadata.MetadataIndex";
const DCP_STORAGE_META = "torch.distributed.checkpoint.metadata.StorageMeta";
const DCP_STORAGE_INFO = "torch.distributed.checkpoint.filesystem._StorageInfo";

const PATHLIB_POSIX = new Set([
  "pathlib.PosixPath",
  "pathlib.PurePosixPath",
  "pathlib.Path",
  "pathlib._local.PosixPath",
  "pathlib._local.PurePosixPath",
]);
const PATHLIB_WINDOWS = new Set([
  "pathlib.WindowsPath",
  "pathlib.PureWindowsPath",
  "pathlib._local.WindowsPath",
  "pathlib._local.PureWindowsPath",
]);

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const NAMED_LIMIT = 8;

const text = (node: PickleNode | undefined): string | undefined =>
  node?.kind === "str" ? node.value : undefined;

const stringList = (
  node: PickleNode | undefined,
  budget: ModelReportBudget,
): string[] | undefined => {
  if (node?.kind !== "list" && node?.kind !== "tuple") return undefined;
  const items: string[] = [];
  for (const item of node.items) {
    if (item.kind !== "str") return undefined;
    budget.charge(24 + 2 * item.value.length);
    items.push(item.value);
  }
  return items;
};

const dictEntries = (
  node: PickleNode | undefined,
  target: Map<string, PickleNode>,
): boolean => {
  if (node?.kind !== "dict") return false;
  for (const [key, value] of node.entries)
    if (key.kind === "str") target.set(key.value, value);
  return true;
};

const objectState = (call: PickleCall): Map<string, PickleNode> | undefined => {
  const state = new Map<string, PickleNode>();
  let found = false;
  for (const entry of call.states) {
    if (dictEntries(entry, state)) {
      found = true;
    } else if (entry.kind === "tuple" && entry.items.length === 2) {
      if (dictEntries(entry.items[0], state)) found = true;
      if (dictEntries(entry.items[1], state)) found = true;
    }
  }
  return found ? state : undefined;
};

const readSize = (node: PickleNode | undefined): bigint[] | undefined => {
  if (node?.kind !== "call" || calleeName(node.callable) !== "torch.Size")
    return undefined;
  if (node.args.kind !== "tuple" || node.args.items.length !== 1)
    return undefined;
  const seq = node.args.items[0];
  if (seq?.kind !== "tuple" && seq?.kind !== "list") return undefined;
  const dims: bigint[] = [];
  for (const item of seq.items) {
    const value = exactInt(item);
    if (value === undefined || value < 0n) return undefined;
    dims.push(value);
  }
  return dims;
};

const readDtypeName = (node: PickleNode | undefined): string | undefined => {
  if (node === undefined) return undefined;
  let dtypeNode: PickleNode | undefined;
  if (
    node.kind === "call" &&
    calleeName(node.callable) === DCP_TENSOR_PROPERTIES
  ) {
    for (let index = node.states.length - 1; index >= 0; index--) {
      const state = node.states[index]!;
      if (state.kind === "tuple" && state.items.length >= 1) {
        dtypeNode = state.items[0];
        break;
      }
      if (state.kind === "dict") {
        const entry = state.entries.find(
          ([key]) => key.kind === "str" && key.value === "dtype",
        );
        if (entry !== undefined) {
          dtypeNode = entry[1];
          break;
        }
      }
    }
  }
  return dtypeNode === undefined
    ? undefined
    : (calleeName(dtypeNode) ?? undefined);
};

const splitWindowsRoot = (path: string): { drive: string; rooted: boolean } => {
  if (/^[A-Za-z]:/u.test(path)) {
    const rest = path.slice(2);
    return {
      drive: path.slice(0, 2),
      rooted: rest.startsWith("\\") || rest.startsWith("/"),
    };
  }
  const unc = /^(\\\\[^\\]+\\[^\\]+)/u.exec(path);
  if (unc !== null) return { drive: unc[1]!, rooted: true };
  return {
    drive: "",
    rooted: path.startsWith("\\") || path.startsWith("/"),
  };
};

const joinWindowsParts = (parts: readonly string[]): string => {
  let result = parts[0]!;
  for (let index = 1; index < parts.length; index++) {
    const raw = parts[index]!;
    if (raw.length === 0) continue;
    const next = raw.replaceAll("/", "\\");
    const nextRoot = splitWindowsRoot(next);
    if (nextRoot.drive.length > 0) {
      result = next;
    } else if (nextRoot.rooted) {
      result = splitWindowsRoot(result).drive + next;
    } else if (
      result.length === 0 ||
      result.endsWith("\\") ||
      result.endsWith("/") ||
      /^[A-Za-z]:$/u.test(result)
    ) {
      result += next;
    } else {
      result += `\\${next}`;
    }
  }
  return result;
};

const joinPosixParts = (parts: readonly string[]): string => {
  let result = parts[0]!;
  for (let index = 1; index < parts.length; index++) {
    const next = parts[index]!;
    if (next.length === 0) continue;
    if (next.startsWith("/")) {
      result = next;
    } else if (result.endsWith("/")) {
      result += next;
    } else {
      result += `/${next}`;
    }
  }
  return result;
};

const readCheckpointId = (node: PickleNode | undefined): string | null => {
  if (node === undefined || node.kind === "none") return null;
  if (node.kind === "str") return node.value;
  if (node.kind !== "call") return null;
  const name = calleeName(node.callable);
  if (name === null) return null;
  const isWindows = PATHLIB_WINDOWS.has(name);
  if (!isWindows && !PATHLIB_POSIX.has(name)) return null;
  if (node.args.kind !== "tuple") return null;
  const parts: string[] = [];
  for (const item of node.args.items) {
    if (item.kind !== "str") return null;
    parts.push(item.value);
  }
  if (parts.length === 0) return ".";
  if (parts.length === 1) return parts[0]!;
  return isWindows ? joinWindowsParts(parts) : joinPosixParts(parts);
};

const readStorageMeta = (
  node: PickleNode | undefined,
  budget: ModelReportBudget,
): DistributedCheckpointFacts["storage_meta"] => {
  if (node === undefined || node.kind !== "call") return null;
  const name = calleeName(node.callable);
  const state = objectState(node);
  if (state === undefined) return null;
  if (
    name !== DCP_STORAGE_META &&
    !state.has("checkpoint_id") &&
    !state.has("save_id")
  )
    return null;
  const checkpoint_id = readCheckpointId(state.get("checkpoint_id"));
  const save_id = text(state.get("save_id")) ?? null;
  const load_id = text(state.get("load_id")) ?? null;
  budget.charge(
    128 +
      2 *
        ((checkpoint_id?.length ?? 0) +
          (save_id?.length ?? 0) +
          (load_id?.length ?? 0)),
  );
  const modules = stringList(state.get("modules"), budget) ?? [];
  return { checkpoint_id, save_id, load_id, modules };
};

const isDcpRoot = (
  root: PickleNode,
):
  | {
      readonly call: PickleCall;
      readonly state: Map<string, PickleNode>;
      readonly stateDict: Extract<PickleNode, { kind: "dict" }>;
      readonly storageData: Extract<PickleNode, { kind: "dict" }> | undefined;
    }
  | undefined => {
  if (root.kind !== "call") return undefined;
  const state = objectState(root);
  if (state === undefined) return undefined;
  const stateDict = state.get("state_dict_metadata");
  if (stateDict?.kind !== "dict") return undefined;
  if (
    stateDict.entries.length === 0 &&
    calleeName(root.callable) !== DCP_METADATA
  )
    return undefined;
  for (const [key, value] of stateDict.entries) {
    if (key.kind !== "str" || value.kind !== "call") return undefined;
    const entryClass = calleeName(value.callable);
    if (entryClass !== DCP_TENSOR_METADATA && entryClass !== DCP_BYTES_METADATA)
      return undefined;
  }
  const rawStorageData = state.get("storage_data");
  let storageData: Extract<PickleNode, { kind: "dict" }> | undefined;
  if (rawStorageData !== undefined && rawStorageData.kind !== "none") {
    if (rawStorageData.kind !== "dict") return undefined;
    for (const [, value] of rawStorageData.entries) {
      if (
        value.kind !== "call" ||
        calleeName(value.callable) !== DCP_STORAGE_INFO
      )
        return undefined;
    }
    storageData = rawStorageData;
  }
  return { call: root, state, stateDict, storageData };
};

class DiagnosticCounter {
  count = 0;
  readonly preview: string[] = [];

  record(label: string): void {
    this.count++;
    if (this.preview.length < NAMED_LIMIT) this.preview.push(label);
  }

  format(): string {
    const omitted = this.count - this.preview.length;
    const textList = this.preview.join(", ");
    return omitted > 0 ? `${textList}, and ${String(omitted)} more` : textList;
  }
}

export interface DistributedCheckpointReading {
  readonly facts: DistributedCheckpointFacts;
  readonly tensors: ModelTensor[];
  readonly limitations: string[];
}

export const readDistributedCheckpoint = (
  root: PickleNode,
  budget: ModelReportBudget,
): DistributedCheckpointReading | undefined => {
  const detected = isDcpRoot(root);
  if (detected === undefined) return undefined;
  const { call, state, stateDict, storageData } = detected;

  const rootClass = calleeName(call.callable);
  const version = text(state.get("version")) ?? null;
  const storageMeta = readStorageMeta(state.get("storage_meta"), budget);
  budget.charge(128 + 2 * ((rootClass?.length ?? 0) + (version?.length ?? 0)));

  const tensors: ModelTensor[] = [];
  const bytesEntries: string[] = [];
  const chunks: DistributedCheckpointFacts["chunks"] = [];
  const storages: DistributedCheckpointFacts["storages"] = [];
  const declaredFqns = new Set<string>();

  const unreadableTensors = new DiagnosticCounter();
  const unreadableChunks = new DiagnosticCounter();
  const rankMismatchChunks = new DiagnosticCounter();
  const outOfBoundsChunks = new DiagnosticCounter();
  const elementMismatchTensors = new DiagnosticCounter();
  const unreadableStorageRows = new DiagnosticCounter();
  const undeclaredStorageFqns = new DiagnosticCounter();

  for (const [keyNode, valueNode] of stateDict.entries) {
    const fqn = (keyNode as Extract<PickleNode, { kind: "str" }>).value;
    const entryCall = valueNode as PickleCall;
    const entryClass = calleeName(entryCall.callable);
    declaredFqns.add(fqn);

    if (entryClass === DCP_BYTES_METADATA) {
      budget.charge(32 + 2 * fqn.length);
      bytesEntries.push(fqn);
      continue;
    }

    const entryState = objectState(entryCall);
    const size = readSize(entryState?.get("size"));
    if (size === undefined) {
      unreadableTensors.record(fqn);
      continue;
    }

    const dtypeName = readDtypeName(entryState?.get("properties"));
    const known = dtypeName === undefined ? undefined : dtypeType(dtypeName);
    const numel = boundedProduct(size, MAX_SAFE);
    if (numel === null)
      throw modelCapacityFailure(
        "exact-offset",
        `DCP tensor ${fqn} element count exceeds exact host offset precision`,
      );
    const itemsize = known === undefined ? null : BigInt(known.itemsize);
    const byteLength =
      itemsize === null
        ? null
        : safe(numel * itemsize, `DCP tensor ${fqn} length`);

    budget.charge(256 + 2 * fqn.length + 24 * size.length);
    tensors.push({
      index: tensors.length,
      name: fqn,
      type: known?.dtype ?? dtypeName ?? "unknown",
      type_id: null,
      shape: size.map(String),
      data_offset: null,
      file_offset: null,
      byte_length: byteLength,
      parameter_count: numel.toString(),
      byte_length_state: byteLength === null ? "unknown" : "derived",
      storage_validation: "unknown",
      source_offset: entryCall.offset,
      source_length: 1,
      json_pointer: `/state_dict_metadata/${escapeJsonPointerToken(fqn)}`,
    });

    const chunksNode = entryState?.get("chunks");
    if (chunksNode === undefined) {
      if (numel !== 0n) elementMismatchTensors.record(fqn);
      continue;
    }
    if (chunksNode.kind !== "list" && chunksNode.kind !== "tuple") {
      unreadableChunks.record(fqn);
      continue;
    }

    let chunksComparable = true;
    let chunkTotal = 0n;
    for (const chunkNode of chunksNode.items) {
      if (
        chunkNode.kind !== "call" ||
        calleeName(chunkNode.callable) !== DCP_CHUNK_METADATA
      ) {
        unreadableChunks.record(fqn);
        chunksComparable = false;
        continue;
      }
      const chunkState = objectState(chunkNode);
      const offsets = readSize(chunkState?.get("offsets"));
      const sizes = readSize(chunkState?.get("sizes"));
      if (offsets === undefined || sizes === undefined) {
        unreadableChunks.record(fqn);
        chunksComparable = false;
        continue;
      }
      budget.charge(96 + 2 * fqn.length + 24 * (offsets.length + sizes.length));
      chunks.push({
        index: chunks.length,
        fqn,
        offsets: offsets.map(String),
        sizes: sizes.map(String),
      });
      if (offsets.length !== size.length || sizes.length !== size.length) {
        rankMismatchChunks.record(fqn);
        chunksComparable = false;
        continue;
      }
      for (let axis = 0; axis < size.length; axis++) {
        if (offsets[axis]! + sizes[axis]! > size[axis]!) {
          outOfBoundsChunks.record(fqn);
          break;
        }
      }
      const chunkNumel = boundedProduct(sizes, MAX_SAFE);
      if (chunkNumel === null) {
        chunksComparable = false;
      } else {
        chunkTotal += chunkNumel;
      }
    }
    if (chunksComparable && chunkTotal !== numel)
      elementMismatchTensors.record(fqn);
  }

  if (storageData !== undefined) {
    for (const [keyNode, valueNode] of storageData.entries) {
      if (
        keyNode.kind !== "call" ||
        calleeName(keyNode.callable) !== DCP_METADATA_INDEX
      ) {
        unreadableStorageRows.record("<non-MetadataIndex key>");
        continue;
      }
      const keyState = objectState(keyNode);
      const fqn = text(keyState?.get("fqn"));
      if (fqn === undefined) {
        unreadableStorageRows.record("<missing fqn>");
        continue;
      }
      const offsetNode = keyState?.get("offset");
      let chunkOffset: bigint[] | null = null;
      if (offsetNode !== undefined && offsetNode.kind !== "none") {
        const parsed = readSize(offsetNode);
        if (parsed === undefined) {
          unreadableStorageRows.record(fqn);
          continue;
        }
        chunkOffset = parsed;
      }
      const indexNode = keyState?.get("index");
      let chunkIndex: number | null = null;
      if (indexNode !== undefined && indexNode.kind !== "none") {
        const parsed = exactInt(indexNode);
        if (parsed === undefined || parsed < 0n || parsed > MAX_SAFE) {
          unreadableStorageRows.record(fqn);
          continue;
        }
        chunkIndex = Number(parsed);
      }
      const infoState = objectState(valueNode as PickleCall);
      const relativePath = text(infoState?.get("relative_path"));
      const byteOffset = exactInt(infoState?.get("offset"));
      const byteLength = exactInt(infoState?.get("length"));
      if (
        relativePath === undefined ||
        byteOffset === undefined ||
        byteOffset < 0n ||
        byteOffset > MAX_SAFE ||
        byteLength === undefined ||
        byteLength < 0n ||
        byteLength > MAX_SAFE
      ) {
        unreadableStorageRows.record(fqn);
        continue;
      }
      if (!declaredFqns.has(fqn)) undeclaredStorageFqns.record(fqn);
      budget.charge(
        160 +
          2 * (fqn.length + relativePath.length) +
          24 * (chunkOffset?.length ?? 0),
      );
      const rawTransforms = infoState?.get("transform_descriptors");
      const transformDescriptors =
        rawTransforms === undefined || rawTransforms.kind === "none"
          ? null
          : (stringList(rawTransforms, budget) ?? null);
      storages.push({
        index: storages.length,
        fqn,
        chunk_offset: chunkOffset === null ? null : chunkOffset.map(String),
        chunk_index: chunkIndex,
        relative_path: relativePath,
        offset: Number(byteOffset),
        length: Number(byteLength),
        transform_descriptors: transformDescriptors,
      });
    }
  }

  const disambiguated = disambiguateTensorNames(tensors);
  const limitations: string[] = [
    "Declared torch.distributed.checkpoint metadata was read statically from this .metadata pickle. Sibling .distcp shard files were not opened, so relative paths, byte offsets, lengths and chunk contents were not verified.",
  ];
  if (disambiguated > 0)
    limitations.push(
      `${String(disambiguated)} DCP tensor declaration(s) share a decoded JavaScript string name with another distinct Python key; their names are #<index> and json_pointer is null.`,
    );
  if (unreadableTensors.count > 0)
    limitations.push(
      `DCP state_dict_metadata contains ${String(unreadableTensors.count)} tensor declaration(s) whose global size could not be read: ${unreadableTensors.format()}.`,
    );
  if (unreadableChunks.count > 0)
    limitations.push(
      `DCP metadata contains ${String(unreadableChunks.count)} unreadable chunk declaration(s) for: ${unreadableChunks.format()}.`,
    );
  if (rankMismatchChunks.count > 0)
    limitations.push(
      `DCP metadata contains ${String(rankMismatchChunks.count)} chunk declaration(s) whose rank does not match the tensor's global size: ${rankMismatchChunks.format()}.`,
    );
  if (outOfBoundsChunks.count > 0)
    limitations.push(
      `DCP metadata contains ${String(outOfBoundsChunks.count)} chunk declaration(s) extending past the tensor's global size: ${outOfBoundsChunks.format()}.`,
    );
  if (elementMismatchTensors.count > 0)
    limitations.push(
      `DCP metadata declares ${String(elementMismatchTensors.count)} tensor(s) whose chunk element counts do not sum to the global element count: ${elementMismatchTensors.format()}.`,
    );
  if (unreadableStorageRows.count > 0)
    limitations.push(
      `DCP storage_data contains ${String(unreadableStorageRows.count)} unreadable storage row(s): ${unreadableStorageRows.format()}.`,
    );
  if (undeclaredStorageFqns.count > 0)
    limitations.push(
      `DCP storage_data references ${String(undeclaredStorageFqns.count)} row(s) whose fqn is not declared in state_dict_metadata: ${undeclaredStorageFqns.format()}.`,
    );

  return {
    facts: {
      root_class: rootClass,
      version,
      storage_meta: storageMeta,
      bytes_entries: bytesEntries,
      chunks,
      storages,
    },
    tensors,
    limitations,
  };
};
