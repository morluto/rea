/** The code object value of the Nuitka 4.3.5 constants blob.
 *
 * Four tags store a code object: a function, the module, a class body and a
 * generator expression. Each opens with its flags, and the tag and the flags
 * together decide which fields follow
 * (`_unpackBlobConstantObjectCodeObject` in `HelpersConstantsBlob.c`):
 *
 * - the module code object stores its flags alone;
 * - every other kind stores a line number, one below Python's, and its
 *   variable names as a tuple;
 * - a function stores a name before the line and an argument count after the
 *   names; a class body stores the name and no count; a generator expression
 *   stores neither, takes the iterator as its only argument and is named
 *   `<genexpr>`;
 * - the flags then announce, in this order: a qualified-name prefix, the
 *   free-variable names, and the counts of keyword-only and positional-only
 *   arguments, each stored one below its value.
 */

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

/** What reading a code object needs from the value reader around it. */
export interface CodeObjectSource {
  /** The end of the chunk part: a stop returns it as the lost position. */
  readonly end: number;
  /** A count, line number or flags field of the code object. */
  readonly count: (at: number) => NumberRead | Failure;
  /** One field value of the code object, read and published. The caller
   * checks that its tag is of the kind the field takes before reading it. */
  readonly field: (at: number) => Attempt;
  /** The tag at `at`, or null past the end of the part. */
  readonly tag: (at: number) => number | null;
}

/** The argument count a kind fixes before its fields are read. */
const initialArgumentCount = (kind: NuitkaCodeKind): number =>
  kind === "generator-expression" ? 1 : 0;

/**
 * Reads the code object that starts at `offset`, behind its tag. A field
 * past the nesting ceiling stops the value: what was read so far is kept,
 * with its kind, and the position is lost.
 */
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

/** Name, line, variable names and argument count; a module code object has
 * none of them. */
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
  // Line numbers are stored one below their value.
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

/** The optional fields the flags announce, for every kind alike. */
const codeTail = (
  value: MutableCodeObject,
  cursor: number,
  flags: number,
  source: CodeObjectSource,
): Field => {
  let at = cursor;
  if ((flags & NUITKA_CONST_CODE_FLAG.qualname) !== 0) {
    // The blob stores the qualifier before the final dot; the runtime
    // joins it with the name.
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
  // The two flags are independent: a function may take positional-only
  // arguments and no keyword-only ones, so one absent count never ends the
  // other's read.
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

/** The count a set flag announces, stored one below its value; null when
 * the flag is clear and the field is absent. */
const announcedCount = (
  flag: number,
  at: number,
  flags: number,
  source: CodeObjectSource,
): NumberRead | Failure | null => {
  if ((flags & flag) === 0) return null;
  return source.count(at);
};

/** Why a field's tag is of the wrong kind, or null when the value may be
 * read. The tag is checked before the field is entered, so no compound tag
 * can recurse through a field without the containers around it growing. The
 * end tag is left to the read, which reports it as the chunk's own end. */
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
