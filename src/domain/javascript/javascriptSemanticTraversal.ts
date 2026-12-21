import * as t from "@babel/types";
import { FifoQueue } from "../../kernel/FifoQueue.js";
import {
  isErasedJavaScriptDeclaration,
  isTypeOnlyExportDeclaration,
  isTypeOnlyExportSpecifier,
  isTypeOnlyImport,
} from "./javascriptModuleDeclaration.js";

export const isErasedJavaScriptValueChild = (
  node: t.Node,
  parent: t.Node | null,
): boolean => {
  if (
    isErasedJavaScriptDeclaration(node) ||
    t.isTSType(node) ||
    t.isTSTypeElement(node) ||
    t.isTSDeclareMethod(node) ||
    t.isTSTypeAnnotation(node) ||
    t.isTSTypeParameterDeclaration(node) ||
    t.isTSTypeParameterInstantiation(node) ||
    t.isTSClassImplements(node) ||
    t.isTSInterfaceHeritage(node) ||
    t.isTSInterfaceBody(node) ||
    (t.isImportDeclaration(node) && isTypeOnlyImport(node)) ||
    ((t.isExportNamedDeclaration(node) || t.isExportAllDeclaration(node)) &&
      isTypeOnlyExportDeclaration(node)) ||
    (t.isImportSpecifier(node) && isTypeOnlyImport(node)) ||
    (t.isExportSpecifier(node) && isTypeOnlyExportSpecifier(node)) ||
    (t.isTSImportEqualsDeclaration(node) && node.importKind === "type")
  )
    return true;
  return (
    t.isClassProperty(parent) &&
    (parent.declare === true || parent.abstract === true) &&
    !t.isDecorator(node) &&
    !(
      node === parent.key &&
      parent.computed === true &&
      (parent.decorators?.length ?? 0) > 0
    )
  );
};

export const traverseJavaScriptAst = (
  root: t.Node,
  visitor: JavaScriptAstVisitor,
): void => completeSemanticSteps(traverseJavaScriptAstSteps(root, visitor));

export const traverseJavaScriptValueAst = (
  root: t.Node,
  erasedSyntaxNodes: WeakSet<t.Node>,
  visitor: JavaScriptAstVisitor,
): void =>
  completeSemanticSteps(
    traverseJavaScriptValueAstSteps(root, erasedSyntaxNodes, visitor),
  );

export function* traverseJavaScriptValueAstSteps(
  root: t.Node,
  erasedSyntaxNodes: WeakSet<t.Node>,
  visitor: JavaScriptAstVisitor,
): Generator<void, void> {
  if (erasedSyntaxNodes.has(root)) return;
  yield* traverseJavaScriptAstSteps(root, {
    ...visitor,
    skip: (node) =>
      erasedSyntaxNodes.has(node) || visitor.skip?.(node) === true,
  });
}

export interface JavaScriptAstVisitor {
  readonly skip?: (node: t.Node) => boolean;
  readonly enter: (
    node: t.Node,
    parent: t.Node | null,
    readAncestors: () => readonly t.Node[],
  ) => void;
  readonly exit?: (node: t.Node, parent: t.Node | null) => void;
}

export function* traverseJavaScriptAstSteps(
  root: t.Node,
  visitor: JavaScriptAstVisitor,
): Generator<void, void> {
  const ancestors: t.Node[] = [];
  let snapshot: readonly t.Node[] | undefined;
  let entering = false;
  const readAncestors = (): readonly t.Node[] =>
    entering ? (snapshot ??= [...ancestors]) : [...ancestors];
  const enter = (node: t.Node, parent: t.Node | null): TraversalFrame => {
    snapshot = undefined;
    entering = true;
    try {
      visitor.enter(node, parent, readAncestors);
    } finally {
      entering = false;
    }
    ancestors.push(node);
    return { node, parent, children: childNodes(node), nextIndex: 0 };
  };
  const pending = [enter(root, null)];
  let visited = 1;
  while (pending.length > 0) {
    const current = pending.at(-1);
    if (current === undefined) break;
    const child = current.children[current.nextIndex];
    if (child !== undefined) {
      current.nextIndex += 1;
      if (visited % 1024 === 0) yield;
      visited += 1;
      if (visitor.skip?.(child) === true) continue;
      pending.push(enter(child, current.node));
    } else {
      visitor.exit?.(current.node, current.parent);
      ancestors.pop();
      pending.pop();
    }
  }
}

export const completeSemanticSteps = <Value>(
  steps: Iterator<void, Value>,
): Value => {
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
  }
};

interface TraversalFrame {
  readonly node: t.Node;
  readonly parent: t.Node | null;
  readonly children: readonly t.Node[];
  nextIndex: number;
}

export const childNodes = (node: t.Node): t.Node[] => {
  const keys = javaScriptAstChildKeys(node);
  const children: t.Node[] = [];
  for (const key of keys) {
    const value: unknown = Reflect.get(node, key);
    if (t.isNode(value)) {
      children.push(value);
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (t.isNode(item)) children.push(item);
    }
  }
  return children;
};

export const javaScriptAstChildKeys = (node: t.Node): readonly string[] =>
  t.VISITOR_KEYS[node.type] ?? [];

export const javaScriptBindingIdentifiers = (
  root: t.Node,
): ReadonlyMap<string, t.Identifier> => {
  const identifiers = new Map<string, t.Identifier>();
  const pending = new FifoQueue<t.Node>();
  pending.push(root);
  while (pending.size > 0) {
    const node = pending.shift();
    if (node === undefined) break;
    if (t.isIdentifier(node)) {
      identifiers.set(node.name, node);
      continue;
    }
    if (t.isExportDeclaration(node) && !t.isExportAllDeclaration(node)) {
      if (t.isDeclaration(node.declaration)) pending.push(node.declaration);
      continue;
    }
    for (const key of t.getBindingIdentifiers.keys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      if (Array.isArray(value)) {
        for (const child of value) {
          if (t.isNode(child)) pending.push(child);
        }
      } else if (t.isNode(value)) {
        pending.push(value);
      }
    }
  }
  return identifiers;
};
