import * as t from "@babel/types";
import {
  intrinsicPrototypeMemberMayHaveChanged,
  semanticAmbientEffectGeneration,
  semanticBindingEffectGeneration,
  semanticMemberWriteSources,
} from "./javascriptSemanticEffectLog.js";
import { semanticGlobalCodeSites } from "./javascriptSemanticEffectRecord.js";

import {
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  semanticCallableResultExpressions,
  semanticCallableResultKind,
} from "./javascriptSemanticCallableResults.js";
import {
  javaScriptSourceInvocationContext,
  javaScriptGenericInvocationMethod,
  resolveJavaScriptGenericInvocation,
  type JavaScriptSourceInvocationContext,
} from "./javascriptIntrinsicInvocation.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import {
  semanticReferenceSourcesInactive,
  semanticKnownArrayIteration,
  semanticKnownArrayIterationAt,
  semanticSelectedReferenceSlot,
} from "./javascriptSemanticReferenceSources.js";
import {
  semanticArrayPropertyReferences,
  semanticObjectPropertyReferences,
  semanticClassPropertyReferences,
} from "./javascriptSemanticObjectReferences.js";
import {
  semanticCapturedSelectionsAfterPropertyRead,
  semanticNormalizeCapturedSelections,
  semanticProjectedSourcesAtRead,
  semanticShiftCapturedSelections,
  type SemanticCapturedSelection,
} from "./javascriptSemanticProjectedSources.js";
import { semanticPropertyKeyAtRead } from "./javascriptSemanticPropertyKeys.js";
import {
  semanticPropertyPathKeyMatches,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import {
  SemanticAliasSelections,
  semanticAliasSelectionChoices,
  type SemanticAliasSelectionPath,
} from "./javascriptSemanticAliasSelections.js";
import { semanticDirectInvocationArgument } from "./javascriptSemanticDirectInvocations.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";

export interface SemanticReturnedReference {
  readonly node: t.Node;
  readonly projection: JavaScriptSemanticPropertyPath;
}

interface Candidate {
  readonly node: t.Node;
  readonly path: SemanticAliasSelectionPath | undefined;
  readonly readAt?: t.Node;
  readonly capturedSelections?:
    | readonly SemanticCapturedSelection[]
    | undefined;
  readonly invocation?: JavaScriptSourceInvocationContext;
  readonly classKind?: "instance" | "static";
}

export interface SemanticReturnedReferenceResult {
  readonly references: readonly SemanticReturnedReference[];
  readonly callables: ReadonlySet<t.Function>;
  readonly classes?: ReadonlySet<t.Class>;
  readonly receiverSources?: ReadonlySet<t.NewExpression | t.ThisExpression>;
  readonly unresolvedInvocation?: boolean;
  readonly precision: "exact" | "widened";
}

interface SemanticReturnedReferenceReader {
  (
    callee: t.Node,
    invocation?: t.CallExpression | t.OptionalCallExpression,
  ): SemanticReturnedReferenceResult;
  readonly observesAmbientEffects: (callee: t.Node) => boolean;
}

export const createSemanticReturnedReferences = (
  state: JavaScriptSemanticAnalysisState,
  consumption:
    | "potential-reference"
    | "direct-call"
    | "awaited-call"
    | "callable-target"
    | "argument-target"
    | "spread-argument-target" = "potential-reference",
): SemanticReturnedReferenceReader => {
  const tracksEscapes =
    consumption === "argument-target" ||
    consumption === "spread-argument-target";
  const tracksTargets = consumption === "callable-target" || tracksEscapes;
  const results = new WeakMap<
    t.Node,
    {
      readonly result: SemanticReturnedReferenceResult;
      readonly invocation: t.Node | undefined;
      readonly iterationUnknown: boolean;
      readonly ambientGeneration: number | undefined;
      readonly opaqueSites: number;
      readonly dependencies: readonly {
        readonly binding: JavaScriptSemanticBindingState;
        readonly generation: number;
      }[];
    }
  >();
  const resolve = (
    callee: t.Node,
    invocation?: t.CallExpression | t.OptionalCallExpression,
  ): SemanticReturnedReferenceResult => {
    const existing = results.get(callee);
    if (
      existing !== undefined &&
      existing.invocation === invocation &&
      existing.iterationUnknown === state.arrayIterationUnknown &&
      existing.opaqueSites === semanticGlobalCodeSites(state).length &&
      (existing.ambientGeneration === undefined ||
        existing.ambientGeneration ===
          semanticAmbientEffectGeneration(state, "contents")) &&
      existing.dependencies.every(
        ({ binding, generation }) =>
          semanticBindingEffectGeneration(binding) === generation,
      )
    )
      return existing.result;
    let readsAmbientEffects = invocation !== undefined;
    const dependencies = new Map<JavaScriptSemanticBindingState, number>();
    const functions = new Set<t.Function>();
    const classes =
      consumption === "callable-target" ? new Set<t.Class>() : undefined;
    const receiverSources = tracksTargets
      ? new Set<t.NewExpression | t.ThisExpression>()
      : undefined;
    const work: Candidate[] = [];
    const projectionDepths = new WeakMap<
      t.Node,
      Map<string, { depth: number | undefined }>
    >();
    const expanded = new WeakMap<t.Node, Set<string>>();
    let additionalContexts = 0;
    let contextsWidened = false;
    const result: {
      references: readonly SemanticReturnedReference[];
      callables: ReadonlySet<t.Function>;
      classes?: ReadonlySet<t.Class>;
      precision: SemanticReturnedReferenceResult["precision"];
      unresolvedInvocation?: boolean;
    } = {
      references: [],
      callables: functions,
      precision: "exact",
      ...(classes === undefined ? {} : { classes }),
      ...(receiverSources === undefined ? {} : { receiverSources }),
    };
    const nativeArrayIteration = (array: t.ArrayExpression) =>
      semanticKnownArrayIterationAt(array, state);
    const sourceInvocation =
      invocation === undefined
        ? undefined
        : javaScriptSourceInvocationContext(invocation, nativeArrayIteration);
    const sourceGenericInvocation =
      invocation !== undefined &&
      javaScriptGenericInvocationMethod(invocation.callee) !== undefined;
    const inheritedInvocationChanged = (method: "call" | "apply"): boolean =>
      invocation !== undefined &&
      intrinsicPrototypeMemberMayHaveChanged(
        state,
        "Function",
        method,
        invocation,
      );
    const selections = new SemanticAliasSelections(() => {
      state.observations.valueResourceLimits.add("alias-selections");
      result.precision = "widened";
    }, state.precision.alias_selections);
    const enqueue = (
      node: t.Node,
      path: Candidate["path"],
      readAt?: t.Node,
      capturedSelections?: readonly SemanticCapturedSelection[],
      invocationContext?: JavaScriptSourceInvocationContext,
      classKind?: Candidate["classKind"],
    ): void => {
      const source = unwrapJavaScriptExpression(node).node;
      if (contextsWidened) {
        path = undefined;
        capturedSelections = undefined;
        invocationContext = undefined;
      }
      const invocationKey = () =>
        invocationContext === undefined
          ? null
          : [
              invocationContext.receiver?.start,
              invocationContext.receiver?.end,
              invocationContext.receiverUnknown,
              invocationContext.arguments?.map((argument) => [
                argument.start,
                argument.end,
              ]),
            ];
      let readKey = JSON.stringify([
        readAt?.start ?? -1,
        readAt?.end ?? -1,
        invocationKey(),
        classKind,
      ]);
      const depths = projectionDepths.get(source) ?? new Map();
      projectionDepths.set(source, depths);
      let context = depths.get(readKey);
      if (context === undefined) {
        context = { depth: path?.length };
        depths.set(readKey, context);
      } else if (
        context.depth === undefined ||
        context.depth !== path?.length
      ) {
        if (context.depth !== undefined) result.precision = "widened";
        context.depth = undefined;
        path = undefined;
      }
      if (path !== undefined) path = selections.normalize(context, path);
      capturedSelections =
        path === undefined
          ? undefined
          : semanticNormalizeCapturedSelections(
              capturedSelections,
              path.length,
            );
      const expansionKey = () =>
        JSON.stringify([
          readKey,
          path ?? null,
          capturedSelections?.map(({ at, depth, ownEnumerable }) => [
            at.start,
            at.end,
            depth,
            ownEnumerable,
          ]),
        ]);
      let key = expansionKey();
      const paths = expanded.get(source) ?? new Set<string>();
      if (paths.has(key)) return;
      if (
        !contextsWidened &&
        (capturedSelections !== undefined || invocationContext !== undefined) &&
        paths.size > 0 &&
        ++additionalContexts > state.precision.alias_selections
      ) {
        contextsWidened = true;
        state.observations.valueResourceLimits.add("alias-selections");
        result.precision = "widened";
        if (sourceInvocation !== undefined) {
          if (sourceInvocation.receiver !== undefined)
            enqueue(sourceInvocation.receiver, undefined);
          for (const argument of sourceInvocation.arguments ?? [])
            if (t.isExpression(argument)) enqueue(argument, undefined);
            else if (t.isSpreadElement(argument))
              enqueue(argument.argument, undefined);
        }
      }
      if (contextsWidened) {
        path = undefined;
        capturedSelections = undefined;
        invocationContext = undefined;
        readKey = JSON.stringify([
          readAt?.start ?? -1,
          readAt?.end ?? -1,
          null,
          classKind,
        ]);
        if (sourceGenericInvocation) result.unresolvedInvocation = true;
        depths.set(readKey, { depth: undefined });
        key = expansionKey();
        if (paths.has(key)) return;
      }
      paths.add(key);
      expanded.set(source, paths);
      work.push({
        node: source,
        ...(classKind === undefined ? {} : { classKind }),
        path,
        ...(readAt === undefined ? {} : { readAt }),
        ...(capturedSelections === undefined ? {} : { capturedSelections }),
        ...(invocationContext === undefined
          ? {}
          : { invocation: invocationContext }),
      });
    };
    const enqueueChildren = (
      pending: readonly Candidate[],
      current: Candidate,
    ): void => {
      for (let index = pending.length - 1; index >= 0; index--) {
        const child = pending[index];
        if (child !== undefined)
          enqueue(
            child.node,
            child.path,
            child.readAt,
            child.capturedSelections,
            child.invocation ?? current.invocation,
            child.classKind ?? current.classKind,
          );
      }
    };
    enqueue(
      callee,
      consumption === "spread-argument-target"
        ? [{ excludedKeys: [], startIndex: 0 }]
        : [],
      undefined,
      undefined,
      sourceInvocation,
    );
    while (work.length > 0) {
      const current = work.pop();
      if (current === undefined) break;
      const { node } = current;
      // A container cannot itself be a call target. For argument escape
      // analysis, the selected container's contents can reach the callee.
      if (
        (current.invocation !== undefined ||
          (tracksTargets && !tracksEscapes)) &&
        current.path?.length === 0 &&
        (t.isObjectExpression(node) || t.isArrayExpression(node))
      )
        continue;
      const pending: Candidate[] = [];
      if (t.isIdentifier(node)) {
        const binding = resolveSemanticBindingState(state, node, node.name);
        if (binding === undefined) {
          if (sourceGenericInvocation && current.path?.length === 0)
            result.unresolvedInvocation = true;
          continue;
        }
        if (!dependencies.has(binding)) {
          const generation = semanticBindingEffectGeneration(binding);
          dependencies.set(binding, generation);
          if (!readsAmbientEffects)
            readsAmbientEffects =
              generation > 0 ||
              binding.initializers.some(
                ({ iterationSources }) => iterationSources !== undefined,
              ) ||
              binding.referenceInitializers.some(
                ({ iterationSources, fallbackSources, requiredSources }) =>
                  iterationSources !== undefined ||
                  fallbackSources !== undefined ||
                  requiredSources !== undefined,
              );
        }
        const argument = semanticDirectInvocationArgument(node, binding, state);
        if (argument !== undefined)
          enqueue(
            argument,
            current.path,
            current.path?.length === 0 ? undefined : (current.readAt ?? node),
            current.capturedSelections,
            current.invocation,
            current.classKind,
          );
        if (current.path !== undefined) {
          if (
            sourceGenericInvocation &&
            current.path.length > 0 &&
            semanticProjectedSourcesAtRead(
              binding,
              node,
              current.path,
              state,
              true,
              invocation !== undefined &&
                current.readAt ===
                  unwrapJavaScriptExpression(invocation.callee).node
                ? invocation
                : (current.readAt ?? node),
              current.capturedSelections,
            ) === undefined
          )
            result.unresolvedInvocation = true;
          const selectedSources = semanticProjectedSourcesAtRead(
            binding,
            node,
            current.path,
            state,
            false,
            current.readAt ?? node,
            current.capturedSelections,
          );
          if (selectedSources !== undefined) {
            for (const source of selectedSources) {
              const capturedSelections = [
                ...(semanticShiftCapturedSelections(
                  current.capturedSelections,
                  source.path.length - current.path.length,
                ) ?? []),
                ...(source.capturedSelections ?? []),
              ];
              pending.push({
                ...source,
                ...(current.path.length === 0
                  ? {}
                  : { readAt: current.readAt ?? node }),
                ...(capturedSelections.length === 0
                  ? {}
                  : { capturedSelections }),
              });
            }
            enqueueChildren(pending, current);
            continue;
          }
          result.precision = "widened";
          if (sourceGenericInvocation) result.unresolvedInvocation = true;
        }
        const selected = semanticBindingAtRead(binding, node, state).binding;
        for (const initializer of [
          ...selected.initializers,
          ...selected.referenceInitializers,
        ]) {
          if (semanticReferenceSourcesInactive(initializer, state)) continue;
          pending.push({
            node: initializer.node,
            path:
              current.path === undefined
                ? undefined
                : [...initializer.projection, ...current.path],
            ...(current.path?.length === 0
              ? {}
              : { readAt: current.readAt ?? node }),
            ...(current.capturedSelections === undefined
              ? {}
              : {
                  capturedSelections: semanticShiftCapturedSelections(
                    current.capturedSelections,
                    initializer.projection.length,
                  ),
                }),
          });
        }
        if (current.path === undefined)
          for (const source of semanticMemberWriteSources(binding))
            if (!semanticReferenceSourcesInactive(source, state))
              pending.push({ node: source.node, path: undefined });
      } else if (
        t.isMemberExpression(node) ||
        t.isOptionalMemberExpression(node)
      ) {
        const path: (string | number | null)[] = [];
        let receiver: t.Node = node;
        while (
          (t.isMemberExpression(receiver) ||
            t.isOptionalMemberExpression(receiver)) &&
          (!tracksTargets || !t.isPrivateName(receiver.property))
        ) {
          path.push(
            tracksTargets
              ? semanticPropertyKeyAtRead(
                  receiver.property,
                  receiver.computed,
                  state,
                )
              : semanticStaticPropertyKey(receiver.property, receiver.computed),
          );
          receiver = unwrapJavaScriptExpression(receiver.object).node;
        }
        if (
          t.isMemberExpression(receiver) ||
          t.isOptionalMemberExpression(receiver)
        )
          continue;
        pending.push({
          ...current,
          node: receiver,
          readAt: current.readAt ?? node,
          ...(current.capturedSelections === undefined
            ? {}
            : {
                capturedSelections: semanticShiftCapturedSelections(
                  current.capturedSelections,
                  path.length,
                ),
              }),
          path:
            current.path === undefined
              ? undefined
              : [...path.reverse(), ...current.path],
        });
      } else if (
        t.isConditionalExpression(node) ||
        t.isLogicalExpression(node)
      ) {
        pending.push(
          {
            ...current,
            node: t.isConditionalExpression(node) ? node.consequent : node.left,
          },
          {
            ...current,
            node: t.isConditionalExpression(node) ? node.alternate : node.right,
          },
        );
      } else if (t.isSequenceExpression(node)) {
        const last = node.expressions.at(-1);
        if (last !== undefined) pending.push({ ...current, node: last });
      } else if (t.isFunction(node)) {
        if (current.path === undefined || current.path.length === 0)
          functions.add(node);
        else if (
          current.invocation !== undefined &&
          current.path.every((key) =>
            semanticAliasSelectionChoices(key).every(
              (choice) => choice === "call" || choice === "apply",
            ),
          )
        ) {
          const methods = semanticAliasSelectionChoices(
            current.path.at(-1)!,
          ).filter(
            (method): method is "call" | "apply" =>
              method === "call" || method === "apply",
          );
          for (const method of methods) {
            const selected = resolveJavaScriptGenericInvocation(
              method,
              current.invocation,
              nativeArrayIteration,
            );
            if (selected !== undefined)
              pending.push({
                node: selected.callable,
                path: [],
                invocation: selected.context,
              });
            else if (current.invocation.receiverUnknown)
              result.unresolvedInvocation = true;
            if (inheritedInvocationChanged(method))
              result.unresolvedInvocation = true;
          }
        }
      } else if (t.isObjectExpression(node)) {
        readsAmbientEffects = true;
        const [key, ...suffix] = current.path ?? [];
        for (const choice of key === undefined
          ? [undefined]
          : semanticAliasSelectionChoices(key))
          for (const source of semanticObjectPropertyReferences(
            node,
            choice === undefined ? [] : [choice],
            state,
          )) {
            if (source.widenedGetterResult) result.precision = "widened";
            if (
              source.inherited &&
              current.capturedSelections?.some(
                (capture) => capture.depth === 1 && capture.ownEnumerable,
              )
            )
              continue;
            pending.push({
              ...current,
              node: source.node,
              path:
                current.path === undefined || source.widenedGetterResult
                  ? undefined
                  : [...source.path, ...suffix],
              capturedSelections: semanticCapturedSelectionsAfterPropertyRead(
                current.capturedSelections,
                source,
              ),
            });
          }
      } else if (t.isArrayExpression(node)) {
        const [key, ...path] = current.path ?? [];
        if (current.path !== undefined && key !== undefined) {
          readsAmbientEffects ||= node.elements.some(t.isSpreadElement);
          for (const choice of semanticAliasSelectionChoices(key))
            for (const source of semanticArrayPropertyReferences(
              node,
              [choice],
              state,
            )) {
              let projection = source.path;
              if (
                source.capturedSelectionAt !== undefined &&
                !semanticKnownArrayIteration(
                  semanticSelectedReferenceSlot(
                    { node: source.node, projection: [] },
                    state,
                    source.capturedSelectionAt,
                  )?.value,
                  state,
                  source.capturedSelectionAt,
                )
              )
                projection = [null, ...source.path.slice(1)];
              const selectedPath = [...projection, ...path];
              pending.push({
                ...current,
                node: source.node,
                path: selectedPath,
                capturedSelections: [
                  ...(semanticShiftCapturedSelections(
                    current.capturedSelections,
                    selectedPath.length - current.path.length,
                  ) ?? []),
                  ...(source.capturedSelectionAt === undefined
                    ? []
                    : [{ at: source.capturedSelectionAt, depth: 1 }]),
                ],
              });
            }
          enqueueChildren(pending, current);
          continue;
        }
        let uncertainOffset = false;
        node.elements.forEach((element, offset) => {
          // Primitive leaves cannot contribute callable targets. Skip them
          // before allocating a candidate, projection keys and work records.
          // forEach still supplies the original offset after holes and spreads.
          if (
            element === null ||
            t.isNumericLiteral(element) ||
            t.isStringLiteral(element) ||
            t.isBooleanLiteral(element) ||
            t.isNullLiteral(element)
          )
            return;
          if (t.isSpreadElement(element)) {
            uncertainOffset = true;
            pending.push({
              ...current,
              node: element.argument,
              path: current.path === undefined ? undefined : [null, ...path],
              capturedSelections: [
                ...(current.capturedSelections ?? []),
                { at: element.argument, depth: 1 },
              ],
            });
          } else if (
            current.path === undefined ||
            key === undefined ||
            uncertainOffset ||
            semanticAliasSelectionChoices(key).some((choice) =>
              semanticPropertyPathKeyMatches(choice, String(offset)),
            )
          )
            pending.push({
              ...current,
              node: element,
              path: current.path === undefined ? undefined : path,
              capturedSelections:
                semanticShiftCapturedSelections(
                  current.capturedSelections,
                  -1,
                ) ?? [],
            });
        });
      } else if (
        receiverSources !== undefined &&
        (t.isNewExpression(node) || t.isThisExpression(node))
      ) {
        if (current.path === undefined || current.path.length === 0)
          receiverSources.add(node);
      } else if (t.isNewExpression(node)) {
        pending.push({
          ...current,
          node: node.callee,
          classKind: "instance",
        });
      } else if (t.isClass(node)) {
        if (tracksEscapes && current.path?.length === 0) continue;
        if (current.path?.length === 0) classes?.add(node);
        readsAmbientEffects = true;
        const [key, ...path] = current.path ?? [];
        if (current.path !== undefined && key !== undefined) {
          for (const choice of semanticAliasSelectionChoices(key)) {
            const prototype =
              current.classKind !== "instance" && choice === "prototype";
            if (prototype && path.length === 0) continue;
            const ownEnumerable = current.capturedSelections?.some(
              (capture) =>
                capture.depth === (prototype ? 2 : 1) && capture.ownEnumerable,
            );
            const member = prototype ? path[0] : choice;
            if (member === undefined) continue;
            for (const selected of semanticAliasSelectionChoices(member))
              for (const source of semanticClassPropertyReferences(
                {
                  owner: node,
                  kind: prototype
                    ? "prototype"
                    : (current.classKind ?? "static"),
                  ...(ownEnumerable ? { fieldsOnly: true as const } : {}),
                },
                [selected],
                state,
              )) {
                if (source.inherited && ownEnumerable) continue;
                if (source.widenedGetterResult) result.precision = "widened";
                pending.push({
                  ...current,
                  node: source.node,
                  path: source.widenedGetterResult
                    ? undefined
                    : [...source.path, ...(prototype ? path.slice(1) : path)],
                  classKind: "static",
                  capturedSelections:
                    semanticCapturedSelectionsAfterPropertyRead(
                      prototype
                        ? semanticShiftCapturedSelections(
                            current.capturedSelections,
                            -1,
                          )
                        : current.capturedSelections,
                      source,
                    ),
                });
              }
          }
          for (const child of pending)
            enqueue(
              child.node,
              child.path,
              child.readAt,
              child.capturedSelections,
              child.invocation ?? current.invocation,
              child.classKind ?? current.classKind,
            );
          continue;
        }
        for (const member of node.body.body) {
          if (
            t.isClassMethod(member) &&
            (current.path === undefined || member.kind === "constructor")
          )
            pending.push({
              ...current,
              node: member,
              path: current.path === undefined ? undefined : [],
            });
          else if (
            current.path === undefined &&
            t.isClassProperty(member) &&
            member.value != null
          )
            pending.push({ ...current, node: member.value, path: undefined });
        }
        if (node.superClass !== null && node.superClass !== undefined)
          pending.push({ ...current, node: node.superClass });
      }
      enqueueChildren(pending, current);
    }
    const output = !tracksTargets
      ? [...functions].flatMap((callable) => {
          const resultKind = semanticCallableResultKind(callable);
          if (
            consumption !== "potential-reference" &&
            (resultKind === "iterator" ||
              resultKind === "async-iterator" ||
              (consumption === "direct-call" && resultKind === "promise"))
          )
            return [];
          return semanticCallableResultExpressions(callable).flatMap(
            ({ node, delegated, kind }) =>
              node === null ||
              (consumption !== "potential-reference" && kind !== "return")
                ? []
                : [{ node, projection: delegated ? [null] : [] }],
          );
        })
      : [];
    result.references = output;
    results.set(callee, {
      result,
      invocation,
      iterationUnknown: state.arrayIterationUnknown,
      ambientGeneration: readsAmbientEffects
        ? semanticAmbientEffectGeneration(state, "contents")
        : undefined,
      opaqueSites: semanticGlobalCodeSites(state).length,
      dependencies: [...dependencies].map(([binding, generation]) => ({
        binding,
        generation,
      })),
    });
    if (!tracksTargets && result.precision === "widened")
      state.observations.returnedReferenceWidenings.add(callee);
    return result;
  };
  return Object.assign(resolve, {
    observesAmbientEffects: (callee: t.Node): boolean => {
      resolve(callee);
      return results.get(callee)?.ambientGeneration !== undefined;
    },
  });
};
