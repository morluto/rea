import { describe, expect, it } from "vitest";

import type { TimedCaptureRow } from "../../../tests/fixtures/analysisView.js";
import { bookmark } from "../../../tests/fixtures/environmentBookmark.js";
import { compareRows } from "../../../tests/fixtures/environmentServe.js";
import {
  BOOKMARK_ROWS,
  TAG_ROWS,
} from "../../../tests/fixtures/environmentStateDerivedValues.js";
import {
  FIRST_BOOK,
  SECOND_BOOK,
  THIRD_BOOK,
  book,
  numberedUuid,
  renamedBook,
} from "../../../tests/fixtures/environmentStateWrites.js";

describe("environment comparison collection matching", () => {
  it("does not match two live object keys to one environment entry", async () => {
    const probe = await compareRows(
      [
        ["GET", "/api/items", [{ id: 1, name: "A" }]],
        ["GET", "/api/counts", { counts: { "1": 5 } }],
      ],
      [
        ["GET", "/api/items", [{ id: 101, name: "A" }]],
        ["GET", "/api/counts", { counts: { "1": 5, "101": 5 } }],
      ],
    );
    expect(probe.results.map((step) => step.equal)).toEqual([true, false]);
    expect(probe.results[1]?.differences).toMatchObject([
      { category: "missing-field", pointer: "/counts/101" },
    ]);
  });
});

describe("environment comparison identifier semantics", () => {
  it("reports changed business tokens and numeric arrays through the application comparison boundary", async () => {
    const sample = (sku: string, value: number): TimedCaptureRow => [
      "GET",
      "/api/measurements",
      { sku, samples: [value] },
    ];
    const original = sample("product1", 1700000000);
    const probe = await compareRows(
      [original],
      [sample("product2", 1800000000), original],
    );
    expect(probe.results).toMatchObject([
      {
        equal: false,
        differences: [
          { category: "value", pointer: "/sku" },
          { category: "value", pointer: "/samples/0" },
        ],
      },
      { equal: true, differences: [] },
    ]);
    expect(probe.normalised).toMatchObject({ generated: 0, clocks: 0 });
  });

  it("compares numeric format identifiers literally while normalizing actual clock fields", async () => {
    const fourcc = (value: string) => Buffer.from(value).readUInt32LE(0);
    const media = (code: string, updated_at: string) =>
      [
        "GET",
        "/api/media",
        { format: fourcc(code), size: 1, updated_at },
      ] as const;
    const probe = await compareRows(
      [media("MJPG", "2026-10-20T10:00:00Z")],
      [media("YUYV", "2026-10-17T18:00:03Z")],
    );
    expect(probe.results).toMatchObject([
      {
        equal: false,
        differences: [{ category: "value", pointer: "/format" }],
      },
    ]);
    expect(probe.normalised.clocks).toBe(1);
  });

  it("does not normalize measurements after learning an unrelated numeric ID", async () => {
    const probe = await compareRows(
      [
        ["GET", "/api/items", [{ id: 1, name: "A" }]],
        ["GET", "/api/stats", { size: 1, workers: 1, price: 1 }],
      ],
      [
        ["GET", "/api/items", [{ id: 101, name: "A" }]],
        ["GET", "/api/stats", { size: 101, workers: 101, price: 101 }],
      ],
    );
    expect(probe.results.map((step) => step.equal)).toEqual([true, false]);
    expect(
      probe.results[1]?.differences.map((difference) => difference.pointer),
    ).toEqual(["/size", "/workers", "/price"]);
    expect(probe.normalised.ids).toBe(1);
  });

  it("does not collapse distinct references when one field is equal", async () => {
    const review = (owner_id: number, reviewer_id: number) =>
      ["GET", "/api/review", { owner_id, reviewer_id }] as const;
    const same = review(1, 1);
    for (const [recorded, live, pointer] of [
      [same, review(1, 2), "/reviewer_id"],
      [same, review(2, 1), "/owner_id"],
      [review(2, 1), same, "/owner_id"],
    ] as const) {
      const probe = await compareRows([recorded], [live]);
      expect(probe.results).toMatchObject([
        { equal: false, differences: [{ category: "value", pointer }] },
      ]);
      expect(probe.id_conflicts).toBe(1);
    }
    const identical = await compareRows([same], [same]);
    expect(identical.results[0]?.equal).toBe(true);
    expect(identical.id_conflicts).toBe(0);
    expect(identical.normalised.ids).toBe(0);
  });

  it("maps keyed identities in the collection that owns them", async () => {
    const book = (id: number) => ({ id, name: "Book", slug: "book" });
    const things = (id: number) => ({ [String(id)]: { id, name: "Thing" } });
    const probe = await compareRows(
      [
        ["GET", "/api/books", [book(1)]],
        ["GET", "/api/books/1", book(1)],
        ["GET", "/api/things", things(102)],
      ],
      [
        ["GET", "/api/books", [book(101)]],
        ["GET", "/api/things", things(101)],
      ],
    );
    expect(probe.results.map((step) => step.equal)).toEqual([true, true]);
    expect(probe.results.flatMap((step) => step.differences)).toEqual([]);
  });
});

describe("environment comparison of generated values", () => {
  it.each([
    {
      name: "variable fractional widths under a confirmed trimmed write plan",
      rows: TAG_ROWS,
      probe: [
        "POST",
        "/api/tags",
        {
          id: numberedUuid(20),
          name: "Spare",
          createdAt: "2026-10-20T10:00:00.12345678Z",
          updatedAt: "2026-10-20T10:00:00.12345678Z",
        },
        201,
        { name: "Spare" },
      ] as const,
      generated: 0,
    },
    {
      name: "a composed bookmark URL through its creation clock",
      rows: BOOKMARK_ROWS,
      probe: [
        "POST",
        "/api/bookmarks",
        bookmark(
          20,
          "https://pier.example.test/inspection",
          "Pier",
          "2026-10-20T10:00:00Z",
        ),
        201,
        { url: "https://pier.example.test/inspection", title: "Pier" },
      ] as const,
      generated: 1,
    },
  ])("accepts $name", async ({ rows, probe, generated }) => {
    const compared = await compareRows(rows, [probe]);
    expect(compared.normalised).toMatchObject({ clocks: 2, generated });
    expect(compared.results).toMatchObject([
      { method: "POST", equal: true, differences: [] },
    ]);
  });

  it("normalizes a generated reference only in the writes the environment executed", async () => {
    const withRef = (value: object, ref: number) => ({
      ...value,
      ref: numberedUuid(ref),
    });
    const first = withRef(FIRST_BOOK, 1);
    const second = withRef(SECOND_BOOK, 2);
    const third = withRef(THIRD_BOOK, 3);
    const renamed = withRef(renamedBook(FIRST_BOOK, "Renamed Book", 6), 4);
    const missing = { error: "missing", ref: numberedUuid(99) };
    const create = { name: "Third Book" };
    const rename = { name: "Renamed Book" };
    const probe = await compareRows(
      [
        ["GET", "/api/books", [first, second]],
        ["GET", "/api/books/1", first],
        ["GET", "/api/books/2", second],
        ["POST", "/api/books", third, 201, create],
        ["GET", "/api/books/3", third],
        ["PATCH", "/api/books/1", renamed, 200, rename],
        ["GET", "/api/books/1", renamed],
        ["GET", "/api/books/99", missing, 404],
      ],
      [
        [
          "POST",
          "/api/books",
          withRef(book(101, "Third Book", "2026-11-01T12:00:00Z"), 101),
          201,
          create,
        ],
        ["PATCH", "/api/books/1", withRef(renamed, 102), 200, rename],
        ["PATCH", "/api/books/99", withRef(missing, 100), 404, rename],
      ],
    );
    expect(probe.normalised).toMatchObject({ generated: 2, ids: 1 });
    expect(probe.results).toMatchObject([
      { equal: true, differences: [] },
      { equal: true, differences: [] },
      {
        live_status: 404,
        env_status: 404,
        equal: false,
        differences: [
          {
            category: "value",
            pointer: "/ref",
            live: JSON.stringify(numberedUuid(100)),
            env: JSON.stringify(numberedUuid(99)),
          },
        ],
      },
    ]);
  });
});
