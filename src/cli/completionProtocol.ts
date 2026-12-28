import { z } from "zod";

import {
  declaredOptionType,
  isCountOption,
  optionFlagName,
  optionKeysByFlag,
} from "./optionFields.js";

export type CompletionShell = "bash" | "zsh" | "fish" | "nushell";

export const FILE_FALLBACK_MARKER = ":rea-file-fallback";

export interface CompletionCommand {
  readonly description?: string | undefined;
  readonly options?: z.ZodObject | undefined;
  readonly alias?: Readonly<Record<string, string>> | undefined;
  readonly _group?: true | undefined;
  readonly commands?: ReadonlyMap<string, CompletionCommand> | undefined;
  readonly root?: CompletionCommand | undefined;
  readonly _alias?: true | undefined;
  readonly target?: string | undefined;
}

export interface CompletionGlobals {
  readonly schema: z.ZodObject;
  readonly alias?: Readonly<Record<string, string>> | undefined;
}

export interface CompletionCandidate {
  readonly value: string;
  readonly description?: string | undefined;
  readonly noSpace?: true | undefined;
}

const BASH_OPERATOR = /^[&();<>|]/u;

export const bashCompletionInput = (
  words: readonly string[],
  index: number,
  line: string,
  fragment: string,
) => {
  const assembled: string[] = [];
  let end = 0;
  let replacementPrefix = "";
  for (let position = 0; position <= index; position += 1) {
    const atCursor = position === index;
    const word = atCursor
      ? line.slice(end).replace(/^[ \t\n]+/u, "")
      : words[position]!;
    const start = atCursor
      ? line.length - word.length
      : line.indexOf(word, end);
    if (start < end) return undefined;
    const previous = assembled.at(-1);
    const cursorBeforeWordBreak = atCursor && word === "" && fragment !== "";
    if (
      start === end &&
      !cursorBeforeWordBreak &&
      previous !== undefined &&
      !BASH_OPERATOR.test(words[position - 1]!) &&
      !BASH_OPERATOR.test(word)
    ) {
      const joined = previous + word;
      assembled[assembled.length - 1] = joined;
      if (atCursor && joined.endsWith(fragment))
        replacementPrefix = joined.slice(0, joined.length - fragment.length);
    } else {
      assembled.push(atCursor ? (words[position] ?? word) : word);
    }
    end = start + word.length;
  }
  let current = assembled.pop() ?? "";
  const opening = /^(?:--[\w-]+=)?["']/u.exec(current);
  if (
    opening !== null &&
    !fragment.startsWith("-") &&
    current.slice(opening[0].length) === fragment
  ) {
    replacementPrefix = opening[0].slice(0, -1);
    current = replacementPrefix + fragment;
  }
  return {
    before: assembled.slice(1),
    current,
    replacementPrefix,
  };
};

const identifier = (name: string): string =>
  name.replace(/[^a-zA-Z0-9_]/gu, "_");

export const bashCompletionScript = (name: string): string => {
  const id = identifier(name);
  const command = `'${name.replaceAll("'", "'\\''")}'`;
  return `_incur_complete_${id}() {
    local IFS=$'\\013'
    local _COMPLETE_INDEX=\${COMP_CWORD}
    local _line=\${COMP_LINE-}
    local _completions _output
    if ! _output=$(
        export COMPLETE="bash"
        export _COMPLETE_INDEX="$_COMPLETE_INDEX"
        export _COMPLETE_BASH_LINE="\${_line:0:\${COMP_POINT:-0}}"
        export _COMPLETE_BASH_FRAGMENT="\${2-}"
        ${command} -- "\${COMP_WORDS[@]}"
    ); then
        unset COMPREPLY
        return
    fi
    # Split the protocol records without expanding pathname patterns.
    read -r -d '' -a _completions < <(printf '%s\\0' "$_output")
    local _nospace=false
    local _nospace_marker=$'\\001'
    local _c
    COMPREPLY=()
    for _c in "\${_completions[@]}"; do
        if [[ "$_c" == *"$_nospace_marker" ]]; then
            _nospace=true
            COMPREPLY+=("\${_c%"$_nospace_marker"}")
        else
            COMPREPLY+=("$_c")
        fi
    done
    if [[ $_nospace == true ]] && type compopt >/dev/null 2>&1; then
        compopt -o nospace
    fi
    return 0
}
complete -o default -o bashdefault -o nosort -F _incur_complete_${id} ${command} 2>/dev/null ||
    complete -o default -o bashdefault -F _incur_complete_${id} ${command}`;
};

const zshCompletionScript = (name: string): string => {
  const id = identifier(name);
  return `#compdef ${name}
_incur_complete_${id}() {
    local completions=("\${(@f)$(
        export _COMPLETE_INDEX=$(( CURRENT - 1 ))
        export COMPLETE="zsh"
        export _COMPLETE_ZSH_FILE_FALLBACK=1
        "${name}" -- "\${words[@]}" 2>/dev/null
    )}")
    if [[ \${completions[1]-} == '${FILE_FALLBACK_MARKER}' ]]; then
        _files
    elif [[ -n $completions ]]; then
        _describe 'values' completions
    elif [[ \${words[CURRENT]} != -* ]]; then
        _files
    fi
}
compdef _incur_complete_${id} ${name}`;
};

const fishCompletionScript = (name: string): string => {
  const id = identifier(name);
  return `function _incur_complete_${id}
    set -l token (commandline --current-token)
    set -l candidates (COMPLETE=fish _COMPLETE_FISH_FILE_FALLBACK=1 ${name} -- (commandline --current-process --tokenize --cut-at-cursor) $token)
    if set -q candidates[1]; and test "$candidates[1]" != '${FILE_FALLBACK_MARKER}'
        printf '%s\\n' $candidates
    else if test -n "$token"; and not string match --quiet -- '-*' "$token"
        __fish_complete_path "$token"
    else if set -q candidates[1]; or test -z "$token"
        __fish_complete_path "./$token" | string replace -r '^[.]/' ''
    end
end
complete --keep-order --exclusive --command ${name} --arguments '(_incur_complete_${id})'`;
};

const nushellCompletionScript = (name: string): string => {
  const id = identifier(name);
  return `# External completer for ${name}
# Add to $env.config.completions.external.completer or use in a dispatch completer.
let _incur_complete_${id} = {|spans|
    let candidates = (COMPLETE=nushell ${name} -- ...$spans | from json)
    let token = ($spans | last)
    if ($candidates | is-empty) and (not ($token | str starts-with '-')) {
        null
    } else {
        $candidates
    }
}`;
};

export const completionScript = (
  shell: CompletionShell,
  name: string,
): string => {
  switch (shell) {
    case "bash":
      return bashCompletionScript(name);
    case "zsh":
      return zshCompletionScript(name);
    case "fish":
      return fishCompletionScript(name);
    case "nushell":
      return nushellCompletionScript(name);
  }
};

const isFlagOption = (field: z.ZodType): boolean =>
  isCountOption(field) || declaredOptionType(field) instanceof z.ZodBoolean;

const enumValues = (type: unknown): readonly string[] | undefined => {
  if (type instanceof z.ZodArray) return enumValues(type.element);
  if (type instanceof z.ZodPreprocess) return enumValues(type.out);
  if (type instanceof z.ZodEnum) return type.options.map(String);
  if (type instanceof z.ZodLiteral) return Array.from(type.values, String);
  if (!(type instanceof z.ZodUnion)) return undefined;
  const values = new Set<string>();
  for (const option of type.options) {
    const candidates = enumValues(option);
    if (candidates === undefined) return undefined;
    for (const candidate of candidates) values.add(candidate);
  }
  return [...values];
};

const optionKey = (
  token: string,
  options: z.ZodObject,
  alias: Readonly<Record<string, string>> | undefined,
): string | undefined => {
  if (token.startsWith("--"))
    return optionKeysByFlag(Object.keys(options.shape)).get(token.slice(2));
  if (token.length === 2 && alias !== undefined)
    return Object.entries(alias).find(([, short]) => short === token[1])?.[0];
  return undefined;
};

const flagCandidates = (
  current: string,
  options: z.ZodObject,
  alias: Readonly<Record<string, string>> | undefined,
  candidates: CompletionCandidate[],
): void => {
  const shape = options.shape as Record<string, z.ZodType>;
  const add = (value: string, key: string) => {
    if (
      value.startsWith(current) &&
      !candidates.some((candidate) => candidate.value === value)
    )
      candidates.push({ value, description: shape[key]?.description });
  };
  for (const key of Object.keys(shape)) add(`--${optionFlagName(key)}`, key);
  for (const [key, short] of Object.entries(alias ?? {})) add(`-${short}`, key);
};

const valueCandidates = (
  option: string,
  current: string,
  options: z.ZodObject,
  alias: Readonly<Record<string, string>> | undefined,
): CompletionCandidate[] | undefined => {
  const key = optionKey(option, options, alias);
  if (key === undefined) return undefined;
  const field = (options.shape as Record<string, z.ZodType>)[key]!;
  const values = enumValues(declaredOptionType(field));
  if (values !== undefined)
    return values
      .filter((value) => value.startsWith(current))
      .map((value) => ({ value }));
  return isFlagOption(field) ? undefined : [];
};

const pendingCommandFlag = (
  words: readonly string[],
  options: z.ZodObject,
  alias: Readonly<Record<string, string>> | undefined,
): string | undefined => {
  const shape = options.shape as Record<string, z.ZodType>;
  let pending: string | undefined;
  for (const word of words) {
    if (
      pending !== undefined ||
      !word.startsWith("-") ||
      word.startsWith("--no-")
    ) {
      pending = undefined;
      continue;
    }
    const flag = word.startsWith("--") ? word : `-${word.slice(-1)}`;
    const key = optionKey(flag, options, alias);
    pending =
      key !== undefined && !isFlagOption(shape[key]!) ? flag : undefined;
  }
  return pending;
};

export const completeWords = (
  commands: ReadonlyMap<string, CompletionCommand>,
  words: readonly string[],
  index: number,
  globals: CompletionGlobals,
): CompletionCandidate[] => {
  const current = words[index] ?? "";
  let scope: {
    commands: ReadonlyMap<string, CompletionCommand>;
    leaf: CompletionCommand | undefined;
  } = { commands, leaf: undefined };
  const precedingWords = words.slice(0, index);
  for (const token of precedingWords) {
    if (token.startsWith("-")) continue;
    let entry = scope.commands.get(token);
    if (entry?._alias === true && entry.target !== undefined)
      entry = scope.commands.get(entry.target);
    if (entry === undefined) continue;
    if (entry._group === true && entry.commands !== undefined)
      scope = { commands: entry.commands, leaf: entry.root };
    else {
      scope = { commands: new Map(), leaf: entry };
      break;
    }
  }
  const { leaf } = scope;
  const equals = current.startsWith("--") ? current.indexOf("=") : -1;
  const previous = index > 0 ? words[index - 1]! : "";
  if (equals >= 0 || (!current.startsWith("-") && previous.startsWith("-"))) {
    const option = equals >= 0 ? current.slice(0, equals) : previous;
    const prefix = equals >= 0 ? current.slice(equals + 1) : current;
    const pending =
      leaf?.options === undefined
        ? undefined
        : pendingCommandFlag(precedingWords, leaf.options, leaf.alias);
    if (
      equals >= 0 &&
      pending !== undefined &&
      optionKey(option, globals.schema, globals.alias) === undefined
    )
      return [];
    const commandFlag = equals >= 0 ? option : pending;
    const values =
      (leaf?.options === undefined || commandFlag === undefined
        ? undefined
        : valueCandidates(commandFlag, prefix, leaf.options, leaf.alias)) ??
      valueCandidates(option, prefix, globals.schema, globals.alias);
    if (equals >= 0)
      return (values ?? []).map(({ value }) => ({
        value: `${option}=${value}`,
      }));
    if (values !== undefined) return values;
  }
  const candidates: CompletionCandidate[] = [];
  if (current.startsWith("-")) {
    if (leaf?.options !== undefined)
      flagCandidates(current, leaf.options, leaf.alias, candidates);
    flagCandidates(current, globals.schema, globals.alias, candidates);
    return candidates;
  }
  for (const [name, entry] of scope.commands)
    if (entry._alias !== true && name.startsWith(current))
      candidates.push({
        value: name,
        description: entry.description,
        ...(entry._group === true ? { noSpace: true as const } : {}),
      });
  return candidates;
};

export const formatCompletions = (
  shell: CompletionShell,
  candidates: readonly CompletionCandidate[],
): string => {
  switch (shell) {
    case "bash":
      return candidates
        .map(({ value, noSpace }) => (noSpace ? `${value}\x01` : value))
        .join("\v");
    case "zsh":
    case "fish": {
      const separator = shell === "zsh" ? ":" : "\t";
      return candidates
        .map(({ value, description }) => {
          const text = shell === "zsh" ? value.replaceAll(":", "\\:") : value;
          return description ? `${text}${separator}${description}` : text;
        })
        .join("\n");
    }
    case "nushell":
      return JSON.stringify(
        candidates.map(({ value, description }) =>
          description ? { value, description } : { value },
        ),
      );
  }
};
