import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "@babel/parser";
import { gitRepository } from "../ci/git-repository.mjs";
import { COMPLETENESS_ENUM_MARKERS } from "../verify/completeness-enum-guard.mjs";
import { isReasonMarker } from "../verify/reason-marker.mjs";

const require = createRequire(import.meta.url);

const reasonMarkers = [
  ...COMPLETENESS_ENUM_MARKERS,
  "distinct-adapter",
  "generation-cap",
  "not-an-allowance",
  "optional-fact-default",
  "sample-cap",
];

const isSource = (path) =>
  path !== undefined &&
  !path.startsWith("third_party/") &&
  path !== "src/generatedPackageMetadata.ts" &&
  path !== "src/domain/managed/wpfBamlKnownTypes.ts" &&
  /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(path);

function requiredJSDoc(path, text) {
  if (!text.startsWith("/**") || !text.includes("@")) return false;
  const ts = require("typescript6");
  const [owner] = ts.createSourceFile(
    "annotation.js",
    text + "\nfunction subject() {}",
    ts.ScriptTarget.Latest,
    true,
  ).statements;
  const [doc] = ts.getJSDocCommentsAndTags(owner);
  if (!doc || !ts.isJSDoc(doc) || doc.comment || !doc.tags?.length)
    return false;
  const javascript = /\.[cm]?jsx?$/u.test(path);
  const hasProse = (node) => {
    if (ts.isJSDocTag(node)) {
      if (node.comment) return true;
      const tag = node.tagName.text;
      if (tag === "public" || tag === "internal") return false;
      if (!javascript) return true;
      if (ts.isJSDocTemplateTag(node)) return !node.typeParameters.length;
      if (ts.isJSDocImportTag(node)) return !node.moduleSpecifier;
      if (ts.isJSDocImplementsTag(node) || ts.isJSDocAugmentsTag(node))
        return !node.class;
      if (
        ts.isJSDocPrivateTag(node) ||
        ts.isJSDocProtectedTag(node) ||
        ts.isJSDocReadonlyTag(node) ||
        ts.isJSDocOverrideTag(node) ||
        ts.isJSDocClassTag(node)
      )
        return false;
      if (!node.typeExpression) return true;
    }
    return ts.forEachChild(node, hasProse);
  };
  return !hasProse(doc);
}

const required = (path, text) => {
  if (text === "/** @alias */") return true;
  if (path.endsWith(".test.ts") && text === "// @module-tag long-running")
    return true;
  if (
    /^(?:\/[/*]+!?|[ \t]*\*)\s*(?:SPDX-License-Identifier:|@license\b|Copyright (?:\(c\) |© )?\d{4})/imu.test(
      text,
    )
  )
    return true;
  if (text.startsWith("//")) {
    return (
      reasonMarkers.some((marker) => isReasonMarker(text, marker)) ||
      /^\/\/\s*(?:@ts-expect-error|oxlint-disable(?:-next-line|-line)?|oxlint-enable)\s+\S/u.test(
        text,
      ) ||
      /^\/\/\/\s*<reference\s+(?:types|lib|path)=/u.test(text)
    );
  }
  return requiredJSDoc(path, text);
};

function prose(path, source) {
  source = source.replace(/\r\n?/gu, "\n");
  const { comments } = parse(source, {
    sourceFilename: path,
    sourceType: "unambiguous",
    attachComment: false,
    plugins: [
      ...(path.endsWith("x") ? ["jsx"] : []),
      ...(/\.([cm]?ts|tsx)$/u.test(path)
        ? [["typescript", { dts: /\.d\.[cm]?ts$/u.test(path) }]]
        : []),
    ],
  });
  const result = [];
  for (const { start, end, loc } of comments) {
    const text = source.slice(start, end);
    if (required(path, text)) continue;
    const before = source.slice(start - loc.start.column, start);
    const newline = source.indexOf("\n", end);
    const after = source.slice(end, newline < 0 ? undefined : newline);
    const kind = before.trim() || after.trim() ? "inline" : "standalone";
    result.push({
      key: kind + text,
      kind,
      line: loc.start.line,
      column: loc.start.column + 1,
    });
  }
  return result;
}

const args = process.argv.slice(2);
const repo = gitRepository();
if (args[0] === "--audit") {
  for (const path of repo.listFiles("HEAD", args.slice(1)).filter(isSource)) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    for (const { kind, line, column } of prose(
      path,
      readFileSync(path, "utf8"),
    ))
      console.log(`${path}:${line}:${column}: ${kind}`);
  }
} else {
  const staged = args[0] === "--staged";
  if (staged) args.shift();
  if (args.length > 1 || args[0]?.startsWith("-"))
    throw new Error(
      "Usage: npm run lint:comments -- [--staged] [base] | --audit [path...]",
    );
  const base = args[0] ?? "HEAD";
  const changes = [...repo.changedSources(base, staged)].filter(([path]) =>
    isSource(path),
  );
  const previous = repo.readFiles(
    base,
    changes.map(([, path]) => path).filter(isSource),
  );
  const index = staged
    ? repo.readIndex(changes.map(([path]) => path))
    : undefined;
  for (const [path, oldPath] of changes) {
    if (!staged && !lstatSync(path).isFile()) continue;
    const source = staged ? index.get(path) : readFileSync(path, "utf8");
    const remaining = new Map();
    if (previous.has(oldPath)) {
      for (const { key } of prose(oldPath, previous.get(oldPath)))
        remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    for (const { key, kind, line, column } of prose(path, source)) {
      const count = remaining.get(key) ?? 0;
      if (count > 0) {
        remaining.set(key, count - 1);
        continue;
      }
      console.error(
        `${path}:${line}:${column}: new ${kind} comment. Express the rule in code or a test (AGENTS.md).`,
      );
      process.exitCode = 1;
    }
  }
}
