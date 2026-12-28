import { expect, it } from "vitest";
import { projectAnalysisView } from "../domain/analysisView/analysisView.js";
import { webPageSummarySchema } from "../domain/analysisView/webPageView.js";
import { startFakeCdpBrowser } from "../../tests/fixtures/fakeCdpBrowser.js";
import { createBrowserObservationProvider } from "../composition/browserObservation.js";
import { inspectWebPage } from "../application/BrowserObservationService.js";
import { inspectWebPageInputSchema } from "../domain/browserObservation.js";
import { webPageInspectionSchema } from "../domain/browserObservationSchemas.js";

it.each([true, false])(
  "reads only opted-in root design tokens (%s)",
  async (enabled) => {
    const browser = await startFakeCdpBrowser({
      commandResult: ({ method, params }) => {
        if (method === "CSS.enable" || method === "CSS.disable") return {};
        if (method === "DOM.getDocument") return { root: { nodeId: 14 } };
        if (method === "DOM.querySelector") {
          expect(params).toEqual({ nodeId: 14, selector: ":root" });
          return { nodeId: 19 };
        }
        if (method === "CSS.getComputedStyleForNode") {
          expect(params).toEqual({ nodeId: 19 });
          return {
            computedStyle: [
              { name: "color", value: "red" },
              { name: "--accent", value: " #e01 " },
              { name: "--gap", value: "1.5rem" },
              { name: "--image", value: "url(private.png)" },
              { name: "--raw", value: "sensitive" },
              { name: "--huge", value: "9".repeat(65) },
            ],
          };
        }
        return undefined;
      },
    });
    const provider = createBrowserObservationProvider();
    try {
      const result = await inspectWebPage(
        provider,
        inspectWebPageInputSchema.parse({
          cdp_endpoint: browser.endpoint,
          target_id: "allowed-page",
          observation_ms: 1,
          ...(enabled ? { include_design_tokens: true } : {}),
        }),
      );
      if (!result.ok) throw result.error;
      const value = webPageInspectionSchema.parse(
        result.value.normalized_result,
      );
      expect(value.design_tokens).toEqual(
        enabled
          ? {
              root_custom_properties: [
                { name: "--accent", value: "#e01" },
                { name: "--gap", value: "1.5rem" },
              ],
              omitted: 3,
            }
          : undefined,
      );
      expect(
        browser.commands
          .filter((c) => c.method.startsWith("CSS."))
          .map((c) => c.method),
      ).toEqual(
        enabled
          ? ["CSS.enable", "CSS.getComputedStyleForNode", "CSS.disable"]
          : [],
      );
      expect(JSON.stringify(result.value)).not.toContain("private.png");
      const evidence = result.value;
      const summary = projectAnalysisView(
        {
          evidenceId: evidence.evidence_id,
          operation: evidence.operation,
          predicateType: evidence.predicate_type,
          normalizedResult: evidence.normalized_result,
          limitations: evidence.limitations,
        },
        { kind: "summary" },
      );
      if (!summary.ok) throw summary.error;
      if (enabled)
        expect(summary.value).toMatchObject({
          summary: { design_tokens: value.design_tokens },
        });
      else expect(summary.value).not.toHaveProperty("summary.design_tokens");
    } finally {
      await provider.close?.();
      await browser.close();
    }
  },
);
it.each([
  "missing-root",
  "overflow",
  "unsupported",
  "malformed",
  "cancelled",
] as const)("cleans up CSS after %s", async (mode) => {
  const controller = new AbortController();
  const browser = await startFakeCdpBrowser({
    unsupportedMethods: mode === "unsupported" ? ["CSS.enable"] : [],
    hangOnCommand: ({ method }) => {
      if (mode !== "cancelled" || method !== "CSS.getComputedStyleForNode")
        return false;
      controller.abort();
      return true;
    },
    commandResult: ({ method }) => {
      if (method === "CSS.enable" || method === "CSS.disable") return {};
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector")
        return { nodeId: mode === "missing-root" ? 0 : 2 };
      if (mode === "malformed" && method === "CSS.getComputedStyleForNode")
        return { computedStyle: [{ name: "--gap", value: 3 }] };
      if (method === "CSS.getComputedStyleForNode")
        return {
          computedStyle: Array.from({ length: 257 }, (_, i) => ({
            name: "--size" + i,
            value: i + "px",
          })),
        };
      return undefined;
    },
  });
  const provider = createBrowserObservationProvider();
  try {
    const result = await inspectWebPage(
      provider,
      inspectWebPageInputSchema.parse({
        cdp_endpoint: browser.endpoint,
        target_id: "allowed-page",
        observation_ms: 1,
        include_design_tokens: true,
      }),
      { signal: controller.signal },
    );
    if (mode === "cancelled") {
      if (result.ok) throw new Error("Expected cancelled CSS read");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cleanupIncomplete).toBe(false);
      return;
    }
    if (!result.ok) throw result.error;
    const page = webPageInspectionSchema.parse(result.value.normalized_result);
    if (mode === "unsupported" || mode === "malformed") {
      expect(page.design_tokens).toBeUndefined();
      expect(page.limitations).toContainEqual(
        expect.stringContaining(
          mode === "unsupported"
            ? "CSS.enable was unavailable"
            : "CSS.getComputedStyleForNode returned a malformed result",
        ),
      );
    } else if (mode === "missing-root") {
      expect(page.design_tokens).toBeUndefined();
      expect(page.limitations).toContain(
        "No document root was available for CSS custom properties.",
      );
    } else {
      expect(page.design_tokens?.root_custom_properties).toHaveLength(257);
      expect(page.design_tokens?.root_custom_properties.at(-1)).toEqual({
        name: "--size256",
        value: "256px",
      });
      expect(page.design_tokens?.omitted).toBe(0);
      const evidence = result.value;
      const view = projectAnalysisView(
        {
          evidenceId: evidence.evidence_id,
          operation: evidence.operation,
          predicateType: evidence.predicate_type,
          normalizedResult: evidence.normalized_result,
          limitations: evidence.limitations,
        },
        { kind: "summary" },
      );
      if (!view.ok) throw view.error;
      if (!("summary" in view.value)) throw new Error("Missing summary");
      expect(
        webPageSummarySchema.parse(view.value.summary).design_tokens,
      ).toEqual({
        root_custom_properties:
          page.design_tokens?.root_custom_properties.slice(0, 256),
        omitted: 0,
        additional_supported: 1,
      });
    }
    expect(
      browser.commands
        .filter((c) => ["CSS.disable", "DOM.disable"].includes(c.method))
        .map((c) => c.method),
    ).toEqual(["CSS.disable", "DOM.disable"]);
  } finally {
    await provider.close?.();
    await browser.close();
  }
});
