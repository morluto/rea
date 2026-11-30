import {
  semanticSlotAtPath,
  semanticContainer,
  semanticPropertyPointer,
} from "../../domain/javascript/javascriptSemanticSlots.js";
import type {
  JavaScriptSemanticSlotPresence,
  JavaScriptSemanticValue,
} from "../../domain/javascript/javascriptSemanticValueTypes.js";
import type { JavaScriptSemanticGraphNode } from "../../domain/javascript/javascriptSemanticGraphSchemas.js";
import type { JavaScriptSemanticObjectOperation } from "../../domain/javascript/javascriptSemanticIr.js";
import {
  retainSemanticGraphNode,
  addSemanticGraphRelation,
  addSemanticGraphUnknown,
} from "./JavaScriptSemanticGraphConstruction.js";
import {
  inferredSemanticEvidenceAt,
  unknownSemanticEvidence,
} from "./JavaScriptSemanticGraphEvidence.js";
import type { SemanticFlowProjectionContext } from "./JavaScriptSemanticGraphFlowProjection.js";
import { semanticPropertySlot } from "./JavaScriptSemanticGraphValueProjection.js";

/** Project static object reads, writes, spreads, and destructuring. */
export function* projectSemanticObjects(
  context: SemanticFlowProjectionContext,
): Generator<void, void> {
  const values = new Map(
    context.ir.bindings.map((binding) => [binding.bindingId, binding.value]),
  );
  for (const [index, operation] of context.ir.objectOperations.entries()) {
    if (index % 64 === 0) yield;
    const target = objectTarget(context, values, operation);
    const occurrence = addObjectOccurrence(
      context,
      operation,
      target.slotApplicability,
    );
    if (occurrence !== null) {
      if (operation.kind === "read") context.readNodes.push(occurrence);
      if (operation.kind === "write") context.writeNodes.push(occurrence);
    }
    const resolved =
      operation.resolution === "complete" &&
      (operation.kind === "write" || operation.thisReceiver !== undefined
        ? target.receiverResolved
        : target.presence === "present");
    for (const slot of target.slots.length === 0 ? [null] : target.slots)
      addSemanticGraphRelation(context.state, {
        ...objectRelationEnds(
          context,
          operation,
          occurrence,
          slot,
          target.objectNode,
        ),
        relation: OBJECT_RELATIONS[operation.kind],
        resolution: resolved ? "resolved" : "candidate",
        evidence: inferredSemanticEvidenceAt(context.file, operation.location),
      });
    if (!resolved)
      addObjectUnknown(
        context,
        operation,
        operation.thisReceiver === undefined
          ? (target.slots[0] ?? occurrence)
          : occurrence,
        target,
      );
  }
}

const OBJECT_RELATIONS = {
  read: "reads-property",
  write: "writes-property",
  destructure: "destructures",
  spread: "spreads",
} as const;

interface ObjectTarget {
  readonly objectNode: JavaScriptSemanticGraphNode | null | undefined;
  readonly slots: readonly JavaScriptSemanticGraphNode[];
  readonly presence: JavaScriptSemanticSlotPresence;
  readonly receiverResolved: boolean;
  readonly slotApplicability: "resolved" | "unresolved";
}

const objectTarget = (
  context: SemanticFlowProjectionContext,
  values: ReadonlyMap<string, JavaScriptSemanticValue>,
  operation: JavaScriptSemanticObjectOperation,
): ObjectTarget => {
  const { thisReceiver, propertyPath } = operation;
  if (thisReceiver?.kind === "instance" && propertyPath !== null) {
    const slots = thisReceiver.ids.flatMap((instanceReceiverId) => {
      const slot = semanticPropertySlot(
        context,
        { instanceReceiverId },
        propertyPath,
        {
          name: propertyPath[0] ?? "",
          presence: "unknown-coverage",
          value: {
            status: "unknown",
            reason:
              "Runtime presence and value are unknown for this abstract instance slot.",
          },
        },
      );
      return slot === null ? [] : [slot];
    });
    const receiverResolved = thisReceiver.reason === undefined;
    return {
      objectNode: undefined,
      slots,
      presence: "unknown-coverage",
      receiverResolved,
      slotApplicability: receiverResolved ? "resolved" : "unresolved",
    };
  }
  const binding =
    operation.objectBindingId === null
      ? undefined
      : context.bindingNodes.get(operation.objectBindingId);
  const value =
    operation.objectBindingId === null
      ? undefined
      : values.get(operation.objectBindingId);
  if (
    operation.objectBindingId === null ||
    operation.propertyPath === null ||
    value === undefined
  )
    return {
      objectNode: binding,
      slots: [],
      presence: "unknown-coverage",
      receiverResolved: false,
      slotApplicability: "unresolved",
    };
  const fact = semanticSlotAtPath(value, operation.propertyPath);
  if (operation.propertyPath.length === 0)
    return {
      objectNode: binding,
      slots: [],
      presence: fact.presence,
      receiverResolved: semanticContainer(value) !== null,
      slotApplicability: "unresolved",
    };
  const slot = semanticPropertySlot(
    context,
    operation.objectBindingId,
    operation.propertyPath,
    fact,
  );
  const receiver = semanticSlotAtPath(
    value,
    operation.propertyPath.slice(0, -1),
  );
  return {
    objectNode: slot,
    slots: slot === null ? [] : [slot],
    slotApplicability: "resolved",
    presence: operation.sourcePresence ?? fact.presence,
    receiverResolved:
      receiver.presence === "present" &&
      semanticContainer(receiver.value) !== null,
  };
};

const objectRelationEnds = (
  context: SemanticFlowProjectionContext,
  operation: JavaScriptSemanticObjectOperation,
  occurrence: JavaScriptSemanticGraphNode | null,
  slot: JavaScriptSemanticGraphNode | null,
  objectNode: ObjectTarget["objectNode"],
) => {
  switch (operation.kind) {
    case "read":
      return { source: slot, target: occurrence };
    case "write":
      return { source: occurrence, target: slot };
    case "destructure":
      return {
        source: slot,
        target:
          operation.targetBindingId === null
            ? undefined
            : context.bindingNodes.get(operation.targetBindingId),
      };
    case "spread":
      return { source: objectNode, target: occurrence };
  }
};

const addObjectOccurrence = (
  context: SemanticFlowProjectionContext,
  operation: JavaScriptSemanticObjectOperation,
  slotApplicability: ObjectTarget["slotApplicability"],
): JavaScriptSemanticGraphNode | null =>
  retainSemanticGraphNode(context.state, context.file, {
    kind: "expression",
    roleKey: operation.objectOperationId,
    location: operation.location,
    label:
      operation.propertyPath === null
        ? operation.kind
        : `${operation.kind}:${semanticPropertyPointer(operation.propertyPath)}`,
    functionNodeId:
      operation.ownerCallableId === null
        ? null
        : (context.callableNodes.get(operation.ownerCallableId)?.node_id ??
          null),
    properties: {
      operation_kind: operation.kind,
      property_path:
        operation.propertyPath === null ? null : [...operation.propertyPath],
      property_slot_resolution: slotApplicability,
    },
  });

const addObjectUnknown = (
  context: SemanticFlowProjectionContext,
  operation: JavaScriptSemanticObjectOperation,
  node: JavaScriptSemanticGraphNode | null,
  target: Pick<ObjectTarget, "presence" | "receiverResolved" | "slots">,
): void => {
  const relation = OBJECT_RELATIONS[operation.kind];
  const receiverDetail =
    operation.thisReceiver === undefined
      ? `its receiver is ${target.receiverResolved ? "a retained container" : "unresolved or not a retained container"}`
      : `its this receiver is uncertain (${operation.thisReceiver.reason ?? "incomplete property access"})`;
  addSemanticGraphUnknown(context.state, {
    node_id: node?.node_id ?? null,
    family: "object-flow",
    relation_kinds: [relation],
    reason: "ambiguous-target",
    detail: `Static ${operation.kind} property ${operation.propertyPath === null ? "path is unresolved" : semanticPropertyPointer(operation.propertyPath)} has ${target.presence} presence; ${receiverDetail}; operation coverage is ${operation.resolution}.`,
    candidate_node_ids:
      operation.thisReceiver !== undefined
        ? target.slots.map(({ node_id }) => node_id)
        : [],
    evidence: unknownSemanticEvidence(context.file, operation.location),
  });
};
