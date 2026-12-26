const OPENAPI_VERSION = /^3\.([012])\.(?:0|[1-9][0-9]*)$/u;

export const matchOpenApiVersion = (version: string): RegExpExecArray | null =>
  OPENAPI_VERSION.exec(version);
