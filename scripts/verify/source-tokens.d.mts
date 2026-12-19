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
export function quotedSourceText(
  source: string,
  token: SourceToken,
): string | undefined;
export function isMemberAccess(token: SourceToken | undefined): boolean;
export function callReceiverEnd(
  tokens: readonly SourceToken[],
  open: number,
): number | undefined;
export function opensCallArguments(
  tokens: readonly SourceToken[],
  open: number,
): boolean;
export function afterTypeArguments(
  tokens: readonly SourceToken[],
  start: number,
): number;
export function callOpenAfterTypeArguments(
  tokens: readonly SourceToken[],
  start: number,
): number | undefined;
export function blankComments(
  source: string,
  comments?: readonly SourceComment[],
): string;
export function tokenize(source: string): {
  tokens: SourceToken[];
  comments: SourceComment[];
};
