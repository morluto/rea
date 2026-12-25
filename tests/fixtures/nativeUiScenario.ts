import { createEvidence } from "../../src/domain/evidence.js";
import type { NativeUiObservationResult } from "../../src/domain/native/nativeUiObservation.js";

export const nativeUiScenario = (
  count: number,
  nodes = 0,
): NativeUiObservationResult => {
  const initial = {
    window: {
      pid: 42,
      window_id: 7,
      executable: "/private/WindowApp",
      launch_time: 123,
      title: "Private window",
    },
    nodes: Array.from({ length: nodes }, (_, index) => ({
      path: [index],
      role: "AXButton",
      title: `Item ${String(index)}`,
      value: null,
      actions: ["AXPress"],
      children_count: 0,
    })),
    truncated: false,
    screenshot: null,
    gaps: [],
  };
  return {
    target_sha256: "a".repeat(64),
    initial,
    steps: Array.from({ length: count }, (_, index) => ({
      index,
      kind: "click",
      before: initial,
      after: initial,
      outcome: "completed",
      reason: null,
    })),
    restore: "leave-as-is",
    limitations: ["Recorded capture limitation"],
  };
};

export const nativeUiEvidence = (
  result: NativeUiObservationResult,
  operation = "capture_native_ui_scenario",
  screenshot = false,
) =>
  createEvidence(
    { path: "/private/WindowApp", sha256: "a".repeat(64), format: "mach-o" },
    { id: "native-ui", name: "Native UI Observation", version: "1.0.0" },
    {
      operation,
      parameters: {
        pid: 42,
        window_id: 7,
        screenshot,
        accessibility: true,
        steps: result.steps.map(({ kind }) =>
          kind === "key-entry"
            ? { kind, path: [0], text: "Private input" }
            : { kind, path: [0] },
        ),
      },
      result,
      limitations: ["Parent limitation"],
    },
    { immutable: true },
  );
