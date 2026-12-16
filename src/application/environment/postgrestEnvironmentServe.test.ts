import { describe, expect, it } from "vitest";

import {
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "../../../tests/fixtures/analysisView.js";
import { analysisViewRequestSchema } from "../../domain/analysisView/analysisViewRequest.js";
import { inspectAnalysisViewValidated } from "../analysisView/AnalysisViewService.js";
import { loadEnvironmentSource } from "./environmentSource.js";
import { prepareServedState } from "./environmentState.js";
import { EnvironmentStateStore } from "./environmentStateStore.js";
import { environmentToolAnswer } from "./environmentToolAnswer.js";

describe("PostgREST RPC serving through live environment state", () => {
  it("serves POST /rest/v1/rpc/<fn> writes and answers subsequent PostgREST eq. and in.(...) filtered reads from live state", async () => {
    const capture = timedCaptureEvidence([
      [
        "GET",
        "/rest/v1/items?select=*&list_id=eq.list-1",
        [{ id: "item-0001", list_id: "list-1", title: "Milk" }],
        200,
        undefined,
        5,
        0,
      ],
      [
        "POST",
        "/rest/v1/rpc/create_item",
        { id: "item-0002", list_id: "list-1", title: "Bread" },
        200,
        { list_id: "list-1", title: "Bread" },
        5,
        1,
      ],
      [
        "GET",
        "/rest/v1/items?select=*&list_id=eq.list-1",
        [
          { id: "item-0001", list_id: "list-1", title: "Milk" },
          { id: "item-0002", list_id: "list-1", title: "Bread" },
        ],
        200,
        undefined,
        5,
        2,
      ],
    ]);

    const manifest = inspectAnalysisViewValidated({
      source: { kind: "inline", evidence: capture },
      view: analysisViewRequestSchema.parse({
        kind: "environment-manifest",
        template_rules: [
          "after-uid-literal",
          "opaque-token",
          "sibling-variance",
        ],
      }),
    });
    if (!manifest.ok) throw manifest.error;

    const source = loadEnvironmentSource(manifest.value, capture);
    if (!source.ok) throw source.error;

    const prepared = await prepareServedState(source.value, capture, {
      name: "supabase-app",
    });
    expect(prepared.report.served).toBe(true);
    if (prepared.state === undefined)
      throw new Error("Expected derived environment state");

    const store = new EnvironmentStateStore(prepared.state);
    const answer = environmentToolAnswer(source.value, store);

    const createTool = source.value.manifest.tools.find(
      (tool) => tool.path_template === "/rest/v1/rpc/create_item",
    );
    const listTool = source.value.manifest.tools.find(
      (tool) => tool.path_template === "/rest/v1/items",
    );
    expect(createTool).toBeDefined();
    expect(listTool).toBeDefined();

    // Serve a new RPC create for a brand-new list_id.
    const created = answer(createTool!, {
      body: { list_id: "list-99", title: "Coffee" },
    });
    if (!created.ok) throw created.error;
    expect(created.value.body).toMatchObject({
      list_id: "list-99",
      title: "Coffee",
    });

    // Query with PostgREST eq. filter for the new list_id.
    const eqRead = answer(listTool!, {
      select: "*",
      list_id: "eq.list-99",
    });
    if (!eqRead.ok) throw eqRead.error;
    expect(eqRead.value).toMatchObject({
      state: { source: "state", view: "list", membership: "query" },
      body: [expect.objectContaining({ list_id: "list-99", title: "Coffee" })],
    });

    // Query with PostgREST in.(...) filter spanning both initial and created lists.
    const inRead = answer(listTool!, {
      select: "*",
      list_id: "in.(list-1,list-99)",
    });
    if (!inRead.ok) throw inRead.error;
    expect(inRead.value).toMatchObject({
      state: { source: "state", view: "list", membership: "query" },
      body: [
        expect.objectContaining({
          id: "item-0001",
          list_id: "list-1",
          title: "Milk",
        }),
        expect.objectContaining({ list_id: "list-99", title: "Coffee" }),
      ],
    });
  });
});

it.each([false, true])(
  "replays an exact rejected PostgREST filter after state learning: %s",
  async (learned) => {
    const rows: TimedCaptureRow[] = [
      [
        "GET",
        "/rest/v1/items?select=*",
        [
          { id: "item-0001", amount: 1 },
          { id: "item-0002", amount: 2 },
        ],
        200,
        undefined,
        5,
        0,
      ],
      [
        "GET",
        "/rest/v1/items?select=*&amount=eq.bad",
        { message: "invalid numeric filter" },
        400,
        undefined,
        5,
        10,
      ],
    ];
    if (learned)
      rows.push([
        "GET",
        "/rest/v1/items?select=*&amount=eq.1",
        [{ id: "item-0001", amount: 1 }],
        200,
        undefined,
        5,
        20,
      ]);
    const capture = timedCaptureEvidence(rows);
    const manifest = inspectAnalysisViewValidated({
      source: { kind: "inline", evidence: capture },
      view: analysisViewRequestSchema.parse({ kind: "environment-manifest" }),
    });
    if (!manifest.ok) throw manifest.error;
    const source = loadEnvironmentSource(manifest.value, capture);
    if (!source.ok) throw source.error;
    const prepared = await prepareServedState(source.value, capture, {
      name: "postgrest-errors",
    });
    if (prepared.state === undefined) throw new Error("Expected state");
    const answer = environmentToolAnswer(
      source.value,
      new EnvironmentStateStore(prepared.state),
    );
    const tool = source.value.manifest.tools.find(
      (item) => item.path_template === "/rest/v1/items",
    );
    if (tool === undefined) throw new Error("Expected items tool");
    const rejected = answer(tool, { select: "*", amount: "eq.bad" });
    if (!rejected.ok) throw rejected.error;
    expect(rejected.value).toMatchObject({
      status: 400,
      body: { message: "invalid numeric filter" },
      replay: { record_ordinal: 1 },
      state: { source: "recording" },
    });
    const baseline = answer(tool, { select: "*" });
    if (!baseline.ok) throw baseline.error;
    expect(baseline.value).toMatchObject({
      status: 200,
      body: [
        { id: "item-0001", amount: 1 },
        { id: "item-0002", amount: 2 },
      ],
    });
    if (learned) {
      const unseen = answer(tool, { select: "*", amount: "eq.2" });
      if (!unseen.ok) throw unseen.error;
      expect(unseen.value).toMatchObject({
        status: 200,
        body: [{ id: "item-0002", amount: 2 }],
        state: { source: "state" },
      });
    }
  },
);
