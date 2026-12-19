import { it } from "vitest";

import { probeProcessCaptureCapability } from "../../../src/process/capture/ProcessCaptureCapability.js";

export const CAPTURE_CAPABILITY = await probeProcessCaptureCapability();

export const CAPTURE_SKIP_REASON = CAPTURE_CAPABILITY.available
  ? false
  : `requires native process-capture authority: ${CAPTURE_CAPABILITY.reason}`;

export const itWithCaptureCapability = CAPTURE_CAPABILITY.available
  ? it
  : it.skipIf(CAPTURE_SKIP_REASON);
