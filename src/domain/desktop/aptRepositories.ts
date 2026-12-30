import { strictLfRows } from "./desktopTextSyntax.js";
import { hexDigitValue } from "../../kernel/hexDigitValue.js";
import type { AptRepository } from "./desktopCapture.js";
import { byteToHex } from "../../kernel/byteToHex.js";
import { trimEdges, trimTrailing } from "../../kernel/trimEdges.js";
import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";

export interface AptSourceStanza {
  readonly file: string;
  readonly position: number;
  readonly format: "one-line" | "deb822";
  readonly oneLine?: Omit<OneLineIdentity, "uri">;
  readonly uris: readonly AptSourceUri[];
  readonly suites: readonly string[];
  readonly components: readonly string[];
  readonly architectures: readonly string[];
  readonly signedBy: readonly string[];
  readonly inlineKey: string | null;
}

interface OneLineIdentity {
  readonly uri: string;
  readonly suite: string;
  readonly components: readonly string[];
}

interface AptSourceUri {
  readonly uri: string | null;
  readonly credentials: boolean;
}

export interface AptSourceEntry extends Omit<
  AptSourceStanza,
  "uris" | "suites" | "format" | "oneLine"
> {
  readonly uri: string | null;
  readonly credentials: boolean;
  readonly suite: string;
  readonly components: readonly string[];
  readonly repoComponents?: readonly string[];
}

const ARMOR_BEGIN = "-----BEGIN PGP PUBLIC KEY BLOCK-----";
const ARMOR_END = "-----END PGP PUBLIC KEY BLOCK-----";

const fieldValues = (value: string | undefined): readonly string[] =>
  (value ?? "").split(/[ \t\n\v\f\r]+/u).filter((part) => part.length > 0);

const optionValues = (value: string | undefined): readonly string[] =>
  (value ?? "").split(/[\s,]+/u).filter((part) => part.length > 0);

const sourceArchitectures = (
  options: ReadonlyMap<string, string>,
): string[] => {
  const base = optionValues(options.get("arch"));
  if (base.length === 0) return [];
  const selected = new Set([...base, ...optionValues(options.get("arch+"))]);
  for (const removed of optionValues(options.get("arch-")))
    selected.delete(removed);
  return selected.size === 0 ? ["all"] : [...selected];
};

const withoutOptionalTrailingSlash = (uri: string): string =>
  uri.replace(/(?<!\/)\/$/u, "");

const ONE_LINE_ESCAPED_USER_INFO =
  /^[a-z][a-z0-9+.-]*:\/\/(?:(?!%2f)[^/])*%40/iu;

const USER_INFO = /^(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^/]*@/iu;

export const withoutCredentials = (uri: string): string =>
  uri.replace(USER_INFO, "$<scheme>");

export const withoutCredentialsIn = (text: string): string =>
  text.replace(/(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/giu, "$<scheme>");

const withTrailingSlash = (uri: string): string =>
  uri.endsWith("/") ? uri : `${uri}/`;

const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*):/iu;
const LONG_MAX = (1n << 63n) - 1n;
const LONG_MIN = -(1n << 63n);
const PORT_MAGNITUDE_LIMIT = LONG_MAX + 1n;

const isAsciiSpace = (character: string): boolean =>
  character === " " ||
  character === "\t" ||
  character === "\n" ||
  character === "\v" ||
  character === "\f" ||
  character === "\r";

const aptPort = (suffix: string): number => {
  let index = 0;
  while (index < suffix.length && isAsciiSpace(suffix[index] ?? "")) index += 1;
  const sign = suffix[index];
  const negative = sign === "-";
  if (sign === "+" || sign === "-") index += 1;
  let magnitude = 0n;
  let overflow = false;
  while (index < suffix.length) {
    const code = suffix.charCodeAt(index);
    if (code < 48 || code > 57) break;
    index += 1;
    if (overflow) continue;
    const digit = BigInt(code - 48);
    if (magnitude > (PORT_MAGNITUDE_LIMIT - digit) / 10n) {
      overflow = true;
      continue;
    }
    magnitude = magnitude * 10n + digit;
  }
  const value = overflow
    ? negative
      ? LONG_MIN
      : LONG_MAX
    : negative
      ? -magnitude
      : magnitude > LONG_MAX
        ? LONG_MAX
        : magnitude;
  return Number(BigInt.asUintN(32, BigInt.asIntN(32, value)));
};

const authorityEnd = (value: string): number => {
  let inBracket = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === "[") inBracket = true;
    else if (character === "]" && inBracket) inBracket = false;
    else if (character === "/" && !inBracket) return index;
  }
  return value.length;
};

const debracketHost = (
  host: string,
): {
  readonly text: string;
  readonly portEnd: number;
  readonly open: boolean;
} => {
  const pieces: string[] = [];
  let start = 0;
  let length = 0;
  let portEnd = 0;
  let inBracket = false;
  for (let index = 0; index < host.length; index += 1) {
    const character = host[index];
    const opening = character === "[";
    const closing = inBracket && character === "]";
    if (!opening && !closing) continue;
    if (index > start) {
      pieces.push(host.slice(start, index));
      length += index - start;
    }
    start = index + 1;
    if (opening) inBracket = true;
    else {
      inBracket = false;
      portEnd = length;
    }
  }
  if (start < host.length) pieces.push(host.slice(start));
  return { text: pieces.join(""), portEnd, open: inBracket };
};

const renderHostUri = (
  schemeText: string,
  authority: string,
  path: string,
  sawSlashes: boolean,
): string => {
  if (authority.length === 0)
    return sawSlashes && path.length === 0
      ? `${schemeText}://`
      : `${schemeText}:${path}`;

  const at = authority.lastIndexOf("@");
  const userinfo = at === -1 ? "" : authority.slice(0, at + 1);
  const separated = debracketHost(
    at === -1 ? authority : authority.slice(at + 1),
  );
  if (separated.open) return `${schemeText}:${path}`;
  let host = separated.text;
  const colon = host.lastIndexOf(":");
  let port = 0;
  if (colon !== -1 && colon >= separated.portEnd) {
    port = aptPort(host.slice(colon + 1));
    host = host.slice(0, colon);
  }
  if (host.length === 0) return `${schemeText}:${path}`;
  const rendered =
    host.includes(":") || host.includes("/") ? `[${host}]` : host;
  const renderedPort = port === 0 ? "" : `:${String(port)}`;
  return `${schemeText}://${userinfo}${rendered}${renderedPort}${path}`;
};

const aptAuthorityUri = (uri: string): string => {
  const scheme = SCHEME_PREFIX.exec(uri);
  if (scheme === null) return uri;
  const schemeText = scheme[1] ?? "";
  const after = uri.slice(scheme[0].length);
  if (after.startsWith("//")) {
    const rest = after.slice(2);
    const end = authorityEnd(rest);
    return renderHostUri(schemeText, rest.slice(0, end), rest.slice(end), true);
  }
  if (after.startsWith("/")) return `${schemeText}:${after}`;
  const end = authorityEnd(after);
  return renderHostUri(
    schemeText,
    after.slice(0, end),
    after.slice(end),
    false,
  );
};

const deb822RepoUri = (uri: string): string =>
  withTrailingSlash(aptAuthorityUri(uri));

const inlineKeyBlock = (value: string): string | null => {
  if (!value.includes(ARMOR_BEGIN)) return null;
  const lines = value.split("\n").map((line) => {
    const stripped = line.trim();
    return stripped === "." ? "" : stripped;
  });
  const begin = Math.max(lines.indexOf(ARMOR_BEGIN), 0);
  const end = lines.lastIndexOf(ARMOR_END);
  return `${lines.slice(begin, end < begin ? lines.length : end + 1).join("\n")}\n`;
};

const expandAptArchitecture = (
  value: string,
  architecture: string | undefined,
): string | undefined => {
  const variable = "$(ARCH)";
  if (!value.includes(variable)) return value;
  return architecture === undefined
    ? undefined
    : value.replaceAll(variable, architecture);
};

export const aptIndexSourceSuite = (target: AptIndexTarget): string =>
  target.release || "/";

const isRelease = (suite: string, target: AptIndexTarget): boolean =>
  expandAptArchitecture(suite, target.configuredArchitecture) ===
  aptIndexSourceSuite(target);

const stanza = (
  at: { readonly file: string; readonly position: number },
  fields: {
    readonly uris: readonly string[];
    readonly suites: readonly string[];
    readonly components: readonly string[];
    readonly options: ReadonlyMap<string, string>;
    readonly oneLine?: OneLineIdentity;
  },
): AptSourceStanza => {
  const signedBy = fields.options.get("signed-by") ?? "";
  const inlineKey = inlineKeyBlock(signedBy);
  return {
    ...at,
    format: fields.oneLine === undefined ? "deb822" : "one-line",
    ...(fields.oneLine !== undefined &&
    (fields.oneLine.suite !== fields.suites[0] ||
      fields.oneLine.components.some(
        (value, index) => value !== fields.components[index],
      ))
      ? {
          oneLine: {
            suite: fields.oneLine.suite,
            components: fields.oneLine.components,
          },
        }
      : {}),
    uris: fields.uris.map((source) => {
      const uri = withoutCredentials(source);
      const effective = fields.oneLine?.uri;
      const ambiguous =
        effective !== undefined &&
        (ONE_LINE_ESCAPED_USER_INFO.test(uri) ||
          (withoutCredentials(effective) !== effective && source === uri));
      return ambiguous
        ? { uri: null, credentials: true }
        : { uri, credentials: source !== uri };
    }),
    suites: fields.suites,
    components: fields.components,
    architectures: sourceArchitectures(fields.options),
    signedBy: inlineKey === null ? optionValues(signedBy) : [],
    inlineKey,
  };
};

const ONE_LINE_PREFIX = /^[ \t\r]*deb[ \t\v][ \t\v\f\r]*/u;

const withoutOneLineComment = (line: string): string => {
  if (!line.includes("#")) return line;
  let brackets = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      const closing = line.indexOf('"', index + 1);
      if (closing === -1) return line;
      index = closing;
    } else if (character === "[") brackets += 1;
    else if (character === "]") brackets -= 1;
    else if (character === "#" && brackets <= 0) return line.slice(0, index);
  }
  return line;
};

interface AptListWord {
  readonly authored: string;
  readonly effective: string;
}

const decodeAptListWord = (word: string): string | undefined => {
  if (!/["%]/u.test(word)) return word;
  const input = Buffer.from(word);
  const output = Buffer.allocUnsafe(input.length);
  let written = 0;
  for (let offset = 0; offset < input.length; offset += 1) {
    const byte = input[offset];
    if (byte === 0x22) continue;
    if (byte === 0x25) {
      const high = hexDigitValue(input[offset + 1] ?? 0);
      const low = hexDigitValue(input[offset + 2] ?? 0);
      if (high !== -1 && low !== -1) {
        output[written++] = 16 * high + low;
        offset += 2;
        continue;
      }
    }
    output[written++] = byte ?? 0;
  }
  const bytes = output.subarray(0, written);
  return isStrictUtf8(bytes) ? bytes.toString("utf8") : undefined;
};

const readAptListWord = (
  text: string,
  start: number,
  inOptions = false,
): (AptListWord & { readonly end: number }) | undefined => {
  let end = start;
  while (end < text.length && !isAsciiSpace(text[end] ?? "")) {
    const character = text[end];
    if (
      inOptions &&
      character === "]" &&
      (end + 1 === text.length || isAsciiSpace(text[end + 1] ?? ""))
    )
      break;
    if (character === '"' || character === "[") {
      const closing = text.indexOf(character === '"' ? '"' : "]", end + 1);
      if (closing === -1) return undefined;
      end = closing + 1;
    } else end += 1;
  }
  const authored = text.slice(start, end);
  const effective = decodeAptListWord(authored);
  if (effective === undefined || effective.includes("\0")) return undefined;
  return { authored, effective, end };
};

const aptListWords = (text: string): readonly AptListWord[] | undefined => {
  const words: AptListWord[] = [];
  let offset = 0;
  while (offset < text.length) {
    while (isAsciiSpace(text[offset] ?? "")) offset += 1;
    if (offset === text.length) break;
    const word = readAptListWord(text, offset);
    if (word === undefined) return undefined;
    const { authored, effective, end } = word;
    words.push({ authored, effective });
    offset = end;
  }
  return words;
};

const readAptListOptions = (
  text: string,
  start: number,
): { options: Map<string, string>; end: number } | undefined => {
  const options = new Map<string, string>();
  if (text[start] !== "[") return { options, end: start };
  let offset = start + 1;
  while (offset < text.length) {
    while (isAsciiSpace(text[offset] ?? "")) offset += 1;
    if (text[offset] === "]") return { options, end: offset + 1 };
    const word = readAptListWord(text, offset, true);
    if (word === undefined) return undefined;
    const { effective, end } = word;
    const equals = effective.indexOf("=");
    if (equals <= 0 || equals === effective.length - 1) return undefined;
    options.set(effective.slice(0, equals), effective.slice(equals + 1));
    offset = end;
  }
  return undefined;
};

export const parseOneLineSources = (
  text: string | Buffer,
  file: string,
): readonly AptSourceStanza[] =>
  [...strictLfRows(text, true)].flatMap((line, index) => {
    if (line === undefined) return [];
    const source = withoutOneLineComment(line);
    const prefix = ONE_LINE_PREFIX.exec(source)?.[0];
    if (prefix === undefined) return [];
    const parsed = readAptListOptions(source, prefix.length);
    if (parsed === undefined) return [];
    const words = aptListWords(source.slice(parsed.end));
    if (words === undefined) return [];
    const [uri, suite, ...components] = words;
    if (
      uri === undefined ||
      uri.authored.startsWith("[") ||
      uri.effective === "" ||
      suite === undefined ||
      suite.effective === ""
    )
      return [];
    return [
      stanza(
        { file, position: index + 1 },
        {
          uris: [uri.authored],
          suites: [suite.authored],
          components: components.map(({ authored }) => authored),
          options: parsed.options,
          oneLine: {
            uri: uri.effective,
            suite: suite.effective,
            components: components.map(({ effective }) => effective),
          },
        },
      ),
    ];
  });

const isDeb822LineWhitespace = (character: string): boolean =>
  character === " " ||
  character === "\t" ||
  character === "\v" ||
  character === "\f" ||
  character === "\r";

const trimDeb822Line = (value: string): string =>
  trimEdges(value, isDeb822LineWhitespace);

export const deb822Paragraphs = (
  text: string | Buffer,
  limit = Number.POSITIVE_INFINITY,
  onDuplicate?: (name: string) => void,
  { keepFieldless = false }: { readonly keepFieldless?: boolean } = {},
): ReadonlyMap<string, string>[] => {
  if (limit <= 0) return [];
  const found: Map<string, string>[] = [];
  let current = new Map<string, string>();
  let last: string | undefined;
  let readable = true;
  let hasContent = false;
  const finish = () => {
    if (!readable) found.push(new Map());
    else if (current.size > 0 || hasContent) {
      for (const [name, value] of current) {
        const trimmed = trimTrailing(value, (character) => character === "\n");
        if (trimmed !== value) current.set(name, trimmed);
      }
      found.push(current);
    }
    current = new Map();
    last = undefined;
    readable = true;
    hasContent = false;
  };
  for (const line of strictLfRows(text, true)) {
    if (line === undefined) {
      readable = false;
      continue;
    }
    const afterLeadingCr = line.replace(/^\r+/u, "");
    if (afterLeadingCr.length === 0) {
      finish();
      if (found.length >= limit) return found;
      continue;
    }
    hasContent ||= keepFieldless && trimDeb822Line(line).length > 0;
    if (line.startsWith("#")) continue;
    if (/^[ \t\v\f]/u.test(afterLeadingCr) && last !== undefined) {
      const content = trimDeb822Line(line);
      const previous = current.get(last) ?? "";
      current.set(
        last,
        previous === "" && line.startsWith(" ")
          ? content
          : `${previous}\n${content}`,
      );
    } else {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      last = trimDeb822Line(line.slice(0, colon)).toLowerCase();
      if (onDuplicate !== undefined && current.has(last)) onDuplicate(last);
      current.set(last, trimDeb822Line(line.slice(colon + 1)));
    }
  }
  finish();
  return found;
};

const APT_DISABLED = /^(?:no|false|without|off|disable|\n*[+-]?(?:0+|0x0+))$/u;

export const parseDeb822Sources = (
  text: string | Buffer,
  file: string,
): readonly AptSourceStanza[] =>
  deb822Paragraphs(text).flatMap((fields, index) => {
    if (
      !fieldValues(fields.get("types")).includes("deb") ||
      APT_DISABLED.test(fields.get("enabled")?.toLowerCase() ?? "")
    )
      return [];
    return [
      stanza(
        { file, position: index + 1 },
        {
          uris: fieldValues(fields.get("uris")),
          suites: fieldValues(fields.get("suites")),
          components: fieldValues(fields.get("components")),
          options: new Map([
            ["signed-by", fields.get("signed-by") ?? ""],
            ["arch", fields.get("architectures") ?? ""],
            ["arch+", fields.get("architectures-add") ?? ""],
            ["arch-", fields.get("architectures-remove") ?? ""],
          ]),
        },
      ),
    ];
  });

export interface AptIndexTarget {
  readonly description: string;
  readonly sourcesFile: string;
  readonly position: number;
  readonly repoUri: string;
  readonly repoUriCredentialsRemoved?: true;
  readonly release: string;
  readonly configuredArchitecture?: string;
  readonly component: string | null;
  readonly baseUri: string;
  readonly filename: string;
  readonly origin: string | null;
  readonly suite: string | null;
  readonly codename: string | null;
}

const SOURCES_ENTRY = /^(?<file>\/.*):(?<position>[1-9]\d*)$/u;

export const parseAptIndexTargets = (
  output: string | Buffer,
  configuredArchitecture?: string,
): readonly AptIndexTarget[] =>
  deb822Paragraphs(output).flatMap((fields) => {
    const at = SOURCES_ENTRY.exec(fields.get("sourcesentry") ?? "")?.groups;
    const description = fields.get("description");
    const repoUri = fields.get("repo-uri");
    const baseUri = fields.get("base-uri");
    const filename = fields.get("filename");
    if (
      at?.file === undefined ||
      at.position === undefined ||
      description === undefined ||
      !repoUri ||
      baseUri === undefined ||
      filename?.startsWith("/") !== true
    )
      return [];
    const optional = (name: string) => fields.get(name) || null;
    const sanitizedRepoUri = withoutCredentials(repoUri);
    return [
      {
        description: withoutCredentialsIn(description),
        sourcesFile: at.file,
        position: Number(at.position),
        repoUri: sanitizedRepoUri,
        ...(sanitizedRepoUri === repoUri
          ? {}
          : { repoUriCredentialsRemoved: true as const }),
        release: fields.get("release") ?? "",
        ...(configuredArchitecture === undefined
          ? {}
          : { configuredArchitecture }),
        component: optional("component"),
        baseUri: withoutCredentials(baseUri),
        filename,
        origin: optional("origin"),
        suite: optional("suite"),
        codename: optional("codename"),
      },
    ];
  });

export const entryForTarget = (
  target: AptIndexTarget,
  stanzas: readonly AptSourceStanza[],
): AptSourceEntry | undefined => {
  const at = stanzas.find(
    (candidate) =>
      candidate.file === target.sourcesFile &&
      candidate.position === target.position,
  );
  if (at === undefined) return undefined;
  const { uris, suites, format, oneLine, ...entry } = at;
  const single = format === "one-line";
  const matches = single
    ? uris
    : uris.filter(({ uri }) => {
        if (uri === null) return false;
        const selected = expandAptArchitecture(
          uri,
          target.configuredArchitecture,
        );
        return (
          selected !== undefined && deb822RepoUri(selected) === target.repoUri
        );
      });
  const first = matches[0];
  if (first === undefined) return undefined;
  const uri =
    first.uri === null ? null : withoutOptionalTrailingSlash(first.uri);
  const suite = single
    ? suites[0]
    : suites.find((listed) => isRelease(listed, target));
  if (
    suite === undefined ||
    matches.some(({ uri: listed }) =>
      listed === null
        ? uri !== null
        : withoutOptionalTrailingSlash(listed) !== uri,
    )
  )
    return undefined;
  const effectiveSuite = oneLine?.suite ?? suite;
  const effectiveComponents = oneLine?.components ?? entry.components;
  const componentSpellingChanged = effectiveComponents.some(
    (value, index) => value !== entry.components[index],
  );
  if (
    (effectiveSuite !== suite &&
      effectiveSuite !== aptIndexSourceSuite(target) &&
      (!effectiveSuite.endsWith("/") || !isRelease(effectiveSuite, target))) ||
    (componentSpellingChanged &&
      (target.component === null ||
        !effectiveComponents.includes(target.component)))
  )
    return undefined;
  return {
    ...entry,
    uri,
    credentials: matches.some((listed) => listed.credentials),
    suite,
    components: effectiveSuite.endsWith("/") ? [] : entry.components,
    ...(componentSpellingChanged
      ? { repoComponents: effectiveComponents }
      : {}),
  };
};

type ReplayUriRepository = Pick<
  AptRepository,
  "uri" | "repo_uri" | "uri_credentials_removed"
> &
  Partial<Pick<AptRepository, "sources_file">>;

type ReplayRepository = ReplayUriRepository &
  Pick<
    AptRepository,
    "suite" | "repo_suite" | "components" | "repo_components"
  >;

type RepositoryDeclaration = ReplayRepository & Pick<AptRepository, "source">;

const oneLineSource = (repository: ReplayUriRepository): boolean =>
  repository.sources_file?.endsWith(".sources") !== true;

const legacyAptListToken = (value: string): string | undefined => {
  const words = aptListWords(value);
  const first = words?.[0];
  return words?.length === 1 && first?.authored === value
    ? first.effective
    : undefined;
};

export const aptRepositoryHoldsCredentials = (
  repository: ReplayUriRepository,
): boolean => {
  const { uri, repo_uri } = repository;
  const effective =
    uri !== null && oneLineSource(repository)
      ? decodeAptListWord(uri)
      : undefined;
  return (
    (uri !== null &&
      (withoutCredentials(uri) !== uri ||
        (oneLineSource(repository) && ONE_LINE_ESCAPED_USER_INFO.test(uri)))) ||
    (effective !== undefined && withoutCredentials(effective) !== effective) ||
    (repo_uri !== undefined && withoutCredentials(repo_uri) !== repo_uri)
  );
};

type AptReplayRefusal = {
  readonly kind: "credentials" | "uri" | "suite" | "components";
  readonly reason: string;
};

const httpSourceUri = (uri: string): boolean => /^https?:\/\/[^/]+/u.test(uri);
const isDeb822ReplayToken = (value: string): boolean =>
  value.length !== 0 &&
  !/[\s\p{Cc}]/u.test(value) &&
  !value.includes("$(ARCH)");

const replayUri = (
  repository: ReplayUriRepository,
): Result<
  { readonly uri: string; readonly repoUri: string },
  AptReplayRefusal
> => {
  if (
    repository.uri_credentials_removed === true ||
    aptRepositoryHoldsCredentials(repository)
  )
    return err({
      kind: "credentials",
      reason:
        "its sources entry's URI held a user name or password, which REA neither records nor exports",
    });
  const { uri, repo_uri: observed } = repository;
  if (uri === null)
    return err({ kind: "uri", reason: "no apt sources entry configures it" });
  const oneLine = oneLineSource(repository);
  const effective = oneLine ? legacyAptListToken(uri) : uri;
  if (effective === undefined)
    return err({
      kind: "uri",
      reason:
        "its one-line URI is not a complete APT word. Capture the application again",
    });
  if (
    !httpSourceUri(oneLine ? uri.replaceAll('"', "") : uri) ||
    !httpSourceUri(effective) ||
    (observed !== undefined && !httpSourceUri(observed))
  )
    return err({
      kind: "uri",
      reason: "agentenv installs apt repositories over http or https only",
    });

  if (oneLine && /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(uri))
    return err({
      kind: "uri",
      reason:
        "its one-line URI contains an escaped control byte, so apt's index URI cannot be established",
    });
  if (observed === undefined && oneLine && /%[0-9a-f]{2}/iu.test(uri))
    return err({
      kind: "uri",
      reason:
        "its one-line URI has percent escapes and the capture does not record apt's Repo-URI. Capture the application again",
    });

  const repoUri = observed ?? deb822RepoUri(effective);
  const declaration =
    deb822RepoUri(effective) === repoUri && isDeb822ReplayToken(effective)
      ? effective
      : withoutOptionalTrailingSlash(repoUri);
  if (
    !isDeb822ReplayToken(declaration) ||
    deb822RepoUri(declaration) !== repoUri
  )
    return err({
      kind: "uri",
      reason:
        "apt's repository URI cannot be represented as one AgentEnv deb822 URI token",
    });
  return ok({ uri: declaration, repoUri });
};

export const aptRepositoryReplay = (
  repository: ReplayRepository,
): Result<
  {
    readonly uri: string;
    readonly repoUri: string;
    readonly suite: string;
    readonly components: readonly string[];
  },
  AptReplayRefusal
> => {
  const uri = replayUri(repository);
  if (!uri.ok) return uri;
  const authored = repository.suite;
  if (authored === null)
    return err({ kind: "suite", reason: "no apt sources entry configures it" });
  const oneLine = oneLineSource(repository);
  const suite =
    repository.repo_suite ??
    (oneLine ? legacyAptListToken(authored) : authored);
  if (suite === undefined)
    return err({
      kind: "suite",
      reason:
        "its one-line suite is not a complete APT word. Capture the application again",
    });
  if (repository.repo_suite === undefined && suite.includes("$(ARCH)"))
    return err({
      kind: "suite",
      reason:
        "its sources entry templates the suite and the capture does not record apt's selected suite. Capture the application again",
    });
  if (!isDeb822ReplayToken(suite))
    return err({
      kind: "suite",
      reason:
        "apt's selected suite cannot be represented as one AgentEnv deb822 suite token",
    });
  const components =
    repository.repo_components ??
    (oneLine
      ? repository.components.map(legacyAptListToken)
      : repository.components);
  if (!components.every((component) => component !== undefined))
    return err({
      kind: "components",
      reason:
        "its one-line components are not complete APT words. Capture the application again",
    });
  if (oneLine && !components.every(isDeb822ReplayToken))
    return err({
      kind: "components",
      reason:
        "apt's selected component cannot be represented as one AgentEnv deb822 component token",
    });
  return ok({ ...uri.value, suite, components });
};

export const declaredPackageFiles = (
  repositories: readonly RepositoryDeclaration[],
  targets: ReadonlyMap<string, AptIndexTarget>,
): ReadonlySet<string> => {
  const declarations = repositories.flatMap((repository) => {
    const observed = targets.get(repository.source);
    const replay = aptRepositoryReplay(repository);
    return !replay.ok ||
      observed === undefined ||
      observed.repoUri !== replay.value.repoUri ||
      aptIndexSourceSuite(observed) !== replay.value.suite
      ? []
      : [
          {
            ...repository,
            repoUri: replay.value.repoUri,
            suite: replay.value.suite,
            components: replay.value.components,
          },
        ];
  });
  const files = new Set<string>();
  for (const target of targets.values()) {
    if (
      declarations.some(
        ({ repoUri, suite, components }) =>
          repoUri === target.repoUri &&
          suite === aptIndexSourceSuite(target) &&
          (target.component === null
            ? components.length === 0
            : components.includes(target.component)),
      )
    )
      files.add(target.description);
  }
  return files;
};

export const repositorySupplies = (
  repository: RepositoryDeclaration,
  supplied: ReadonlyMap<string, readonly string[]>,
  targets: ReadonlyMap<string, AptIndexTarget>,
): readonly string[] => {
  const files = declaredPackageFiles([repository], targets);
  return [...supplied]
    .filter(([, sources]) => sources.some((source) => files.has(source)))
    .map(([name]) => name)
    .sort();
};

export const parseAptConfigShell = (
  output: string,
): ReadonlyMap<string, string> => {
  const values = new Map<string, string>();
  const prefix = /([A-Za-z_]\w*)='/uy;
  let offset = 0;
  while (offset < output.length) {
    prefix.lastIndex = offset;
    const match = prefix.exec(output);
    if (match === null) {
      const newline = output.indexOf("\n", offset);
      if (newline < 0) break;
      offset = newline + 1;
      continue;
    }
    const start = prefix.lastIndex;
    let end = output.indexOf("'", start);
    while (end >= 0 && output.startsWith(`'\\''`, end))
      end = output.indexOf("'", end + 4);
    if (end < 0) break;
    const after = end + 1;
    if (after === output.length || output[after] === "\n")
      values.set(match[1]!, output.slice(start, end).replaceAll(`'\\''`, "'"));
    const newline = output.indexOf("\n", after);
    if (newline < 0) break;
    offset = newline + 1;
  }
  return values;
};

const QUOTED = new Set('\\|{}[]<>"^~_=!@#$%^&*');

export const aptListFileName = (uri: string): string => {
  const path = uri
    .replace(/^[a-z][a-z0-9+.-]*:(?:\/\/)?/iu, "")
    .replace(/^[^/@]*@/u, "")
    .replace(/^\[([^\]]+)\](?=[:/]|$)/u, "$1");
  let quoted = "";
  for (const character of path) {
    const code = character.codePointAt(0) ?? 0;
    quoted +=
      QUOTED.has(character) || code <= 0x20 || code >= 0x7f
        ? [...Buffer.from(character, "utf8")]
            .map((byte) => `%${byteToHex(byte)}`)
            .join("")
        : character;
  }
  return quoted.replaceAll("/", "_");
};

export const isUbuntuProRepository = (
  origin: string | null,
  uri: string | null,
): boolean =>
  (origin ?? "").startsWith("UbuntuESM") ||
  /^https?:\/\/esm\.ubuntu\.com(?:[/:]|$)/iu.test(uri ?? "");

export interface ValidSignature {
  readonly signing: string;
  readonly primary: string;
}

const UNTRUSTED_SIGNATURE =
  /^\[GNUPG:\] (?:BADSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|ERRSIG) (?<key>[0-9A-Fa-f]+)(?: |$)/u;

export const validSignature = (status: string): ValidSignature | undefined => {
  const lines = status.split("\n").map((line) => line.trim());
  const untrusted = lines.flatMap((line) => {
    const key = UNTRUSTED_SIGNATURE.exec(line)?.groups?.key;
    return key === undefined ? [] : [key.toUpperCase()];
  });
  const names = (fingerprint: string, key: string) =>
    fingerprint.startsWith(key) || fingerprint.endsWith(key);
  for (const line of lines) {
    const fields = /^\[GNUPG:\] VALIDSIG (?<fields>.+)$/u
      .exec(line)
      ?.groups?.fields?.split(" ");
    const signing = fields?.[0]?.toUpperCase();
    if (signing === undefined) continue;
    const primary = (fields?.[9] ?? signing).toUpperCase();
    if (!untrusted.some((key) => names(signing, key) || names(primary, key)))
      return { signing, primary };
  }
  return undefined;
};

export const isArmoredKey = (bytes: Uint8Array): boolean =>
  Buffer.from(bytes).toString("latin1").trimStart().startsWith(ARMOR_BEGIN);

export const dearmorPublicKeys = (bytes: Uint8Array): Buffer | undefined => {
  const blocks: Buffer[] = [];
  let state: "outside" | "headers" | "body" = "outside";
  let body = "";
  for (const raw of Buffer.from(bytes).toString("latin1").split("\n")) {
    const line = raw.trim();
    if (state === "outside") {
      if (line === ARMOR_BEGIN) [state, body] = ["headers", ""];
    } else if (line === ARMOR_END) {
      blocks.push(Buffer.from(body, "base64"));
      state = "outside";
    } else if (state === "headers") {
      if (line.length === 0 || !line.includes(":")) state = "body";
      if (!line.includes(":")) body += line;
    } else if (!/^=[A-Za-z0-9+/]{4}$/u.test(line)) body += line;
  }
  const keyring = Buffer.concat(blocks);
  return keyring.length === 0 ? undefined : keyring;
};
