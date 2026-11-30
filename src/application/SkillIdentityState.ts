import { PRODUCT_IDENTITY } from "../identity.js";
import type { InstalledSkillIdentity } from "./SetupSkill.js";

/** Installed REA skill identity state shared across doctor and support reports. */
export type DoctorSkillState =
  | "aligned"
  | "stale"
  | "missing"
  | "unmanaged"
  | "unknown";

/** Whether an installed skill snapshot matches the expected package identity. */
export const isInstalledSkillAligned = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
): boolean =>
  identity?.version === PRODUCT_IDENTITY.skillVersion &&
  identity.toolCount === expectedToolCount &&
  identity.canonical;

/** Classify installed skill identity state using one canonical precedence rule. */
export const classifyInstalledSkillState = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
): DoctorSkillState => {
  if (
    identity?.issues?.some(
      ({ kind }) => kind === "unreadable" || kind === "unresolved",
    )
  )
    return "unknown";
  if (
    identity?.issues?.some(
      ({ kind }) => kind === "symbolic_link" || kind === "not_directory",
    )
  )
    return "unmanaged";
  if (identity?.issues?.some(({ kind }) => kind === "stale")) return "stale";
  if (identity?.issues?.some(({ kind }) => kind === "missing"))
    return "missing";
  return identity === undefined
    ? "missing"
    : isInstalledSkillAligned(identity, expectedToolCount)
      ? "aligned"
      : "stale";
};
