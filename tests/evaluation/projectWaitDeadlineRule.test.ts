import { fileURLToPath } from "node:url";
import { createRuleTester } from "../support/createRuleTester.js";
import rule from "../../scripts/lint/rules/project-wait-deadline.mjs";

const tester = createRuleTester();
const filename = fileURLToPath(
  new URL("../boundary/ruleControl.test.ts", import.meta.url),
);
const vitest = `import { expect, vi } from "vitest";`;
tester.run("project-wait-deadline", rule, {
  valid: [
    `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; options.signal = controller.signal; await once(socket, "message", options);`,
    `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; delete options.signal; await once(socket, "message", options);`,
    `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; const alias = options; alias["signal"] = controller.signal; await once(socket, "message", options);`,
    `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; Object.assign(options, { signal: controller.signal }); await once(socket, "message", options);`,
    `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; configure(options); await once(socket, "message", options);`,
    `import { once } from "node:events"; const key = "signal"; await once(socket, "message", { signal: AbortSignal.timeout(500), [key]: controller.signal });`,
    `import { once } from "node:events"; const { options } = { signal: AbortSignal.timeout(500), options: { signal: controller.signal } }; await once(socket, "message", options);`,
    `import { once } from "node:events"; await once(socket, "message", { signal: AbortSignal.timeout(500), ...{ signal: controller.signal } });`,
    `import { once } from "node:events"; const signal = AbortSignal.timeout(200); function local(signal: AbortSignal) { return once(socket, "close", { signal }); }`,
    `import { once } from "node:events"; await once(socket, "message", { signal: AbortSignal.timeout(testWaitDeadline()) });`,
    `import { once } from "node:events"; const signal = AbortSignal.timeout(testWaitDeadline()); await once(socket, "close", { signal });`,
    `import { once } from "node:events"; await once(socket, "message", { signal: controller.signal });`,
    `import { once } from "node:events"; const signal = AbortSignal.timeout(500); await runOperation({ signal }); await once(socket, "message");`,
    `import { once } from "node:events"; function local(once: Function) { return once(source, "end", { signal: AbortSignal.timeout(200) }); }`,
    `import { once } from "node:events"; function local(AbortSignal: { timeout: Function }) { return once(source, "end", { signal: AbortSignal.timeout(200) }); }`,
    `import { once } from "./helpers.js"; await once(socket, "open", { signal: AbortSignal.timeout(1000) });`,
    `import * as events from "node:events"; await events.on(socket, "message", { signal: AbortSignal.timeout(1000) });`,
    `${vitest} await expect.poll(() => ready).toBe(true);`,
    `${vitest} await expect.poll(() => ready, { interval: 10 }).toBe(true);`,
    `${vitest} await expect.poll(() => ready, { message: "ready" }).toBe(true);`,
    `${vitest} await expect.poll(() => ready, { ["interval"]: 10 }).toBe(true);`,
    `import { waitFor } from "../support/testWait.js"; await waitFor(() => ready, { interval: 10 });`,
    `${vitest} await fixture.vi.waitFor(() => ready, { timeout: 5_000 });`,
    `import { expect } from "vitest"; const vi = { waitFor: (f: Function) => f() }; await vi.waitFor(() => ready);`,
    `import { vi } from "./local.js"; await vi.waitFor(() => ready);`,
    `${vitest} function local(expect: { poll: Function }) { return expect.poll(() => 1, { timeout: 5 }); }`,
    `${vitest} vi.waitUntil;`,
  ].map((code) => ({ code, filename })),
  invalid: [
    {
      code: `import { once as wait } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; await wait(socket, "open", options); await wait(socket, "message", options);`,
      filename,
      errors: [{ messageId: "eventTimeout" }, { messageId: "eventTimeout" }],
    },
    ...[
      `import { once } from "node:events"; await once(socket, "message", { ...defaults, signal: AbortSignal.timeout(500), capture: true });`,
      `import { once } from "node:events"; const maxWait = 5_000 as const; const signal = AbortSignal.timeout(maxWait); await once(socket, "ready", { signal } as const);`,
      `import { once } from "node:events"; const signal = AbortSignal.timeout(1_000); await once(socket, "message", { signal });`,
      `import { once as receive } from "events"; await receive(socket, "data", { signal: AbortSignal.timeout(500) });`,
      `import * as events from "node:events"; await events["once"](socket, "open", { ["signal"]: AbortSignal["timeout"](500) });`,
      `import { once } from "node:events"; const options = { signal: AbortSignal.timeout(500) }; await once(socket, "message", options as EventOptions);`,
      `import { once } from "node:events"; const limit = 1_000; const options = { signal: AbortSignal.timeout(limit) }; await once(socket, "close", options);`,
    ].map((code) => ({
      code,
      filename,
      errors: [{ messageId: "eventTimeout" }],
    })),
    ...[
      `${vitest} await vi.waitFor(() => ready);`,
      `${vitest} await vi.waitFor(() => ready, { interval: 10 });`,
      `import { vi as mocks } from "vitest"; await mocks.waitFor(() => ready);`,
      `import * as vitest from "vitest"; await vitest.vi.waitFor(() => ready);`,
      `${vitest} await vi?.waitFor(() => ready);`,
    ].map((code) => ({ code, filename, errors: [{ messageId: "viWaitFor" }] })),
    ...[
      `${vitest} await expect.poll(() => ready, { timeout: 5_000 }).toBe(true);`,
      `${vitest} await expect.poll(() => ready, { interval: 10, timeout: limit }).toBe(true);`,
      `${vitest} await expect.poll(() => ready, 5_000).toBe(true);`,
      `${vitest} await expect.poll(() => ready, options).toBe(true);`,
      `import { expect as assert } from "vitest"; await assert.poll(() => ready, { timeout: 5 }).toBe(true);`,
      `import * as vitest from "vitest"; await vitest.expect.poll(() => ready, { "timeout": 5 }).toBe(true);`,
      `${vitest} await expect.poll(() => ready, { ["timeout"]: 5 }).toBe(true);`,
      `${vitest} await expect.poll(() => ready, { ...{ timeout: 5 } }).toBe(true);`,
      `${vitest} await expect.poll(() => ready, { [key]: 5 }).toBe(true);`,
    ].map((code) => ({
      code,
      filename,
      errors: [{ messageId: "pollTimeout" }],
    })),
  ],
});
