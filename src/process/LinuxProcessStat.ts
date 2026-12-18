import type { ProcessLifecycle } from "./ProcessLifecycle.js";

const PF_EXITING = 0x00000004;
const PF_KTHREAD = 0x00200000;

export interface LinuxProcessStat {
  readonly pid: number;
  readonly name: string;
  readonly startTime: string;
  readonly lifecycle: ProcessLifecycle | undefined;
  readonly parentPid: number;
  readonly processGroupId: number;
  readonly sessionId: number;
  readonly kernelThread: boolean | undefined;
}

export const parseLinuxProcessStat = (
  value: string,
): LinuxProcessStat | undefined => {
  const commandStart = value.indexOf("(");
  const commandEnd = value.lastIndexOf(")");
  if (commandStart <= 0 || commandEnd <= commandStart) return undefined;

  const pidText = value.slice(0, commandStart).trim();
  if (!/^\d+$/u.test(pidText)) return undefined;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;

  const fields = value
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/u);
  const state = fields[0];
  const parentPidText = fields[1];
  const processGroupIdText = fields[2];
  const sessionIdText = fields[3];
  const startTime = fields[19];
  if (
    state === undefined ||
    !/^[A-Za-z]$/u.test(state) ||
    parentPidText === undefined ||
    !/^\d+$/u.test(parentPidText) ||
    processGroupIdText === undefined ||
    !/^(?:-1|\d+)$/u.test(processGroupIdText) ||
    sessionIdText === undefined ||
    !/^(?:-1|\d+)$/u.test(sessionIdText) ||
    startTime === undefined ||
    !/^\d+$/u.test(startTime)
  )
    return undefined;

  const parentPid = Number(parentPidText);
  const processGroupId = Number(processGroupIdText);
  const sessionId = Number(sessionIdText);
  if (
    !Number.isSafeInteger(parentPid) ||
    !Number.isSafeInteger(processGroupId) ||
    !Number.isSafeInteger(sessionId)
  )
    return undefined;

  const flagsText = fields[6];
  const flags =
    flagsText !== undefined && /^\d+$/u.test(flagsText)
      ? Number(flagsText)
      : Number.NaN;
  const kernelThread = Number.isSafeInteger(flags)
    ? (flags & PF_KTHREAD) !== 0
    : undefined;
  const lifecycle: ProcessLifecycle | undefined =
    state === "Z"
      ? "zombie"
      : state === "X" || state === "x"
        ? "dead"
        : !Number.isSafeInteger(flags)
          ? undefined
          : (flags & PF_EXITING) !== 0
            ? "exiting"
            : "non-zombie";

  return {
    pid,
    name: value.slice(commandStart + 1, commandEnd),
    startTime,
    lifecycle,
    parentPid,
    processGroupId,
    sessionId,
    kernelThread,
  };
};
