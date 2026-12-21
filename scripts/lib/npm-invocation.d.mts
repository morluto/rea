export function npmInvocation(
  arguments_: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
): { readonly command: string; readonly arguments: readonly string[] };
