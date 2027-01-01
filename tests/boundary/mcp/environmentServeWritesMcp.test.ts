import { describe, expect } from "vitest";

import { Ajv2020 } from "ajv/dist/2020.js";

import type { TimedCaptureRow } from "../../fixtures/analysisView.js";
import {
  BOOK_NOT_FOUND,
  BOTH_BOOKS_RENAMED_ROWS,
  BOOK_ROWS,
  book,
  bookClock,
  FIRST_BOOK,
  SECOND_BOOK,
  renamedBook,
} from "../../fixtures/environmentStateWrites.js";
import { referencedCreateRows } from "../../fixtures/environmentStateDerivedValues.js";
import {
  READ_BACK_TAG_ROWS,
  slugOnlySaveRows,
} from "../../fixtures/environmentStateWriteViews.js";
import { unsupportedInputLiteralSchemaError } from "../../fixtures/mcpClientSchemaConstraints.js";
import { serveCapturedEnvironment } from "../../support/mcp/environmentServer.js";
import { processTest } from "../../support/process/processFixture.js";
import {
  jsonObjectSchema,
  type JsonValue,
} from "../../../src/domain/jsonValue.js";

const BOUNDARY_BOOK = book(3, "Boundary Book", bookClock(13));

processTest(
  "preserves own JSON keys through capture, state reload and computed writes",
  async ({ processes }) => {
    const nested = JSON.parse(
      '{"__proto__":{"recorded":true},"constructor":null,"values":[false,0,""]}',
    ) as JsonValue;
    const captured = (id: number, name: string, updated = bookClock(id)) => {
      const { slug, ...fields } = book(id, name, bookClock(id), updated);
      if (typeof slug !== "string") throw new Error("Fixture book has no slug");
      return { ...fields, ["__proto__"]: slug, nested };
    };
    const first = captured(1, "First Book");
    const second = captured(2, "Second Book");
    const third = captured(3, "Third Book", bookClock(3));
    const renamed = captured(1, "Renamed Book", bookClock(5));
    const rows: readonly TimedCaptureRow[] = [
      ["GET", "/api/books", [first, second]],
      ["GET", "/api/books/1", first],
      ["GET", "/api/books/2", second],
      ["POST", "/api/books", third, 201, { name: "Third Book" }],
      ["GET", "/api/books/3", third],
      ["PATCH", "/api/books/1", renamed, 200, { name: "Renamed Book" }],
      ["GET", "/api/books/1", renamed],
    ];
    const { fixture, call, readState, loadState } =
      await serveCapturedEnvironment(processes, rows);
    expect(fixture.state.normalized_result).toMatchObject({
      entities: expect.arrayContaining([
        expect.objectContaining({ id: "1", fields: { ...first } }),
      ]),
    });
    const document = await readState();
    const held = document.rea_state.entities.find(({ id }) => id === "1");
    if (held === undefined) throw new Error("Missing initial book");
    expect(Object.hasOwn(held.fields, "__proto__")).toBe(true);
    expect(held.fields.nested).toEqual(nested);
    expect(Object.hasOwn(held.fields, "constructor")).toBe(false);
    await expect(loadState(document)).resolves.toMatchObject({ result: {} });
    expect(await readState()).toEqual(document);
    const invalid = {
      rea_state: {
        ...document.rea_state,
        ["__proto__"]: "unexpected structural field",
      },
    };
    await expect(loadState(invalid)).resolves.toMatchObject({
      error: { code: -32602 },
    });
    delete held.fields["__proto__"];
    await expect(loadState(document)).resolves.toMatchObject({ result: {} });
    for (const [tool, args, name, id] of [
      [
        "patch_books_by_id",
        { id: "1", body: { name: "Updated Book" } },
        "Updated Book",
        "1",
      ],
      ["post_books", { body: { name: "Created Book" } }, "Created Book", "3"],
    ] as const) {
      const written = await call(tool, args);
      expect(written.isError).toBeFalsy();
      const expected = {
        name,
        ["__proto__"]: name.toLowerCase().replaceAll(" ", "-"),
        nested,
      };
      expect(written.structuredContent).toMatchObject({ body: expected });
      const read = await call("get_books_by_id", { id });
      expect(read.structuredContent).toMatchObject({ body: expected });
      const body = jsonObjectSchema.parse(
        jsonObjectSchema.parse(read.structuredContent).body,
      );
      expect(Object.hasOwn(body, "__proto__")).toBe(true);
      expect(Object.hasOwn(body, "constructor")).toBe(false);
    }
  },
);

processTest(
  "keeps create response clocks separate from enriched item reads through the SDK",
  async ({ processes }) => {
    const rows = READ_BACK_TAG_ROWS;
    const { client, call } = await serveCapturedEnvironment(processes, rows);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["post_tags", "get_tags_by_id"]),
    );
    const created = await call("post_tags", { body: { name: "Boundary Tag" } });
    expect(created.isError).toBeFalsy();
    const clock = bookClock(rows.length + 1);
    expect(created.structuredContent).toMatchObject({
      body: {
        id: 3,
        name: "Boundary Tag",
        created: clock.replace("Z", ".000000000Z"),
      },
      state: { source: "state" },
    });
    expect(created.structuredContent).not.toHaveProperty("body.document_count");
    const read = await call("get_tags_by_id", { id: "3" });
    expect(read.structuredContent).toMatchObject({
      body: {
        id: 3,
        name: "Boundary Tag",
        created: clock,
        document_count: 0,
      },
    });
  },
);

processTest(
  "discovers empty fixed values and applies omitted recorded queries through the SDK before enforcing writes",
  async ({ processes }) => {
    const edition = (entry: typeof FIRST_BOOK) => ({
      ...entry,
      format: "HC",
    });
    const renamed = edition(renamedBook(FIRST_BOOK, "Recorded edit", 3));
    const third = edition(book(3, "Recorded third", bookClock(5)));
    const rows: TimedCaptureRow[] = [
      ["GET", "/api/books", [edition(FIRST_BOOK), edition(SECOND_BOOK)]],
      ["GET", "/api/books/1", edition(FIRST_BOOK)],
      ["GET", "/api/books/2", edition(SECOND_BOOK)],
      [
        "PATCH",
        "/api/books/1?notify=",
        renamed,
        200,
        { name: "Recorded edit" },
      ],
      ["GET", "/api/books/1", renamed],
      [
        "POST",
        "/api/books?notify=quiet",
        third,
        201,
        { name: "Recorded third", format: "" },
      ],
      ["GET", "/api/books/3", third],
    ];
    const { client, call } = await serveCapturedEnvironment(processes, rows);
    const { tools } = await client.listTools();
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const tool of tools) {
      expect(ajv.validateSchema(tool.inputSchema)).toBe(true);
      expect(
        unsupportedInputLiteralSchemaError(tool.inputSchema, tool.name),
      ).toBeUndefined();
    }
    const update = tools.find((tool) => tool.name === "patch_books_by_id")!;
    const create = tools.find((tool) => tool.name === "post_books")!;
    expect(update.inputSchema.required ?? []).not.toContain("notify");
    expect(create.inputSchema.required ?? []).not.toContain("notify");
    expect(update.inputSchema.properties?.["notify"]).not.toHaveProperty(
      "enum",
    );
    expect(create.inputSchema.properties?.["notify"]).toMatchObject({
      enum: ["quiet"],
    });
    const omitted = await call(
      update.name,
      { id: "2", body: { name: "Omitted query" } },
      update,
    );
    expect(omitted.isError).toBeFalsy();
    expect(omitted.structuredContent).toMatchObject({
      body: { id: 2, name: "Omitted query" },
      state: { source: "state" },
    });
    const explicit = await call(
      update.name,
      {
        id: "2",
        notify: "",
        body: { name: "Explicit empty" },
      },
      update,
    );
    expect(explicit.isError).toBeFalsy();
    const refused = await call(
      update.name,
      {
        id: "2",
        notify: "yes",
        body: { name: "Must not apply" },
      },
      update,
    );
    expect(refused.isError).toBe(true);
    const read = await call("get_books_by_id", { id: "2" });
    expect(read.structuredContent).toMatchObject({
      body: { id: 2, name: "Explicit empty" },
    });
    const badCreate = await call(
      create.name,
      { body: { name: "Must not create", format: "other" } },
      create,
    );
    expect(badCreate.isError).toBe(true);
    const created = await call(
      create.name,
      { body: { name: "SDK created", format: "" } },
      create,
    );
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent).toMatchObject({
      body: { id: 3, name: "SDK created", format: "HC" },
      state: { source: "state" },
    });
  },
);

describe("rea environment-serve write tools", () => {
  processTest(
    "applies a served create to the state the next read answers from, until data/reset",
    async ({ processes }) => {
      const { client, call, rpc } = await serveCapturedEnvironment(
        processes,
        BOOK_ROWS,
      );
      const { tools } = await client.listTools();
      const names = tools.map(({ name }) => name);
      expect(names).toEqual(
        expect.arrayContaining(["post_books", "patch_books_by_id"]),
      );
      expect(names).not.toContain("post_exports");
      expect(
        tools.find(({ name }) => name === "post_books")?.annotations,
      ).toMatchObject({
        readOnlyHint: false,
      });
      const created = await call("post_books", {
        body: { name: "Boundary Book" },
      });
      expect(created.isError).toBeFalsy();
      expect(created.structuredContent).toMatchObject({
        status: 201,
        body: BOUNDARY_BOOK,
        state: { source: "state", view: "create", id: "3" },
      });
      const read = () => call("get_books_by_id", { id: "3" });
      expect((await read()).structuredContent).toMatchObject({
        status: 200,
        body: BOUNDARY_BOOK,
        state: { source: "state", view: "item", id: "3" },
      });
      await expect(rpc("data/reset")).resolves.toMatchObject({ result: {} });
      expect((await read()).structuredContent).toMatchObject({
        status: 404,
        body: BOOK_NOT_FOUND,
        state: { source: "state", view: "missing", id: "3" },
      });
    },
  );

  processTest(
    "rebuilds ids beside unpaired surrogates while preserving raw UTF-16 through creates and reads",
    async ({ processes }) => {
      const captured = (id: number, name: string) => ({
        ...book(id, name, bookClock(id)),
        low: `A\uDC00${String(id)}`,
        high: `A\uD800${String(id)}`,
        right: `${String(id)}\uDC00A`,
        word: "𐐀3𐐁",
        emoji: `😀${String(id)}😀`,
      });
      const first = captured(1, "First Book");
      const second = captured(2, "Second Book");
      const recorded = captured(3, "Third Book");
      const rows: readonly TimedCaptureRow[] = [
        ["GET", "/api/books", [first, second]],
        ["GET", "/api/books/1", first],
        ["GET", "/api/books/2", second],
        ["POST", "/api/books", recorded, 201, { name: "Third Book" }],
        ["GET", "/api/books/3", recorded],
      ];
      const { call } = await serveCapturedEnvironment(processes, rows);
      for (const id of [3, 4]) {
        const name = `Created Book ${String(id)}`;
        const expected = {
          id,
          name,
          low: `A\uDC00${String(id)}`,
          high: `A\uD800${String(id)}`,
          right: `${String(id)}\uDC00A`,
          word: "𐐀3𐐁",
          emoji: `😀${String(id)}😀`,
        };
        const created = await call("post_books", { body: { name } });
        expect(created.isError).toBeFalsy();
        expect(created.structuredContent).toMatchObject({
          status: 201,
          body: expected,
          state: { source: "state", view: "create", id: String(id) },
        });
        const read = await call("get_books_by_id", { id: String(id) });
        expect(read.isError).toBeFalsy();
        expect(read.structuredContent).toMatchObject({
          status: 200,
          body: expected,
          state: { source: "state", view: "item", id: String(id) },
        });
      }
    },
  );
});

processTest(
  "serves multi-row bulk responses and refuses absent targets atomically through the SDK",
  async ({ processes }) => {
    const rows: TimedCaptureRow[] = [
      ...BOTH_BOOKS_RENAMED_ROWS,
      ["DELETE", "/api/books", [{ id: 1 }, { id: 2 }], 200, { ids: [1, 2] }],
      ["GET", "/api/books/1", BOOK_NOT_FOUND, 404],
      ["GET", "/api/books/2", BOOK_NOT_FOUND, 404],
      ["GET", "/api/books", []],
    ];
    const { client, call } = await serveCapturedEnvironment(processes, rows);
    const { tools } = await client.listTools();
    const update = tools.find((tool) => tool.name === "patch_books")!;
    const deletion = tools.find((tool) => tool.name === "delete_books")!;
    const changed = await call(
      update.name,
      { body: { ids: [2], name: "Subset" } },
      update,
    );
    expect(changed.isError).toBeFalsy();
    expect(changed.structuredContent).toMatchObject({
      body: [{ id: 2, name: "Subset", created_at: SECOND_BOOK.created_at }],
    });
    const refused = await call(
      update.name,
      { body: { ids: [2, 999], name: "Refused" } },
      update,
    );
    expect(refused.isError).toBe(true);
    const unchanged = await call("get_books_by_id", { id: "2" });
    expect(unchanged.structuredContent).toMatchObject({
      body: { id: 2, name: "Subset" },
    });
    const both = await call(
      update.name,
      { body: { ids: [1, 2], name: "Both" } },
      update,
    );
    expect(both.isError).toBeFalsy();
    expect(both.structuredContent).toMatchObject({
      body: [
        { id: 1, name: "Both", created_at: FIRST_BOOK.created_at },
        { id: 2, name: "Both", created_at: SECOND_BOOK.created_at },
      ],
    });
    const deleted = await call(
      deletion.name,
      { body: { ids: [2, 1] } },
      deletion,
    );
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toMatchObject({
      body: [{ id: 2 }, { id: 1 }],
    });
    const empty = await call("get_books", {});
    expect(empty.structuredContent).toMatchObject({ body: [] });
  },
);

processTest.for([
  {
    label: "a create whose sent reference contradicts its response",
    rows: referencedCreateRows({
      id: 1,
      name: "Different Hall",
      floor: "ground",
    }),
    read: "get_books",
    write: "post_books",
  },
  ...[true, false].map((derivedFirst) => ({
    label: `a slug-only edit incompatible with a derived save (derived first: ${String(derivedFirst)})`,
    rows: slugOnlySaveRows(derivedFirst, true),
    read: "get_tags",
    write: "patch_tags_by_id",
  })),
])(
  "withholds $label from public tools",
  async ({ rows, read, write }, { processes }) => {
    const { client } = await serveCapturedEnvironment(processes, rows);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toContain(read);
    expect(tools.map(({ name }) => name)).not.toContain(write);
  },
);

processTest(
  "keeps PostgREST filters state-backed after clearing or deleting the final row",
  async ({ processes }) => {
    const item = { id: 1, status: "open", enabled: true, price: 1 };
    const { client, call, readState, loadState } =
      await serveCapturedEnvironment(processes, [
        ["GET", "/rest/v1/items?select=*", [item]],
        ["GET", "/rest/v1/items?select=*&status=eq.open", [item]],
        ["GET", "/rest/v1/items?select=*&enabled=is.true", [item]],
        ["GET", "/rest/v1/items?select=*&price=eq.1", [item]],
        ["GET", "/rest/v1/items/1", item],
        ["DELETE", "/rest/v1/items/1", "", 204],
        ["GET", "/rest/v1/items/1", null],
      ]);
    const original = await readState();
    const { tools } = await client.listTools();
    const read = tools.find((tool) =>
      Object.hasOwn(tool.inputSchema.properties ?? {}, "status"),
    );
    const deletion = tools.find((tool) => tool.name.startsWith("delete_"));
    if (read === undefined || deletion === undefined)
      throw new Error("Missing fixture read or served delete");
    for (const action of ["clear", "delete"]) {
      await expect(loadState(original)).resolves.toMatchObject({ result: {} });
      if (action === "clear") {
        const empty = structuredClone(original);
        empty.rea_state.entities = [];
        await expect(loadState(empty)).resolves.toMatchObject({ result: {} });
      } else {
        const removed = await call(deletion.name, { id: "1" }, deletion);
        expect(removed.isError).toBeFalsy();
        expect(removed.structuredContent).toMatchObject({ status: 204 });
      }
      expect((await readState()).rea_state.entities).toEqual([]);
      for (const arguments_ of [
        { select: "*", status: "eq.open" },
        { select: "*", status: "eq.new" },
        { select: "*", enabled: "is.true" },
        { select: "*", price: "eq.2" },
      ]) {
        const result = await call(read.name, arguments_, read);
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          status: 200,
          body: [],
          state: { source: "state" },
        });
      }
      for (const arguments_ of [
        { select: "*", price: "eq.1.5" },
        { select: "*", price: "is.true" },
        { select: "*", enabled: "eq.bad" },
      ]) {
        const result = await call(read.name, arguments_, read);
        expect(result.structuredContent).not.toMatchObject({
          status: 200,
          state: { source: "state" },
        });
      }
    }
  },
);
