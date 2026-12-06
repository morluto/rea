/** Root-classification regression for the ambiguous-CRC caching stream:
 * a Windows resource-27 KAX carrier whose with-CRC and without-CRC head
 * readings are both self-consistent (checksum_layout stays
 * "unknown") must still admit a Nuitka root instead of falling back to
 * the native PE format.
 */
import { lstat, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { classifyAndHashRootForInventory } from "../inventory/classify.js";
import { kaxPayload, peResource27Carrier } from "./Nuitka.fixture.js";

const fixture = () =>
  peResource27Carrier(
    kaxPayload({
      dialect: "windows",
      checksums: true,
      members: [{ name: "hello.exe", content: Buffer.from("onestream") }],
    }),
  );

it("admits a nuitka root when both CRC readings parse, keeping checksum layout unknown", async () => {
  const path = "/tmp/nuitka-root-classification-caching-kax.exe";
  await writeFile(path, fixture());
  const resourceScope = new ArtifactResourceScope();
  try {
    const classified = await classifyAndHashRootForInventory(
      path,
      false,
      await lstat(path),
      { resourceScope },
    );
    expect(classified.format).toBe("nuitka");
    expect(classified.recognitionLimitations).toBeUndefined();
    const admission = classified.readerAdmission;
    if (
      admission === undefined ||
      !("kind" in admission) ||
      admission.kind !== "nuitka" ||
      admission.structure.layout !== "kax-kay-stream"
    )
      throw new Error("Fixture did not produce a Nuitka admission");
    const { structure } = admission;
    expect(structure.carrier).toBe("pe-resource");
    expect(structure.resourceId).toBe(27);
    expect(structure.magic).toBe("KAX");
    expect(structure.dialect).toBe("windows");
    expect(structure.checksumLayout).toBe("unknown");
    expect(structure.firstRecord.sourceName).toBe("hello.exe");
  } finally {
    await resourceScope.close();
  }
});
