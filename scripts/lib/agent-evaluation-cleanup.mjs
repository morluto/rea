import { rm } from "node:fs/promises";

export async function closeAgentEvaluation({
  fixture,
  commands,
  authPath,
  keepFixtures,
}) {
  fixture.releaseAfter(() => commands.close());
  const failures = [];
  const cleanupLeases = [];
  try {
    await (keepFixtures
      ? fixture.keep("REA_AGENT_EVAL_KEEP_FIXTURES=true")
      : fixture.release());
  } catch (cause) {
    if (cause instanceof AggregateError && cause.cleanupLeases !== undefined) {
      failures.push(...cause.errors);
      cleanupLeases.push(...cause.cleanupLeases);
    } else failures.push(cause);
  }
  try {
    await rm(authPath, { force: true });
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length > 0)
    throw Object.assign(
      new AggregateError(failures, "Verifier cleanup failed"),
      cleanupLeases.length > 0 ? { cleanupLeases } : {},
    );
}
