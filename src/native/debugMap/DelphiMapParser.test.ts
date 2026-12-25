import { resolve } from "node:path";
import { expect, it } from "vitest";
import { inspectDelphiMapInputSchema } from "../../domain/native/delphiMap.js";
import { parseDelphiMap } from "./DelphiMapParser.js";

it("cooperates with cancellation while scanning MAP records", async () => {
  const text =
    "Address Publics by Name\n" + "0001:00F0 Unit.Foo\n".repeat(4096);
  const path = resolve("program.map");
  const input = inspectDelphiMapInputSchema.parse({ path });
  const controller = new AbortController();
  const parsing = parseDelphiMap(
    text,
    { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
    input,
    controller.signal,
  );
  controller.abort();
  await expect(parsing).rejects.toMatchObject({ reason: "cancelled" });
});
