import { isRecord } from "../kernel/isRecord.js";
import { percentDecodeUrlPath } from "./artifactPathSyntax.js";

export const NODE_FILE_CANDIDATES = ["", ".js", ".json", ".node"] as const;

export const NODE_INDEX_CANDIDATES = [
  "/index.js",
  "/index.json",
  "/index.node",
] as const;

export type PackageMemberPaths = Pick<ReadonlySet<string>, "has">;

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

export const resolveNodeFileEntry = (
  declared: string,
  memberPaths: PackageMemberPaths,
): { readonly path: string; readonly present: boolean } => {
  const asFile = resolveEntryPoint(declared, NODE_FILE_CANDIDATES, memberPaths);
  return asFile.present
    ? asFile
    : resolveEntryPoint(declared, NODE_INDEX_CANDIDATES, memberPaths);
};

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

export const forbiddenPackageTargetSegment = (
  target: string,
): string | undefined =>
  target
    .slice(2)
    .split(/[\\/]/u)
    .find((raw) => isForbiddenPackageSegment(raw));

export const isNumericConditionKey = (key: string): boolean => {
  const numeric = Number(key);
  return String(numeric) === key && numeric >= 0 && numeric < 0xffff_ffff;
};

const PACKAGE_ROOT_URL = new URL("file:///package/");

const exportTargetUrl = (target: string): URL | null => {
  if (
    !target.startsWith("./") ||
    forbiddenPackageTargetSegment(target) !== undefined
  )
    return null;
  const url = new URL(target, PACKAGE_ROOT_URL);
  return url.pathname.startsWith(PACKAGE_ROOT_URL.pathname) ? url : null;
};

const exportTargetMember = (url: URL): string | null => {
  const path = url.pathname.slice(PACKAGE_ROOT_URL.pathname.length);
  return path === "" || path.endsWith("/") || /%(?:2f|5c)/iu.test(path)
    ? null
    : percentDecodeUrlPath(path);
};

interface TargetOutcome {
  readonly canMiss: boolean;
  readonly canRefuse: boolean;
}
const SETTLED: TargetOutcome = { canMiss: false, canRefuse: false };
const REFUSED: TargetOutcome = { canMiss: false, canRefuse: true };
const UNEXAMINED: TargetOutcome = { canMiss: true, canRefuse: true };

export interface PackageExportLimits {
  readonly maxMembers: number;
  readonly maxDepth: number;
}

export interface PackageExportMembers {
  readonly members: ReadonlySet<string>;
  readonly unresolvedPattern: boolean;
  readonly invalidConfiguration: boolean;
  readonly memberLimitReached: boolean;
  readonly depthLimitReached: boolean;
}

export const packageExportMembers = (
  exportsValue: unknown,
  limits: PackageExportLimits,
): PackageExportMembers => {
  const members = new Set<string>();
  let matchesPattern = false;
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
