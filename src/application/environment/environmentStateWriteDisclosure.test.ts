import { describe, expect, it } from "vitest";

import { servedFrom } from "../../../tests/fixtures/environmentStateServing.js";
import type { TimedCaptureRow } from "../../../tests/fixtures/analysisView.js";
import {
  BOOK_INIT_ROWS,
  FIRST_BOOK,
  SECOND_BOOK,
  THIRD_BOOK,
  renamedBook,
  type Book,
} from "../../../tests/fixtures/environmentStateWrites.js";
import { servedCatalog } from "./environmentState.js";
import { environmentToolAnswer } from "./environmentToolAnswer.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";

const RENAMED = renamedBook(FIRST_BOOK, "Renamed Book", 3);

const pinnedRows = (query: string): readonly TimedCaptureRow[] => [
  ...BOOK_INIT_ROWS,
  ["PATCH", `/api/books/1?${query}`, RENAMED, 200, { name: "Renamed Book" }],
  ["GET", "/api/books/1", RENAMED],
];

const LONG = "select * from shelves where ".padEnd(160, "x");
const edition = (book: Book) => ({
  ...book,
  format: "HC",
  query: "q1",
  featured: 1,
});
const STORED = edition(THIRD_BOOK);
const fixedRows = (format: string): readonly TimedCaptureRow[] => [
  ["GET", "/api/books", [edition(FIRST_BOOK), edition(SECOND_BOOK)]],
  ["GET", "/api/books/1", edition(FIRST_BOOK)],
  ["GET", "/api/books/2", edition(SECOND_BOOK)],
  [
    "POST",
    "/api/books",
    STORED,
    201,
    {
      books: [
        {
          name: "Third Book",
          format,
          query: LONG,
          featured: true,
        },
      ],
    },
  ],
  ["GET", "/api/books/3", STORED],
];

const toolOf = (rows: readonly TimedCaptureRow[], name: string) => {
  const served = servedFrom(rows);
  const catalog = servedCatalog(served.source, served.state, "books");
  if (!catalog.ok) throw catalog.error;
  const tool = catalog.value.tools.find(
    (definition) => definition.name === name,
  );
  if (tool === undefined) throw new Error(`${name} is not served`);
  return { served, tool };
};

describe("served write queries", () => {
  it("refuses extra or repeated queries without consuming the optional default", () => {
    const { served, tool } = toolOf(
      pinnedRows("notify=quiet"),
      "patch_books_by_id",
    );
    expect(tool.inputSchema.properties["notify"]).toMatchObject({
      type: "string",
      enum: ["quiet"],
    });
    expect(tool.inputSchema.required).not.toContain("notify");
    expect(tool.description).toContain("with the recorded query notify=quiet");
    const before = served.snapshot();
    const pending = served.store.pendingWrite();
    const patch = served.source.manifest.tools.find(
      (candidate) => candidate.name === tool.name,
    );
    if (!patch) throw new Error("Expected patch tool");
    const respond = environmentToolAnswer(served.source, served.store);
    const args = { id: "2", body: { name: "Second Edition" } };
    for (const [query, reason] of [
      ["?notify=quiet&unmodeled=yes", "takes only the query"],
      ["?notify=quiet&notify=quiet", "repeated query parameters"],
      ["?notify=quiet&unmodeled=yes&unmodeled=no", "repeated query parameters"],
    ] as const) {
      const result = respond(patch, { ...args, notify: "quiet" }, query);
      if (result.ok) throw new Error(`Expected refusal for ${query}`);
      expect(projectAnalysisError(result.error).message, query).toContain(
        reason,
      );
      expect(served.snapshot()).toBe(before);
      expect(served.store.pendingWrite()).toEqual(pending);
    }
    expect(
      served.refusal("patch_books_by_id", {
        ...args,
        notify: "loud",
      }).message,
    ).toContain("takes only the query its recording sent (notify=quiet)");
    expect(served.snapshot()).toBe(before);
    expect(served.answer("patch_books_by_id", args)).toMatchObject({
      status: 200,
      body: { id: 2, name: "Second Edition" },
    });
  });

  it.each(["notify", "notify="])(
    "widens an empty pinned query literal in %s while enforcing it at runtime",
    (query) => {
      const { served, tool } = toolOf(pinnedRows(query), "patch_books_by_id");
      expect(tool.inputSchema.properties["notify"]).not.toHaveProperty("enum");
      const before = served.snapshot();
      expect(
        served.call("patch_books_by_id", {
          id: "2",
          notify: "yes",
          body: { name: "Changed" },
        }).ok,
      ).toBe(false);
      expect(served.snapshot()).toBe(before);
      expect(
        served.call("patch_books_by_id", { id: "2", body: { name: "Changed" } })
          .ok,
      ).toBe(true);
    },
  );
});

describe("served write bodies", () => {
  it("advertises an empty fixed body member without an empty literal, retaining its runtime guard", () => {
    const { served, tool } = toolOf(fixedRows(""), "post_books");
    expect(JSON.stringify(tool.inputSchema)).not.toContain('"const":""');
    const before = served.snapshot();
    expect(
      served.call("post_books", {
        body: {
          books: [
            { name: "Fourth", format: "other", query: LONG, featured: true },
          ],
        },
      }).ok,
    ).toBe(false);
    expect(served.snapshot()).toBe(before);
    expect(
      served.call("post_books", {
        body: {
          books: [{ name: "Fourth", format: "", query: LONG, featured: true }],
        },
      }).ok,
    ).toBe(true);
  });

  it("shows the values a create fixes and the object it wraps, in its schema, description and refusals", () => {
    const { served, tool } = toolOf(fixedRows("hardcover"), "post_books");
    expect(tool.inputSchema.properties["body"]).toMatchObject({
      type: "object",
      required: ["books"],
      properties: {
        books: {
          type: "array",
          items: {
            type: "object",
            properties: {
              format: { const: "hardcover" },
              query: {
                description:
                  "Must equal the recorded value, which is too long to show here.",
              },
              featured: { description: "Must be true, the recorded value." },
            },
          },
        },
      },
    });
    expect(JSON.stringify(tool.inputSchema)).not.toContain(LONG);
    expect(tool.description).toContain('one object wrapped as {"books":[{…}]}');
    expect(tool.description).toContain('"format" only as "hardcover"');
    expect(tool.description).toContain('"query" only as recorded');
    expect(
      served.refusal("post_books", {
        body: {
          books: [
            {
              name: "Fourth",
              format: "paperback",
              query: LONG,
              featured: true,
            },
          ],
        },
      }).message,
    ).toContain('accepted only with the value the capture sent, "hardcover"');
  });
});
