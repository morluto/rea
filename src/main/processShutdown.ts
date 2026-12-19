type ShutdownSignal = "SIGINT" | "SIGTERM";

const SIGNAL_EXIT_STATUS: Readonly<Record<ShutdownSignal, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

interface ShutdownSignalSource {
  on(event: ShutdownSignal, listener: () => void): unknown;
  off(event: ShutdownSignal, listener: () => void): unknown;
}

interface ShutdownInputSource {
  on(event: "end" | "close", listener: () => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
}

interface ProcessShutdownEvents {
  readonly signals: ShutdownSignalSource;
  readonly stdin?: ShutdownInputSource;
}

const processShutdownEvents: ProcessShutdownEvents = {
  signals: process,
  stdin: process.stdin,
};

type ShutdownHandler = (signal?: ShutdownSignal) => void;

export const registerProcessShutdown = (
  handler: ShutdownHandler,
  events: ProcessShutdownEvents = processShutdownEvents,
): (() => void) => {
  const onInterrupt = (): void => handler("SIGINT");
  const onTerminate = (): void => handler("SIGTERM");
  const onInputEnd = (): void => handler();
  events.signals.on("SIGINT", onInterrupt);
  events.signals.on("SIGTERM", onTerminate);
  events.stdin?.on("end", onInputEnd);
  events.stdin?.on("close", onInputEnd);
  return () => {
    events.signals.off("SIGINT", onInterrupt);
    events.signals.off("SIGTERM", onTerminate);
    events.stdin?.off("end", onInputEnd);
    events.stdin?.off("close", onInputEnd);
  };
};

export const registerSignalShutdown = (
  handler: (exitStatus: number) => void,
  signals: ShutdownSignalSource = process,
): (() => void) =>
  registerProcessShutdown(
    (signal) => {
      if (signal !== undefined) handler(SIGNAL_EXIT_STATUS[signal]);
    },
    { signals },
  );

export interface SignalLatch {
  readonly release: () => number | undefined;
}

export const latchSignalShutdown = (
  signals: ShutdownSignalSource = process,
  exit: (status: number) => void = (status) => process.exit(status),
): SignalLatch => {
  let pending: number | undefined;
  const record = (signal: ShutdownSignal) => (): void => {
    if (pending === undefined) pending = SIGNAL_EXIT_STATUS[signal];
    else exit(pending);
  };
  const onInterrupt = record("SIGINT");
  const onTerminate = record("SIGTERM");
  signals.on("SIGINT", onInterrupt);
  signals.on("SIGTERM", onTerminate);
  return {
    release: () => {
      signals.off("SIGINT", onInterrupt);
      signals.off("SIGTERM", onTerminate);
      return pending;
    },
  };
};

export interface ExitStatus {
  readonly set: (code: number) => void;
  readonly signal: (status: number) => void;
}

export const createExitStatus = (
  setExitCode: (code: number) => void,
): ExitStatus => {
  let signalStatus: number | undefined;
  return {
    set: (code) => {
      setExitCode(
        code === 0 && signalStatus !== undefined ? signalStatus : code,
      );
    },
    signal: (status) => {
      signalStatus = status;
      setExitCode(status);
    },
  };
};
