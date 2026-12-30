import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname } from "node:path";
import { fixtureComments } from "./fixture-comments.mjs";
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

const languages = new Map(
  [
    ["javascript", "js jsx mjs cjs ts tsx mts cts"],
    ["html", "html htm"],
    ["yaml", "yaml yml"],
    ["toml", "toml"],
    ["python", "py pyi"],
    ["ruby", "rb"],
    ["shellscript", "sh bash"],
    ["powershell", "ps1"],
    ["bat", "cmd bat"],
    ["css", "css"],
    ["xml", "csproj"],
    ["smali", "smali"],
    ["wat", "wat"],
    ["assembly", "s"],
    ["c", "c S ld"],
    ["go", "go"],
    ["solidity", "sol"],
    ["cpp", "h cc cpp cxx hh hpp hxx"],
    ["objective-c", "m mm"],
    ["csharp", "cs"],
    ["java", "java"],
    ["swift", "swift"],
  ].flatMap(([language, extensions]) =>
    extensions.split(" ").map((extension) => ["." + extension, language]),
  ),
);

const languageFor = (path) => {
  if (/(?:^|\/)(?:GNUmakefile|[Mm]akefile)$/u.test(path)) return "make";
  if (/(?:^|\/)proguard(?:-rules)?\.(?:cfg|pro)$/u.test(path))
    return "proguard";
  if (/^\.husky\/[a-z-]+$/u.test(path)) return "shellscript";
  if (path.endsWith(".html.tmpl")) return "html";
  return languages.get(extname(path));
};

const isSource = (path) =>
  path !== undefined &&
  !path.startsWith("third_party/") &&
  path !== "src/generatedPackageMetadata.ts" &&
  path !== "src/domain/managed/wpfBamlKnownTypes.ts" &&
  languageFor(path) !== undefined;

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
  const javascript = /\.[cm]?jsx?$/u.test(path) || languageFor(path) === "html";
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

function rubyMagicComment(text, before, line, inHeader) {
  if (!text.startsWith("#")) return false;
  const body = text.slice(1).trim();
  const modeline = body.startsWith("-*-") && body.endsWith("-*-");
  const directives = modeline
    ? body.slice(3, -3).trim().replace(/;$/u, "").split(";")
    : [body];
  return directives.every((part) => {
    const directive = part.trim();
    if (modeline && /^(?:mode:\s*)?ruby$/iu.test(directive)) return true;
    if (
      inHeader &&
      line <= 2 &&
      /^(?:en)?coding[:=]\s*[-\w.]+$/iu.test(directive)
    )
      return true;
    const match = /^([\w-]+):\s*("?)(\w+)\2$/u.exec(directive);
    if (!match) return false;
    const name = match[1].toLowerCase().replaceAll("-", "_");
    const value = match[3].toLowerCase();
    if (name === "shareable_constant_value")
      return (
        !before.trim() &&
        /^(?:none|literal|experimental_copy|experimental_everything)$/u.test(
          value,
        )
      );
    return (
      (name === "warn_indent" ||
        (inHeader && name === "frozen_string_literal")) &&
      (value === "true" || value === "false")
    );
  });
}

function requiredHeader(path, text, before, line) {
  if (line !== 1 || before) return false;
  return (
    text.startsWith("#!") ||
    (path === "bridge/ghidra/ReaGhidraBridge.java" &&
      text === "// @category REA") ||
    (/^tests\/conformance\/ghidra\/Rea\w+Probe\.java$/u.test(path) &&
      text === "//@category REA Verification")
  );
}

function required(path, language, text, { before, line, inHeader }) {
  if (
    /^(?:<!--|<?#|\/[/*]+!?|[ \t]*\*|@?rem\b|::|;;?|\(;)\s*(?:SPDX-License-Identifier:|@license\b|Copyright (?:\(c\) |© )?\d{4})/imu.test(
      text,
    )
  )
    return true;
  if (language === "wat") return /^\(;\d+;\)$/u.test(text);
  if (language === "html")
    return (
      text === "<!-- prettier-ignore -->" ||
      /^<!-- website:(?:theme|sharing|languages|header|footer|contributors):(?:start|end) -->$/u.test(
        text,
      )
    );
  if (language === "yaml")
    return (
      (/^\s*(?:-\s+)?uses:\s+\S+@[0-9a-f]{40}\s+$/iu.test(before) &&
        /^#\s*v\d+(?:\.\d+){0,2}\s*$/u.test(text)) ||
      /^#\s*(?:yaml-language-server:\s*\$schema=|yamllint (?:disable|enable)\b|zizmor:\s*ignore\[)/u.test(
        text,
      )
    );
  if (requiredHeader(path, text, before, line)) return true;
  if (language === "ruby")
    return rubyMagicComment(text, before, line, inHeader);
  if (language === "go")
    return /^(?:\/\/go:\w+|\/\/\s*\+build\s|\/\/line\s|\/\*line\s|\/\/nolint\b)/u.test(
      text,
    );
  if (language === "shellscript")
    return /^#\s*shellcheck\s+[\w-]+=/u.test(text);
  if (language === "powershell") return /^#requires\s+-\w/iu.test(text);
  if (language === "css")
    return /^\/\*\s*(?:stylelint-(?:disable|enable)\b|#\s*sourceMappingURL=)/u.test(
      text,
    );
  if (language === "python")
    return (
      (line <= 2 &&
        !before.trim() &&
        /^#.*?coding[:=]\s*[-\w.]+/u.test(text)) ||
      /^#\s*(?:noqa(?:\s*:|\s*$)|type:\s*\S|(?:fmt|isort):\s*(?:on|off|skip)\b|(?:pyright|mypy|pylint):\s*\S)/iu.test(
        text,
      )
    );
  if (language !== "javascript")
    return /^(?:\/\/|\/\*)\s*(?:NOLINT(?:NEXTLINE|BEGIN|END)?\b|clang-format (?:on|off)\b|swiftlint:|swift-tools-version:)/u.test(
      text,
    );
  return requiredJavaScript(path, text);
}

function requiredJavaScript(path, text) {
  if (text === "/** @alias */") return true;
  if (path.endsWith(".test.ts") && text === "// @module-tag long-running")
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
}

function* yamlComments(token) {
  if (!token || typeof token !== "object") return;
  if (token.type === "comment") {
    yield { start: token.offset, end: token.offset + token.source.length };
    return;
  }
  for (const child of Object.values(token)) yield* yamlComments(child);
}

function batchCommentStart(line, tokens) {
  let commandStart = 0;
  for (const { startIndex, endIndex, scopes } of tokens) {
    if (scopes.includes("keyword.operator.conditional.batchfile"))
      commandStart = endIndex;
    if (
      !scopes.includes("keyword.command.rem.batchfile") &&
      !scopes.includes("comment.line.colon.batchfile")
    )
      continue;
    const prefix = line.slice(commandStart, startIndex);
    if (/^\s*@?$/u.test(prefix))
      return startIndex - (prefix.endsWith("@") ? 1 : 0);
  }
}

function opensBlock(marker) {
  return (
    marker.startsWith("/*") ||
    marker.startsWith("<#") ||
    marker === "<!--" ||
    marker === "=begin"
  );
}

function closesBlock(marker) {
  return (
    marker.endsWith("*/") ||
    marker.endsWith("#>") ||
    marker === "-->" ||
    marker === "=end"
  );
}

function* grammarComments(grammar, source, language, shell) {
  let state = null;
  let recipeState = null;
  let nextLine = 0;
  let block;
  for (const line of source.split("\n")) {
    const offset = nextLine;
    nextLine += line.length + 1;
    let { tokens, ruleStack } = grammar.tokenizeLine(line, state);
    state = ruleStack;
    const recipeLine =
      shell && tokens[0]?.scopes.includes("meta.scope.recipe.makefile");
    if (recipeLine) {
      const recipe = shell.tokenizeLine(line, recipeState);
      tokens = recipe.tokens;
      recipeState = recipe.ruleStack;
    } else recipeState = null;
    if (language === "bat") {
      const start = batchCommentStart(line, tokens);
      if (start !== undefined)
        yield { start: offset + start, end: offset + line.length };
      continue;
    }
    for (const { startIndex, endIndex, scopes } of tokens) {
      if (
        scopes.some((scope) => scope.startsWith("string.regexp.")) ||
        !scopes.some(
          (scope) =>
            scope.startsWith("punctuation.definition.comment.") ||
            (language === "solidity" &&
              (scope === "comment.line" || scope === "comment.block")),
        )
      )
        continue;
      const marker = line.slice(startIndex, endIndex).trimStart();
      const start = offset + endIndex - marker.length;
      if (block === undefined) {
        if (marker.startsWith("//") || marker.startsWith("#")) {
          yield {
            start,
            end: offset + line.length,
            language: recipeLine ? "shellscript" : language,
          };
          break;
        }
        if (!opensBlock(marker)) continue;
        block = start;
      }
      if (closesBlock(marker)) {
        yield { start: block, end: offset + endIndex };
        block = undefined;
      }
    }
  }
  if (block !== undefined) yield { start: block, end: source.length };
}

function* htmlNodes(parent) {
  for (const node of parent.childNodes ?? []) {
    yield node;
    yield* htmlNodes(node.content ?? node);
  }
}

function embeddedLanguage(node) {
  if (node.tagName !== "script" && node.tagName !== "style") return;
  const type = node.attrs
    .find((attr) => attr.name === "type")
    ?.value.trim()
    .toLowerCase();
  if (node.tagName === "style")
    return !type || type === "text/css" ? "css" : undefined;
  if (node.attrs.some((attr) => attr.name === "src")) return;
  if (
    !type ||
    type === "module" ||
    /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/u.test(
      type,
    )
  )
    return "javascript";
}

async function htmlComments(path, source) {
  const { parseFragment } = await import("parse5");
  const fragment = parseFragment(source, {
    sourceCodeLocationInfo: true,
    scriptingEnabled: false,
  });
  const result = [];
  for (const node of htmlNodes(fragment)) {
    const loc = node.sourceCodeLocation;
    if (node.nodeName === "#comment") {
      result.push({ start: loc.startOffset, end: loc.endOffset });
      continue;
    }
    const language = embeddedLanguage(node);
    if (!language || !node.childNodes.length) continue;
    const start = loc.startTag.endOffset;
    const body = source.slice(start, loc.endTag?.startOffset ?? loc.endOffset);
    for (const range of await comments(path, language, body))
      result.push({
        start: start + range.start,
        end: start + range.end,
        language,
      });
  }
  return result.sort((a, b) => a.start - b.start);
}

async function comments(path, language, source) {
  if (["assembly", "smali", "proguard", "wat"].includes(language))
    return fixtureComments(language, source);
  if (language === "html") return htmlComments(path, source);
  if (language === "yaml") {
    const { Parser } = require("yaml");
    return yamlComments([...new Parser().parse(source)]);
  }
  if (language !== "javascript") {
    const { getSingletonHighlighter } = await import("shiki");
    const highlighter = await getSingletonHighlighter({
      langs: language === "make" ? ["make", "shellscript"] : [language],
      themes: [],
    });
    return grammarComments(
      highlighter.getLanguage(language),
      source,
      language,
      language === "make" ? highlighter.getLanguage("shellscript") : undefined,
    );
  }
  const { parse } = require("@babel/parser");
  return parse(source, {
    sourceFilename: path,
    sourceType: "unambiguous",
    attachComment: false,
    plugins: [
      ...(path.endsWith("x") ? ["jsx"] : []),
      ...(/\.([cm]?ts|tsx)$/u.test(path)
        ? [["typescript", { dts: /\.d\.[cm]?ts$/u.test(path) }]]
        : []),
    ],
  }).comments;
}

async function prose(path, source) {
  source = source.replace(/\r\n?/gu, "\n");
  const language = languageFor(path);
  const result = [];
  let line = 1;
  let lineStart = 0;
  let inHeader = language === "ruby";
  let previousEnd = 0;
  for (const { start, end, language: syntax = language } of await comments(
    path,
    language,
    source,
  )) {
    if (inHeader && source.slice(previousEnd, start).trim()) inHeader = false;
    previousEnd = end;
    while (lineStart <= start) {
      const next = source.indexOf("\n", lineStart);
      if (next < 0 || next >= start) break;
      lineStart = next + 1;
      line++;
    }
    const text = source.slice(start, end);
    const before = source.slice(lineStart, start);
    if (required(path, syntax, text, { before, line, inHeader })) continue;
    const newline = source.indexOf("\n", end);
    const after = source.slice(end, newline < 0 ? undefined : newline);
    const kind = before.trim() || after.trim() ? "inline" : "standalone";
    result.push({
      key: kind + text,
      kind,
      line,
      column: start - lineStart + 1,
    });
  }
  return result;
}

const args = process.argv.slice(2);
const repo = gitRepository(process.cwd(), {
  prefetch: process.env.CI_PREFETCH_SOURCES === "true",
});
if (args[0] === "--audit") {
  for (const path of repo.listFiles("HEAD", args.slice(1)).filter(isSource)) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    for (const { kind, line, column } of await prose(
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
  const pathsById = new Map();
  for (const [path, { oldPath, oldId, newId }] of changes) {
    if (isSource(oldPath)) pathsById.set(oldId, oldPath);
    if (staged) pathsById.set(newId, path);
  }
  const blobs = repo.readChangedBlobs(base, staged, pathsById);
  for (const [path, { oldPath, oldId, newId }] of changes) {
    if (!staged && !lstatSync(path).isFile()) continue;
    const source = staged ? blobs.get(newId) : readFileSync(path, "utf8");
    const remaining = new Map();
    if (isSource(oldPath)) {
      for (const { key } of await prose(oldPath, blobs.get(oldId)))
        remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    for (const { key, kind, line, column } of await prose(path, source)) {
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
