import { crc32 } from "node:zlib";

export const op = {
  proto: (version: number) => Buffer.of(0x80, version),
  stop: Buffer.from("."),
  mark: Buffer.from("("),
  tuple: Buffer.from("t"),
  tuple1: Buffer.of(0x85),
  tuple2: Buffer.of(0x86),
  emptyTuple: Buffer.from(")"),
  emptyDict: Buffer.from("}"),
  emptyList: Buffer.from("]"),
  setitems: Buffer.from("u"),
  setitem: Buffer.from("s"),
  appends: Buffer.from("e"),
  reduce: Buffer.from("R"),
  build: Buffer.from("b"),
  binpersid: Buffer.from("Q"),
  newFalse: Buffer.of(0x89),
  newTrue: Buffer.of(0x88),
  none: Buffer.from("N"),
  global: (module: string, name: string) =>
    Buffer.from(`c${module}\n${name}\n`),
  stackGlobal: Buffer.of(0x93),
  memoize: Buffer.of(0x94),
  unicode: (text: string) => {
    const bytes = Buffer.from(text);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return Buffer.concat([Buffer.from("X"), length, bytes]);
  },
  shortUnicode: (text: string) => {
    const bytes = Buffer.from(text);
    return Buffer.concat([Buffer.of(0x8c, bytes.length), bytes]);
  },
  int: (value: number) => {
    if (value >= 0 && value < 256) return Buffer.of(0x4b, value);
    const bytes = Buffer.alloc(5);
    bytes[0] = 0x4a;
    bytes.writeInt32LE(value, 1);
    return bytes;
  },
  long1: (value: bigint) => {
    const bytes: number[] = [];
    let rest = value;
    while (rest > 0n || bytes.length === 0 || (bytes.at(-1)! & 0x80) !== 0) {
      bytes.push(Number(rest & 0xffn));
      rest >>= 8n;
    }
    return Buffer.of(0x8a, bytes.length, ...bytes);
  },
  binput: (key: number) => Buffer.of(0x71, key),
  binget: (key: number) => Buffer.of(0x68, key),
} as const;

export const pickle = (...parts: Buffer[]): Buffer => Buffer.concat(parts);

interface TensorSpec {
  readonly name: string;
  readonly storage: string;
  readonly storageType?: string;
  readonly dtype?: string;
  readonly elements: number;
  readonly offset?: number;
  readonly shape: readonly number[];
  readonly stride: readonly number[];
}

const ints = (values: readonly number[]) =>
  pickle(op.mark, ...values.map(op.int), op.tuple);

export const tensorRebuild = (
  tensor: TensorSpec,
  options: {
    readonly legacy?: boolean;
    readonly rebuild?: Buffer;
    readonly orderedDict?: Buffer;
  } = {},
): Buffer =>
  pickle(
    options.rebuild ??
      op.global(
        "torch._utils",
        tensor.dtype === undefined
          ? "_rebuild_tensor_v2"
          : "_rebuild_tensor_v3",
      ),
    op.mark,
    op.mark,
    op.unicode("storage"),
    tensor.dtype === undefined
      ? op.global("torch", tensor.storageType ?? "FloatStorage")
      : op.global("torch.storage", "UntypedStorage"),
    op.unicode(tensor.storage),
    op.unicode("cpu"),
    op.int(tensor.elements),
    ...(options.legacy === true ? [op.none] : []),
    op.tuple,
    op.binpersid,
    op.int(tensor.offset ?? 0),
    ints(tensor.shape),
    ints(tensor.stride),
    op.newFalse,
    options.orderedDict ?? op.global("collections", "OrderedDict"),
    op.emptyTuple,
    op.reduce,
    ...(tensor.dtype === undefined ? [] : [op.global("torch", tensor.dtype)]),
    op.tuple,
    op.reduce,
  );

export const stateDictPickle = (
  tensors: readonly TensorSpec[],
  options: { readonly legacy?: boolean } = {},
): Buffer =>
  pickle(
    op.proto(2),
    op.global("collections", "OrderedDict"),
    op.binput(0),
    op.emptyTuple,
    op.reduce,
    op.binput(1),
    op.mark,
    ...tensors.flatMap((tensor, index) => [
      op.unicode(tensor.name),
      tensorRebuild(tensor, {
        ...options,
        ...(tensor.dtype === undefined
          ? {
              rebuild: tensors
                .slice(0, index)
                .some((earlier) => earlier.dtype === undefined)
                ? op.binget(2)
                : pickle(
                    op.global("torch._utils", "_rebuild_tensor_v2"),
                    op.binput(2),
                  ),
            }
          : {}),
        orderedDict: op.binget(0),
      }),
    ]),
    op.setitems,
    op.emptyDict,
    op.unicode("_metadata"),
    op.binget(0),
    op.emptyTuple,
    op.reduce,
    op.setitem,
    op.build,
    op.stop,
  );

export const SAMPLE_TENSORS: readonly TensorSpec[] = [
  {
    name: "encoder.weight",
    storage: "0",
    elements: 6,
    shape: [2, 3],
    stride: [3, 1],
  },
  {
    name: "encoder.bias",
    storage: "1",
    storageType: "HalfStorage",
    elements: 4,
    offset: 1,
    shape: [3],
    stride: [1],
  },
];

export const python2StateDictPickle = (
  tensors: readonly TensorSpec[],
): Buffer =>
  pickle(
    op.proto(2),
    op.global("collections", "OrderedDict"),
    op.emptyList,
    op.mark,
    ...tensors.map((tensor) =>
      pickle(
        op.emptyList,
        op.mark,
        op.unicode(tensor.name),
        tensorRebuild(tensor, { legacy: true }),
        op.appends,
      ),
    ),
    op.appends,
    op.tuple1,
    op.reduce,
    op.stop,
  );

export const storedZip = (
  members: readonly (readonly [string, Buffer])[],
  dataDescriptors = false,
): Buffer => {
  const flags = dataDescriptors ? 0x0808 : 0x0800;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of members) {
    const nameBytes = Buffer.from(name);
    const checksum = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0x5021, 12);
    const sizes = Buffer.alloc(12);
    sizes.writeUInt32LE(checksum, 0);
    sizes.writeUInt32LE(content.length, 4);
    sizes.writeUInt32LE(content.length, 8);
    if (!dataDescriptors) sizes.copy(local, 14);
    const descriptor = dataDescriptors
      ? Buffer.concat([Buffer.from("PK\u0007\u0008"), sizes])
      : Buffer.alloc(0);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0x5021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, content, descriptor);
    centrals.push(central, nameBytes);
    offset +=
      local.length + nameBytes.length + content.length + descriptor.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

export const pytorchZipFixture = (
  options: {
    readonly dataPickle?: Buffer;
    readonly omit?: readonly string[];
    readonly byteorder?: string;
    readonly dataDescriptors?: boolean;
  } = {},
): Buffer =>
  storedZip(
    (
      [
        [
          "archive/data.pkl",
          options.dataPickle ?? stateDictPickle(SAMPLE_TENSORS),
        ],
        ["archive/byteorder", Buffer.from(options.byteorder ?? "little")],
        ["archive/data/0", Buffer.alloc(24)],
        ["archive/data/1", Buffer.alloc(8)],
        ["archive/version", Buffer.from("3\n")],
        ["archive/.data/serialization_id", Buffer.from("1234567890")],
      ] as const
    ).filter(([name]) => !(options.omit ?? []).includes(name)),
    options.dataDescriptors,
  );

const LEGACY_MAGIC = 0x1950a86a20f9469cfc6cn;

const STORAGE_ITEMSIZES: Readonly<Record<string, number>> = {
  ByteStorage: 1,
  FloatStorage: 4,
  HalfStorage: 2,
};

export const legacyCheckpointFixture = (
  options: {
    readonly tensors?: readonly TensorSpec[];
    readonly dataPickle?: Buffer;
  } = {},
): {
  readonly bytes: Buffer;
  readonly dataStart: number;
} => {
  const tensors = options.tensors ?? SAMPLE_TENSORS;
  const storages = new Map<string, TensorSpec>();
  for (const tensor of tensors)
    if (!storages.has(tensor.storage)) storages.set(tensor.storage, tensor);
  const header = pickle(
    pickle(op.proto(2), op.long1(LEGACY_MAGIC), op.stop),
    pickle(op.proto(2), Buffer.of(0x4d, 0xe9, 0x03), op.stop),
    pickle(
      op.proto(2),
      op.emptyDict,
      op.mark,
      op.unicode("protocol_version"),
      Buffer.of(0x4d, 0xe9, 0x03),
      op.unicode("little_endian"),
      op.newTrue,
      op.setitems,
      op.stop,
    ),
    options.dataPickle ?? stateDictPickle(tensors, { legacy: true }),
    pickle(
      op.proto(2),
      op.emptyList,
      op.mark,
      ...[...storages.keys()].map(op.unicode),
      op.appends,
      op.stop,
    ),
  );
  const count = (elements: number) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(elements));
    return bytes;
  };
  return {
    bytes: Buffer.concat([
      header,
      ...[...storages.values()].flatMap((tensor) => [
        count(tensor.elements),
        Buffer.alloc(
          tensor.elements *
            (tensor.dtype === undefined
              ? STORAGE_ITEMSIZES[tensor.storageType ?? "FloatStorage"]!
              : 1),
        ),
      ]),
    ]),
    dataStart: header.length,
  };
};
