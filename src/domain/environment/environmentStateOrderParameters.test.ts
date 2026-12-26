import { describe, expect, it } from "vitest";

import {
  appliesOrder,
  directionOf,
  orderRole,
} from "./environmentStateOrderParameters.js";

describe("parameters that ask for an order", () => {
  it.each([
    "sort",
    "sort[]",
    "sort[0][field]",
    "sorters[0][field]",
    "_sort",
    "_order",
    "sort-column",
    "sort-direction",
    "sortKey",
    "sortDirection",
    "orderBy",
    "order_direction",
    "ordering",
    "dir",
    "reverse",
  ])("reads %s as asking for an order", (name) => {
    expect(appliesOrder(name)).toBe(true);
  });

  it.each(["order_id", "orderNumber", "sorted", "status", "q", "reversed"])(
    "reads %s as asking for none",
    (name) => {
      expect(appliesOrder(name)).toBe(false);
    },
  );
});

describe("bracketed sort directions", () => {
  it.each([
    ["sort[0]", "dir", "desc"],
    ["sorters[0]", "dir", "DESC"],
    ["sort[0]", "direction", "descending"],
  ])(
    "learns the field and direction separately for %s[%s]=%s",
    (prefix, suffix, value) => {
      const field = `${prefix}[field]`;
      const direction = `${prefix}[${suffix}]`;
      expect(orderRole(field, "id")).toBe("sort");
      expect(orderRole(direction, value)).toBe("direction");
      expect(orderRole(direction, "title")).toBeUndefined();
    },
  );

  it("leaves unrelated bracketed names and other sort fields alone", () => {
    expect(appliesOrder("filter[dir]")).toBe(false);
    expect(orderRole("filter[dir]", "desc")).toBeUndefined();
    expect(orderRole("sort[0][field]", "desc")).toBe("sort");
    expect(orderRole("sort[1][field]", "title")).toBe("sort");
  });
});

describe("directions", () => {
  it.each([
    "dir",
    "sortDirection",
    "sort-direction",
    "order_direction",
    "sort_order",
    "reverse",
    "_order",
  ])("reads %s as naming only a direction", (name) => {
    expect(orderRole(name, "descending")).toBe("direction");
    expect(orderRole(name, "false")).toBeUndefined();
  });

  it.each(["order", "sort", "_sort", "sortKey", "orderBy"])(
    "reads %s as naming a sort field",
    (name) => {
      expect(orderRole(name, "title")).toBe("sort");
    },
  );

  it("takes json-server's `_order` as a direction only, and `order` given a field as the sort", () => {
    expect([
      orderRole("_order", "DESC"),
      orderRole("_order", "title"),
      orderRole("order", "title"),
      orderRole("order", "asc"),
    ]).toEqual(["direction", undefined, "sort", "direction"]);
  });

  it("reads a direction in short or long spelling", () => {
    expect(
      ["ASC", "descending", "Ascending", "newest"].map(directionOf),
    ).toEqual(["asc", "desc", "asc", undefined]);
  });
});
