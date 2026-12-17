export interface SourceToken {
  readonly kind: string;
  readonly text: string;
  readonly start: number;
  keyword?: true;
  closesBlock?: true;
  controlHead?: true;
  nonNullAssertion?: true;
  readonly opensSubstitution?: true;
}
export interface SourceComment {
  readonly text: string;
  readonly end: number;
}
export function blankComments(
  source: string,
  comments?: readonly SourceComment[],
): string;
export function tokenize(source: string): {
  tokens: SourceToken[];
  comments: SourceComment[];
};
