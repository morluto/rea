# Supported targets and known gaps

This guide describes the code in this repository today. It is not a catalog of all upstream REA capabilities.

| Target or workflow | Current support | Main limits |
| --- | --- | --- |
| JavaScript/Electron app directory | Static inventory and regex-based import, IPC, bridge, and security-setting scan | `.ts`/`.tsx` are not scanned; this is not an AST, execution trace, or decompiler. |
| Electron ASAR | Reads files described by the archive header and scans supported JavaScript extensions | Unpacked files and links are skipped; malformed or unusual archives may be incomplete. |
| Website | Static HTML, form/script/link extraction and literal endpoint patterns from inline and same-origin scripts | No browser, JavaScript execution, authenticated session, DOM capture, network recording, or dynamic URL resolution. |
| Native and binary files | Format hints, whole-file SHA-256, and bounded ASCII string sample | No disassembly or decompilation. A recognized magic value is not structural validation. |
| Feature trace | Text-match ranking over scanned JavaScript files, with imports and Electron boundaries | Heuristic triage only; comments/minified text can match, aliases can be missed, and results are capped. |
| Compare | File/module hash comparison for JavaScript analyses and artifact inspections | Equality requires complete coverage and only means equality within the observed byte inventory. |
| Evidence view and bundle | Summary, collection paging, retained session records, and create-only export | Evidence can contain paths and source-derived strings; review it before sharing. |

Not implemented here: .NET or Android analyzers, firmware workflows, native decompiler adapters (Ghidra/IDA/Hopper), runtime instrumentation, browser automation, network capture, source-map resolution, and automated clean-room code generation. These require their own providers, behavioral contracts, evidence models, and verification work before they can be claimed as supported.

## Evidence vocabulary

- **Observed:** read directly from the target or a provider response.
- **Derived:** computed from observations, such as a hash or package summary.
- **Inferred:** heuristic interpretation; this scaffold keeps feature ranking explicitly heuristic.
- **Unknown:** a fact the provider could not establish.

Coverage is `complete`, `partial`, `page`, or `unknown`. `complete` means complete for the provider's stated scope; it does not mean the application has been fully reverse engineered.
