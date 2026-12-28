import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const matrix = {
  browser: { mode: "launch", executable_path: resolve("absent browser") },
  start_url: { url: "http://127.0.0.1:3000/" },
  ready_selector: "#ready",
  viewports: [{ width: 390, height: 844 }],
  color_schemes: ["dark"],
};

async function run(input?: string) {
  const file = join(
    await createTestTempDirectory("rea-plan-"),
    "private matrix.json",
  );
  if (input !== undefined) await writeFile(file, input);
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/plan-browser-screenshots.mjs", file],
    { encoding: "utf8", timeout: 10000 },
  );
}

it("prints a usable plan without starting the browser", async () => {
  const result = await run(JSON.stringify(matrix));
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject([
    { cell_id: "390x844-dark", scenario: { start_url: matrix.start_url } },
  ]);
});

it("prints every requested size and theme in caller order", async () => {
  const viewports = Array.from({ length: 9 }, (_, i) => ({
    width: 390 + i,
    height: 844,
  }));
  const result = await run(
    JSON.stringify({ ...matrix, viewports, color_schemes: ["light", "dark"] }),
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toMatchObject(
    viewports.flatMap(({ width }) => [
      { cell_id: width + "x844-light" },
      { cell_id: width + "x844-dark" },
    ]),
  );
});

it.each([
  [undefined, "file: ENOENT"],
  ['{"private":', "file: invalid JSON"],
  [
    JSON.stringify({
      ...matrix,
      start_url: {
        ...matrix.start_url,
        query: [
          {
            name: "private",
            value: { source: "secret", secret_id: "private" },
          },
        ],
      },
    }),
    "start_url.query.0.value: Use an individual browser scenario to declare secret references.",
  ],
  [
    JSON.stringify({ ...matrix, start_url: { url: "file:///private" } }),
    "start_url.url: Browser URLs must be HTTP(S) and omit credentials",
  ],
  [
    JSON.stringify({ ...matrix, color_schemes: ["light", "dark", "light"] }),
    "color_schemes: Choose at most 2 color schemes. Use light and dark at most once each.",
  ],
  [
    JSON.stringify({ ...matrix, viewports: [] }),
    "viewports: Choose at least one viewport.",
  ],
  [
    JSON.stringify({ ...matrix, color_schemes: [] }),
    "color_schemes: Choose light, dark or both.",
  ],
  [
    JSON.stringify({
      ...matrix,
      viewports: [{ width: "private", height: 844 }],
    }),
    "viewports.0.width: invalid_type",
  ],
] as const)(
  "reports only the failing stage or field for case %#",
  async (input, message) => {
    const result = await run(input);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("Cannot plan screenshots at " + message);
  },
);
