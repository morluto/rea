import { TEXT_FORMAT_PROBE_BYTES } from "../../src/domain/textFormatProbe.js";

type TextFormat = "maven-pom" | "openapi-json";

export interface TextFormatCase {
  readonly name: string;
  readonly file: string;
  readonly bytes: Buffer;
}

const pom = (namespace: string, modelVersion = "4.0.0"): string =>
  `<project xmlns="${namespace}"><modelVersion>${modelVersion}</modelVersion><groupId>a</groupId><artifactId>b</artifactId><version>1</version></project>`;

const POM = pom("http://maven.apache.org/POM/4.0.0");

const openApi = (version: string): string =>
  JSON.stringify({
    openapi: version,
    info: { title: "t", version: "1" },
    paths: { "/a": { get: { responses: { 200: { description: "ok" } } } } },
  });

const openApiAfter = (info: object): string =>
  JSON.stringify({ info, openapi: "3.1.0", paths: {} });

const row = (name: string, file: string, text: string | Buffer) => ({
  name,
  file,
  bytes: typeof text === "string" ? Buffer.from(text) : text,
});

const spaces = (count: number): string => " ".repeat(count);

export const READABLE_TEXT_FORMATS: readonly (TextFormatCase & {
  readonly format: TextFormat;
})[] = [
  ...[
    row("a minimal POM", "pom.xml", POM),
    row("a POM without its usual name", "metadata.data", POM),
    row(
      "a POM after a BOM, declaration and comment",
      "pom.xml",
      `\u{FEFF}<?xml version="1.0" encoding="UTF-8"?>\n<!-- Licensed é -->\n${POM}`,
    ),
    row(
      "a UTF-16 POM",
      "pom.xml",
      Buffer.from(`\u{FEFF}<?xml version="1.0"?>${POM}`, "utf16le"),
    ),
    row(
      "an ISO-8859-1 POM",
      "pom.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="ISO-8859-1"?><!-- é -->${POM}`,
        "latin1",
      ),
    ),
    row(
      "a 4.1.0 POM",
      "pom.xml",
      pom("http://maven.apache.org/POM/4.1.0", "4.1.0"),
    ),
    row(
      "an unqualified POM",
      "pom.xml",
      "<project><name>n</name><artifactId>b</artifactId></project>",
    ),
    row(
      "a POM whose probe window ends inside a character",
      "pom.xml",
      `${POM.replace("</project>", "<!--")}${"é".repeat(TEXT_FORMAT_PROBE_BYTES)}x--></project>`,
    ),
  ].map((entry) => ({ ...entry, format: "maven-pom" as const })),
  ...[
    row("OpenAPI 3.0 JSON", "openapi.json", openApi("3.0.0")),
    row("OpenAPI 3.1 JSON", "contract.data", openApi("3.1.0")),
    row(
      "OpenAPI JSON with an earlier member",
      "openapi.json",
      openApiAfter({ title: "t", version: "1", "x-list": [1, { a: null }] }),
    ),
    row(
      "OpenAPI JSON with an escaped member name",
      "openapi.json",
      openApi("3.0.0").replace('"openapi"', '"\\u006fpenapi"'),
    ),
  ].map((entry) => ({ ...entry, format: "openapi-json" as const })),
];

export const REFUSED_TEXT_FORMATS: readonly TextFormatCase[] = [
  row("a Maven settings file", "settings.xml", "<settings><a/></settings>"),
  row("a POM only inside a comment", "a.xml", `<!-- ${POM} --><root/>`),
  row("a POM below another root", "a.xml", `<root>${POM}</root>`),
  row(
    "an unqualified project without Maven elements",
    "build.xml",
    "<project><target><artifactId>b</artifactId></target></project>",
  ),
  row("a POM with a DOCTYPE", "pom.xml", `<!DOCTYPE project>${POM}`),
  row("a POM cut inside its root tag", "pom.xml", POM.slice(0, 40)),
  row(
    "a POM root beyond the probe window",
    "pom.xml",
    `<!--${spaces(TEXT_FORMAT_PROBE_BYTES)}-->${POM}`,
  ),
  row("arbitrary JSON", "a.json", '{"name":"a","version":"3.0.0"}'),
  row("nested openapi", "a.json", '{"a":{"openapi":"3.0.0"}}'),
  row("openapi in an array", "a.json", '[{"openapi":"3.0.0"}]'),
  row("openapi in a string", "a.json", '{"a":"{\\"openapi\\":\\"3.0.0\\"}"}'),
  row("a non-string openapi", "a.json", '{"openapi":["3.0.0"]}'),
  row("Swagger 2.0", "swagger.json", '{"swagger":"2.0","paths":{}}'),
  row("an unsupported OpenAPI version", "a.json", openApi("4.0.0")),
  row("OpenAPI JSON after a BOM", "a.json", `\u{FEFF}${openApi("3.0.0")}`),
  row("OpenAPI JSON cut inside its version", "a.json", '{"openapi":"3.0'),
  row(
    "OpenAPI JSON with its version beyond the probe window",
    "openapi.json",
    openApiAfter({ title: spaces(TEXT_FORMAT_PROBE_BYTES), version: "1" }),
  ),
  row("deeply nested JSON", "a.json", `{"a":${"[".repeat(5000)}`),
];
