import { afterEach, describe, expect, it } from "vitest";

import {
  createLongMemoryProvider,
  type LongMemoryProvider,
} from "../../../src/providers/LongMemoryProvider.js";

describe("LongMemoryProvider", () => {
  let provider: LongMemoryProvider | undefined;

  afterEach(async () => {
    await provider?.close();
    provider = undefined;
  });

  it("ingests and recalls in memory through the optional package", async () => {
    provider = createLongMemoryProvider();

    await expect(
      provider.ingest({ user_id: "alice", text: "I prefer TypeScript" }),
    ).resolves.toBeUndefined();

    const recalled = await provider.recall({
      text: "What language?",
      mode: "strict",
    });

    expect(recalled).toBeDefined();
    expect(() => JSON.stringify(recalled)).not.toThrow();
  });
});
