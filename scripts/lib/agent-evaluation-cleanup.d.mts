import type { VerifierFixture } from "./verifier-fixture.mjs";

export function closeAgentEvaluation(options: {
  readonly fixture: VerifierFixture;
  readonly commands: { close(): Promise<void> };
  readonly authPath: string;
  readonly keepFixtures: boolean;
}): Promise<void>;
