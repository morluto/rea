import { z } from "zod";

import { RESERVED_CHECKPOINT_NAMES } from "./desktopCapture.js";

export const SEED_CHECKPOINT = "seed";
export const END_CHECKPOINT = "end";

export const buildCheckpointNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._\-]{0,62}$/u)
  .refine((name) => !RESERVED_CHECKPOINT_NAMES.has(name), {
    message:
      "baseline, stop, time-limit and exit are the capture's own checkpoints",
  })
  .describe(
    `Lowercase letters, digits, dot, dash and underscore. Name the seed ${SEED_CHECKPOINT} and the end ${END_CHECKPOINT}: the draft and the export read them.`,
  );

export const MAX_BUILD_STATE_PATHS = 16;

export const STATE_PATH_INPUTS =
  "state_paths on start_build_capture, or --state-path on capture-desktop-application";
export const STATE_PATH_INPUTS_MARKDOWN =
  "`state_paths` on `start_build_capture`, or `--state-path` on `capture-desktop-application`";

const underHomeSpelling = (path: string): boolean => {
  const relative = path.startsWith("~/") ? path.slice(2) : path;
  const segments = relative.split("/");
  return (
    !relative.startsWith("~") &&
    !segments.includes("..") &&
    segments.some((segment) => segment !== "" && segment !== ".")
  );
};

export const buildStatePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => !path.includes("\0"), {
    message: "A state path holds no NUL character.",
  })
  .refine(underHomeSpelling, {
    message:
      "Name a file or folder under the home, relative to it, after ~/ or absolute, without '..'.",
  });
