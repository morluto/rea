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

export const supervisedOutput = (
  options: ProviderProcessSupervisorOptions &
    ProviderProcessOutputTokenOptions = {},
) => {
  const producer = createProducer();
  const supervisor = new ProviderProcessSupervisor(
    { process: producer, ownsProcessLifetime: false },
    options,
  );
  onTestFinished(() => {
    supervisor.dispose();
    producer.stdout.destroy();
    producer.stderr.destroy();
  });
  return { producer, supervisor };
};
