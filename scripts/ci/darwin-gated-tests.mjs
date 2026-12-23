import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "@babel/parser";
import traverse from "@babel/traverse";

import { projectForTest } from "../lib/test-projects.mjs";
import {
  mayGateTestToDarwin,
  mayGateTestToWindows,
} from "./darwin-gate-candidates.mjs";
import { parseTestSelection, SELECTION_CAP } from "./test-selection.mjs";

// Tests gated to macOS never run on the Linux lanes, so the macOS lane runs
// every one of them. A gate is a Vitest `skipIf`/`runIf` condition, or a
// `for`/`each` case list spread from a platform conditional, that statically
// excludes Linux and does not statically exclude macOS. The condition is
// evaluated from the parsed syntax with three-valued logic: a value that
// cannot be decided from literals, `process.platform` and module constants
// built from them, such as `process.arch`, stays unknown.

const UNKNOWN = Symbol("unknown");

const known = (value) => value !== UNKNOWN;

const constantBinding = (path) => {
  if (!path.isIdentifier()) return undefined;
  const binding = path.scope.getBinding(path.node.name);
  if (
    binding?.kind !== "const" ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.get("id").isIdentifier()
  )
    return undefined;
  return binding;
};

const bindingInitializer = (binding) => {
  const initializer = binding?.path.get("init");
  return initializer?.node ? initializer : undefined;
};

const constantInitializer = (path) => bindingInitializer(constantBinding(path));

const isExpressionWrapper = (path) =>
  path.isTSAsExpression() ||
  path.isTSSatisfiesExpression() ||
  path.isTSNonNullExpression() ||
  path.isParenthesizedExpression();

const directMemberName = (node) =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier"
    ? node.property.name
    : undefined;

const unconditionalSuiteCallbacks = new Set(["describe", "suite"]);
const caseConsumers = new Set([
  ...unconditionalSuiteCallbacks,
  "it",
  "test",
  "captureTest",
  "cliCaptureTest",
  "cliTest",
  "fuseMcpTest",
  "macTest",
  "mcpTest",
  "nativeClientTest",
  "nativeInspectionTest",
  "nativeTest",
  "processTest",
  "workspaceCliTest",
]);
const executionModifiers = new Set(["concurrent", "sequential"]);
const caseModifiers = new Set(["each", "for"]);

const isParameterizedCall = (callee, consumers) => {
  if (!caseModifiers.has(directMemberName(callee))) return false;
  let receiver = callee.object;
  while (executionModifiers.has(directMemberName(receiver)))
    receiver = receiver.object;
  return receiver.type === "Identifier" && consumers.has(receiver.name);
};

const isLengthRead = (path) => {
  if (directMemberName(path.node) !== "length") return false;
  while (isExpressionWrapper(path.parentPath)) path = path.parentPath;
  const parent = path.parentPath;
  return !(
    (path.key === "left" &&
      (parent.isAssignmentExpression() ||
        parent.isForXStatement() ||
        parent.isAssignmentPattern())) ||
    parent.isUpdateExpression() ||
    parent.isUnaryExpression({ operator: "delete" }) ||
    parent.isArrayPattern() ||
    parent.isRestElement() ||
    (parent.isObjectProperty() && parent.parentPath.isObjectPattern())
  );
};

const hasReadOnlyArrayReferences = (binding, checked) => {
  if (checked.has(binding)) return true;
  checked.add(binding);
  if (binding.path.parentPath.parentPath.isExportNamedDeclaration())
    return false;
  return binding.referencePaths.every((reference) => {
    if (reference.parentPath.isTSTypeQuery()) return true;
    while (
      isExpressionWrapper(reference.parentPath) ||
      (reference.parentPath.isConditionalExpression() &&
        reference.key !== "test")
    )
      reference = reference.parentPath;
    const parent = reference.parentPath;
    if (reference.key === "init" && parent.isVariableDeclarator()) {
      const alias = constantBinding(parent.get("id"));
      return (
        alias?.path === parent && hasReadOnlyArrayReferences(alias, checked)
      );
    }
    return (
      (reference.key === "object" && isLengthRead(parent)) ||
      (reference.key === "object" &&
        directMemberName(parent.node) === "includes" &&
        parent.key === "callee" &&
        parent.parentPath.isCallExpression()) ||
      (reference.listKey === "arguments" &&
        reference.key === 0 &&
        parent.isCallExpression() &&
        isParameterizedCall(parent.node.callee, caseConsumers)) ||
      (parent.isSpreadElement() && parent.parentPath.isArrayExpression())
    );
  });
};

const readOnlyArrayInitializer = (path) => {
  const binding = constantBinding(path);
  return binding && hasReadOnlyArrayReferences(binding, new Set())
    ? bindingInitializer(binding)
    : undefined;
};

const namedNodeImport = (path, moduleName) => {
  if (!path.isIdentifier()) return undefined;
  const binding = path.scope.getBinding(path.node.name);
  if (!binding?.path.isImportSpecifier()) return undefined;
  const declaration = binding.path.parentPath.node;
  if (
    ![`node:${moduleName}`, moduleName].includes(declaration.source.value) ||
    declaration.importKind === "type" ||
    binding.path.node.importKind === "type"
  )
    return undefined;
  const imported = binding.path.node.imported;
  return imported.type === "Identifier" ? imported.name : imported.value;
};

const defaultNodeImport = (path, moduleName) => {
  if (!path.isIdentifier()) return false;
  const binding = path.scope.getBinding(path.node.name);
  if (
    !binding?.path.isImportDefaultSpecifier() &&
    !binding?.path.isImportNamespaceSpecifier()
  )
    return false;
  const declaration = binding.path.parentPath.node;
  return (
    declaration.type === "ImportDeclaration" &&
    declaration.importKind !== "type" &&
    [`node:${moduleName}`, moduleName].includes(declaration.source.value)
  );
};

const readsNodeProcess = (path) => {
  const binding = path.scope.getBinding("process");
  if (binding === undefined) return true;
  if (binding.path.isImportSpecifier())
    return namedNodeImport(path, "process") === "default";
  if (
    !binding.path.isImportDefaultSpecifier() &&
    !binding.path.isImportNamespaceSpecifier()
  )
    return false;
  const declaration = binding.path.parentPath.node;
  return (
    declaration.type === "ImportDeclaration" &&
    declaration.importKind !== "type" &&
    ["node:process", "process"].includes(declaration.source.value)
  );
};

const processMemberName = (path) => {
  const { node } = path;
  return node.object.type === "Identifier" &&
    node.object.name === "process" &&
    readsNodeProcess(path.get("object"))
    ? directMemberName(node)
    : undefined;
};

const hostValue = (member, platform) => {
  if (member === "platform") return platform;
  if (member === "arch" && platform === "win32") return "x64";
  return UNKNOWN;
};

const evaluate = (path, platform, values = new Map()) => {
  const { node } = path;
  if (!node) return UNKNOWN;
  const visit = (child) => evaluate(child, platform, values);
  if (isExpressionWrapper(path)) return visit(path.get("expression"));
  switch (node.type) {
    case "TemplateLiteral":
      return node.expressions.length === 0
        ? node.quasis[0].value.cooked
        : UNKNOWN;
    case "StringLiteral":
    case "BooleanLiteral":
      return node.value;
    case "Identifier": {
      const imported = namedNodeImport(path, "process");
      if (imported !== undefined) return hostValue(imported, platform);
      const init = constantInitializer(path);
      if (init === undefined) return UNKNOWN;
      if (values.has(init.node)) return values.get(init.node);
      values.set(init.node, UNKNOWN);
      const value = visit(init);
      values.set(init.node, value);
      return value;
    }
    case "MemberExpression":
      return hostValue(processMemberName(path), platform);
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
    case "ConditionalExpression": {
      const condition = visit(path.get("test"));
      return known(condition)
        ? visit(path.get(condition ? "consequent" : "alternate"))
        : UNKNOWN;
    }
    case "LogicalExpression": {
      if (node.operator !== "&&" && node.operator !== "||") return UNKNOWN;
      const shortCircuitValue = node.operator === "||";
      const left = visit(path.get("left"));
      if (left === shortCircuitValue) return shortCircuitValue;
      const right = visit(path.get("right"));
      if (right === shortCircuitValue) return shortCircuitValue;
      return left === !shortCircuitValue && right === !shortCircuitValue
        ? !shortCircuitValue
        : UNKNOWN;
    }
    case "CallExpression": {
      const { callee } = node;
      if (node.arguments.length === 0) {
        const imported = namedNodeImport(path.get("callee"), "os");
        if (imported !== undefined) return hostValue(imported, platform);
        const member = directMemberName(callee);
        if (
          member !== undefined &&
          defaultNodeImport(path.get("callee").get("object"), "os")
        )
          return hostValue(member, platform);
        return UNKNOWN;
      }
      if (
        directMemberName(callee) !== "includes" ||
        node.arguments.length !== 1
      )
        return UNKNOWN;
      const array = arrayLiteralPath(
        path.get("callee").get("object"),
        new Set(),
        readOnlyArrayInitializer,
      );
      if (array === undefined) return UNKNOWN;
      const items = array.get("elements").map(visit);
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
  if (typeof value !== "boolean") return UNKNOWN;
  return gate.kind === "skipIf" ? value : !value;
};

const arrayLiteralPath = (path, aliases, initializer = constantInitializer) => {
  if (isExpressionWrapper(path))
    return arrayLiteralPath(path.get("expression"), aliases, initializer);
  if (aliases !== undefined && path.isIdentifier()) {
    const init = initializer(path);
    if (init === undefined || aliases.has(init.node)) return undefined;
    aliases.add(init.node);
    return arrayLiteralPath(init, aliases, initializer);
  }
  return path.isArrayExpression() ? path : undefined;
};

const isEmptyArray = (path, aliases, initializer, empty = new Set()) => {
  const array = arrayLiteralPath(path, aliases, initializer);
  if (array === undefined) return false;
  if (empty.has(array.node)) return true;
  const result = array
    .get("elements")
    .every(
      (element) =>
        element.node !== null &&
        element.isSpreadElement() &&
        isEmptyArray(
          element.get("argument"),
          aliases === undefined ? undefined : new Set(aliases),
          initializer,
          empty,
        ),
    );
  if (result) empty.add(array.node);
  return result;
};

const hasExplicitCases = (path, aliases) =>
  arrayLiteralPath(path, aliases, readOnlyArrayInitializer)?.node.elements.some(
    (item) => item !== null && item.type !== "SpreadElement",
  ) ?? false;

const calleeMethod = (node) =>
  node.type === "CallExpression" ? directMemberName(node.callee) : undefined;

const hasWindowsSuiteCases = (path, resolving = new Set()) => {
  if (isExpressionWrapper(path))
    return hasWindowsSuiteCases(path.get("expression"), resolving);
  if (path.isIdentifier()) {
    const init = readOnlyArrayInitializer(path);
    if (init === undefined || resolving.has(init.node)) return false;
    resolving.add(init.node);
    return hasWindowsSuiteCases(init, resolving);
  }
  if (path.isConditionalExpression()) {
    const condition = evaluate(path.get("test"), "win32");
    return (
      typeof condition === "boolean" &&
      hasWindowsSuiteCases(
        path.get(condition ? "consequent" : "alternate"),
        resolving,
      )
    );
  }
  return hasExplicitCases(path);
};

const isUnconditionalSuiteCallee = (callee) => {
  if (callee.isIdentifier())
    return unconditionalSuiteCallbacks.has(callee.node.name);
  if (!callee.isCallExpression()) return false;
  if (!isParameterizedCall(callee.node.callee, unconditionalSuiteCallbacks))
    return false;
  const [cases] = callee.get("arguments");
  return cases !== undefined && hasWindowsSuiteCases(cases);
};

const isUnconditionalSuiteCallback = (path) => {
  if (!path.isFunction()) return false;
  const call = path.parentPath;
  if (!call.isCallExpression()) return false;
  if (!isUnconditionalSuiteCallee(call.get("callee"))) return false;
  const [, second, third] = call.get("arguments");
  if (second === path) return third === undefined || third.isNumericLiteral();
  if (third !== path || !second.isObjectExpression()) return false;
  return second.get("properties").every((property) => {
    if (!property.isObjectProperty() || property.node.computed) return false;
    const key = property.get("key");
    const name = key.isIdentifier()
      ? key.node.name
      : key.isStringLiteral()
        ? key.node.value
        : undefined;
    return (
      (name !== "skip" && name !== "todo") ||
      property.get("value").isBooleanLiteral({ value: false })
    );
  });
};

const isRegisteredOnWindows = (path) => {
  for (let child = path; child.parentPath !== null; child = child.parentPath) {
    const parent = child.parentPath;
    if (parent.isFunction() && !isUnconditionalSuiteCallback(parent))
      return false;
    if (
      (parent.isIfStatement() || parent.isConditionalExpression()) &&
      child.key !== "test"
    ) {
      const condition = evaluate(parent.get("test"), "win32");
      if (
        !known(condition) ||
        Boolean(condition) !== (child.key === "consequent")
      )
        return false;
    }
    if (parent.isLogicalExpression() && child.key === "right") {
      const condition = evaluate(parent.get("left"), "win32");
      if (
        parent.node.operator === "??" ||
        !known(condition) ||
        Boolean(condition) !== (parent.node.operator === "&&")
      )
        return false;
    }
  }
  return true;
};

function* caseConditions(argument, initializer) {
  const pending = new Set([argument]);
  for (const path of pending) {
    if (path.isIdentifier()) {
      const init = initializer(path);
      if (init) pending.add(init);
    } else if (isExpressionWrapper(path)) {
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

const hasPlatformGate = (source, target) => {
  const windows = target === "win32";
  const excludedHosts = windows ? ["linux", "darwin"] : ["linux"];
  const tree = parse(source, { sourceType: "module", plugins: ["typescript"] });
  let gated = false;
  traverse(tree, {
    CallExpression(path) {
      if (windows && !isRegisteredOnWindows(path)) return;
      const method = calleeMethod(path.node);
      const [argument] = path.get("arguments");
      if (!argument) return;
      if (method === "skipIf" || method === "runIf") {
        const gate = { kind: method, condition: argument };
        const targetSkip = skipsOn(gate, target);
        gated =
          (windows ? targetSkip === false : targetSkip !== true) &&
          excludedHosts.every((host) => skipsOn(gate, host) === true);
      } else if (method === "for" || method === "each") {
        const initializer = windows
          ? readOnlyArrayInitializer
          : constantInitializer;
        for (const condition of caseConditions(argument, initializer)) {
          const test = condition.get("test");
          const onTarget = evaluate(test, target);
          if (typeof onTarget !== "boolean") continue;
          const availableCases = condition.get(
            onTarget ? "consequent" : "alternate",
          );
          if (
            (windows
              ? hasExplicitCases(availableCases, new Set())
              : !isEmptyArray(availableCases)) &&
            excludedHosts.every((host) => {
              const onHost = evaluate(test, host);
              return (
                typeof onHost === "boolean" &&
                isEmptyArray(
                  condition.get(onHost ? "consequent" : "alternate"),
                  new Set(),
                  initializer,
                )
              );
            })
          ) {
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

export const isDarwinGatedTestSource = (source) =>
  mayGateTestToDarwin(source) && hasPlatformGate(source, "darwin");

export const isWindowsX64GatedTestSource = (source) =>
  mayGateTestToWindows(source) && hasPlatformGate(source, "win32");

const platformGatedTests = (root, platformName, isGatedSource) => {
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
      isGated = isGatedSource(source);
    } catch (cause) {
      throw new Error(`Could not parse ${path}`, { cause });
    }
    if (!isGated) continue;
    if (/\s/u.test(path))
      throw new Error(
        `${platformName}-gated test path contains whitespace: ${path}`,
      );
    projectForTest(path);
    gated.push(path);
  }
  return gated.sort();
};

export const darwinGatedTests = (root) =>
  platformGatedTests(root, "Darwin", isDarwinGatedTestSource);

export const windowsX64GatedTests = (root) =>
  platformGatedTests(root, "Windows", isWindowsX64GatedTestSource);

const main = () => {
  const command = process.argv[2];
  if (
    command === "--confirm-selected" ||
    command === "--confirm-selected-windows"
  ) {
    const selection = parseTestSelection(process.env.CI_TEST_SELECTION ?? "");
    if (command === "--confirm-selected-windows") {
      const files =
        selection.mode === "full"
          ? windowsX64GatedTests(process.cwd())
          : selection.files.filter((path) =>
              isWindowsX64GatedTestSource(readFileSync(path, "utf8")),
            );
      const inventory =
        files.length > SELECTION_CAP
          ? {
              version: selection.version,
              mode: "full",
              reason: "Confirmed Windows tests exceed the selection cap",
            }
          : files.length
            ? parseTestSelection({
                ...selection,
                mode: "selected",
                files,
                shards: 1,
              })
            : null;
      console.log(`selection=${inventory ? JSON.stringify(inventory) : ""}`);
      return;
    }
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
