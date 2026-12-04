import type { BrowserSection } from "../domain/browserCompleteness.js";
import { appendToMapList } from "../domain/appendToMapList.js";
import { cdpStringValue, recordValue } from "./CdpCaptureValues.js";
import type { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";

/**
 * A page session's frame tree and DOM snapshot omit out-of-process child
 * documents. Target.getTargets reports those separate iframe targets instead.
 * Record the missing session coverage without attaching to another target.
 */
export const recordCdpFrameTargetCoverage = (
  targets: readonly unknown[] | undefined,
  selectedTargetId: string,
  frameIds: ReadonlySet<string>,
  completeness: CdpCaptureCompleteness,
  limitations: string[],
  sections: readonly BrowserSection[],
): void => {
  if (targets === undefined) {
    for (const section of sections) completeness.attachLimited(section);
    limitations.push(
      "The browser target inventory was unavailable; this page-session capture cannot establish whether separate child-frame targets were omitted.",
    );
    return;
  }
  const children = new Map<string, string[]>();
  let unattributed = false;
  for (const value of targets) {
    const target = recordValue(value);
    const type = cdpStringValue(target?.type);
    if (target === undefined || type === undefined || type === "") {
      unattributed = true;
      continue;
    }
    if (type !== "iframe") continue;
    const id = cdpStringValue(target.targetId);
    const parentTargetId = cdpStringValue(target.parentId);
    const parentFrameId = cdpStringValue(target.parentFrameId);
    const parents = [parentTargetId, parentFrameId].filter(
      (parent): parent is string => parent !== undefined && parent !== "",
    );
    if (id === undefined || id === "" || parents.length === 0) {
      unattributed = true;
      continue;
    }
    for (const parent of parents) appendToMapList(children, parent, id);
  }
  // Target order is not ancestry order; descendants can precede their parent.
  const pending = [selectedTargetId, ...frameIds];
  const visited = new Set<string>();
  const omitted = new Set<string>();
  for (let index = 0; index < pending.length; index++) {
    const parent = pending[index]!;
    if (visited.has(parent)) continue;
    visited.add(parent);
    for (const child of children.get(parent) ?? []) {
      omitted.add(child);
      pending.push(child);
    }
  }
  if (omitted.size === 0 && !unattributed) return;
  for (const section of sections) completeness.attachLimited(section);
  if (omitted.size > 0)
    limitations.push(
      `${String(omitted.size)} out-of-process child-frame target(s) belong to this page. This capture observes only the selected page session; those child documents and their dependent observations were not captured.`,
    );
  if (unattributed)
    limitations.push(
      "The browser target inventory contains an invalid target or an iframe without usable identity or parent relationships; this page-session capture cannot establish whether its child-frame coverage is complete.",
    );
};
