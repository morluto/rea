export const supabaseSdkEndpointUrl = (
  path: string,
  baseUrl: string | null | undefined,
): string => {
  if (baseUrl == null) return path;
  const service = /^\/(rest|storage|functions)\/v1(?=\/|$)/u.exec(path);
  if (service === null) return path;
  return (
    new URL(service[0]!.slice(1), baseUrl).href + path.slice(service[0]!.length)
  );
};
