/** Resolve the service root without re-encoding symbolic endpoint suffixes. */
export const supabaseSdkEndpointUrl = (
  path: string,
  baseUrl: string | null | undefined,
): string => {
  // An origin alone cannot establish whether an older client used a path prefix.
  if (baseUrl == null) return path;
  const service = /^\/(rest|storage|functions)\/v1(?=\/|$)/u.exec(path);
  if (service === null) return path;
  return (
    new URL(service[0]!.slice(1), baseUrl).href + path.slice(service[0]!.length)
  );
};
