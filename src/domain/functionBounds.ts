export interface FunctionBoundsSelection {
  readonly path: string;
  readonly only: boolean;
}

export interface TargetFunctionBounds extends FunctionBoundsSelection {
  readonly sha256: string;
  readonly bytes: number;
}

export const FUNCTION_BOUNDS_ONLY_REQUIRES_PATH =
  "function_bounds_only requires function_bounds_path.";

export const sameFunctionBounds = (
  left: TargetFunctionBounds | undefined,
  right: TargetFunctionBounds | undefined,
): boolean =>
  left?.path === right?.path &&
  left?.sha256 === right?.sha256 &&
  left?.only === right?.only;
