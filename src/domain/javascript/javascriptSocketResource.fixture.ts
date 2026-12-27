import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

export const socketResourceOperations = (body: string, parameters = "p") =>
  analyzeJavaScriptSemantics(
    `import net from "node:net";\nimport tls from "node:tls";\nfunction g(${parameters}) { ${body}; }`,
  ).resourceOperations.map(({ kind, method }) => ({ kind, method }));
