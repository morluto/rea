import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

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
const WINDOWS_NATIVE_PROJECTION_FILE_VARIABLE = "REA_NATIVE_PROJECTION_FILE";

const FILESYSTEM_EXIT_CODE = 4;
const OWNER_EXIT_CODE = 5;
const ACCESS_EXIT_CODE = 6;

const ESTABLISH_PRIVATE_PROJECTION_SCRIPT = `trap{[Console]::Error.WriteLine($_.Exception.Message);exit 1}
$ErrorActionPreference='Stop'
$root=$env:${WINDOWS_NATIVE_PROJECTION_ROOT_VARIABLE}
$digest=[IO.Path]::Combine($root,$env:${WINDOWS_NATIVE_PROJECTION_DIGEST_VARIABLE})
$name=$env:${WINDOWS_NATIVE_PROJECTION_FILE_VARIABLE}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$user=$identity.User
$system=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
function Refuse($code,$message){
  [Console]::Error.WriteLine($message)
  exit $code
}
function Deny-Reparse([IO.DirectoryInfo]$directory){
  for(;$null -ne $directory;$directory=$directory.Parent){
    if($directory.Exists -and ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)){
      Refuse ${FILESYSTEM_EXIT_CODE} "reparse point: $($directory.FullName)"
    }
  }
}
function New-PrivateSecurity([bool]$directory){
  if($directory){
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $flags='ContainerInherit,ObjectInherit'
  }else{
    $acl=[Security.AccessControl.FileSecurity]::new()
    $flags='None'
  }
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true,$false)
  foreach($trustee in @($user,$system)){
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($trustee,'FullControl',$flags,'None','Allow'))
  }
  return $acl
}
function Test-PrivateSecurity($current,$private){
  $actual=$current.GetSecurityDescriptorSddlForm('Owner,Access').Replace('D:PAI','D:P')
  $expected=$private.GetSecurityDescriptorSddlForm('Owner,Access')
  return $actual -ceq $expected -or $actual -ceq ($expected -creplace '(\\([^()]+\\))(\\([^()]+\\))$','$2$1')
}
function Confirm-Owner($acl,$path,[bool]$created){
  $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier])
  if(!$user.Equals($owner) -and !($created -and $identity.Owner.Equals($owner))){
    Refuse ${OWNER_EXIT_CODE} "unverified owner: $path"
  }
}
function Read-Image($path){
  if([IO.File]::GetAttributes($path) -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory)){
    Refuse ${FILESYSTEM_EXIT_CODE} "not a regular image: $path"
  }
  $acl=[IO.File]::GetAccessControl($path,'Owner,Access')
  Confirm-Owner $acl $path ($name -cne '${WINDOWS_NATIVE_ARTIFACT.artifact}')
  return $acl
}
function Protect-Directory($path,$child){
  $private=New-PrivateSecurity $true
  [void][IO.Directory]::CreateDirectory($path,$private)
  Deny-Reparse $path
  $current=[IO.Directory]::GetAccessControl($path,'Owner,Access')
  Confirm-Owner $current $path $false
  if(!(Test-PrivateSecurity $current $private)){
    foreach($entry in [IO.Directory]::EnumerateFileSystemEntries($path)){
      if($entry -cne $child){Refuse ${ACCESS_EXIT_CODE} "cannot propagate permissions to other entries in $path"}
      [void](Read-Image $entry)
    }
    [IO.Directory]::SetAccessControl($path,$private)
    $current=[IO.Directory]::GetAccessControl($path,'Owner,Access')
    if(!(Test-PrivateSecurity $current $private)){
      Refuse ${ACCESS_EXIT_CODE} "private permissions were not applied to $path"
    }
  }
  $current.GetSecurityDescriptorSddlForm('Owner,Access')
}
Deny-Reparse $digest
$drive=[IO.DriveInfo]::new($root)
if($drive.DriveType -ne 'Fixed' -or @('NTFS','ReFS') -notcontains $drive.DriveFormat){
  Refuse ${FILESYSTEM_EXIT_CODE} "drive $($drive.Name) is $($drive.DriveType) $($drive.DriveFormat)"
}
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($root))
(New-PrivateSecurity $true).GetSecurityDescriptorSddlForm('Owner')
Protect-Directory $root $null
$file=if($name){[IO.Path]::Combine($digest,$name)}
Protect-Directory $digest $file
if($file){
  $current=Read-Image $file
  $private=New-PrivateSecurity $false
  if(!(Test-PrivateSecurity $current $private)){
    [IO.File]::SetAccessControl($file,$private)
    $current=[IO.File]::GetAccessControl($file,'Owner,Access')
  }
  $current.GetSecurityDescriptorSddlForm('Owner,Access')
}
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
  readonly fs: Pick<
    typeof nodeFs,
    | "closeSync"
    | "lstatSync"
    | "openSync"
    | "readFileSync"
    | "renameSync"
    | "rmSync"
    | "writeFileSync"
  >;
}

const productionEnvironment = (): WindowsNativeProjectionEnvironment => ({
  execFileSync: (file, args, options) => execFileSync(file, [...args], options),
  homedir,
  env: process.env,
  fs: nodeFs,
});

const verifyPrivateDescriptor = (
  root: string,
  user: string,
  sddl: string,
  object: "root" | "digest folder" | "image",
): void => {
  const parsed =
    /^O:([A-Z]{2}|S-1-\d+(?:-\d+)+)D:(P)?(?:AI)?((?:\([^()]*\))*)$/u.exec(sddl);
  if (parsed === null)
    throw new WindowsNativeProjectionError(
      "output",
      root,
      `The ${object} security descriptor is not in the expected form.`,
    );
  const [, owner, protectedFlag, aces] = parsed;
  if (owner !== user)
    throw new WindowsNativeProjectionError(
      "owner",
      root,
      `The ${object} is not owned by the current user.`,
    );
  if (protectedFlag !== "P")
    throw new WindowsNativeProjectionError(
      "protection",
      root,
      `The ${object} still inherits access from its parent.`,
    );
  const flags = object === "image" ? "" : "OICI";
  const account = `(A;${flags};FA;;;${user})`;
  const system = `(A;${flags};FA;;;${SYSTEM_TRUSTEE})`;
  if (
    user === SYSTEM_TRUSTEE ||
    (aces !== account + system && aces !== system + account)
  )
    throw new WindowsNativeProjectionError(
      "access",
      root,
      `The ${object} must grant full control only to the current user and SYSTEM.`,
    );
};

const verifyPrivateProjection = (
  root: string,
  output: string,
  hasFile: boolean,
): void => {
  const lines = output.split(/\r?\n/u).filter((line) => line !== "");
  const [userLine, folder, digest, file] = lines;
  const user = /^O:([A-Z]{2}|S-1-\d+(?:-\d+)+)$/u.exec(userLine ?? "")?.[1];
  if (
    lines.length !== (hasFile ? 4 : 3) ||
    user === undefined ||
    folder === undefined ||
    digest === undefined
  )
    throw new WindowsNativeProjectionError(
      "output",
      root,
      "PowerShell did not report the user and all projection security descriptors.",
    );
  verifyPrivateDescriptor(root, user, folder, "root");
  verifyPrivateDescriptor(root, user, digest, "digest folder");
  if (file !== undefined) verifyPrivateDescriptor(root, user, file, "image");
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
    check:
      facts.status === FILESYSTEM_EXIT_CODE
        ? "filesystem"
        : facts.status === OWNER_EXIT_CODE
          ? "owner"
          : facts.status === ACCESS_EXIT_CODE
            ? "access"
            : "powershell",
    reason: stderr === "" ? outcome : `${outcome}: ${stderr}`,
  };
};

const establishPrivateProjection = (
  root: string,
  digest: string,
  path: string,
  environment: WindowsNativeProjectionEnvironment,
): boolean => {
  const systemRoot = environment.env.SystemRoot;
  if (systemRoot === undefined || systemRoot === "")
    throw new WindowsNativeProjectionError(
      "system-root",
      root,
      "SystemRoot is not set, so Windows PowerShell cannot be located.",
    );
  const stat = environment.fs.lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isFile() || stat.nlink !== 1))
    throw new WindowsNativeProjectionError(
      "filesystem",
      root,
      "The projected image must be a regular file with a single link.",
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
        Buffer.from(ESTABLISH_PRIVATE_PROJECTION_SCRIPT, "utf16le").toString(
          "base64",
        ),
      ],
      {
        env: {
          ...environment.env,
          [WINDOWS_NATIVE_PROJECTION_ROOT_VARIABLE]: root,
          [WINDOWS_NATIVE_PROJECTION_DIGEST_VARIABLE]: digest,
          [WINDOWS_NATIVE_PROJECTION_FILE_VARIABLE]: stat ? basename(path) : "",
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
  verifyPrivateProjection(root, output, stat !== undefined);
  return stat !== undefined;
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
  const target = join(root, digest, WINDOWS_NATIVE_ARTIFACT.artifact);
  const verify = (path: string) =>
    establishPrivateProjection(root, digest, path, environment);
  const matches = (): boolean =>
    readExisting(target, environment)?.equals(artifact) === true;
  let failure: unknown;
  let temporary: string | undefined;
  try {
    if (verify(target) && matches()) return target;
    const path = `${target}.${randomUUID()}.tmp`;
    const fd = environment.fs.openSync(path, "wx");
    temporary = path;
    try {
      environment.fs.writeFileSync(fd, artifact);
    } finally {
      environment.fs.closeSync(fd);
    }
    if (!verify(path))
      throw new WindowsNativeProjectionError(
        "readback",
        root,
        "The temporary image disappeared before verification.",
      );
    try {
      environment.fs.renameSync(path, target);
      temporary = undefined;
    } catch (cause: unknown) {
      if (!verify(target) || !matches()) throw cause;
    }
    if (temporary === undefined && !matches())
      throw new WindowsNativeProjectionError(
        "readback",
        root,
        `The projected file ${target} does not match the validated native image.`,
      );
  } catch (cause: unknown) {
    failure = cause;
  }
  try {
    if (temporary !== undefined)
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
