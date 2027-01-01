import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createLongMemoryProvider,
  type LongMemoryProvider,
} from "../../../src/providers/LongMemoryProvider.js";

describe("LongMemoryProvider", () => {
  const providers: LongMemoryProvider[] = [];
  let directory: string | undefined;

  afterEach(async () => {
    await Promise.all(providers.map((provider) => provider.close()));
    providers.length = 0;
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("recalls an ingested preference without leaking another store", async () => {
    directory = await mkdtemp(join(tmpdir(), "rea-longmemory-"));
    const provider = createLongMemoryProvider({
      store: "sqlite",
      db_path: join(directory, "primary.db"),
      user_id: "alice",
    });
    providers.push(provider);

    const ingested = await provider.ingest({
      user_id: "alice",
      text: "I prefer TypeScript",
    });
    expect(ingested.ok).toBe(true);

    const recalled = await provider.recall({
      text: "What language?",
      mode: "strict",
    });
    expect(recalled.ok).toBe(true);
    if (!recalled.ok) return;
    expect(recalled.value.reply).toMatchObject({ items: expect.any(Array) });
    expect(JSON.stringify(recalled.value.reply)).toContain(
      "I prefer TypeScript",
    );

    const unrelated = createLongMemoryProvider({
      store: "sqlite",
      db_path: join(directory, "unrelated.db"),
      user_id: "alice",
    });
    providers.push(unrelated);

    const unrelatedRecall = await unrelated.recall({
      text: "What language?",
      mode: "strict",
    });
    expect(unrelatedRecall.ok).toBe(true);
    if (!unrelatedRecall.ok) return;
    expect(unrelatedRecall.value.reply).toMatchObject({
      items: expect.any(Array),
    });
    expect(JSON.stringify(unrelatedRecall.value.reply)).not.toContain(
      "I prefer TypeScript",
    );
  });
});
