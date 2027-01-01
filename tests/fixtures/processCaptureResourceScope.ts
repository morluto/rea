import { onTestFinished } from "vitest";
import { ProcessCaptureResourceScope } from "../../src/process/capture/ProcessCaptureLifecycle.js";

export const createTestProcessCaptureResourceScope =
  (): ProcessCaptureResourceScope => {
    const resources = new ProcessCaptureResourceScope();
    onTestFinished(() => resources.close());
    return resources;
  };
