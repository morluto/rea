import { crc32, deflateSync } from "node:zlib";

import type { WebScreenshotChangedRegions } from "./webScreenshot.js";

export const CHANGED_REGION_CELL_BYTES = 25;

export const diffImageRawBytes = (width: number, height: number): number =>
  height * (1 + width * 3);

export class ChangedRegionGrid {
  private readonly columns: number;
  private readonly rows: number;
  private readonly counts: Uint32Array;
  private readonly left: Uint32Array;
  private readonly right: Uint32Array;
  private readonly top: Uint32Array;
  private readonly bottom: Uint32Array;

  constructor(
    width: number,
    height: number,
    private readonly cellPixels: number,
  ) {
    this.columns = Math.ceil(width / cellPixels);
    this.rows = Math.ceil(height / cellPixels);
    const cells = this.columns * this.rows;
    this.counts = new Uint32Array(cells);
    this.left = new Uint32Array(cells);
    this.right = new Uint32Array(cells);
    this.top = new Uint32Array(cells);
    this.bottom = new Uint32Array(cells);
  }

  static bytesFor(width: number, height: number, cellPixels: number): bigint {
    return (
      BigInt(Math.ceil(width / cellPixels)) *
      BigInt(Math.ceil(height / cellPixels)) *
      BigInt(CHANGED_REGION_CELL_BYTES)
    );
  }

  record(x: number, y: number): void {
    const cell =
      Math.floor(y / this.cellPixels) * this.columns +
      Math.floor(x / this.cellPixels);
    if (this.counts[cell] === 0) {
      this.left[cell] = x;
      this.right[cell] = x;
      this.top[cell] = y;
      this.bottom[cell] = y;
    } else {
      if (x < this.left[cell]!) this.left[cell] = x;
      if (x > this.right[cell]!) this.right[cell] = x;
      this.bottom[cell] = y;
    }
    this.counts[cell]! += 1;
  }

  regions(limit: number): WebScreenshotChangedRegions {
    const { columns, rows, counts } = this;
    const seen = new Uint8Array(counts.length);
    const stack = new Int32Array(counts.length);
    const kept = new RegionHeap(limit);
    let total = 0;
    for (let start = 0; start < counts.length; start += 1) {
      if (counts[start] === 0 || seen[start] === 1) continue;
      let left = Number.MAX_SAFE_INTEGER;
      let top = Number.MAX_SAFE_INTEGER;
      let right = 0;
      let bottom = 0;
      let changed = 0;
      let depth = 0;
      stack[depth++] = start;
      seen[start] = 1;
      while (depth > 0) {
        const cell = stack[--depth]!;
        changed += counts[cell]!;
        left = Math.min(left, this.left[cell]!);
        right = Math.max(right, this.right[cell]!);
        top = Math.min(top, this.top[cell]!);
        bottom = Math.max(bottom, this.bottom[cell]!);
        const row = Math.floor(cell / columns);
        const column = cell - row * columns;
        for (let dy = -1; dy <= 1; dy += 1) {
          const nextRow = row + dy;
          if (nextRow < 0 || nextRow >= rows) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const nextColumn = column + dx;
            if (nextColumn < 0 || nextColumn >= columns) continue;
            const next = nextRow * columns + nextColumn;
            if (counts[next] === 0 || seen[next] === 1) continue;
            seen[next] = 1;
            stack[depth++] = next;
          }
        }
      }
      total += 1;
      kept.offer({
        x: left,
        y: top,
        width: right - left + 1,
        height: bottom - top + 1,
        changed_pixels: changed,
      });
    }
    const items = kept.sorted();
    return {
      cell_pixels: this.cellPixels,
      total,
      omitted: total - items.length,
      items,
    };
  }
}

type Region = WebScreenshotChangedRegions["items"][number];

const regionOrder = (a: Region, b: Region): number =>
  b.width * b.height - a.width * a.height || a.y - b.y || a.x - b.x;

class RegionHeap {
  private readonly items: Region[] = [];

  constructor(private readonly limit: number) {}

  offer(region: Region): void {
    const { items } = this;
    if (items.length < this.limit) {
      items.push(region);
      let at = items.length - 1;
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (regionOrder(items[parent]!, items[at]!) >= 0) break;
        [items[parent], items[at]] = [items[at]!, items[parent]!];
        at = parent;
      }
      return;
    }
    if (regionOrder(region, items[0]!) >= 0) return;
    items[0] = region;
    let at = 0;
    for (;;) {
      const left = 2 * at + 1;
      const right = left + 1;
      let worst = at;
      if (left < items.length && regionOrder(items[left]!, items[worst]!) > 0)
        worst = left;
      if (right < items.length && regionOrder(items[right]!, items[worst]!) > 0)
        worst = right;
      if (worst === at) return;
      [items[worst], items[at]] = [items[at]!, items[worst]!];
      at = worst;
    }
  }

  sorted(): Region[] {
    return [...this.items].sort(regionOrder);
  }
}

export class DiffImageWriter {
  private readonly raw: Buffer;

  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {
    this.raw = Buffer.alloc(diffImageRawBytes(width, height));
  }

  pixel(x: number, y: number, changed: boolean, after: Buffer, offset: number) {
    const at = y * (1 + this.width * 3) + 1 + x * 3;
    if (changed) {
      this.raw[at] = 255;
      return;
    }
    const luminance =
      (54 * after[offset]! +
        183 * after[offset + 1]! +
        19 * after[offset + 2]!) >>
      8;
    const grey = 191 + (luminance >> 2);
    this.raw[at] = grey;
    this.raw[at + 1] = grey;
    this.raw[at + 2] = grey;
  }

  encode(): Buffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(this.raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.byteLength, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0);
  return Buffer.concat([head, data, tail]);
};
