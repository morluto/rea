import { expect, it } from "vitest";

import {
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "../../../tests/fixtures/analysisView.js";
import { analysisViewRequestSchema } from "../../domain/analysisView/analysisViewRequest.js";
import { inspectAnalysisViewValidated } from "../analysisView/AnalysisViewService.js";
import {
  ALL_TEMPLATE_RULES,
  environmentServeSource,
} from "../../../tests/fixtures/environmentServe.js";
import type { ReplayArguments } from "./environmentReplay.js";
import { prepareServedState } from "./environmentState.js";
import { EnvironmentStateStore } from "./environmentStateStore.js";
import { environmentToolAnswer } from "./environmentToolAnswer.js";

const items = "/rest/v1/items";
const serve = async (
  rows: readonly TimedCaptureRow[],
  name: string,
  templateRules?: readonly string[],
) => {
  const capture = timedCaptureEvidence(rows);
  const manifest = inspectAnalysisViewValidated({
    source: { kind: "inline", evidence: capture },
    view: analysisViewRequestSchema.parse({
      kind: "environment-manifest",
      ...(templateRules ? { template_rules: templateRules } : {}),
    }),
  });
  if (!manifest.ok) throw manifest.error;
  const source = environmentServeSource({ manifest: manifest.value, capture });
  const prepared = await prepareServedState(source, capture, { name });
  expect(prepared.report.served).toBe(true);
  if (!prepared.state) throw new Error("Expected derived environment state");
  const answer = environmentToolAnswer(
    source,
    new EnvironmentStateStore(prepared.state),
  );
  return (path: string, args: ReplayArguments) => {
    const tool = source.manifest.tools.find(
      (item) => item.path_template === path,
    );
    if (!tool) throw new Error(`Missing tool for ${path}`);
    const result = answer(tool, args);
    if (!result.ok) throw result.error;
    return result.value;
  };
};

it("serves RPC creation through PostgREST equality and membership filters", async () => {
  const milk = { id: "item-0001", list_id: "list-1", title: "Milk" };
  const bread = { list_id: "list-1", title: "Bread" };
  const create = "/rest/v1/rpc/create_item";
  const query = items + "?select=*&list_id=eq.list-1";
  const answer = await serve(
    [
      ["GET", query, [milk]],
      ["POST", create, { id: "item-0002", ...bread }, 200, bread],
      ["GET", query, [milk, { id: "item-0002", ...bread }]],
    ],
    "supabase-app",
    ALL_TEMPLATE_RULES,
  );
  const coffee = { list_id: "list-99", title: "Coffee" };
  const created = answer(create, { body: coffee });
  expect(created.body).toMatchObject({ ...coffee, id: expect.any(String) });
  const state = { source: "state", view: "list", membership: "query" };
  expect(answer(items, { select: "*", list_id: "eq.list-99" })).toMatchObject({
    state,
    body: [created.body],
  });
  expect(
    answer(items, { select: "*", list_id: "in.(list-1,list-99)" }),
  ).toMatchObject({ state, body: [milk, created.body] });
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
    const answer = await serve(rows, "postgrest-errors");
    const rejected = answer(items, { select: "*", amount: "eq.bad" });
    expect(rejected).toMatchObject({
      status: 400,
      body: { message: "invalid numeric filter" },
      replay: { record_ordinal: 1, exact_match: true },
      state: { source: "recording" },
    });
    const baseline = answer(items, { select: "*" });

    expect(baseline).toMatchObject({
      status: 200,
      body: [
        { id: "item-0001", amount: 1 },
        { id: "item-0002", amount: 2 },
      ],
    });
    if (learned) {
      const unseen = answer(items, { select: "*", amount: "eq.2" });

      expect(unseen).toMatchObject({
        status: 200,
        body: [{ id: "item-0002", amount: 2 }],
        state: { source: "state" },
      });
    }
  },
);
