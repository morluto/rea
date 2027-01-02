import { describe, expect, it } from "vitest";

import { environmentServeSource } from "../../../tests/fixtures/environmentServe.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";

import type { EnvironmentSource } from "./environmentSource.js";
import {
  replayEnvironmentTool,
  selectReplayExchange,
} from "./environmentReplay.js";

const source = environmentServeSource();

const tool = (name: string) => {
  const found = source.manifest.tools.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`Fixture manifest lacks ${name}`);
  return found;
};

const replay = (name: string, args: Readonly<Record<string, unknown>>) => {
  const result = replayEnvironmentTool(source, tool(name), args);
  if (!result.ok) throw result.error;
  return result.value;
};

const userTool = tool("get_users_by_id");
const userOrdinal = userTool.record_ordinals[0]!;
const userExchange = source.exchanges.get(userOrdinal)!;

const exchangesFor = (...entries: [number, string, string | null][]) =>
  new Map(
    entries.map(([ordinal, path, query]) => [
      ordinal,
      { ...userExchange, ordinal, path, query },
    ]),
  );

describe("replay argument mapping and query admission", () => {
  it("does not inspect a recorded query when no query argument can affect selection", () => {
    const users = tool("get_users_by_id");
    const original = source.exchanges.get(users.record_ordinals[0]!);
    if (original === undefined) throw new Error("Missing fixture exchange");
    const exchange = {
      ...original,
      get query(): string {
        throw new Error("Query must not be inspected");
      },
    };
    expect(
      selectReplayExchange(users, new Map([[original.ordinal, exchange]]), {
        id: "2",
      }),
    ).toMatchObject({ exact: true });
  });

  it("matches a bounded path argument alias against the complete retained parameter", () => {
    const users = tool("get_users_by_id");
    const long = {
      ...users,
      params: users.params.map((param) => ({
        ...param,
        name: "long".repeat(1000),
      })),
    };
    expect(
      selectReplayExchange(long, source.exchanges, { path_1: "3" }),
    ).toMatchObject({ exchange: { path: "/api/users/3" }, exact: true });
  });
});

describe("encoded replay path segments", () => {
  it.each([
    ["2", "%32", true],
    ["%32", "2", true],
    ["book1", "book%2531", false],
    ["book%2531", "book1", false],
    ["book%31", "book%2531", true],
  ] as const)(
    "matches %s against %s by at most one decode",
    (segment, value, exact) => {
      const users = tool("get_users_by_id");
      const ordinal = users.record_ordinals[0]!;
      const exchange = {
        ...source.exchanges.get(ordinal)!,
        path: `/api/users/${segment}`,
      };
      expect(
        selectReplayExchange(users, new Map([[ordinal, exchange]]), {
          id: value,
        }),
      ).toMatchObject({
        exchange,
        exact,
      });
    },
  );
});

describe("replayEnvironmentTool selection", () => {
  it("uses observed cross-name query order and marks ambiguous key-wise replay inexact", () => {
    const search = tool("get_search");
    const [first, second] = search.record_ordinals;
    if (first === undefined || second === undefined)
      throw new Error("Fixture search tool must cite two records");
    const exchanges = exchangesFor(
      [first, "/api/search", "?query=a&type=b&query=c"],
      [second, "/api/search", "?query=a&query=c&type=b"],
    );
    const args = { query: ["a", "c"], type: "b" };
    expect(
      selectReplayExchange(search, exchanges, args, {
        observedQuery: "?query=a&type=b&query=c",
      }),
    ).toMatchObject({ exchange: { ordinal: first }, exact: true });
    expect(
      selectReplayExchange(search, exchanges, args, {
        observedQuery: "?query=a&query=c&type=b",
      }),
    ).toMatchObject({ exchange: { ordinal: second }, exact: true });
    expect(selectReplayExchange(search, exchanges, args)).toMatchObject({
      exchange: { ordinal: first },
      exact: false,
    });
    const translated = exchangesFor([
      first,
      "/api/search",
      "?query=seed&type=b&query=c",
    ]);
    expect(
      selectReplayExchange(
        search,
        translated,
        { query: ["seed", "c"], type: "b" },
        { observedQuery: "?query=live&type=b&query=c" },
      ),
    ).toMatchObject({ exchange: { ordinal: first }, exact: true });
  });
  it("selects the record only when every repeated query occurrence matches", () => {
    const search = {
      ...tool("get_search"),
      query_parameter_names: ["tag"],
      record_ordinals: [901, 902],
    };
    const exchanges = exchangesFor(
      [901, "/api/search", "?tag=a&tag=b"],
      [902, "/api/search", "?tag=a&tag=c"],
    );
    expect(
      selectReplayExchange(search, exchanges, { tag: ["a", "c"] }),
    ).toMatchObject({
      exchange: { ordinal: 902, query: "?tag=a&tag=c" },
      exact: true,
    });
    expect(
      selectReplayExchange(search, exchanges, { tag: ["a", "d"] }),
    ).toMatchObject({ exchange: { ordinal: 901 }, exact: false });
  });

  it("reports the recorded query for fully specified, partial and inexact calls", () => {
    const both = replay("get_search", { query: "probe", type: "dash-db" });
    expect(both.replay).toMatchObject({
      exact_match: true,
      recorded_path: "/api/search",
      recorded_query: "?query=probe&type=dash-db",
    });

    expect(both.body).toMatchObject([{ title: "probe dashboard" }]);
    const folder = replay("get_search", { type: "dash-folder" });
    expect(folder.replay).toMatchObject({
      exact_match: true,
      recorded_query: "?query=&type=dash-folder",
    });
    const unmatched = replay("get_search", { type: "dash-nothing" });
    expect(unmatched.replay.exact_match).toBe(false);
    expect(unmatched.replay.recorded_query).toBe("?query=probe&type=dash-db");
  });
});

describe("replay selection precedence", () => {
  it("prefers a recorded segment equal to the argument over one that only matches after decoding", () => {
    const users = { ...tool("get_users_by_id"), record_ordinals: [901, 902] };
    const exchanges = exchangesFor(
      [901, "/api/users/a%252Fb", null],
      [902, "/api/users/a%2Fb", null],
    );
    expect(
      selectReplayExchange(users, exchanges, { id: "a%2Fb" }),
    ).toMatchObject({ exchange: { ordinal: 902 }, exact: true });
    expect(selectReplayExchange(users, exchanges, { id: "a/b" })).toMatchObject(
      { exchange: { ordinal: 902 }, exact: true },
    );
  });

  it("replays an aliased query argument against the captured long name", () => {
    const longName = "n".repeat(100);
    const search = {
      ...tool("get_search"),
      query_parameter_names: [longName],
      record_ordinals: [901, 902],
    };
    const exchanges = exchangesFor(
      [901, "/api/search", `?${longName}=a`],
      [902, "/api/search", `?${longName}=b`],
    );
    expect(
      selectReplayExchange(search, exchanges, { query_1: "b" }),
    ).toMatchObject({ exchange: { ordinal: 902 }, exact: true });
  });

  it("prefers path matches over query matches and keeps manifest order on ties", () => {
    const users = {
      ...tool("get_users_by_id"),
      query_parameter_names: ["mode"],
      record_ordinals: [902, 901],
    };
    const exchanges = exchangesFor(
      [901, "/api/users/2", "?mode=a"],
      [902, "/api/users/3", "?mode=b"],
    );
    expect(
      selectReplayExchange(users, exchanges, { id: "2", mode: "b" }),
    ).toMatchObject({ exchange: { ordinal: 901 }, exact: false });
    expect(selectReplayExchange(users, exchanges, { mode: "a" })).toMatchObject(
      { exchange: { ordinal: 901 }, exact: true },
    );
    expect(selectReplayExchange(users, exchanges, {})).toMatchObject({
      exchange: { ordinal: 902 },
      exact: true,
    });
  });

  it("refuses a tool whose manifest cites no retained exchange", () => {
    const refused = replayEnvironmentTool(
      { ...source, exchanges: new Map() },
      tool("get_search"),
      {},
    );
    if (refused.ok) throw new Error("Expected a refusal without records");
    expect(projectAnalysisError(refused.error)).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["tool"], expected: "get_search" }] },
    });
  });
});

describe("replayEnvironmentTool argument names", () => {
  it("matches a query value whose name collides with a path parameter under its renamed argument", () => {
    const users = tool("get_users_by_id");
    const colliding = {
      ...users,
      query_parameter_names: ["id"],
      record_ordinals: [901, 902],
    };
    const from: EnvironmentSource = {
      ...source,
      exchanges: exchangesFor(
        [901, "/api/users/2", "id=3"],
        [902, "/api/users/2", "id=4"],
      ),
    };
    const result = replayEnvironmentTool(from, colliding, {
      id: "2",
      query_id: "4",
    });
    if (!result.ok) throw result.error;
    expect(result.value.replay).toMatchObject({
      record_ordinal: 902,
      recorded_query: "id=4",
      exact_match: true,
    });
  });
});

describe("replayEnvironmentTool reply metadata", () => {
  it("cuts a long recorded path or query in the reply and flags it, while matching on the full line", () => {
    const segment = "p".repeat(1024);
    const path = `/api/${segment}/2`;
    const query = `?ignored=${segment}&q=wanted`;
    const ordinal = 0;
    const users = {
      ...tool("get_users_by_id"),
      path_template: `/api/${segment}/{numeric}`,
      query_parameter_names: ["q"],
      record_ordinals: [ordinal],
    };
    const long: EnvironmentSource = {
      ...source,
      exchanges: exchangesFor([ordinal, path, query]),
    };
    const result = replayEnvironmentTool(long, users, { id: "2", q: "wanted" });
    if (!result.ok) throw result.error;
    expect(result.value.replay).toMatchObject({
      exact_match: true,
      recorded_path: path.slice(0, 1024),
      recorded_query: query.slice(0, 1024),
      recorded_line_truncated: true,
    });
    expect(long.exchanges.get(ordinal)).toMatchObject({ path, query });
    expect(
      replay("get_users_by_id", { id: "2" }).replay.recorded_line_truncated,
    ).toBe(false);
  });
});

it("matches every repeated query occurrence and a distant path coordinate", () => {
  const tool = {
    ...userTool,
    params: [{ ...userTool.params[0]!, index: 20000 }],
    query_parameter_names: ["q"],
  };
  const retained = {
    ...userExchange,
    path: `/${"literal/".repeat(20000)}wanted`,
    query: `?${"q=miss&".repeat(20000)}q=hit`,
  };
  const exchanges = new Map([[userOrdinal, retained]]);
  const selected = selectReplayExchange(tool, exchanges, {
    id: "wanted",
    q: [...Array.from({ length: 20000 }, () => "miss"), "hit"],
  });
  expect(selected?.exchange).toBe(retained);
  expect(selected?.exact).toBe(true);
  expect(
    selectReplayExchange(tool, exchanges, { id: "wanted", q: "hit" })?.exact,
  ).toBe(false);
});

it("keeps observed query order distinct from calls supplying only selected fields", () => {
  const tool = { ...userTool, query_parameter_names: ["ignored", "q"] };
  const retained = {
    ...userExchange,
    query: "?ignored=%FF+value&ignored=%FF+value&%71=hi%74",
  };
  const exchanges = new Map([[userOrdinal, retained]]);
  const args = { id: "2", q: "hit" };
  expect(selectReplayExchange(tool, exchanges, args)?.exact).toBe(true);
  const ignored = "ignored=%EF%BF%BD%20value";
  for (const observed of [
    "?q=hit",
    `?${ignored}&q=hit`,
    `?q=hit&${ignored}&${ignored}`,
  ])
    expect(
      selectReplayExchange(tool, exchanges, args, { observedQuery: observed })
        ?.exact,
      observed,
    ).toBe(false);
  expect(
    selectReplayExchange(tool, exchanges, args, {
      observedQuery: `?${ignored}&${ignored}&q=hit`,
    })?.exact,
  ).toBe(true);
});
