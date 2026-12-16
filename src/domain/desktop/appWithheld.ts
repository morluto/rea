import { posix } from "node:path";

import { z } from "zod";

import { err, ok, type Result } from "../result.js";
import type { DesktopCheckpoint } from "./desktopCapture.js";
import { isWithinAny } from "./desktopStateDiff.js";
import { BUILD_COMPUTER_SETTINGS } from "./buildComputerSettings.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

/** The checkpoints a build marks around a sign-in or a licence's activation; what changes between them is withheld. */
export const SIGN_IN_START = "pre-sign-in";
export const SIGN_IN_END = "post-sign-in";
export const MAX_WITHHELD_BYTES = 48 * 1024;

export interface WithholdSelection {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly paths?: readonly string[] | undefined;
}

export interface WithheldFile {
  readonly file: string;
  readonly setting: string;
  readonly variable: string;
  readonly handle: string;
}

export const buildConsentSchema = z.strictObject({
  kind: z.enum(["licence", "seed_sign_in"]),
  subject: z.string().min(1),
  url: z.string().optional(),
  words: z.string().min(1),
  recorded_at: z.string().min(1),
  source: z.literal("relayed"),
});
export type BuildConsent = z.output<typeof buildConsentSchema>;
export const consentFileSchema = z.strictObject({
  consents: z.array(buildConsentSchema),
});

const homeRelative = (
  path: string,
  homePath: (path: string) => string | null,
): string | undefined => {
  const relative = path.startsWith("/")
    ? homePath(posix.normalize(path))
    : path.replace(/^~(?:\/|$)/u, "");
  if (relative === null) return undefined;
  const normalized = posix.normalize(relative).replace(/\/+$/u, "");
  return normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
    ? undefined
    : normalized;
};

export const namedWithheldPaths = (
  paths: readonly string[],
  homePath: (path: string) => string | null,
  owned: readonly string[],
): Result<string[], string> => {
  const named = paths.map((path) => ({
    path,
    home: homeRelative(path, homePath),
  }));
  const outsideHome = named.filter(({ home }) => home === undefined);
  if (outsideHome.length > 0)
    return err(
      `${outsideHome.map(({ path }) => path).join(", ")} names no path inside the home; name a file or folder under it, as .config/app/settings.ini`,
    );
  const outside = named
    .map(({ home }) => home ?? "")
    .filter((home) => !isWithinAny(home, owned));
  if (outside.length > 0)
    return err(
      `${outside.join(", ")} lies under none of the paths the bundle owns (${owned.join(", ") || "none"}), so it is not seeded and needs no withholding`,
    );
  return ok([...new Set(named.map(({ home }) => home ?? ""))]);
};

const walkGaps = (point: DesktopCheckpoint, diffed: boolean): string[] => [
  ...(point.truncated ? ["stopped at its entry limit"] : []),
  ...(point.unreadable_directories > 0
    ? [`could not list ${String(point.unreadable_directories)} directories`]
    : []),
  ...(point.unchecked_paths === 0
    ? []
    : [
        `could not check ${String(point.unchecked_paths ?? "an unrecorded number of")} paths`,
      ]),
  ...(diffed && point.unconfirmed_changes > 0
    ? [
        `could not confirm ${String(point.unconfirmed_changes)} changes, which it left out`,
      ]
    : []),
];

export const withheldFiles = (
  checkpoints: readonly DesktopCheckpoint[],
  homePath: (path: string) => string | null,
  owned: readonly string[],
  { from, to, paths = [] }: WithholdSelection,
): Result<string[], string> => {
  const normalized = namedWithheldPaths(paths, homePath, owned);
  if (!normalized.ok) return normalized;
  const named = normalized.value;
  if (from === undefined && to === undefined)
    return ok([...new Set(named)].sort());
  if (from === undefined || to === undefined)
    return err(
      `A sign-in window needs both ${SIGN_IN_START} and ${SIGN_IN_END}; mark the one missing, around the sign-in`,
    );
  const position = (name: string) =>
    checkpoints.findIndex((checkpoint) => checkpoint.name === name);
  const start = position(from);
  const end = position(to);
  if (start === -1 || end === -1)
    return err(
      `The capture has no checkpoint ${start === -1 ? from : to}; its checkpoints are ${checkpoints.map(({ name }) => name).join(", ")}`,
    );
  if (end <= start)
    return err(`${to} was marked before ${from}; mark ${from} first`);
  const gaps = checkpoints.slice(start, end + 1).flatMap((point, offset) => {
    const missed = walkGaps(point, offset > 0);
    return missed.length === 0
      ? []
      : [`at ${point.name} the walk ${missed.join(" and ")}`];
  });
  if (gaps.length > 0)
    return err(
      `The walks from ${from} to ${to} may have missed a file the sign-in wrote: ${gaps.join("; ")}. Capture again on a new build computer, or mark no sign-in window and name the files the sign-in writes in withhold`,
    );
  const changed = checkpoints
    .slice(start + 1, end + 1)
    .flatMap(({ changes }) => changes)
    .filter(
      ({ kind, after }) => kind !== "deleted" && after?.type !== "directory",
    )
    .map(({ path }) => homePath(path))
    .filter(
      (home): home is string => home !== null && isWithinAny(home, owned),
    );
  return ok([...new Set([...changed, ...named])].sort());
};

const upper = (text: string): string =>
  text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");

const MAX_VARIABLE = 60;

const PYTHON_KEYWORDS = new Set(
  "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
    " ",
  ),
);

const PYDANTIC_RESERVED_FIELDS = new Set([
  "model_config",
  "model_extra",
  "model_fields_set",
  "model_post_init",
  "model_dump",
  "model_dump_json",
  "model_validate",
  "model_validate_json",
  "model_validate_strings",
]);

const distinctSetting = (named: string, settings: Set<string>): string => {
  const valid =
    /^[a-z]/u.test(named) &&
    !PYTHON_KEYWORDS.has(named) &&
    !PYDANTIC_RESERVED_FIELDS.has(named)
      ? named
      : `file_${named}`;
  let setting = valid;
  for (let count = 2; settings.has(setting); count += 1)
    setting = `${valid}_${String(count)}`;
  settings.add(setting);
  return setting;
};

export const withheldSettings = (
  app: string,
  files: readonly string[],
): WithheldFile[] => {
  const prefix = `REA_${upper(app).slice(0, 20)}_`;
  const taken = new Set<string>(BUILD_COMPUTER_SETTINGS);
  const settings = new Set<string>();
  return files.map((file) => {
    const hash = sha256Hex(file).slice(0, 8).toUpperCase();
    const plain = `${prefix}${upper(file) || "FILE"}`;
    const candidate =
      plain.length <= MAX_VARIABLE && !taken.has(plain)
        ? plain
        : `${prefix}${upper(file).slice(-(MAX_VARIABLE - prefix.length - 9))}_${hash}`.replace(
            /_+(?=_)/gu,
            "",
          );
    // A plain file name can already occupy the shortened, hash-suffixed name.
    let variable = candidate;
    for (let count = 2; taken.has(variable); count += 1) {
      const suffix = "_" + String(count);
      variable = candidate.slice(0, MAX_VARIABLE - suffix.length) + suffix;
    }
    taken.add(variable);
    return {
      file,
      setting: distinctSetting(
        variable.slice(prefix.length).toLowerCase(),
        settings,
      ),
      variable,
      handle: variable.toLowerCase().replaceAll("_", "-"),
    };
  });
};
