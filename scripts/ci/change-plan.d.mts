import type { TestSelectionPlan } from "./test-selection.d.mts";

export interface ChangePlanRequest {
  readonly event: string | undefined;
  readonly full: boolean;
  readonly skipFull: boolean;
  readonly pushWarmOnly?: boolean | undefined;
  readonly scheduleFast?: boolean | undefined;
  readonly base: string | undefined;
  readonly head: string | undefined;
  readonly commentMerge?: string | undefined;
  readonly workflowMerge?: string | undefined;
  readonly baselineReason?: string | undefined;
}

export interface ChangePlanRepository {
  readonly mergeBase: (base: string, head: string) => string;
  readonly isAncestor: (ancestor: string, head: string) => boolean;
  readonly changedFiles: (base: string, head: string) => readonly string[];
  readonly readFile: (revision: string, path: string) => string;
  readonly fileSnapshot?: (revision: string) => {
    readonly files: readonly string[];
    readonly read: (paths: readonly string[]) => ReadonlyMap<string, string>;
  };
  readonly listFiles: (
    revision: string,
    paths: readonly string[],
  ) => readonly string[];
  readonly readFiles: (
    revision: string,
    paths: readonly string[],
  ) => ReadonlyMap<string, string>;
}

export type ChangePlan = Readonly<Record<string, unknown>> & {
  readonly tier: "full" | "fast" | "reused" | "warm";
  readonly matrix: {
    readonly include: readonly {
      readonly os: string;
      readonly platform: string;
      readonly architecture: string;
    }[];
  };
  readonly files: readonly string[];
  readonly reasons: readonly string[];
  readonly testSelection: TestSelectionPlan;
  readonly advertisedSchemaChecks: boolean;
  readonly appleTestFiles: readonly string[];
  readonly selectApplePackagedTests: boolean;
  readonly appleSuites: readonly ("tests" | "formats" | "selected")[];
  readonly windowsTestFiles: readonly string[];
  readonly windowsSuites: readonly (
    | "capabilities"
    | "package"
    | "portable"
    | "typecheck"
  )[];
  readonly testShards: readonly string[];
  readonly typedLintFiles: readonly string[] | null;
};

export function planChanges(
  request: ChangePlanRequest,
  repository: ChangePlanRepository,
): ChangePlan;
