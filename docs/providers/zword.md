# Zword in REA

This fork uses the local [Zword 0.2.4 CLI](https://github.com/sai2fast/zword) directly. Build the fork with the Node version in `.nvmrc`, then start its MCP server from the repository root.

```sh
npm ci
npm run build
export REA_ZWORD_COMMAND="$(command -v zword)"
export REA_ANALYSIS_PROVIDER=zword
node scripts/rea.mjs --mcp
```

Use the absolute path of the trusted `zword` executable. A separate Zword MCP server is unnecessary. If you prefer choosing per file, set only `REA_ZWORD_COMMAND` and pass `provider_id: "zword"` to `open_binary`. REA asks for a choice when multiple providers qualify in auto mode. Existing configurations without either setting keep their current provider behavior.

Open an x86-64 or ARM64 ELF, native PE or thin Mach-O image. Use `list_documents`, `list_procedures`, `procedure_address` and `procedure_pseudo_code`. Supply a unique name or hexadecimal start address as `procedure`. Prefer an address when names repeat. Results identify Zword and its build. Function discovery can be partial, and pseudocode is an inference. To use other operations, close the session and reopen the input with another configured provider such as Ghidra.

REA imports the file into a private temporary store on first analysis, checks the SHA-256 against the opened target, and uses the captured bytes for subsequent operations. It removes the store on close. Shared annotations and external debug information are disabled. Each process has a 30-second timeout and an 8 MiB output limit per stream. REA checks the executable’s file identity before and after commands. Reopen the target after updating Zword. A retry resumes discovery from the last validated page in the same session. The inventory and each assembled pseudocode result have separate 8 MiB limits. Complete pseudocode with partial analysis carries a coverage warning. Each operation has a two-minute deadline and the discovery sweep admits up to 65,536 candidates. The provider rejects inconsistent pages, incomplete pseudocode and unsupported builds.

For a local smoke test after building, compile a small C program and run the verifier with the absolute path of its executable and the function name as shown in its symbol table.

```sh
node scripts/verify-real-zword.mjs /absolute/path/to/sample main
```
