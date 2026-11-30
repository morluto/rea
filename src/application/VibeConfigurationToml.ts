import { ConfigurationError } from "../domain/configurationErrors.js";
import { PRODUCT_IDENTITY } from "../identity.js";

/** Refusal when a surgical Vibe TOML edit cannot preserve unrelated text. */
export class VibeConfigurationEditError extends ConfigurationError {}
import {
  clientConfigurationRecordSchema,
  clientConfigurationValuesEqual,
  isEmptyClientConfigurationText,
} from "./ClientConfigurationValues.js";
import {
  endOfContainer,
  endOfTomlValue,
  isBlankOrComment,
  parseAssignment,
  parseClientToml,
  parseTomlTableHeader,
  readTrivia,
  rebuildDelimitedEntries,
  skipWsAndComments,
  tomlCommentLines,
  tomlInlineKey,
  tomlInlineValue,
  tomlStringModeAfter,
  withoutTrailingLineFeeds,
  type InlinePair,
  type TomlStringMode,
} from "./ClientConfigurationToml.js";

const VIBE_ENTRY_FIELD_ORDER = ["name", "transport", "command", "args"];

const isPlainTomlObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Date);

const isTomlTableArray = (
  value: unknown,
): value is readonly Record<string, unknown>[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (item) => clientConfigurationRecordSchema.safeParse(item).success,
  );

const stripCarriageReturn = (line: string): string =>
  line.endsWith("\r") ? line.slice(0, -1) : line;

const orderedEntryKeys = (
  entry: Record<string, unknown>,
): readonly string[] => {
  const keys = Object.keys(entry);
  const leading = VIBE_ENTRY_FIELD_ORDER.filter((key) =>
    Object.hasOwn(entry, key),
  );
  const rest = keys.filter((key) => !VIBE_ENTRY_FIELD_ORDER.includes(key));
  return [...leading, ...rest];
};

const stringifyVibeTableArray = (
  items: readonly Record<string, unknown>[],
  path: string,
): string =>
  items
    .map((item) => {
      const fields: string[] = [`[[${path}]]`];
      const sections: string[] = [];
      for (const name of orderedEntryKeys(item)) {
        const value = item[name];
        const key = tomlInlineKey(name);
        const childPath = `${path}.${key}`;
        if (isPlainTomlObject(value))
          sections.push(stringifyVibeToml(value, childPath));
        else if (isTomlTableArray(value))
          sections.push(stringifyVibeTableArray(value, childPath));
        else fields.push(`${key} = ${tomlInlineValue(value)}`);
      }
      sections.unshift(`${fields.join("\n")}\n`);
      return sections.join("\n");
    })
    .join("\n");

/** Serialize a Vibe TOML document with `[[table]]` array-of-tables sections. */
export const stringifyVibeToml = (
  table: Record<string, unknown>,
  path = "",
): string => {
  const fields: string[] = [];
  const sections: string[] = [];
  for (const [name, value] of Object.entries(table)) {
    const key = tomlInlineKey(name);
    const childPath = path === "" ? key : `${path}.${key}`;
    if (isPlainTomlObject(value))
      sections.push(stringifyVibeToml(value, childPath));
    else if (isTomlTableArray(value))
      sections.push(stringifyVibeTableArray(value, childPath));
    else fields.push(`${key} = ${tomlInlineValue(value)}`);
  }
  if (path !== "" && (fields.length > 0 || sections.length === 0))
    fields.unshift(`[${path}]`);
  if (fields.length > 0) sections.unshift(`${fields.join("\n")}\n`);
  return sections.join("\n");
};

/** All `[[mcp_servers]]` table entries in `document` whose `name` matches `serverKey`. */
export const vibeServerEntries = (
  document: Record<string, unknown>,
  serverKey: string,
): readonly Record<string, unknown>[] => {
  if (!Array.isArray(document.mcp_servers)) return [];
  const matches: Record<string, unknown>[] = [];
  for (const item of document.mcp_servers) {
    const parsed = clientConfigurationRecordSchema.safeParse(item);
    if (parsed.success && parsed.data.name === serverKey)
      matches.push(parsed.data);
  }
  return matches;
};

const isVibeServerArrayHeader = (header: {
  readonly path: readonly string[];
  readonly array: boolean;
}): boolean =>
  header.array && header.path.length === 1 && header.path[0] === "mcp_servers";

const isVibeServerSubtableHeader = (header: {
  readonly path: readonly string[];
  readonly array: boolean;
}): boolean => header.path.length > 1 && header.path[0] === "mcp_servers";

/** End line (exclusive) of one TOML table section up to the next header. */
const vibeSectionRange = (
  lines: readonly string[],
  startIndex: number,
): number => {
  let index = startIndex + 1;
  let mode: TomlStringMode = "none";
  while (index < lines.length) {
    const line = stripCarriageReturn(lines[index] ?? "");
    if (mode !== "none") {
      mode = tomlStringModeAfter(line, mode);
      index += 1;
      continue;
    }
    if (parseTomlTableHeader(line) !== undefined) break;
    mode = tomlStringModeAfter(line, "none");
    index += 1;
  }
  // Keep trailing comments and blank lines attached to the following section.
  let end = index;
  while (
    end > startIndex + 1 &&
    isBlankOrComment(stripCarriageReturn(lines[end - 1] ?? ""))
  )
    end -= 1;
  return end;
};

const vibeBlockServerName = (blockText: string): string | undefined => {
  try {
    const parsed = parseClientToml(blockText);
    const list = parsed.mcp_servers;
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const entry = clientConfigurationRecordSchema.safeParse(list[0]);
    return entry.success && typeof entry.data.name === "string"
      ? entry.data.name
      : undefined;
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const vibeInlineEntryName = (elementText: string): string | undefined => {
  try {
    const value = parseClientToml(`value = ${elementText}`).value;
    const parsed = clientConfigurationRecordSchema.safeParse(value);
    return parsed.success && typeof parsed.data.name === "string"
      ? parsed.data.name
      : undefined;
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const editInlineVibeServerArray = (
  arrayText: string,
  serverKey: string,
  entry: Record<string, unknown> | undefined,
):
  | { readonly text: string; readonly comments: readonly string[] }
  | undefined => {
  if (!arrayText.startsWith("[")) return undefined;
  const end = endOfContainer(arrayText, 0);
  if (arrayText[end - 1] !== "]") return undefined;
  const pairs: InlinePair[] = [];
  const comments: string[] = [];
  let index = 1;
  let trailing = "";
  const insertion = entry === undefined ? undefined : tomlInlineValue(entry);
  let replaced = false;
  while (index < end - 1) {
    const trivia = readTrivia(arrayText, index, end - 1);
    if (trivia.next >= end - 1) {
      trailing = trivia.text;
      break;
    }
    const valueEnd = endOfTomlValue(arrayText, trivia.next);
    if (valueEnd > end - 1) return undefined;
    const itemText = arrayText.slice(trivia.next, valueEnd);
    const matches = vibeInlineEntryName(itemText) === serverKey;
    if (matches) {
      for (const comment of tomlCommentLines(itemText)) comments.push(comment);
      if (insertion !== undefined && !replaced) {
        pairs.push({ leading: trivia.text, text: insertion, drop: false });
        replaced = true;
      } else {
        pairs.push({ leading: trivia.text, text: itemText, drop: true });
      }
    } else {
      pairs.push({ leading: trivia.text, text: itemText, drop: false });
    }
    index = valueEnd;
  }
  const trailingInsertion = replaced ? undefined : insertion;
  if (
    trailingInsertion === undefined &&
    !replaced &&
    pairs.every((pair) => !pair.drop)
  )
    return { text: arrayText, comments };
  return {
    text: rebuildDelimitedEntries(pairs, trailing, trailingInsertion, "[", "]"),
    comments,
  };
};

const formatVibeEntryLines = (
  entry: Record<string, unknown>,
  crlf: boolean,
): readonly string[] => {
  const fragment = withoutTrailingLineFeeds(
    stringifyVibeTableArray([entry], "mcp_servers"),
  );
  return fragment.split("\n").map((line) => (crlf ? `${line}\r` : line));
};

const computeLineStarts = (lines: readonly string[]): readonly number[] => {
  const starts: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    starts.push(cursor);
    cursor += line.length + 1;
  }
  return starts;
};

const assignmentEndLine = (
  text: string,
  lineStarts: readonly number[],
  lineIndex: number,
  equals: number,
): {
  readonly lineStart: number;
  readonly valueOffset: number;
  readonly valueEnd: number;
  readonly statementEnd: number;
  readonly endLine: number;
} => {
  const lineStart = lineStarts[lineIndex] ?? 0;
  const valueOffset = lineStart + equals + 1;
  const valueEnd = endOfTomlValue(text, valueOffset);
  let statementEnd = valueEnd;
  while (statementEnd < text.length && text[statementEnd] !== "\n")
    statementEnd += 1;
  const lastOffset = Math.max(statementEnd - 1, lineStart);
  let endLine = lineIndex;
  while (
    endLine + 1 < lineStarts.length &&
    (lineStarts[endLine + 1] ?? 0) <= lastOffset
  )
    endLine += 1;
  return { lineStart, valueOffset, valueEnd, statementEnd, endLine };
};

interface VibeEditState {
  readonly kept: string[];
  readonly pending: string[];
  replaced: boolean;
  inlineArray: boolean;
  /** Whether the most recent `[[mcp_servers]]` header belongs to `serverKey`. */
  currentServerIsTarget: boolean;
}

const flushPending = (state: VibeEditState): void => {
  for (const line of state.pending) state.kept.push(line);
  state.pending.length = 0;
};

const appendVibeLines = (
  kept: string[],
  lines: readonly string[],
  crlf: boolean,
): void => {
  for (const line of lines)
    kept.push(crlf && !line.endsWith("\r") ? `${line}\r` : line);
};

interface VibeBlockContext {
  readonly lines: readonly string[];
  readonly serverKey: string;
  readonly entry: Record<string, unknown> | undefined;
  readonly crlf: boolean;
  readonly state: VibeEditState;
}

const handleVibeServerBlock = (
  lineIndex: number,
  context: VibeBlockContext,
): number => {
  const { lines, serverKey, entry, crlf, state } = context;
  const endIndex = vibeSectionRange(lines, lineIndex);
  const blockLines = lines.slice(lineIndex, endIndex);
  const blockText = blockLines.map(stripCarriageReturn).join("\n");
  const isTarget = vibeBlockServerName(blockText) === serverKey;
  state.currentServerIsTarget = isTarget;
  if (!isTarget) {
    flushPending(state);
    for (const line of blockLines) state.kept.push(line);
    return endIndex;
  }
  const comments = tomlCommentLines(blockText);
  if (entry !== undefined && !state.replaced) {
    flushPending(state);
    appendVibeLines(state.kept, comments, crlf);
    for (const line of formatVibeEntryLines(entry, crlf)) state.kept.push(line);
    state.replaced = true;
  } else if (comments.length > 0) {
    flushPending(state);
    appendVibeLines(state.kept, comments, crlf);
  } else {
    state.pending.length = 0;
  }
  return endIndex;
};

const handleVibeServerSubtable = (
  lineIndex: number,
  context: {
    readonly lines: readonly string[];
    readonly crlf: boolean;
    readonly state: VibeEditState;
  },
): number => {
  const { lines, crlf, state } = context;
  const endIndex = vibeSectionRange(lines, lineIndex);
  const blockLines = lines.slice(lineIndex, endIndex);
  if (!state.currentServerIsTarget) {
    flushPending(state);
    for (const line of blockLines) state.kept.push(line);
    return endIndex;
  }
  const blockText = blockLines.map(stripCarriageReturn).join("\n");
  const comments = tomlCommentLines(blockText);
  if (comments.length > 0) {
    flushPending(state);
    appendVibeLines(state.kept, comments, crlf);
  } else {
    state.pending.length = 0;
  }
  return endIndex;
};

interface VibeAssignmentContext {
  readonly source: string;
  readonly lines: readonly string[];
  readonly lineStarts: readonly number[];
  readonly tablePath: readonly string[];
  readonly serverKey: string;
  readonly entry: Record<string, unknown> | undefined;
  readonly crlf: boolean;
  readonly state: VibeEditState;
}

const handleVibeAssignment = (
  lineIndex: number,
  assignment: { readonly segments: readonly string[]; readonly equals: number },
  context: VibeAssignmentContext,
): number => {
  const {
    source,
    lines,
    lineStarts,
    tablePath,
    serverKey,
    entry,
    crlf,
    state,
  } = context;
  const span = assignmentEndLine(
    source,
    lineStarts,
    lineIndex,
    assignment.equals,
  );
  const open = skipWsAndComments(source, span.valueOffset);
  const isRootInlineServers =
    tablePath.length === 0 &&
    assignment.segments.length === 1 &&
    assignment.segments[0] === "mcp_servers" &&
    source[open] === "[";
  flushPending(state);
  if (isRootInlineServers) {
    const edited = editInlineVibeServerArray(
      source.slice(open, span.valueEnd),
      serverKey,
      entry,
    );
    const replacement =
      edited === undefined
        ? source.slice(span.lineStart, span.statementEnd)
        : `${source.slice(span.lineStart, open)}${edited.text}${source.slice(span.valueEnd, span.statementEnd)}`;
    for (const piece of replacement.split("\n")) state.kept.push(piece);
    if (edited !== undefined)
      appendVibeLines(state.kept, edited.comments, crlf);
    state.inlineArray = true;
    state.replaced = true;
  } else {
    for (let i = lineIndex; i <= span.endLine; i += 1)
      state.kept.push(lines[i] ?? "");
  }
  return span.endLine + 1;
};

const finalizeVibeBody = (
  kept: readonly string[],
  originalText: string,
  entry: Record<string, unknown> | undefined,
  options: { readonly crlf: boolean; readonly inserted: boolean },
): string => {
  let body = kept.join("\n");
  if (body.endsWith("\r")) body += "\n";
  if (entry !== undefined && !options.inserted) {
    let fragment = withoutTrailingLineFeeds(
      stringifyVibeTableArray([entry], "mcp_servers"),
    );
    if (options.crlf) fragment = fragment.replaceAll("\n", "\r\n");
    const nl = options.crlf ? "\r\n" : "\n";
    const endedWithNewline = body.endsWith("\n");
    const base = withoutTrailingLineFeeds(body);
    const trimmed =
      endedWithNewline && base.endsWith("\r") ? base.slice(0, -1) : base;
    body =
      trimmed.length === 0
        ? `${fragment}${nl}`
        : `${trimmed}${nl}${nl}${fragment}${nl}`;
  }
  if (originalText.endsWith("\n") && !body.endsWith("\n"))
    body += originalText.endsWith("\r\n") ? "\r\n" : "\n";
  return body;
};

const upsertVibeServerSection = (
  originalText: string,
  serverKey: string,
  entry: Record<string, unknown> | undefined,
): string => {
  const bom = originalText.startsWith("\uFEFF");
  const source = bom ? originalText.slice(1) : originalText;
  const crlf =
    source.includes("\r\n") && !source.replaceAll("\r\n", "").includes("\n");
  const lines = source.split("\n");
  const lineStarts = computeLineStarts(lines);
  const state: VibeEditState = {
    kept: [],
    pending: [],
    replaced: false,
    inlineArray: false,
    currentServerIsTarget: false,
  };
  let mode: TomlStringMode = "none";
  let tablePath: readonly string[] = [];
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const physical = lines[lineIndex] ?? "";
    const line = stripCarriageReturn(physical);
    if (mode !== "none") {
      mode = tomlStringModeAfter(line, mode);
      state.kept.push(physical);
      lineIndex += 1;
      continue;
    }
    const header = parseTomlTableHeader(line);
    if (header !== undefined) {
      tablePath = header.path;
      if (isVibeServerArrayHeader(header)) {
        lineIndex = handleVibeServerBlock(lineIndex, {
          lines,
          serverKey,
          entry,
          crlf,
          state,
        });
        continue;
      }
      if (isVibeServerSubtableHeader(header)) {
        lineIndex = handleVibeServerSubtable(lineIndex, {
          lines,
          crlf,
          state,
        });
        continue;
      }
      flushPending(state);
      state.kept.push(physical);
      lineIndex += 1;
      continue;
    }
    const assignment = parseAssignment(line);
    if (assignment !== undefined) {
      lineIndex = handleVibeAssignment(lineIndex, assignment, {
        source,
        lines,
        lineStarts,
        tablePath,
        serverKey,
        entry,
        crlf,
        state,
      });
      mode = "none";
      continue;
    }
    if (isBlankOrComment(line)) {
      if (line.trimStart().startsWith("#")) {
        flushPending(state);
        state.kept.push(physical);
      } else state.pending.push(physical);
      lineIndex += 1;
      continue;
    }
    mode = tomlStringModeAfter(line, "none");
    flushPending(state);
    state.kept.push(physical);
    lineIndex += 1;
  }
  flushPending(state);
  const body = finalizeVibeBody(state.kept, originalText, entry, {
    crlf,
    inserted: state.replaced || state.inlineArray,
  });
  return bom ? `\uFEFF${body}` : body;
};

const withoutEmptyVibeServerArray = (
  document: Record<string, unknown>,
): Record<string, unknown> => {
  if (!Array.isArray(document.mcp_servers) || document.mcp_servers.length > 0)
    return document;
  const { mcp_servers: empty, ...rest } = document;
  void empty;
  return rest;
};

const vibeTomlTextHolds = (
  text: string,
  document: Record<string, unknown>,
): boolean => {
  try {
    return clientConfigurationValuesEqual(
      withoutEmptyVibeServerArray(
        clientConfigurationRecordSchema.parse(parseClientToml(text)),
      ),
      withoutEmptyVibeServerArray(document),
    );
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};

/**
 * Keep an existing Mistral Vibe `config.toml` intact aside from REA's
 * `[[mcp_servers]]` entry. Refuses the edit instead of silently rewriting
 * unrelated text if the surgical result would alter any other parsed value.
 */
export const serializeVibeConfiguration = (
  document: Record<string, unknown>,
  originalText: string | undefined,
): string => {
  if (
    originalText === undefined ||
    isEmptyClientConfigurationText(originalText)
  )
    return stringifyVibeToml(document);
  const edited = upsertVibeServerSection(
    originalText,
    PRODUCT_IDENTITY.mcpServerKey,
    vibeServerEntries(document, PRODUCT_IDENTITY.mcpServerKey).at(-1),
  );
  if (!vibeTomlTextHolds(edited, document))
    throw new VibeConfigurationEditError(
      "Mistral Vibe CLI config.toml could not be edited in place without altering unrelated settings or comments; update the file manually instead.",
    );
  return edited;
};
