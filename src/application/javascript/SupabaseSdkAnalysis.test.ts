import { describe, expect, it } from "vitest";
import { analyzeWebBundleFixture } from "../../../tests/support/browser/analyzeWebBundleFixture.js";
import { createWebPageInspection } from "../../../tests/support/browser/webPageInspection.js";

describe("supabase-js web bundle analysis", () => {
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
