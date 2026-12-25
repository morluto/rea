// distinct-adapter: CLI tests cover command argument validation and executable environment diagnostics; the paired MCP tests cover provider routing, load failures, and tool availability.
import { expect } from "vitest";
import { cliTest } from "../../support/cli/cliFixture.js";

const withoutExecutable = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== "REA_BROWSER_EXECUTABLE",
    ),
  );

cliTest(
  "reports a missing owned browser executable after admitting url and viewport",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "capture-web-screenshot",
        "--url",
        "https://app.example.test/",
        "--viewport-width",
        "800",
        "--viewport-height",
        "600",
        "--json",
      ],
      environment: withoutExecutable(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.json).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "rea-playwright-browser-scenario",
        operation: "capture_web_screenshot",
        reason: "missing_browser_executable",
      },
    });
    expect(JSON.stringify(result.json)).toContain("REA_BROWSER_EXECUTABLE");
  },
);

cliTest("reports a relative owned browser executable", async ({ cli }) => {
  const result = await cli.run({
    arguments: [
      "capture-web-screenshot",
      "--url",
      "https://app.example.test/",
      "--json",
    ],
    environment: {
      ...withoutExecutable(),
      REA_BROWSER_EXECUTABLE: "relative/chrome",
    },
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "capability_unavailable",
    details: {
      provider_id: "rea-playwright-browser-scenario",
      operation: "capture_web_screenshot",
      reason: "invalid_browser_executable",
    },
  });
  expect(JSON.stringify(result.json)).toContain("relative/chrome");
});

cliTest(
  "rejects an owned screenshot mixing url with a passive endpoint before launching",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "capture-web-screenshot",
        "http://127.0.0.1:9222",
        "page",
        "--url",
        "https://app.example.test/",
        "--json",
      ],
      environment: withoutExecutable(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "capture_web_screenshot",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["endpoint"],
            message: "Owned mode uses url without cdp_endpoint",
          }),
          expect.objectContaining({
            path: ["targetId"],
            message: "Owned mode uses url without target_id",
          }),
        ]),
      },
    });
  },
);

cliTest(
  "rejects a passive screenshot without a target before connecting",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["capture-web-screenshot", "http://127.0.0.1:9222", "--json"],
      environment: withoutExecutable(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "capture_web_screenshot",
        issues: [
          expect.objectContaining({
            message:
              "Passive mode requires cdp_endpoint and target_id, or pass url for owned mode",
          }),
        ],
      },
    });
  },
);

cliTest(
  "rejects an owned viewport with a non-positive dimension",
  async ({ cli }) => {
    for (const [flag, path] of [
      ["--viewport-width", "viewportWidth"],
      ["--viewport-height", "viewportHeight"],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "capture-web-screenshot",
          "--url",
          "https://app.example.test/",
          "--viewport-width",
          flag === "--viewport-width" ? "0" : "800",
          "--viewport-height",
          flag === "--viewport-height" ? "0" : "600",
          "--json",
        ],
        environment: withoutExecutable(),
      });
      expect(result.exitCode, flag).toBe(1);
      expect(result.json, flag).toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: [
          expect.objectContaining({
            path,
          }),
        ],
      });
    }
  },
);

cliTest("rejects an owned viewport missing a dimension", async ({ cli }) => {
  for (const [flag, missing] of [
    ["--viewport-width", "height"],
    ["--viewport-height", "width"],
  ] as const) {
    const result = await cli.run({
      arguments: [
        "capture-web-screenshot",
        "--url",
        "https://app.example.test/",
        flag,
        "800",
        "--json",
      ],
      environment: withoutExecutable(),
    });
    expect(result.exitCode, flag).toBe(1);
    expect(result.json, flag).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "capture_web_screenshot",
        issues: [
          expect.objectContaining({
            path: ["viewport", missing],
          }),
        ],
      },
    });
  }
});
