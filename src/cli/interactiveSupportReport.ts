import { cancel, confirm, intro, isCancel, outro } from "@clack/prompts";

const promptStreams = {
  input: process.stdin,
  output: process.stderr,
  withGuide: true,
} as const;

const writeLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** Confirm before running explicitly requested provider readiness probes. */
export const confirmSupportReportProviderProbes = async (
  providers: readonly string[],
  accessible: boolean,
  signal?: AbortSignal,
): Promise<boolean> => {
  intro("REA support report", promptStreams);
  writeLine("│  Requested provider readiness probes:");
  for (const provider of providers) writeLine(`│  - ${provider}`);
  writeLine(
    "│  These read-only probes may invoke configured provider binaries or read provider configuration without opening any analysis target.",
  );
  const approved = await confirm({
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
    message:
      providers.length === 1
        ? `Run the ${providers[0]} readiness probe?`
        : `Run these ${String(providers.length)} provider readiness probes?`,
    initialValue: false,
    active: "Yes, probe",
    inactive: "No, cancel",
    vertical: accessible,
  });
  if (isCancel(approved) || !approved) {
    cancel("Support report cancelled. No provider probes ran.", promptStreams);
    return false;
  }
  return true;
};

/** Show the exact redacted JSON payload on stderr before writing a file. */
export const renderSupportReportPreview = (
  serializedJson: string,
  outputPath?: string,
): void => {
  intro("REA support report preview", promptStreams);
  if (outputPath !== undefined) writeLine(`│  Destination: ${outputPath}`);
  writeLine("│");
  for (const line of serializedJson.trimEnd().split("\n"))
    writeLine(`│  ${line}`);
  writeLine("│");
  writeLine(
    "│  Review the preview carefully before sharing; pattern redaction is best-effort.",
  );
};

/** Preview the redacted support report and confirm before writing to disk. */
export const confirmSupportReportWrite = async (
  outputPath: string,
  serializedJson: string,
  accessible: boolean,
  signal?: AbortSignal,
): Promise<boolean> => {
  renderSupportReportPreview(serializedJson, outputPath);
  const approved = await confirm({
    ...promptStreams,
    ...(signal === undefined ? {} : { signal }),
    message: `Write this redacted JSON support report to ${outputPath}?`,
    initialValue: false,
    active: "Yes, write file",
    inactive: "No, cancel",
    vertical: accessible,
  });
  if (isCancel(approved) || !approved) {
    cancel("Support report was not written.", promptStreams);
    return false;
  }
  outro(`Writing redacted support report to ${outputPath}.`, promptStreams);
  return true;
};
