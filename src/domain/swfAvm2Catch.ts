import {
  activationFrame,
  catchScope,
  register,
  requireByte,
} from "./swfAvm2CatchScope.js";
import { coerce, integerOperations, operationCall } from "./swfAvm2Values.js";
import type { SwfScriptSource } from "./formatMetadata/swfMetadata.js";
import { AbcCursor } from "./swfAbcCursor.js";
import { block, type Avm2Branches } from "./swfAvm2Branches.js";
import { conversions } from "./swfAvm2Conversions.js";
import { Avm2Locals } from "./swfAvm2Locals.js";
import type { ClassExport, PublicName } from "./swfAbcDeclarations.js";
import {
  ScriptStop,
  scriptIdentifier,
  type ScriptExpressions,
} from "./swfScriptExpressions.js";

export interface Region {
  start: number;
  end: number;
  target: number;
  binding?: string;
  type?: { index: number; text: string };
  publicType: (index: number, offset: number) => string | undefined;
}

export const readExceptionTable = (
  input: AbcCursor,
  size: number,
  names: readonly (string | null)[],
  publicNames: ReadonlyMap<string, PublicName>,
  activation: boolean,
): Region | null | undefined => {
  const count = input.uint();
  if (count === 0) return undefined;
  const publicType = (id: number, offset: number) => {
    const label = names[id];
    if (label === undefined) throw new ScriptStop("malformed", offset);
    return label && publicNames.get(label) === id ? label : undefined;
  };
  let region: Region | null = null;
  input.repeat(count, () => {
    const start = input.uint();
    const end = input.uint();
    const target = input.uint();
    if (start >= end || end > size || target >= size)
      throw new ScriptStop("malformed", input.offset);
    const index = input.uint();
    const text = publicType(index, input.offset);
    const name = input.uint();
    const binding = publicType(name, input.offset);
    if (count !== 1 || (start !== 0 && !activation)) return;
    if ((name && (!start || !binding)) || (index && (!start || !text))) return;
    region = {
      start,
      end,
      target,
      publicType,
      ...(binding ? { binding } : {}),
      ...(text ? { type: { index, text } } : {}),
    };
  });
  return region;
};

const initialValue = (input: AbcCursor, region: Region, locals: Avm2Locals) => {
  const offset = input.offset;
  const source = locals.source;
  const lexical = (text: string) => locals.lexical(text);
  const publicName = () => {
    const name = region.publicType(input.uint(), offset);
    if (!name) throw new ScriptStop("unsupported", offset);
    source.charge(name);
    for (const part of name.split(".")) scriptIdentifier(part, offset);
    return name;
  };
  const signedByte = () => String((input.byte() << 24) >> 24);
  const opcode = input.byte();
  switch (opcode) {
    case 0x20: {
      const op = input.byte();
      if (op === 0x82) return { type: null, value: "null" };
      if (op !== 0x86) throw new ScriptStop("unsupported", offset);
      return { type: publicName() };
    }
    case 0x21:
      if (input.byte() !== 0x82) throw new ScriptStop("unsupported", offset);
      return { type: null, value: "undefined" };
    case 0x24:
      return source.push(signedByte());
    case 0x25:
      return source.push(String((input.uint() << 16) >> 16));
    case 0x26:
      return source.push("true");
    case 0x27:
      return source.push("false");
    case 0x28:
      return source.push("NaN");
    case 0x60: {
      const owner = lexical(publicName());
      requireByte(input, 0x66);
      const field = scriptIdentifier(publicName(), offset);
      requireByte(input, 0x80);
      source.push(`(${owner}).${field}`);
      return coerce(source, publicName(), lexical);
    }
    case 0x62:
    case 0xd0:
    case 0xd1:
    case 0xd2:
    case 0xd3: {
      const left = locals.read(register(input, false, opcode));
      requireByte(input, 0x24);
      const right = signedByte();
      const op = integerOperations.get(input.byte());
      if (!op) throw new ScriptStop("unsupported", offset);
      if (conversions.get(input.byte()) !== "int")
        throw new ScriptStop("unsupported", input.offset - 1);
      return source.push(
        `${lexical("int")}(${operationCall(op, left, right, lexical)})`,
      );
    }
    default:
      throw new ScriptStop("unsupported", offset);
  }
};

const initialRegisters = (
  input: AbcCursor,
  region: Region,
  handler: ReturnType<typeof handlerStart> | undefined,
  locals: Avm2Locals,
  strings: readonly string[],
) => {
  const initialized = new Set<number>();
  let hasCatch = false;
  const parameters = locals.limits.parameterNames?.length ?? 0;
  while (input.offset < region.start) {
    input.skipDebug(strings, region.start);
    if (input.offset === region.start) break;
    const offset = input.offset;
    locals.source.offset = offset;
    const nullable = initialValue(input, region, locals);
    const index = register(input, true);
    if (index === handler?.caught) {
      if (hasCatch || nullable?.type !== (region.type?.text ?? null))
        throw new ScriptStop("unsupported", offset);
      hasCatch = true;
      continue;
    }
    if (nullable) {
      const type = nullable.type;
      const value =
        type === null && "value" in nullable ? nullable.value : "null";
      locals.source.push(
        type === null ? value : "(null as " + locals.lexical(type) + ")",
      );
    }
    if (
      index <= parameters ||
      index === handler?.frame ||
      initialized.has(index)
    )
      throw new ScriptStop("unsupported", offset);
    locals.assign(index, false);
    initialized.add(index);
  }
  if (input.offset !== region.start || (handler && !hasCatch))
    throw new ScriptStop("unsupported", region.start);
  locals.source.offset = 0;
  return initialized;
};

const handlerStart = (
  input: AbcCursor,
  region: Region,
  strings: readonly string[],
  frame?: number,
) => {
  const { start, end, target, type } = region;
  const bytes = input.reader.bytes;
  if (target !== end && target !== end + 4)
    throw new ScriptStop("unsupported", start);
  let destination: number | undefined;
  if (target !== end) {
    input.offset = end;
    requireByte(input, 0x10);
    destination = target + input.signed24();
  }
  input.offset = target;
  if (frame !== undefined) {
    requireByte(input, 0xd0);
    requireByte(input, 0x30);
    if (register(input, false) !== frame)
      throw new ScriptStop("unsupported", target);
    requireByte(input, 0x30);
    input.skipDebug(strings, destination);
    if (type) {
      requireByte(input, 0x80);
      const offset = input.offset;
      if (input.uint() !== type.index)
        throw new ScriptStop("unsupported", offset);
    } else requireByte(input, 0x82);
  }
  const caught = register(input, true);
  if (frame === caught) throw new ScriptStop("unsupported", target);
  if (
    destination !== undefined &&
    (destination < input.offset || destination >= bytes.length)
  )
    throw new ScriptStop("unsupported", end);
  return { caught, frame, startAt: input.offset, destination };
};

type HandlerLimits = {
  parameterSlots?: number;
  classExport?: ClassExport | null;
  locals: number;
  maxStack: number;
  scopeLimit: number;
  parameterNames?: readonly (string | null)[];
};

const checkHandler = (
  limits: HandlerLimits,
  region: Region,
  caught: number,
  frame?: number,
) => {
  const parameters = limits.parameterNames?.length ?? 0;
  if (caught <= parameters || (frame !== undefined && frame <= parameters))
    throw new ScriptStop("unsupported", region.target);
  if (
    caught >= limits.locals ||
    limits.maxStack < 1 ||
    (frame !== undefined &&
      (frame >= limits.locals || limits.maxStack < 2 || limits.scopeLimit < 2))
  )
    throw new ScriptStop("malformed", region.target);
};

const conditionalReturn = (
  input: AbcCursor,
  region: Region,
  limits: HandlerLimits,
  handler: ReturnType<typeof handlerStart>,
  strings: readonly string[],
) => {
  const { start, end } = region;
  const { caught, frame, destination: resume } = handler;
  const bytes = input.reader.bytes;
  if (
    limits.classExport ||
    region.type ||
    frame === undefined ||
    resume === undefined ||
    bytes[end - 1] !== 0x48
  )
    return;
  const afterPositions = (from: number, to: number) => {
    const gap = new AbcCursor(input.reader);
    gap.offset = from;
    gap.skipDebug(strings, to);
    return gap.offset;
  };
  const startAt = afterPositions(handler.startAt, resume);
  const discard =
    startAt + 3 <= resume &&
    bytes[startAt] === 0x20 &&
    bytes[startAt + 1] === 0x82 &&
    bytes[startAt + 2] === 0x29 &&
    afterPositions(startAt + 3, resume) === resume;
  if (!discard && startAt !== resume) return;
  checkHandler(limits, region, caught, frame);
  let mark: number | undefined;
  let done = false;
  return {
    frame,
    consume(op: number, branches: Avm2Branches, locals: Avm2Locals) {
      const { source } = locals;
      if (done) return false;
      if (op === 0x1b) throw new ScriptStop("unsupported", source.offset);
      if (
        source.offset <= start &&
        branches.startsGuard(resume) &&
        !source.stack.length &&
        afterPositions(source.offset, start) === start
      ) {
        mark = source.statements.length;
        if (source.offset < start) {
          input.offset = start;
          return true;
        }
      }
      if (source.offset < start) return false;
      if (
        source.offset >= end ||
        mark !== source.statements.length ||
        op === 0x03 ||
        op === 0x47 ||
        (op >= 0x0c && op <= 0x1a)
      )
        throw new ScriptStop("unsupported", source.offset);
      if (op !== 0x48) return false;
      if (input.offset !== end)
        throw new ScriptStop("unsupported", source.offset);
      const value = source.pop().text;
      const binding = "caught" + caught;
      const store = `${locals.read(caught)} = ${binding};`;
      const fallback = discard ? store + "\nvoid (null);" : store;
      source.emit(
        `try ${block("return " + value + ";")} catch (${binding}:*) ${block(fallback)}`,
      );
      input.offset = resume;
      done = true;
      return true;
    },
  };
};

const protectedStatements = (
  input: AbcCursor,
  region: Region,
  limits: HandlerLimits,
  handler: ReturnType<typeof handlerStart>,
  render: (locals: Avm2Locals, resume: number) => string,
) => {
  const { caught, frame, startAt, destination } = handler;
  const bytes = input.reader.bytes;
  if (
    limits.classExport ||
    region.type ||
    frame === undefined ||
    destination === undefined ||
    destination <= startAt
  )
    return;
  checkHandler(limits, region, caught, frame);
  let bound = false;
  let hasSetup = false;
  let done = false;
  return {
    frame,
    consume(op: number, branches: Avm2Branches, locals: Avm2Locals) {
      if (done) return false;
      const { source } = locals;
      if (op === 0x1b) throw new ScriptStop("unsupported", source.offset);
      if (source.offset < region.start) {
        if (op === 0x61 || op === 0x68)
          throw new ScriptStop("unsupported", source.offset);
        if (
          op === 0x41 ||
          op === 0x46 ||
          op === 0x4f ||
          (op >= 0x0c && op <= 0x1a)
        )
          hasSetup = true;
        if (
          op !== 0x20 ||
          bytes[input.offset] !== 0x82 ||
          branches.active ||
          source.stack.length
        )
          return false;
        const store = bytes[input.offset + 1];
        if (
          store !== 0x63 &&
          !(store !== undefined && store >= 0xd4 && store <= 0xd7)
        )
          return false;
        const next = new AbcCursor(input.reader);
        next.offset = input.offset + 1;
        if (register(next, true) !== caught) return false;
        if (next.offset > region.start)
          throw new ScriptStop("unsupported", source.offset);
        locals.hideCatch(caught);
        bound = true;
        input.offset = next.offset;
        return true;
      }
      if (
        !bound ||
        !hasSetup ||
        source.offset !== region.start ||
        !branches.canProtectThrough(destination) ||
        source.stack.length
      )
        throw new ScriptStop("unsupported", source.offset);
      source.emit(render(locals, destination));
      input.offset = destination;
      done = true;
      return true;
    },
  };
};

interface SegmentOptions {
  caught?: number;
  onFallthrough?: () => void;
  tail?: boolean;
  outer?: Avm2Locals;
  binding?: string;
}

export const guardedBlock = (
  input: AbcCursor,
  source: ScriptExpressions,
  region: Region,
  limits: HandlerLimits,
  strings: readonly string[],
  translate: (
    code: Buffer,
    initialized: ReadonlySet<number>,
    options: SegmentOptions,
  ) => SwfScriptSource,
) => {
  let initialized: Set<number>;
  const locals = new Avm2Locals(source, limits);
  const bindingText = (binding: string) => {
    const type = region.type?.text;
    if (!type) return `(${binding}:*)`;
    source.charge(type);
    const parts = type.split(".");
    for (const part of parts) scriptIdentifier(part, region.target);
    locals.lexical(type, region.target);
    if (parts[0] === binding)
      throw new ScriptStop("unsupported", region.target);
    return `(${binding}:${type})`;
  };
  if (region.binding) input.skipDebug(strings, region.start);
  const activation = region.start ? activationFrame(input) : undefined;
  if (region.binding) {
    if (activation === undefined || limits.classExport)
      throw new ScriptStop("unsupported", region.start);
    const { caught, from, to } = catchScope(
      input,
      region,
      activation,
      strings,
      limits.parameterSlots,
    );
    checkHandler(limits, region, caught, activation);
    if (limits.scopeLimit < 3 || limits.maxStack < 3)
      throw new ScriptStop("malformed", region.target);
    source.charge(region.binding);
    const binding = scriptIdentifier(region.binding, region.target);
    initialized = new Set();
    const main = segment(region.start, region.end, {});
    const fallback = segment(from, to, { binding });
    source.emit(
      `try ${block(main)} catch ${bindingText(binding)} ${block(fallback)}`,
    );
    return source.finish();
  }
  const setup = input.offset;
  const handler =
    activation === undefined
      ? undefined
      : handlerStart(input, region, strings, activation);
  input.offset = setup;
  const mark = source.budget.used;
  try {
    initialized = initialRegisters(input, region, handler, locals, strings);
  } catch (error) {
    if (
      !handler ||
      !(error instanceof ScriptStop) ||
      error.status !== "unsupported"
    )
      throw error;
    const conditional =
      conditionalReturn(input, region, limits, handler, strings) ??
      protectedStatements(input, region, limits, handler, (outer, resume) => {
        initialized = outer.initializedRegisters();
        let shared = false;
        const onFallthrough = () => {
          shared = true;
        };
        const main = segment(region.start, region.end, {
          outer,
          onFallthrough,
        });
        const fallback = segment(handler.startAt, resume, {
          outer,
          caught: handler.caught,
          onFallthrough,
        });
        if (
          !shared &&
          (resume !== input.reader.bytes.length - 1 ||
            input.reader.bytes[resume] !== 0x47)
        )
          throw new ScriptStop("unsupported", resume);
        return `try ${block(main)} catch (caught${handler.caught}:*) ${block(fallback)}`;
      });
    if (!conditional) throw error;
    source.budget.restore(mark);
    input.offset = setup;
    return conditional;
  }
  function segment(start: number, end: number, options: SegmentOptions) {
    input.offset = start;
    const code = input.reader.bytes.subarray(start, end);
    const exit = code.at(-1);
    if (
      !code.length ||
      (!options.onFallthrough &&
        !options.tail &&
        exit !== 0x48 &&
        exit !== 0x03)
    )
      throw new ScriptStop("unsupported", start);
    const result = translate(code, initialized, options);
    if (result.status !== "inferred")
      throw new ScriptStop(result.status, start + result.offset);
    return result.source;
  }
  let shared = false;
  const main = segment(
    region.start,
    region.end,
    handler?.destination === undefined
      ? {}
      : {
          onFallthrough: () => {
            shared = true;
          },
        },
  );
  const {
    caught,
    frame,
    startAt,
    destination: target,
  } = handler ?? handlerStart(input, region, strings);
  checkHandler(limits, region, caught, frame);
  const bytes = input.reader.bytes;
  const prefix = `try ${block(main)} catch ${bindingText("caught" + caught)}`;
  let destination = target;
  if (handler && !shared && destination !== undefined) {
    input.offset = startAt;
    input.skipDebug(strings, destination);
    if (input.offset === destination) destination = undefined;
  }
  const finalVoid = destination === bytes.length - 1 && bytes.at(-1) === 0x47;
  if (destination !== undefined && (shared || (handler && !finalVoid))) {
    let reachesTail = shared;
    const fallback =
      destination === startAt
        ? ""
        : segment(startAt, destination, {
            caught,
            onFallthrough: () => {
              reachesTail = true;
            },
          });
    if (!reachesTail) throw new ScriptStop("unsupported", destination);
    source.emit(`${prefix} ${block(fallback)}`);
    const tail = segment(destination, bytes.length, { tail: true });
    if (tail) source.emit(tail);
  } else {
    let stop = bytes.length;
    if (destination !== undefined) {
      if (!finalVoid) throw new ScriptStop("unsupported", region.end);
      stop--;
    }
    source.emit(`${prefix} ${block(segment(startAt, stop, { caught }))}`);
  }
  return source.finish();
};
