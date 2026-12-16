import { windowsExecutableLaunchPath } from "../windows/WindowsOwnedProcess.js";

export interface LaunchRefusal {
  readonly kind: "missing" | "not_executable";
  readonly code: string;
}

const LAUNCH_REFUSALS: Readonly<Record<string, LaunchRefusal["kind"]>> = {
  ENOENT: "missing",
  ENOTDIR: "missing",
  ELOOP: "missing",
  ENAMETOOLONG: "missing",
  EACCES: "not_executable",
  EPERM: "not_executable",
  ENOEXEC: "not_executable",
  EFTYPE: "not_executable",
  EISDIR: "not_executable",
};

const ERROR_BAD_EXE_FORMAT = 193;

const launchErrnoOf = (cause: Error): unknown => {
  const code = Reflect.get(cause, "code");
  return code === "ERR_REA_WINDOWS_NATIVE" &&
    Reflect.get(cause, "win32Code") === ERROR_BAD_EXE_FORMAT
    ? "EFTYPE"
    : code;
};

export type LaunchExhaustedResource =
  | "processes"
  | "memory"
  | "file-descriptors";

const HOST_EXHAUSTION: Readonly<Record<string, LaunchExhaustedResource>> = {
  EAGAIN: "processes",
  ENOMEM: "memory",
  EMFILE: "file-descriptors",
  ENFILE: "file-descriptors",
};

export const launchExhaustedResource = (
  code: unknown,
): LaunchExhaustedResource | undefined =>
  typeof code === "string" && Object.hasOwn(HOST_EXHAUSTION, code)
    ? HOST_EXHAUSTION[code]
    : undefined;

export type LaunchFailure =
  | LaunchRefusal
  | {
      readonly kind: "host-exhausted";
      readonly code: string;
      readonly resource: LaunchExhaustedResource;
    }
  | { readonly kind: "argument-list"; readonly code: "E2BIG" }
  | { readonly kind: "failed"; readonly code: string | undefined };

const classifyLaunchErrno = (code: unknown): LaunchFailure => {
  const refusal = classifyLaunchFailureCode(code);
  if (refusal !== undefined) return refusal;
  const resource = launchExhaustedResource(code);
  if (resource !== undefined && typeof code === "string")
    return { kind: "host-exhausted", code, resource };
  if (code === "E2BIG") return { kind: "argument-list", code };
  return { kind: "failed", code: typeof code === "string" ? code : undefined };
};

const classifyLaunchFailureCode = (
  code: unknown,
): LaunchRefusal | undefined => {
  if (typeof code !== "string" || !Object.hasOwn(LAUNCH_REFUSALS, code))
    return undefined;
  const kind = LAUNCH_REFUSALS[code];
  return kind === undefined ? undefined : { kind, code };
};

export const nameSpawnedExecutable = (
  cause: unknown,
  command: string,
): unknown => {
  if (
    cause instanceof Error &&
    Reflect.get(cause, "syscall") === "spawn" &&
    Reflect.get(cause, "path") === undefined
  ) {
    Reflect.set(cause, "syscall", `spawn ${command}`);
    Reflect.set(cause, "path", command);
  }
  return cause;
};

export type LauncherFailure = LaunchFailure & {
  readonly executable: string | undefined;
  readonly syscall: string | undefined;
};

const launcherIdentityOf = (
  cause: Error,
): { readonly executable: string | undefined } | undefined => {
  const syscall = Reflect.get(cause, "syscall");
  if (typeof syscall === "string" && /^spawn(?: |$)/u.test(syscall)) {
    const path = Reflect.get(cause, "path");
    return {
      executable:
        typeof path === "string" && syscall === `spawn ${path}`
          ? path
          : undefined,
    };
  }
  const requestedPath = windowsExecutableLaunchPath(cause);
  return requestedPath === undefined
    ? undefined
    : { executable: requestedPath };
};

export const launcherFailureOf = (
  cause: unknown,
): LauncherFailure | undefined => {
  if (!(cause instanceof Error)) return undefined;
  const identity = launcherIdentityOf(cause);
  if (identity === undefined) return undefined;
  const syscall = Reflect.get(cause, "syscall");
  return {
    ...classifyLaunchErrno(launchErrnoOf(cause)),
    ...identity,
    syscall: typeof syscall === "string" ? syscall : undefined,
  };
};

export const describeLaunchFailure = (failure: LauncherFailure): string => {
  const code = failure.code ?? "no system code";
  return failure.kind === "failed" && failure.syscall !== undefined
    ? `${code} from ${failure.syscall}`
    : code;
};
