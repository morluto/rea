export const clientSystemEnvironment =
  process.env.SystemRoot === undefined
    ? {}
    : { SystemRoot: process.env.SystemRoot };
