import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../../tests/support/javascriptApplicationFixture.js";
import { analysisViewCaptureFixture } from "../../../tests/fixtures/analysisView.js";
import { analyzeJavaScriptApplication } from "../../../tests/support/javascriptApplicationScope.js";
import { javascriptApplicationAnalysisResultSchema } from "../../domain/javascript/javascriptApplicationAnalysis.js";
import { traceApplicationFeature } from "../../domain/javascript/javascriptFeatureTrace.js";
import { WebNetworkApiSurfaceAccumulator } from "../../domain/analysisView/WebNetworkApiSurfaceAccumulator.js";
import { compareStaticObservedEndpoints } from "../../domain/javascript/staticObservedEndpoints.js";
import { analyzeWebBundleFixture } from "../../../tests/support/browser/analyzeWebBundleFixture.js";
import { createWebPageInspection } from "../../../tests/support/browser/webPageInspection.js";

describe("supabase-js end-to-end static analysis, feature trace, endpoint comparison, and web bundle", () => {
  it("detects minified multi-chunk supabase-js endpoints in structure-only mode, traces edge functions, and matches observed traffic", async () => {
    const root = await createTestTempDirectory("rea-supabase-spa-");
    const supabaseChunk = `
      const u = "https://demo1234.supabase.co";
      const k = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ.sig";
      const s = Ve(u, k);
      export { s as a };
    `;
    const featureChunk = `
      import { a as e } from "./supabase-a1b2.js";
      export async function loadAndCreate(listId, title, file) {
        await e.from("items").select("*").eq("list_id", listId);
        await e.rpc("create_item", { list_id: listId, title });
        await e.functions.invoke("notify-list", { body: { list_id: listId, title } });
        await e.storage.from("attachments").upload("items/doc.txt", file);
      }
    `;
    await writeFixtureFiles(root, {
      "assets/supabase-a1b2.js": supabaseChunk,
      "assets/feature-c3d4.js": featureChunk,
    });

    const analyzed = await analyzeJavaScriptApplication({
      input_path: root,
      semantic_analysis: "structure-only",
    });
    if (!analyzed.ok) throw analyzed.error;
    const { graph } = javascriptApplicationAnalysisResultSchema.parse(
      analyzed.value.normalized_result,
    );

    const endpointNodes = graph.nodes.filter(({ kind }) => kind === "endpoint");
    expect(endpointNodes).toHaveLength(4);
    const observations = endpointNodes.flatMap((node) => node.observations);
    expect(
      observations.map(({ properties }) => ({
        value: properties.value,
        method: properties.method,
        mechanism: properties.mechanism,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          value: "https://demo1234.supabase.co/rest/v1/items",
          method: "GET",
          mechanism: "sdk:supabase-js:from.select",
        },
        {
          value: "https://demo1234.supabase.co/rest/v1/rpc/create_item",
          method: "POST",
          mechanism: "sdk:supabase-js:rpc",
        },
        {
          value: "https://demo1234.supabase.co/functions/v1/notify-list",
          method: "POST",
          mechanism: "sdk:supabase-js:functions.invoke",
        },
        {
          value:
            "https://demo1234.supabase.co/storage/v1/object/attachments/items/doc.txt",
          method: "POST",
          mechanism: "sdk:supabase-js:storage.upload",
        },
      ]),
    );
    // Minified receivers stay inferred with binding evidence retained.
    for (const obs of observations) {
      expect(obs.evidence.state).toBe("inferred");
      expect(obs.properties.binding_evidence).toMatchObject({
        state: "inferred",
        basis: "imported-client-binding",
        receiver: "e",
        resolved_source: "assets/supabase-a1b2.js",
        origin_source: "literal-factory",
      });
    }

    // trace_application_feature with a string seed naming the edge function matches instead of no-match.
    const traced = traceApplicationFeature({
      sourceEvidenceId: analyzed.value.evidence_id,
      graph,
      nativeEvidence: [],
      seed: {
        kind: "string",
        value: "notify-list",
        match: "contains",
        case_sensitive: false,
      },
      direction: "both",
    });
    expect(traced.coverage.status).not.toBe("no-match");
    expect(traced.seed_matches.length).toBeGreaterThan(0);

    // compare_static_and_observed_endpoints matches observed /rest/v1/rpc/... and /functions/v1/... groups.
    const accumulator = new WebNetworkApiSurfaceAccumulator(undefined, false, {
      operation: "compare_static_and_observed_endpoints",
    });
    const observedRequests = [
      {
        method: "GET",
        url: "https://demo1234.supabase.co/rest/v1/items?select=*&list_id=eq.list-1",
      },
      {
        method: "POST",
        url: "https://demo1234.supabase.co/rest/v1/rpc/create_item",
      },
      {
        method: "POST",
        url: "https://demo1234.supabase.co/functions/v1/notify-list",
      },
    ];
    for (const [ordinal, request] of observedRequests.entries()) {
      const added = accumulator.add({
        ...analysisViewCaptureFixture().records[0]!,
        ordinal,
        limitations: [],
        reported: {
          request,
          response: { status: 200, content: { mimeType: "application/json" } },
        },
      });
      if (!added.ok) throw added.error;
    }
    const compared = compareStaticObservedEndpoints({
      applicationEvidenceId: analyzed.value.evidence_id,
      captureEvidenceId: `ev_${"b".repeat(64)}`,
      graph,
      accumulator,
      captureComplete: true,
    });
    if (!compared.ok) throw compared.error;
    expect(compared.value.summary).toMatchObject({
      matched: 3,
      observed_without_static_match: 0,
      not_observed_in_capture: 1,
    });
    expect(
      compared.value.observed_groups.every(
        ({ status }) => status === "matched",
      ),
    ).toBe(true);

    // analyze_web_bundle pipeline on the same two live chunks discovers all 4 endpoints.
    const inspection = createWebPageInspection([
      {
        scriptKey: `scr_${"1".repeat(64)}`,
        url: "https://app.example.test/assets/supabase-a1b2.js",
        origin: "https://app.example.test",
        cdpHash: "a".repeat(40),
        source: supabaseChunk,
      },
      {
        scriptKey: `scr_${"2".repeat(64)}`,
        url: "https://app.example.test/assets/feature-c3d4.js",
        origin: "https://app.example.test",
        cdpHash: "b".repeat(40),
        source: featureChunk,
      },
    ]);
    const bundle = analyzeWebBundleFixture(inspection);
    expect(bundle.observations.endpoints).toHaveLength(4);
    expect(bundle.observations.endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: "https://demo1234.supabase.co/rest/v1/rpc/create_item",
          method: "POST",
          argument_keys: ["list_id", "title"],
        }),
        expect.objectContaining({
          value: "https://demo1234.supabase.co/functions/v1/notify-list",
          method: "POST",
          argument_keys: ["list_id", "title"],
        }),
      ]),
    );
  });

  it("keeps origin unknown without a literal project URL and matches via caller origin", async () => {
    const root = await createTestTempDirectory("rea-supabase-dynamic-origin-");
    await writeFixtureFiles(root, {
      "app.js": `
        import { createClient } from "@supabase/supabase-js";
        const supabase = createClient(import.meta.env.VITE_URL, import.meta.env.VITE_KEY);
        export async function run(id) {
          await supabase.rpc("create_item", { list_id: id });
          await supabase.functions.invoke("send-alert", { body: { id } });
        }
      `,
    });
    const analyzed = await analyzeJavaScriptApplication({
      input_path: root,
      semantic_analysis: "structure-only",
    });
    if (!analyzed.ok) throw analyzed.error;
    const { graph } = javascriptApplicationAnalysisResultSchema.parse(
      analyzed.value.normalized_result,
    );
    const accumulator = new WebNetworkApiSurfaceAccumulator(undefined, false, {
      operation: "compare_static_and_observed_endpoints",
    });
    for (const [ordinal, path] of [
      "/rest/v1/rpc/create_item",
      "/functions/v1/send-alert",
    ].entries()) {
      const added = accumulator.add({
        ...analysisViewCaptureFixture().records[0]!,
        ordinal,
        limitations: [],
        reported: {
          request: {
            method: "POST",
            url: `https://runtime.supabase.co${path}`,
          },
          response: { status: 200, content: { mimeType: "application/json" } },
        },
      });
      if (!added.ok) throw added.error;
    }

    // Without caller origin, both stay origin-required.
    const withoutOrigin = compareStaticObservedEndpoints({
      applicationEvidenceId: analyzed.value.evidence_id,
      captureEvidenceId: `ev_${"c".repeat(64)}`,
      graph,
      accumulator,
      captureComplete: true,
    });
    if (!withoutOrigin.ok) throw withoutOrigin.error;
    expect(withoutOrigin.value.summary.unknown).toBe(2);
    expect(
      withoutOrigin.value.static_endpoints.every(
        ({ reason, origin }) => reason === "origin-required" && origin === null,
      ),
    ).toBe(true);

    // With caller origin, both match.
    const withOrigin = compareStaticObservedEndpoints({
      applicationEvidenceId: analyzed.value.evidence_id,
      captureEvidenceId: `ev_${"c".repeat(64)}`,
      graph,
      accumulator,
      origin: "https://runtime.supabase.co",
      captureComplete: true,
    });
    if (!withOrigin.ok) throw withOrigin.error;
    expect(withOrigin.value.summary.matched).toBe(2);
  });

  it("preserves distinct binding_evidence per receiver and partial resolution on dynamic storage paths in web bundles", () => {
    const inspection = createWebPageInspection([
      {
        scriptKey: `scr_${"3".repeat(64)}`,
        url: "https://app.example.test/assets/client-a.js",
        origin: "https://app.example.test",
        cdpHash: "c".repeat(40),
        source: `
          import { createClient } from "@supabase/supabase-js";
          const supabasePrimary = createClient("https://proj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
          supabasePrimary.from("items").select("*");
          supabasePrimary.storage.from("avatars").download(filePath);
        `,
      },
      {
        scriptKey: `scr_${"4".repeat(64)}`,
        url: "https://app.example.test/assets/client-b.js",
        origin: "https://app.example.test",
        cdpHash: "d".repeat(40),
        source: `
          const k = Ve("https://proj.supabase.co", "eyJhbGciOiJIUzI1NiJ9.a.b");
          k.from("items").select("*");
        `,
      },
    ]);
    const bundle = analyzeWebBundleFixture(inspection);
    const itemsFindings = bundle.observations.endpoints.filter(
      (endpoint) => endpoint.value === "https://proj.supabase.co/rest/v1/items",
    );
    expect(itemsFindings).toHaveLength(2);
    expect(itemsFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binding_evidence: expect.objectContaining({
            state: "observed",
            receiver: "supabasePrimary",
          }),
        }),
        expect.objectContaining({
          binding_evidence: expect.objectContaining({
            state: "inferred",
            receiver: "k",
          }),
        }),
      ]),
    );
    const storageFinding = bundle.observations.endpoints.find(
      (endpoint) => endpoint.mechanism === "sdk:supabase-js:storage.download",
    );
    expect(storageFinding).toMatchObject({
      value: "https://proj.supabase.co/storage/v1/object/avatars/${filePath}",
      resolution: "partial",
      method: "GET",
    });
  });
});
