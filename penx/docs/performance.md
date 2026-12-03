# PenX 1.0 Performance Benchmarks

- Measured: `2026-12-03T18:02:05+00:00` · Platform: `Windows-11-10.0.26300-SP0` · Python `3.14.7`
- Scope disclosure: Measured directly on **Windows**. macOS and Linux runtime timings have **not** been measured in this environment and are explicitly unverified.

| Nodes | File Size | Load | Validate | Full Layout | Incremental 1-Node Layout | Partial Render (1440×900) | Full Render | Peak Traced Mem |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 245.5 KB | 19.7 ms | 66.9 ms | 5767.4 ms | 20.6 ms | 51.7 ms (culled 158 roots) | 195.7 ms | 73.8 MB |
| 10,000 | 2.41 MB | 207.2 ms | 700.5 ms | 2609.3 ms | 194.0 ms | 172.5 ms (culled 1,958 roots) | 2037.2 ms | 61.6 MB |
| 50,000 | 12.09 MB | 1193.4 ms | 3584.4 ms | 13365.4 ms | 942.5 ms | 910.3 ms (culled 9,958 roots) | 10488.6 ms | 308.9 MB |
