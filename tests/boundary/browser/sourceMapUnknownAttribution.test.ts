import { expect, it } from "vitest";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { analyzeWebBundleInputSchema } from "../../../src/domain/webBundleAnalysis.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { trackBrowser } from "./cdpBrowserProvider.support.js";

it("attributes a source-map fetch failure separately from a capture exclusion", async () => {
  const missingMap = "/missing.js.map";
  const browser = await startFakeCdpBrowser({
    eventsBeforeReply: ["Debugger.enable"],
    sourceMapReply: (url, response) => {
      if (url !== missingMap) return false;
      response.writeHead(404).end();
      return true;
    },
    commandEvents: (command, origin) => {
      if (command.method !== "Debugger.enable") return undefined;
      return [
        {
          id: "main",
          sourceMapURL: "https://outside.example.test/main.js.map",
        },
        { id: "second", sourceMapURL: missingMap },
      ].map(({ id, sourceMapURL }) => ({
        method: "Debugger.scriptParsed",
        sessionId: command.sessionId,
        params: {
          scriptId: id,
          url: `${origin}/${id}.js`,
          hash: id,
          isModule: true,
          executionContextId: 1,
          scriptLanguage: "JavaScript",
          sourceMapURL,
        },
      }));
    },
  });
  trackBrowser(browser);
  const provider = new CdpBrowserProvider();
  try {
    const result = await provider.analyzeBundle(
      analyzeWebBundleInputSchema.parse({
        cdp_endpoint: browser.endpoint,
        allowed_origins: [browser.allowedOrigin],
        target_id: "allowed-page",
        observation_ms: 0,
        fetch_source_maps: true,
      }),
    );
    if (!result.ok) throw result.error;
    const { chunks, source_maps: maps } = result.value.observations;
    const failedKey = chunks.nodes.find(({ url }) =>
      url.endsWith("/second.js"),
    )?.script_key;
    expect(failedKey).toBeDefined();
    expect(result.value.completeness.status).toBe("partial");
    expect(maps).toMatchObject({
      status: "unavailable",
      requested: 1,
      processed: 1,
      excluded: [
        { section: "source_maps", reason: "disallowed_origin", count: 1 },
      ],
      items: [
        {
          script_key: failedKey,
          status: "fetch_failed",
          limitation: "Source-map server returned HTTP 404.",
        },
      ],
    });
    expect(
      result.value.unknowns.filter(
        ({ dimension }) => dimension === "source_maps",
      ),
    ).toEqual([
      {
        dimension: "source_maps",
        reason:
          "1 source-map declaration(s) excluded during capture: disallowed_origin.",
        affected_script_keys: [],
      },
      {
        dimension: "source_maps",
        reason: expect.stringMatching(
          /requested source maps.*unavailable or incomplete/i,
        ),
        affected_script_keys: [failedKey],
      },
    ]);
  } finally {
    await provider.close();
  }
});
