import { isRecord } from "../kernel/isRecord.js";
import { percentDecodeUrlPath } from "./artifactPathSyntax.js";

/**
 * Owner of how Node reads a package's declared entries, over member paths alone:
 * the CommonJS lookup a `main`-style specifier gets, the targets Node refuses,
 * and the members an `exports` value can load. VSIX extensions and ASAR archives
 * share the lookup, and the JavaScript path resolver shares the target rules, so
 * a declared entry reads the same wherever it is found. Each format normalizes
 * its specifier into its own member namespace first.
 */

/**
 * Suffixes Node's loader appends to a declared file entry, in order: the file
 * itself, then its extension siblings.
 */
export const NODE_FILE_CANDIDATES = ["", ".js", ".json", ".node"] as const;

/** Index files Node's loader tries when a declared entry names a directory. */
export const NODE_INDEX_CANDIDATES = [
  "/index.js",
  "/index.json",
  "/index.node",
] as const;

/**
 * Membership over a package's member paths. A caller may hold a set of paths or
 * a map keyed by path (VSIX counts repeated members); resolution only asks
 * whether a path is present.
 */
export type PackageMemberPaths = Pick<ReadonlySet<string>, "has">;

/**
 * The member a declared entry resolves to under a suffix list, or the declared
 * path (with `present: false`) when none matches. Members match exactly, as on
 * a case-sensitive file system; a match that holds only when case is ignored is
 * a separate concern each caller handles for itself.
 */
export const resolveEntryPoint = (
  declared: string,
  suffixes: readonly string[],
  memberPaths: PackageMemberPaths,
): { readonly path: string; readonly present: boolean } => {
  for (const suffix of suffixes) {
    const candidate = `${declared}${suffix}`;
    if (memberPaths.has(candidate)) return { path: candidate, present: true };
  }
  return { path: declared, present: false };
};

/**
 * Resolve a declared file entry with Node's CommonJS file lookup, then its
 * directory-index fallback: the file itself or an extension sibling, else
 * `<declared>/index.{js,json,node}`. Returns the resolved member, or the
 * declared path with `present: false` when nothing matches.
 */
export const resolveNodeFileEntry = (
  declared: string,
  memberPaths: PackageMemberPaths,
): { readonly path: string; readonly present: boolean } => {
  const asFile = resolveEntryPoint(declared, NODE_FILE_CANDIDATES, memberPaths);
  return asFile.present
    ? asFile
    : resolveEntryPoint(declared, NODE_INDEX_CANDIDATES, memberPaths);
};

/**
 * Whether a raw `exports`/`imports` segment is one Node refuses. Node checks
 * the declared segments before URL normalization, so encoded names are compared
 * decoded; full URL decoding follows target selection.
 */
export const isForbiddenPackageSegment = (raw: string): boolean => {
  const segment = raw.replace(/%[0-9a-f]{2}/giu, (encoded) =>
    String.fromCharCode(Number.parseInt(encoded.slice(1), 16)),
  );
  return (
    segment === "." ||
    segment === ".." ||
    segment.toLowerCase() === "node_modules"
  );
};

/** The first segment Node refuses in a `./`-relative package target. */
export const forbiddenPackageTargetSegment = (
  target: string,
): string | undefined =>
  target
    .slice(2)
    .split(/[\\/]/u)
    .find((raw) => isForbiddenPackageSegment(raw));

/** Node refuses a conditions object holding an array-index key. */
export const isNumericConditionKey = (key: string): boolean => {
  const numeric = Number(key);
  return String(numeric) === key && numeric >= 0 && numeric < 0xffff_ffff;
};

/** A private base that only decides whether a target stays inside its package. */
const PACKAGE_ROOT_URL = new URL("file:///package/");

/** The URL an `exports` string target names, or null when Node refuses it. */
const exportTargetUrl = (target: string): URL | null => {
  if (
    !target.startsWith("./") ||
    forbiddenPackageTargetSegment(target) !== undefined
  )
    return null;
  const url = new URL(target, PACKAGE_ROOT_URL);
  return url.pathname.startsWith(PACKAGE_ROOT_URL.pathname) ? url : null;
};

/** The package member a target URL loads, or null when it can load no file. */
const exportTargetMember = (url: URL): string | null => {
  const path = url.pathname.slice(PACKAGE_ROOT_URL.pathname.length);
  return path === "" || path.endsWith("/") || /%(?:2f|5c)/iu.test(path)
    ? null
    : percentDecodeUrlPath(path);
};

/**
 * Whether Node can move past a target when the active conditions are unknown.
 * It moves past an unmatched target in both objects and arrays, but past a
 * refused one (null, an invalid target, an empty array) only in arrays. It never
 * moves past a selected path or an object it refuses to read.
 */
interface TargetOutcome {
  readonly canMiss: boolean;
  readonly canRefuse: boolean;
}
const SETTLED: TargetOutcome = { canMiss: false, canRefuse: false };
const REFUSED: TargetOutcome = { canMiss: false, canRefuse: true };
const UNEXAMINED: TargetOutcome = { canMiss: true, canRefuse: true };

export interface PackageExportLimits {
  readonly maxMembers: number;
  /** Maximum nested objects and arrays walked. */
  readonly maxDepth: number;
}

export interface PackageExportMembers {
  /** Members some request can load under some set of active conditions. */
  readonly members: ReadonlySet<string>;
  /** A `*` target was selectable; it names members only for a concrete request. */
  readonly unresolvedPattern: boolean;
  /** Node refuses an object here that mixes key kinds or has a numeric key. */
  readonly invalidConfiguration: boolean;
  readonly memberLimitReached: boolean;
  readonly depthLimitReached: boolean;
}

/**
 * Every member a package.json `exports` value can load, whatever the request
 * and active conditions. Resolving one request to one target belongs to the
 * JavaScript path resolver; this answers which members are loadable at all, so
 * it never drops a member Node could load. A branch is dropped only when no
 * choice of conditions reaches it:
 *
 * - An object takes its first active condition that matches. `default` is always
 *   active, so later keys are dead once its target always settles. A `default`
 *   that can go unmatched, such as `{}`, leaves them live.
 * - An array takes its first entry that yields a path, so later entries are dead
 *   once one always does.
 * - Only the root object maps subpaths. Deeper keys are all condition names, even
 *   one starting with `.`, which `node --conditions` accepts.
 *
 * A condition settled earlier on a path stays settled below it, so a repeated
 * name does not revive a dead branch. What an earlier array entry implies is not
 * tracked; that can only keep an extra member, never drop one.
 */
export const packageExportMembers = (
  exportsValue: unknown,
  limits: PackageExportLimits,
): PackageExportMembers => {
  const members = new Set<string>();
  // Node expands a target's `*` only under a pattern key; elsewhere it is a
  // literal filename character.
  let matchesPattern = false;
  // What the path being walked already implies about each condition.
  const assumed = new Map([["default", true]]);
  let unresolvedPattern = false;
  let invalidConfiguration = false;
  let memberLimitReached = false;
  let depthLimitReached = false;

  const visitString = (target: string): TargetOutcome => {
    const url = exportTargetUrl(target);
    if (url === null) return REFUSED;
    if (matchesPattern && target.includes("*")) {
      unresolvedPattern = true;
      return SETTLED;
    }
    const member = exportTargetMember(url);
    if (member === null || members.has(member)) return SETTLED;
    if (members.size >= limits.maxMembers) memberLimitReached = true;
    else members.add(member);
    return SETTLED;
  };

  const visitArray = (
    entries: readonly unknown[],
    depth: number,
  ): TargetOutcome => {
    if (entries.length === 0) return REFUSED;
    let canMiss = true;
    let canRefuse = false;
    for (const entry of entries) {
      if (memberLimitReached) return UNEXAMINED;
      const outcome = visit(entry, depth);
      if (!outcome.canMiss && !outcome.canRefuse) return SETTLED;
      canMiss &&= outcome.canMiss;
      canRefuse ||= outcome.canRefuse;
    }
    return { canMiss, canRefuse };
  };

  const visitConditions = (
    conditions: Readonly<Record<string, unknown>>,
    depth: number,
  ): TargetOutcome => {
    const keys = Object.keys(conditions);
    if (keys.some(isNumericConditionKey)) {
      invalidConfiguration = true;
      return SETTLED;
    }
    let canMiss = true;
    let canRefuse = false;
    const ruledOut: string[] = [];
    for (const key of keys) {
      if (memberLimitReached) break;
      const known = assumed.get(key);
      if (known === false) continue;
      assumed.set(key, true);
      const outcome = visit(conditions[key], depth);
      canRefuse ||= outcome.canRefuse;
      if (known === undefined) assumed.delete(key);
      if (outcome.canMiss) continue;
      if (known === true) {
        canMiss = false;
        break;
      }
      // Node would have stopped here, so later keys imply this one is inactive.
      assumed.set(key, false);
      ruledOut.push(key);
    }
    for (const key of ruledOut) assumed.delete(key);
    return { canMiss, canRefuse };
  };

  const visit = (target: unknown, depth: number): TargetOutcome => {
    if (typeof target === "string") return visitString(target);
    if (!isRecord(target) && !Array.isArray(target)) return REFUSED;
    if (depth >= limits.maxDepth) {
      depthLimitReached = true;
      return UNEXAMINED;
    }
    return Array.isArray(target)
      ? visitArray(target, depth + 1)
      : visitConditions(target, depth + 1);
  };

  const rootKeys = isRecord(exportsValue) ? Object.keys(exportsValue) : [];
  const subpaths = rootKeys.filter((key) => key.startsWith("."));
  if (isRecord(exportsValue) && subpaths.length > 0) {
    if (subpaths.length < rootKeys.length) invalidConfiguration = true;
    else
      for (const key of subpaths) {
        if (memberLimitReached) break;
        const stars = key.split("*").length - 1;
        // No request matches a key with two `*`, or a folder key without one.
        if (stars > 1 || (stars === 0 && key.endsWith("/"))) continue;
        matchesPattern = stars === 1;
        visit(exportsValue[key], 1);
      }
  } else if (exportsValue !== undefined) visit(exportsValue, 0);

  return {
    members,
    unresolvedPattern,
    invalidConfiguration,
    memberLimitReached,
    depthLimitReached,
  };
};
