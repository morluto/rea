import { describe, expect, it } from "vitest";

import {
  ADDED_EMPTY_REFERENCE_ROWS,
  BOOKMARK_TOGGLE_ROWS,
  ITEM_LOCATIONS,
  ITEM_REFERENCES_ROWS,
  ITEM_TAGS,
} from "../../../tests/fixtures/environmentStateItemWrites.js";
import { FILED_ROWS } from "../../../tests/fixtures/environmentStateDerivedValues.js";
import { servedFrom } from "../../../tests/fixtures/environmentStateServing.js";

describe("served item writes", () => {
  it("answers a create with the parent and tags its ids name, in the order sent", () => {
    const items = servedFrom(ITEM_REFERENCES_ROWS);
    expect(items.state.writes.get("post_items")).toMatchObject({
      served: true,
      rules: expect.arrayContaining([
        expect.objectContaining({
          field: "parent",
          rule: "reference",
          member: "parentId",
          type: "/api/locations",
        }),
        expect.objectContaining({
          field: "tags",
          rule: "reference",
          member: "tagIds",
          type: "/api/tags",
          many: true,
        }),
      ]),
    });
    const body = items.answer("post_items", {
      body: {
        name: "Snow shovel",
        parentId: ITEM_LOCATIONS[0]!["id"]!,
        tagIds: [ITEM_TAGS[1]!["id"]!, ITEM_TAGS[0]!["id"]!],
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
    expect(items.state.writes.get("post_items")).toMatchObject({
      served: true,
      rules: expect.arrayContaining([
        expect.objectContaining({
          field: "parent",
          rule: "reference",
          member: "parentId",
        }),
      ]),
    });
    const left = items.answer("post_items", { body: { name: "Spare fuse" } })
      .body as Record<string, unknown>;
    expect(left).toMatchObject({ name: "Spare fuse" });
    expect(Object.hasOwn(left, "parent")).toBe(false);
    expect(
      items.answer("post_items", {
        body: { name: "Spare bulb", parentId: null },
      }).body,
    ).toMatchObject({ name: "Spare bulb", parent: null });
    expect(
      items.answer("post_items", {
        body: { name: "Spare cord", parentId: ITEM_LOCATIONS[0]!["id"]! },
      }).body,
    ).toMatchObject({ name: "Spare cord", parent: ITEM_LOCATIONS[0] });
  });

  it("refuses a create naming no shelf when every recorded create named one", () => {
    const books = servedFrom(FILED_ROWS);
    expect(
      books.refusal("post_books", { body: { name: "Loose", shelf_id: null } }),
    ).toMatchObject({ message: expect.stringContaining("shelf_id") });
  });

  it("refuses a create naming a tag the environment does not hold", () => {
    const items = servedFrom(ITEM_REFERENCES_ROWS);
    expect(
      items.refusal("post_items", {
        body: {
          name: "Mystery",
          tagIds: ["3b9f2a10-0009-4000-8000-000000000009"],
        },
      }),
    ).toMatchObject({ message: expect.stringContaining("tagIds") });
  });

  describe.each([
    ["PATCH", "variable", null, false, false],
    ["PATCH", "variable", "Ada", false, false],
    ["PATCH", "fixed", null, true, false],
    ["PATCH", "fixed", "Ada", true, true],
    ["PUT", "variable", null, false, false],
    ["PUT", "variable", "Ada", false, false],
    ["PUT", "fixed", null, true, false],
    ["PUT", "fixed", "Ada", true, false],
  ] as const)(
    "%s with a %s editor ID and prior name %s",
    (method, kind, prior, matching, omitted) => {
      it.each([
        ["7", matching],
        [undefined, omitted],
        ["8", false],
      ] as const)(
        "checks editor ID %s before updating the book",
        (id, writes) => {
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
          const args = {
            id: "1",
            body: {
              title: "Star",
              ...(id === undefined ? {} : { modifiedById: id }),
            },
          };
          const result = books.call(tool, args);
          expect(books.answer("get_books_by_id", { id: "1" }).body).toEqual(
            writes ? { ...after, title: "Star" } : before,
          );
          if (kind === "variable") {
            expect(books.state.writes.get(tool)).toMatchObject({
              served: false,
              reason: "unexplained-change",
            });
          } else expect(result.ok).toBe(writes);
        },
      );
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

  it("flips an entry's flag on each body-less call", () => {
    const entries = servedFrom(BOOKMARK_TOGGLE_ROWS);
    expect(
      entries.state.writes.get("put_entries_bookmark_by_id"),
    ).toMatchObject({
      served: true,
      address: { by: "action", segment: "bookmark" },
      rules: expect.arrayContaining([{ field: "starred", rule: "toggle" }]),
    });
    const starred = () =>
      (
        entries.answer("get_entries_by_id", { id: "2" }).body as {
          starred: boolean;
        }
      ).starred;
    expect(starred()).toBe(false);
    entries.answer("put_entries_bookmark_by_id", { id: "2" });
    expect(starred()).toBe(true);
    entries.answer("put_entries_bookmark_by_id", { id: "2" });
    expect(starred()).toBe(false);
  });
});
