import { AnalysisProtocolError } from "../domain/analysisErrorCore.js";
import {
  binaryNinjaPageSchema,
  type BinaryNinjaDocument,
  type BinaryNinjaPage,
} from "./BinaryNinjaProtocolValues.js";

type ReadPage = (offset: number, limit: number) => Promise<BinaryNinjaDocument>;
const PAGE_SIZE = 1000;

const pageAt = (
  tool: string,
  document: BinaryNinjaDocument,
  offset: number,
  limit: number,
  total?: number,
): BinaryNinjaPage => {
  const page = binaryNinjaPageSchema.parse(document.metadata);
  if (page.offset !== offset)
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} answered offset ${String(page.offset)} for a request at ${String(offset)}.`,
    );
  if (total !== undefined && page.total !== total)
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} changed its total while paging; retry after analysis settles.`,
    );
  if (page.count > limit)
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} exceeded the requested page size.`,
    );
  if (page.nextOffset !== null && page.nextOffset <= offset)
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} pagination did not advance.`,
    );
  return page;
};

export const drainBinaryNinjaPages = async (
  tool: string,
  read: ReadPage,
  consume: (
    document: BinaryNinjaDocument,
    page: BinaryNinjaPage,
  ) => void | Promise<void>,
): Promise<void> => {
  let offset = 0;
  let total: number | undefined;
  for (;;) {
    const document = await read(offset, PAGE_SIZE);
    const page = pageAt(tool, document, offset, PAGE_SIZE, total);
    total = page.total;
    await consume(document, page);
    if (page.nextOffset === null) return;
    offset = page.nextOffset;
  }
};

export const readBinaryNinjaCode = async (
  tool: string,
  read: ReadPage,
  render: (document: BinaryNinjaDocument) => string[],
): Promise<string[]> => {
  const lines: string[] = [];
  await drainBinaryNinjaPages(tool, read, async (document, page) => {
    const rendered = render(document);
    const missing = page.count - rendered.length;
    if (missing === 0) {
      lines.push(...rendered);
      return;
    }
    const mismatch = new AnalysisProtocolError(
      `Binary Ninja ${tool} rendered ${String(rendered.length)} lines for a page count of ${String(page.count)}.`,
    );
    if (missing < 0) throw mismatch;

    const window = async (offset: number, count: number) => {
      const sample = await read(offset, count);
      if (pageAt(tool, sample, offset, count, page.total).count !== count)
        throw mismatch;
      const rows = render(sample);
      if (rows.length > count) throw mismatch;
      return rows;
    };
    if (rendered.length === 0) {
      const anchor = lines.findLastIndex((line) => line !== "");
      const distance = lines.length - anchor;
      const count = distance + page.count;
      if (anchor < 0 || page.nextOffset !== null || count > PAGE_SIZE)
        throw mismatch;
      const overlap = await window(page.offset - distance, count);
      if (overlap.length !== 1 || overlap[0] !== lines[anchor]) throw mismatch;
      lines.length = anchor + 1;
      return;
    }

    const confirmedBlankRows = async (side: "start" | "end") => {
      let empty = 0;
      let upper = missing + 1;
      let adjacent: string[] | undefined;
      while (empty < upper) {
        const count = Math.ceil((empty + upper) / 2);
        const offset =
          side === "start" ? page.offset : page.offset + page.count - count;
        const rows = await window(offset, count);
        if (rows.length === 0) empty = count;
        else {
          upper = count - 1;
          adjacent = rows;
        }
      }
      const boundary = side === "start" ? rendered[0] : rendered.at(-1);
      if (adjacent?.length !== 1 || adjacent[0] !== boundary) throw mismatch;
      return empty;
    };
    const leading = await confirmedBlankRows("start");
    const trailing = await confirmedBlankRows("end");
    if (leading + trailing !== missing) throw mismatch;
    if (page.offset !== 0) {
      for (let i = 0; i < leading; i++) lines.push("");
    }
    lines.push(...rendered);
    if (page.nextOffset !== null) {
      for (let i = 0; i < trailing; i++) lines.push("");
    }
  });
  return lines;
};
