import type {
  ProviderProcessHandle,
  ProviderProcessStopResult,
  ProviderProcessSupervisor,
} from "../../../src/process/ProviderProcess.js";

export const stopTestChild = async (
  child: ProviderProcessHandle,
): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.ref?.();
  await new Promise<void>((resolve) => {
    const onExit = (): void => resolve();
    child.once("exit", onExit);
    if (
      !child.kill("SIGKILL") ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      child.off("exit", onExit);
      resolve();
    }
  });
};

export const stopTestOwner = async (
  owner: ProviderProcessSupervisor,
): Promise<ProviderProcessStopResult> => {
  let completed = false;
  try {
    const stopped = await owner.stop();
    completed = stopped.status !== "incomplete";
    return stopped;
  } finally {
    if (!completed) await stopTestChild(owner.launch.process);
  }
};
