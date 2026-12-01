"""Regenerate penx/tools/mcp-tools.json from Pen's recorded MCP `tools/list` answers.

    python tools/extract_mcp_tools.py RESULTS_DIR

RESULTS_DIR holds `live/default-tools-list.json` (Pen's MCP server with default flags) and
`live/integrated-tools-list.json` (`--enable_start_task --enable_open_canvas --enable_spawn_agents
--disable_save_tool`). Each tool penx serves is copied verbatim; a tool in both lists must be identical.
"""
import hashlib
import json
import sys
from pathlib import Path

SERVED = ("browser", "execute", "get_app_state", "get_style", "open_canvas", "read_skill", "save", "start_task")
OUT = Path(__file__).resolve().parent.parent / "penx" / "tools" / "mcp-tools.json"


def main(results: str) -> None:
    root = Path(results)
    sources, tools = {}, {}
    for name in ("default-tools-list.json", "integrated-tools-list.json"):
        raw = (root / "live" / name).read_bytes()
        sources[f"results/live/{name}"] = hashlib.sha256(raw).hexdigest()
        for t in json.loads(raw)["result"]["tools"]:
            if t["name"] not in SERVED:
                continue
            if t["name"] in tools and tools[t["name"]] != t:
                raise SystemExit(f"{t['name']} differs between the two lists")
            tools[t["name"]] = t
    missing = [n for n in SERVED if n not in tools]
    if missing:
        raise SystemExit(f"not in Pen's lists: {missing}")
    data = {"source": {"files": sources, "note": "Pen 2.0.0 MCP tools/list, copied verbatim for the tools penx serves; "
                                                  "Pen lists tools by name"},
            "tools": [tools[n] for n in sorted(tools)]}
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(OUT, [t["name"] for t in data["tools"]])


if __name__ == "__main__":
    main(sys.argv[1])
