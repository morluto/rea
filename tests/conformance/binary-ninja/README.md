# Binary Ninja headless Python API probe

Run the stand-in checks without a Binary Ninja license from the repository
root with `python3 -B -m unittest bridge/binaryninja/test_headless_api_probe.py`.
The Python producer suite also discovers these tests.

This manual test checks a user-provided licensed installation without starting
the GUI or executing the fixture. The Python library requires a license that
supports headless use. The vendor's standalone MCP server has a separate
availability matrix. In particular, the vendor documents headless Python on
Windows, while its native Windows packages omit the standalone MCP server.
See the [batch guide](https://docs.binary.ninja/dev/batch.html) and
[MCP server guide](https://docs.binary.ninja/guide/mcp.html).

Build the C fixture with symbols and inlining disabled. For example, on
macOS or Linux, from the repository root:

```sh
mkdir -p build/conformance
clang -O0 -g -fno-inline tests/conformance/c/fixture.c -o build/conformance/binary-ninja-probe
/path/to/python -I -B tests/conformance/binary-ninja/probe_headless_api.py \
  --api-dir "/path/to/Binary Ninja/python" \
  --target build/conformance/binary-ninja-probe --view Mach-O
```

Use the matching host Python interpreter and the directory containing the
vendor's `binaryninja` Python package. In the macOS app bundle, that directory
is `Contents/Resources/python`. Pass `--view ELF` on Linux or `--view PE`
for a symbol-bearing fixture built with Clang on Windows.

The probe compares the Raw view digest with the source file before analysis,
checks known fixture functions and a string, closes the view, and hashes the
file again. A successful JSON record identifies the engine and target used.
The API's product type may be generic or unknown. Record the actual license
edition separately when reporting results.
An import alone cannot establish licensed headless analysis. Probe results
cover the vendor Python API. REA CLI/MCP Evidence, cancellation, and
process cleanup require verification through the REA provider.
