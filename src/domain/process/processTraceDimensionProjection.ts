import type { ProcessCapture } from "./processCaptureParsing.js";
import type { ProcessObservationSource } from "./processObservation.js";
import type { ProcessComparisonDimension } from "./processComparison.js";
import { processSourceTruncated } from "./processCaptureCoverage.js";

/** Map declared trace sources to process-comparison dimensions. */
export const dimensionsForTraceSources = (
  sources: ReadonlySet<ProcessObservationSource>,
): ReadonlySet<ProcessComparisonDimension> => {
  const dimensions = new Set<ProcessComparisonDimension>();
  for (const source of sources) {
    if (source.startsWith("terminal_")) dimensions.add("terminal");
    else if (source === "interaction") dimensions.add("interaction");
    else if (source === "lifecycle") dimensions.add("exit");
    else if (source === "filesystem") dimensions.add("filesystem");
    else if (source === "process") dimensions.add("process");
  }
  return dimensions;
};

/** Whether a trace specification covers every observed source in a dimension. */
export const traceCoversObservedDimension = (
  dimension: ProcessComparisonDimension,
  sources: ReadonlySet<ProcessObservationSource>,
  left: ProcessCapture,
  right: ProcessCapture,
): boolean => {
  switch (dimension) {
    case "terminal": {
      const covers = (
        source: "terminal_raw" | "terminal_rendered",
        leftValues: readonly unknown[],
        rightValues: readonly unknown[],
      ): boolean =>
        !(
          leftValues.length > 0 ||
          rightValues.length > 0 ||
          processSourceTruncated(left, source) ||
          processSourceTruncated(right, source)
        ) || sources.has(source);
      return (
        covers("terminal_raw", left.frames, right.frames) &&
        covers("terminal_rendered", left.rendered_frames, right.rendered_frames)
      );
    }
    case "exit":
      return sources.has("lifecycle");
    case "interaction":
    case "filesystem":
    case "process":
      return sources.has(dimension);
  }
};
