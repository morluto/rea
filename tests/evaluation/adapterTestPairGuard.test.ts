import { expect, it } from "vitest";
import { unmarkedAdapterTestPairs } from "../../scripts/verify/adapter-test-pair-guard.mjs";
import { compareCountedBaseline } from "../../scripts/verify/counted-baseline.mjs";

const cli = { path: "tests/acceptance/zipCli.test.ts", content: "" };
const mcp = { path: "tests/boundary/mcp/zipMcp.test.ts", content: "" };
const reason = "// distinct-adapter: MCP retains the open session.";

it("pairs exact CLI and MCP basenames across test projects in either order", () => {
  const pairs = unmarkedAdapterTestPairs([
    mcp,
    { path: "tests/boundary/cli/gzipCli.test.ts", content: "" },
    { path: "tests/acceptance/zipCli.fixture.ts", content: "" },
    cli,
  ]);
  expect([...pairs]).toEqual([[`${cli.path} + ${mcp.path}`, 1]]);
});

it("accepts a reason in either file without exempting other files of the same name", () => {
  const other = { path: "tests/boundary/cli/zipCli.test.ts", content: "" };
  expect(
    unmarkedAdapterTestPairs([cli, { ...mcp, content: reason }]).size,
  ).toBe(0);
  const pairs = unmarkedAdapterTestPairs([
    other,
    { ...cli, content: reason },
    mcp,
  ]);
  expect([...pairs]).toEqual([[`${other.path} + ${mcp.path}`, 1]]);
});

it("does not treat an empty reason or comment text in a literal as an exemption", () => {
  const content = `// distinct-adapter:
const message = "${reason}";
/* ${reason} */`;
  expect(unmarkedAdapterTestPairs([{ ...mcp, content }, cli]).size).toBe(1);
});

it("rejects a replacement pair even when the total does not grow", () => {
  const before = unmarkedAdapterTestPairs([cli, mcp]);
  const moved = { path: "tests/process-global/zipMcp.test.ts", content: "" };
  const after = unmarkedAdapterTestPairs([cli, moved]);
  const result = compareCountedBaseline(
    after,
    Object.fromEntries(before),
    true,
  );
  expect(result.grown).toEqual([
    { path: `${cli.path} + ${moved.path}`, count: 1, allowed: 0 },
  ]);
  expect(result.baseline).toEqual({});
});
