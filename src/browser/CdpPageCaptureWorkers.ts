import type { WebPageInspection } from "../domain/browserObservationSchemas.js";
import type { CdpCaptureEvents } from "./CdpCaptureEvents.js";
import { allowedSanitizedUrl } from "./CdpCaptureValues.js";
import type { CaptureContext } from "./CdpPageCapture.js";
import { admitWorkerTarget, observedWorkerTarget } from "./CdpWorkerTarget.js";
import { err, ok } from "../domain/result.js";
import { exclusionReasonForUrl } from "./CdpCaptureEventHelpers.js";
import { observeCdpFrameTargetCoverage } from "./CdpFrameTargetCoverage.js";

export const webPageFrameSections = [
  "frames",
  "dom",
  "accessibility",
  "scripts",
  "script_sources",
  "resources",
  "metadata",
  "source_maps",
] as const;

interface CaptureWorkersInput {
  readonly context: CaptureContext;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly limitations: string[];
  readonly events: CdpCaptureEvents;
}

export const captureWorkers = async (
  input: CaptureWorkersInput,
  frameIds: ReadonlySet<string>,
): Promise<WebPageInspection["workers"]> => {
  const { context, allowedOrigins, limitations, events } = input;
  const completeness = events.completeness;
  completeness.attachLimited("workers");
  const result = await observeCdpFrameTargetCoverage(
    context,
    context.target.id,
    frameIds,
    completeness,
    limitations,
    webPageFrameSections,
  );
  const items: WebPageInspection["workers"] = [];
  if (!result.ok) {
    if (result.error._tag === "CdpMalformedReply")
      completeness.exclude("workers", "invalid_protocol_value", null);
    else completeness.unavailable("workers");
    return items;
  }
  const targets = result.value.targetInfos;
  let malformedEntries = 0;
  for (const entry of targets) {
    const target = observedWorkerTarget(entry, context.target.id, frameIds);
    if (target === undefined) continue;
    if (target === "invalid_protocol_value") {
      malformedEntries += 1;
      continue;
    }
    const allowedUrl = allowedSanitizedUrl(target.url, allowedOrigins);
    const admitted = admitWorkerTarget(
      target,
      allowedUrl === undefined
        ? err(exclusionReasonForUrl(target.url))
        : ok(allowedUrl),
    );
    if (!admitted.ok) {
      completeness.exclude("workers", admitted.error);
      continue;
    }
    const url = admitted.value;
    items.push({
      target_id: target.targetId,
      type: target.type,
      url: url.url,
      origin: url.origin,
      attached: target.attached,
      opener_target_id: target.openerTargetId,
      parent_frame_id: target.parentFrameId,
    });
  }
  if (malformedEntries > 0)
    completeness.exclude("workers", "invalid_protocol_value", malformedEntries);
  return items;
};
