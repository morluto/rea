import { expect, it } from "vitest";
import {
  releaseLateScenarioCommand,
  withScenarioCommandDeadline,
} from "./ScenarioCommandDeadline.js";

it("releases a late launch only once across cleanup attempts", async () => {
  let closes = 0;
  const close = async () => {
    closes += 1;
  };
  let finish!: () => void;
  const late = new Promise<{ close: typeof close }>((resolve) => {
    finish = () => resolve({ close });
  });
  const failure: unknown = await withScenarioCommandDeadline(
    () => late,
    1,
    "launch",
  ).catch((cause: unknown) => cause);
  const first = releaseLateScenarioCommand(failure);
  const second = releaseLateScenarioCommand(failure);
  finish();
  await Promise.all([first, second]);
  await releaseLateScenarioCommand(failure);
  expect(closes).toBe(1);
});

it("allows retry after a failed late detach", async () => {
  let attempts = 0;
  const detach = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("detach failed");
  };
  let finish!: () => void;
  const late = new Promise<{ detach: typeof detach }>((resolve) => {
    finish = () => resolve({ detach });
  });
  const failure: unknown = await withScenarioCommandDeadline(
    () => late,
    1,
    "launch",
  ).catch((cause: unknown) => cause);
  finish();
  await expect(releaseLateScenarioCommand(failure)).rejects.toThrow(
    /detach failed/,
  );
  await releaseLateScenarioCommand(failure);
  expect(attempts).toBe(2);
});
