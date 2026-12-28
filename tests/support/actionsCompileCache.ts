import { isAbsolute } from "node:path";

const allowsCompileCache = (environment: NodeJS.ProcessEnv): boolean =>
  environment.NODE_V8_COVERAGE === undefined &&
  environment.NODE_DISABLE_COMPILE_CACHE !== "1";

export const actionsCompileCache = (
  worker: NodeJS.ProcessEnv,
  child?: NodeJS.ProcessEnv,
): string | undefined => {
  const cache = worker.NODE_COMPILE_CACHE;
  if (
    worker.GITHUB_ACTIONS === "true" &&
    cache !== undefined &&
    isAbsolute(cache) &&
    allowsCompileCache(worker) &&
    (child === undefined || allowsCompileCache(child))
  )
    return cache;
  return undefined;
};
