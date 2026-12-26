import { describe, expect, it } from "vitest";

import {
  ADDED_EMPTY_REFERENCE_ROWS,
  BOOKMARK_TOGGLE_ROWS,
  ITEM_LOCATIONS,
  ITEM_REFERENCES_ROWS,
  ITEM_TAGS,
} from "../../../tests/fixtures/environmentStateItemWrites.js";
import { FILED_ROWS } from "../../../tests/fixtures/environmentStateDerivedValues.js";
import {
  objectBody,
  servedFrom,
} from "../../../tests/fixtures/environmentStateServing.js";

describe("served item writes", () => {
  it("refuses an unknown tag atomically and resolves the parent and valid tags in caller order", () => {
    const items = servedFrom(ITEM_REFERENCES_ROWS);
    const before = items.snapshot();
    const parentId = ITEM_LOCATIONS[0]!.id;
    const tagIds = [ITEM_TAGS[1]!.id, ITEM_TAGS[0]!.id];
    const missing = "3b9f2a10-0009-4000-8000-000000000009";
    for (const ids of [[missing], [ITEM_TAGS[1]!.id, missing]]) {
      expect(
        items.refusal("post_items", { body: { name: "Mystery", tagIds: ids } })
          .message,
      ).toContain("tagIds");
      expect(items.snapshot()).toBe(before);
    }
    const body = items.answer("post_items", {
      body: {
        name: "Snow shovel",
        parentId,
        tagIds,
      },
    }).body;
    expect(body).toMatchObject({
      name: "Snow shovel",
      parent: ITEM_LOCATIONS[0],
      tags: [ITEM_TAGS[1], ITEM_TAGS[0]],
    });
  });

  it("answers creates with no parent or tags whether the ids were omitted or sent empty", () => {
    const items = servedFrom(ITEM_REFERENCES_ROWS);
    expect(
      items.answer("post_items", { body: { name: "Spare fuse" } }).body,
    ).toMatchObject({
      name: "Spare fuse",
      parent: null,
      tags: [],
    });
    expect(
      items.answer("post_items", {
        body: { name: "Spare bulb", parentId: null, tagIds: [] },
      }).body,
    ).toMatchObject({ name: "Spare bulb", parent: null, tags: [] });
  });

  it("answers a create leaving out a parent the first create left out with none, and one sending null with null", () => {
    const items = servedFrom(ADDED_EMPTY_REFERENCE_ROWS);
    const left = objectBody(
      items.answer("post_items", { body: { name: "Spare fuse" } }).body,
    );
    expect(left).toMatchObject({ name: "Spare fuse" });
    expect(Object.hasOwn(left, "parent")).toBe(false);
    expect(
      items.answer("post_items", {
        body: { name: "Spare bulb", parentId: null },
      }).body,
    ).toMatchObject({ name: "Spare bulb", parent: null });
    expect(
      items.answer("post_items", {
        body: { name: "Spare cord", parentId: ITEM_LOCATIONS[0]!.id },
      }).body,
    ).toMatchObject({ name: "Spare cord", parent: ITEM_LOCATIONS[0] });
  });

  it("refuses a create naming no shelf when every recorded create named one", () => {
    const books = servedFrom(FILED_ROWS);
    expect(
      books.refusal("post_books", { body: { name: "Loose", shelf_id: null } }),
    ).toMatchObject({ message: expect.stringContaining("shelf_id") });
  });
});

describe("editor stamps", () => {
  it.each([
    ["PATCH", "variable", null, []],
    ["PATCH", "variable", "Ada", []],
    ["PATCH", "fixed", null, ["7"]],
    ["PATCH", "fixed", "Ada", ["7", undefined]],
    ["PUT", "variable", null, []],
    ["PUT", "variable", "Ada", []],
    ["PUT", "fixed", null, ["7"]],
    ["PUT", "fixed", "Ada", ["7"]],
  ] as const)(
    "%s with a %s editor ID and prior name %s",
    (method, kind, prior, accepted) => {
      const before = {
        id: 1,
        title: "Sun",
        createdByName: "Ada",
        lastModifiedByName: prior,
        ...(kind === "variable" ? { modifiedById: "2" } : {}),
      };
      const body = { title: "Moon", modifiedById: "7" };
      const after = {
        ...before,
        title: body.title,
        lastModifiedByName: "Ada",
        ...(kind === "variable" ? { modifiedById: "7" } : {}),
      };
      const books = servedFrom([
        ["GET", "/api/books", [before]],
        ["GET", "/api/books/1", before],
        [method, "/api/books/1", after, 200, body],
        ["GET", "/api/books/1", after],
        ["GET", "/api/books", [after]],
      ]);
      const tool = `${method.toLowerCase()}_books_by_id`;
      if (kind === "variable")
        expect(books.state.writes.get(tool)).toMatchObject({
          served: false,
          reason: "unexplained-change",
        });
      for (const id of ["7", undefined, "8"] as const) {
        books.store.reset();
        const writes = accepted.some((value) => value === id);
        const sent = {
          title: "Star",
          ...(id === undefined ? {} : { modifiedById: id }),
        };
        const result = books.call(tool, { id: "1", body: sent });
        const context = `editor ${id ?? "omitted"}`;
        if (kind === "fixed") expect(result.ok, context).toBe(writes);
        expect(
          books.answer("get_books_by_id", { id: "1" }).body,
          context,
        ).toEqual(writes ? { ...after, title: "Star" } : before);
      }
    },
  );

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "checks the merged stamp when the first PATCH sends the ID (%s) and the second does (%s)",
    (first, second) => {
      const before = {
        id: 1,
        title: "Sun",
        createdByName: "Ada",
        lastModifiedByName: null,
      };
      const after = { ...before, title: "Moon", lastModifiedByName: "Ada" };
      const later = { ...after, title: "Sky" };
      const body = (title: string, editor: boolean) => ({
        title,
        shelfId: "3",
        ...(editor ? { modifiedById: "7" } : {}),
      });
      const books = servedFrom([
        ["GET", "/api/books", [before]],
        ["GET", "/api/books/1", before],
        ["PATCH", "/api/books/1", after, 200, body("Moon", first)],
        ["GET", "/api/books/1", after],
        ["PATCH", "/api/books/1", later, 200, body("Sky", second)],
        ["GET", "/api/books/1", later],
        ["GET", "/api/books", [later]],
      ]);
      const tool = "patch_books_by_id";
      const editor = first || second;
      expect(books.state.writes.get(tool)).toMatchObject({
        served: true,
        body: { required: editor ? ["modifiedById"] : [] },
      });
      const read = () => books.answer("get_books_by_id", { id: "1" }).body;
      if (editor) {
        books.refusal(tool, { id: "1", body: { title: "Star" } });
        books.refusal(tool, {
          id: "1",
          body: { title: "Star", modifiedById: "8" },
        });
        expect(read()).toEqual(before);
      }
      books.answer(tool, {
        id: "1",
        body: { title: "Star", ...(editor ? { modifiedById: "7" } : {}) },
      });
      expect(read()).toEqual({ ...after, title: "Star" });
    },
  );
});

it("flips an entry's flag on each body-less call", () => {
  const entries = servedFrom(BOOKMARK_TOGGLE_ROWS);
  const starred = () =>
    objectBody(entries.answer("get_entries_by_id", { id: "2" }).body)[
      "starred"
    ];
  expect(starred()).toBe(false);
  expect(
    entries.answer("put_entries_bookmark_by_id", { id: "2" }),
  ).toMatchObject({
    status: 204,
    state: { source: "state", view: "update", id: "2" },
  });
  expect(starred()).toBe(true);
  entries.answer("put_entries_bookmark_by_id", { id: "2" });
  expect(starred()).toBe(false);
});
