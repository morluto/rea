import { expect, it } from "vitest";

import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";
import { javaScriptSemanticQueryInputSchema } from "../../domain/javascript/javascriptSemanticQuerySchemas.js";

const CLASS = `
  class Game {
    constructor() { this.speed = 6; }
    update() { return this.speed; }
  }
`;
const PROTOTYPE = `
  function Game() { this.speed = 6; }
  Game.prototype.update = function () { return this.speed; };
`;
const PROTOTYPE_LITERAL = `
  const Game = function () { this["speed"] = 6; };
  Game.prototype = { update() { return (() => this.speed)(); } };
`;
const NAMED_PROTOTYPE_METHOD = `
  function Game() { this.speed = 6; }
  function update() { return this.speed; }
  Game.prototype.update = update;
`;

const propertyFlow = (source: string) => {
  const graph = graphForJavaScript(source);
  const slots = graph.nodes.filter(
    ({ kind, properties }) =>
      kind === "property-slot" && properties.name === "speed",
  );
  const slotIds = new Set(slots.map(({ node_id }) => node_id));
  const relations = graph.relations.filter(
    ({ relation, source_node_id, target_node_id }) =>
      (relation === "reads-property" && slotIds.has(source_node_id)) ||
      (relation === "writes-property" && slotIds.has(target_node_id)),
  );
  return { graph, slots, relations };
};

it.each([
  ["class", CLASS],
  ["direct prototype assignment", PROTOTYPE],
  ["prototype literal and lexical arrow", PROTOTYPE_LITERAL],
  ["named prototype method", `${NAMED_PROTOTYPE_METHOD} new Game().update();`],
  [
    "another method extracted from the prototype",
    `${CLASS} const { prototype: { other } } = Game; new Game().update();`,
  ],
  [
    "receiver-preserving call",
    `${CLASS} const game = new Game(); game.update();`,
  ],
  [
    "unrelated computed method key",
    `${CLASS} const game = new Game(); const key = "other"; game[key]; game.update();`,
  ],
  [
    "unrelated computed constructor member",
    `${CLASS}
     class Other {}
     const classes = { Game, Other };
     const key = "Other";
     class Child extends classes[key] {}
     new Game().update();`,
  ],
  [
    "a scalar argument selected from an object that also holds a callback",
    `${NAMED_PROTOTYPE_METHOD} dispatch({ update, speed: 99 }.speed); new Game().update();`,
  ],
  [
    "receiver-preserving member call",
    `${CLASS} const holder = { game: new Game() }; holder.game.update();`,
  ],
  [
    "receiver-preserving template tag",
    `${CLASS} const game = new Game(); game.update\`tick\`;`,
  ],
  [
    "receiver-preserving private method call",
    `class Game {
       constructor() { this.speed = 6; }
       #read() { return this.speed; }
       ["#read"]() {}
       update() { return this.#read(); }
     }
     const game = new Game();
     game["#read"];
     game[key];
     game.update();`,
  ],
  [
    "instance accessors",
    `class Game {
       constructor() { this.speed = 6; }
       get update() { return this.speed; }
       set update(value) { this.speed = value; }
     }
     const game = new Game(); game.update = 7; game.update;`,
  ],
])("connects constructor writes and method reads for %s", (_label, source) => {
  const { graph, slots, relations } = propertyFlow(source);
  expect(slots).toHaveLength(1);
  expect(slots[0]?.properties).toMatchObject({
    instance_receiver_id: expect.any(String),
    object_binding_id: null,
    presence: "unknown-coverage",
    value_status: "unknown",
  });
  const read = relations.find(({ relation }) => relation === "reads-property");
  expect(read?.resolution).toBe("resolved");
  expect(relations.every(({ resolution }) => resolution === "resolved")).toBe(
    true,
  );
  const trace = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id: read?.target_node_id },
      direction: "backward-provenance",
      allowed_relations: ["reads-property", "writes-property"],
    }),
  );
  expect(trace.relations).toHaveLength(relations.length);
  expect(trace.relations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relation: "reads-property",
        resolution: "resolved",
      }),
      expect.objectContaining({
        relation: "writes-property",
        resolution: "resolved",
      }),
    ]),
  );
  expect(trace.nodes.map(({ label }) => label)).toEqual(
    expect.arrayContaining(["read:/speed", "speed", "write:/speed"]),
  );
});

it.each([
  ["call", `${CLASS} Game.prototype.update.call(other);`],
  [
    "apply",
    `${PROTOTYPE} const game = new Game(); game.update.apply(other, []);`,
  ],
  [
    "bind",
    `${CLASS} const game = new Game(); const alias = game; alias.update.bind(other)();`,
  ],
  ["detachment", `${CLASS} const read = new Game().update; read();`],
  ["destructuring", `${CLASS} const { update } = new Game(); update();`],
  [
    "prototype destructuring",
    `${CLASS} const { prototype: { update } } = Game; update.call({ speed: 99 });`,
  ],
  [
    "prototype destructuring assignment",
    `${PROTOTYPE} let read; ({ prototype: { update: read } } = Game); read();`,
  ],
  [
    "detached named method",
    `${NAMED_PROTOTYPE_METHOD} const read = update; read();`,
  ],
  [
    "rebound named method",
    `${NAMED_PROTOTYPE_METHOD} update.call({ speed: 99 });`,
  ],
  [
    "rebound named method through a computed key",
    `${NAMED_PROTOTYPE_METHOD}
     const key = "call";
     update[key]({ speed: 99 });`,
  ],
  [
    "named method accessed through an unknown invocation key",
    `${NAMED_PROTOTYPE_METHOD} update[key]({ speed: 99 });`,
  ],
  [
    "subclass through a computed constructor member",
    `${CLASS}
     const classes = { Game };
     const key = "Game";
     class Child extends classes[key] {}
     new Child().update();`,
  ],
  [
    "subclass through an unresolved constructor member",
    `${CLASS}
     const classes = { Game };
     class Child extends classes[key] {}
     new Child().update();`,
  ],
  [
    "rebound instance member",
    `${CLASS} const holder = { game: new Game() }; holder.game.update.call({ speed: 99 });`,
  ],
  [
    "rebound destructured instance alias",
    `${CLASS} const holder = { game: new Game() }; const { game } = holder; game.update.call({ speed: 99 });`,
  ],
  [
    "named method passed as a callback",
    `${NAMED_PROTOTYPE_METHOD} [1].map(update, { speed: 99 });`,
  ],
  [
    "named method passed to a constructor",
    `${NAMED_PROTOTYPE_METHOD}
     class Dispatch { constructor(fn) { fn.call({ speed: 99 }); } }
     new Dispatch(update);`,
  ],
  [
    "named method passed in an ordinary argument object",
    `${NAMED_PROTOTYPE_METHOD}
     function dispatch(options) { options.update(); }
     dispatch({ update, speed: 99 });`,
  ],
  [
    "instance method detached through a function parameter",
    `${CLASS}
     function detach(game) { return game.update; }
     const read = detach(new Game());
     read.call({ speed: 99 });`,
  ],
  [
    "named method passed in spread callback arguments",
    `${NAMED_PROTOTYPE_METHOD} [1].map(...[update, { speed: 99 }]);`,
  ],
  [
    "named method passed in a spread argument alias",
    `${NAMED_PROTOTYPE_METHOD} const args = [update, { speed: 99 }]; [1].map(...args);`,
  ],
  [
    "named method used as a template tag",
    `${NAMED_PROTOTYPE_METHOD} update\`tick\`;`,
  ],
  [
    "private method extracted from an instance",
    `class Game {
       constructor() { this.speed = 6; }
       #read() { return this.speed; }
       expose() { return this.#read; }
     }
     const read = new Game().expose();
     read.call({ speed: 99 });`,
  ],
  [
    "prototype getter",
    `class Game {
       constructor() { this.speed = 6; }
       get update() { return this.speed; }
     }
     Game.prototype.update;`,
  ],
  [
    "prototype setter",
    `class Game {
       constructor() { this.speed = 6; }
       get update() { return this.speed; }
       set update(value) { this.speed = this.speed + value; }
     }
     Game.prototype.update = 7;`,
  ],
  [
    "ambiguous named method definition",
    `function Game() { this.speed = 6; }
     function update() { return this.speed; }
     Game.prototype.update = flag ? update : other;
     new Game().update();`,
  ],
  ["prototype receiver", `${PROTOTYPE} Game.prototype.update();`],
])("retains candidate method reads for %s", (_label, source) => {
  const { graph, slots, relations } = propertyFlow(source);
  expect(slots).toHaveLength(1);
  const read = relations.find(
    ({ relation, resolution }) =>
      relation === "reads-property" && resolution === "candidate",
  );
  expect(read?.resolution).toBe("candidate");
  const trace = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id: read?.target_node_id },
      direction: "backward-provenance",
    }),
  );
  expect(trace.nodes.map(({ label }) => label)).not.toContain("write:/speed");
  expect(trace.relations).not.toContainEqual(read);
  expect(trace.unknowns).toContainEqual(
    expect.objectContaining({
      node_id: read?.target_node_id,
      family: "object-flow",
      candidate_node_ids: [slots[0]?.node_id],
      detail: expect.stringContaining("this receiver is uncertain"),
    }),
  );
});

it("retains both constructor slots for a method installed on two prototypes", () => {
  const { graph, slots, relations } = propertyFlow(`
    class Game { constructor() { this.speed = 6; } }
    class Child extends Game { constructor() { super(); this.speed = 7; } }
    function update() { return this.speed; }
    Game.prototype.update = update;
    Child.prototype.update = update;
  `);
  const read = graph.nodes.find(({ label }) => label === "read:/speed");
  const slotIds = slots.map(({ node_id }) => node_id).sort();
  expect(slotIds).toHaveLength(2);
  const reads = relations.filter(
    ({ relation }) => relation === "reads-property",
  );
  expect(reads.map(({ source_node_id }) => source_node_id).sort()).toEqual(
    slotIds,
  );
  expect(reads).toMatchObject(
    slotIds.map(() => ({
      target_node_id: read?.node_id,
      resolution: "candidate",
    })),
  );
  expect(graph.unknowns).toContainEqual(
    expect.objectContaining({
      node_id: read?.node_id,
      family: "object-flow",
      candidate_node_ids: slotIds,
      detail: expect.stringContaining("this receiver is uncertain"),
    }),
  );
});

it.each([
  [
    "multiple allocations",
    `${CLASS} const first = new Game(); const second = new Game(); first.update(); second.update();`,
  ],
  [
    "subclasses",
    `${CLASS} class Child extends Game { update() { return this.speed; } }`,
  ],
  [
    "constructor passed as a callback",
    `${PROTOTYPE} const game = new Game(); [1].forEach(Game, { speed: 99 }); game.update();`,
  ],
  [
    "allocation-only constructor passed as a callback",
    `function Game() { this.speed = 6; this.speed++; }
     new Game();
     [1].forEach(Game, { speed: 99 });`,
  ],
  ["constructor rebinding", `${PROTOTYPE} Game.call(other);`],
  [
    "constructor member rebinding",
    `${PROTOTYPE} const holder = { Game }; holder.Game.call(other);`,
  ],
  [
    "constructor member call",
    `${PROTOTYPE} const holder = { Game }; holder.Game();`,
  ],
  [
    "multiple allocations through a constructor member",
    `${CLASS} const holder = { Game }; new Game().update(); new holder.Game().update();`,
  ],
  [
    "a subclass through a constructor member alias",
    `${CLASS} const holder = { Game }; class Child extends holder.Game {}`,
  ],
  [
    "a subclass through a binding for a constructor member",
    `${CLASS} const holder = { Game }; const Base = holder["Game"]; class Child extends Base {}`,
  ],
  ["detached constructor", `${PROTOTYPE} (0, Game)();`],
  [
    "an allocation in a factory",
    `${CLASS} function create() { return new Game(); } create(); create();`,
  ],
  [
    "an allocation in a loop",
    `${CLASS} for (const speed of [1, 2]) { new Game().update(); }`,
  ],
  [
    "a mixed allocation target",
    `${CLASS} const Ctor = flag ? Game : () => {}; new Ctor();`,
  ],
  [
    "a replacement receiver",
    `function Game() {
      this.speed = 6;
      return Object.create(Game.prototype);
    }
    Game.prototype.update = function () { return this.speed; };
    new Game().update();`,
  ],
])("keeps instance identity uncertain with %s", (_label, source) => {
  const { slots, relations, graph } = propertyFlow(source);
  expect(slots).toHaveLength(_label === "subclasses" ? 2 : 1);
  expect(relations.length).toBeGreaterThanOrEqual(2);
  expect(relations.every(({ resolution }) => resolution === "candidate")).toBe(
    true,
  );
  expect(
    graph.unknowns.some(({ detail }) =>
      detail.includes("this receiver is uncertain"),
    ),
  ).toBe(true);
});

it("keeps a prototype method on a partially resolved constructor candidate", () => {
  const { graph, slots, relations } = propertyFlow(`
    function Game() { this.speed = 6; }
    const Ctor = flag ? Game : () => {};
    Ctor.prototype.update = function () { return this.speed; };
  `);
  expect(slots).toHaveLength(1);
  expect(relations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relation: "reads-property",
        resolution: "candidate",
      }),
      expect.objectContaining({
        relation: "writes-property",
        resolution: "candidate",
      }),
    ]),
  );
  expect(graph.unknowns).toContainEqual(
    expect.objectContaining({
      family: "object-flow",
      detail: expect.stringContaining(
        "prototype assignment has an uncertain owner",
      ),
    }),
  );
});

it("keeps same-name constructors and the lexical control in distinct slots", () => {
  const { slots, relations } = propertyFlow(`
    ${CLASS}
    function scope() { ${PROTOTYPE} }
    const state = { speed: 8 };
    export const speed = state.speed;
  `);
  expect(slots).toHaveLength(3);
  const instanceIds = slots.flatMap(({ properties }) =>
    typeof properties.instance_receiver_id === "string"
      ? [properties.instance_receiver_id]
      : [],
  );
  expect(new Set(instanceIds).size).toBe(2);
  expect(
    slots.filter(
      ({ properties }) => typeof properties.object_binding_id === "string",
    ),
  ).toHaveLength(1);
  for (const { node_id } of slots) {
    expect(
      relations.filter(({ target_node_id }) => target_node_id === node_id),
    ).toHaveLength(1);
    expect(
      relations.filter(({ source_node_id }) => source_node_id === node_id),
    ).toHaveLength(1);
  }
});

it("keeps static, nested ordinary function, and dynamic accesses slotless", () => {
  const { graph, slots } = propertyFlow(`
    class Game {
      constructor() { this.speed = 6; }
      static read() { return this.speed; }
      nested() { return function () { return this.speed; }; }
      dynamic(key) { return this[key]; }
    }
  `);
  expect(slots).toHaveLength(1);
  const unresolved = graph.nodes.filter(
    ({ kind, properties }) =>
      kind === "expression" &&
      properties.property_slot_resolution === "unresolved",
  );
  expect(unresolved).toHaveLength(3);
  for (const { node_id } of unresolved)
    expect(graph.unknowns).toContainEqual(
      expect.objectContaining({
        node_id,
        family: "object-flow",
        detail: expect.stringContaining("this receiver is uncertain"),
      }),
    );
});
