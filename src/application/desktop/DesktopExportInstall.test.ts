import { expect, it } from "vitest";

import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { capture } from "./desktopCapture.fixture.js";
import { exportEnvironmentName } from "./DesktopExportInstall.js";

it.each(["com0", "lpt0"])(
  "explains Windows device-name rejection for --name %s",
  (name) => {
    try {
      exportEnvironmentName(capture(), name);
    } catch (error) {
      if (!(error instanceof AnalysisInputError)) throw error;
      expect(projectAnalysisError(error)).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "export_desktop_application",
          issues: [{ path: ["name"], reason: "invalid_value" }],
        },
        remediation: {
          action: expect.stringContaining("excluding Windows device names"),
        },
      });
      return;
    }
    throw new Error(`Expected ${name} to be rejected`);
  },
);
