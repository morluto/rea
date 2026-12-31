import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { importVerifierSource } from "../../../scripts/lib/verifier-source-loader.mjs";
import { functionDossierSchema } from "../../../dist/domain/native/functionDossier.js";

const appEntry = async (call, procedure) => {
  const fn = await call("analyze_function", { procedure, detail: "complete" });
  assert.equal(
    fn.limitations.filter((line) =>
      line.includes("The ESP app header does not declare a calling convention"),
    ).length,
    1,
  );
  return { fn, dossier: functionDossierSchema.parse(fn.normalized_result) };
};

export const verifyEspAppSlots = async ({ workspace, call, readCli }) => {
  const { espFlashDump } = await importVerifierSource(
    "../../../src/domain/firmware/espFlash.fixture.ts",
    import.meta.url,
  );
  const { espImage } = await importVerifierSource(
    "../../fixtures/espImage.ts",
    import.meta.url,
  );
  const path = join(workspace, "esp-apps.bin");
  const code = Buffer.from("3785c83f0325050067800000", "hex");
  const slots = [
    { name: "factory", offset: 0x10000, initial: 42 },
    { name: "ota_0", offset: 0x20000, initial: 51 },
  ];
  const dump = espFlashDump({
    parts: slots.map(({ offset, initial }) => ({
      at: offset,
      bytes: Buffer.concat([
        espImage({
          entry: 0x40380000,
          segments: [
            { address: 0x40380000, data: code },
            { address: 0x3fc88000, data: Buffer.from([initial, 0, 0, 0]) },
          ],
        }),
        Buffer.from("bytes of an older, larger app"),
      ]),
    })),
  });
  const sha256 = createHash("sha256").update(dump).digest("hex");
  await writeFile(path, dump, { flag: "wx" });
  const withBinary = async (input, options, inspect) => {
    await call("open_binary", { path: input, ...options });
    try {
      return await inspect();
    } finally {
      await call("close_binary");
    }
  };
  const inventory = (file) =>
    withBinary(file, { format: "esp-flash-image" }, async () => {
      const inspection = await call("inspect_artifact", { detail: "complete" });
      return inspection.normalized_result.substeps.find(
        (step) => step.operation === "inventory_artifact",
      ).evidence.normalized_result.occurrences;
    });
  const occurrences = await inventory(path);
  const samples = [];
  for (const { name, offset, initial } of slots) {
    const slot = occurrences.find(
      (item) => item.logical_path === `partitions/${name}.bin`,
    );
    assert.equal(slot.source_location.offset, offset);
    const occurrence_id = slot.occurrence_id;
    const observed = await withBinary(
      path,
      {
        format: "esp-app-program",
        chip: "esp32c3",
        provider_id: "ghidra",
        occurrence_id,
      },
      async () => {
        const map = await call("inspect_native_load_image");
        const image = map.normalized_result;
        assert.equal(image.status, "verified");
        assert.equal(image.app.occurrence_id, occurrence_id);
        assert.equal(image.app.slot_offset, offset);
        assert.deepEqual(image.entry, {
          address: "0x40380000",
          file_offset: offset + 32,
        });
        const block = image.observations.mappings.find(
          (item) => item.start === "0x3fc88000",
        );
        assert.equal(block.file_offset, offset + 52);
        assert.equal(block.writable, true);
        const backing = await call("address_to_file_offset", {
          address: "0x3fc88000",
        });
        assert.equal(backing.normalized_result.file_offset, offset + 52);
        const body = await call("read_bytes", {
          address: image.entry.address,
          length: code.length,
          detail: "complete",
        });
        assert.equal(body.normalized_result.complete, true);
        assert.equal(body.normalized_result.bytes_hex, code.toString("hex"));
        const read = await call("read_bytes", {
          address: "0x3fc88000",
          length: 4,
          detail: "complete",
        });
        assert.equal(read.normalized_result.complete, true);
        assert.equal(
          read.normalized_result.bytes_hex,
          dump.subarray(offset + 52, offset + 56).toString("hex"),
        );
        assert.equal(dump.readUInt32LE(offset + 52), initial);
        const { fn, dossier } = await appEntry(call, image.entry.address);
        assert.equal(dossier.procedure.body.total_bytes, code.length);
        assert.ok(
          dossier.outgoing_references.some(
            (edge) =>
              edge.source_address === "0x40380004" &&
              edge.target_address === "0x3fc88000" &&
              edge.kind.read,
          ),
        );
        assert.match(dossier.pseudocode, /\breturn\b[^;]*3fc88000/iu);
        for (const row of [map, backing, body, read, fn]) {
          assert.equal(row.subject.identity.sha256, sha256);
          assert.equal(
            row.subject.identity.selection.occurrence_id,
            occurrence_id,
          );
          assert.equal(
            row.analysis_profile.digest,
            map.analysis_profile.digest,
          );
        }
        samples.push({
          occurrence_id,
          profile: map.analysis_profile.digest,
          file_offset: block.file_offset,
          bytes: read.normalized_result.bytes_hex,
        });
        return read;
      },
    );
    if (name === "ota_0") {
      const cli = await readCli(
        path,
        occurrence_id,
        observed.normalized_result.address,
      );
      assert.deepEqual(cli.subject.identity, observed.subject.identity);
      assert.deepEqual(cli.normalized_result, observed.normalized_result);
    }
  }
  assert.notEqual(samples[0].profile, samples[1].profile);
  assert.deepEqual(await readFile(path), dump);
  const atomic = await verifyAtomicApps({
    workspace,
    espFlashDump,
    espImage,
    inventory,
    withBinary,
    call,
  });
  return {
    sha256,
    samples,
    atomic,
    cli: true,
    stdio_mcp: true,
    original_unchanged: true,
  };
};

const verifyAtomicApps = async ({
  workspace,
  espFlashDump,
  espImage,
  inventory,
  withBinary,
  call,
}) => {
  const path = join(workspace, "esp-atomic.bin");
  const code = Buffer.from("2fa505102fa6a51882800000", "hex");
  const slots = [
    { chipId: 0x0d, chip: "esp32c6", offset: 0x10000 },
    { chipId: 0x10, chip: "esp32h2", offset: 0x20000 },
  ];
  const dump = espFlashDump({
    parts: slots.map(({ chipId, offset }) => ({
      at: offset,
      bytes: espImage({
        chipId,
        entry: 0x40800000,
        segments: [{ address: 0x40800000, data: code }],
      }),
    })),
  });
  await writeFile(path, dump, { flag: "wx" });
  const occurrences = await inventory(path);
  const samples = [];
  for (const { chip, offset } of slots) {
    const { occurrence_id } = occurrences.find(
      (item) => item.source_location?.offset === offset,
    );
    await withBinary(
      path,
      { format: "esp-app-program", provider_id: "ghidra", chip, occurrence_id },
      async () => {
        const map = await call("inspect_native_load_image");
        const image = map.normalized_result;
        assert.equal(image.status, "verified");
        assert.equal(image.app.chip.target, chip);
        assert.equal(image.app.occurrence_id, occurrence_id);
        assert.deepEqual(image.entry, {
          address: "0x40800000",
          file_offset: offset + 32,
        });
        const instructions = [];
        for (const [address, mnemonic, bytes] of [
          ["0x40800000", "lr.w", "2fa50510"],
          ["0x40800004", "sc.w", "2fa6a518"],
          ["0x40800008", "ret", "8280"],
        ]) {
          const row = await call("inspect_native_instruction", { address });
          assert.equal(row.subject.identity.selection.chip, chip);
          assert.equal(
            row.analysis_profile.digest,
            map.analysis_profile.digest,
          );
          const decoded = row.normalized_result;
          assert.equal(decoded.status, "decoded");
          assert.equal(decoded.bytes, bytes);
          assert.equal(decoded.mnemonic, mnemonic);
          instructions.push(decoded.mnemonic);
        }
        const { dossier } = await appEntry(call, image.entry.address);
        assert.equal(dossier.procedure.body.total_bytes, 10);
        samples.push({
          chip,
          occurrence_id,
          file_offset: image.entry.file_offset,
          instructions,
        });
      },
    );
  }
  assert.deepEqual(await readFile(path), dump);
  return samples;
};
