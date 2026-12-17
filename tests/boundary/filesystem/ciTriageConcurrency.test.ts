import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { conditionValue } from "../../support/workflowSteps.js";

it("coalesces pending label routing for an explicitly associated PR revision", async () => {
  const { concurrency } = z
    .object({
      concurrency: z.object({
        group: z.string(),
        "cancel-in-progress": z.literal(false),
      }),
    })
    .parse(
      parse(
        await readFile(
          new URL("../../../.github/workflows/labeler.yml", import.meta.url),
          "utf8",
        ),
      ),
    );
  const revision = "a".repeat(40);
  const otherRevision = "b".repeat(40);
  const pull = (number: number, sha = revision, base = 11) => ({
    number,
    base: { repo: { id: base } },
    head: { sha, ref: "fix/work", repo: { id: 22 } },
  });
  const trigger = (
    id: number,
    pullRequests: ReturnType<typeof pull>[] = [pull(7)],
  ) => ({
    id,
    event: "pull_request",
    conclusion: "success",
    head_sha: revision,
    head_branch: "fix/work",
    head_repository: { id: 22 },
    pull_requests: [pullRequests[0] ?? {}, pullRequests[1] ?? {}],
  });
  const key = (eventName: string, event: Record<string, unknown>) =>
    concurrency.group.replace(/\$\{\{[\s\S]*?\}\}/gu, (part) =>
      String(
        conditionValue(part, {
          github: {
            event_name: eventName,
            event: {
              issue: {},
              pull_request: {},
              workflow_run: {},
              repository: { id: 11 },
              ...event,
            },
          },
          format: (template: string, ...values: unknown[]) =>
            template.replace(/\{(\d+)\}/gu, (_, index) =>
              String(values[Number(index)]),
            ),
        }) ?? "",
      ),
    );
  const workflowRun = (run: ReturnType<typeof trigger>) =>
    key("workflow_run", { workflow_run: run });

  expect(workflowRun(trigger(101))).toBe(
    `triage-labels-workflow_run-pr-7-${revision}`,
  );
  expect(workflowRun(trigger(101))).toBe(workflowRun(trigger(102)));
  expect(workflowRun(trigger(101))).not.toBe(
    workflowRun(trigger(103, [pull(8)])),
  );
  expect(
    workflowRun({
      ...trigger(104, [pull(7, otherRevision)]),
      head_sha: otherRevision,
    }),
  ).toBe(`triage-labels-workflow_run-pr-7-${otherRevision}`);
  expect(workflowRun({ ...trigger(105), conclusion: "cancelled" })).toBe(
    "triage-labels-workflow_run-105",
  );
  expect(workflowRun({ ...trigger(106), conclusion: "failure" })).toBe(
    workflowRun(trigger(101)),
  );
  for (const run of [
    trigger(107, []),
    trigger(108, [pull(7), pull(8)]),
    trigger(109, [pull(7, otherRevision)]),
    trigger(110, [pull(7, revision, 12)]),
    { ...trigger(111), event: "push" },
    { ...trigger(112), head_branch: "fix/other" },
    { ...trigger(113), head_repository: { id: 23 } },
  ]) {
    expect(workflowRun(run)).toBe(
      `triage-labels-workflow_run-${String(run.id)}`,
    );
  }
  expect(key("issues", { issue: { number: 12 } })).toBe(
    "triage-labels-issues-12",
  );
  expect(key("pull_request", { pull_request: { number: 17 } })).toBe(
    "triage-labels-pull_request-17",
  );
  expect(key("schedule", {})).toBe("triage-labels-schedule-");
});
