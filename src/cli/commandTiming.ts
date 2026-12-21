export const startCommandTiming = (enabled: boolean) => {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  return {
    duration: () => `${elapsed()}ms`,
    finish() {
      if (enabled)
        process.stderr.write(
          `${JSON.stringify({ rea_timings: { version: 1, command_ms: elapsed() } })}\n`,
        );
    },
  };
};
