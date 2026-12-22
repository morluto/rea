import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { WINDOWS_NATIVE_ARTIFACT } from "../domain/windowsNativeArtifact.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

export type WindowsNativeProjectionCheck =
  | "system-root"
  | "powershell"
  | "filesystem"
  | "output"
  | "owner"
  | "protection"
  | "access"
  | "write"
  | "readback";

export class WindowsNativeProjectionError extends Error {
  readonly check: WindowsNativeProjectionCheck;
  readonly root: string;

  get retryable(): boolean {
    return this.check === "powershell" || this.check === "write";
  }

  constructor(
    check: WindowsNativeProjectionCheck,
    root: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(
      `REA could not prove its private native folder ${root} (failed check: ${check}): ${detail}`,
      options,
    );
    this.name = "WindowsNativeProjectionError";
    this.check = check;
    this.root = root;
  }
}

const WINDOWS_NATIVE_PROJECTION_ROOT_VARIABLE = "REA_NATIVE_PROJECTION_ROOT";
const WINDOWS_NATIVE_PROJECTION_DIGEST_VARIABLE =
  "REA_NATIVE_PROJECTION_DIGEST";

const FILESYSTEM_EXIT_CODE = 4;

const ESTABLISH_PRIVATE_ROOT_SCRIPT = `trap{[Console]::Error.WriteLine($_.Exception.Message);exit 1}
$ErrorActionPreference='Stop'
$p=$env:${WINDOWS_NATIVE_PROJECTION_ROOT_VARIABLE}
$u=[Security.Principal.WindowsIdentity]::GetCurrent().User
function Deny-Reparse([IO.DirectoryInfo]$d){for(;$null -ne $d;$d=$d.Parent){if($d.Exists -and ($d.Attributes -band [IO.FileAttributes]::ReparsePoint)){[Console]::Error.WriteLine("reparse point: $($d.FullName)");exit ${FILESYSTEM_EXIT_CODE}}}}
Deny-Reparse $p
[void][IO.Directory]::CreateDirectory($p)
Deny-Reparse $p
$v=[IO.DriveInfo]::new($p)
if($v.DriveType -ne 'Fixed' -or @('NTFS','ReFS') -notcontains $v.DriveFormat){[Console]::Error.WriteLine("drive $($v.Name) is $($v.DriveType) $($v.DriveFormat)");exit ${FILESYSTEM_EXIT_CODE}}
$a=[Security.AccessControl.DirectorySecurity]::new()
$a.SetOwner($u)
$a.SetAccessRuleProtection($true,$false)
$s=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
foreach($i in @($u,$s)){$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($i,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))}
[IO.Directory]::SetAccessControl($p,$a)
$a.GetSecurityDescriptorSddlForm('Owner')
[IO.Directory]::GetAccessControl($p).GetSecurityDescriptorSddlForm('Owner,Access')
$g=[IO.Path]::Combine($p,$env:${WINDOWS_NATIVE_PROJECTION_DIGEST_VARIABLE})
[void][IO.Directory]::CreateDirectory($g)
Deny-Reparse $g
$o=[IO.Directory]::GetAccessControl($g,'Owner')
$o.SetOwner($u)
[IO.Directory]::SetAccessControl($g,$o)
foreach($f in [IO.Directory]::GetFiles($g)){try{$o=[IO.File]::GetAccessControl($f,'Owner');$o.SetOwner($u);[IO.File]::SetAccessControl($f,$o)}catch [IO.FileNotFoundException]{}}
`;

const POWERSHELL_TIMEOUT_MILLISECONDS = 30_000;
const SYSTEM_TRUSTEE = "SY";

export type WindowsNativeProjectionExec = (
  file: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly windowsHide: true;
    readonly timeout: number;
    readonly encoding: "utf8";
    readonly stdio: ["ignore", "pipe", "pipe"];
  },
) => string;

export interface WindowsNativeProjectionEnvironment {
  readonly execFileSync: WindowsNativeProjectionExec;
  readonly homedir: () => string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fs: {
    readonly readFileSync: typeof readFileSync;
    readonly renameSync: typeof renameSync;
    readonly rmSync: typeof rmSync;
    readonly writeFileSync: typeof writeFileSync;
  };
}

const productionEnvironment = (): WindowsNativeProjectionEnvironment => ({
  execFileSync: (file, args, options) => execFileSync(file, [...args], options),
  homedir,
  env: process.env,
  fs: { readFileSync, renameSync, rmSync, writeFileSync },
});

const verifyPrivateRootSecurity = (root: string, output: string): void => {
  const lines = output.split(/\r?\n/u).filter((line) => line !== "");
  const [userLine, sddl] = lines;
  const user = /^O:([A-Z]{2}|S-1-\d+(?:-\d+)+)$/u.exec(userLine ?? "")?.[1];
  if (lines.length !== 2 || user === undefined || sddl === undefined)
    throw new WindowsNativeProjectionError(
      "output",
      root,
      "PowerShell did not report the current user and the folder security descriptor.",
    );
  const parsed =
    /^O:([A-Z]{2}|S-1-\d+(?:-\d+)+)D:(P)?(?:AI)?((?:\([^()]*\))*)$/u.exec(sddl);
  if (parsed === null)
    throw new WindowsNativeProjectionError(
      "output",
      root,
      "The folder security descriptor is not in the expected form.",
    );
  const [, owner, protectedFlag, aces] = parsed;
  if (owner !== user)
    throw new WindowsNativeProjectionError(
      "owner",
      root,
      "The folder is not owned by the current user.",
    );
  if (protectedFlag !== "P")
    throw new WindowsNativeProjectionError(
      "protection",
      root,
      "The folder still inherits access from its parent.",
    );
  const trustees = [...(aces ?? "").matchAll(/\(([^()]*)\)/gu)].map(
    (match) => match[1] ?? "",
  );
  const expected = [user, SYSTEM_TRUSTEE];
  const allowed = trustees.map((ace) => {
    const fields = ace.split(";");
    return fields.length === 6 &&
      fields[0] === "A" &&
      fields[1] === "OICI" &&
      fields[2] === "FA" &&
      fields[3] === "" &&
      fields[4] === ""
      ? fields[5]
      : undefined;
  });
  if (
    allowed.length !== expected.length ||
    !expected.every(
      (trustee) => allowed.filter((a) => a === trustee).length === 1,
    )
  )
    throw new WindowsNativeProjectionError(
      "access",
      root,
      "The folder grants access to someone other than the current user and SYSTEM, or with other rights.",
    );
};

const STDERR_LIMIT = 500;

const powershellFailure = (
  cause: unknown,
): { check: WindowsNativeProjectionCheck; reason: string } => {
  const facts = isRecord(cause) ? cause : {};
  const stderr =
    typeof facts.stderr === "string" || Buffer.isBuffer(facts.stderr)
      ? ellipsisExcerpt(facts.stderr.toString().trim(), STDERR_LIMIT)
      : "";
  const outcome =
    facts.code === "ETIMEDOUT"
      ? `Windows PowerShell timed out after ${POWERSHELL_TIMEOUT_MILLISECONDS / 1000} s`
      : typeof facts.signal === "string"
        ? `Windows PowerShell was stopped by ${facts.signal}`
        : typeof facts.status === "number"
          ? `Windows PowerShell exited with code ${facts.status}`
          : "Windows PowerShell could not be started";
  return {
    check: facts.status === FILESYSTEM_EXIT_CODE ? "filesystem" : "powershell",
    reason: stderr === "" ? outcome : `${outcome}: ${stderr}`,
  };
};

const establishPrivateRoot = (
  root: string,
  digest: string,
  environment: WindowsNativeProjectionEnvironment,
): void => {
  const systemRoot = environment.env.SystemRoot;
  if (systemRoot === undefined || systemRoot === "")
    throw new WindowsNativeProjectionError(
      "system-root",
      root,
      "SystemRoot is not set, so Windows PowerShell cannot be located.",
    );
  let output: string;
  try {
    output = environment.execFileSync(
      join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(ESTABLISH_PRIVATE_ROOT_SCRIPT, "utf16le").toString(
          "base64",
        ),
      ],
      {
        env: {
          ...environment.env,
          [WINDOWS_NATIVE_PROJECTION_ROOT_VARIABLE]: root,
          [WINDOWS_NATIVE_PROJECTION_DIGEST_VARIABLE]: digest,
        },
        windowsHide: true,
        timeout: POWERSHELL_TIMEOUT_MILLISECONDS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (cause: unknown) {
    const detail = powershellFailure(cause);
    throw new WindowsNativeProjectionError(detail.check, root, detail.reason, {
      cause,
    });
  }
  verifyPrivateRootSecurity(root, output);
};

const readExisting = (
  target: string,
  environment: WindowsNativeProjectionEnvironment,
): Buffer | undefined => {
  try {
    return environment.fs.readFileSync(target);
  } catch (cause: unknown) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      return undefined;
    throw cause;
  }
};

export const projectWindowsNativeArtifact = (
  artifact: Buffer,
  environment: WindowsNativeProjectionEnvironment = productionEnvironment(),
): string => {
  const root = join(
    environment.homedir(),
    ".rea",
    "cache",
    "native",
    "windows",
  );
  const digest = sha256Hex(artifact);
  establishPrivateRoot(root, digest, environment);
  const target = join(root, digest, WINDOWS_NATIVE_ARTIFACT.artifact);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const matches = (): boolean =>
    readExisting(target, environment)?.equals(artifact) === true;
  let failure: unknown;
  try {
    if (!matches()) {
      environment.fs.writeFileSync(temporary, artifact, { flag: "wx" });
      establishPrivateRoot(root, digest, environment);
      try {
        environment.fs.renameSync(temporary, target);
      } catch (cause: unknown) {
        if (!matches()) throw cause;
      }
    }
    if (!matches())
      throw new WindowsNativeProjectionError(
        "readback",
        root,
        `The projected file ${target} does not match the validated native image.`,
      );
  } catch (cause: unknown) {
    failure = cause;
  }
  try {
    environment.fs.rmSync(temporary, { force: true });
  } catch (cause: unknown) {
    failure ??= new Error(
      `could not remove the leftover temporary file ${temporary}: ${errorMessage(cause)}`,
      { cause },
    );
  }
  if (failure instanceof WindowsNativeProjectionError) throw failure;
  if (failure !== undefined)
    throw new WindowsNativeProjectionError(
      "write",
      root,
      errorMessage(failure),
      { cause: failure },
    );
  return target;
};
