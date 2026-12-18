import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "@babel/parser";
import traverse from "@babel/traverse";

import { projectForTest } from "../lib/test-projects.mjs";
import { mayGateTestToDarwin } from "./darwin-gate-candidates.mjs";
import { parseTestSelection } from "./test-selection.mjs";

// Tests gated to macOS never run on the Linux lanes, so the macOS lane runs
// every one of them. A gate is a Vitest `skipIf`/`runIf` condition, or a
// `for`/`each` case list spread from a platform conditional, that statically
// excludes Linux and does not statically exclude macOS. The condition is
// evaluated from the parsed syntax with three-valued logic: a value that
// cannot be decided from literals, `process.platform` and module constants
// built from them, such as `process.arch`, stays unknown.

const UNKNOWN = Symbol("unknown");

const known = (value) => value !== UNKNOWN;

const constantInitializer = (path) => {
  if (!path.isIdentifier()) return undefined;
  const binding = path.scope.getBinding(path.node.name);
  if (
    binding?.kind !== "const" ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.get("id").isIdentifier()
  )
    return undefined;
  const initializer = binding.path.get("init");
  return initializer.node ? initializer : undefined;
};

const directMemberName = (node) =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier"
    ? node.property.name
    : undefined;

const isProcessPlatform = (node) =>
  directMemberName(node) === "platform" &&
  node.object.type === "Identifier" &&
  node.object.name === "process";

const evaluate = (path, platform, resolving = new Set()) => {
  const { node } = path;
  if (!node) return UNKNOWN;
  const visit = (child) => evaluate(child, platform, resolving);
  switch (node.type) {
    case "StringLiteral":
    case "BooleanLiteral":
      return node.value;
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      return visit(path.get("expression"));
    case "Identifier": {
      const init = constantInitializer(path);
      if (init === undefined || resolving.has(init.node)) return UNKNOWN;
      resolving.add(init.node);
      const value = visit(init);
      resolving.delete(init.node);
      return value;
    }
    case "MemberExpression":
      return isProcessPlatform(node) ? platform : UNKNOWN;
    case "UnaryExpression": {
      if (node.operator !== "!") return UNKNOWN;
      const value = visit(path.get("argument"));
      return typeof value === "boolean" ? !value : UNKNOWN;
    }
    case "BinaryExpression": {
      const negated = node.operator === "!==" || node.operator === "!=";
      if (!negated && node.operator !== "===" && node.operator !== "==")
        return UNKNOWN;
      const left = visit(path.get("left"));
      const right = visit(path.get("right"));
      if (!known(left) || !known(right)) return UNKNOWN;
      return negated ? left !== right : left === right;
    }
    case "LogicalExpression": {
      const left = visit(path.get("left"));
      const right = visit(path.get("right"));
      if (node.operator === "&&") {
        if (left === false || right === false) return false;
        return left === true && right === true ? true : UNKNOWN;
      }
      if (node.operator === "||") {
        if (left === true || right === true) return true;
        return left === false && right === false ? false : UNKNOWN;
      }
      return UNKNOWN;
    }
    case "CallExpression": {
      const { callee } = node;
      if (
        directMemberName(callee) !== "includes" ||
        callee.object.type !== "ArrayExpression" ||
        node.arguments.length !== 1
      )
        return UNKNOWN;
      const items = path.get("callee").get("object").get("elements").map(visit);
      const needle = visit(path.get("arguments")[0]);
      if (!known(needle) || !items.every(known)) return UNKNOWN;
      return items.includes(needle);
    }
    default:
      return UNKNOWN;
  }
};

const skipsOn = (gate, platform) => {
  const value = evaluate(gate.condition, platform);
  return gate.kind === "skipIf" ? value === true : value === false;
};

const isEmptyArray = (path, resolving = new Set()) => {
  if (
    path.isTSAsExpression() ||
    path.isTSSatisfiesExpression() ||
    path.isTSNonNullExpression() ||
    path.isParenthesizedExpression()
  )
    return isEmptyArray(path.get("expression"), resolving);
  if (path.isIdentifier()) {
    const init = constantInitializer(path);
    if (init === undefined || resolving.has(init.node)) return false;
    resolving.add(init.node);
    const empty = isEmptyArray(init, resolving);
    resolving.delete(init.node);
    return empty;
  }
  return path.isArrayExpression() && path.node.elements.length === 0;
};

const calleeMethod = (node) =>
  node.type === "CallExpression" ? directMemberName(node.callee) : undefined;

function* caseConditions(argument) {
  const pending = new Set([argument]);
  for (const path of pending) {
    if (path.isIdentifier()) {
      const init = constantInitializer(path);
      if (init) pending.add(init);
    } else if (
      path.isTSAsExpression() ||
      path.isTSSatisfiesExpression() ||
      path.isTSNonNullExpression() ||
      path.isParenthesizedExpression()
    ) {
      pending.add(path.get("expression"));
    } else if (path.isConditionalExpression()) {
      pending.add(path.get("consequent"));
      pending.add(path.get("alternate"));
      yield path;
    } else if (path.isArrayExpression()) {
      for (const item of path.get("elements")) {
        pending.add(item.isSpreadElement() ? item.get("argument") : item);
      }
    }
  }
}

export const isDarwinGatedTestSource = (source) => {
  if (!mayGateTestToDarwin(source)) return false;
  const tree = parse(source, { sourceType: "module", plugins: ["typescript"] });
  let gated = false;
  traverse(tree, {
    CallExpression(path) {
      const method = calleeMethod(path.node);
      const [argument] = path.get("arguments");
      if (!argument) return;
      if (method === "skipIf" || method === "runIf") {
        const gate = { kind: method, condition: argument };
        gated = skipsOn(gate, "linux") && !skipsOn(gate, "darwin");
      } else if (method === "for" || method === "each") {
        for (const condition of caseConditions(argument)) {
          const test = condition.get("test");
          const linux = evaluate(test, "linux");
          const darwin = evaluate(test, "darwin");
          if (typeof linux !== "boolean" || typeof darwin !== "boolean")
            continue;
          if (linux === darwin) continue;
          const onLinux = isEmptyArray(
            condition.get(linux ? "consequent" : "alternate"),
          );
          const onDarwin = isEmptyArray(
            condition.get(darwin ? "consequent" : "alternate"),
          );
          if (onLinux && !onDarwin) {
            gated = true;
            break;
          }
        }
      }
      if (gated) path.stop();
    },
  });
  return gated;
};

export const darwinGatedTests = (root) => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path.length > 0);
  const gated = [];
  for (const path of tracked) {
    let source;
    try {
      source = readFileSync(join(root, path), "utf8");
    } catch (cause) {
      if (cause?.code === "ENOENT") continue;
      throw cause;
    }
    let isGated;
    try {
      isGated = isDarwinGatedTestSource(source);
    } catch (cause) {
      throw new Error(`Could not parse ${path}`, { cause });
    }
    if (!isGated) continue;
    if (/\s/u.test(path))
      throw new Error(`Darwin-gated test path contains whitespace: ${path}`);
    projectForTest(path);
    gated.push(path);
  }
  return gated.sort();
};

const main = () => {
  if (process.argv[2] === "--confirm-selected") {
    const selection = parseTestSelection(process.env.CI_TEST_SELECTION ?? "");
    if (selection.mode !== "selected")
      throw new Error("Expected a selected test inventory");
    const gated = selection.files.find((path) =>
      isDarwinGatedTestSource(readFileSync(path, "utf8")),
    );
    console.error(
      gated
        ? `macOS-gated test: ${gated}`
        : "No selected test is gated to macOS",
    );
    console.log(`apple=${gated !== undefined}`);
    return;
  }
  const tests = darwinGatedTests(process.cwd());
  if (tests.length === 0)
    throw new Error("No darwin-gated test files were discovered.");
  process.stdout.write(`${tests.join("\n")}\n`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
