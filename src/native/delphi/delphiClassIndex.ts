import type { DelphiClass } from "../../domain/native/delphiVmt.js";

/**
 * Validated classes indexed once per inspection. A form binds a handler name
 * to the nearest class in its root's parent chain that publishes a method of
 * that name. All forms are answered together by one depth-first pass over the
 * class tree that keeps, per lowercase name, a stack of the declaring classes
 * on the current path, so the work is linear in the classes, their published
 * methods (bounded by `max_published_members`) and the names the forms look
 * up (bounded by `max_form_properties`), however the forms share classes and
 * names.
 */
export class DelphiClassIndex {
  readonly #classes: readonly DelphiClass[];
  /** Classes by name; null marks a name more than one class carries. */
  readonly #byName = new Map<string, DelphiClass | null>();

  constructor(classes: readonly DelphiClass[]) {
    this.#classes = classes;
    for (const entry of classes)
      this.#byName.set(entry.name, this.#byName.has(entry.name) ? null : entry);
  }

  /** The one validated class a form's root object names; ambiguous names bind nothing. */
  formClass(name: string | null): DelphiClass | undefined {
    return name === null ? undefined : (this.#byName.get(name) ?? undefined);
  }

  /**
   * For each query, the RVA of each lowercase name's nearest declaration in
   * `root` and its resolved ancestors; a name nothing in the chain declares
   * is unresolved. The chain ends at an incomplete method table, an unresolved
   * parent, or where a parent
   * cycle returns to a class already in it.
   */
  nearestDeclarations(
    queries: readonly {
      readonly root: DelphiClass;
      readonly names: ReadonlySet<string>;
    }[],
  ): Map<string, number>[] {
    const answers = queries.map(() => new Map<string, number>());
    if (queries.length === 0) return answers;
    const tree = this.#tree();
    const asked = new Map<
      number,
      { names: ReadonlySet<string>; into: Map<string, number> }[]
    >();
    for (const [position, { root, names }] of queries.entries()) {
      const node = tree.nodeOf.get(root)!;
      const list = asked.get(node);
      const entry = { names, into: answers[position]! };
      if (list === undefined) asked.set(node, [entry]);
      else list.push(entry);
    }
    const stacks = new Map<string, number[]>();
    // Iterative so a deep chain cannot overflow the call stack: a node is
    // entered when pushed with `entered` false and left when popped again.
    const pending: { node: number; entered: boolean }[] = tree.roots.map(
      (node) => ({ node, entered: false }),
    );
    while (pending.length > 0) {
      const step = pending.pop()!;
      const declared = tree.methods[step.node]!;
      if (step.entered) {
        for (const key of declared.keys()) stacks.get(key)!.pop();
        continue;
      }
      for (const [key, rva] of declared) {
        const stack = stacks.get(key);
        if (stack === undefined) stacks.set(key, [rva]);
        else stack.push(rva);
      }
      for (const { names, into } of asked.get(step.node) ?? [])
        for (const key of names) {
          const stack = stacks.get(key);
          if (stack !== undefined && stack.length > 0)
            into.set(key, stack.at(-1)!);
        }
      pending.push({ node: step.node, entered: true });
      for (const child of tree.children[step.node] ?? [])
        pending.push({ node: child, entered: false });
    }
    return answers;
  }

  /**
   * The parent forest with each class as a node. A class without a resolved
   * parent is a root. A parent cycle c0 -> c1 -> ... -> c(k-1) -> c0 is
   * unrolled into two copies, v0 -> ... -> v(2k-1) with v(2k-1) a root, and
   * each ci and the classes below it hang from vi: the chain from vi then
   * holds every cycle class at its distance from ci before any repeats, and a
   * repeated class is farther than its first copy, so it never wins.
   */
  #tree(): {
    nodeOf: Map<DelphiClass, number>;
    roots: number[];
    children: number[][];
    methods: Map<string, number>[];
  } {
    const byRva = new Map(this.#classes.map((entry) => [entry.vmt_rva, entry]));
    const parentOf = (entry: DelphiClass) => {
      // An unread method may override an ancestor. Keep the validated prefix,
      // but do not resolve other names across this uncertainty boundary.
      if (
        entry.tables.methods === "stopped" ||
        entry.tables.methods === "malformed"
      )
        return undefined;
      return entry.parent.status === "resolved"
        ? byRva.get(entry.parent.vmt_rva)
        : undefined;
    };
    const methods: Map<string, number>[] = [];
    const parents: (number | undefined)[] = [];
    const nodeOf = new Map<DelphiClass, number>();
    const declaredBy = new Map<DelphiClass, Map<string, number>>();
    const declarations = (entry: DelphiClass) => {
      let own = declaredBy.get(entry);
      if (own === undefined) {
        own = new Map();
        for (const method of entry.published_methods) {
          const key = method.name.toLowerCase();
          if (!own.has(key)) own.set(key, method.rva);
        }
        declaredBy.set(entry, own);
      }
      return own;
    };
    const add = (entry: DelphiClass) => {
      methods.push(declarations(entry));
      parents.push(undefined);
      return methods.length - 1;
    };
    for (const entry of this.#classes) nodeOf.set(entry, add(entry));
    // Each class has at most one parent, so following parents from every
    // unvisited class finds each cycle once.
    const state = new Map<DelphiClass, number>();
    for (const [walk, start] of this.#classes.entries()) {
      const path: DelphiClass[] = [];
      let current: DelphiClass | undefined = start;
      while (current !== undefined && !state.has(current)) {
        state.set(current, walk);
        path.push(current);
        current = parentOf(current);
      }
      if (current === undefined || state.get(current) !== walk) continue;
      const cycle = path.slice(path.indexOf(current));
      const copies = cycle.map(add);
      for (const [index, entry] of cycle.entries()) {
        const node = nodeOf.get(entry)!;
        parents[node] =
          index + 1 < cycle.length ? nodeOf.get(cycle[index + 1]!) : copies[0];
        if (index + 1 < cycle.length)
          parents[copies[index]!] = copies[index + 1];
      }
    }
    for (const entry of this.#classes) {
      const node = nodeOf.get(entry)!;
      if (parents[node] !== undefined) continue;
      const parent = parentOf(entry);
      if (parent !== undefined) parents[node] = nodeOf.get(parent);
    }
    const children: number[][] = [];
    const roots: number[] = [];
    for (const [node, parent] of parents.entries()) {
      if (parent === undefined) roots.push(node);
      else (children[parent] ??= []).push(node);
    }
    return { nodeOf, roots, children, methods };
  }
}
