import { incrementCount } from "../domain/valueCounts.js";
import { boundedList } from "../domain/boundedList.js";
import { escapeJsonPointerToken } from "../domain/jsonPointer.js";
import type {
  ModelTensor,
  PickleFacts,
  PytorchFacts,
} from "../domain/model/modelArtifact.js";
import {
  modelCapacityFailure,
  rejectModel,
  type ModelReportBudget,
} from "./ModelFormat.js";
import {
  calleeName,
  exactInt,
  pickleOpcodeName,
  type PickleCall,
  type PickleNode,
  type PickleWalker,
} from "../domain/pickle/PickleWalker.js";

type StreamRole = PickleFacts["streams"][number]["role"];
type PytorchStorage = PytorchFacts["storages"][number];

export interface WalkedStream {
  readonly walker: PickleWalker;
  readonly role: StreamRole;
  readonly length: number;
}

interface ElementType {
  readonly dtype: string;
  readonly itemsize: number;
}

const DTYPE_ITEMSIZES: Readonly<Record<string, number>> = {
  float64: 8,
  float32: 4,
  float16: 2,
  bfloat16: 2,
  int64: 8,
  int32: 4,
  int16: 2,
  int8: 1,
  uint8: 1,
  bool: 1,
  complex128: 16,
  complex64: 8,
  complex32: 4,
  qint8: 1,
  quint8: 1,
  qint32: 4,
  quint4x2: 1,
  quint2x4: 1,
  uint16: 2,
  uint32: 4,
  uint64: 8,
  float8_e5m2: 1,
  float8_e4m3fn: 1,
  float8_e5m2fnuz: 1,
  float8_e4m3fnuz: 1,
  float8_e8m0fnu: 1,
  float4_e2m1fn_x2: 1,
  bits8: 1,
  bits16: 2,
  bits1x8: 1,
  bits2x4: 1,
  bits4x2: 1,
};

const STORAGE_DTYPES: Readonly<Record<string, string>> = {
  DoubleStorage: "float64",
  FloatStorage: "float32",
  HalfStorage: "float16",
  BFloat16Storage: "bfloat16",
  LongStorage: "int64",
  IntStorage: "int32",
  ShortStorage: "int16",
  CharStorage: "int8",
  ByteStorage: "uint8",
  BoolStorage: "bool",
  ComplexDoubleStorage: "complex128",
  ComplexFloatStorage: "complex64",
  QInt8Storage: "qint8",
  QUInt8Storage: "quint8",
  QInt32Storage: "qint32",
  QUInt4x2Storage: "quint4x2",
  QUInt2x4Storage: "quint2x4",
  UntypedStorage: "uint8",
};

const elementType = (dtype: string): ElementType | undefined =>
  Object.hasOwn(DTYPE_ITEMSIZES, dtype)
    ? { dtype, itemsize: DTYPE_ITEMSIZES[dtype]! }
    : undefined;

const dtypeType = (name: string): ElementType | undefined => {
  const dtype = /^torch\.([a-z0-9_]+)$/u.exec(name)?.[1];
  return dtype === undefined ? undefined : elementType(dtype);
};

const storageType = (name: string | null): ElementType | undefined => {
  if (name === null) return undefined;
  const key =
    name === "torch.storage.UntypedStorage"
      ? "UntypedStorage"
      : /^torch\.(?:cuda\.)?([A-Za-z0-9_]+)$/u.exec(name)?.[1];
  return key !== undefined && Object.hasOwn(STORAGE_DTYPES, key)
    ? elementType(STORAGE_DTYPES[key]!)
    : undefined;
};

const REBUILD_QTENSOR = "torch._utils._rebuild_qtensor";
const REBUILD_TENSOR_V3 = "torch._utils._rebuild_tensor_v3";
const REBUILD_FROM_TYPE_V2 = "torch._tensor._rebuild_from_type_v2";
const TENSOR_REBUILDERS = new Set([
  REBUILD_TENSOR_V3,
  "torch._utils._rebuild_tensor_v2",
  "torch._utils._rebuild_tensor",
]);
const REBUILD_PARAMETER_WITH_STATE =
  "torch._utils._rebuild_parameter_with_state";
const PARAMETER_REBUILDERS = new Set([
  "torch._utils._rebuild_parameter",
  REBUILD_PARAMETER_WITH_STATE,
]);
const UNREAD_REBUILDERS = new Set([
  REBUILD_QTENSOR,
  "torch._utils._rebuild_sparse_tensor",
  "torch._utils._rebuild_nested_tensor",
  "torch._utils._rebuild_meta_tensor_no_storage",
  "torch._utils._rebuild_wrapper_subclass",
  "torch._utils._rebuild_device_tensor_from_cpu_tensor",
  "torch._utils._rebuild_device_tensor_from_numpy",
  REBUILD_FROM_TYPE_V2,
]);
const REBUILD_ARGUMENTS = new Set([
  "torch.Tensor",
  "torch.serialization._get_layout",
  "torch.per_tensor_affine",
  "torch.per_tensor_symmetric",
  "torch.per_channel_affine",
  "torch.per_channel_symmetric",
  "torch.per_channel_affine_float_qparams",
]);
const ORDERED_DICT = "collections.OrderedDict";

export const isAllowListedCallable = (name: string | null): boolean =>
  name !== null &&
  (name === ORDERED_DICT ||
    name === "torch.Size" ||
    TENSOR_REBUILDERS.has(name) ||
    PARAMETER_REBUILDERS.has(name) ||
    UNREAD_REBUILDERS.has(name) ||
    REBUILD_ARGUMENTS.has(name) ||
    storageType(name) !== undefined ||
    dtypeType(name) !== undefined);

const NAMED_LIMIT = 8;

type CallableGroup = PickleFacts["callables"][number];

const listedGroups = (
  groups: readonly CallableGroup[],
  label: (group: CallableGroup) => string,
): string => {
  const shown = boundedList(groups, NAMED_LIMIT);
  const listed = shown.items
    .map(
      (group) =>
        `${label(group)} (stream ${String(group.first_stream)}, offset ${String(group.first_offset)})`,
    )
    .join(", ");
  return shown.omitted > 0
    ? `${listed}, and ${String(shown.omitted)} more listed in pickle.callables`
    : listed;
};

const callableLimitations = (groups: readonly CallableGroup[]): string[] => {
  const limitations: string[] = [];
  const foreign = groups.filter(
    (group) => group.name !== null && !group.allow_listed,
  );
  if (foreign.length > 0)
    limitations.push(
      `Loading this file with an unrestricted unpickler would import or call ${String(foreign.length)} callable(s) outside the tensor-rebuild allow-list: ${listedGroups(foreign, (group) => String(group.name))}. REA recorded these references without importing or calling them.`,
    );
  const extensions = groups.filter(
    (group) => group.extension_code !== undefined,
  );
  if (extensions.length > 0)
    limitations.push(
      `The pickle states ${String(extensions.length)} callable(s) by copyreg extension code instead of by name: ${listedGroups(extensions, (group) => `code ${String(group.extension_code)}`)}. An unpickler looks each code up in its own process's copyreg extension registry, then imports and calls the callable registered there, or refuses the file when the code is unregistered; the file does not say which callable that is.`,
    );
  return limitations;
};

export const pickleFacts = (
  streams: readonly WalkedStream[],
  budget: ModelReportBudget,
): { facts: PickleFacts; limitations: string[] } => {
  const opcodes = new Map<number, number>();
  const references: PickleFacts["references"] = [];
  const callables = new Map<string, PickleFacts["callables"][number]>();
  streams.forEach(({ walker }, stream) => {
    for (const [code, count] of walker.opcodes)
      opcodes.set(code, (opcodes.get(code) ?? 0) + count);
    for (const reference of walker.references) {
      const charge =
        96 +
        2 * (reference.name?.length ?? 0) +
        (reference.extensionCode === null ? 0 : 32);
      budget.charge(charge);
      const allow_listed = isAllowListedCallable(reference.name);
      const extension =
        reference.extensionCode === null
          ? {}
          : { extension_code: reference.extensionCode };
      references.push({
        index: references.length,
        stream,
        offset: reference.offset,
        opcode: reference.opcode,
        name: reference.name,
        ...extension,
        allow_listed,
      });
      const key =
        reference.name !== null
          ? `name:${reference.name}`
          : reference.extensionCode !== null
            ? `extension:${String(reference.extensionCode)}`
            : "unstated";
      const group = callables.get(key);
      if (group === undefined) {
        budget.charge(charge);
        callables.set(key, {
          name: reference.name,
          ...extension,
          allow_listed,
          references: 1,
          first_stream: stream,
          first_offset: reference.offset,
        });
      } else group.references++;
    }
  });
  const limitations = [
    "Pickle values were modeled statically: no module was imported, no callable was run and no object was constructed. The allow-list marks callables PyTorch writes to rebuild tensors and state dicts; it is not a safety verdict.",
    ...callableLimitations([...callables.values()]),
  ];
  for (const [index, { walker }] of streams.entries())
    if (walker.trailingValues > 0)
      limitations.push(
        `Pickle stream ${String(index)} left ${String(walker.trailingValues)} value(s) on the stack at STOP; an unpickler ignores them.`,
      );
  return {
    facts: {
      streams: streams.map(({ walker, role, length }, index) => ({
        index,
        role,
        member: walker.site.member,
        file_offset: walker.site.fileOffset,
        length,
        protocol: walker.protocol,
        opcode_count: walker.opcodeCount,
        persistent_ids: walker.persistentIds,
        trailing_values: walker.trailingValues,
      })),
      opcodes: [...opcodes]
        .sort(([left], [right]) => left - right)
        .map(([code, count]) => ({
          opcode: pickleOpcodeName(code),
          code,
          count,
        })),
      references,
      callables: [...callables.values()],
    },
    limitations,
  };
};

const text = (node: PickleNode | undefined): string | undefined =>
  node?.kind === "str" ? node.value : undefined;

const tupleItems = (node: PickleNode | undefined): PickleNode[] | undefined =>
  node?.kind === "tuple" ? node.items : undefined;

const countsCache = new WeakMap<PickleNode, bigint[] | undefined>();

const counts = (node: PickleNode | undefined): bigint[] | undefined => {
  if (node === undefined) return undefined;
  const cached = countsCache.get(node);
  if (cached !== undefined || countsCache.has(node)) return cached;
  const items = tupleItems(node);
  const values = items?.map(exactInt);
  const result =
    values !== undefined &&
    values.every((value) => value !== undefined && value >= 0n)
      ? (values as bigint[])
      : undefined;
  countsCache.set(node, result);
  return result;
};

export interface StorageReference {
  readonly key: string;
  readonly storageType: string | null;
  readonly location: string | null;
  readonly elementCount: bigint | null;
}

export const storageReference = (
  node: PickleNode,
): StorageReference | undefined => {
  if (node.kind !== "persistent") return undefined;
  const items = tupleItems(node.pid);
  if (items === undefined || text(items[0]) !== "storage") return undefined;
  const key = text(items[2]);
  if (key === undefined) return undefined;
  const type = items[1];
  const elements = exactInt(items[4]);
  return {
    key,
    storageType: type === undefined ? null : calleeName(type),
    location: text(items[3]) ?? null,
    elementCount: elements !== undefined && elements >= 0n ? elements : null,
  };
};

interface TensorCall {
  readonly call: PickleCall;
  readonly storage: StorageReference;
  readonly storageOffset: bigint;
  readonly shape: bigint[];
  readonly stride: bigint[];
  readonly dtype: string | null;
}

interface NestedPart {
  readonly owner: PickleCall;
  readonly child: PickleNode;
}

interface TensorReading {
  readonly tensor: TensorCall | null;
  readonly nested: readonly NestedPart[];
}

const UNINTERPRETABLE_TENSOR: TensorReading = { tensor: null, nested: [] };

const readQuantizer = (
  args: readonly PickleNode[] | undefined,
  storage: StorageReference | undefined,
): PickleNode | undefined => {
  if (args?.length !== 7) return undefined;
  const type = storageType(storage?.storageType ?? null)?.dtype;
  if (type !== "qint8" && type !== "quint8" && type !== "qint32")
    return undefined;
  const quantizer = args[4];
  const params = tupleItems(quantizer);
  if (params?.[0] === undefined) return undefined;
  const scheme = calleeName(params[0]);
  if (scheme === "torch.per_tensor_affine")
    return params.length === 3 ? quantizer : undefined;
  if (
    (scheme === "torch.per_channel_affine" ||
      scheme === "torch.per_channel_affine_float_qparams") &&
    params.length === 4
  )
    return quantizer;
  return undefined;
};

const readsRebuilder = (name: string | null): name is string =>
  name !== null && (name === REBUILD_QTENSOR || TENSOR_REBUILDERS.has(name));

const plainTensorRebuild = (args: PickleNode[] | undefined) => {
  const [callable, type, rebuildArgs, attributes] = args ?? [];
  const rebuilder = callable === undefined ? null : calleeName(callable);
  return type !== undefined &&
    calleeName(type) === "torch.Tensor" &&
    readsRebuilder(rebuilder)
    ? { rebuilder, args: tupleItems(rebuildArgs), attributes }
    : undefined;
};

const readTensor = (
  node: PickleNode,
  memo: Map<PickleNode, TensorReading | undefined>,
): TensorReading | undefined => {
  if (node.kind !== "call") return undefined;
  const wrappers: PickleCall[] = [];
  let current: PickleNode = node;
  let reading: TensorReading | undefined;
  for (;;) {
    if (memo.has(current)) {
      reading = memo.get(current);
      break;
    }
    if (current.kind !== "call") break;
    const name = calleeName(current.callable);
    const args = tupleItems(current.args);
    if (name !== null && PARAMETER_REBUILDERS.has(name)) {
      const data = args?.[0];
      wrappers.push(current);
      if (data === undefined) break;
      current = data;
      continue;
    }
    const plain =
      name === REBUILD_FROM_TYPE_V2 ? plainTensorRebuild(args) : undefined;
    const rebuilder = plain?.rebuilder ?? name;
    if (!readsRebuilder(rebuilder)) {
      memo.set(current, undefined);
      break;
    }
    reading = rebuildCall(
      current,
      plain === undefined ? args : plain.args,
      rebuilder,
      plain?.attributes,
    );
    memo.set(current, reading);
    break;
  }
  if (wrappers.length > 0) reading ??= UNINTERPRETABLE_TENSOR;
  for (let index = wrappers.length - 1; index >= 0; index--) {
    const wrapper = wrappers[index]!;
    if (reading?.tensor)
      reading = { ...reading, tensor: { ...reading.tensor, call: wrapper } };
    memo.set(wrapper, reading);
  }
  return reading;
};

const rebuildCall = (
  call: PickleCall,
  args: PickleNode[] | undefined,
  rebuilder: string,
  attributes: PickleNode | undefined,
): TensorReading | undefined => {
  const storage =
    args?.[0] === undefined ? undefined : storageReference(args[0]);
  const quantizer =
    rebuilder === REBUILD_QTENSOR ? readQuantizer(args, storage) : undefined;
  if (rebuilder === REBUILD_QTENSOR && quantizer === undefined)
    return undefined;
  const storageOffset = exactInt(args?.[1]);
  const shape = counts(args?.[2]);
  const stride = counts(args?.[3]);
  const dtype =
    rebuilder !== REBUILD_TENSOR_V3
      ? null
      : args?.[6] === undefined
        ? undefined
        : (calleeName(args[6]) ?? undefined);
  const tensor =
    storage === undefined ||
    storageOffset === undefined ||
    storageOffset < 0n ||
    shape === undefined ||
    stride === undefined ||
    shape.length !== stride.length ||
    dtype === undefined
      ? null
      : { call, storage, storageOffset, shape, stride, dtype };
  const nested = [quantizer, attributes].flatMap((child) =>
    child === undefined ? [] : [{ owner: call, child }],
  );
  return { tensor, nested };
};

const collectParameterStates = (
  node: PickleNode,
  visited: Set<PickleNode>,
  collect: (state: PickleNode) => void,
): void => {
  let current: PickleNode | undefined = node;
  while (current?.kind === "call" && !visited.has(current)) {
    const name = calleeName(current.callable);
    if (name === null || !PARAMETER_REBUILDERS.has(name)) return;
    visited.add(current);
    const args = tupleItems(current.args);
    const state = args?.[3];
    if (name === REBUILD_PARAMETER_WITH_STATE && state !== undefined)
      collect(state);
    current = args?.[0];
  }
};

type Edge = { readonly parent: PickleNode; readonly label: string | null };

const keyLabel = (key: PickleNode): string | null =>
  key.kind === "str"
    ? key.value
    : key.kind === "int" && key.value !== null
      ? key.value.toString()
      : null;

const valueChildren = (
  node: PickleNode,
  collectKey: (key: PickleNode) => void,
): [PickleNode, string | null][] => {
  switch (node.kind) {
    case "dict":
      return node.entries.map(([key, value]) => {
        collectKey(key);
        return [value, keyLabel(key)];
      });
    case "list":
    case "tuple":
      return node.items.map((item, index) => [item, String(index)]);
    case "set":
      return node.items.map((item) => [item, null]);
    case "call": {
      const keyed = node.mapping && node.items.length === 0;
      return [
        ...(keyed ? [] : [[node.args, null] as [PickleNode, null]]),
        ...node.items.map((item): [PickleNode, null] => [item, null]),
        ...node.entries.map(([key, value]): [PickleNode, string | null] => {
          collectKey(key);
          return [value, keyed ? keyLabel(key) : null];
        }),
        ...node.states.map((state): [PickleNode, null] => [state, null]),
      ];
    }
    default:
      return [];
  }
};

export interface PlacedTensor {
  readonly tensor: TensorCall;
  readonly path: string[] | undefined;
}

interface PathState {
  readonly named: boolean;
  readonly length: number;
}

export const placeTensors = (
  root: PickleNode,
  budget: ModelReportBudget,
): {
  tensors: PlacedTensor[];
  uninterpretable: number;
  unread: ReadonlyMap<string, number>;
} => {
  const indegree = new Map<PickleNode, number>();
  const parents = new Map<PickleNode, Edge>();
  const readings = new Map<PickleNode, TensorReading | undefined>();
  const found: TensorCall[] = [];
  let uninterpretable = 0;
  const unread = new Map<string, number>();
  const expanded = new Set<PickleNode>();
  const visitedParts = new Set<NestedPart>();
  const pending: PickleNode[] = [];
  const unplacedRoots = new Set<PickleNode>();
  const visitedParameters = new Set<PickleNode>();
  const enqueue = (node: PickleNode): void => {
    if (expanded.has(node)) return;
    expanded.add(node);
    pending.push(node);
  };
  const collectUnplaced = (node: PickleNode): void => {
    if (expanded.has(node)) return;
    if (
      node.kind === "call" ||
      node.kind === "dict" ||
      node.kind === "list" ||
      node.kind === "set" ||
      node.kind === "tuple"
    )
      unplacedRoots.add(node);
  };
  const visitChild = (
    parent: PickleNode,
    child: PickleNode,
    label: string | null,
    recordPlacement: boolean,
  ): void => {
    if (recordPlacement) {
      indegree.set(child, (indegree.get(child) ?? 0) + 1);
      if (!parents.has(child)) parents.set(child, { parent, label });
    }
    enqueue(child);
  };
  const walk = (recordPlacement: boolean): void => {
    while (pending.length > 0) {
      const node = pending.pop()!;
      collectParameterStates(node, visitedParameters, collectUnplaced);
      const reading = readTensor(node, readings);
      if (reading !== undefined) {
        const { tensor, nested } = reading;
        for (const part of nested) {
          if (visitedParts.has(part)) continue;
          visitedParts.add(part);
          visitChild(part.owner, part.child, null, recordPlacement);
        }
        if (tensor === null) uninterpretable++;
        else found.push(tensor);
        continue;
      }
      const callee = node.kind === "call" ? calleeName(node.callable) : null;
      if (callee !== null && UNREAD_REBUILDERS.has(callee))
        unread.set(callee, (unread.get(callee) ?? 0) + 1);
      for (const [child, label] of valueChildren(node, collectUnplaced))
        visitChild(node, child, label, recordPlacement);
    }
  };
  enqueue(root);
  walk(true);
  for (const unplaced of unplacedRoots) {
    enqueue(unplaced);
    walk(false);
  }
  unplacedRoots.clear();
  const states = new Map<PickleNode, PathState>([
    [root, { named: (indegree.get(root) ?? 0) === 0, length: -1 }],
  ]);
  const resolve = (start: PickleNode): PathState => {
    const chain: PickleNode[] = [];
    let current = start;
    let state: PathState | undefined;
    for (;;) {
      state = states.get(current);
      if (state !== undefined) break;
      const edge = parents.get(current);
      if (
        edge === undefined ||
        edge.label === null ||
        (indegree.get(current) ?? 0) !== 1
      ) {
        state = { named: false, length: 0 };
        states.set(current, state);
        break;
      }
      chain.push(current);
      current = edge.parent;
    }
    for (let index = chain.length - 1; index >= 0; index--) {
      const node = chain[index]!;
      const label = parents.get(node)!.label!;
      state = state.named
        ? { named: true, length: state.length + 1 + label.length }
        : { named: false, length: 0 };
      states.set(node, state);
    }
    return state;
  };
  found.sort((left, right) => left.call.offset - right.call.offset);
  const tensors = found.map((tensor): PlacedTensor => {
    if (tensor.call === root) return { tensor, path: undefined };
    const state = resolve(tensor.call);
    if (!state.named) return { tensor, path: undefined };
    budget.charge(4 * state.length);
    const path: string[] = [];
    for (let current: PickleNode = tensor.call; current !== root;) {
      const edge: Edge = parents.get(current)!;
      path.push(edge.label!);
      current = edge.parent;
    }
    path.reverse();
    return { tensor, path };
  });
  return { tensors, uninterpretable, unread };
};

export interface StorageRecord {
  readonly record: string | null;
  readonly recordBytes: number | null;
  readonly fileOffset: number | null;
  readonly declaredElements: bigint | null;
}

const safe = (value: bigint, what: string): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw modelCapacityFailure(
      "exact-offset",
      `PyTorch ${what} exceeds exact host offset precision`,
    );
  return Number(value);
};

export const storageRows = (
  references: readonly StorageReference[],
  record: (key: string) => StorageRecord | undefined,
  budget: ModelReportBudget,
): Map<string, PytorchStorage> => {
  const rows = new Map<string, PytorchStorage>();
  for (const reference of references) {
    const { key, storageType: type, location, elementCount } = reference;
    if (rows.has(key)) continue;
    budget.charge(256 + 2 * (key.length + (type?.length ?? 0)));
    const known = storageType(type);
    const source = record(key);
    const byteLength =
      known === undefined || elementCount === null
        ? null
        : safe(elementCount * BigInt(known.itemsize), "storage length");
    const recordBytes = source?.recordBytes ?? null;
    if (
      source?.record != null &&
      recordBytes !== null &&
      byteLength !== null &&
      recordBytes !== byteLength
    )
      rejectModel(
        `PyTorch storage ${key} record ${source.record} has ${String(recordBytes)} bytes; its persistent ID declares ${String(byteLength)} bytes`,
        { field: source.record },
      );
    const consistent =
      byteLength !== null &&
      ((recordBytes !== null && recordBytes === byteLength) ||
        (source?.declaredElements != null &&
          source.declaredElements === elementCount));
    rows.set(key, {
      index: rows.size,
      key,
      storage_type: type,
      dtype: known?.dtype ?? null,
      location,
      element_count: elementCount?.toString() ?? null,
      byte_length: byteLength,
      record: source?.record ?? null,
      record_bytes: recordBytes,
      file_offset: source?.fileOffset ?? null,
      validation: consistent ? "consistent" : "unknown",
    });
  }
  return rows;
};

const boundedProduct = (
  values: readonly bigint[],
  cap: bigint,
): bigint | null => {
  let product = 1n;
  for (const value of values) {
    if (value === 0n) return 0n;
    if (product > cap / value) return null;
    product *= value;
  }
  return product;
};

export const tensorRows = (
  tensors: readonly PlacedTensor[],
  storages: ReadonlyMap<string, PytorchStorage>,
  budget: ModelReportBudget,
): { rows: ModelTensor[]; unnamed: number } => {
  let unnamed = 0;
  const countsByName = new Map<string, number>();
  const rows: ModelTensor[] = tensors.map(({ tensor, path }, index) => {
    const storage = storages.get(tensor.storage.key)!;
    const stored = storageType(storage.storage_type);
    const known = tensor.dtype === null ? stored : dtypeType(tensor.dtype);
    const elements =
      storage.element_count === null ? null : BigInt(storage.element_count);
    let capacity: bigint | null = null;
    let extent = "";
    if (elements !== null && tensor.dtype === null) {
      capacity = elements;
      extent = `${String(elements)}-element storage`;
    } else if (
      elements !== null &&
      stored !== undefined &&
      known !== undefined
    ) {
      const bytes = elements * BigInt(stored.itemsize);
      capacity = bytes / BigInt(known.itemsize);
      extent = `${String(bytes)}-byte storage`;
    }
    const numel = boundedProduct(tensor.shape, BigInt(Number.MAX_SAFE_INTEGER));
    if (numel === null)
      throw modelCapacityFailure(
        "exact-offset",
        "PyTorch tensor element count exceeds exact host offset precision",
      );
    let span = 0n;
    if (numel !== 0n) {
      span = 1n;
      const spanCap = capacity ?? BigInt(Number.MAX_SAFE_INTEGER);
      for (let axis = 0; axis < tensor.shape.length; axis++) {
        const term = (tensor.shape[axis]! - 1n) * tensor.stride[axis]!;
        if (term > spanCap - span) {
          if (capacity !== null)
            rejectModel(
              `PyTorch tensor ${path?.join(".") ?? `#${String(index)}`} extends past its ${extent} ${storage.key}`,
              { offset: tensor.call.offset },
            );
          throw modelCapacityFailure(
            "exact-offset",
            "PyTorch tensor span exceeds exact host offset precision",
          );
        }
        span += term;
      }
    }
    if (
      capacity !== null &&
      numel !== 0n &&
      tensor.storageOffset + span > capacity
    )
      rejectModel(
        `PyTorch tensor ${path?.join(".") ?? `#${String(index)}`} extends past its ${extent} ${storage.key}`,
        { offset: tensor.call.offset },
      );
    if (
      elements === null &&
      numel !== 0n &&
      known !== undefined &&
      storage.record_bytes !== null &&
      tensor.storageOffset + span >
        BigInt(storage.record_bytes) / BigInt(known.itemsize)
    )
      rejectModel(
        `PyTorch tensor ${path?.join(".") ?? `#${String(index)}`} extends past its ${String(storage.record_bytes)}-byte storage record ${storage.key}`,
        { offset: tensor.call.offset },
      );
    const itemsize = known === undefined ? null : BigInt(known.itemsize);
    const dataOffset =
      itemsize === null
        ? null
        : safe(tensor.storageOffset * itemsize, "tensor offset");
    const name = path?.join(".") ?? `#${String(index)}`;
    budget.charge(256 + 2 * name.length + 24 * tensor.shape.length);
    incrementCount(countsByName, name);
    if (path === undefined) unnamed++;
    return {
      index,
      name,
      type:
        tensor.dtype === null
          ? (storage.dtype ?? storage.storage_type ?? "unknown")
          : (known?.dtype ?? tensor.dtype),
      type_id: null,
      shape: tensor.shape.map(String),
      data_offset: dataOffset,
      file_offset:
        storage.file_offset === null || dataOffset === null
          ? null
          : storage.file_offset + dataOffset,
      byte_length:
        itemsize === null ? null : safe(span * itemsize, "tensor length"),
      parameter_count: numel.toString(),
      byte_length_state: itemsize === null ? "unknown" : "derived",
      storage_validation:
        known !== undefined && storage.validation === "consistent"
          ? "consistent"
          : "unknown",
      source_offset: tensor.call.offset,
      source_length: 1,
      json_pointer:
        path === undefined
          ? null
          : `/${path.map(escapeJsonPointerToken).join("/")}`,
    };
  });
  const used = new Set<string>();
  for (const [name, count] of countsByName) if (count === 1) used.add(name);
  for (const row of rows) {
    if (row.json_pointer === null || (countsByName.get(row.name) ?? 0) === 1)
      continue;
    let candidate = `#${String(row.index)}`;
    while (used.has(candidate)) candidate = `#${candidate}`;
    used.add(candidate);
    row.name = candidate;
    row.json_pointer = null;
    unnamed++;
  }
  return { rows, unnamed };
};

export const STORAGE_ITEMSIZE = (type: string | null): number | null =>
  storageType(type)?.itemsize ?? null;
