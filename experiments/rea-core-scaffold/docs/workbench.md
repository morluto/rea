# REA Workbench

REA Workbench is a local browser interface for the REA Core reference scaffold. It binds only to `127.0.0.1`, creates an unguessable per-launch URL prefix, and requires that token-bearing prefix for pages and API calls. It does not create a public listener or make the scaffold equivalent to upstream REA.

## Start

From the project root in PowerShell:

```powershell
npm run workbench
```

Or double-click `start-workbench.cmd`. The server chooses an available port, prints the local URL and session token, and asks Windows to open the default browser. Keep the server process running while using the UI. Stop it with Ctrl+C.

## Analyze

Enter an absolute local directory, file path, or HTTP(S) URL. Select the lawful basis that applies to your target. The workbench blocks analysis without a supported basis and passes it to the shared CLI provider. The current mappings are static web inspection for URLs, JavaScript/Electron analysis for directories and ASAR files, and magic-byte artifact inspection for other files.

The report shows the Evidence summary, provider coverage, limitations, unknowns, and paged collections that the provider returned. Select a row for its full JSON. Search applies to the selected collection. Export downloads a one-record Evidence bundle; the prompt button copies a short evidence-aware explanation request.

Runs are saved below `.workbench/` as JSON so they can be reopened from Recent Runs. These records can include local target paths and source-derived content; inspect them before sharing. Responses are capped at 8 MiB, request bodies at 16 KiB, individual runs at 120 seconds, and simultaneous active analyses at two.

## Security and scope

The server uses argument-array child-process execution with no shell, loopback binding, a random URL token, origin checks, bounded input/output, a timeout, and a cancel route. The token appears in the startup URL and is intended for the local browser session. The server is a development convenience, not a hardened multi-user service. Do not forward the port or expose it through a tunnel.

Analysis is read-only, but submitting a URL performs an HTTP request from the local machine. Only enter web targets you are authorized to inspect. Static and regex-based providers can miss runtime behavior; review each Evidence record's limitations and coverage.
