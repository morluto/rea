import { err, ok, type Result } from "../result.js";
import {
  DESKTOP_ENTRY_GROUP,
  DESKTOP_GROUP,
  DESKTOP_KEY,
  DESKTOP_KEY_SEPARATOR,
  DESKTOP_VALUE_ESCAPE,
  DESKTOP_VALUE_ESCAPES,
  ENV_PREFIX,
  ENV_UNSET_NAME,
  ENV_WRAPPER,
  EXEC_LEXEME,
  QUOTABLE,
  QUOTED_ESCAPE,
} from "./desktopLaunchSyntax.js";
import { DESKTOP_LINE_BREAK } from "./desktopTextSyntax.js";

export interface DesktopEntry {
  readonly type: string | null;
  readonly name: string | null;
  readonly exec: string | null;
  readonly try_exec: string | null;
  readonly path: string | null;
  readonly icon: string | null;
  readonly startup_wm_class: string | null;
  readonly categories: readonly string[];
  readonly mime_types: readonly string[];
  readonly terminal: boolean;
  readonly hidden: boolean | null;
  readonly malformed_line?: number;
}

const GROUP = new RegExp(String.raw`^(\s*)${DESKTOP_GROUP}(\s*)$`, "u");
const GLIB_GROUP_LEADING_SPACE = /^[ \t\f\r]*$/u;
const GLIB_GROUP_TRAILING_SPACE = /^[ \t]*$/u;
const GLIB_LINE_LEADING_SPACE = /^[ \t\f\r]*/u;
const INVALID_GROUP_NAME_CHARACTER = /[[\]\u0000-\u001f\u007f]/u;
const LINE_WITH_SEPARATOR = new RegExp(`(${DESKTOP_LINE_BREAK})`, "u");
const ENTRY = new RegExp(
  `^(?<key>${DESKTOP_KEY})(?<locale>\\[[A-Za-z0-9_.@-]+\\])?${DESKTOP_KEY_SEPARATOR}(?<value>.*)$`,
  "su",
);
const valueEscape = new RegExp(DESKTOP_VALUE_ESCAPE, "gu");
const BOOLEAN_VALUE = /^[ \t\f\r]*(true|false|1|0)[ \t\f\r]*$/u;

const readBoolean = (value: string): boolean | null => {
  const token = BOOLEAN_VALUE.exec(value)?.[1];
  return token === undefined ? null : token === "true" || token === "1";
};

const unescapeValue = (value: string): string =>
  value.replace(
    valueEscape,
    (match, next: string) => DESKTOP_VALUE_ESCAPES[next] ?? match,
  );

export const escapeDesktopEntryValue = (value: string): string => {
  let escaped = "";
  let leading = true;
  for (const character of value) {
    switch (character) {
      case " ":
        escaped += leading ? "\\s" : " ";
        break;
      case "\t":
        escaped += leading ? "\\t" : "\t";
        break;
      case "\n":
        escaped += "\\n";
        break;
      case "\r":
        escaped += "\\r";
        break;
      case "\\":
        escaped += "\\\\";
        leading = false;
        break;
      default:
        escaped += character;
        leading = false;
        break;
    }
  }
  return escaped;
};

const listValue = (value: string | undefined): readonly string[] => {
  if (value === undefined) return [];
  const entries: string[] = [];
  let entry = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    const next = value.charAt(index + 1);
    if (character === "\\" && next.length > 0) {
      entry +=
        next === ";" ? ";" : (DESKTOP_VALUE_ESCAPES[next] ?? `\\${next}`);
      index += 1;
    } else if (character === ";") {
      entries.push(entry);
      entry = "";
    } else entry += character;
  }
  if (entry.length > 0) entries.push(entry);
  return entries;
};

const readDesktopEntryFields = (text: string) => {
  const parts = text.split(LINE_WITH_SEPARATOR);
  const fields = new Map<
    string,
    {
      readonly value: string;
      readonly part: number;
      readonly booleanValue: boolean | null | undefined;
    }
  >();
  let group: string | undefined;
  let found = false;
  let malformedLine: number | undefined;
  for (let index = 0; index < parts.length; index += 2) {
    const raw = parts[index]!;
    const line = raw.replace(GLIB_LINE_LEADING_SPACE, "");
    if (line.length === 0 || line.startsWith("#")) continue;
    const [, leading = "", header, trailing = ""] = GROUP.exec(raw) ?? [];
    if (header !== undefined) {
      if (
        (group === undefined && header !== DESKTOP_ENTRY_GROUP) ||
        INVALID_GROUP_NAME_CHARACTER.test(header) ||
        !GLIB_GROUP_LEADING_SPACE.test(leading) ||
        !GLIB_GROUP_TRAILING_SPACE.test(trailing)
      )
        malformedLine ??= index / 2 + 1;
      group = header;
      found ||= group === DESKTOP_ENTRY_GROUP;
      continue;
    }
    const entry = ENTRY.exec(line);
    if (group === undefined || entry?.groups === undefined) {
      malformedLine ??= index / 2 + 1;
      continue;
    }
    if (group !== DESKTOP_ENTRY_GROUP || entry.groups.locale !== undefined)
      continue;
    const { key, value } = entry.groups;
    if (key !== undefined && value !== undefined) {
      const booleanValue =
        key === "Terminal" || key === "Hidden" ? readBoolean(value) : undefined;
      if (booleanValue === null) malformedLine ??= index / 2 + 1;
      fields.set(key, {
        value: key === "Type" ? value.trimEnd() : value,
        part: index,
        booleanValue,
      });
    }
  }
  return { parts, fields, found, malformedLine };
};

export const parseDesktopEntry = (
  text: string,
): Result<DesktopEntry, "missing_desktop_entry_group"> => {
  const { fields, found, malformedLine } = readDesktopEntryFields(text);
  if (!found) return err("missing_desktop_entry_group");
  const rawField = (key: string) => fields.get(key)?.value;
  const field = (key: string) => {
    const value = rawField(key);
    return value === undefined ? null : unescapeValue(value);
  };
  const hidden = fields.get("Hidden")?.booleanValue;
  return ok({
    type: field("Type"),
    name: field("Name"),
    exec: field("Exec"),
    try_exec: field("TryExec"),
    path: field("Path"),
    icon: field("Icon"),
    startup_wm_class: field("StartupWMClass"),
    categories: listValue(rawField("Categories")),
    mime_types: listValue(rawField("MimeType")),
    terminal: fields.get("Terminal")?.booleanValue ?? false,
    hidden: hidden === undefined ? false : hidden,
    ...(malformedLine === undefined ? {} : { malformed_line: malformedLine }),
  });
};

const execLexeme = new RegExp(EXEC_LEXEME, "uy");
const quotedEscape = new RegExp(QUOTED_ESCAPE, "gu");

export const tokenizeDesktopExec = (
  exec: string,
): Result<readonly string[], "unterminated_quote" | "empty_command"> => {
  const tokens: string[] = [];
  let current: string | undefined;
  execLexeme.lastIndex = 0;
  while (execLexeme.lastIndex < exec.length) {
    const part = execLexeme.exec(exec);
    if (part === null) return err("unterminated_quote");
    const [, quoted, unquoted, separator] = part;
    if (separator !== undefined) {
      if (current !== undefined) tokens.push(current);
      current = undefined;
    } else
      current =
        (current ?? "") + (quoted?.replace(quotedEscape, "$1") ?? unquoted!);
  }
  if (current !== undefined) tokens.push(current);
  return tokens.length === 0 ? err("empty_command") : ok(tokens);
};

/** Reserved characters an unquoted `Exec` argument must not contain. */
const EXEC_RESERVED = /[\t\n\r "'\\><~|&;$*?#()`]/u;
const quotable = new RegExp(QUOTABLE, "gu");

export const formatDesktopExec = (argv: readonly string[]): string =>
  argv
    .map((argument) =>
      argument.length > 0 && !EXEC_RESERVED.test(argument)
        ? argument
        : `"${argument.replace(quotable, (character) => `\\${character}`)}"`,
    )
    .join(" ");

export const replaceDesktopExec = (
  text: string,
  exec: string,
): Result<string, "missing_exec_line"> => {
  const { parts, fields } = readDesktopEntryFields(text);
  const execField = fields.get("Exec");
  if (execField === undefined) return err("missing_exec_line");
  parts[execField.part] = `Exec=${escapeDesktopEntryValue(exec)}`;
  return ok(parts.join(""));
};

export interface DesktopExecContext {
  readonly icon: string | null;
  readonly name: string | null;
  readonly location: string | null;
}

const FILE_FIELD_CODES = new Set(["%f", "%F", "%u", "%U"]);
const EXEC_FIELD_CODE = /%(.)/gsu;
const DEPRECATED_FIELD_CODES = new Set(["d", "D", "n", "N", "v", "m"]);

type DesktopExecFileArgument =
  | { readonly kind: "standalone"; readonly index: number }
  | {
      readonly kind: "embedded";
      readonly index: number;
      readonly prefix: string;
      readonly suffix: string;
    };

type DesktopExecExpansion = {
  readonly argv: readonly string[];
  readonly fileArgument: DesktopExecFileArgument | undefined;
};

export const expandDesktopExec = (
  tokens: readonly string[],
  context: DesktopExecContext,
  arguments_: readonly string[],
): Result<DesktopExecExpansion, { readonly code: string }> => {
  const expanded: string[] = [];
  let fileArgument: DesktopExecFileArgument | undefined;
  for (const token of tokens) {
    if (FILE_FIELD_CODES.has(token)) {
      fileArgument ??= { kind: "standalone", index: expanded.length };
      continue;
    }
    if (token === "%i") {
      if (context.icon !== null) expanded.push("--icon", context.icon);
      continue;
    }
    let argument = "";
    let consumed = 0;
    let fileOffset: number | undefined;
    let removed = false;
    for (const match of token.matchAll(EXEC_FIELD_CODE)) {
      const [field, code] = match;
      argument += token.slice(consumed, match.index);
      consumed = match.index + field.length;
      if (code === "%") argument += "%";
      else if (code === "c") argument += context.name ?? "";
      else if (code === "k") argument += context.location ?? "";
      else if (code === "f" || code === "u") {
        fileOffset ??= argument.length;
        removed = true;
      } else if (DEPRECATED_FIELD_CODES.has(code!)) removed = true;
      else return err({ code: field });
    }
    const remaining = token.slice(consumed);
    if (remaining.includes("%")) return err({ code: "%" });
    argument += remaining;
    if (fileOffset !== undefined)
      fileArgument ??= {
        kind: "embedded",
        index: expanded.length,
        prefix: argument.slice(0, fileOffset),
        suffix: argument.slice(fileOffset),
      };
    if (argument.length > 0 || !removed) expanded.push(argument);
  }
  return ok({ argv: [...expanded, ...arguments_], fileArgument });
};

export type DesktopCommandWrapper = {
  readonly program: string;
  readonly index: number;
  readonly environment: Readonly<Record<string, string>>;
  readonly clearEnvironment?: true;
  readonly unsetEnvironment?: readonly string[];
  readonly invalidUnset?: true;
  readonly chdir?: {
    readonly path: string;
    readonly start: number;
    readonly end: number;
    readonly includesClearEnvironment?: true;
  };
  readonly argumentIndex: number;
} & (
  | {
      readonly kind: "direct";
    }
  | { readonly kind: "flatpak"; readonly application_id: string | null }
);

const FLATPAK_RUN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--arch",
  "--command",
  "--cwd",
  "--branch",
  "--runtime",
  "--runtime-version",
  "--commit",
  "--runtime-commit",
  "--parent-pid",
  "--instance-id-fd",
  "--app-fd",
  "--usr-fd",
  "--bind-fd",
  "--ro-bind-fd",
  "--app-path",
  "--usr-path",
  "--installation",
  "--share",
  "--unshare",
  "--socket",
  "--nosocket",
  "--device",
  "--nodevice",
  "--allow",
  "--disallow",
  "--filesystem",
  "--nofilesystem",
  "--env",
  "--env-fd",
  "--unset-env",
  "--own-name",
  "--talk-name",
  "--no-talk-name",
  "--system-own-name",
  "--system-talk-name",
  "--system-no-talk-name",
  "--add-policy",
  "--remove-policy",
  "--persist",
  "--usb",
  "--nousb",
  "--usb-list",
  "--usb-list-file",
  "--allow-if",
  "--device-if",
  "--share-if",
  "--socket-if",
  "--a11y-own-name",
]);

const flatpakApplicationId = (ref: string | undefined): string | null => {
  if (ref === undefined || ref.startsWith("runtime/")) return null;
  const name = ref.startsWith("app/") ? ref.slice(4) : ref;
  const id = name.split("/", 1)[0];
  return id && id !== "." && id !== ".." ? id : null;
};

const flatpakApplication = (argv: readonly string[], start: number) => {
  for (let index = start; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--")
      return {
        application_id: flatpakApplicationId(argv[index + 1]),
        argumentIndex: Math.min(index + 2, argv.length),
      };
    if (!token.startsWith("-"))
      return {
        application_id: flatpakApplicationId(token),
        argumentIndex: index + 1,
      };
    if (FLATPAK_RUN_VALUE_OPTIONS.has(token)) index += 1;
  }
  return { application_id: null, argumentIndex: argv.length };
};

const envUnsetName = new RegExp(`^(?:${ENV_UNSET_NAME})$`, "u");
const envWrapper = new RegExp(`^${ENV_WRAPPER}$`, "u");
const envPhases = ENV_PREFIX.map(({ repeat, rules }) => ({
  repeat,
  rules: rules.map((rule) => ({
    rule,
    pattern: new RegExp(`^(?:${rule.pattern})$`, "u"),
  })),
}));

const envMatch = (phase: (typeof envPhases)[number], token: string) => {
  for (const { rule, pattern } of phase.rules) {
    const captures = pattern.exec(token);
    if (captures !== null) return { rule, captures };
  }
  return undefined;
};

const desktopEnvironment = (argv: readonly string[]) => {
  let index = 1;
  let clearEnvironment = false;
  let chdir: DesktopCommandWrapper["chdir"];
  const unsetEnvironment: string[] = [];
  const environment: Record<string, string> = Object.create(null);
  for (const phase of envPhases) {
    while (index < argv.length) {
      const token = argv[index]!;
      const match = envMatch(phase, token);
      if (match === undefined) break;
      const { rule, captures } = match;
      const start = index;
      index += 1;
      if (rule.kind === "clear") clearEnvironment = true;
      if (rule.kind === "assignment") {
        const split = token.indexOf("=");
        environment[token.slice(0, split)] = token.slice(split + 1);
      }
      if (rule.kind === "chdir" || rule.kind === "unset") {
        const attached =
          rule.operand === undefined ? undefined : captures[rule.operand];
        const separate = attached === undefined;
        const value = separate ? (argv[index] ?? "") : attached;
        if (separate) index += 1;
        const combined =
          rule.clear !== undefined && Boolean(captures[rule.clear]);
        clearEnvironment ||= combined;
        if (rule.kind === "unset") unsetEnvironment.push(value);
        else
          chdir = {
            path: value,
            start,
            end: index,
            ...(combined ? { includesClearEnvironment: true as const } : {}),
          };
      }
      if (!phase.repeat) break;
    }
  }
  return { index, chdir, clearEnvironment, environment, unsetEnvironment };
};

export const unwrapDesktopCommand = (
  argv: readonly string[],
): DesktopCommandWrapper => {
  const { index, chdir, clearEnvironment, environment, unsetEnvironment } =
    envWrapper.test(argv[0] ?? "")
      ? desktopEnvironment(argv)
      : {
          index: 0,
          chdir: undefined,
          clearEnvironment: false,
          unsetEnvironment: [],
          environment: Object.create(null) as Record<string, string>,
        };
  const program = argv[index] ?? "";
  const wrapperOptions = {
    ...(chdir === undefined ? {} : { chdir }),
    ...(clearEnvironment ? { clearEnvironment: true as const } : {}),
    ...(unsetEnvironment.length === 0 ? {} : { unsetEnvironment }),
    ...(!clearEnvironment &&
    unsetEnvironment.some((name) => !envUnsetName.test(name))
      ? { invalidUnset: true as const }
      : {}),
  };
  if (program.split("/").at(-1) === "flatpak" && argv[index + 1] === "run")
    return {
      kind: "flatpak",
      program,
      index,
      environment,
      ...flatpakApplication(argv, index + 2),
      ...wrapperOptions,
    };
  return {
    kind: "direct",
    program,
    environment,
    index,
    argumentIndex: index + 1,
    ...wrapperOptions,
  };
};
