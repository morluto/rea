import * as t from "@babel/types";

import { semanticMethodDefinitionExpression } from "./javascriptSemanticEvaluationOrder.js";
import { semanticCallableIdForNode } from "./javascriptSemanticProjection.js";

export interface SemanticCallableStack<Callable> {
  readonly callables: readonly Callable[];
  readonly enter: (node: t.Node, parent: t.Node | null) => void;
  readonly exit: (node: t.Node) => void;
}

interface CallableFrame<Callable> {
  readonly callableId: string;
  readonly callable: Callable;
}

export const createSemanticCallableStack = <Callable>(
  admit: (callableId: string) => Callable | undefined,
  callables: Callable[] = [],
): SemanticCallableStack<Callable> => {
  const frames: CallableFrame<Callable>[] = [];
  const suspendedMethods = new Map<t.Node, CallableFrame<Callable>>();
  callables.length = 0;
  const push = (frame: CallableFrame<Callable>): void => {
    frames.push(frame);
    callables.push(frame.callable);
  };
  const pop = (): CallableFrame<Callable> | undefined => {
    callables.pop();
    return frames.pop();
  };
  return {
    callables,
    enter: (node, parent) => {
      if (
        parent !== null &&
        semanticMethodDefinitionExpression(parent, node) &&
        frames.at(-1)?.callableId === semanticCallableIdForNode(parent)
      ) {
        const method = pop();
        if (method !== undefined) suspendedMethods.set(node, method);
      }
      const callableId = semanticCallableIdForNode(node);
      if (callableId === null) return;
      const callable = admit(callableId);
      if (callable !== undefined) push({ callableId, callable });
    },
    exit: (node) => {
      const callableId = semanticCallableIdForNode(node);
      if (callableId !== null && frames.at(-1)?.callableId === callableId)
        pop();
      const method = suspendedMethods.get(node);
      if (method !== undefined) {
        suspendedMethods.delete(node);
        push(method);
      }
    },
  };
};

export const createSemanticCallableIdStack = (
  admitted: ReadonlySet<string>,
  callables: string[] = [],
): SemanticCallableStack<string> =>
  createSemanticCallableStack(
    (callableId) => (admitted.has(callableId) ? callableId : undefined),
    callables,
  );
