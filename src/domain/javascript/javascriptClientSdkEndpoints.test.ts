import { describe, expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { resolveBundleClientSdkFindings } from "./javascriptClientSdkEndpoints.js";

const sdkEndpoints = (source: string) =>
  analyzeJavaScriptStaticSource(source).endpoints.filter(
    (endpoint) => endpoint.sdk_profile === "supabase-js",
  );

describe("supabase-js client SDK static endpoint detection", () => {
  it("recognizes from, rpc, functions.invoke, and storage.from on an explicit createClient binding with literal origin", () => {
    const source = `
      import { createClient } from "@supabase/supabase-js";
      const supabase = createClient("https://proj123.supabase.co", "eyJhbGciOiJIUzI1NiJ9.payload.sig");

      await supabase.from("items").select("id,title").eq("list_id", listId).order("created_at", { ascending: false });
      await supabase.from("items").select("id", { count: "exact", head: true });
      await supabase.from("items").insert({ list_id: listId, title }).select().single();
      await supabase.from("items").update({ done: true }).eq("id", itemId);
      await supabase.from("items").upsert([{ id: itemId, title }]);
      await supabase.from("items").delete().eq("id", itemId);
      await supabase.schema("private").from("audit_logs").select("*").in("actor_id", ids);
      await supabase.rpc("create_item", { list_id: listId, title });
      await supabase.rpc("count_items", { org_id: orgId }, { get: true });
      await supabase.functions.invoke("send-email", { body: { to: email, subject } });
      await supabase.functions.invoke("health-check", { method: "GET" });
      await supabase.storage.from("avatars").upload("users/1.png", file, { upsert: true });
      await supabase.storage.from("avatars").download(dynamicPath);
      supabase.storage.from("avatars").getPublicUrl("logo.png");
      await supabase.storage.from("avatars").list("users");
      await supabase.storage.from("avatars").remove(["old.png"]);
    `;
    const found = sdkEndpoints(source);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "GET",
          mechanism: "sdk:supabase-js:from.select",
          target_name: "items",
          argument_keys: ["created_at", "list_id"],
          binding_evidence: expect.objectContaining({
            state: "observed",
            basis: "client-factory-binding",
            receiver: "supabase",
            origin_source: "literal-factory",
          }),
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "HEAD",
          mechanism: "sdk:supabase-js:from.select",
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "POST",
          mechanism: "sdk:supabase-js:from.insert",
          argument_keys: ["list_id", "title"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "PATCH",
          mechanism: "sdk:supabase-js:from.update",
          argument_keys: ["done", "id"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "POST",
          mechanism: "sdk:supabase-js:from.upsert",
          argument_keys: ["id", "title"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/items",
          method: "DELETE",
          mechanism: "sdk:supabase-js:from.delete",
          argument_keys: ["id"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/audit_logs",
          method: "GET",
          target_name: "audit_logs",
          argument_keys: ["actor_id"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/rpc/create_item",
          method: "POST",
          mechanism: "sdk:supabase-js:rpc",
          target_name: "create_item",
          argument_keys: ["list_id", "title"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/rest/v1/rpc/count_items",
          method: "GET",
          mechanism: "sdk:supabase-js:rpc",
          target_name: "count_items",
          argument_keys: ["org_id"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/functions/v1/send-email",
          method: "POST",
          mechanism: "sdk:supabase-js:functions.invoke",
          target_name: "send-email",
          argument_keys: ["subject", "to"],
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/functions/v1/health-check",
          method: "GET",
          mechanism: "sdk:supabase-js:functions.invoke",
          target_name: "health-check",
        }),
        expect.objectContaining({
          value:
            "https://proj123.supabase.co/storage/v1/object/avatars/users/1.png",
          method: "POST",
          mechanism: "sdk:supabase-js:storage.upload",
          target_name: "avatars",
          argument_keys: ["upsert"],
        }),
        expect.objectContaining({
          value:
            "https://proj123.supabase.co/storage/v1/object/avatars/${dynamicPath}",
          resolution: "partial",
          method: "GET",
          mechanism: "sdk:supabase-js:storage.download",
          target_name: "avatars",
        }),
        expect.objectContaining({
          value:
            "https://proj123.supabase.co/storage/v1/object/public/avatars/logo.png",
          method: "GET",
          mechanism: "sdk:supabase-js:storage.getPublicUrl",
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/storage/v1/object/list/avatars",
          method: "POST",
          mechanism: "sdk:supabase-js:storage.list",
        }),
        expect.objectContaining({
          value: "https://proj123.supabase.co/storage/v1/object/avatars",
          method: "DELETE",
          mechanism: "sdk:supabase-js:storage.remove",
        }),
      ]),
    );
    expect(found).toHaveLength(16);
  });

  it("keeps origin unknown when client URL is dynamic and supports Promise .then chains", () => {
    const source = `
      import { createClient } from "@supabase/supabase-js";
      const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_KEY);
      supabase.from("tasks").select("*").eq("owner_id", uid).then((r) => r.data);
      supabase.rpc("archive_task", { task_id: tid }).then(handle);
      supabase.functions.invoke("notify", { body: JSON.stringify({ task_id: tid }) }).catch(log);
    `;
    const found = sdkEndpoints(source);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "/rest/v1/tasks",
          method: "GET",
          argument_keys: ["owner_id"],
          binding_evidence: expect.objectContaining({
            state: "observed",
            origin_source: "unknown",
          }),
        }),
        expect.objectContaining({
          value: "/rest/v1/rpc/archive_task",
          method: "POST",
          argument_keys: ["task_id"],
          binding_evidence: expect.objectContaining({
            state: "observed",
            origin_source: "unknown",
          }),
        }),
        expect.objectContaining({
          value: "/functions/v1/notify",
          method: "POST",
          argument_keys: ["task_id"],
          binding_evidence: expect.objectContaining({
            state: "observed",
            origin_source: "unknown",
          }),
        }),
      ]),
    );
    expect(found).toHaveLength(3);
  });

  it("keeps minified receivers inferred while retaining binding evidence", () => {
    const source = `
      const u = "https://minproj.supabase.co";
      const e = Ve(u, "eyJhbGciOiJIUzI1NiJ9.eyJ.sig");
      e.from("lists").select("id,name").eq("user_id", a);
      e.rpc("create_list", { name: b });
      e.functions.invoke("sync-list", { body: { list_id: c } });
    `;
    const found = sdkEndpoints(source);
    expect(found).toHaveLength(3);
    for (const endpoint of found) {
      expect(endpoint.value.startsWith("https://minproj.supabase.co/")).toBe(
        true,
      );
      expect(endpoint.binding_evidence).toMatchObject({
        state: "inferred",
        basis: "client-factory-binding",
        receiver: "e",
        origin_source: "literal-factory",
      });
    }
  });

  it("avoids false positives on standard globals and uncorroborated non-Supabase rpc calls", () => {
    const source = `
      const arr = Array.from("items");
      const buf = Buffer.from("hello");
      const out = customTransport.rpc("ping", { ok: true });
      const req = other.from("source").map((x) => x);
    `;
    const analysis = analyzeJavaScriptStaticSource(source);
    expect(
      analysis.endpoints.filter((e) => e.sdk_profile === "supabase-js"),
    ).toEqual([]);
    const resolved = resolveBundleClientSdkFindings([
      {
        id: "app.js",
        endpoints: analysis.endpoints,
        sdkClients: analysis.sdk_clients ?? [],
        deferredCalls: analysis.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[0]?.promotedCalls).toEqual([]);
  });

  it("resolves cross-chunk minified client imports, deferred rpc calls, and unique bundle origins", () => {
    const clientChunk = analyzeJavaScriptStaticSource(`
      const r = "https://splitproj.supabase.co";
      const s = Ve(r, "eyJhbGciOiJIUzI1NiJ9.eyJ.sig");
      export { s as a };
    `);
    const rpcOnlyChunk = analyzeJavaScriptStaticSource(`
      import { a as t } from "./supabase-chunk.js";
      export async function create(x) {
        await t.rpc("create_item", { list_id: x, title: "Hello" });
      }
    `);
    const functionsChunk = analyzeJavaScriptStaticSource(`
      import { a as t } from "./supabase-chunk.js";
      export async function notify(x) {
        await t.functions.invoke("notify-owner", { body: { list_id: x } });
      }
    `);
    expect(rpcOnlyChunk.deferred_sdk_calls).toHaveLength(1);
    const resolved = resolveBundleClientSdkFindings([
      {
        id: "assets/supabase-chunk.js",
        endpoints: clientChunk.endpoints,
        sdkClients: clientChunk.sdk_clients ?? [],
        deferredCalls: clientChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "assets/rpc-chunk.js",
        endpoints: rpcOnlyChunk.endpoints,
        sdkClients: rpcOnlyChunk.sdk_clients ?? [],
        deferredCalls: rpcOnlyChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "assets/functions-chunk.js",
        endpoints: functionsChunk.endpoints,
        sdkClients: functionsChunk.sdk_clients ?? [],
        deferredCalls: functionsChunk.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[1]!.promotedCalls).toContainEqual(
      expect.objectContaining({
        resolvedValue: "https://splitproj.supabase.co/rest/v1/rpc/create_item",
        method: "POST",
        target_name: "create_item",
        argument_keys: ["list_id", "title"],
        binding_evidence: expect.objectContaining({
          state: "inferred",
          basis: "imported-client-binding",
          receiver: "t",
          resolved_source: "assets/supabase-chunk.js",
          origin_source: "literal-factory",
        }),
      }),
    );
    expect(resolved[2]!.endpoints).toContainEqual(
      expect.objectContaining({
        value: "https://splitproj.supabase.co/functions/v1/notify-owner",
        method: "POST",
        argument_keys: ["list_id"],
        binding_evidence: expect.objectContaining({
          state: "inferred",
          basis: "imported-client-binding",
          receiver: "t",
          import_specifier: "./supabase-chunk.js",
          imported_name: "a",
          resolved_source: "assets/supabase-chunk.js",
          origin_source: "literal-factory",
        }),
      }),
    );
  });

  it("leaves origin unknown when multiple distinct Supabase origins exist across a bundle", () => {
    const chunkA = analyzeJavaScriptStaticSource(
      `export const a = createClient("https://one.supabase.co", "eyJ1.a.b");`,
    );
    const chunkB = analyzeJavaScriptStaticSource(
      `export const b = createClient("https://two.supabase.co", "eyJ2.a.b");`,
    );
    const caller = analyzeJavaScriptStaticSource(
      `function f(c) { return c.functions.invoke("ping", { body: { k: 1 } }); }`,
    );
    const resolved = resolveBundleClientSdkFindings([
      {
        id: "a.js",
        endpoints: chunkA.endpoints,
        sdkClients: chunkA.sdk_clients ?? [],
        deferredCalls: chunkA.deferred_sdk_calls ?? [],
      },
      {
        id: "b.js",
        endpoints: chunkB.endpoints,
        sdkClients: chunkB.sdk_clients ?? [],
        deferredCalls: chunkB.deferred_sdk_calls ?? [],
      },
      {
        id: "caller.js",
        endpoints: caller.endpoints,
        sdkClients: caller.sdk_clients ?? [],
        deferredCalls: caller.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[2]?.endpoints[0]).toMatchObject({
      value: "/functions/v1/ping",
      binding_evidence: { origin_source: "unknown" },
    });
  });

  it("keeps dynamic client origins unknown even when a literal project URL appears elsewhere in the file or bundle", () => {
    const sameFile = sdkEndpoints(`
      import { createClient } from "@supabase/supabase-js";
      const staticClient = createClient("https://staticproj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
      const dynamicClient = createClient(runtimeUrl, runtimeKey);
      staticClient.from("static_items").select("*");
      dynamicClient.from("dynamic_items").select("*");
    `);
    const dynamicFinding = sameFile.find(
      (endpoint) => endpoint.target_name === "dynamic_items",
    );
    expect(dynamicFinding).toMatchObject({
      value: "/rest/v1/dynamic_items",
      binding_evidence: { origin_source: "unknown", receiver: "dynamicClient" },
    });

    const exportedDynamic = analyzeJavaScriptStaticSource(`
      import { createClient } from "@supabase/supabase-js";
      export const sb = createClient(process.env.URL, process.env.KEY);
    `);
    const literalSibling = analyzeJavaScriptStaticSource(
      `export const other = createClient("https://sibling.supabase.co", "eyJ1.a.b");`,
    );
    const consumer = analyzeJavaScriptStaticSource(`
      import { sb } from "./dyn.js";
      sb.from("rows").select("*");
      sb.rpc("do_work", { ok: true });
    `);
    const resolved = resolveBundleClientSdkFindings([
      {
        id: "dyn.js",
        endpoints: exportedDynamic.endpoints,
        sdkClients: exportedDynamic.sdk_clients ?? [],
        deferredCalls: exportedDynamic.deferred_sdk_calls ?? [],
      },
      {
        id: "sibling.js",
        endpoints: literalSibling.endpoints,
        sdkClients: literalSibling.sdk_clients ?? [],
        deferredCalls: literalSibling.deferred_sdk_calls ?? [],
      },
      {
        id: "consumer.js",
        endpoints: consumer.endpoints,
        sdkClients: consumer.sdk_clients ?? [],
        deferredCalls: consumer.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[2]?.promotedCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resolvedValue: "/rest/v1/rows",
          binding_evidence: expect.objectContaining({
            resolved_source: "dyn.js",
            origin_source: "unknown",
          }),
        }),
        expect.objectContaining({
          resolvedValue: "/rest/v1/rpc/do_work",
          binding_evidence: expect.objectContaining({
            resolved_source: "dyn.js",
            origin_source: "unknown",
          }),
        }),
      ]),
    );
  });

  it("resolves stable option objects and leaves HTTP method unknown when options are dynamic", () => {
    const found = sdkEndpoints(`
      import { createClient } from "@supabase/supabase-js";
      const supabase = createClient("https://proj123.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
      const getOpts = { get: true };
      const headOpts = { head: true };
      const invokeGet = { method: "GET", body: { page: 1 } };
      supabase.rpc("count_items", { org_id: 1 }, getOpts);
      supabase.from("items").select("*", headOpts);
      supabase.functions.invoke("fetch-summary", invokeGet);
      function callDynamic(dynOpts) {
        supabase.rpc("dyn_rpc", { id: 1 }, dynOpts);
        supabase.from("dyn_table").select("*", dynOpts);
        supabase.functions.invoke("dyn-fn", dynOpts);
        supabase.rpc("spread_rpc", {}, { ...dynOpts });
      }
    `);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target_name: "count_items",
          method: "GET",
        }),
        expect.objectContaining({
          target_name: "items",
          method: "HEAD",
        }),
        expect.objectContaining({
          target_name: "fetch-summary",
          method: "GET",
          argument_keys: ["page"],
        }),
      ]),
    );
    for (const target of ["dyn_rpc", "dyn_table", "dyn-fn", "spread_rpc"]) {
      const match = found.find((endpoint) => endpoint.target_name === target);
      expect(match).toBeDefined();
      expect(match?.method).toBeUndefined();
    }
  });

  it("keeps table and rpc endpoints when the chain uses newer postgrest-js filters and modifiers", () => {
    const client = `
      import { createClient } from "@supabase/supabase-js";
      const db = createClient("https://demo.supabase.co", "sb_publishable_x");
    `;
    const columnFilters = [
      `eq("a", 1)`,
      `likeAllOf("a", ["x%"])`,
      `likeAnyOf("a", ["x%"])`,
      `ilikeAllOf("a", ["x%"])`,
      `ilikeAnyOf("a", ["x%"])`,
      `regexMatch("a", "^x")`,
      `regexIMatch("a", "^x")`,
      `isDistinct("a", null)`,
      `notIn("a", [1, 2])`,
    ];
    const modifiers = [
      `maxAffected(1)`,
      `stripNulls()`,
      `setHeader("x-trace", "1")`,
      `retry(false)`,
    ];
    for (const call of [...columnFilters, ...modifiers]) {
      const columns = columnFilters.includes(call) ? ["a"] : [];
      const found = sdkEndpoints(`${client}
        await db.from("items").select("*").${call};
        await db.from("items").delete().eq("id", 1).${call};
        await db.rpc("archive", { p: 1 }).${call};
      `).map(({ value, method, mechanism, argument_keys }) => ({
        value,
        method,
        mechanism,
        argument_keys: argument_keys ?? [],
      }));
      expect(found, call).toHaveLength(3);
      expect(found, call).toEqual(
        expect.arrayContaining([
          {
            value: "https://demo.supabase.co/rest/v1/items",
            method: "GET",
            mechanism: "sdk:supabase-js:from.select",
            argument_keys: columns,
          },
          {
            value: "https://demo.supabase.co/rest/v1/items",
            method: "DELETE",
            mechanism: "sdk:supabase-js:from.delete",
            argument_keys: [...columns, "id"],
          },
          {
            value: "https://demo.supabase.co/rest/v1/rpc/archive",
            method: "POST",
            mechanism: "sdk:supabase-js:rpc",
            argument_keys: ["p"],
          },
        ]),
      );
    }

    expect(
      sdkEndpoints(`${client}
        await db.from("items").select("*").notASupabaseMethod("a");
        await db.rpc("archive", { p: 1 }).notASupabaseMethod("a");
      `),
    ).toEqual([]);
  });

  it("rejects foreign query/client packages and uncorroborated table builders, while keeping local @/ path aliases and rejecting unimported bundle rpc", () => {
    const foreignSource = `
      import knex from "knex";
      import { createClient } from "redis";
      import { createClient as customCreate } from "other-sdk";
      const db = knex({ client: "pg" });
      db.from("items").select("*");
      knex.from("orders").select("*");
      const redis = createClient("https://redis.example.com", {});
      const other = customCreate("https://custom.example.com", { timeout: 1000 });
      const plain = createClient("https://plain.example.com", { timeout: 500 });
    `;
    const foreignAnalysis = analyzeJavaScriptStaticSource(foreignSource);
    expect(
      foreignAnalysis.endpoints.filter((e) => e.sdk_profile === "supabase-js"),
    ).toEqual([]);

    const aliasSource = `
      import { supabase } from "@/integrations/supabase/client";
      supabase.from("items").select("*").eq("id", itemId);
      supabase.rpc("approve_item", { id: itemId });
      supabase.functions.invoke("notify", { body: { id: itemId } });
      supabase.storage.from("avatars").toString();
      supabase.storage.from("avatars").upload("a.png", file);
    `;
    const aliasFound = sdkEndpoints(aliasSource);
    expect(aliasFound).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "/rest/v1/items",
          method: "GET",
          target_name: "items",
        }),
        expect.objectContaining({
          value: "/rest/v1/rpc/approve_item",
          method: "POST",
        }),
        expect.objectContaining({
          value: "/functions/v1/notify",
          method: "POST",
        }),
        expect.objectContaining({
          value: "/storage/v1/object/avatars/a.png",
          method: "POST",
        }),
      ]),
    );

    const sbChunk = analyzeJavaScriptStaticSource(`
      import { createClient } from "@supabase/supabase-js";
      export const sb = createClient("https://proj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
    `);
    const sqlChunk = analyzeJavaScriptStaticSource(`
      export function query(builder, localTransport) {
        localTransport.rpc("ping", { ok: true });
        return builder.from("rows").select("*");
      }
    `);
    const resolved = resolveBundleClientSdkFindings([
      {
        id: "sb.js",
        endpoints: sbChunk.endpoints,
        sdkClients: sbChunk.sdk_clients ?? [],
        deferredCalls: sbChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "sql.js",
        endpoints: sqlChunk.endpoints,
        sdkClients: sqlChunk.sdk_clients ?? [],
        deferredCalls: sqlChunk.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[1]?.endpoints).toEqual([]);
    expect(resolved[1]?.promotedCalls).toEqual([]);
  });

  it("supports namespace factory chains, re-exported clients, marker-only runtimes, bounded alias chains, and overrides leaked literal origins", () => {
    const namespaceFound = sdkEndpoints(`
      import * as sdk from "@supabase/supabase-js";
      sdk.createClient("https://nsproj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b").from("notes").select("*");
      sdk.createClient("https://nsproj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b").rpc("flush_notes", {});
    `);
    expect(namespaceFound).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "https://nsproj.supabase.co/rest/v1/notes",
          method: "GET",
          mechanism: "sdk:supabase-js:from.select",
        }),
        expect.objectContaining({
          value: "https://nsproj.supabase.co/rest/v1/rpc/flush_notes",
          method: "POST",
          mechanism: "sdk:supabase-js:rpc",
        }),
      ]),
    );

    const chainLines = ['const a0 = "https://deepproj.supabase.co";'];
    for (let i = 1; i <= 250; i += 1)
      chainLines.push(`const a${i} = a${i - 1};`);
    chainLines.push(
      'import { createClient } from "@supabase/supabase-js";',
      'const c = createClient(a250, "eyJhbGciOiJIUzI1NiJ9.a.b");',
      'c.from("deep_items").select("*");',
    );
    expect(() => sdkEndpoints(chainLines.join("\n"))).not.toThrow();

    const clientChunk = analyzeJavaScriptStaticSource(`
      import { createClient } from "@supabase/supabase-js";
      export const db = createClient("https://reexport.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
    `);
    const barrelChunk = analyzeJavaScriptStaticSource(`
      export { db } from "./client.js";
    `);
    const consumerChunk = analyzeJavaScriptStaticSource(`
      import { db } from "./index.js";
      db.from("widgets").select("*");
    `);
    const runtimeMarkerChunk = analyzeJavaScriptStaticSource(`
      const marker = "PostgrestClient";
      export const customClient = makeWrapper(runtimeConfig);
    `);
    const markerRpcCaller = analyzeJavaScriptStaticSource(`
      import { customClient } from "./runtime.js";
      customClient.rpc("create_widget", { title: "hi" });
    `);
    const dynOriginClient = analyzeJavaScriptStaticSource(`
      import { createClient } from "@supabase/supabase-js";
      export const dynDb = createClient(runtimeUrl, runtimeKey);
    `);
    const consumerWithUnrelatedLiteral = analyzeJavaScriptStaticSource(`
      import { dynDb } from "./dyn-client.js";
      const docUrl = "https://wrongliteral.supabase.co";
      dynDb.functions.invoke("dyn-edge", { body: { a: 1 } });
    `);
    const bundleResolved = resolveBundleClientSdkFindings([
      {
        id: "src/client.js",
        endpoints: clientChunk.endpoints,
        sdkClients: clientChunk.sdk_clients ?? [],
        deferredCalls: clientChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/index.js",
        endpoints: barrelChunk.endpoints,
        sdkClients: barrelChunk.sdk_clients ?? [],
        deferredCalls: barrelChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/consumer.js",
        endpoints: consumerChunk.endpoints,
        sdkClients: consumerChunk.sdk_clients ?? [],
        deferredCalls: consumerChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/runtime.js",
        endpoints: runtimeMarkerChunk.endpoints,
        sdkClients: runtimeMarkerChunk.sdk_clients ?? [],
        deferredCalls: runtimeMarkerChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/caller.js",
        endpoints: markerRpcCaller.endpoints,
        sdkClients: markerRpcCaller.sdk_clients ?? [],
        deferredCalls: markerRpcCaller.deferred_sdk_calls ?? [],
      },
      {
        id: "src/dyn-client.js",
        endpoints: dynOriginClient.endpoints,
        sdkClients: dynOriginClient.sdk_clients ?? [],
        deferredCalls: dynOriginClient.deferred_sdk_calls ?? [],
      },
      {
        id: "src/dyn-consumer.js",
        endpoints: consumerWithUnrelatedLiteral.endpoints,
        sdkClients: consumerWithUnrelatedLiteral.sdk_clients ?? [],
        deferredCalls: consumerWithUnrelatedLiteral.deferred_sdk_calls ?? [],
      },
    ]);
    expect(bundleResolved[2]?.promotedCalls).toContainEqual(
      expect.objectContaining({
        resolvedValue: "https://reexport.supabase.co/rest/v1/widgets",
        binding_evidence: expect.objectContaining({
          resolved_source: "src/client.js",
          origin_source: "literal-factory",
        }),
      }),
    );
    expect(bundleResolved[4]?.promotedCalls).toContainEqual(
      expect.objectContaining({
        resolvedValue: "/rest/v1/rpc/create_widget",
        binding_evidence: expect.objectContaining({
          resolved_source: "src/runtime.js",
          origin_source: "unknown",
        }),
      }),
    );
    expect(bundleResolved[6]?.endpoints[0]).toMatchObject({
      value: "/functions/v1/dyn-edge",
      binding_evidence: expect.objectContaining({
        resolved_source: "src/dyn-client.js",
        origin_source: "unknown",
      }),
    });

    const shadowedBarrel = analyzeJavaScriptStaticSource(`
      export * from "./client.js";
      export const db = { from: () => ({ select: () => [] }) };
    `);
    const shadowedConsumer = analyzeJavaScriptStaticSource(`
      import { db } from "./shadow-index.js";
      db.from("items").select("*");
    `);
    const shadowedBundle = resolveBundleClientSdkFindings([
      {
        id: "src/client.js",
        endpoints: clientChunk.endpoints,
        sdkClients: clientChunk.sdk_clients ?? [],
        deferredCalls: clientChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/shadow-index.js",
        endpoints: shadowedBarrel.endpoints,
        sdkClients: shadowedBarrel.sdk_clients ?? [],
        deferredCalls: shadowedBarrel.deferred_sdk_calls ?? [],
      },
      {
        id: "src/shadow-consumer.js",
        endpoints: shadowedConsumer.endpoints,
        sdkClients: shadowedConsumer.sdk_clients ?? [],
        deferredCalls: shadowedConsumer.deferred_sdk_calls ?? [],
      },
      {
        id: "src/runtime.js",
        endpoints: runtimeMarkerChunk.endpoints,
        sdkClients: runtimeMarkerChunk.sdk_clients ?? [],
        deferredCalls: runtimeMarkerChunk.deferred_sdk_calls ?? [],
      },
      {
        id: "src/caller.js",
        endpoints: markerRpcCaller.endpoints,
        sdkClients: markerRpcCaller.sdk_clients ?? [],
        deferredCalls: markerRpcCaller.deferred_sdk_calls ?? [],
      },
    ]);
    expect(shadowedBundle[2]?.promotedCalls).toEqual([]);
    expect(shadowedBundle[4]?.promotedCalls[0]).toMatchObject({
      resolvedValue: "/rest/v1/rpc/create_widget",
      binding_evidence: {
        resolved_source: "src/runtime.js",
        origin_source: "unknown",
      },
    });
  });
});

it.each([
  'function createBrowserClient(){return {rpc(){return 1}}} const database=createBrowserClient(); database.rpc("local_only");',
  'function createServerClient(){return {rpc(){return 1}}} const database=createServerClient(); database.rpc("local_only");',
  'const marker="StorageClient"; function createClient(){return {rpc(){return 1}}} const database=createClient("https://api.example.test", "plain-key"); database.rpc("local_only");',
  'import supabase from "unlisted-client-sdk"; supabase.from("local_only").select("*");',
  'const supabase={rpc(){return 1}}; supabase.rpc("local_only");',
  'const local={functions:{invoke(){return 1}}}; local.functions.invoke("local_only");',
  'const local={storage:{from(){return {upload(){return 1}}}}}; local.storage.from("bucket").upload("local_only", file);',
])(
  "does not establish SDK provenance from local names or unrelated imports: %s",
  (source) => {
    expect(sdkEndpoints(source)).toEqual([]);
  },
);

it.each([
  [
    'export * from "./one.js"; export * from "./two.js";',
    'export const db = createClient("https://same.supabase.co", "eyJ1.a.b");',
  ],
  [
    'export * from "./one.js"; export const { db } = localObject;',
    "export const unused = 1;",
  ],
  [
    'export * from "./one.js"; export const [db] = localArray;',
    "export const unused = 1;",
  ],
])(
  "does not promote ambiguous or destructured-shadowed exports",
  (barrel, second) => {
    const sources = [
      [
        "one.js",
        'import { createClient } from "@supabase/supabase-js"; export const db = createClient("https://same.supabase.co", "key");',
      ],
      ["two.js", second],
      ["index.js", barrel],
      ["consumer.js", 'import { db } from "./index.js"; db.rpc("ping");'],
    ];
    const units = sources.map(([id, source]) => {
      const analyzed = analyzeJavaScriptStaticSource(source!);
      return {
        id: id!,
        endpoints: analyzed.endpoints,
        sdkClients: analyzed.sdk_clients ?? [],
        deferredCalls: analyzed.deferred_sdk_calls ?? [],
      };
    });
    expect(resolveBundleClientSdkFindings(units).at(-1)?.promotedCalls).toEqual(
      [],
    );
  },
);

it("deduplicates a diamond that forwards the same client binding", () => {
  const sources = [
    [
      "client.js",
      'import { createClient } from "@supabase/supabase-js"; export const db = createClient("https://same.supabase.co", "key");',
    ],
    ["one.js", 'export { db } from "./client.js";'],
    ["two.js", 'export { db } from "./client.js";'],
    ["index.js", 'export * from "./one.js"; export * from "./two.js";'],
    ["consumer.js", 'import { db } from "./index.js"; db.rpc("ping");'],
  ];
  const units = sources.map(([id, source]) => {
    const analyzed = analyzeJavaScriptStaticSource(source!);
    return {
      id: id!,
      endpoints: analyzed.endpoints,
      sdkClients: analyzed.sdk_clients ?? [],
      deferredCalls: analyzed.deferred_sdk_calls ?? [],
    };
  });
  expect(
    resolveBundleClientSdkFindings(units).at(-1)?.promotedCalls[0]
      ?.resolvedValue,
  ).toBe("https://same.supabase.co/rest/v1/rpc/ping");
});

it("deduplicates differently named exports of the same original client", () => {
  const sources = [
    [
      "client.js",
      'import { createClient } from "@supabase/supabase-js"; const real = createClient("https://same.supabase.co", "key"); const alias = real; export { real as x, alias as y };',
    ],
    ["one.js", 'export { x as db } from "./client.js";'],
    ["two.js", 'export { y as db } from "./client.js";'],
    ["index.js", 'export * from "./one.js"; export * from "./two.js";'],
    ["consumer.js", 'import { db } from "./index.js"; db.rpc("ping");'],
  ];
  const units = sources.map(([id, source]) => {
    const analyzed = analyzeJavaScriptStaticSource(source!);
    return {
      id: id!,
      endpoints: analyzed.endpoints,
      sdkClients: analyzed.sdk_clients ?? [],
      deferredCalls: analyzed.deferred_sdk_calls ?? [],
    };
  });
  expect(
    resolveBundleClientSdkFindings(units).at(-1)?.promotedCalls[0]
      ?.resolvedValue,
  ).toBe("https://same.supabase.co/rest/v1/rpc/ping");
});

it.each([
  "$lib/supabase",
  "src/lib/supabase",
  "@company/db",
  "unlisted-client-sdk",
])(
  "keeps unresolved imports as deferred calls without borrowing a bundle origin: %s",
  (specifier) => {
    const caller = analyzeJavaScriptStaticSource(
      'import { client as supabase } from "' +
        specifier +
        '"; supabase.from("items").select("*"); supabase.rpc("ping");',
    );
    expect(caller.deferred_sdk_calls).toHaveLength(2);
    expect(
      caller.endpoints.filter(
        (endpoint) => endpoint.sdk_profile === "supabase-js",
      ),
    ).toEqual([]);
    const client = analyzeJavaScriptStaticSource(
      'import { createClient } from "@supabase/supabase-js"; export const client = createClient("https://other.supabase.co", "key");',
    );
    const resolved = resolveBundleClientSdkFindings([
      {
        id: specifier,
        endpoints: client.endpoints,
        sdkClients: client.sdk_clients ?? [],
        deferredCalls: client.deferred_sdk_calls ?? [],
      },
      {
        id: "caller.js",
        endpoints: caller.endpoints,
        sdkClients: caller.sdk_clients ?? [],
        deferredCalls: caller.deferred_sdk_calls ?? [],
      },
    ]);
    expect(resolved[1]?.endpoints).toEqual([]);
    expect(resolved[1]?.promotedCalls).toEqual([]);
  },
);

const markerCandidateBundle = (
  exporter: string,
  consumer = "customClient.rpc('save_widget')",
  markerElsewhere = false,
) => {
  const sources = [
    ["src/runtime.js", exporter],
    [
      "src/caller.js",
      'import { customClient } from "./runtime.js"; ' + consumer,
    ],
    ...(markerElsewhere
      ? [["src/marker.js", 'const marker = "PostgrestClient";']]
      : []),
  ];
  return resolveBundleClientSdkFindings(
    sources.map(([id, source]) => {
      const facts = analyzeJavaScriptStaticSource(source!);
      return {
        id: id!,
        endpoints: facts.endpoints,
        sdkClients: facts.sdk_clients ?? [],
        deferredCalls: facts.deferred_sdk_calls ?? [],
      };
    }),
  )[1]!;
};

it("retains same-source marker inference only for opaque factory exports", () => {
  const result = markerCandidateBundle(
    'const marker = "PostgrestClient"; export const customClient = makeWrapper(runtimeConfig);',
  );
  expect(result.promotedCalls).toMatchObject([
    {
      resolvedValue: "/rest/v1/rpc/save_widget",
      binding_evidence: {
        state: "inferred",
        origin_source: "unknown",
        resolved_source: "src/runtime.js",
      },
    },
  ]);
  expect(
    markerCandidateBundle(
      'const marker = "PostgrestClient"; export const customClient = makeWrapper(runtimeConfig);',
      'customClient.from("widgets").select("*")',
    ).promotedCalls,
  ).toEqual([]);
});

it.each([
  "export const customClient = { rpc(){ return 1 } };",
  "export function customClient() {}",
  "export const customClient = () => 1;",
  "export const customClient = 42;",
  "function makeWrapper(){ return { rpc(){ return 1 } } } export const customClient = makeWrapper();",
  'import makeWrapper from "unknown-wrapper"; export const customClient = makeWrapper(runtimeConfig);',
  'import knex from "knex"; export const customClient = knex(runtimeConfig);',
])(
  "keeps a known or externally unresolved non-client export ineligible: %s",
  (exporter) => {
    expect(
      markerCandidateBundle('const marker = "PostgrestClient"; ' + exporter)
        .promotedCalls,
    ).toEqual([]);
  },
);

it("does not borrow a marker from a different source unit", () => {
  expect(
    markerCandidateBundle(
      "export const customClient = makeWrapper(runtimeConfig);",
      undefined,
      true,
    ).promotedCalls,
  ).toEqual([]);
});

it("requires explicit candidate metadata and keeps wildcard candidates ambiguous", () => {
  const exporter = analyzeJavaScriptStaticSource(
    'const marker = "PostgrestClient"; export const customClient = makeWrapper(runtimeConfig);',
  );
  const caller = analyzeJavaScriptStaticSource(
    'import { customClient } from "./runtime.js"; customClient.rpc("save_widget");',
  );
  const withoutCandidate = (exporter.sdk_clients ?? []).map(
    ({ marker_export_candidates: _candidates, ...summary }) => summary,
  );
  expect(
    resolveBundleClientSdkFindings([
      {
        id: "src/runtime.js",
        endpoints: exporter.endpoints,
        sdkClients: withoutCandidate,
        deferredCalls: exporter.deferred_sdk_calls ?? [],
      },
      {
        id: "src/caller.js",
        endpoints: caller.endpoints,
        sdkClients: caller.sdk_clients ?? [],
        deferredCalls: caller.deferred_sdk_calls ?? [],
      },
    ])[1]?.promotedCalls,
  ).toEqual([]);
  const barrel = analyzeJavaScriptStaticSource(
    'export * from "./one.js"; export * from "./two.js";',
  );
  expect(
    resolveBundleClientSdkFindings([
      ...["src/one.js", "src/two.js"].map((id) => ({
        id,
        endpoints: exporter.endpoints,
        sdkClients: exporter.sdk_clients ?? [],
        deferredCalls: exporter.deferred_sdk_calls ?? [],
      })),
      {
        id: "src/runtime.js",
        endpoints: barrel.endpoints,
        sdkClients: barrel.sdk_clients ?? [],
        deferredCalls: barrel.deferred_sdk_calls ?? [],
      },
      {
        id: "src/caller.js",
        endpoints: caller.endpoints,
        sdkClients: caller.sdk_clients ?? [],
        deferredCalls: caller.deferred_sdk_calls ?? [],
      },
    ])[3]?.promotedCalls,
  ).toEqual([]);
});

it("applies the same marker-candidate rule to named CommonJS exports", () => {
  expect(
    markerCandidateBundle(
      'const marker = "PostgrestClient"; exports.customClient = makeWrapper(runtimeConfig);',
    ).promotedCalls,
  ).toHaveLength(1);
  expect(
    markerCandidateBundle(
      'const marker = "PostgrestClient"; exports.customClient = { rpc(){ return 1 } };',
    ).promotedCalls,
  ).toEqual([]);
});

it.each([
  "const exports = {}; exports.customClient = makeWrapper(runtimeConfig);",
  "const module = { exports: {} }; module.exports.customClient = makeWrapper(runtimeConfig);",
])("does not infer SDK exports from a shadowed CommonJS root: %s", (source) => {
  expect(
    markerCandidateBundle('const marker = "PostgrestClient"; ' + source)
      .promotedCalls,
  ).toEqual([]);
});

it.each([
  'import * as db from "./client.js";',
  'import { namespace as db } from "./barrel.js";',
])(
  "does not promote a module namespace into its single client export: %s",
  (declaration) => {
    const sources = [
      [
        "client.js",
        'import { createClient } from "@supabase/supabase-js"; export const db = createClient("https://project.supabase.co", "public-fixture-key");',
      ],
      ["barrel.js", 'export * as namespace from "./client.js";'],
      [
        "consumer.js",
        declaration +
          ' db.rpc("namespace_only"); db.from("namespace_rows").select("*");',
      ],
      [
        "named.js",
        'import { db } from "./client.js"; db.rpc("named_client"); db.from("named_rows").select("*");',
      ],
      [
        "factory.js",
        'import * as sdk from "@supabase/supabase-js"; const db = sdk.createClient("https://other.supabase.co", "public-fixture-key"); db.rpc("factory_client");',
      ],
    ];
    const units = sources.map(([id, source]) => {
      const result = analyzeJavaScriptStaticSource(source!);
      return {
        id: id!,
        endpoints: result.endpoints,
        sdkClients: result.sdk_clients ?? [],
        deferredCalls: result.deferred_sdk_calls ?? [],
      };
    });
    const resolved = resolveBundleClientSdkFindings(units);
    const namespace = resolved.find((unit) => unit.id === "consumer.js")!;
    expect([...namespace.endpoints, ...namespace.promotedCalls]).toEqual([]);
    const named = resolved.find((unit) => unit.id === "named.js")!;
    expect(
      named.promotedCalls.map((call) => call.resolvedValue).sort(),
    ).toEqual([
      "https://project.supabase.co/rest/v1/named_rows",
      "https://project.supabase.co/rest/v1/rpc/named_client",
    ]);
    const factory = resolved.find((unit) => unit.id === "factory.js")!;
    expect(factory.endpoints).toContainEqual(
      expect.objectContaining({
        value: "https://other.supabase.co/rest/v1/rpc/factory_client",
        binding_evidence: expect.objectContaining({
          origin_source: "literal-factory",
        }),
      }),
    );
  },
);

it.each([
  ['const opts={get:false}; opts.get=true; db.rpc("probe",{},opts);', null],
  ['const opts={get:false}; db.rpc("probe",{},opts); opts.get=true;', "POST"],
  [
    'const opts={get:false}; const alias=opts; alias.get=true; db.rpc("probe",{},opts);',
    null,
  ],
  ['const opts={get:false}; mutate(opts); db.rpc("probe",{},opts);', null],
  [
    'let value=undefined; const opts={get:value}; value=true; db.rpc("probe",{},opts);',
    "POST",
  ],
  ['const value=undefined; db.rpc("probe",{},value);', "POST"],
  ['const value=void unknownCall(); db.rpc("probe",{},value);', "POST"],
  ['db.rpc("probe",{},null);', "POST"],
  ['function run(undefined){db.rpc("probe",{},{get:undefined});}', null],
  ['db.rpc("probe",{},{...unknownOptions});', null],
  ['db.rpc("probe",{},{...unknownOptions,head:true});', "HEAD"],
  ['db.rpc("probe",{},{get:true,head:true});', "HEAD"],
  [
    'const opts={head:false}; opts.head=true; db.from("probe").select("*",opts);',
    null,
  ],
  ['db.from("probe").select("*",{head:null});', "GET"],
  [
    'const opts={method:"POST"}; opts.method="GET"; db.functions.invoke("probe",opts);',
    null,
  ],
  [
    'const opts={method:"GET"}; mutate(opts); db.functions.invoke("probe",opts);',
    null,
  ],
  [
    'let method=undefined; const opts={method}; method="DELETE"; db.functions.invoke("probe",opts);',
    "POST",
  ],
  ['const opts={get:flag?undefined:null}; db.rpc("probe",{},opts);', "POST"],
  ['db.rpc("probe",{},unknownOptions);', null],
  ['const opts={get:unknownValue}; db.rpc("probe",{},opts);', null],
  ['const opts={get:false}; db.rpc("probe",{},opts);', "POST"],
  ['const opts={head:true}; db.from("probe").select("*",opts);', "HEAD"],
  ['const opts={method:"GET"}; db.functions.invoke("probe",opts);', "GET"],
  ['const value=undefined; db.rpc("probe",{},{get:value});', "POST"],
  ['db.rpc("probe",{},{get:flag?undefined:null});', "POST"],
  ['const opts={get:false}; db.rpc("probe",mutate(opts),opts);', null],
  ['const opts={get:false}; db.rpc("probe",{},opts,mutate(opts));', null],
  ['const opts={get:false}; use(opts); db.rpc("probe",{},opts);', null],
  ['const opts={get:false}; function later(){db.rpc("probe",{},opts);}', null],
  [
    'const opts={get:false}; for(let i=0;i<2;i++){db.rpc("probe",{},opts);}',
    null,
  ],
  ['function later(){const opts={get:false};db.rpc("probe",{},opts);}', "POST"],
])(
  "uses proven call-time SDK options and leaves unresolved writes unknown: %s",
  (body, expectedMethod) => {
    const endpoints = sdkEndpoints(
      'import {createClient} from "@supabase/supabase-js"; const db=createClient("https://project.supabase.co","public-fixture-key");' +
        body,
    );
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]!.method ?? null).toBe(expectedMethod);
  },
);

it.each([
  "function read(){ return original; }",
  "const read = () => original;",
])(
  "preserves the original client identity through a simple helper: %s",
  (helper) => {
    const result = analyzeJavaScriptStaticSource(
      'import {createClient} from "@supabase/supabase-js"; export const original=createClient("https://project.supabase.co","public-fixture-key");' +
        helper +
        'export const db=read(); const a=db;const b=a;const c=b;const d=c;d.rpc("via_helper");',
    );
    const clients = result.sdk_clients?.[0]?.exported_clients ?? [];
    const original = clients.find((value) => value.export_name === "original");
    const alias = clients.find((value) => value.export_name === "db");
    expect(original?.binding_id).toBeDefined();
    expect(alias?.binding_id).toBe(original?.binding_id);
    expect(result.endpoints).toContainEqual(
      expect.objectContaining({
        value: "https://project.supabase.co/rest/v1/rpc/via_helper",
        binding_evidence: expect.objectContaining({
          basis: "client-factory-binding",
          origin_source: "literal-factory",
        }),
      }),
    );
  },
);

it("assigns fresh client identities to separate helper factory calls", () => {
  const result = analyzeJavaScriptStaticSource(
    'import {createBrowserClient} from "@supabase/ssr"; const make=()=>createBrowserClient("https://project.supabase.co","public-fixture-key"); export const first=make();export const second=make();first.rpc("first");second.rpc("second");',
  );
  const clients = result.sdk_clients?.[0]?.exported_clients ?? [];
  const first = clients.find((value) => value.export_name === "first");
  const second = clients.find((value) => value.export_name === "second");
  expect(first?.binding_id).toBeDefined();
  expect(second?.binding_id).toBeDefined();
  expect(first?.binding_id).not.toBe(second?.binding_id);
  expect(
    result.endpoints
      .filter((endpoint) => endpoint.sdk_profile === "supabase-js")
      .map((endpoint) => endpoint.value)
      .sort(),
  ).toEqual([
    "https://project.supabase.co/rest/v1/rpc/first",
    "https://project.supabase.co/rest/v1/rpc/second",
  ]);
});

it.each([
  "async function make(){ return original; }",
  "function* make(){ yield original; }",
  "function make(){ return {rpc(){return 1}}; }",
])("does not promote non-client helper results: %s", (helper) => {
  const source =
    'import {createClient} from "@supabase/supabase-js"; const original=createClient("https://project.supabase.co","public-fixture-key");' +
    helper +
    'const db=make();db.rpc("not_a_client");';
  expect(sdkEndpoints(source)).toEqual([]);
});

it.each([
  "function make(flag){ return flag ? original : other; }",
  "function make(){ if(flag) return original; }",
  "function make(){ return flag ? original : other; }",
  "let make=()=>original; make=otherFactory;",
])(
  "does not claim observed client identity for unresolved helper returns: %s",
  (helper) => {
    const source =
      'import {createClient} from "@supabase/supabase-js"; const original=createClient("https://project.supabase.co","public-fixture-key");const other=createClient("https://other.supabase.co","public-fixture-key");' +
      helper +
      'const db=make();db.rpc("uncertain");';
    expect(
      sdkEndpoints(source).some(
        (endpoint) => endpoint.binding_evidence?.state === "observed",
      ),
    ).toBe(false);
  },
);

it("retains an unresolved helper result as deferred rather than foreign", () => {
  const result = analyzeJavaScriptStaticSource(
    'import {createClient} from "@supabase/supabase-js"; const database=unknownFactory();database.rpc("unknown_client");',
  );
  expect(result.deferred_sdk_calls).toContainEqual(
    expect.objectContaining({
      profile: "supabase-js",
      receiver: "database",
      target_name: "unknown_client",
      value: "/rest/v1/rpc/unknown_client",
    }),
  );
});

it("resolves a local helper result without requiring an export or alias", () => {
  const found = sdkEndpoints(
    'import {createClient} from "@supabase/supabase-js";const original=createClient("https://project.supabase.co","public-fixture-key");function read(){return original;}const database=read();database.rpc("local");',
  );
  expect(found).toContainEqual(
    expect.objectContaining({
      value: "https://project.supabase.co/rest/v1/rpc/local",
      binding_evidence: expect.objectContaining({
        basis: "client-factory-binding",
      }),
    }),
  );
});

it.each([
  "1 + 2",
  "void 0",
  "typeof unknownValue",
  "unknownValue in {}",
  "counter++",
])("does not defer a known primitive receiver: %s", (expression) => {
  const result = analyzeJavaScriptStaticSource(
    'import {createClient} from "@supabase/supabase-js";let counter=0;const database=' +
      expression +
      ';database.rpc("not_client");',
  );
  expect(
    result.endpoints.filter(
      (endpoint) => endpoint.sdk_profile === "supabase-js",
    ),
  ).toEqual([]);
  expect(result.deferred_sdk_calls ?? []).toEqual([]);
});

it.each([
  'function read(){return original;} eval("read=()=>other");',
  'function read(){return original;} eval("original=other");',
  'async function read(){return original;} eval("read=()=>other");',
])(
  "keeps helper identity unknown after opaque rebinding: %s",
  (declaration) => {
    const found = sdkEndpoints(
      'import {createClient} from "@supabase/supabase-js";let original=createClient("https://project.supabase.co","public-fixture-key");const other=createClient("https://other.supabase.co","public-fixture-key");' +
        declaration +
        'const database=read();database.rpc("changed");',
    );
    expect(
      found.some(
        (endpoint) =>
          endpoint.binding_evidence?.basis === "client-factory-binding",
      ),
    ).toBe(false);
  },
);

it.each(['eval("read=()=>other");', 'eval("original=other");'])(
  "retains a client created before later opaque rebinding: %s",
  (later) => {
    const found = sdkEndpoints(
      'import {createClient} from "@supabase/supabase-js";let original=createClient("https://project.supabase.co","public-fixture-key");function read(){return original;}const database=read();' +
        later +
        'database.rpc("created");',
    );
    expect(found).toContainEqual(
      expect.objectContaining({
        value: "https://project.supabase.co/rest/v1/rpc/created",
        binding_evidence: expect.objectContaining({
          basis: "client-factory-binding",
        }),
      }),
    );
  },
);

it("preserves an alias captured before opaque rebinding of its source", () => {
  const found = sdkEndpoints(
    'import {createClient} from "@supabase/supabase-js";let original=createClient("https://project.supabase.co","public-fixture-key");const saved=original;eval("original=other");const read=()=>saved;const database=read();database.rpc("saved");',
  );
  expect(found).toContainEqual(
    expect.objectContaining({
      value: "https://project.supabase.co/rest/v1/rpc/saved",
      binding_evidence: expect.objectContaining({
        basis: "client-factory-binding",
      }),
    }),
  );
});

it.each([
  "function first(){return original;}",
  "async function first(){return original;}",
])(
  "does not trust a callable alias captured after opaque rebinding: %s",
  (declaration) => {
    const result = analyzeJavaScriptStaticSource(
      'import {createClient} from "@supabase/supabase-js"; const original=createClient("https://project.supabase.co","public-fixture-key");' +
        declaration +
        'eval("first=()=>other");const read=first;const database=read();database.rpc("alias");',
    );
    expect(
      result.endpoints.filter(
        (endpoint) => endpoint.sdk_profile === "supabase-js",
      ),
    ).not.toContainEqual(
      expect.objectContaining({
        binding_evidence: expect.objectContaining({
          basis: "client-factory-binding",
        }),
      }),
    );
    expect(result.deferred_sdk_calls?.length).toBeGreaterThan(0);
  },
);

it("preserves a callable alias captured before opaque rebinding", () => {
  const found = sdkEndpoints(
    'import {createClient} from "@supabase/supabase-js";const original=createClient("https://project.supabase.co","public-fixture-key");function first(){return original;}const read=first;eval("first=()=>other");const database=read();database.rpc("alias");',
  );
  expect(found).toContainEqual(
    expect.objectContaining({
      value: "https://project.supabase.co/rest/v1/rpc/alias",
      binding_evidence: expect.objectContaining({
        basis: "client-factory-binding",
      }),
    }),
  );
});

it.each([
  "https://api.example.test",
  "https://api.example.test/supabase",
  "https://api.example.test/supabase/",
])(
  "preserves the configured SDK base %s locally and across exports",
  (base) => {
    const service = new URL("rest/v1", base.endsWith("/") ? base : `${base}/`)
      .href;
    for (const declaration of [
      `const db = createClient("${base}", "public-fixture-key");`,
      `function client() { return createClient("${base}", "public-fixture-key"); } const db = client();`,
    ]) {
      const analyzed = analyzeJavaScriptStaticSource(
        `import { createClient } from "@supabase/supabase-js"; ${declaration} export {db}; db.from("items").select("*");`,
      );
      expect(analyzed.endpoints).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ value: `${service}/items` }),
        ]),
      );
      expect(analyzed.sdk_clients?.[0]?.exported_clients).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            export_name: "db",
            origin: "https://api.example.test",
            base_url: new URL(base.endsWith("/") ? base : `${base}/`).href,
          }),
        ]),
      );
      const consumer = analyzeJavaScriptStaticSource(
        'import {db} from "./barrel.js"; db.rpc("ping");',
      );
      const barrel = analyzeJavaScriptStaticSource(
        'export {db} from "./client.js";',
      );
      const resolved = resolveBundleClientSdkFindings([
        {
          id: "client.js",
          endpoints: analyzed.endpoints,
          sdkClients: analyzed.sdk_clients ?? [],
          deferredCalls: analyzed.deferred_sdk_calls ?? [],
        },
        {
          id: "barrel.js",
          endpoints: barrel.endpoints,
          sdkClients: barrel.sdk_clients ?? [],
          deferredCalls: barrel.deferred_sdk_calls ?? [],
        },
        {
          id: "consumer.js",
          endpoints: consumer.endpoints,
          sdkClients: consumer.sdk_clients ?? [],
          deferredCalls: consumer.deferred_sdk_calls ?? [],
        },
      ]);
      expect(
        resolved.find((unit) => unit.id === "consumer.js")?.promotedCalls,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ resolvedValue: `${service}/rpc/ping` }),
        ]),
      );
    }
  },
);

it("keeps legacy imported client paths unresolved when only their origin is known", () => {
  const consumer = analyzeJavaScriptStaticSource(
    'import {db} from "./client.js"; db.rpc("ping"); db.from("items").select("*");',
  );
  const resolved = resolveBundleClientSdkFindings([
    {
      id: "client.js",
      endpoints: [],
      sdkClients: [
        {
          profile: "supabase-js",
          origins: ["https://api.example.test"],
          exported_clients: [
            {
              export_name: "db",
              binding_id: "fixture-db",
              origin: "https://api.example.test",
            },
          ],
          has_sdk_marker: true,
        },
      ],
      deferredCalls: [],
    },
    {
      id: "consumer.js",
      endpoints: consumer.endpoints,
      sdkClients: consumer.sdk_clients ?? [],
      deferredCalls: consumer.deferred_sdk_calls ?? [],
    },
  ]);
  const result = resolved.find((unit) => unit.id === "consumer.js");
  expect(
    result?.promotedCalls.map((call) => call.resolvedValue).sort(),
  ).toEqual(["/rest/v1/items", "/rest/v1/rpc/ping"]);
});

it("keeps the endpoint and distinct payload keys for a generated bulk insert", () => {
  const rows = "{id:1},".repeat(135_000);
  const found = sdkEndpoints(`
    import {createClient} from "@supabase/supabase-js";
    const client = createClient("https://proj123.supabase.co", "public");
    await client.from("items").insert([${rows}{title:"last"}]);
  `);
  expect(found).toContainEqual(
    expect.objectContaining({
      method: "POST",
      target_name: "items",
      argument_keys: ["id", "title"],
    }),
  );
});

it("keeps Supabase tables, columns and RPCs whose names start with a digit", () => {
  const found = sdkEndpoints(`
    import {createClient} from "@supabase/supabase-js";
    const client = createClient("https://proj123.supabase.co", "public");
    await client.from("2fa_codes").select("*").eq("1st_factor", one);
    await client.rpc("2fa_verify", { code });
    await client.from("3d_models").select("*");
    await client.from("bad/table").select("*");
  `);
  expect(found).toHaveLength(3);
  expect(found).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: "https://proj123.supabase.co/rest/v1/2fa_codes",
        method: "GET",
        mechanism: "sdk:supabase-js:from.select",
        target_name: "2fa_codes",
        argument_keys: ["1st_factor"],
      }),
      expect.objectContaining({
        value: "https://proj123.supabase.co/rest/v1/rpc/2fa_verify",
        method: "POST",
        mechanism: "sdk:supabase-js:rpc",
        target_name: "2fa_verify",
      }),
      expect.objectContaining({
        value: "https://proj123.supabase.co/rest/v1/3d_models",
        method: "GET",
        mechanism: "sdk:supabase-js:from.select",
        target_name: "3d_models",
      }),
    ]),
  );
});
