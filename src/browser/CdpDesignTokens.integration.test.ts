import { expect, it } from "vitest";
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
    } finally {
      await provider.close?.();
      await browser.close();
    }
  },
);
it.each(["missing-root", "overflow"] as const)(
  "cleans up CSS after %s",
  async (mode) => {
    const browser = await startFakeCdpBrowser({
      commandResult: ({ method }) => {
        if (method === "CSS.enable" || method === "CSS.disable") return {};
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector")
          return { nodeId: mode === "missing-root" ? 0 : 2 };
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
      );
      if (!result.ok) throw result.error;
      const page = webPageInspectionSchema.parse(
        result.value.normalized_result,
      );
      if (mode === "missing-root") {
        expect(page.design_tokens).toBeUndefined();
        expect(page.limitations).toContain(
          "No document root was available for CSS custom properties.",
        );
      } else {
        expect(page.design_tokens?.root_custom_properties).toHaveLength(256);
        expect(page.design_tokens?.root_custom_properties.at(-1)).toEqual({
          name: "--size255",
          value: "255px",
        });
        expect(page.design_tokens?.omitted).toBe(1);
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
  },
);
