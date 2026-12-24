import { isReasonMarker } from "./reason-marker.mjs";
import { tokenize } from "./source-tokens.mjs";

const comparisonOrCountFile =
  /\/[^/]*(?:compar|diff|delta|reconcil|coverage|summar|count|match)[^/]*\.ts$/iu;

/** @param {string} path */
export const isComparisonOrCountFile = (path) =>
  comparisonOrCountFile.test(path);

const kind = (token) => (token?.kind === "punct" ? token.text : undefined);

const skipNonNullAssertions = (tokens, end) => {
  while (tokens[end]?.nonNullAssertion === true) end -= 1;
  return end;
};

const isPropertyRead = (tokens, end) => {
  const property = skipNonNullAssertions(tokens, end);
  return (
    tokens[property]?.kind === "id" &&
    (kind(tokens[property - 1]) === "." || kind(tokens[property - 1]) === "?.")
  );
};

const closers = { ")": "(", "]": "[", "}": "{" };

const matchingOpen = (tokens, close) => {
  let depth = 0;
  for (let at = close; at >= 0; at -= 1) {
    const text = kind(tokens[at]);
    if (text !== undefined && text in closers) depth += 1;
    else if (text === "(" || text === "[" || text === "{") {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return undefined;
};

const endsOperand = (token) =>
  (token?.kind === "id" && token.keyword !== true) ||
  token?.nonNullAssertion === true ||
  kind(token) === ")" ||
  kind(token) === "]";

const operandStart = (tokens, end) => {
  let at = end;
  for (;;) {
    at = skipNonNullAssertions(tokens, at);
    const text = kind(tokens[at]);
    if (text === ")" || text === "]") {
      const open = matchingOpen(tokens, at);
      if (open === undefined) return at;
      at = open;
    }
    const previous = tokens[at - 1];
    if ((kind(previous) === "." || kind(previous) === "?.") && at >= 2) at -= 2;
    else if (
      (kind(tokens[at]) === "(" || kind(tokens[at]) === "[") &&
      endsOperand(previous)
    )
      at -= 1;
    else return at;
  }
};

const chainStart = (tokens, end) => {
  let at = operandStart(tokens, end);
  while (kind(tokens[at - 1]) === "??" && at >= 2)
    at = operandStart(tokens, at - 2);
  return at;
};

const isObservedDefault = (tokens, at) => {
  const token = tokens[at];
  if (token?.kind === "number" && token.text === "0") return at;
  if (token?.kind === "id" && token.text === "false") return at;
  if (kind(token) === "[" && kind(tokens[at + 1]) === "]") return at + 1;
  return undefined;
};

const endsDefault = new Set([")", "]", "}", ",", ";", ":", "?", "??"]);

const isWholeDefault = (tokens, last, lineOf) => {
  const next = tokens[last + 1];
  if (
    next === undefined ||
    next.kind === "substitution-end" ||
    endsDefault.has(kind(next))
  )
    return true;
  return (
    next.kind !== "punct" &&
    !["as", "satisfies", "in", "instanceof"].includes(next.text) &&
    lineOf(next.start) > lineOf(tokens[last].start)
  );
};

/** @param {string} source unstripped source, comments included */
export const optionalFactDefaultCount = (source) => {
  if (!source.includes("??")) return 0;
  const { tokens, comments } = tokenize(source);
  const lineStarts = [0];
  for (
    let at = source.indexOf("\n");
    at !== -1;
    at = source.indexOf("\n", at + 1)
  )
    lineStarts.push(at + 1);
  const lineOf = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const exempt = new Set(
    comments
      .filter(({ text }) => isReasonMarker(text, "optional-fact-default"))
      .map(({ end }) => lineOf(end - 1)),
  );
  let count = 0;
  tokens.forEach((token, at) => {
    if (kind(token) !== "??" || !isPropertyRead(tokens, at - 1)) return;
    const last = isObservedDefault(tokens, at + 1);
    if (last === undefined) return;
    if (!isWholeDefault(tokens, last, lineOf)) return;
    const start = lineOf(tokens[chainStart(tokens, at - 1)].start);
    const end = lineOf(tokens[last].start);
    if ([start - 1, start, end].some((line) => exempt.has(line))) return;
    count += 1;
  });
  return count;
};
