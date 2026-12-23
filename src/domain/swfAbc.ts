import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import type { SwfAbc } from "./formatMetadata/swfMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop } from "./swfActionSource.js";
import { inferAvm2 } from "./swfAvm2.js";

type Decoded = Extract<SwfAbc, { status: "decoded" }>;

const readPool = <T>(input: AbcCursor, zero: T, read: () => T): T[] => {
  const rows = [zero];
  input.repeat(Math.max(0, input.uint() - 1), () => rows.push(read()));
  return rows;
};

const readPools = (input: AbcCursor, budget: Budget) => {
  const integers = readPool(input, 0, () => input.uint(32) | 0);
  const unsigned = readPool(input, 0, () => input.uint(32));
  const doubles = readPool(input, Number.NaN, () => {
    const number = input.reader.f64(input.offset);
    input.offset += 8;
    return number;
  });
  const strings = readPool(input, "", () => {
    const text = decodeUtf8PreservingBomOrNull(input.take(input.uint()));
    if (text === null) throw new ScriptStop("malformed", input.offset);
    return text;
  });
  const namespaces = readPool(input, null as string | null, () => {
    const kind = input.byte();
    if (![5, 8, 22, 23, 24, 25, 26].includes(kind))
      throw new ScriptStop("malformed", input.offset - 1);
    const name = input.index(strings);
    return kind === 22 || kind === 8 ? name : null;
  });
  const sets = readPool(input, 0, () => {
    const count = input.uint();
    input.repeat(count, () => input.index(namespaces));
    return count;
  });
  const names = readPool(input, null as string | null, () => {
    const kind = input.byte();
    switch (kind) {
      case 7:
      case 13: {
        const ns = input.index(namespaces);
        const name = input.index(strings);
        if (ns === null || !name || kind !== 7) return null;
        if (!budget.tryCharge(ns.length + name.length + 1))
          throw new ScriptStop("limited", input.offset);
        return ns ? ns + "." + name : name;
      }
      case 9:
      case 14:
        input.index(strings);
        input.index(sets);
        break;
      case 15:
      case 16:
        input.index(strings);
        break;
      case 17:
      case 18:
        break;
      case 27:
      case 28:
        input.index(sets);
        break;
      case 29:
        input.uint();
        input.repeat(input.uint(), () => input.uint());
        break;
      default:
        throw new ScriptStop("unsupported", input.offset - 1);
    }
    return null;
  });
  return { integers, unsigned, doubles, strings, names };
};

export type AbcPools = ReturnType<typeof readPools>;

const readMethod = (input: AbcCursor, pools: AbcPools) => {
  const count = input.uint();
  input.index(pools.names);
  input.repeat(count, () => input.index(pools.names));
  const name = input.index(pools.strings);
  const flags = input.byte();
  if (flags & 8) {
    const defaults = input.uint();
    if (defaults > count) throw new ScriptStop("malformed", input.offset);
    input.repeat(defaults, () => {
      input.uint();
      input.byte();
    });
  }
  if (flags & 128) input.repeat(count, () => input.index(pools.strings));
  return name || null;
};

const decodeAbc = (input: AbcCursor, budget: Budget): Decoded => {
  if (input.reader.u16(0) !== 16 || input.reader.u16(2) !== 46)
    throw new ScriptStop("unsupported", 0);
  input.offset = 4;
  const pools = readPools(input, budget);
  const reserve = (size: number) =>
    budget.charge(size, () => new ScriptStop("limited", input.offset));
  const keep = (text: string | null) => {
    reserve(text === null ? 4 : Buffer.byteLength(text) + 2);
    return text;
  };
  const methodNames: (string | null)[] = [];
  input.repeat(input.uint(), () => methodNames.push(readMethod(input, pools)));
  const methodIndex = () => {
    const index = input.uint();
    if (index >= methodNames.length)
      throw new ScriptStop("malformed", input.offset);
    return index;
  };
  const metadataCount = input.uint();
  input.repeat(metadataCount, () => {
    input.index(pools.strings);
    input.repeat(input.uint() * 2, () => input.index(pools.strings));
  });
  const instances: Omit<
    Decoded["classes"][number],
    "class_initializer" | "class_traits"
  >[] = [];
  const count = input.uint();
  const traits = (record: boolean) => {
    const rows: Decoded["classes"][number]["instance_traits"] = [];
    const kinds = [
      "slot",
      "method",
      "getter",
      "setter",
      "class",
      "function",
      "const",
    ] as const;
    input.repeat(input.uint(), () => {
      const name = input.index(pools.names, false);
      const flags = input.byte();
      const kind = kinds[flags & 15];
      if (!kind) throw new ScriptStop("unsupported", input.offset - 1);
      input.uint();
      let method_index: number | null = null;
      let class_index: number | null = null;
      let declared_type: string | null = null;
      if (kind === "slot" || kind === "const") {
        declared_type = input.index(pools.names);
        if (input.uint() !== 0) input.byte();
      } else if (kind === "class") {
        class_index = input.uint();
        if (class_index >= count)
          throw new ScriptStop("malformed", input.offset);
      } else method_index = methodIndex();
      if (flags & 64)
        input.repeat(input.uint(), () => {
          if (input.uint() >= metadataCount)
            throw new ScriptStop("malformed", input.offset);
        });
      if (record) {
        reserve(96);
        rows.push({
          name: keep(name),
          kind,
          method_index,
          class_index,
          declared_type: keep(declared_type),
        });
      }
    });
    return rows;
  };
  input.repeat(count, () => {
    reserve(132);
    const name = keep(input.index(pools.names, false));
    const base = keep(input.index(pools.names));
    if (input.byte() & 8) input.uint();
    const interfaces: (string | null)[] = [];
    input.repeat(input.uint(), () =>
      interfaces.push(keep(input.index(pools.names))),
    );
    const instance_initializer = methodIndex();
    instances.push({
      name,
      base,
      interfaces,
      instance_initializer,
      instance_traits: traits(true),
    });
  });
  const classes: Decoded["classes"] = [];
  for (const instance of instances) {
    classes.push({
      ...instance,
      class_initializer: methodIndex(),
      class_traits: traits(true),
    });
  }
  const script_initializers: number[] = [];
  input.repeat(input.uint(), () => {
    reserve(10);
    script_initializers.push(methodIndex());
    traits(false);
  });
  const methods: Decoded["methods"] = [];
  const seen = new Set<number>();
  input.repeat(input.uint(), () => {
    reserve(160);
    const method_index = methodIndex();
    if (seen.has(method_index)) throw new ScriptStop("malformed", input.offset);
    seen.add(method_index);
    const maxStack = input.uint();
    const locals = input.uint();
    const initialScope = input.uint();
    const maxScope = input.uint();
    if (maxScope < initialScope)
      throw new ScriptStop("malformed", input.offset);
    const code_bytes = input.uint();
    const code_offset = input.offset;
    const body = input.take(code_bytes);
    const exceptions = input.uint();
    input.repeat(exceptions, () => {
      const start = input.uint();
      const end = input.uint();
      const target = input.uint();
      if (start >= end || end > code_bytes || target >= code_bytes)
        throw new ScriptStop("malformed", input.offset);
      input.index(pools.names);
      input.index(pools.names);
    });
    traits(false);
    methods.push({
      method_index,
      name: keep(methodNames[method_index]!),
      code_offset,
      code_bytes,
      reconstruction:
        exceptions > 0
          ? { status: "unsupported", offset: 0 }
          : inferAvm2(body, pools, budget, {
              maxStack,
              locals,
              scopeLimit: maxScope - initialScope,
            }),
    });
  });
  if (input.offset !== input.reader.bytes.length)
    throw new ScriptStop("malformed", input.offset);
  return {
    status: "decoded",
    major: 46,
    minor: 16,
    method_count: methodNames.length,
    script_initializers,
    classes,
    methods,
  };
};

export const inspectAbc = (bytes: Buffer, budget: Budget): SwfAbc => {
  if (!budget.tryCharge(bytes.length)) return { status: "limited", offset: 0 };
  try {
    return decodeAbc(
      new AbcCursor(new BinaryReader(bytes, true, "swf")),
      budget,
    );
  } catch (cause) {
    if (cause instanceof ScriptStop)
      return { status: cause.status, offset: cause.offset };
    if (cause instanceof BinaryFormatFailure)
      return {
        status: "malformed",
        offset: cause.failure.offset ?? bytes.length,
      };
    throw cause;
  }
};
