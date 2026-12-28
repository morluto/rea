import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { onTestFinished } from "vitest";
import {
  ProviderProcessSupervisor,
  type ProviderProcessOutputTokenOptions,
  type ProviderProcessSupervisorOptions,
} from "./ProviderProcess.js";

export const createProducer = () =>
  Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => false,
  });

export const supervise = (
  ...args: ConstructorParameters<typeof ProviderProcessSupervisor>
): ProviderProcessSupervisor => {
  const supervisor = new ProviderProcessSupervisor(...args);
  onTestFinished(() => {
    supervisor.dispose();
    const { stdin, stdout, stderr } = supervisor.launch.process;
    for (const stream of [stdin, stdout, stderr]) stream?.destroy();
  });
  return supervisor;
};

export const supervisedOutput = (
  options: ProviderProcessSupervisorOptions &
    ProviderProcessOutputTokenOptions = {},
) => {
  const producer = createProducer();
  const supervisor = supervise(
    { process: producer, ownsProcessLifetime: false },
    options,
  );
  return { producer, supervisor };
};
