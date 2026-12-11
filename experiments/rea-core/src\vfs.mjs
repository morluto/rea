import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ReaError } from "./errors.mjs";

export const LIMITS = Object.freeze({ maxFiles: 20000, maxFileBytes: 8 * 1024 * 1024, maxHeaderBytes: 64 * 1024 * 1024 });

/** A read-only view of a directory or .asar: { kind, root, entries, skipped, truncated, read(rel) }. */
export async function openTree(target) {
  if (typeof target !== "string" || target === "" || target.includes("\0"))
    throw new ReaError("invalid_request", "path must be a non-empty string without NUL bytes.", "Pass an explicit absolute path.");
  const abs = path.resolve(target);
  const st = await lstat(abs).catch(() => {
    throw new ReaError("input_not_found", `Not found: ${abs}`, "Check the path; use an extracted app directory or an .asar file.");
  });
  if (st.isDirectory()) return directoryTree(abs);
  if (st.isFile() && abs.toLowerCase().endsWith(".asar")) return asarTree(abs, st.size);
  throw new ReaError("invalid_request", "Target must be a directory or an .asar file.", "Extract the application first, or pass its resources/app.asar.");
}

async function directoryTree(root) {
  const entries = [];
  const skipped = [];
  let truncated = false;
  const queue = [""];
  while (queue.length) {
    const rel = queue.shift();
    const dirents = await readdir(path.join(root, rel), { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isSymbolicLink()) skipped.push({ path: childRel, reason: "symlink-not-followed" });
      else if (d.isDirectory()) queue.push(childRel);
      else if (d.isFile()) {
        if (entries.length >= LIMITS.maxFiles) { truncated = true; continue; }
        const s = await lstat(path.join(root, childRel));
        entries.push({ path: childRel, size: s.size });
      } else skipped.push({ path: childRel, reason: "special-file-not-opened" });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const read = async (rel) => {
    const full = path.resolve(root, rel);
    if (full !== root && !full.startsWith(root + path.sep))
      throw new ReaError("invalid_request", "Path escapes the target root.", "Use paths from the inventory only.");
    return readFile(full);
  };
  return { kind: "directory", root, entries, skipped, truncated, read };
}

async function asarTree(file, size) {
  const fh = await open(file, "r");
  try {
    const head = Buffer.alloc(16);
    const { bytesRead } = await fh.read(head, 0, 16, 0);
    if (bytesRead < 16 || head.readUInt32LE(0) !== 4)
      throw new ReaError("invalid_format", "Not an ASAR archive (bad pickle header).", "Pass a valid Electron .asar file.");
    const headerSize = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    if (jsonLen > LIMITS.maxHeaderBytes || 16 + jsonLen > size)
      throw new ReaError("invalid_format", "ASAR header length is inconsistent with the file size.", "The archive is truncated or corrupt.");
    const jsonBuf = Buffer.alloc(jsonLen);
    await fh.read(jsonBuf, 0, jsonLen, 16);
    let header;
    try { header = JSON.parse(jsonBuf.toString("utf8")); }
    catch { throw new ReaError("invalid_format", "ASAR header is not valid JSON.", "The archive is corrupt."); }
    const dataStart = 8 + headerSize;
    const entries = [];
    const skipped = [];
    const index = new Map();
    const walk = (node, rel) => {
      for (const name of Object.keys(node.files ?? {}).sort()) {
        const child = node.files[name];
        const childRel = rel ? `${rel}/${name}` : name;
        if (child.files) walk(child, childRel);
        else if (child.link) skipped.push({ path: childRel, reason: "symlink-not-followed" });
        else if (child.unpacked) skipped.push({ path: childRel, reason: "unpacked-outside-archive" });
        else {
          const off = Number(child.offset);
          const sz = Number(child.size);
          if (!Number.isSafeInteger(off) || !Number.isSafeInteger(sz) || dataStart + off + sz > size)
            skipped.push({ path: childRel, reason: "range-outside-archive" });
          else { entries.push({ path: childRel, size: sz }); index.set(childRel, { off, sz }); }
        }
      }
    };
    walk(header, "");
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const read = async (rel) => {
      const hit = index.get(rel);
      if (!hit) throw new ReaError("invalid_request", `Not in archive inventory: ${rel}`, "Use paths from the inventory only.");
      const f2 = await open(file, "r");
      try {
        const buf = Buffer.alloc(hit.sz);
        await f2.read(buf, 0, hit.sz, dataStart + hit.off);
        return buf;
      } finally { await f2.close(); }
    };
    return { kind: "asar", root: file, entries, skipped, truncated: false, read };
  } finally { await fh.close(); }
}
