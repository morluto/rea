export const COMPLETE_DETAIL = ["--detail", "complete"] as const;

export const completeArguments = (command: string, path: string): string[] => [
  command,
  ...COMPLETE_DETAIL,
  path,
  "--json",
];

export const completeApplicationAnalysis = (path: string): string[] =>
  completeArguments("analyze-javascript-application", path);
