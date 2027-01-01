const identifier = /[\p{ID_Start}$_#][\p{ID_Continue}$‌‍]*/uy;
const number =
  /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/uy;
const singlePunctuation = "{}()[];,:~@";
const punctuator =
  /\?\?=|\?\?|\?\.(?!\d)|\.\.\.|=>|[!=]==?|[<>]=?|&&=?|\|\|=?|\*\*=?|[-+*%&|^/]=|\+\+|--|[.<>+\-*/%&|^!?=]/uy;

const expressionKeywords = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const controlKeywords = new Set(["if", "while", "for", "with"]);

const regexAllowedAfter = (token) =>
  token === undefined ||
  token.opensSubstitution === true ||
  token.keyword === true ||
  token.closesBlock === true ||
  (token.kind === "punct" && token.controlHead === true) ||
  (token.kind === "punct" &&
    token.nonNullAssertion !== true &&
    !/^(?:[)\]}]|\+\+|--)$/u.test(token.text));

const beforeTypeArguments = (tokens, end) => {
  let index = end;
  if (tokens[index]?.kind === "punct" && tokens[index].text === ">") {
    let depth = 0;
    for (; index >= 0; index -= 1) {
      const token = tokens[index];
      if (token.kind !== "punct") continue;
      if (token.text === ">") depth += 1;
      else if (token.text === "<") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) return undefined;
    index -= 1;
  }
  return index;
};

const typeReferenceStart = (tokens, end) => {
  let index = beforeTypeArguments(tokens, end);
  if (index === undefined || tokens[index]?.kind !== "id") return undefined;
  while (
    tokens[index - 1]?.kind === "punct" &&
    tokens[index - 1].text === "." &&
    tokens[index - 2]?.kind === "id"
  )
    index -= 2;
  return index;
};

const closesDeclarationHeritage = (tokens, end) => {
  let index = typeReferenceStart(tokens, end);
  for (;;) {
    if (index === undefined) return false;
    const previous = tokens[index - 1];
    if (
      previous?.kind === "id" &&
      (previous.text === "class" || previous.text === "interface")
    )
      return true;
    if (!(
      (previous?.kind === "id" &&
        (previous.text === "extends" || previous.text === "implements")) ||
      (previous?.kind === "punct" && previous.text === ",")
    ))
      return false;
    index = typeReferenceStart(tokens, index - 2);
  }
};

const opensBlock = (previous, tokens) =>
  previous === undefined ||
  (previous.kind === "punct" && /^(?:[);{}]|=>)$/u.test(previous.text)) ||
  (previous.kind === "punct" &&
    previous.text === ">" &&
    closesDeclarationHeritage(tokens, tokens.length - 1)) ||
  (previous.kind === "id" &&
    (previous.keyword !== true ||
      previous.text === "do" ||
      previous.text === "else"));

const templateEnd = (source, at, braces) => {
  while (at < source.length) {
    if (source[at] === "\\") at += 2;
    else if (source[at] === "`") return { end: at + 1, opens: false };
    else if (source[at] === "$" && source[at + 1] === "{") {
      braces.push("template");
      return { end: at + 2, opens: true };
    } else at += 1;
  }
  return { end: at, opens: false };
};

const quotedEnd = (source, at) => {
  const quote = source[at];
  at += 1;
  while (at < source.length && source[at] !== quote && source[at] !== "\n")
    at += source[at] === "\\" ? 2 : 1;
  return at + 1;
};

export const quotedSourceText = (source, token) => {
  const quote = source[token.start];
  if (token.kind !== "string" || (quote !== '"' && quote !== "'"))
    return undefined;
  const end = quotedEnd(source, token.start);
  return source[end - 1] === quote
    ? source.slice(token.start + 1, end - 1)
    : undefined;
};

const regexEnd = (source, at) => {
  at += 1;
  let inClass = false;
  while (at < source.length && source[at] !== "\n") {
    const char = source[at];
    if (char === "\\") at += 1;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) break;
    at += 1;
  }
  identifier.lastIndex = at + 1;
  return identifier.test(source) ? identifier.lastIndex : at + 1;
};

const commentEnd = (source, at) => {
  if (source[at] !== "/") return undefined;
  if (source[at + 1] === "/") {
    const end = source.indexOf("\n", at);
    return end === -1 ? source.length : end;
  }
  if (source[at + 1] !== "*") return undefined;
  const end = source.indexOf("*/", at + 2);
  return end === -1 ? source.length : end + 2;
};

export const callReceiverEnd = (tokens, open) => {
  const end = beforeTypeArguments(tokens, open - 1);
  if (end === undefined) return undefined;
  const previous = tokens[end];
  if (previous?.kind === "punct" && previous.text === "?.") return end - 1;
  return regexAllowedAfter(previous) ? undefined : end;
};

export const opensCallArguments = (tokens, open) =>
  callReceiverEnd(tokens, open) !== undefined;

export const isMemberAccess = (token) =>
  token?.kind === "punct" && (token.text === "." || token.text === "?.");

/**
 * @param {readonly import("./source-tokens.d.mts").SourceToken[]} tokens
 * @param {number} start
 */
export const afterTypeArguments = (tokens, start) => {
  let at = start;
  if (tokens[at]?.kind === "punct" && tokens[at].text === "<") {
    let depth = 1;
    at += 1;
    while (at < tokens.length && depth > 0) {
      const token = tokens[at];
      if (token.kind === "punct") {
        if (token.text === "<") depth += 1;
        if (token.text === ">") depth -= 1;
      }
      at += 1;
    }
  }
  return at;
};

/**
 * @param {readonly import("./source-tokens.d.mts").SourceToken[]} tokens
 * @param {number} start
 */
export const callOpenAfterTypeArguments = (tokens, start) => {
  const at = afterTypeArguments(tokens, start);
  return tokens[at]?.kind === "punct" && tokens[at].text === "("
    ? at
    : undefined;
};

const whitespace = /\s+/uy;
const isWhitespace = (char) =>
  char === " " ||
  char === "\n" ||
  char === "\t" ||
  ((char < " " || char > "~") && /\s/u.test(char));

const matchingToken = (source, at, pattern, kind) => {
  pattern.lastIndex = at;
  if (pattern.test(source))
    return { kind, text: source.slice(at, pattern.lastIndex), start: at };
};

const wordToken = (source, at) => {
  const char = source[at];
  if (singlePunctuation.includes(char))
    return { kind: "punct", text: char, start: at };
  return (
    (char === "." || (char >= "0" && char <= "9")
      ? matchingToken(source, at, number, "number")
      : matchingToken(source, at, identifier, "id")) ??
    matchingToken(source, at, punctuator, "punct")
  );
};

const controlHead = (tokens) => {
  const previous = tokens.at(-1);
  if (previous?.kind !== "id") return false;
  if (controlKeywords.has(previous.text)) return !isMemberAccess(tokens.at(-2));
  return (
    previous.text === "await" &&
    tokens.at(-2)?.kind === "id" &&
    tokens.at(-2)?.text === "for" &&
    !isMemberAccess(tokens.at(-3))
  );
};

const isExpressionBeforeFunction = (token, prior) =>
  token?.opensSubstitution === true ||
  (token?.kind === "punct" && !/^[;{})\]]$/u.test(token.text)) ||
  (token?.keyword === true && !/^(?:default|do|else)$/u.test(token.text)) ||
  (token?.kind === "id" && token.text === "extends" && !isMemberAccess(prior));

const hasLineBreak = (source, left, right) =>
  /[\n\r\u2028\u2029]/u.test(
    source.slice(left.start + left.text.length, right.start),
  );

const startsFunctionExpression = (source, token, tokens) => {
  let before = tokens.length - 1;
  const preceding = tokens[before];
  if (
    preceding?.kind === "id" &&
    preceding.text === "async" &&
    !isMemberAccess(tokens[before - 1]) &&
    !hasLineBreak(source, preceding, token)
  )
    before -= 1;
  const context = tokens[before];
  return (
    isExpressionBeforeFunction(context, tokens[before - 1]) &&
    (!/^(?:return|yield)$/u.test(context.text) ||
      !hasLineBreak(source, context, token))
  );
};

const markFunctionParameters = (token, state) => {
  const pending = state.functionParameters;
  if (pending === undefined) return false;
  if (token.text === "<") {
    pending.typeDepth += 1;
    pending.prefix = "typed";
    return false;
  }
  if (pending.typeDepth > 0) {
    if (token.text === ">") pending.typeDepth -= 1;
    return false;
  }
  if (token.text === "*" && pending.prefix === "function") {
    pending.prefix = "generator";
    return false;
  }
  if (token.kind === "id" && /^(?:function|generator)$/u.test(pending.prefix)) {
    pending.prefix = "name";
    return false;
  }
  state.functionParameters = undefined;
  return token.text === "(";
};

const endsType = (token, previous) => {
  if (token.kind === "id") {
    if (isMemberAccess(previous)) return true;
    if (token.text === "is" && previous?.kind === "id") return false;
    return !/^(?:extends|infer|keyof|readonly|typeof)$/u.test(token.text);
  }
  return (
    token.kind === "number" ||
    token.kind === "string" ||
    token.kind === "substitution-end" ||
    (token.kind === "punct" && /^[)\]}>]$/u.test(token.text))
  );
};

const markFunctionReturn = (token, tokens, state) => {
  const previous = tokens.at(-1);
  const { parens, braces } = state;
  if (token.text === ":" && previous?.functionExpressionHead === true)
    state.functionReturn = {
      parens: parens.length,
      braces: braces.length,
      typeDepth: 0,
    };
  const pending = state.functionReturn;
  if (
    pending === undefined ||
    pending.parens !== parens.length ||
    pending.braces !== braces.length
  )
    return false;
  if (token.text === "<" || token.text === "[") pending.typeDepth += 1;
  else if (pending.typeDepth > 0 && (token.text === "]" || token.text === ">"))
    pending.typeDepth -= 1;
  if (pending.typeDepth !== 0) return false;
  if (token.text === "{" && endsType(previous, tokens.at(-2))) {
    state.functionReturn = undefined;
    return true;
  }
  if (/^[;,)=}]$/u.test(token.text)) state.functionReturn = undefined;
  return false;
};

const markToken = (source, token, tokens, state) => {
  const { parens, braces } = state;
  const previous = tokens.at(-1);
  const functionParameterOpen = markFunctionParameters(token, state);
  const typedFunctionBody = markFunctionReturn(token, tokens, state);
  if (
    token.kind === "id" &&
    token.text === "function" &&
    !isMemberAccess(previous) &&
    startsFunctionExpression(source, token, tokens)
  ) {
    state.functionParameters = { prefix: "function", typeDepth: 0 };
  }
  if (token.text === "(") {
    parens.push(
      controlHead(tokens)
        ? "control"
        : functionParameterOpen
          ? "function-expression"
          : "group",
    );
  } else if (token.text === ")") {
    const head = parens.pop();
    if (head === "control") token.controlHead = true;
    if (head === "function-expression") token.functionExpressionHead = true;
  } else if (
    token.kind === "id" &&
    expressionKeywords.has(token.text) &&
    !isMemberAccess(previous)
  )
    token.keyword = true;
  else if (token.text === "!" && !regexAllowedAfter(previous))
    token.nonNullAssertion = true;
  if (token.text === "{") {
    braces.push(
      previous?.functionExpressionHead === true || typedFunctionBody
        ? "expression-block"
        : opensBlock(previous, tokens)
          ? "block"
          : "object",
    );
  } else if (token.text === "}" && braces.pop() === "block")
    token.closesBlock = true;
};

const scan = (source, keepTokens) => {
  /** @type {import("./source-tokens.d.mts").SourceToken[]} */
  const tokens = [];
  const parens = [];
  /** @type {{ text: string, end: number }[]} */
  const comments = [];
  const braces = [];
  const state = {
    parens,
    braces,
    functionParameters: undefined,
    functionReturn: undefined,
  };
  const end = keepTokens
    ? source.length
    : Math.max(source.lastIndexOf("//"), source.lastIndexOf("/*")) + 1;
  let at = 0;
  while (at < end) {
    const char = source[at];
    const start = at;
    const comment = commentEnd(source, at);
    if (isWhitespace(char)) {
      at += 1;
      if (at < end && isWhitespace(source[at])) {
        whitespace.lastIndex = at;
        whitespace.test(source);
        at = whitespace.lastIndex;
      }
    } else if (comment !== undefined) {
      at = comment;
      comments.push({ text: source.slice(start, at), end: at });
    } else if (char === "'" || char === '"') {
      at = quotedEnd(source, at);
      tokens.push({ kind: "string", text: "", start });
    } else if (char === "`" || (char === "}" && braces.at(-1) === "template")) {
      if (char === "}") braces.pop();
      const text = templateEnd(source, at + 1, braces);
      at = text.end;
      tokens.push({
        kind: char === "}" ? "substitution-end" : "string",
        text: "",
        start,
        ...(text.opens ? { opensSubstitution: true } : {}),
      });
    } else if (char === "/" && regexAllowedAfter(tokens.at(-1))) {
      at = regexEnd(source, at);
      tokens.push({ kind: "regex", text: "", start });
    } else {
      const token = wordToken(source, at);
      if (token === undefined) {
        at += 1;
        continue;
      }
      at = start + token.text.length;
      markToken(source, token, tokens, state);
      tokens.push(token);
      if (!keepTokens && tokens.length > 64) tokens.splice(0, 62);
    }
  }
  return { tokens, comments };
};

export const tokenize = (source) => scan(source, true);

/**
 * The source with every comment replaced by spaces, keeping newlines, so
 * offsets and line numbers still match the source. Strings, templates and
 * regular expressions are kept, so `/*` or `//` inside them is not a comment.
 * @param {string} source
 * @param {readonly { text: string, end: number }[]} [comments] the source's
 *   comments, when the caller has already tokenized it
 */
export const blankComments = (
  source,
  comments = source.includes("//") || source.includes("/*")
    ? scan(source, false).comments
    : [],
) => {
  if (comments.length === 0) return source;
  const parts = [];
  let last = 0;
  for (const { text, end } of comments) {
    parts.push(source.slice(last, end - text.length));
    parts.push(text.replace(/[^\n]+/gu, (run) => " ".repeat(run.length)));
    last = end;
  }
  parts.push(source.slice(last));
  return parts.join("");
};
