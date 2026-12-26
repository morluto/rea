import { describe, expect, it } from "vitest";

import type { TimedCaptureRow } from "../../../tests/fixtures/analysisView.js";
import {
  HELD_FIXED_TAG_ROWS,
  misshelvedRows,
  referencedCreateRows,
  shelvedRows,
} from "../../../tests/fixtures/environmentStateDerivedValues.js";
import { planOf } from "../../../tests/fixtures/environmentStateWrites.js";
import { mergedCreatePlan } from "./environmentStateWriteCreateCalls.js";
import { referencedValue } from "./environmentStateWriteReferences.js";
import type { FieldRule } from "./environmentStateWriteRules.js";

const createPlan = (rows: readonly TimedCaptureRow[], tool = "post_books") =>
  planOf(rows, tool);

const OPTIONAL_SHELF = {
  served: true,
  body: {
    accepted: ["name", "shelf"],
    required: ["name"],
    defaults: [{ member: "shelf", value: "general" }],
  },
  rules: expect.arrayContaining([{ field: "shelf", rule: "echo" }]),
};

describe("create plans learned from every call", () => {
  it("accepts a member a later create sends, stored as the earlier one's default when left out", () => {
    expect(
      createPlan(
        shelvedRows(
          { name: "Third Book" },
          { name: "Fourth Book", shelf: "rare" },
        ),
      ),
    ).toMatchObject(OPTIONAL_SHELF);
  });

  it("makes a member a later create leaves out optional, with the default that create stored", () => {
    expect(
      createPlan(
        shelvedRows(
          { name: "Third Book", shelf: "rare" },
          { name: "Fourth Book" },
        ),
      ),
    ).toMatchObject(OPTIONAL_SHELF);
  });

  it("withholds creates whose later call stores a left-out member otherwise than the default it learned", () => {
    expect(createPlan(misshelvedRows())).toMatchObject({
      served: false,
      reason: "unexplained-change",
    });
  });

  it.each([{ id: 2, name: "Map Room", floor: "upper" }, null])(
    "withholds a create whose sent reference contradicts its answer (%j)",
    (shelf) => {
      expect(createPlan(referencedCreateRows(shelf))).toMatchObject({
        served: false,
        reason: "unexplained-change",
      });
    },
  );

  it("accepts a later create whose sent reference agrees in a different object key order", () => {
    expect(
      createPlan(
        referencedCreateRows({ floor: "ground", name: "Main Hall", id: 1 }),
      ),
    ).toMatchObject({ served: true });
  });

  it("trims no clock a later create shows trimmed after a held entity showed it at a fixed width", () => {
    const plan = createPlan(HELD_FIXED_TAG_ROWS, "post_tags");
    expect(plan).toMatchObject({ served: false, reason: "unexplained-change" });
    expect(plan.rules).not.toContainEqual(
      expect.objectContaining({
        field: "updatedAt",
        format: expect.objectContaining({ trimmed: true }),
      }),
    );
  });

  it("serves no plan a later create contradicts by storing a member otherwise than sent", () => {
    expect(
      createPlan(
        shelvedRows(
          { name: "Third Book" },
          { name: "Fourth Book", shelf: "rare" },
          (sent) => sent.toUpperCase(),
        ),
      ),
    ).toMatchObject({ served: false, reason: "unexplained-change" });
  });
});

describe("merging a later create into a plan", () => {
  const body = (accepted: string[], required = accepted) => ({
    accepted,
    fixed: [],
    required,
    identity: null,
    kinds: [],
  });
  const plan = {
    rules: [
      { field: "id", rule: "identity", generator: "sequence" } as const,
      { field: "name", rule: "echo" } as const,
    ],
    body: body(["name"]),
  };
  const exemplar = { id: 3, name: "Third", shelf: "general" };
  const later = (
    overrides: Partial<Parameters<typeof mergedCreatePlan>[2]>,
  ) => ({
    entity: { id: 4, name: "Fourth", shelf: "rare" },
    body: { name: "Fourth", shelf: "rare" },
    rules: [...plan.rules, { field: "shelf", rule: "echo" } as const],
    contract: body(["name", "shelf"]),
    ...overrides,
  });

  it("preserves earlier defaults and member order across a wide repeated create", () => {
    const names = Array.from({ length: 2048 }, (_, i) => "field" + i);
    const defaults = names.map((member) => ({ member, value: "initial" }));
    const fields = Object.fromEntries(names.map((name) => [name, "initial"]));
    const rules = names.map((field) => ({ field, rule: "echo" as const }));
    const contract = { ...body(names, []), defaults };
    const result = mergedCreatePlan({ rules, body: contract }, fields, {
      entity: fields,
      body: fields,
      rules,
      contract,
    });
    expect(result?.body.accepted).toEqual(names);
    expect(result?.body.defaults).toEqual(defaults);
  });
  it("refuses a field neither call rules that holds another value, or a member one fixes and the other accepts", () => {
    expect(
      mergedCreatePlan(plan, exemplar, later({ rules: plan.rules })),
    ).toBeUndefined();
    expect(
      mergedCreatePlan(
        {
          ...plan,
          body: { ...body(["name"]), fixed: [{ member: "shelf", sent: "x" }] },
        },
        exemplar,
        later({}),
      ),
    ).toBeUndefined();
  });

  const reference: FieldRule = {
    field: "shelf",
    rule: "reference",
    member: "shelf_id",
    type: "/api/shelves",
    fields: ["id", "name"],
  };
  const shelved = (id: number, name: string) =>
    later({
      entity: { id, name, shelf: { id: 1, name: "Main" } },
      body: { name, shelf_id: 1 },
      rules: [...plan.rules, reference],
      contract: body(["name", "shelf_id"]),
    });
  const unshelved = (id: number, name: string, sent: object = {}) =>
    later({
      entity: { id, name },
      body: { name, ...sent },
      rules: plan.rules,
      contract: body(["name", ...Object.keys(sent)]),
    });
  const unshelvedExemplar = { id: 3, name: "Third" };

  it("keeps a reference whether its empty value is seen first or last", () => {
    const empty = later({
      entity: { id: 3, name: "Third", shelf: null },
      body: { name: "Third", shelf_id: null },
      rules: plan.rules,
      contract: {
        ...body(["name"]),
        fixed: [{ member: "shelf_id", sent: null }],
      },
    });
    const linked = shelved(4, "Fourth");
    for (const [first, second] of [
      [empty, linked],
      [linked, empty],
    ] as const) {
      const merged = mergedCreatePlan(
        { rules: first.rules, body: first.contract },
        first.entity,
        second,
      );
      expect(merged).toMatchObject({
        rules: expect.arrayContaining([reference]),
        body: {
          fixed: [],
          accepted: ["name", "shelf_id"],
          blank: [{ member: "shelf_id", sent: null }],
        },
      });
      expect(
        referencedValue(reference, empty.body, undefined, merged?.body.blank),
      ).toEqual({
        ok: true,
        value: null,
      });
    }
  });

  it("adds an optional reference and keeps it through later omission and return", () => {
    const merge = (
      prior: Parameters<typeof mergedCreatePlan>[0],
      call: ReturnType<typeof later>,
    ) => mergedCreatePlan(prior, unshelvedExemplar, call);
    const added = merge(plan, shelved(4, "Fourth"))!;
    expect(added).toMatchObject({
      rules: expect.arrayContaining([reference]),
      body: { accepted: ["name", "shelf_id"], required: ["name"] },
    });
    const omitted = merge(added, unshelved(5, "Fifth"));
    expect(omitted).toMatchObject({
      rules: expect.arrayContaining([reference]),
      body: { accepted: ["name", "shelf_id"], required: ["name"] },
    });
    expect(merge(omitted!, shelved(6, "Sixth"))).toMatchObject({
      rules: expect.arrayContaining([reference]),
    });
    expect(
      merge(added, unshelved(7, "Seventh", { shelf_id: 1 })),
    ).toBeUndefined();
  });
});

describe("merging a later create's made object", () => {
  const made = (counts: { member: string; start: number }[]): FieldRule => ({
    field: "subscription",
    rule: "made-object",
    clocks: ["created"],
    format: { kind: "iso", separator: "T", fraction: 0, zone: "Z" },
    own: ["entity_id"],
    counts,
  });
  const body = {
    accepted: ["title"],
    fixed: [],
    required: ["title"],
    identity: null,
    kinds: [],
  };
  const title: FieldRule = { field: "title", rule: "echo" };
  const subscription = (id: number, task: number) => ({
    id,
    entity: "task",
    entity_id: task,
    created: "2026-10-26T10:00:00Z",
  });
  const plan = { rules: [title, made([])], body };
  const exemplar = { title: "First", subscription: subscription(31, 20) };
  const later = {
    entity: { title: "Third", subscription: subscription(32, 22) },
    body: { title: "Third" },
    rules: [title, made([{ member: "id", start: 32 }])],
    contract: body,
  };
  const earlier = (accepted: number) => ({
    kept: new Set<string>(),
    clockOf: () => undefined,
    createCollections: Array.from({ length: accepted }, () => "/api/tasks"),
  });

  it("merges wide blank contracts in order with structural equality per member", () => {
    const held = Array.from({ length: 4096 }, (_, i) => ({
      member: "key" + i,
      sent: [],
    }));
    const extra = { member: "key0", sent: null };
    const added = [
      ...held.map(({ member }) => ({ member, sent: [] })),
      extra,
      extra,
    ];
    const merged = mergedCreatePlan(
      { ...plan, body: { ...body, blank: held } },
      exemplar,
      { ...later, contract: { ...body, blank: added } },
      earlier(1),
    );
    expect(merged?.body.blank).toEqual([...held, extra]);
  });
  it("counts a member only the later create shows while the exemplar is the one create accepted", () => {
    expect(
      mergedCreatePlan(plan, exemplar, later, earlier(1))?.rules,
    ).toContainEqual(made([{ member: "id", start: 31 }]));
  });

  it("uses the first prior count and keeps the later member order", () => {
    const held = made([
      { member: "id", start: 31 },
      { member: "serial", start: 4 },
      { member: "id", start: 99 },
    ]);
    const incoming = made([
      { member: "serial", start: 5 },
      { member: "id", start: 32 },
      { member: "id", start: 51 },
    ]);
    expect(
      mergedCreatePlan(
        { ...plan, rules: [title, held] },
        { ...exemplar, subscription: { ...exemplar.subscription, serial: 4 } },
        {
          ...later,
          entity: {
            ...later.entity,
            subscription: { ...later.entity.subscription, serial: 5 },
          },
          rules: [title, incoming],
        },
      )?.rules,
    ).toContainEqual(
      made([
        { member: "serial", start: 4 },
        { member: "id", start: 31 },
        { member: "id", start: 31 },
      ]),
    );
  });

  it("makes no count of a member creates past the exemplar held alike", () => {
    expect(mergedCreatePlan(plan, exemplar, later, earlier(2))).toBeUndefined();
  });
});
