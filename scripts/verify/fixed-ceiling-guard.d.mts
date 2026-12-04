export function fixedCeilingFacts(
  content: string,
  path: string,
): {
  readonly declarations: Map<string, number>;
  readonly authoredOnlyRefusals: number;
};
