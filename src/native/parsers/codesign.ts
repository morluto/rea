import {
  inspectSignatureSchema,
  type InspectSignature,
} from "../../domain/native/nativeInspection.js";
import { projectCarPlayEntitlements } from "../../domain/apple/carPlay.js";
import { firstKeyed, keyedBy } from "../../domain/keyedCollection.js";

type CodeDirectory = NonNullable<InspectSignature["code_directory"]>;

const CODE_DIRECTORY_FLAGS: ReadonlyMap<string, number> = new Map([
  ["host", 0x1],
  ["adhoc", 0x2],
  ["hard", 0x100],
  ["kill", 0x200],
  ["expires", 0x400],
  ["restrict", 0x800],
  ["enforcement", 0x1000],
  ["library-validation", 0x2000],
  ["runtime", 0x10000],
  ["linker-signed", 0x20000],
]);

const PRINTED_BEFORE_TEAM_IDENTIFIER =
  /\n(?:(?:Format|Hash choices|CDHash|Authority|Timestamp|Signed Time|TeamIdentifier)=|CodeDirectory )/u;

export const parseCodeSignature = (
  output: string,
  unsigned: boolean,
  executablePaths: readonly string[] = [],
  requirementOutput: string | null = null,
): Omit<InspectSignature, "provenance" | "slices"> => {
  const { identifier, fields } = splitEchoedValues(
    unsigned ? "" : output,
    executablePaths,
  );
  const signer = splitSignerText(fields ?? "");
  const values = new Map<string, string>();
  const cdhashes: string[] = [];
  for (const line of signer.ownLines.split(/\r?\n/u)) {
    if (line.startsWith("CodeDirectory ")) {
      values.set("CodeDirectory", line.slice("CodeDirectory ".length));
      continue;
    }
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "CDHash") cdhashes.push(value);
    else values.set(key, value);
  }
  const codeDirectory = parseCodeDirectory(values);
  const hashAlgorithms = splitAlgorithms(values.get("Hash choices"));
  const { requirements, unreadable } = parseRequirements(
    unsigned ? null : requirementOutput,
  );
  const parsed = inspectSignatureSchema
    .omit({ provenance: true, slices: true })
    .parse({
      signed: !unsigned,
      identifier: identifier ?? null,
      team_identifier: nullableCodeSignValue(signer.teamIdentifier),
      format: values.get("Format") ?? null,
      cdhashes,
      hash_algorithms: hashAlgorithms,
      authorities: signer.authorities,
      code_directory: codeDirectory,
      designated_requirement:
        firstKeyed(
          keyedBy(requirements ?? [], ({ type }) => type),
          "designated",
          "The Security framework selects the first designated requirement",
        )?.text ?? null,
      requirements,
      entitlements: null,
      carplay: projectCarPlayEntitlements(null),
      timestamp: signer.timestamp,
      hardened_runtime: codeDirectory?.flag_names?.includes("runtime") ?? null,
      limitations: unsigned
        ? ["Artifact is not signed."]
        : [
            ...(fields === undefined || signer.imitated
              ? [
                  "Line breaks in the signing identifier, a certificate name or the team identifier imitate codesign's own lines; values REA cannot tell apart from them are null or empty.",
                ]
              : []),
            ...codeDirectoryLimitations(codeDirectory, hashAlgorithms),
            ...(unreadable
              ? [
                  "codesign printed requirement text REA could not read; the requirement set is incomplete.",
                ]
              : []),
          ],
    });
  return parsed;
};

const splitSignerText = (fields: string) => {
  const team = /\r?\nTeamIdentifier=([^\n]*)/u.exec(fields);
  const [ownLines = "", ...certificates] = fields
    .slice(0, team?.index)
    .split(/\r?\nAuthority=/u);
  const afterTeam =
    team === null ? "" : fields.slice(team.index + team[0].length);
  const imitated = PRINTED_BEFORE_TEAM_IDENTIFIER.test(afterTeam);
  const repeated = afterTeam.includes("\nTeamIdentifier=");
  const signingTime = (certificates.at(-1) ?? ownLines)
    .match(/\n(?:Timestamp|Signed Time)=[^\n]*/gu)
    ?.at(-1);
  return {
    ownLines,
    authorities: repeated
      ? []
      : certificates.map((lines) => (lines.split("\n", 1)[0] ?? "").trim()),
    timestamp:
      !repeated && signingTime?.startsWith("\nTimestamp=") === true
        ? signingTime.slice("\nTimestamp=".length).trim()
        : null,
    teamIdentifier: imitated ? undefined : team?.[1]?.trim(),
    imitated,
  };
};

const parseRequirements = (
  output: string | null,
): {
  readonly requirements: NonNullable<InspectSignature["requirements"]> | null;
  readonly unreadable: boolean;
} => {
  if (output === null) return { requirements: null, unreadable: false };
  const requirements: NonNullable<InspectSignature["requirements"]> = [];
  let unreadable = false;
  let start = 0;
  let quoted = false;
  const finishEntry = (end: number): void => {
    const [, comment, type, text] =
      /^(# )?([^"=]+) =>\s*(\S.*)$/su.exec(output.slice(start, end)) ?? [];
    if (quoted || type === undefined || text === undefined) unreadable = true;
    else
      requirements.push({
        type,
        origin: comment === undefined ? "explicit" : "implied",
        text,
      });
    start = end + 1;
  };
  for (let index = 0; index < output.length; index += 1) {
    const character = output[index];
    if (quoted && character === "\\") index += 1;
    else if (character === '"') quoted = !quoted;
    else if (character === "\n" && !quoted) finishEntry(index);
  }
  if (start < output.length) finishEntry(output.length);
  return { requirements, unreadable };
};

const parseCodeDirectory = (
  values: ReadonlyMap<string, string>,
): CodeDirectory | null => {
  const line = values.get("CodeDirectory");
  if (line === undefined) return null;
  const version = /(?:^|\s)v=([0-9a-f]+)(?:\s|$)/u.exec(line)?.[1];
  const [, flags, printedNames] =
    /(?:^|\s)flags=(0x[0-9a-f]{1,8})\(([^(),]+(?:,[^(),]+)*)\)(?:\s|$)/u.exec(
      line,
    ) ?? [];
  const slots = /(?:^|\s)hashes=(\d{1,10})\+(\d{1,10})(?:\s|$)/u.exec(line);
  const platform = /^\d{1,10}$/u.exec(values.get("Platform identifier") ?? "");
  const flagNames = printedNames
    ?.split(",")
    .filter((name) => name !== "none" && name !== "???");
  return {
    version: version === undefined ? null : `0x${version}`,
    flags: flags ?? null,
    flag_names: flagNames ?? null,
    unknown_flags:
      flagNames === undefined ? null : unnamedFlags(Number(flags), flagNames),
    code_slots: slots === null ? null : Number(slots[1]),
    special_slots: slots === null ? null : Number(slots[2]),
    platform_identifier: platform === null ? null : Number(platform[0]),
  };
};

const unnamedFlags = (flags: number, names: readonly string[]): string => {
  let unnamed = flags;
  for (const name of names) unnamed &= ~(CODE_DIRECTORY_FLAGS.get(name) ?? 0);
  return `0x${(unnamed >>> 0).toString(16)}`;
};

const codeDirectoryLimitations = (
  codeDirectory: CodeDirectory | null,
  hashAlgorithms: readonly string[],
): string[] => {
  if (codeDirectory === null)
    return [
      "codesign printed no CodeDirectory line REA could read; its version, flags and slot counts are unknown.",
    ];
  const unread = [
    ...(codeDirectory.version === null ? ["version"] : []),
    ...(codeDirectory.flags === null ? ["flags"] : []),
    ...(codeDirectory.code_slots === null ? ["slot counts"] : []),
  ];
  return [
    ...(unread.length === 0
      ? []
      : [
          `codesign printed a CodeDirectory line whose ${unread.join(", ")} could not be read; those values are unknown.`,
        ]),
    ...(hashAlgorithms.length < 2
      ? []
      : [
          `The signature has one CodeDirectory per hash algorithm (${hashAlgorithms.join(", ")}); code_directory describes only the one codesign displays, whose hash is in cdhashes.`,
        ]),
  ];
};

const splitEchoedValues = (
  text: string,
  executablePaths: readonly string[],
): {
  readonly identifier: string | undefined;
  readonly fields: string | undefined;
} => {
  let rest = text;
  let newline: string | undefined;
  for (const path of executablePaths) {
    const prefix = `Executable=${path}`;
    if (!text.startsWith(prefix)) continue;
    const separator = /^\r?\n/u.exec(text.slice(prefix.length))?.[0];
    if (separator === undefined) continue;
    newline = separator;
    rest = text.slice(prefix.length + separator.length);
    break;
  }
  if (rest === text && text.startsWith("Executable=")) {
    const identifierLine = text.indexOf("\nIdentifier=");
    rest = identifierLine < 0 ? text : text.slice(identifierLine + 1);
  }
  if (!rest.startsWith("Identifier="))
    return { identifier: undefined, fields: rest };
  const [framed, imitation] = rest.matchAll(
    /\nFormat=[^\r\n]*\r?\nCodeDirectory /gu,
  );
  if (imitation !== undefined)
    return { identifier: undefined, fields: undefined };
  const format = framed?.index ?? rest.lastIndexOf("\nFormat=");
  if (newline === undefined && format >= 0)
    newline = /\r?\n/u.exec(rest.slice(format + 1))?.[0];
  const boundary = format >= 0 ? format : rest.indexOf("\n");
  const crlf = newline === undefined || newline === "\r\n";
  const end =
    boundary < 0
      ? rest.length
      : boundary - (crlf && rest[boundary - 1] === "\r" ? 1 : 0);
  return {
    identifier: rest.slice("Identifier=".length, end),
    fields: rest.slice(end),
  };
};

const nullableCodeSignValue = (value: string | undefined): string | null =>
  value === undefined || value === "not set" ? null : value;

const splitAlgorithms = (value: string | undefined): string[] =>
  value === undefined
    ? []
    : value
        .split(/[,+\s]+/u)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
