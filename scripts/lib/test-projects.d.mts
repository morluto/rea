export interface TestProjectDefinition {
  readonly name: string;
  readonly group: "source" | "built";
  readonly isolate?: boolean;
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
}

export const SOURCE_TEST_PROJECTS: readonly TestProjectDefinition[];
export const BUILT_TEST_PROJECTS: readonly TestProjectDefinition[];
export const LINUX_X64_BUILT_TEST_FILES: readonly string[];
export function relativeTestPath(root: string, name: string): string;
export function projectForTest(testPath: string): TestProjectDefinition;
