import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const blankLines = (text, at) => {
  let count = 0;
  while (text[at] === "\n" || text.startsWith("\r\n", at)) {
    at += text[at] === "\n" ? 1 : 2;
    count++;
  }
  return count;
};

function removesProse(before, after) {
  if (after.length >= before.length || before.includes("\uFFFD")) return false;
  const { parse } = require("@babel/parser");
  let comments;
  try {
    ({ comments } = parse(before, {
      sourceType: "unambiguous",
      attachComment: false,
      plugins: ["typescript"],
    }));
  } catch {
    return false;
  }
  let cursor = 0;
  let offset = 0;
  for (const { start, end, value } of comments) {
    if (
      /[@#]|^\s*[!/]|\b(?:copyright|spdx|licen[cs]e|oxlint|eslint|prettier|oxfmt|istanbul|c8|v8|fallthrough)\b|^\s*[\w-]+:/iu.test(
        value,
      )
    )
      continue;
    const line = before.lastIndexOf("\n", start - 1) + 1;
    const newline = before.indexOf("\n", end);
    const next = newline < 0 ? before.length : newline + 1;
    if (before.slice(line, start).trim() || before.slice(end, next).trim())
      continue;
    if (!after.startsWith(before.slice(cursor, line), offset)) return false;
    offset += line - cursor;
    cursor = next;
    if (after.startsWith(before.slice(line, next), offset)) {
      offset += next - line;
    } else {
      const removed = blankLines(before, cursor) - blankLines(after, offset);
      if (removed < 0) return false;
      for (let i = 0; i < removed; i++)
        cursor += before[cursor] === "\n" ? 1 : 2;
    }
  }
  return before.slice(cursor) === after.slice(offset);
}

export function verifiedCommentRemovals(repository, base, merge, paths) {
  if (
    !paths.length ||
    !paths.every(
      (path) =>
        /^(src|tests)\/.+\.ts$/u.test(path) &&
        !path.endsWith(".d.ts") &&
        path !== "src/generatedPackageMetadata.ts" &&
        path !== "src/domain/managed/wpfBamlKnownTypes.ts",
    )
  )
    return false;
  const changed = repository.changedFiles(base, merge);
  if (
    changed.length !== paths.length ||
    changed.some((path, i) => path !== paths[i])
  )
    return false;
  const previous = repository.readFiles(base, paths);
  const candidate = repository.readFiles(merge, paths);
  return paths.every((path) =>
    removesProse(previous.get(path), candidate.get(path)),
  );
}
