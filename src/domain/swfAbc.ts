import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import type { SwfAbc } from "./formatMetadata/swfMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import {
  scriptClass,
  type ClassExport,
  type PublicName,
} from "./swfAbcDeclarations.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { readTypeName, resolveVectorTypes } from "./swfAbcVectorTypes.js";
import { isScriptKeyword, ScriptStop } from "./swfScriptExpressions.js";
import { readExceptionTable } from "./swfAvm2Catch.js";
import { abcDefaultValue } from "./swfAbcDefaults.js";
import { inferAvm2 } from "./swfAvm2.js";
import { activationStart, type ActivationSlot } from "./swfAvm2Captures.js";

type Decoded = Extract<SwfAbc, { status: "decoded" }>;

const readPool = <T>(
  input: AbcCursor,
  zero: T,
  read: (id: number) => T,
): T[] => {
  const rows = [zero];
  input.repeat(Math.max(0, input.uint() - 1), () =>
    rows.push(read(rows.length)),
  );
  return rows;
};

export type LookupKey =
  | string
  | { namespace: string; name: string }
  | { privateIndex: number; name: string };

const readPools = (
  input: AbcCursor,
  budget: Budget,
  publicNames: Map<string, PublicName>,
) => {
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
  const namespaces = readPool(
    input,
    null as {
      kind: number;
      name: string;
      builtin: boolean;
      index: number;
    } | null,
    (index) => {
      const kind = input.byte();
      if (![5, 8, 22, 23, 24, 25, 26].includes(kind))
        throw new ScriptStop("malformed", input.offset - 1);
      const name = input.index(strings);
      const builtin =
        kind === 8 && name === "http://adobe.com/AS3/2006/builtin";
      return { kind, name, builtin, index };
    },
  );
  const namespaceSets = readPool(
    input,
    null as (typeof namespaces)[number] | "multiple",
    () => {
      const count = input.uint();
      if (count === 1) return input.index(namespaces);
      let valid = count > 1;
      input.repeat(count, () => {
        if (!input.index(namespaces)) valid = false;
      });
      return valid ? "multiple" : null;
    },
  );
  const lookupKeys = new Map<number, LookupKey>();
  const internalNames = new Map<number, string>();
  const indexedNames = new Set<number>();
  const attributeNames = new Map<number, string>();
  const lateMultinames = new Map<number, "multinameL" | "multinameLA">();
  const qualifiedNames = new Set<number>();
  const builtinNames = new Map<number, string>();
  const publicKeywords = new Map<number, string>();
  const runtimeNames = new Map<number, string | null>();
  const nonPackageNames = new Set<number>();
  const types = new Map<number, ReturnType<typeof readTypeName>>();
  const names = readPool(input, null as string | null, (id) => {
    const kind = input.byte();
    switch (kind) {
      case 7:
      case 9:
      case 13:
      case 14: {
        const set = kind === 9 || kind === 14;
        const single = set ? null : input.index(namespaces);
        const name = input.index(strings);
        const ns = set ? input.index(namespaceSets) : single;
        if (ns === null || !name) return null;
        if (set && ns !== "multiple" && ns.kind !== 22) return null;
        if (kind === 13 || kind === 14) {
          budget.charge(16, () => new ScriptStop("limited", input.offset));
          attributeNames.set(id, name);
          return null;
        }
        if (ns === "multiple" || ns.kind === 23) {
          if (!budget.tryCharge(16))
            throw new ScriptStop("limited", input.offset);
          const keys = ns === "multiple" ? lookupKeys : internalNames;
          keys.set(id, name);
          return null;
        }
        if (ns.kind === 5) {
          budget.charge(24, () => new ScriptStop("limited", input.offset));
          lookupKeys.set(id, { privateIndex: ns.index, name });
          return null;
        }
        if (ns.kind !== 22 && ns.kind !== 8) return null;
        if (
          !budget.tryCharge(
            Buffer.byteLength(ns.name) + Buffer.byteLength(name) + 1,
          )
        )
          throw new ScriptStop("limited", input.offset);
        if (ns.builtin) builtinNames.set(id, name);
        else if (ns.kind === 8 && ns.name) {
          budget.charge(16, () => new ScriptStop("limited", input.offset));
          lookupKeys.set(id, { namespace: ns.name, name });
        }
        if (ns.kind === 22 && !ns.name && isScriptKeyword(name))
          publicKeywords.set(id, name);
        if (ns.kind !== 22 || name.includes(".")) nonPackageNames.add(id);
        if (ns.kind === 22 && ns.name && !name.includes("."))
          qualifiedNames.add(id);
        const text = ns.name ? ns.name + "." + name : name;
        const prior = publicNames.get(text);
        if (ns.kind !== 22 || name.includes(".")) publicNames.set(text, null);
        else if (kind === 7)
          publicNames.set(
            text,
            prior === undefined || prior === "multiname" ? id : null,
          );
        else if (prior === undefined) publicNames.set(text, "multiname");
        return text;
      }
      case 15:
      case 16: {
        const name = input.index(strings);
        if (kind === 15 && name) runtimeNames.set(id, name);
        break;
      }
      case 17:
        runtimeNames.set(id, null);
        break;
      case 18:
        break;
      case 27:
      case 28: {
        const ns = input.index(namespaceSets);
        const publicKey = ns !== "multiple" && ns?.kind === 22 && !ns.name;
        if (kind === 27 && publicKey) indexedNames.add(id);
        else if (
          ns === "multiple" ||
          publicKey ||
          (kind === 28 && ns?.kind === 23)
        ) {
          budget.charge(16, () => new ScriptStop("limited", input.offset));
          lateMultinames.set(id, kind === 27 ? "multinameL" : "multinameLA");
        }
        break;
      }
      case 29:
        types.set(id, readTypeName(input, budget));
        break;
      default:
        throw new ScriptStop("unsupported", input.offset - 1);
    }
    return null;
  });
  return {
    integers,
    unsigned,
    doubles,
    strings,
    ...(namespaces.length > 1 ? { namespaces } : {}),
    ...(internalNames.size ? { internalNames } : {}),
    names,
    ...(types.size
      ? {
          vectorTypes: resolveVectorTypes(
            types,
            names,
            nonPackageNames,
            budget,
          ),
        }
      : {}),
    qualifiedNames,
    ...(builtinNames.size ? { builtinNames } : {}),
    ...(publicKeywords.size ? { publicKeywords } : {}),
    ...(lookupKeys.size ? { lookupKeys } : {}),
    ...(runtimeNames.size ? { runtimeNames } : {}),
    ...(indexedNames.size ? { indexedNames } : {}),
    ...(attributeNames.size ? { attributeNames } : {}),
    ...(lateMultinames.size ? { lateMultinames } : {}),
  };
};

export type AbcPools = ReturnType<typeof readPools>;

const declaredType = (input: AbcCursor, pools: AbcPools, id = input.uint()) => {
  const name = pools.names[id];
  if (name === undefined) throw new ScriptStop("malformed", input.offset);
  return pools.vectorTypes?.get(id)?.text ?? name;
};

const readMethod = (
  input: AbcCursor,
  pools: AbcPools,
  reserve: (size: number) => void,
) => {
  const count = input.uint();
  const return_type = declaredType(input, pools);
  const parameters: {
    name: string | null;
    typeIndex: number;
    default_value?: ReturnType<typeof abcDefaultValue>;
  }[] = [];
  reserve(32);
  input.repeat(count, () => {
    reserve(32);
    const typeIndex = input.uint();
    if (pools.names[typeIndex] === undefined)
      throw new ScriptStop("malformed", input.offset);
    parameters.push({ name: null, typeIndex });
  });
  const name = input.index(pools.strings);
  const flags = input.byte();
  let argument_array: Decoded["methods"][number]["argument_array"];
  if (flags & 1) argument_array = "arguments";
  if (flags & 4) argument_array = "rest";
  if (argument_array) reserve(32);
  if (flags & 8) {
    const defaults = input.uint();
    if (!defaults || defaults > count)
      throw new ScriptStop("malformed", input.offset);
    input.repeat(defaults, (i) => {
      parameters[count - defaults + i]!.default_value = abcDefaultValue(
        input,
        input.uint(),
        pools,
        reserve,
      );
    });
  }
  if (flags & 128) {
    for (const parameter of parameters)
      parameter.name = input.index(pools.strings) || null;
  }
  return {
    name: name || null,
    parameters,
    return_type,
    argument_array,
    activation: Boolean(flags & 2),
    setsDxns: Boolean(flags & 0x40),
  };
};

const decodeAbc = (input: AbcCursor, budget: Budget): Decoded => {
  if (input.reader.u16(0) !== 16 || input.reader.u16(2) !== 46)
    throw new ScriptStop("unsupported", 0);
  input.offset = 4;
  const publicNames = new Map<string, PublicName>();
  const pools = readPools(input, budget, publicNames);
  const reserve = (size: number) =>
    budget.charge(size, () => new ScriptStop("limited", input.offset));
  const keep = (text: string | null) => {
    reserve(text === null ? 4 : Buffer.byteLength(text) + 2);
    return text;
  };
  const signatures: ReturnType<typeof readMethod>[] = [];
  input.repeat(input.uint(), () =>
    signatures.push(readMethod(input, pools, reserve)),
  );
  const methodIndex = () => {
    const index = input.uint();
    if (index >= signatures.length)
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
  const traits = (
    record: boolean,
    length = input.uint(),
    slots?: Map<number, ActivationSlot>,
    parameterCopies?: readonly { typeIndex: number }[],
  ) => {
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
    input.repeat(length, () => {
      const nameIndex = input.uint();
      const name = pools.names[nameIndex];
      if (!nameIndex || name === undefined)
        throw new ScriptStop("malformed", input.offset);
      const flags = input.byte();
      const kind = kinds[flags & 15];
      if (!kind) throw new ScriptStop("unsupported", input.offset - 1);
      const id = input.uint();
      let method_index: number | null = null;
      let class_index: number | null = null;
      let declared_type: string | null = null;
      let default_value: ReturnType<typeof abcDefaultValue> | undefined;
      if (kind === "slot" || kind === "const") {
        const typeIndex = input.uint();
        declared_type = declaredType(input, pools, typeIndex);
        const index = input.uint();
        const slotName = parameterCopies
          ? pools.internalNames?.get(nameIndex)
          : name;
        if (
          slots &&
          flags === 0 &&
          id > 0 &&
          id <= length &&
          !index &&
          slotName &&
          (!typeIndex ||
            (declared_type && publicNames.get(declared_type) === typeIndex)) &&
          (parameterCopies
            ? !typeIndex || parameterCopies[id - 1]?.typeIndex === typeIndex
            : publicNames.get(slotName) === nameIndex)
        ) {
          reserve(32);
          slots.set(id, { name: slotName, type: declared_type, typeIndex });
        }
        if (index !== 0) {
          if (record)
            default_value = abcDefaultValue(input, index, pools, reserve);
          else input.byte();
        }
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
        const member =
          kind === "method" || kind === "getter" || kind === "setter";
        reserve(member ? 136 : 96);
        rows.push({
          name: keep(name),
          kind,
          method_index,
          class_index,
          ...(member
            ? {
                is_final: Boolean(flags & 16),
                is_override: Boolean(flags & 32),
              }
            : {}),
          declared_type: keep(declared_type),
          ...(default_value ? { default_value } : {}),
        });
      }
    });
    return rows;
  };
  const opaqueClasses = new Set<number>();
  input.repeat(count, (index) => {
    reserve(194);
    const name = keep(input.index(pools.names, false));
    const baseIndex = input.uint();
    const baseName = pools.names[baseIndex];
    if (baseName === undefined) throw new ScriptStop("malformed", input.offset);
    const base = keep(baseName);
    const flags = input.byte();
    if ((baseIndex && base === null) || flags & 0xf0) opaqueClasses.add(index);
    if (flags & 8) input.index(pools.namespaces ?? [null]);
    const interfaces: (string | null)[] = [];
    input.repeat(input.uint(), () =>
      interfaces.push(keep(input.index(pools.names))),
    );
    const instance_initializer = methodIndex();
    instances.push({
      name,
      kind: flags & 4 ? "interface" : "class",
      is_sealed: Boolean(flags & 1),
      is_final: Boolean(flags & 2),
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
  const exportsByMethod = new Map<number, ClassExport | null>();
  const script_initializers: number[] = [];
  const script_traits: ReturnType<typeof traits>[] = [];
  input.repeat(input.uint(), () => {
    reserve(14);
    const id = methodIndex();
    const rows = traits(true);
    script_initializers.push(id);
    script_traits.push(rows);
    exportsByMethod.set(
      id,
      exportsByMethod.has(id)
        ? null
        : scriptClass(rows, classes, publicNames, opaqueClasses, id),
    );
  });
  const describe = (method_index: number) => {
    const signature = signatures[method_index]!;
    return {
      method_index,
      name: keep(signature.name),
      parameters: signature.parameters.map(({ typeIndex, ...parameter }) => ({
        ...parameter,
        name: keep(parameter.name),
        declared_type: keep(declaredType(input, pools, typeIndex)),
      })),
      return_type: keep(signature.return_type),
      ...(signature.argument_array
        ? { argument_array: signature.argument_array }
        : {}),
    };
  };
  const methods: Decoded["methods"] = [];
  const seen = new Set<number>();
  const independent = new Set<number>();
  const closures: { owner: number; target: number; offset: number }[] = [];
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
    const handler = readExceptionTable(
      input,
      code_bytes,
      pools.names,
      publicNames,
      signatures[method_index]!.activation,
    );
    const bodyTraits = input.uint();
    const method = signatures[method_index]!;
    const start =
      method.activation &&
      handler === undefined &&
      bodyTraits > 0 &&
      bodyTraits * 5 <= code_bytes &&
      !exportsByMethod.has(method_index)
        ? activationStart(body, pools.strings)
        : undefined;
    const parameterCopies =
      !!handler?.binding &&
      bodyTraits > 0 &&
      bodyTraits === method.parameters.length &&
      bodyTraits * 5 <= handler.start &&
      !method.argument_array
        ? method.parameters
        : undefined;
    const slots =
      start !== undefined || parameterCopies
        ? new Map<number, ActivationSlot>()
        : undefined;
    traits(false, bodyTraits, slots, parameterCopies);
    const complete = slots?.size === bodyTraits;
    const signature = describe(method_index);
    const parameterNames = signature.parameters.map(({ name }) => name);
    if (signature.argument_array) parameterNames.push(signature.argument_array);
    const owner = methods.length;
    let readsScope = handler !== undefined;
    methods.push({
      ...signature,
      code_offset,
      code_bytes,
      reconstruction:
        handler === null || (handler && bodyTraits > 0 && !complete)
          ? { status: "unsupported", offset: 0 }
          : inferAvm2(body, pools, budget, {
              ...(handler ? { handler } : {}),
              ...(parameterCopies ? { parameterSlots: bodyTraits } : {}),
              ...(start !== undefined && slots && complete
                ? {
                    captures: {
                      owner: method_index,
                      start,
                      slots,
                      parameters: signature.parameters,
                    },
                  }
                : {}),
              scopeAccess: () => {
                readsScope = true;
              },
              catchClosure: (target, offset) =>
                closures.push({ owner, target, offset }),
              maxStack,
              locals,
              setsDxns: method.setsDxns,
              classExport: exportsByMethod.get(method_index) ?? null,
              initialScope,
              methodCount: signatures.length,
              scopeLimit: maxScope - initialScope,
              parameterNames,
            }),
    });
    if (!readsScope && methods[owner]!.reconstruction.status === "inferred")
      independent.add(method_index);
  });
  for (const { owner, target, offset } of closures) {
    const method = methods[owner]!;
    if (!independent.has(target) && method.reconstruction.status === "inferred")
      method.reconstruction = { status: "unsupported", offset };
  }
  if (input.offset !== input.reader.bytes.length)
    throw new ScriptStop("malformed", input.offset);
  const methods_without_bodies: ReturnType<typeof describe>[] = [];
  if (seen.size < signatures.length) {
    for (let i = 0; i < signatures.length; i++) {
      if (seen.has(i)) continue;
      reserve(80);
      methods_without_bodies.push(describe(i));
    }
  }
  return {
    status: "decoded",
    major: 46,
    minor: 16,
    method_count: signatures.length,
    ...(methods_without_bodies.length ? { methods_without_bodies } : {}),
    script_initializers,
    ...(script_traits.some((rows) => rows.length > 0) ? { script_traits } : {}),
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
