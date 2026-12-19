import { javaScriptRuntime } from "../../domain/runtimeVersion.js";

export const NODE_CAPTURE_HEAP_ENFORCED =
  javaScriptRuntime(process.versions).id === "node";
