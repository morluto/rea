import { createJsonValueByteSizer } from "../domain/jsonValueByteLength.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { Budget } from "../domain/budget.js";
import type { DecodedComponent } from "../domain/wasm/wasmComponent.js";
import type { ComponentSort } from "../domain/wasm/wasmComponentTypes.js";
import type {
  ComponentIndexSpaces,
  IndexOrigin,
} from "./WasmComponentIndexSpaces.js";
import {
  componentLimit,
  MAX_RELATIONSHIP_REPRESENTATION_BYTES,
} from "./WasmComponentReader.js";

export class RelationshipBudget {
  readonly #bytes = new Budget(MAX_RELATIONSHIP_REPRESENTATION_BYTES);
  readonly #measure = createJsonValueByteSizer();

  charge(fact: JsonValue): void {
    this.#bytes.charge(this.#measure(fact, this.#bytes.remaining), () =>
      componentLimit("relationship-bytes", this.#bytes.maximum),
    );
  }
}

type CoreBinding = DecodedComponent["lowers"][number]["satisfies"][number];
type Defining = { readonly index: number; readonly origin: IndexOrigin };
type DefinitionResolver = (
  sort: ComponentSort,
  index: number,
) => Defining | undefined;
type DefinitionLink = {
  readonly sort: ComponentSort;
  readonly index: number;
  readonly member?: string;
};
type InlineExports = Extract<IndexOrigin, { kind: "inline-exports" }>;
const unresolvedAlias = Symbol("unresolved component alias");
type Resolution = Defining | null | typeof unresolvedAlias;

const definingResolver = (spaces: ComponentIndexSpaces): DefinitionResolver => {
  const bySort = new Map<ComponentSort, Map<number, Resolution>>();
  const members = new WeakMap<InlineExports, Map<string, number>>();
  const cache = (sort: ComponentSort) => {
    let entries = bySort.get(sort);
    if (entries === undefined) {
      entries = new Map();
      bySort.set(sort, entries);
    }
    return entries;
  };
  const inlineMember = (
    instance: InlineExports,
    sort: ComponentSort,
    name: string,
  ): number | undefined => {
    let entries = members.get(instance);
    if (entries === undefined) {
      entries = new Map();
      for (const item of instance.exports) {
        const key = `${item.sort}:${item.name}`;
        if (!entries.has(key)) entries.set(key, item.index);
      }
      members.set(instance, entries);
    }
    return entries.get(`${sort}:${name}`);
  };

  return (startSort, startIndex) => {
    const start = cache(startSort);
    if (!start.has(startIndex)) {
      const pending: {
        readonly sort: ComponentSort;
        readonly definition: Defining;
        link: DefinitionLink;
      }[] = [];
      const visit = (sort: ComponentSort, index: number): void => {
        const origin = spaces.origin(sort, index);
        let link: DefinitionLink | undefined;
        if (origin?.kind === "export") link = { sort, index: origin.of };
        if (origin?.kind === "alias-export")
          link = {
            sort: "instance",
            index: origin.instance,
            member: origin.name,
          };
        if (origin?.kind === "alias-core-export")
          link = {
            sort: "core instance",
            index: origin.instance,
            member: origin.name,
          };
        if (origin === undefined) cache(sort).set(index, null);
        else if (link === undefined) cache(sort).set(index, { index, origin });
        else {
          cache(sort).set(index, unresolvedAlias);
          pending.push({ sort, definition: { index, origin }, link });
        }
      };
      visit(startSort, startIndex);
      for (
        let frame = pending.at(-1);
        frame !== undefined;
        frame = pending.at(-1)
      ) {
        const link = frame.link;
        const found = cache(link.sort).get(link.index);
        if (found === undefined) {
          visit(link.sort, link.index);
          continue;
        }
        let value = found;
        if (link.member !== undefined && found !== unresolvedAlias) {
          const target =
            found?.origin.kind === "inline-exports"
              ? inlineMember(found.origin, frame.sort, link.member)
              : undefined;
          if (target !== undefined) {
            frame.link = { sort: frame.sort, index: target };
            continue;
          }
          value = frame.definition;
        }
        cache(frame.sort).set(frame.definition.index, value);
        pending.pop();
      }
    }
    const result = start.get(startIndex);
    return result === unresolvedAlias ? undefined : (result ?? undefined);
  };
};

const append = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
};

const importKey = (module: string, name: string): string =>
  JSON.stringify([module, name]);

const moduleInterfaces = (
  component: DecodedComponent,
  resolveDefinition: DefinitionResolver,
) => {
  const imports = new Map<number, Set<string>>();
  const exports = new Map<number, Set<string>>();
  for (const module of component.core_modules) {
    if (module.index === null || module.interface.status !== "decoded")
      continue;
    imports.set(
      module.index,
      new Set(
        module.interface.imports
          .filter(({ type }) => type.kind === "func")
          .map(({ module: from, name }) => importKey(from, name)),
      ),
    );
    exports.set(
      module.index,
      new Set(
        module.interface.exports
          .filter(({ kind }) => kind === "func")
          .map(({ name }) => name),
      ),
    );
  }
  const lookup =
    (entries: ReadonlyMap<number, Set<string>>) => (index: number) => {
      const definition = resolveDefinition("core module", index);
      return definition === undefined
        ? undefined
        : entries.get(definition.index);
    };
  return { imports: lookup(imports), exports: lookup(exports) };
};

type ModuleInterfaces = ReturnType<typeof moduleInterfaces>;

const exportNamesByFunc = (
  component: DecodedComponent,
  definingFunc: (index: number) => Defining | undefined,
): Map<number, string[]> => {
  const names = new Map<number, string[]>();
  for (const { target, name } of component.exports) {
    if (target.sort !== "func") continue;
    const defining = definingFunc(target.index);
    if (defining !== undefined) append(names, defining.index, name);
  }
  return names;
};

const coreImportBindings = (
  component: DecodedComponent,
  interfaces: ModuleInterfaces,
  canonicalCoreFunc: (index: number) => number | undefined,
  canonicalCoreInstance: (index: number) => number | undefined,
  budget: RelationshipBudget,
): ((coreFunc: number) => CoreBinding[]) => {
  const providers = new Map<number, { instance: number; name: string }[]>();
  const consumers = new Map<
    number,
    { instance: number; module: number; argument: string }[]
  >();
  for (const instance of component.core_instances) {
    const index = instance.index;
    if (index === null) continue;
    if (instance.kind === "inline-exports") {
      for (const exported of instance.exports) {
        if (exported.sort !== "core func") continue;
        const defining = canonicalCoreFunc(exported.index);
        if (defining !== undefined)
          append(providers, defining, { instance: index, name: exported.name });
      }
    } else {
      for (const argument of instance.args) {
        const source = canonicalCoreInstance(argument.instance);
        if (source !== undefined)
          append(consumers, source, {
            instance: index,
            module: instance.module,
            argument: argument.name,
          });
      }
    }
  }
  return (coreFunc) => {
    const bindings: CoreBinding[] = [];
    for (const provider of providers.get(coreFunc) ?? [])
      for (const consumer of consumers.get(provider.instance) ?? []) {
        const declared = interfaces.imports(consumer.module);
        const binding: CoreBinding = {
          core_instance: consumer.instance,
          core_module: consumer.module,
          import_module: consumer.argument,
          import_name: provider.name,
          declared_by_module:
            declared === undefined
              ? null
              : declared.has(importKey(consumer.argument, provider.name)),
        };
        budget.charge(binding);
        bindings.push(binding);
      }
    return bindings;
  };
};

const coreSource = (
  resolveDefinition: DefinitionResolver,
  interfaces: ModuleInterfaces,
  coreFunc: number,
): DecodedComponent["lifts"][number]["core_source"] => {
  const origin = resolveDefinition("core func", coreFunc)?.origin;
  if (origin?.kind !== "alias-core-export") return null;
  const instance = resolveDefinition("core instance", origin.instance)?.origin;
  const module = instance?.kind === "core-instantiate" ? instance.module : null;
  const declared = module === null ? undefined : interfaces.exports(module);
  return {
    core_instance: origin.instance,
    name: origin.name,
    core_module: module,
    declared_by_module:
      declared === undefined ? null : declared.has(origin.name),
  };
};

const componentSource = (
  definingFunc: (index: number) => Defining | undefined,
  definingInstance: (index: number) => Defining | undefined,
  func: number,
): DecodedComponent["lowers"][number]["component_source"] => {
  const defining = definingFunc(func);
  if (defining?.origin.kind === "import")
    return { kind: "import", name: defining.origin.name };
  if (defining?.origin.kind !== "alias-export") return null;
  const instance = definingInstance(defining.origin.instance);
  return {
    kind: "instance-export",
    instance: defining.origin.instance,
    name: defining.origin.name,
    instance_import:
      instance?.origin.kind === "import" ? instance.origin.name : null,
  };
};

export const resolveCanonRelationships = (
  component: DecodedComponent,
  spaces: ComponentIndexSpaces,
  budget: RelationshipBudget,
): Pick<DecodedComponent, "lifts" | "lowers"> => {
  const resolveDefinition = definingResolver(spaces);
  const definingFunc = (index: number) => resolveDefinition("func", index);
  const definingInstance = (index: number) =>
    resolveDefinition("instance", index);
  const canonicalCoreFunc = (index: number) =>
    resolveDefinition("core func", index)?.index;
  const canonicalCoreInstance = (index: number) =>
    resolveDefinition("core instance", index)?.index;
  const interfaces = moduleInterfaces(component, resolveDefinition);
  const exportedAs = exportNamesByFunc(component, definingFunc);
  const bindingsOf = coreImportBindings(
    component,
    interfaces,
    canonicalCoreFunc,
    canonicalCoreInstance,
    budget,
  );
  const lifts: DecodedComponent["lifts"] = [];
  const lowers: DecodedComponent["lowers"] = [];
  for (const [position, canon] of component.canons.entries()) {
    if (
      canon.kind === "lift" &&
      canon.core_func !== undefined &&
      canon.type !== undefined
    ) {
      const func = canon.defines.index;
      const lift: DecodedComponent["lifts"][number] = {
        canon: position,
        func,
        core_func: canon.core_func,
        type: canon.type,
        core_source: coreSource(resolveDefinition, interfaces, canon.core_func),
        exported_as: func === null ? [] : (exportedAs.get(func) ?? []),
      };
      budget.charge(lift);
      lifts.push(lift);
    }
    if (canon.kind === "lower" && canon.func !== undefined) {
      const coreFunc = canon.defines.index;
      const lower: DecodedComponent["lowers"][number] = {
        canon: position,
        func: canon.func,
        core_func: coreFunc,
        component_source: componentSource(
          definingFunc,
          definingInstance,
          canon.func,
        ),
        satisfies: [],
      };
      budget.charge(lower);
      if (coreFunc !== null) lower.satisfies = bindingsOf(coreFunc);
      lowers.push(lower);
    }
  }
  return { lifts, lowers };
};
