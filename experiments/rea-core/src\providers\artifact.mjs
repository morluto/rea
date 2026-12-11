import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { makeEvidence } from "../evidence.mjs";
import { ReaError } from "../errors.mjs";

const ELF_MACHINE = { 3: "x86", 8: "mips", 20: "ppc", 40: "arm", 62: "x86-64", 183: "aarch64", 243: "riscv" };
const ELF_TYPE = { 1: "relocatable", 2: "executable", 3: "shared-or-pie", 4: "core" };
const PE_MACHINE = { 0x14c: "x86", 0x8664: "x86-64", 0xaa64: "aarch64", 0x1c0: "arm" };

/** Magic-byte format detection. Returns { format, details, ambiguous? }. */
export function detectFormat(buf) {
  const ascii = (o, n) => buf.toString("latin1", o, o + n);
  if (buf.length >= 20 && buf.readUInt32BE(0) === 0x7f454c46) {
    const le = buf[5] === 1;
    const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
    return { format: "elf", details: {
      class: buf[4] === 2 ? 64 : 32, endianness: le ? "little" : "big",
      type: ELF_TYPE[u16(16)] ?? `unknown(${u16(16)})`, machine: ELF_MACHINE[u16(18)] ?? `unknown(${u16(18)})`,
    } };
  }
  if (buf.length >= 64 && ascii(0, 2) === "MZ") {
    const lfanew = buf.readUInt32LE(0x3c);
    if (lfanew + 6 <= buf.length && ascii(lfanew, 4) === "PE\0\0") {
      const m = buf.readUInt16LE(lfanew + 4);
      return { format: "pe", details: { machine: PE_MACHINE[m] ?? `unknown(0x${m.toString(16)})` } };
    }
    return { format: "dos-mz", details: {} };
  }
  if (buf.length >= 8) {
    const m = buf.readUInt32BE(0);
    if (m === 0xfeedface || m === 0xfeedfacf) return { format: "macho", details: { endianness: "big", bits: m === 0xfeedfacf ? 64 : 32 } };
    if (m === 0xcefaedfe || m === 0xcffaedfe) return { format: "macho", details: { endianness: "little", bits: m === 0xcffaedfe ? 64 : 32 } };
    if (m === 0xcafebabe) {
      const n = buf.readUInt32BE(4);
      return n >= 1 && n <= 30
        ? { format: "macho-fat", details: { architectures: n }, ambiguous: "0xCAFEBABE is shared with Java class files" }
        : { format: "java-class", details: {}, ambiguous: "0xCAFEBABE is shared with Mach-O fat files" };
    }
  }
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x0061736d)
    return buf.length >= 8
      ? { format: "wasm", details: { version: buf.readUInt32LE(4) } }
      : { format: "wasm", details: {}, ambiguous: "WASM header is truncated before its version field" };
  if (buf.length >= 16 && ascii(0, 16) === "SQLite format 3\0")
    return buf.length >= 18
      ? { format: "sqlite", details: { page_size: buf.readUInt16BE(16) } }
      : { format: "sqlite", details: {}, ambiguous: "SQLite header is truncated before its page-size field" };
  if (ascii(0, 4) === "GDPC") return { format: "godot-pck", details: {} };
  if (ascii(0, 8) === "UnityFS\0") return { format: "unityfs", details: {} };
  if (ascii(0, 4) === "GGUF") return { format: "gguf", details: {} };
  if (ascii(0, 4) === "%PDF") return { format: "pdf", details: {} };
  if (ascii(0, 2) === "PK") return { format: "zip", details: {} };
  if (buf[0] === 0x1f && buf[1] === 0x8b) return { format: "gzip", details: {} };
  if (buf.length >= 16 && buf.readUInt32LE(0) === 4 && ascii(16, 8).startsWith('{"files"')) return { format: "asar", details: {} };
  return { format: "unknown", details: {} };
}

export function extractStrings(buf, { min = 8, max = 200 } = {}) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    const printable = i < buf.length && buf[i] >= 0x20 && buf[i] < 0x7f;
    if (printable) { if (start < 0) start = i; continue; }
    if (start >= 0 && i - start >= min) { out.push({ offset: start, text: buf.toString("latin1", start, i).slice(0, 200) }); if (out.length >= max) break; }
    start = -1;
  }
  return out;
}

const hashFile = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (c) => h.update(c)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });

export async function inspectArtifact(file, authorization) {
  const abs = path.resolve(file);
  const st = await stat(abs).catch(() => { throw new ReaError("input_not_found", `Not found: ${abs}`, "Check the path."); });
  if (!st.isFile()) throw new ReaError("invalid_request", "inspect_artifact needs a regular file.", "Use analyze_javascript_application for directories.");
  const SAMPLE = 4 * 1024 * 1024;
  const fh = await open(abs, "r");
  let head;
  try {
    head = Buffer.alloc(Math.min(st.size, SAMPLE));
    await fh.read(head, 0, head.length, 0);
  } finally { await fh.close(); }
  const digest = await hashFile(abs);
  const detected = detectFormat(head);
  const sampled = st.size > SAMPLE;
  const limitations = ["Format identified by magic bytes only; no structural validation beyond the fields shown."];
  if (detected.ambiguous) limitations.push(detected.ambiguous);
  if (sampled) limitations.push(`Strings read from the first ${SAMPLE} bytes only.`);
  return makeEvidence({
    operation: "inspect_artifact",
    subject: { path: abs, size: st.size, sha256: digest },
    provider: "rea-core/artifact", authority: "observed", confidence: detected.format === "unknown" ? "low" : "high",
    authorization,
    result: { format: detected.format, details: detected.details, strings_sample: extractStrings(head) },
    limitations,
    unknowns: detected.format === "unknown" ? [{ reason: "format-not-recognized" }] : [],
    coverage: { status: sampled ? "partial" : "complete", examined: head.length, total: st.size },
  });
}
