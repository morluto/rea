import {
  StateRecordChronology,
  type StateRecordFacts,
  type StateTimeline,
} from "../environment/StateRecordChronology.js";
import { parseOffsetDateTimeInstant } from "../offsetDateTime.js";
import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import {
  readOnlyTools,
  type QueryCallIo,
} from "./environmentStateQueryCalls.js";
import type { StateToolFacts } from "./environmentStateRules.js";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query?: string;
  readonly status?: number | null;
  readonly response?: JsonValue;
  readonly request?: JsonValue;
  readonly tool: string;
  readonly template?: string;
  readonly start?: number;
  readonly end?: number | null;
}

interface Bodies {
  readonly withBody?: QueryCallIo["withBody"];
  readonly retain?: (bytes: number) => void;
}

const readOnlyOf = (
  calls: readonly Call[],
  bodies: Bodies = {},
  timeline: StateTimeline = "recorded-start-time",
): string[] => {
  const records: StateRecordFacts[] = calls.map((call, index) => ({
    ordinal: index,
    method: call.method,
    path: call.path,
    query: call.query,
    status: call.status === undefined ? 200 : call.status,
    timing: {
      start: {
        instant: parseOffsetDateTimeInstant(
          new Date(call.start ?? index).toISOString(),
        ),
        ms: call.start ?? index,
      },
      end:
        call.end === null
          ? undefined
          : parseOffsetDateTimeInstant(
              new Date(call.end ?? index).toISOString(),
            ),
      endMs: call.end === null ? undefined : (call.end ?? index),
    },
  }));
  const tools = new Map<string, StateToolFacts>();
  calls.forEach((call, index) => {
    const known = tools.get(call.tool);
    tools.set(call.tool, {
      name: call.tool,
      method: call.method,
      path_template: call.template ?? call.path,
      record_ordinals: [...(known?.record_ordinals ?? []), index],
    });
  });
  const withBody: QueryCallIo["withBody"] =
    bodies.withBody ?? ((ordinal, use) => use(calls[ordinal]?.response));
  return [
    ...readOnlyTools(
      [...tools.values()],
      records,
      {
        withBody,
        request: (ordinal) => calls[ordinal]?.request,
        retain: bodies.retain ?? (() => undefined),
      },
      new StateRecordChronology(records, timeline),
    ),
  ].sort();
};

const JOBS = [{ id: "night-watch", status: "running" }];

describe("POSTs that read state", () => {
  it("reads a POST answering as the latest GET of its path did, with no write between", () => {
    const get = {
      method: "GET",
      path: "/v1/jobs/statuses",
      tool: "get_statuses",
      response: JOBS,
    };
    const post = {
      method: "POST",
      path: "/v1/jobs/statuses",
      tool: "post_statuses",
      request: { jobs: ["night-watch"] },
    };
    expect(readOnlyOf([get, { ...post, response: JOBS }])).toEqual([
      "post_statuses",
    ]);
    expect(readOnlyOf([get, { ...post, response: [] }])).toEqual([]);
    const write = {
      method: "PUT",
      path: "/v1/job/night-watch",
      tool: "put_job",
      response: {},
    };
    expect(readOnlyOf([get, write, { ...post, response: JOBS }])).toEqual([]);
  });

  it("reads an RPC tunnel whose calls name only read operations, in the body or the query", () => {
    const tunnel = (operations: string[]): Call => ({
      method: "POST",
      path: "/api/v2/internal/nc/base1",
      query: "?operation=batch",
      template: "/api/v2/internal/nc/{uid}",
      tool: "post_internal",
      request: {
        operations: operations.map((operation) => ({ operation, query: {} })),
      },
      response: { results: [] },
    });
    expect(readOnlyOf([tunnel(["tableSyncList", "listScripts"])])).toEqual([
      "post_internal",
    ]);
    expect(
      readOnlyOf([tunnel(["tableList"]), tunnel(["tableCreate"])]),
    ).toEqual([]);
    expect(readOnlyOf([{ ...tunnel([]), request: {} }])).toEqual([]);
    const queried = {
      method: "POST",
      path: "/rpc",
      query: "?op=getUser",
      tool: "post_rpc",
      response: {},
    };
    expect(readOnlyOf([queried])).toEqual(["post_rpc"]);
  });

  it("skips a container operation in the body as in the query, still needing a real read", () => {
    const rpc = (request: JsonValue): Call => ({
      method: "POST",
      path: "/rpc",
      tool: "post_rpc",
      request,
      response: {},
    });
    const batch = (operation: string): JsonValue => ({
      operation: "batch",
      operations: [{ operation }],
    });
    expect(readOnlyOf([rpc(batch("getUser"))])).toEqual(["post_rpc"]);
    expect(readOnlyOf([rpc(batch("createUser"))])).toEqual([]);
    expect(readOnlyOf([rpc({ operation: "batch" })])).toEqual([]);
  });

  it("reads a POST whose path names a lookup word, split on underscores, hyphens and case", () => {
    const post = (path: string, tool: string, template = path): Call => ({
      method: "POST",
      path,
      template,
      tool,
      response: [],
    });
    expect(
      readOnlyOf([
        post("/api/documents/selection_data/", "post_selection"),
        post(
          "/api/v4/channels/c1/members/ids",
          "post_member_ids",
          "/api/v4/channels/{uid}/members/ids",
        ),
        post("/v1/discover", "post_discover"),
        post("/api/members", "post_members"),
      ]),
    ).toEqual(["post_discover", "post_member_ids", "post_selection"]);
  });

  it("reads a lookup by a segment's last meaningful word, so a query history stays a write", () => {
    const post = (path: string, tool: string): Call => ({
      method: "POST",
      path,
      tool,
      response: {},
    });
    expect(
      readOnlyOf([
        post("/api/query-history", "post_query_history"),
        post("/api/search-results", "post_search_results"),
      ]),
    ).toEqual(["post_search_results"]);
  });

  it("reads a lookup only by the last literal segment, so a trailing write action stays a write", () => {
    const post = (path: string, tool: string, template = path): Call => ({
      method: "POST",
      path,
      template,
      tool,
      response: {},
    });
    expect(
      readOnlyOf([
        post("/api/documents/selection_data/import", "post_import"),
        post("/api/saved-query/create", "post_saved_query"),
        post("/api/views/create_lookup", "post_create_lookup"),
        post(
          "/api/lookup_data/users",
          "post_lookup",
          "/api/lookup_data/{kind}",
        ),
      ]),
    ).toEqual(["post_lookup"]);
  });

  it("reads a session renewal, not a create in the same collection tree", () => {
    const post = (path: string, tool: string): Call => ({
      method: "POST",
      path,
      tool,
      response: { token: "x" },
    });
    expect(
      readOnlyOf([
        post("/api/collections/_superusers/auth-refresh", "post_auth_refresh"),
        post("/api/collections/notes/records", "post_records"),
      ]),
    ).toEqual(["post_auth_refresh"]);
  });
});

describe("POSTs that read state but stay writes", () => {
  const readMembers = (members: string[]): Call => ({
    method: "GET",
    path: "/api/members",
    tool: "get_members",
    response: members,
  });
  const lookupMemberIds = (): Call => ({
    method: "POST",
    path: "/api/members/ids",
    tool: "post_ids",
    response: ["a"],
  });

  it("keeps a lookup-named POST a write when a read its path relates to changes across it alone", () => {
    const post = lookupMemberIds();
    expect(
      readOnlyOf([readMembers(["a"]), post, readMembers(["a", "b"])]),
    ).toEqual([]);
    expect(readOnlyOf([readMembers(["a"]), post, readMembers(["a"])])).toEqual([
      "post_ids",
    ]);
    const other: Call = {
      method: "PUT",
      path: "/api/members/b",
      tool: "put_member",
      response: {},
    };
    expect(
      readOnlyOf([readMembers(["a"]), post, other, readMembers(["a", "b"])]),
    ).toEqual(["post_ids"]);
  });

  it("keeps a lookup-named POST a write when only another read-only POST sits between it and a changed read", () => {
    const post = lookupMemberIds();
    const refresh: Call = {
      method: "POST",
      path: "/api/collections/_superusers/auth-refresh",
      tool: "post_auth_refresh",
      response: { token: "x" },
    };
    expect(
      readOnlyOf([readMembers(["a"]), post, refresh, readMembers(["a", "b"])]),
    ).toEqual(["post_auth_refresh"]);
    expect(
      readOnlyOf([readMembers(["a"]), refresh, post, readMembers(["a", "b"])]),
    ).toEqual(["post_auth_refresh"]);
  });

  it("keeps a POST a write when one of its calls was redirected or went unanswered", () => {
    const post = (status: number | null): Call => ({
      method: "POST",
      path: "/api/members/ids",
      tool: "post_ids",
      status,
      response: ["a"],
    });
    expect(readOnlyOf([post(200), post(302)])).toEqual([]);
    expect(readOnlyOf([post(200), post(null)])).toEqual([]);
    expect(readOnlyOf([post(200), post(400)])).toEqual(["post_ids"]);
  });

  it("keeps a batch a write when one of its entries names no read operation of its own", () => {
    const rpc = (operations: JsonValue): Call => ({
      method: "POST",
      path: "/rpc",
      tool: "post_rpc",
      request: { operation: "batch", operations },
      response: {},
    });
    const read = { operation: "getUser" };
    expect(readOnlyOf([rpc([read, read])])).toEqual(["post_rpc"]);
    expect(readOnlyOf([rpc([read, { method: "deleteUser" }])])).toEqual([]);
    expect(readOnlyOf([rpc([read, "deleteUser"])])).toEqual([]);
    expect(readOnlyOf([rpc([read, { operation: 7 }])])).toEqual([]);
    expect(
      readOnlyOf([rpc([read, { operation: "batch", operations: [] }])]),
    ).toEqual([]);
    expect(readOnlyOf([rpc({ first: read })])).toEqual([]);
  });

  it("keeps an RPC call a write when it finds and then modifies or replaces", () => {
    const rpc = (operation: string): Call => ({
      method: "POST",
      path: "/rpc",
      tool: "post_rpc",
      request: { operation },
      response: {},
    });
    expect(readOnlyOf([rpc("findOne")])).toEqual(["post_rpc"]);
    expect(readOnlyOf([rpc("findAndModify")])).toEqual([]);
    expect(readOnlyOf([rpc("findOneAndReplace")])).toEqual([]);
  });
});

describe("the reads either side of a POST", () => {
  it("requires known read completion without discarding independent known intervals", () => {
    const known: Call = {
      method: "GET",
      path: "/api/members",
      tool: "get_members",
      response: JOBS,
      start: 0,
      end: 5,
    };
    const unknown = { ...known, start: 6, end: null };
    const post: Call = {
      method: "POST",
      path: "/api/members",
      tool: "post_members",
      response: JOBS,
      start: 10,
      end: 11,
    };
    expect(readOnlyOf([unknown, post])).toEqual([]);
    expect(readOnlyOf([known, unknown, post])).toEqual(["post_members"]);
    expect(readOnlyOf([unknown, post], {}, "record-order")).toEqual([
      "post_members",
    ]);
  });

  it("compares a POST only with reads that finished before it began or began after it ended", () => {
    const note = (title: string): Call => ({
      method: "GET",
      path: "/v1/notes/7",
      template: "/v1/notes/{id}",
      tool: "get_note",
      response: { id: 7, title },
    });
    const post: Call = {
      method: "POST",
      path: "/v1/notes/7",
      template: "/v1/notes/{id}",
      tool: "post_note",
      request: { title: "Renamed" },
      response: { id: 7, title: "Renamed" },
      start: 10,
      end: 20,
    };
    const at = (call: Call, start: number, end: number): Call => ({
      ...call,
      start,
      end,
    });
    const renamed = note("Renamed");
    const original = note("Draft");
    expect(readOnlyOf([at(renamed, 0, 5), post, at(renamed, 40, 41)])).toEqual([
      "post_note",
    ]);
    expect(readOnlyOf([at(renamed, 0, 30), post, at(renamed, 40, 41)])).toEqual(
      [],
    );
    expect(
      readOnlyOf([
        at(original, 0, 5),
        { ...post, response: original.response! },
        at(original, 15, 25),
        at(renamed, 40, 41),
      ]),
    ).toEqual([]);
    expect(
      readOnlyOf([
        at(original, 0, 9),
        at(renamed, 1, 2),
        post,
        at(renamed, 40, 41),
      ]),
    ).toEqual([]);
  });

  it("compares a POST with a read begun after another write, which shows that write's effect", () => {
    const message = { id: 1001, body: "hello" };
    const get = (start: number, end: number, status = 200): Call => ({
      method: "GET",
      path: "/api/messages/1001",
      template: "/api/messages/{id}",
      tool: "get_message",
      status,
      response: status === 404 ? { error: "Not found" } : message,
      start,
      end,
    });
    const put: Call = {
      method: "PUT",
      path: "/api/messages/1001",
      template: "/api/messages/{id}",
      tool: "put_message",
      response: message,
      start: 1,
      end: 2,
    };
    const consume: Call = {
      method: "POST",
      path: "/api/messages/1001/ids",
      template: "/api/messages/{id}/ids",
      tool: "post_ids",
      response: ["1001"],
      start: 10,
      end: 11,
    };
    const startedBeforeWrite = get(0, 9, 404);
    const foundMessage = get(3, 4);
    const missingAgain = get(12, 13, 404);
    expect(
      readOnlyOf([startedBeforeWrite, foundMessage, consume, missingAgain]),
    ).toEqual(["post_ids"]);
    expect(
      readOnlyOf([
        startedBeforeWrite,
        put,
        foundMessage,
        consume,
        missingAgain,
      ]),
    ).toEqual([]);
  });

  it("keeps a POST a write when a read of its path finds the entity gone after it", () => {
    const message = { id: 1001, body: "hello" };
    const get = (status: number, response: JsonValue): Call => ({
      method: "GET",
      path: "/api/messages/1001",
      template: "/api/messages/{id}",
      tool: "get_message",
      status,
      response,
    });
    const post: Call = {
      method: "POST",
      path: "/api/messages/1001",
      template: "/api/messages/{id}",
      tool: "post_message",
      response: message,
    };
    expect(readOnlyOf([get(200, message), post, get(200, message)])).toEqual([
      "post_message",
    ]);
    expect(
      readOnlyOf([get(200, message), post, get(404, { error: "Not found" })]),
    ).toEqual([]);
  });
});

describe("read-only decisions over many calls", () => {
  it("scans the records once for eligible GETs shared by many lookup paths", () => {
    const records: StateRecordFacts[] = Array.from(
      { length: 128 },
      (_, ordinal) => ({
        ordinal,
        method: "POST",
        path: `/api/projects/${String(ordinal)}/rpc`,
        query: undefined,
        status: 200,
        timing: { start: undefined, end: undefined, endMs: undefined },
      }),
    );
    const tool = {
      name: "project_status",
      method: "POST",
      path_template: "/api/projects/{id}/rpc",
      record_ordinals: records.map(({ ordinal }) => ordinal),
    };
    const chronology = new StateRecordChronology(records, "record-order");
    let reads = 0;
    for (const [index, record] of records.entries())
      Object.defineProperty(records, index, {
        get() {
          reads += 1;
          return record;
        },
      });
    const result = readOnlyTools(
      [tool],
      records,
      {
        request: () => ({ operation: "getStatus" }),
        withBody: (_ordinal, use) => use(undefined),
        retain: () => undefined,
      },
      chronology,
    );
    expect([...result]).toEqual(["project_status"]);
    expect(reads).toBeGreaterThanOrEqual(records.length);
    expect(reads).toBeLessThan(10 * records.length);
  });

  it("checks later paths in a shared interval without carrying GETs across a write", () => {
    const lookup = (id: string): Call => ({
      method: "POST",
      tool: "post_ids",
      path: `/api/projects/${id}/ids`,
      template: "/api/projects/{id}/ids",
    });
    const read = (id: string, status: number): Call => ({
      method: "GET",
      tool: "get_project",
      path: `/api/projects/${id}`,
      status,
      response: { id },
    });
    const write: Call = {
      method: "PUT",
      tool: "put_project",
      path: "/api/projects/b",
    };
    const calls = [read("b", 200), lookup("a"), lookup("b")];
    expect(readOnlyOf([...calls, read("b", 404)])).toEqual([]);
    expect(readOnlyOf([...calls, read("c", 404)])).toEqual(["post_ids"]);
    expect(readOnlyOf([...calls, write, read("b", 404)])).toEqual(["post_ids"]);
    expect(
      readOnlyOf([
        lookup("a"),
        write,
        read("b", 200),
        lookup("b"),
        read("b", 404),
      ]),
    ).toEqual([]);
  });

  it.each([
    {
      work: "one write-free stretch traversal",
      readPath: "/api/members",
      lookupPath: "/api/members/ids",
      response: [],
    },
    {
      work: "one sweep for preceding reads",
      readPath: "/v1/jobs/statuses",
      lookupPath: "/v1/jobs/statuses",
      response: JOBS,
      request: { jobs: ["night-watch"] },
    },
  ])(
    "bounds method accesses for $work",
    ({ readPath, lookupPath, response, request }) => {
      let visits = 0;
      const calls = 256;
      const records: StateRecordFacts[] = Array.from(
        { length: calls * 2 },
        (_, ordinal) => {
          const read = ordinal % 2 === 0;
          const instant = parseOffsetDateTimeInstant(
            new Date(ordinal).toISOString(),
          );
          return {
            ordinal,
            path: read ? readPath : lookupPath,
            query: undefined,
            status: 200,
            timing: {
              start: { instant, ms: ordinal },
              end: instant,
              endMs: ordinal,
            },
            get method() {
              visits += 1;
              return read ? "GET" : "POST";
            },
          };
        },
      );
      const tools: StateToolFacts[] = [
        {
          name: "get_fixture",
          method: "GET",
          path_template: readPath,
          record_ordinals: Array.from(
            { length: calls },
            (_, index) => index * 2,
          ),
        },
        {
          name: "post_lookup",
          method: "POST",
          path_template: lookupPath,
          record_ordinals: Array.from(
            { length: calls },
            (_, index) => index * 2 + 1,
          ),
        },
      ];
      expect([
        ...readOnlyTools(
          tools,
          records,
          {
            withBody: (_ordinal, use) => use(response),
            request: () => request,
            retain: () => undefined,
          },
          new StateRecordChronology(records, "recorded-start-time"),
        ),
      ]).toEqual(["post_lookup"]);
      expect(visits).toBeLessThan(50 * records.length);
    },
  );
});

describe("read-only decisions over many lines", () => {
  it("reads each related line's records once per call, however many lines the lookup's path relates to", () => {
    let reads = 0;
    const lines = 128;
    const records: StateRecordFacts[] = Array.from(
      { length: lines + 1 },
      (_, index) => {
        const read = index < lines;
        const record = {
          ordinal: index,
          method: read ? "GET" : "POST",
          path: read ? "/api/members" : "/api/members/ids",
          status: 200,
          timing: {
            start: {
              instant: parseOffsetDateTimeInstant(
                new Date(index).toISOString(),
              ),
              ms: index,
            },
            end: parseOffsetDateTimeInstant(new Date(index).toISOString()),
            endMs: index,
          },
        };
        const query = read ? `?page=${String(index)}` : undefined;
        return Object.defineProperty(record, "query", {
          enumerable: true,
          get: () => {
            reads += 1;
            return query;
          },
        }) as StateRecordFacts;
      },
    );
    const tools: StateToolFacts[] = [
      {
        name: "get_members",
        method: "GET",
        path_template: "/api/members",
        record_ordinals: records
          .slice(0, lines)
          .map((record) => record.ordinal),
      },
      {
        name: "post_ids",
        method: "POST",
        path_template: "/api/members/ids",
        record_ordinals: [lines],
      },
    ];
    expect([
      ...readOnlyTools(
        tools,
        records,
        {
          withBody: (_ordinal, use) => use([]),
          request: () => undefined,
          retain: () => undefined,
        },
        new StateRecordChronology(records, "recorded-start-time"),
      ),
    ]).toEqual(["post_ids"]);
    expect(reads).toBeLessThan(20 * records.length);
  });
});

describe("the bodies read-only decisions compare", () => {
  const read = (members: string[]): Call => ({
    method: "GET",
    path: "/api/members",
    tool: "get_members",
    response: members,
  });
  const lookup: Call = {
    method: "POST",
    path: "/api/members/ids",
    tool: "post_ids",
    response: ["a"],
  };
  const refresh: Call = {
    method: "POST",
    path: "/api/collections/_superusers/auth-refresh",
    tool: "post_auth_refresh",
    response: { token: "x" },
  };
  const calls = [read(["a"]), lookup, lookup, refresh, read(["a", "b"])];

  it("parses each read once across a tool's calls and the passes that drop vetoed tools", () => {
    const parses = new Map<number, number>();
    expect(
      readOnlyOf(calls, {
        withBody: (ordinal, use) => {
          parses.set(ordinal, (parses.get(ordinal) ?? 0) + 1);
          return use(calls[ordinal]?.response);
        },
      }),
    ).toEqual(["post_auth_refresh"]);
    expect([...parses].filter(([, count]) => count > 1)).toEqual([]);
  });

  it("compares bodies only while their parse is charged, and charges what it keeps of each", () => {
    const [parsed, outside] = [new Set<number>(), new Set<number>()];
    let parsing = false;
    let retained = 0;
    expect(
      readOnlyOf(calls, {
        withBody: (ordinal, use) => {
          parsed.add(ordinal);
          const body = calls[ordinal]?.response;
          parsing = true;
          try {
            return use(
              typeof body === "object" && body !== null
                ? new Proxy(body, {
                    get: (target, key, receiver) => {
                      if (!parsing) outside.add(ordinal);
                      return Reflect.get(target, key, receiver) as unknown;
                    },
                  })
                : body,
            );
          } finally {
            parsing = false;
          }
        },
        retain: (bytes) => {
          retained += bytes;
        },
      }),
    ).toEqual(["post_auth_refresh"]);
    expect([...outside]).toEqual([]);
    expect(retained).toBeGreaterThanOrEqual(parsed.size * 64);
  });
});
