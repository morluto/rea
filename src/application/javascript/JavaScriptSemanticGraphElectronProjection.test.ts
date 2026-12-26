import { completeSteps } from "../../../tests/support/completeSteps.js";
import { expect, it } from "vitest";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { analyzeJavaScriptSemantics } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { semanticFile } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import {
  createJavaScriptSemanticGraphProjection,
  projectJavaScriptSemanticFileSteps,
} from "./JavaScriptSemanticGraphBuilder.js";

const source = `${Array.from({ length: 40 }, (_, i) => `function library${String(i)}(){return ${String(i)}}`).join("\n")}
  const e=require("electron");
  function register(channel,callback){e.ipcMain.addListener(channel,event=>allowed(event)&&callback(event))}
  register("test:copy",event=>event.sender.copy());`;
const file = semanticFile("main.js", source, "a".repeat(64), "b".repeat(64));
const facts = analyzeJavaScriptStaticSource(source);
const ir = analyzeJavaScriptSemantics(source);
it("retains Electron boundary evidence until the node budget cuts the path", () => {
  for (const budget of [3, 20]) {
    const projection = createJavaScriptSemanticGraphProjection({
      totalNodes: budget,
      fileNodes: budget,
    });
    const steps = projectJavaScriptSemanticFileSteps(
      file,
      ir,
      projection.remainingFileCapacity(),
      facts.electron.call_paths,
    );
    projection.adoptFileProjection(completeSteps(steps));
    const graph = projection.finish(file.container_sha256, {
      graph_id: `jag_${"c".repeat(64)}`,
      nodes: [],
    });

    expect(graph.nodes).toHaveLength(budget);
    expect(graph.coverage).toMatchObject({
      status: "partial",
      truncated: true,
    });
    const terminal = graph.nodes.find(
      ({ label }) => label === "ipc-event.sender.copy",
    );
    if (budget === 3) {
      expect(
        graph.nodes.filter((node) => node.properties.entry === "test:copy"),
      ).toHaveLength(2);
      expect(terminal).toBeUndefined();
      continue;
    }
    if (terminal === undefined)
      throw new Error("Expected the Electron terminal");
    expect(graph.relations).toContainEqual(
      expect.objectContaining({
        target_node_id: terminal.node_id,
        resolution: "candidate",
      }),
    );
    expect(terminal.properties).toMatchObject({
      entry: "test:copy",
      loader_authority: "candidate",
      conditions: [expect.objectContaining({ expression: "allowed(event)" })],
    });
  }
});
