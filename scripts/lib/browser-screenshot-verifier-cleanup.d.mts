import type { VerifierRun, VerifierRunStart } from "./verifier-run.mjs";
import type { VerifierFixture } from "./verifier-fixture.mjs";

export function finishScreenshotVerifier(
  run: VerifierRunStart,
  fixture: VerifierFixture,
  closeTasks: readonly (() => void | Promise<void>)[],
  failures?: readonly unknown[],
): Promise<VerifierRun>;
