import { expect, it } from "vitest";

import type { EnvironmentState } from "./environmentState.js";
import { parseStateDocument } from "./environmentStateDocument.js";

const book = {
  collection_template: "/books",
  id_field: "id",
  id_basis: "field-name" as const,
  init_before_ordinal: null,
  volatile_fields: [],
};

const stateWith = (types: EnvironmentState["types"]): EnvironmentState => ({
  evidenceId: "sample",
  types,
  views: new Map(),
  entities: [],
  documents: [],
  writes: new Map(),
  writeClock: null,
});

const documentWith = (types: string[]) => ({
  rea_state: {
    version: 1,
    entities: types.map((type, id) => ({
      type,
      collection: type,
      id: String(id),
      fields: { id },
    })),
    documents: [],
  },
});

it("reads unrelated templates once for a batch and skips them for an empty list", () => {
  let reads = 0;
  const state = stateWith([
    {
      ...book,
      get collection_template() {
        reads += 1;
        return "/authors";
      },
    },
    book,
  ]);
  const empty = parseStateDocument(state, {
    rea_state: {
      version: 1,
      entities: [],
      documents: [{ tool: "missing", path: "/missing", value: null }],
    },
  });
  if (empty.ok) throw new Error("Expected an unknown document to be refused");
  expect(empty.error.issues[0]?.path).toEqual([
    "rea_state",
    "documents",
    0,
    "tool",
  ]);
  expect(reads).toBe(0);

  const parsed = parseStateDocument(
    state,
    documentWith(Array.from({ length: 128 }, () => "/books")),
  );
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.entities).toHaveLength(128);
  expect(reads).toBe(1);
});

it("keeps the first matching type and reports the first unknown type", () => {
  const state = stateWith([book, { ...book, id_field: "other" }]);
  const parsed = parseStateDocument(
    state,
    documentWith(["/books", "/unknown"]),
  );
  if (parsed.ok) throw new Error("Expected an unknown type to be refused");
  expect(parsed.error.issues).toMatchObject([
    { path: ["rea_state", "entities", 1, "type"], reason: "invalid_value" },
  ]);
});
