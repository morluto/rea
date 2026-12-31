import { posix } from "node:path";

import {
  callOpenAfterTypeArguments,
  quotedSourceText,
  tokenize,
} from "../verify/source-tokens.mjs";

export const isFixturePath = (path) => path.startsWith("tests/fixtures/");

const literalPath = (source, token) => {
  if (source[token.start] !== "`") return quotedSourceText(source, token);
  const end = source.indexOf("`", token.start + 1);
  if (end < 0) return undefined;
  const path = source.slice(token.start + 1, end);
  return path.includes("\\") ? undefined : path;
};

const endsArgument = (tokens, index, allowAdditionalArguments = true) => {
  const next = tokens[index + 1]?.text;
  return (
    next === ")" ||
    (next === "," &&
      (allowAdditionalArguments || tokens[index + 2]?.text === ")"))
  );
};

const isUrlConstructorArgument = (tokens, index) =>
  tokens[index - 3]?.text === "new" &&
  tokens[index - 2]?.text === "URL" &&
  tokens[index - 1]?.text === "(";

const hasModuleUrlBase = (tokens, comma) =>
  [",", "import", ".", "meta", ".", "url"].every(
    (text, offset) => tokens[comma + offset]?.text === text,
  ) && endsArgument(tokens, comma + 5, false);

const relativeUrlPath = (path) =>
  /^[a-z][a-z0-9+.-]*:|^[/\\?#]/iu.test(path)
    ? ""
    : /^\.{1,2}\//u.test(path)
      ? path
      : `./${path}`;

const moduleUrlPath = (specifier) => {
  const suffix = specifier.search(/[?#]/u);
  const path = suffix < 0 ? specifier : specifier.slice(0, suffix);
  if (!path.includes("%")) return path;
  if (!/^\.{1,2}\//u.test(path) || /%(?:2f|5c)/iu.test(path)) return "";
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
};

const moduleSpecifiers = function* (source, tokens, literals, commonJs) {
  for (const [index, path] of literals) {
    const previous = tokens[index - 1]?.text;
    const callee = tokens[index - 2]?.text;
    const resolvesPath =
      callee === "resolve" &&
      tokens[index - 3]?.text === "." &&
      ((commonJs &&
        tokens[index - 4]?.text === "require" &&
        ![".", "?."].includes(tokens[index - 5]?.text)) ||
        (tokens[index - 4]?.text === "meta" &&
          tokens[index - 5]?.text === "." &&
          tokens[index - 6]?.text === "import" &&
          ![".", "?."].includes(tokens[index - 7]?.text)));
    const call =
      previous === "(" &&
      (resolvesPath ||
        callee === "import" ||
        (commonJs &&
          callee === "require" &&
          ![".", "?."].includes(tokens[index - 3]?.text)) ||
        isUrlConstructorArgument(tokens, index));
    if (call) {
      if (!endsArgument(tokens, index, !resolvesPath)) continue;
      if (callee === "URL" && hasModuleUrlBase(tokens, index + 1)) {
        yield moduleUrlPath(relativeUrlPath(path));
        continue;
      }
      const requirePath =
        callee === "require" ||
        (resolvesPath && tokens[index - 4]?.text === "require");
      yield requirePath ? path : moduleUrlPath(path);
    } else if (
      source[tokens[index].start] !== "`" &&
      (previous === "from" || previous === "import")
    ) {
      yield moduleUrlPath(path);
    }
  }
};

const vitestImports = [
  "mock",
  "doMock",
  "unmock",
  "doUnmock",
  "importActual",
  "importMock",
];
const vitestSpecifiers = function* (source, tokens, literals) {
  if (!vitestImports.some((method) => source.includes(method))) return;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "id" || tokens[index].text !== "vi") continue;
    if (tokens[index + 1]?.text !== ".") continue;
    const method = tokens[index + 2]?.text;
    if (!vitestImports.includes(method)) continue;
    const open = callOpenAfterTypeArguments(tokens, index + 3);
    if (open === undefined || !endsArgument(tokens, open + 1)) continue;
    const specifier = literals.get(open + 1);
    if (specifier !== undefined) yield moduleUrlPath(specifier);
  }
};

export const mayNameFixtureDirectory = (file, source) => {
  const url = source.indexOf("URL");
  if (url < 0) return false;
  const marker = isFixturePath(file) ? "${" : "/${";
  const start = source.indexOf(marker, url + 3);
  return start >= 0 && source.includes("meta", start + marker.length);
};

const fixtureUrlDirectory = (path, source, tokens, index) => {
  if (
    !isUrlConstructorArgument(tokens, index) ||
    tokens[index + 1]?.kind !== "id" ||
    tokens[index + 2]?.kind !== "substitution-end" ||
    tokens[index + 2].opensSubstitution ||
    !hasModuleUrlBase(tokens, index + 3)
  )
    return undefined;
  const start = tokens[index].start + 1;
  const prefix = relativeUrlPath(
    source.slice(start, source.indexOf("${", start)),
  );
  if (!prefix.endsWith("/") || /[\\?#]/u.test(prefix)) return undefined;
  const decoded = moduleUrlPath(prefix);
  if (!decoded) return undefined;
  const directory = posix.join(posix.dirname(path), decoded);
  return isFixturePath(directory) ? directory : undefined;
};

export const referencesOf = (path, source) => {
  const tokens =
    source.includes("/") || source.includes("URL")
      ? tokenize(source).tokens
      : [];
  const literals = new Map();
  const fixtureDirectories = [];
  tokens.forEach((token, index) => {
    if (token.kind !== "string") return;
    if (token.opensSubstitution) {
      const directory = fixtureUrlDirectory(path, source, tokens, index);
      if (directory) fixtureDirectories.push(directory);
      return;
    }
    const value = literalPath(source, token);
    if (
      value !== undefined &&
      (value.includes("/") || isUrlConstructorArgument(tokens, index))
    )
      literals.set(index, value);
  });
  const imports = [
    ...moduleSpecifiers(source, tokens, literals, path.endsWith(".cjs")),
    ...vitestSpecifiers(source, tokens, literals),
  ]
    .filter(
      (specifier) => specifier.startsWith("./") || specifier.startsWith("../"),
    )
    .flatMap((specifier) => {
      const target = posix.normalize(
        posix.join(posix.dirname(path), specifier),
      );
      return [target, target.replace(/\.(m?)js$/u, ".$1ts")];
    });
  return {
    imports,
    literalPaths: new Set(literals.values()),
    fixtureDirectories,
  };
};

const mentionsDirectory = (file, target, mentions) => {
  const stem = posix.basename(target) + "/";
  if (!mentions(stem)) return false;
  const parent = posix.dirname(target);
  return (
    parent === "." ||
    file.startsWith(`${parent}/`) ||
    mentions(`${posix.basename(parent)}/${stem}`) ||
    mentions(`./${stem}`) ||
    mentions(`//${stem}`)
  );
};

const moduleSuffix = ".mjs";

const modulePrefixes = (...texts) =>
  texts
    .filter((text) => text?.includes(moduleSuffix))
    .map((text) =>
      text.slice(0, text.lastIndexOf(moduleSuffix) + moduleSuffix.length),
    );

export const mayImport = (file, source, targets, kind = "file") => {
  let decoded;
  const percent = source.indexOf("%");
  if (percent >= 0 && /%[\da-fA-F]{2}/u.test(source.slice(percent))) {
    try {
      decoded = source.replace(/(?:%[\da-fA-F]{2})+/gu, decodeURIComponent);
    } catch {
      return true;
    }
  }
  const mentions = (text, path = file) =>
    source.includes(text) || decoded?.includes(text) || path.includes(text);
  const multiple = (targets.size ?? targets.length) > 1;
  let mentionsTest;
  let prefixes;
  for (const target of targets) {
    if (multiple && kind === "file" && target.endsWith(moduleSuffix)) {
      prefixes ??= modulePrefixes(source, decoded, file);
      if (!prefixes.length) continue;
      const name = posix.basename(target);
      if (prefixes.some((prefix) => prefix.includes(name))) return true;
      continue;
    }
    if (multiple && target.endsWith(".test.ts")) {
      mentionsTest ??= mentions(".test.", posix.dirname(file));
      if (!mentionsTest) continue;
    }
    if (kind === "directory") {
      if (mentionsDirectory(file, target, mentions)) return true;
    } else if (mentions(posix.basename(target).replace(/\.m?ts$/u, ".")))
      return true;
  }
  return false;
};
