export const UNPARSED_LINE_SAMPLE_LIMIT = 10;

export interface AdbUnparsedLines {
  readonly sample: readonly string[];
  readonly total: number;
}

export const collectUnparsedLines = (): {
  add: (line: string) => void;
  facts: () => AdbUnparsedLines;
} => {
  const sample: string[] = [];
  let total = 0;
  return {
    add: (line) => {
      total += 1;
      if (sample.length < UNPARSED_LINE_SAMPLE_LIMIT) sample.push(line);
    },
    facts: () => ({ sample, total }),
  };
};
