import { expect, it } from "vitest";
import {
  INVALID_BUILD_SCREENSHOTS,
  VALID_BUILD_SCREENSHOT,
} from "../../../tests/fixtures/buildScreenshotData.js";
import { expectResultError } from "../../../tests/support/expectResultValue.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { judgeScreenTask } from "./DesktopBuildWitnessBundle.js";

const screenshot = (data: string) => ({
  callTool: async () => ({
    isError: false,
    content: [{ type: "image", data }],
    structured: null,
  }),
});

it.concurrent("preserves earlier judge outcomes when a later check fails cleanup", async () => {
  const failure = new ProviderCleanupError(
    "agentenv",
    ["child"],
    { reason: "cleanup failed" },
    { operation: "check_build_task" },
  );
  const result = await judgeScreenTask(
    screenshot(VALID_BUILD_SCREENSHOT.data),
    {
      path: "/bundle",
      judge: async (_verifier, check, screen) => {
        expect(VALID_BUILD_SCREENSHOT.bytes.equals(screen)).toBe(true);
        if (check.id === "second") throw failure;
        return { id: check.id, passed: true, description: "first completed" };
      },
    },
    {
      name: "test",
      prompt: "test",
      checks: [
        { kind: "screen_judge", id: "first", question: "First?" },
        { kind: "screen_judge", id: "second", question: "Second?" },
      ],
    },
    new AbortController().signal,
  );
  expect(expectResultError(result)).toBe(failure);
  expect(projectAnalysisError(failure)).toMatchObject({
    details: {
      diagnostics: {
        completed_judge_checks: [
          { id: "first", passed: true, description: "first completed" },
        ],
      },
    },
  });
});

it.concurrent.each(INVALID_BUILD_SCREENSHOTS)(
  "refuses an invalid screen judge image ($name) before invoking the judge",
  async ({ data }) => {
    let judged = false;
    const result = await judgeScreenTask(
      screenshot(data),
      {
        path: "/bundle",
        judge: async (_verifier, check) => {
          judged = true;
          return { id: check.id, passed: true, description: "accepted" };
        },
      },
      {
        name: "test",
        prompt: "test",
        checks: [{ kind: "screen_judge", id: "screen", question: "Changed?" }],
      },
      new AbortController().signal,
    );
    expect(judged).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      error: { userMessage: expect.stringContaining("valid screenshot") },
    });
  },
);
