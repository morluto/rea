const HARD_LINK_REFUSAL_CODES = [
  "EPERM",
  "EOPNOTSUPP",
  "ENOTSUP",
  "ENOSYS",
  "EXDEV",
] as const;

export type HardLinkRefusalCode = (typeof HARD_LINK_REFUSAL_CODES)[number];

/** A refused link, not proof that the filesystem lacks hard-link support. */
export const hardLinkRefusalCode = (
  cause: unknown,
): HardLinkRefusalCode | undefined => {
  if (!(cause instanceof Error) || !("code" in cause)) return undefined;
  const reported = String(cause.code);
  return HARD_LINK_REFUSAL_CODES.find((code) => code === reported);
};
