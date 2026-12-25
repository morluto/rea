import type {
  JavaScriptModuleOrigin,
  JavaScriptSemanticIr,
} from "./javascriptSemanticIr.js";
import { UNKNOWN_REQUIRE_LOADER_REASON } from "./javascriptSemanticProvenance.js";

export interface JavaScriptModuleCallee {
  readonly specifier: string;
  readonly path: readonly (string | null)[];
  readonly other_paths?: readonly (readonly (string | null)[])[];
  readonly loader_authority?: "candidate";
  readonly wrapper?: "unverified";
  readonly replacement?: "possible";
  readonly identity?: "possible";
}

const withoutDefault = <Key extends string | null>(
  path: readonly Key[],
): readonly Key[] => (path[0] === "default" ? path.slice(1) : path);

const originPath = ({
  importedPath,
  resolutionMode,
  importSyntax,
}: JavaScriptModuleOrigin): readonly string[] =>
  resolutionMode === "require" && importSyntax !== true
    ? importedPath
    : withoutDefault(importedPath);

type SemanticBinding = JavaScriptSemanticIr["bindings"][number];

interface WrittenSlot {
  written: boolean;
  readonly members: Map<string, WrittenSlot>;
}

const emptySlot = (): WrittenSlot => ({ written: false, members: new Map() });

const childSlot = (
  slots: Map<string, WrittenSlot>,
  key: string,
): WrittenSlot => {
  const found = slots.get(key);
  if (found !== undefined) return found;
  const created = emptySlot();
  slots.set(key, created);
  return created;
};

const TRACKED_ORIGINS = 8;

const writtenMembers = (
  ir: Pick<JavaScriptSemanticIr, "objectOperations">,
  bindings: ReadonlyMap<string, SemanticBinding>,
) => {
  const roots = new Map<string, WrittenSlot>();
  const record = (root: string, path: readonly string[]) => {
    let slot = childSlot(roots, root);
    for (const key of path) slot = childSlot(slot.members, key);
    slot.written = true;
  };
  const widened = new Set<string>();
  for (const operation of ir.objectOperations) {
    const { kind, objectBindingId, requireOrigin, propertyPath } = operation;
    if (kind !== "write") continue;
    const path = propertyPath ?? operation.knownPathPrefix ?? [];
    if (objectBindingId !== null) record(objectBindingId, path);
    const origins =
      requireOrigin !== undefined
        ? [requireOrigin]
        : objectBindingId === null
          ? []
          : (bindings.get(objectBindingId)?.provenance.origins ?? []);
    if (origins.length <= TRACKED_ORIGINS)
      for (const origin of origins)
        record(origin.specifier, [...originPath(origin), ...path]);
    else if (objectBindingId !== null && !widened.has(objectBindingId)) {
      widened.add(objectBindingId);
      for (const origin of origins)
        record(origin.specifier, originPath(origin));
    }
    if (operation.wrappedSpecifier !== undefined)
      record(operation.wrappedSpecifier, withoutDefault(path));
  }
  return (root: string, path: readonly (string | null)[]): boolean => {
    let slot = roots.get(root);
    for (const key of path) {
      if (slot === undefined || slot.written || key === null) break;
      slot = slot.members.get(key);
    }
    return slot?.written === true;
  };
};

const POSSIBLE = { replacement: "possible" } as const;

export const semanticModuleCallees = (
  ir: Pick<JavaScriptSemanticIr, "bindings" | "callSites" | "objectOperations">,
  preferred?: string,
): ReadonlyMap<string, JavaScriptModuleCallee> => {
  const bindings = new Map(
    ir.bindings.map((binding) => [binding.bindingId, binding]),
  );
  const written = writtenMembers(ir, bindings);
  const callees = new Map<string, JavaScriptModuleCallee>();
  const shared = new Map<string, readonly (readonly (string | null)[])[]>();
  const alternatives = (
    key: string,
    others: readonly JavaScriptModuleOrigin[],
    path: readonly (string | null)[],
  ) => {
    let found = shared.get(key);
    if (found === undefined) {
      found = others.map((other) => [...originPath(other), ...path]);
      shared.set(key, found);
    }
    return found;
  };
  for (const { callSiteId, calleeAccess } of ir.callSites) {
    if (calleeAccess === undefined) continue;
    const { bindingId, wrappedSpecifier, requireOrigin, path } = calleeAccess;
    if (wrappedSpecifier !== undefined) {
      callees.set(callSiteId, {
        specifier: wrappedSpecifier,
        path: withoutDefault(path),
        loader_authority: "candidate",
        wrapper: "unverified",
        ...((bindingId !== null && written(bindingId, path)) ||
        written(wrappedSpecifier, withoutDefault(path))
          ? POSSIBLE
          : {}),
      });
      continue;
    }
    let origin = requireOrigin;
    let uncertain = false;
    let others: readonly JavaScriptModuleOrigin[] = [];
    if (bindingId !== null) {
      const binding = bindings.get(bindingId);
      if (binding === undefined) continue;
      const { provenance, definitions } = binding;
      const { origins } = provenance;
      [origin = origins[0], ...others] = origins.filter(
        ({ specifier }) => specifier === preferred,
      );
      uncertain =
        origins.length > 1 ||
        (provenance.status !== "module" &&
          provenance.reason !== UNKNOWN_REQUIRE_LOADER_REASON) ||
        definitions.some(({ kind }) => kind === "assignment");
    }
    if (origin === undefined) continue;
    const member = [...originPath(origin), ...path];
    callees.set(callSiteId, {
      specifier: origin.specifier,
      path: member,
      ...(origin.loaderAuthority === "candidate"
        ? { loader_authority: "candidate" as const }
        : {}),
      ...((bindingId !== null && written(bindingId, path)) ||
      written(origin.specifier, member)
        ? POSSIBLE
        : {}),
      ...(uncertain ? { identity: "possible" as const } : {}),
      ...(others.length === 0
        ? {}
        : {
            other_paths: alternatives(
              JSON.stringify([bindingId, path]),
              others,
              path,
            ),
          }),
    });
  }
  return callees;
};
