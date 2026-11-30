import { expect, it } from "vitest";

import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { readHostFile } from "../../desktop/HostFileRead.js";
import { DesktopBuildComputers } from "./DesktopBuildComputers.js";
import { DesktopBuildSteps } from "./DesktopBuildSteps.js";

const computers = () =>
  new DesktopBuildComputers(
    {
      REA_AGENT_ENV_COMMAND: "/runner",
      REA_DOCKER_COMMAND: "/docker",
    },
    readHostFile,
  );

const expectStartGuidance = (error: unknown): void => {
  const projected = projectAnalysisError(
    error as Parameters<typeof projectAnalysisError>[0],
  );
  expect(projected.message).toContain("start_build_computer");
  expect(projected.remediation.action).toBe(
    "Start one with start_build_computer.",
  );
  expect(projected.recovery).toBeUndefined();
  expect(projected.remediation.action).not.toContain("declared input schema");
};

it("points an unknown computer id at start_build_computer", async () => {
  const owned = computers();
  const signal = new AbortController().signal;
  const id = "00000000-0000-4000-8000-000000000001";
  const acted = await owned.act(
    { computer_id: id, action: "screenshot" },
    signal,
  );
  expect(acted.ok).toBe(false);
  if (!acted.ok) expectStartGuidance(acted.error);
  const closed = await owned.close(id);
  expect(closed.ok).toBe(false);
  if (!closed.ok) expectStartGuidance(closed.error);
  const started = await new DesktopBuildSteps(owned).startCapture(
    { computer_id: id },
    signal,
  );
  expect(started.ok).toBe(false);
  if (!started.ok) expectStartGuidance(started.error);
});
