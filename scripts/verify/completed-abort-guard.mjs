import {
  callReceiverEnd,
  isMemberAccess,
  opensCallArguments,
  tokenize,
} from "./source-tokens.mjs";

const closingFor = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

/** @param {string} content */
export const completedAbortReclassificationCount = (content) => {
  if (
    !content.includes("&&") ||
    !content.includes("ok") ||
    (!content.includes("aborted") && !content.includes("isAborted"))
  )
    return 0;

  const { tokens } = tokenize(content);
  /** @type {Map<number, number>} */
  const pairs = new Map();
  /** @type {number[]} */
  const opens = [];
  tokens.forEach((token, at) => {
    if (token.kind !== "punct") return;
    if (closingFor.has(token.text)) {
      opens.push(at);
      return;
    }
    const open = opens.at(-1);
    if (open === undefined || closingFor.get(tokens[open].text) !== token.text)
      return;
    opens.pop();
    pairs.set(open, at);
    pairs.set(at, open);
  });

  /** @param {number} at @param {string} text */
  const punct = (at, text) =>
    tokens[at]?.kind === "punct" && tokens[at].text === text;
  /** @param {number} at */
  const negated = (at) =>
    punct(at - 1, "!") && tokens[at - 1].nonNullAssertion !== true;
  /** @param {number} end */
  const beforeAssertions = (end) => {
    while (tokens[end]?.nonNullAssertion === true) end -= 1;
    return end;
  };

  /** @param {number} end */
  const accessStart = (end) => {
    for (;;) {
      end = beforeAssertions(end);
      if (isMemberAccess(tokens[end - 1])) {
        end -= 2;
        continue;
      }
      const open = pairs.get(end);
      if (open === undefined || open > end)
        return tokens[end]?.kind === "id" ? end : undefined;
      const receiver = callReceiverEnd(tokens, open);
      if (receiver === undefined) return open;
      end = receiver;
    }
  };

  /** @param {number} end */
  const completed = (end) => {
    let requiredStart;
    end = beforeAssertions(end);
    while (punct(end, ")")) {
      const open = pairs.get(end);
      if (
        open === undefined ||
        opensCallArguments(tokens, open) ||
        negated(open)
      )
        return false;
      if (requiredStart !== undefined && open !== requiredStart) return false;
      requiredStart = open + 1;
      end = beforeAssertions(end - 1);
    }
    if (
      tokens[end]?.kind !== "id" ||
      tokens[end].text !== "ok" ||
      !isMemberAccess(tokens[end - 1])
    )
      return false;
    const start = accessStart(end);
    return (
      start !== undefined &&
      (requiredStart === undefined || start === requiredStart) &&
      !negated(start)
    );
  };

  /** @param {number} start */
  const aborted = (start) => {
    /** @type {number[]} */
    const closes = [];
    while (punct(start, "(")) {
      const close = pairs.get(start);
      if (close === undefined) return false;
      closes.push(close);
      start += 1;
    }
    if (tokens[start]?.kind !== "id") return false;
    let end = start;
    if (tokens[start].text === "isAborted" && punct(start + 1, "(")) {
      const close = pairs.get(start + 1);
      if (close === undefined) return false;
      end = close;
    } else {
      while (isMemberAccess(tokens[end + 1]) && tokens[end + 2]?.kind === "id")
        end += 2;
      if (
        end === start ||
        tokens[end].text !== "aborted" ||
        !tokens[end - 2].text.endsWith("signal")
      )
        return false;
    }
    for (const close of closes.reverse()) {
      while (tokens[end + 1]?.nonNullAssertion === true) end += 1;
      if (end + 1 !== close) return false;
      end = close;
    }
    return true;
  };

  let count = 0;
  tokens.forEach((_, at) => {
    if (punct(at, "&&") && completed(at - 1) && aborted(at + 1)) count += 1;
  });
  return count;
};
