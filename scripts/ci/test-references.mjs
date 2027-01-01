import { posix } from "node:path";

import {
  callOpenAfterTypeArguments,
  isMemberAccess,
  opensCallArguments,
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
const vitestReceiverAt = (tokens, accessIndex) => {
  let index = accessIndex - 1;
  let rightParens = 0;
  while (index >= 0) {
    const token = tokens[index];
    if (token.nonNullAssertion === true) {
      index -= 1;
      continue;
    }
    if (
      token.text === ")" &&
      !token.controlHead &&
      !token.functionExpressionHead
    ) {
      rightParens += 1;
      index -= 1;
      continue;
    }
    break;
  }
  const receiver = tokens[index];
  if (receiver?.kind !== "id") return undefined;
  let left = index - 1;
  for (let count = 0; count < rightParens; count += 1) {
    if (tokens[left]?.text !== "(" || opensCallArguments(tokens, left))
      return undefined;
    left -= 1;
  }
  return {
    receiver,
    before: tokens[left],
    wrapped: index !== accessIndex - 1,
  };
};

const isReceiverUsage = (tokens, index) => {
  if (isMemberAccess(tokens[index - 1])) return true;
  let right = index + 1;
  while (
    tokens[right]?.nonNullAssertion === true ||
    tokens[right]?.text === ")"
  )
    right += 1;
  return (
    isMemberAccess(tokens[right]) &&
    vitestReceiverAt(tokens, right)?.receiver === tokens[index]
  );
};

const vitestReceivers = (source, tokens) => {
  const names = new Map();
  if (!source.includes("vitest")) return names;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "import") continue;
    let open = index + 1;
    if (tokens[open]?.kind === "id" && tokens[open + 1]?.text === ",")
      open += 2;
    if (tokens[open]?.text !== "{") continue;
    let end = open + 1;
    while (end < tokens.length && tokens[end].text !== "}") end += 1;
    if (
      tokens[end + 1]?.text !== "from" ||
      tokens[end + 2]?.kind !== "string" ||
      quotedSourceText(source, tokens[end + 2]) !== "vitest"
    )
      continue;
    for (let i = open + 1; i < end; i += 1) {
      if (i !== open + 1 && tokens[i - 1].text !== ",") continue;
      const imported =
        tokens[i].kind === "string"
          ? quotedSourceText(source, tokens[i])
          : tokens[i].text;
      if (imported !== "vi" && imported !== "vitest") continue;
      const local = tokens[i + 1].text === "as" ? tokens[i + 2] : tokens[i];
      if (local?.kind === "id") names.set(local.text, local);
    }
    index = end;
  }
  if (names.size) {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.kind !== "id" || !names.has(token.text)) continue;
      if (token === names.get(token.text) || isReceiverUsage(tokens, index))
        continue;
      names.set(token.text, undefined);
    }
  }
  return names;
};

const vitestSpecifiers = function* (source, tokens, literals, uncertain) {
  if (!vitestImports.some((method) => source.includes(method))) return;
  let receivers;
  for (let accessIndex = 0; accessIndex < tokens.length; accessIndex += 1) {
    if (!isMemberAccess(tokens[accessIndex])) continue;
    if (!vitestImports.includes(tokens[accessIndex + 1]?.text)) continue;
    const call =
      tokens[accessIndex + 2]?.text === "?."
        ? accessIndex + 3
        : accessIndex + 2;
    const open = callOpenAfterTypeArguments(tokens, call);
    if (open === undefined || !endsArgument(tokens, open + 1)) continue;
    const specifier = literals.get(open + 1);
    if (specifier === undefined) continue;
    const target = vitestReceiverAt(tokens, accessIndex);
    if (target === undefined) continue;
    const { receiver, before, wrapped } = target;
    const path = moduleUrlPath(specifier);
    const directVi =
      !wrapped &&
      receiver.text === "vi" &&
      tokens[accessIndex].text === "." &&
      call === accessIndex + 2;
    if (!directVi) {
      if (isMemberAccess(before)) continue;
      receivers ??= vitestReceivers(source, tokens);
      if (!receivers.has(receiver.text)) continue;
      if (!receivers.get(receiver.text)) uncertain.add(path);
    }
    yield path;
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
  const uncertain = new Set();
  const ambiguousImports = [];
  const imports = [
    ...moduleSpecifiers(source, tokens, literals, path.endsWith(".cjs")),
    ...vitestSpecifiers(source, tokens, literals, uncertain),
  ]
    .filter(
      (specifier) => specifier.startsWith("./") || specifier.startsWith("../"),
    )
    .flatMap((specifier) => {
      const target = posix.normalize(
        posix.join(posix.dirname(path), specifier),
      );
      const paths = [target, target.replace(/\.(m?)js$/u, ".$1ts")];
      if (uncertain.has(specifier)) ambiguousImports.push(...paths);
      return paths;
    });
  return {
    imports,
    ambiguousImports,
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
