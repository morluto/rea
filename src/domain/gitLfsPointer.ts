const GIT_LFS_POINTER_MAX_BYTES = 1023;
const GIT_LFS_V1_HEADER = "version https://git-lfs.github.com/spec/v1";
const MAX_GIT_LFS_OBJECT_BYTES = 9223372036854775807n;

/** Recognize a complete, canonical v1 pointer without extensions or network access. */
export const recognizeGitLfsPointer = (
  prefix: Uint8Array,
  fileSize: number,
): { readonly oid: string; readonly bytes: string } | undefined => {
  if (fileSize !== prefix.length || fileSize > GIT_LFS_POINTER_MAX_BYTES)
    return undefined;
  const [version, oidLine, sizeLine, empty, ...extra] = Buffer.from(prefix)
    .toString("latin1")
    .split("\n");
  if (version !== GIT_LFS_V1_HEADER || empty !== "" || extra.length !== 0)
    return undefined;
  const oid = /^oid (sha256:[a-f0-9]{64})$/u.exec(oidLine ?? "")?.[1];
  const bytes = /^size ([1-9][0-9]{0,18})$/u.exec(sizeLine ?? "")?.[1];
  if (
    oid === undefined ||
    bytes === undefined ||
    BigInt(bytes) > MAX_GIT_LFS_OBJECT_BYTES
  )
    return undefined;
  return { oid, bytes };
};
