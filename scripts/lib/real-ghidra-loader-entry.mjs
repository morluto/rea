import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = 0x400000n;
const CODE_OFFSET = 0x100;

const elf = (code, symbol) => {
  const names = Buffer.from(`\0${symbol ?? ""}\0`);
  const symbolsAt = CODE_OFFSET + code.length;
  const namesAt = symbolsAt + 48;
  const sectionsAt = (namesAt + names.length + 7) & ~7;
  const bytes = Buffer.alloc(
    symbol === undefined ? symbolsAt : sectionsAt + 4 * 64,
  );
  const address = BASE + BigInt(CODE_OFFSET);
  Buffer.from("7f454c46020101", "hex").copy(bytes);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(address, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt32LE(1, 64);
  bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(BASE, 80);
  bytes.writeBigUInt64LE(BASE, 88);
  bytes.writeBigUInt64LE(BigInt(symbolsAt), 96);
  bytes.writeBigUInt64LE(BigInt(symbolsAt), 104);
  bytes.writeBigUInt64LE(0x1000n, 112);
  code.copy(bytes, CODE_OFFSET);
  if (symbol === undefined) return bytes;
  bytes.writeUInt32LE(1, symbolsAt + 24);
  bytes.writeUInt8(0x12, symbolsAt + 28);
  bytes.writeUInt16LE(1, symbolsAt + 30);
  bytes.writeBigUInt64LE(address, symbolsAt + 32);
  bytes.writeBigUInt64LE(BigInt(code.length), symbolsAt + 40);
  names.copy(bytes, namesAt);
  bytes.writeBigUInt64LE(BigInt(sectionsAt), 40);
  bytes.writeUInt16LE(4, 60);
  const section = (index, type, offset, size, extra = {}) => {
    const at = sectionsAt + index * 64;
    bytes.writeUInt32LE(type, at + 4);
    bytes.writeBigUInt64LE(BigInt(extra.flags ?? 0), at + 8);
    bytes.writeBigUInt64LE(extra.address ?? 0n, at + 16);
    bytes.writeBigUInt64LE(BigInt(offset), at + 24);
    bytes.writeBigUInt64LE(BigInt(size), at + 32);
    bytes.writeUInt32LE(extra.link ?? 0, at + 40);
    bytes.writeUInt32LE(extra.info ?? 0, at + 44);
    bytes.writeBigUInt64LE(BigInt(extra.entry ?? 0), at + 56);
  };
  section(1, 1, CODE_OFFSET, code.length, { flags: 6, address });
  section(2, 2, symbolsAt, 48, { link: 3, info: 1, entry: 24 });
  section(3, 3, namesAt, names.length);
  return bytes;
};

const RETURN_42 = Buffer.from("b82a000000c3", "hex");
const SUM_ARGUMENTS = Buffer.from("8d043783c007c3", "hex");

export async function verifyGhidraLoaderEntry({ call, evidence, target }) {
  const workspace = await mkdtemp(join(tmpdir(), "rea-ghidra-loader-entry-"));
  const compareEntries = async (label, symbol) => {
    const observed = [];
    for (const [side, code] of Object.entries({
      left: RETURN_42,
      right: SUM_ARGUMENTS,
    })) {
      const path = join(workspace, `${label}-${side}`);
      const bytes = elf(code, symbol);
      await writeFile(path, bytes);
      await call("close_binary");
      await call("open_binary", { path, provider_id: "ghidra" });
      observed.push(
        await evidence("analyze_function", {
          detail: "complete",
          procedure: "entry",
        }),
      );
      assert.deepEqual(await readFile(path), bytes);
    }
    const [left, right] = observed;
    const comparison = await call("compare_functions", {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    });
    return {
      match: comparison.function_match,
      symbols: observed.map(
        ({ normalized_result: dossier }) => dossier.procedure.symbol,
      ),
    };
  };
  try {
    const stripped = await compareEntries("stripped");
    for (const symbol of stripped.symbols) {
      assert.equal(symbol.source, "imported");
      assert.equal(symbol.loader_role, "entry-point");
    }
    assert.equal(stripped.match.status, "ambiguous");
    const named = await compareEntries("named", "entry");
    for (const symbol of named.symbols)
      assert.equal(symbol.loader_role, undefined);
    assert.equal(named.match.status, "matched");
    assert.equal(named.match.method, "symbol");
    await call("close_binary");
    await call("open_binary", { path: target.path, provider_id: "ghidra" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
