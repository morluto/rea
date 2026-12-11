import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const server = createServer(async (req, res) => {
  if (req.url === "/api/items") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify([{ id: 1, name: "Sample item" }]));
    return;
  }
  const relative = req.url === "/" ? "index.html" : req.url.slice(1);
  if (relative.includes("..") || relative.includes("\\")) {
    res.writeHead(400).end("Bad path");
    return;
  }
  try {
    const body = await readFile(path.join(root, relative));
    const type = relative.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
    res.writeHead(200, { "content-type": type });
    res.end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

server.listen(4179, "127.0.0.1", () => console.log("REA sample website: http://127.0.0.1:4179"));
