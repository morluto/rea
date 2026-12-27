import { GdbSessionManager } from "../gdb/GdbSessionManager.js";
import {
  RIZIN_DEBUG_PLATFORMS,
  RizinDebugSessionManager,
} from "../rizin/RizinDebugSessionManager.js";
import { RizinAnalysisSessionManager } from "../rizin/RizinAnalysisSessionManager.js";

export const createGdbSessionManager = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  options: Omit<
    NonNullable<ConstructorParameters<typeof GdbSessionManager>[0]>,
    "environment"
  > = {},
): GdbSessionManager => new GdbSessionManager({ ...options, environment });

export const createRizinDebugSessionManager = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  options: NonNullable<
    ConstructorParameters<typeof RizinDebugSessionManager>[1]
  > = {},
): RizinDebugSessionManager =>
  new RizinDebugSessionManager(environment, options);

export const createRizinAnalysisSessionManager = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  options: NonNullable<
    ConstructorParameters<typeof RizinAnalysisSessionManager>[1]
  > = {},
): RizinAnalysisSessionManager =>
  new RizinAnalysisSessionManager(environment, options);

export const rizinDebugSessionPlatformSupported = (
  platform: NodeJS.Platform,
): boolean => RIZIN_DEBUG_PLATFORMS.includes(platform);
