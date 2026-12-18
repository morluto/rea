import type { NuitkaConstantValue } from "./nuitkaFacts.js";
import {
  NUITKA_CODE_KINDS,
  NUITKA_CONTAINER_SHAPES,
  NUITKA_TEXT_FORMS,
  nuitkaCodeFlagNames,
  type NuitkaCodeKind,
} from "./NuitkaConstantValueSpec.js";
import {
  NUITKA_CONST_CODE_FLAG,
  NUITKA_CONST_TAG,
} from "./NuitkaWireFormat.js";
import {
  elementCountOf,
  isPublished,
  type Attempt,
  type ContainerField,
  type Failure,
  type Field,
  type NumberRead,
  type Read,
  type TextField,
} from "./NuitkaConstantValueRead.js";

const TAG = NUITKA_CONST_TAG;

type CodeObjectValue = Extract<
  NuitkaConstantValue,
  { value_kind: "code-object" }
>;

type MutableCodeObject = {
  -readonly [K in keyof CodeObjectValue]: CodeObjectValue[K];
};

export interface CodeObjectSource {
  readonly end: number;
  readonly count: (at: number) => NumberRead | Failure;
  readonly field: (at: number) => Attempt;
  readonly tag: (at: number) => number | null;
}

const initialArgumentCount = (kind: NuitkaCodeKind): number =>
  kind === "generator-expression" ? 1 : 0;

export const readCodeObject = (
  tag: number,
  offset: number,
  publish: boolean,
  source: CodeObjectSource,
): Attempt => {
  const kind = NUITKA_CODE_KINDS.get(tag);
  if (kind === undefined) return { failure: "unknown-tag", at: offset, tag };
  const flags = source.count(offset + 1);
  if ("failure" in flags) return flags;
  const value: MutableCodeObject = {
    value_kind: "code-object",
    code_kind: kind,
    name: kind === "module" ? "<module>" : "<genexpr>",
    line_number: 1,
    variable_count: null,
    argument_count: initialArgumentCount(kind),
    keyword_only_count: 0,
    positional_only_count: 0,
    qualname: null,
    free_variable_count: null,
    flags: nuitkaCodeFlagNames(flags.value),
  };
  const kept = publish ? value : { nestedKind: "code-object" as const };
  const stopped = (): Read => ({
    kept,
    next: source.end,
    depthExceeded: true,
    repeatsPrevious: false,
  });
  const header = codeHeader(value, flags.next, source);
  if ("failure" in header) return header;
  if ("depthExceeded" in header) return stopped();
  const tail = codeTail(value, header.next, flags.value, source);
  if ("failure" in tail) return tail;
  if ("depthExceeded" in tail) return stopped();
  return {
    kept,
    next: tail.next,
    depthExceeded: false,
    repeatsPrevious: false,
  };
};

const codeHeader = (
  value: MutableCodeObject,
  cursor: number,
  source: CodeObjectSource,
): Field => {
  if (value.code_kind === "module") return { next: cursor };
  let at = cursor;
  if (value.code_kind !== "generator-expression") {
    const name = textField(at, "name", source);
    if ("failure" in name || "depthExceeded" in name) return name;
    value.name = name.text;
    at = name.next;
  }
  const line = source.count(at);
  if ("failure" in line) return line;
  value.line_number = line.value + 1;
  at = line.next;
  const variables = containerField(at, "variable names", source);
  if ("failure" in variables || "depthExceeded" in variables) return variables;
  value.variable_count = variables.count;
  if (value.code_kind !== "function") return { next: variables.next };
  const arguments_ = source.count(variables.next);
  if ("failure" in arguments_) return arguments_;
  value.argument_count = arguments_.value;
  return { next: arguments_.next };
};

const codeTail = (
  value: MutableCodeObject,
  cursor: number,
  flags: number,
  source: CodeObjectSource,
): Field => {
  let at = cursor;
  if ((flags & NUITKA_CONST_CODE_FLAG.qualname) !== 0) {
    const prefix = textField(at, "qualified name", source);
    if ("failure" in prefix || "depthExceeded" in prefix) return prefix;
    value.qualname = `${prefix.text}.${value.name}`;
    at = prefix.next;
  }
  if ((flags & NUITKA_CONST_CODE_FLAG.freeVars) !== 0) {
    const free = containerField(at, "free variables", source);
    if ("failure" in free || "depthExceeded" in free) return free;
    value.free_variable_count = free.count;
    at = free.next;
  }
  const keywordOnly = announcedCount(
    NUITKA_CONST_CODE_FLAG.kwOnly,
    at,
    flags,
    source,
  );
  if (keywordOnly !== null) {
    if ("failure" in keywordOnly) return keywordOnly;
    value.keyword_only_count = keywordOnly.value + 1;
    at = keywordOnly.next;
  }
  const positionalOnly = announcedCount(
    NUITKA_CONST_CODE_FLAG.posOnly,
    at,
    flags,
    source,
  );
  if (positionalOnly !== null) {
    if ("failure" in positionalOnly) return positionalOnly;
    value.positional_only_count = positionalOnly.value + 1;
    at = positionalOnly.next;
  }
  return { next: at };
};

const announcedCount = (
  flag: number,
  at: number,
  flags: number,
  source: CodeObjectSource,
): NumberRead | Failure | null => {
  if ((flags & flag) === 0) return null;
  return source.count(at);
};

function fieldTagProblem(
  at: number,
  tag: number | null,
  takes: (tag: number) => boolean,
  reason: string,
): Failure | null {
  if (tag === null) return { failure: "truncated", at };
  if (tag !== TAG.end && !takes(tag)) return { failure: "corrupt", at, reason };
  return null;
}

const textField = (
  at: number,
  what: string,
  source: CodeObjectSource,
): TextField => {
  const problem = fieldTagProblem(
    at,
    source.tag(at),
    (tag) => NUITKA_TEXT_FORMS.has(tag),
    `the code object ${what} is not valid UTF-8 text`,
  );
  if (problem !== null) return problem;
  const read = source.field(at);
  if ("failure" in read) return read;
  if (
    !isPublished(read.kept) ||
    read.kept.value_kind !== "text" ||
    read.kept.text === null
  )
    return {
      failure: "corrupt",
      at,
      reason: `the code object ${what} is not valid UTF-8 text`,
    };
  return { next: read.next, text: read.kept.text };
};

const containerField = (
  at: number,
  what: string,
  source: CodeObjectSource,
): ContainerField => {
  const problem = fieldTagProblem(
    at,
    source.tag(at),
    (tag) => NUITKA_CONTAINER_SHAPES.has(tag),
    `the code object ${what} are not a container`,
  );
  if (problem !== null) return problem;
  const read = source.field(at);
  if ("failure" in read) return read;
  if (read.depthExceeded) return { depthExceeded: true };
  const count = elementCountOf(read.kept);
  if (count === null)
    return {
      failure: "corrupt",
      at,
      reason: `the code object ${what} are not a container`,
    };
  return { next: read.next, count };
};
