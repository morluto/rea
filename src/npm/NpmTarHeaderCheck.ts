import type { TarWalkObserver } from "../artifacts/tar/TarWalk.js";
import {
  canonicalTarTypeflag,
  parsePaxRecords,
  sparsePaxDialect,
  TAR_TYPEFLAG_OFFSET,
  TAR_TYPEFLAGS,
  tarHeaderDialect,
} from "../domain/tarFormat.js";

const OLD_GNU_LONG_NAME = 0x4e;
const USTAR_VERSION = "00";
const COMPARED_KEYS = ["path", "size"] as const;

const npmPaxRecords = (data: Buffer): ReadonlyMap<string, string> => {
  const records = new Map<string, string>();
  for (const line of data.toString("utf8").replace(/\n$/u, "").split("\n")) {
    if (Number.parseInt(line, 10) !== Buffer.byteLength(line) + 1) continue;
    const record = line.slice(line.indexOf(" ") + 1);
    const separator = record.indexOf("=");
    if (separator > 0)
      records.set(record.slice(0, separator), record.slice(separator + 1));
  }
  return records;
};

export class NpmTarHeaderCheck implements TarWalkObserver {
  #differences = 0;
  #differs = false;
  #globalDiffers = false;
  #longName = false;
  #paxPath = false;

  constructor(private readonly admitEntry: () => void) {}

  get differences(): number {
    return this.#differences;
  }

  extension(typeflag: number, data: Buffer): void {
    const flag = canonicalTarTypeflag(typeflag);
    if (flag === TAR_TYPEFLAGS.gnuLongName) this.#longName = true;
    if (flag !== TAR_TYPEFLAGS.paxLocal && flag !== TAR_TYPEFLAGS.paxGlobal)
      return;
    const pax = parsePaxRecords(data);
    if ("reason" in pax) return;
    const npm = npmPaxRecords(data);
    const path = pax.records.get("path");
    if (
      COMPARED_KEYS.some((key) => npm.get(key) !== pax.records.get(key)) ||
      [...pax.records.keys()].some((key) => sparsePaxDialect(key)) ||
      path === "" ||
      path?.endsWith("/") === true
    )
      this.#differs = true;
    if (flag === TAR_TYPEFLAGS.paxLocal) this.#paxPath = path !== undefined;
    else if (this.#differs || COMPARED_KEYS.some((key) => pax.records.has(key)))
      this.#globalDiffers = true;
  }

  entry(header: Buffer): void {
    this.admitEntry();
    if (
      this.#differs ||
      this.#globalDiffers ||
      (this.#longName && this.#paxPath) ||
      header[TAR_TYPEFLAG_OFFSET] === OLD_GNU_LONG_NAME ||
      (tarHeaderDialect(header) === "ustar" &&
        header[345] !== 0 &&
        header.toString("latin1", 263, 265) !== USTAR_VERSION)
    )
      this.#differences += 1;
    this.#differs = false;
    this.#longName = false;
    this.#paxPath = false;
  }
}
