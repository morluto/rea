import { expect, it } from "vitest";

import {
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "../../../tests/fixtures/analysisView.js";
import {
  FIRST_BOOK,
  environmentStateViewOf,
} from "../../../tests/fixtures/environmentStateWrites.js";

import { Budget } from "../budget.js";
import {
  retainCreateExemplar,
  retainFixed,
} from "./environmentStateWriteEffects.js";

const representationRefused = new Error(
  "Test representation allowance exhausted",
);
const retention = (budget: Budget) => ({
  retain: (bytes: number) => budget.charge(bytes, () => representationRefused),
});

it("reserves the fixed sent members a write plan keeps", () => {
  const sent = [{ sent: "x".repeat(10_000) }];
  const enough = new Budget(24_000);
  const empty = new Budget(0);
  retainFixed(retention(enough), sent);
  expect(enough.used).toBeGreaterThan(20_000);
  expect(() => retainFixed(retention(empty), sent)).toThrow(
    representationRefused,
  );
  retainFixed(retention(empty), []);
  expect(empty.used).toBe(0);
});

const createFacts = (
  body: { payload?: string } = {},
  held: readonly { id: string; payload: string }[] = [],
) => ({
  entity: { id: "new", url: "/new" },
  call: { path: "/items", pathValues: new Map<string, string>(), body },
  idField: "id",
  startMs: undefined,
  collection: held,
  type: held,
});

it("retains exemplars only after charging request facts and shared snapshot references", () => {
  const snapshot = { id: "held", payload: "p".repeat(65_536) };
  const input = createFacts(
    { payload: "x".repeat(10_000) },
    Array.from({ length: 1_000 }, () => snapshot),
  );
  const enough = new Budget(32_000);
  const short = new Budget(27_000);
  expect(retainCreateExemplar(retention(enough), input, [])).toBe(input);
  expect(enough.used).toBeGreaterThan(28_000);
  expect(() => retainCreateExemplar(retention(short), input, [])).toThrow(
    representationRefused,
  );
  expect(short.used).toBe(0);
});

it("reserves no exemplar when the rules already explain every string field", () => {
  const empty = new Budget(0);
  expect(
    retainCreateExemplar(retention(empty), createFacts(), [
      { field: "id", rule: "echo" },
      { field: "url", rule: "echo" },
    ]),
  ).toBeUndefined();
  expect(empty.used).toBe(0);
});

it.each([
  { fraction: "123456790", served: true, label: "one nanosecond later" },
  { fraction: "123456788", served: false, label: "one nanosecond earlier" },
  { fraction: "123456789", served: false, label: "the same instant" },
  { fraction: "124456789", served: true, label: "one millisecond later" },
])("checks an update clock at $label", ({ fraction, served }) => {
  const fields = Array.from({ length: 128 }, (_, i) => "clock" + i);
  const stamps = (value: string) =>
    Object.fromEntries(fields.map((key) => [key, value]));
  const initial = { ...FIRST_BOOK, ...stamps("2026-10-01T09:00:00Z") };
  const first = {
    ...initial,
    ...stamps("2026-10-17T18:00:03.123456789Z"),
    name: "Second title",
    updated_at: "2026-10-17T18:00:03.123456789Z",
  };
  const second = {
    ...first,
    ...stamps("2026-10-17T18:00:03.123456790Z"),
    name: "Third title",
    updated_at: `2026-10-17T18:00:03.${fraction}Z`,
  };
  const state = environmentStateViewOf(
    timedCaptureEvidence([
      ["GET", "/api/books", [initial]],
      ["GET", "/api/books/1", initial],
      ["PATCH", "/api/books/1", first, 200, { name: first.name }],
      ["GET", "/api/books/1", first],
      ["PATCH", "/api/books/1", second, 200, { name: second.name }],
      ["GET", "/api/books/1", second],
    ]),
  );
  expect(
    state.writes.find((plan) => plan.tool === "patch_books_by_id"),
  ).toMatchObject({
    served,
    reason: served ? null : "unexplained-change",
    checked_record_ordinals: served ? [3, 5] : [3],
    rules: expect.arrayContaining([
      {
        field: "updated_at",
        rule: "clock",
        format: { kind: "iso", separator: "T", fraction: 9, zone: "Z" },
      },
    ]),
  });
});

it.each([false, true])(
  "learns only after an unknown entity is observed again (update while unknown: %s)",
  (updateWhileUnknown) => {
    const initial = { ...FIRST_BOOK, revision: 1 };
    const observed = { ...initial, name: "Second title", revision: 2 };
    const final = { ...observed, name: "Third title" };
    const unknownCall: TimedCaptureRow[] = updateWhileUnknown
      ? [["PATCH", "/api/books/1", observed, 200, { name: observed.name }]]
      : [];
    const state = environmentStateViewOf(
      timedCaptureEvidence([
        ["GET", "/api/books", [initial]],
        ["GET", "/api/books/1", initial],
        ["POST", "/api/books/1/import", { queued: true }, 302, {}],
        ...unknownCall,
        ["GET", "/api/books/1", observed],
        ["PATCH", "/api/books/1", final, 200, { name: final.name }],
        ["GET", "/api/books/1", final],
      ]),
    );
    expect(
      state.writes.find((plan) => plan.tool === "patch_books_by_id"),
    ).toMatchObject({
      served: true,
      reason: null,
      exemplar_ordinal: updateWhileUnknown ? 5 : 4,
      checked_record_ordinals: [updateWhileUnknown ? 6 : 5],
      rules: [{ field: "name", rule: "echo" }],
    });
  },
);

it.each([
  { requestId: 1, ambiguous: false, served: true },
  { requestId: 2, ambiguous: false, served: true },
  { requestId: 1, ambiguous: true, served: false },
])(
  "uses the known identity field for response observation ($requestId, ambiguous: $ambiguous)",
  ({ requestId, ambiguous, served }) => {
    const changed = { ...FIRST_BOOK, name: "Second title" };
    const response = {
      request_id: requestId,
      data: changed,
      ...(ambiguous ? { other: changed } : {}),
    };
    const state = environmentStateViewOf(
      timedCaptureEvidence([
        ["GET", "/api/books", [FIRST_BOOK]],
        ["GET", "/api/books/1", FIRST_BOOK],
        ["PATCH", "/api/books/1", response, 200, { name: changed.name }],
        ["GET", "/api/books/1", changed],
      ]),
    );
    const plan = state.writes.find(
      (candidate) => candidate.tool === "patch_books_by_id",
    );
    expect(plan?.served).toBe(served);
    if (served)
      expect(plan).toMatchObject({
        observation: { ordinal: 2, pointer: "/data" },
        response: { ordinal: 2, shape: "entity", pointer: "/data" },
        checked_record_ordinals: [3],
      });
  },
);
