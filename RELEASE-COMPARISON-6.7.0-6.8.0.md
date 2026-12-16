# REA 版本对比报告：6.7.0 → 6.8.0

- 仓库：`rea`（origin = `https://github.com/2002ZeroBean/rea`，默认分支 `main`）
- 本地 HEAD：`2885347cd`（2026-11-11），与 `origin/main` 完全一致（`git rev-list --left-right --count main...origin/main` = `0 0`）
- 分析方法：只读 Git / 文件检查，未构建、未运行测试、未修改工作区内容

---

## 1. 版本基线与证据

### 1.1 远端没有任何版本标签

| 检查 | 结果 |
| --- | --- |
| `git ls-remote --tags origin` | 空输出（0 个 tag） |
| `git tag`（补全历史后） | 0 |
| `git ls-remote --heads origin` | 仅 `refs/heads/main`、`refs/heads/trae/agent-f98137325384e1b0`（同一 commit） |

因此**无法用 tag 定位版本**。版本边界改由 release-please 的发布提交、`CHANGELOG.md` 小节与版本清单确定（三者一致）：

- `release-please-config.json`、`.release-please-manifest.json`（内容 `{".": "6.8.0"}`）
- `package.json` → `"version": "6.8.0"`
- `CHANGELOG.md` 顶部小节 `## [6.8.0] … (2026-10-25)`

### 1.2 采用的两个对比基线

| 角色 | 版本 | 基线提交 | 提交时间 | 证据 |
| --- | --- | --- | --- | --- |
| 最新版本 | **6.8.0** | `160d821ac9a0310afcb8d1fc427862dd6508add5` | 2026-10-25 16:35 +0800 | 提交标题 `chore(main): release rea-agents 6.8.0 (#5004)`；[CHANGELOG.md](CHANGELOG.md) 第 3 行 |
| 紧邻上一版本 | **6.7.0** | `27dc42d10249f0410904a75c0997842eb03b931c` | 2026-10-18 15:40 +0800 | 提交标题 `chore(release/6.7.0): release rea-agents 6.7.0 (#4983)`；[CHANGELOG.md](CHANGELOG.md) 第 105 行 |

对比区间：`27dc42d10..160d821ac`（两个提交均为 `main` 祖先，线性可达）。

补充事实：

- 6.7.0 是最小补丁版本：CHANGELOG 明确 6.7.0 只包含 1 个修复，并把 6.6.0 的变更与迁移说明作为主体（[CHANGELOG.md](CHANGELOG.md) 第 105–119 行）。6.6.0 曾打 tag 但未发布到 npm。
- `main` 在 6.8.0 发布提交之后仍有 **1510 个未发布提交**（`160d821ac..HEAD`），而 `package.json` 仍为 6.8.0 → 仓库内不存在 6.9.0 及更新的发布。详见第 11 节。

### 1.3 外部交叉核对（非本仓库证据，仅作提示）

- `git ls-remote --tags https://github.com/morluto/rea.git`（CHANGELOG 中引用的上游）可列出 `rea-agents-6.7.0`、`rea-agents-6.8.0`、`rea-agents-6.9.0`、`rea-agents-7.0.0`、`rea-agents-7.1.0`。
- npm 注册表 `rea-agents` 的 `dist-tags.latest` 为 `7.1.0`。
- 这些上游 tag 指向的提交**不在本仓库对象库中**（`git cat-file -t` 均返回 missing），因此本次无法、也未对其做差异分析。若“最新版本”需要按上游口径计算，请另行确认对比基线。

---

## 2. 提交记录概览

| 指标 | 数值 | 证据 |
| --- | --- | --- |
| 提交数 | 1741（CHANGELOG 记 1740 commits / 497 merged PRs） | `git rev-list --count 27dc42d10..160d821ac`；[CHANGELOG.md](CHANGELOG.md) 第 103 行 |
| Merge 提交 | 31（其余以 squash 落地） | `git log --merges --oneline …` |
| 唯一 PR 编号引用 | 481 | 提交标题 `#NNNN` 去重 |
| 跨度 | 7 天（2026-10-18 → 2026-10-25），周更节奏 | 两个发布提交时间 |

提交类型分布（按 Conventional Commit 前缀）：

| 类型 | 数量 | 类型 | 数量 |
| --- | --- | --- | --- |
| fix | 1126 | docs | 66 |
| test | 196 | perf | 41 |
| refactor | 182 | chore | 12 |
| feat | 82 | ci / merge / style / revert | 6 / 6 / 4 / 1 |

热点 scope（前 14）：`javascript` 139、`native` 102、`browser` 89、`cli` 70、`process` 60、`artifacts` 58、`apple` 56、`managed` 54、`environment` 51、`setup` 48、`mcp` 43、`ghidra` 39、`evidence` 31、`ci` 25。

解读：这是一次以**正确性与边界事实保真**为主（fix 占 65%）、叠加**新格式/新工作流能力**（feat 82 项，聚合到 25 条 CHANGELOG 变更条目）的大版本；测试与重构提交合计 378，说明覆盖面与结构调整同步推进。

---

## 3. 改动文件与涉及模块

总规模：`4633 files changed, 814023 insertions(+), 67957 deletions(-)`；新增 1974、修改 2611、删除 28、重命名/移动 20。

### 3.1 目录热点（按改动文件数）

| 目录 | 文件数 | 说明 |
| --- | --- | --- |
| `tests/boundary` | 843 | 边界回归（解析器/清单/快照/投影） |
| `src/domain` | 828 | 领域语义与契约 |
| `src/application` | 436 | 共享工作流 |
| `tests/acceptance` | 176 | 验收测试 |
| `src/browser` | 154 | 浏览器 provider |
| `src/native` | 126 | 原生格式与事实 |
| `src/server` | 117 | MCP 适配层 |
| `src/artifacts` | 112 | 归档/包格式 |
| `src/process` | 97 | 进程监管与生命周期 |
| `src/contracts` | 88 | 工具契约 |
| `src/cli` | 68 | CLI 适配层 |
| `docs/specs` | 101 | 规格文档 |

### 3.2 新增模块（`src/` 顶层，均不存在于 6.7.0）

`src/gpu`、`src/il2cpp`、`src/model`、`src/erlang`、`src/python`、`src/compression`、`src/apkSignature`；根级新增 `src/cliConfiguration.ts`、`src/recordedMcpCatalog.ts`、`src/cliBuiltinArguments.ts`。

### 3.3 删除与搬迁（结构性收敛）

| 变化 | 证据 |
| --- | --- |
| `src/server/sessionEvidence.ts` → `src/application/investigation/recordEvidenceSources.ts` | `R055` |
| `src/contracts/evidenceInputContracts.ts` → `src/domain/evidenceReference.ts` | `R062` |
| `src/application/InvestigationProviders.ts` → `src/domain/investigationProviders.ts` | `R069` |
| `src/go/GoMachoImage.ts` → `src/native/metadata/MachoImage.ts` | `R060` |
| `src/domain/reconstructionReadiness*.ts`（7 个文件）→ `tests/conformance/readiness/report/` | `R050`–`R100` |
| `src/evaluation/*`（4 个文件）→ `tests/evaluation/model-evals/` | `R083`–`R093` |
| `src/application/RealHopperAssertions.ts` → `scripts/lib/real-hopper-assertions.mjs` | `R079` |
| 删除：`src/domain/conformancePackage.ts`、`conformanceReplay.ts`、`conformanceTrustGate.ts`、`src/ghidra/GhidraResponseBuffer.ts`、`src/go/GoBinaryContainer.ts`、`src/go/GoElfImage.ts`、`src/go/GoPeImage.ts`、`src/server/registerManagedWorkflowTools/{contract,evidence}.ts`、`src/cliBrowserContext.ts` 等 28 个 | `git diff --name-status` 的 `D` 行 |

方向与 [AGENTS.md](AGENTS.md) 的分层一致：领域/契约下沉到 `src/domain`，仅测试用代码移出 `src/`，脚本断言从运行时代码迁到 `scripts/lib`。

### 3.4 桥接脚本（外部引擎侧）

| 变化 | 文件 |
| --- | --- |
| 新增 | `bridge/ghidra/ReaGhidraPrepareDol.java`（GameCube/Wii DOL 预处理）、`bridge/native/NativeUIValues.swift` |
| 修改 | `bridge/ghidra/ReaGhidraBridge.java`(+161)、`bridge/cutter/rea_bridge.py`(+697)、`bridge/android/ReaJadxBridge.java`(+204)、`bridge/hopper_bridge.py`(+204)、`bridge/process/ProcessRunTokenReader.swift`(+72)、`bridge/pwntools/layout_impl.py`、`bridge/pwndbg/core_context.py` 及其测试（测试文件此前已存在，本次新纳入 `npm run test:python`） |

### 3.5 测试与文档

| 指标 | 6.7.0 | 6.8.0 | 证据 |
| --- | --- | --- | --- |
| `.test.ts` 文件数 | 1024 | 1520（+496） | `git ls-tree -r` 统计 |
| 新增主题文档 | — | 23 个（`docs/gpu-code-objects.md`、`docs/il2cpp-metadata.md`、`docs/erlang-beam.md`、`docs/pe-imports.md`、`docs/agent-environments.md`、`docs/node-sea.md` 等） | `git diff --name-status … -- docs` 过滤 |
| 新增验证记录 | — | 20 个（`docs/verification/*-2026-10-2x.{md,json}`） | 同上 |
| 新增规格文档 | — | 101 个（`docs/specs/**`） | 同上 |
| 新增 README 翻译 | — | `docs/readme/README_ro.md`、`README_ur-Latn.md` | 同上 |
| 发布贡献记录 | — | `docs/releases/6.8.0.contributions.json` | CHANGELOG 第 103 行 |

`README.md` 骨架未变（标题结构 0 差异），正文改动 82 行（能力清单与 provider 说明）。

---

## 4. 新增工具：MCP 22 个、CLI 22 个

工具清单以 `src/contracts/toolEffects.ts` 的 `TOOL_EFFECTS`（每个公开工具必须有 effect 审计条目，缺失即抛错）为权威口径：**207 → 229，新增 22，移除 0**。
CLI 清单以 `src/cliCommandNames.ts` 的 `CLI_COMMANDS` 为权威口径：**153 → 175，新增 22，移除 0**。

| MCP 工具 | CLI 命令 | 能力（证据：契约 description / docs 页） |
| --- | --- | --- |
| `inspect_gpu_code_objects` | `inspect-gpu-code-objects` | 本地 ELF/PE、fatbin、CUBIN、PTX、Clang HIP 包内的 CUDA/HIP code object 静态检查，不做 SASS 反汇编（`src/contracts/gpu/gpuToolContracts.ts`） |
| `inspect_il2cpp_metadata` | `inspect-il2cpp-metadata` | Unity IL2CPP image/type/method 清单，metadata 版本 24/27，成员名与字面量（`docs/il2cpp-metadata.md`） |
| `inspect_erlang_beam` | `inspect-erlang-beam` | BEAM 字节码事实（`docs/erlang-beam.md`） |
| `inspect_python_pyc` | `inspect-python-pyc` | CPython `.pyc`/marshal 事实（`docs/python-pyc.md`） |
| `inspect_devicetree` | `inspect-devicetree` | 扁平化 devicetree 检查（`docs/devicetree.md`） |
| `inspect_kernel_module` | `inspect-kernel-module` | Linux `ET_REL` 内核模块：`.modinfo`、`__versions` CRC（`docs/kernel-modules.md`） |
| `inspect_model_artifact` | `inspect-model-artifact` | GGUF v2/v3、safetensors 声明，不加载模型（`docs/model-artifacts.md`） |
| `inspect_byte_entropy` | `inspect-byte-entropy` | Shannon 字节熵、分块熵、高/低熵连续区间 |
| `inspect_pe_imports` | `inspect-pe-imports` | PE 导入表与 delay-load（`docs/pe-imports.md`） |
| `inspect_pe_certificates` | `inspect-pe-certificates` | Authenticode 证书/签名（`docs/pe-certificates.md`） |
| `inspect_pe_load_config` | `inspect-pe-load-config` | TLS callbacks 与 load configuration（`docs/pe-load-config.md`） |
| `inspect_elf_notes` | `inspect-elf-notes` | ELF notes（`docs/elf-notes.md`） |
| `inspect_native_exports` | `inspect-native-exports` | 无需引擎即可读取导出表 |
| `inspect_apk_signature` | `inspect-apk-signature` | APK 签名声明（`docs/apk-signature.md`） |
| `inspect_apple_ips` | `inspect-apple-ips` | IPS 崩溃报告字段（`docs/apple-ips.md`） |
| `inspect_desktop_application` | `inspect-desktop-application` | 桌面安装目录分诊（`docs/desktop-applications.md`） |
| `match_native_functions` | `match-native-functions` | 两个 retained `list_procedures` 清单按符号、按函数字节匹配（`docs/native-function-matching.md`） |
| `decompile_all` | `decompile-all` | 把全部/筛选函数的伪代码写入可续跑目录，只回传清单（`src/contracts/enhancedToolContracts.ts`） |
| `open_bundle_resources` | —（MCP 会话工具） | 只读打开 app bundle 资源通道（plist/IB/asset catalog/keyed archive），不虚构可执行身份 |
| `inspect_analysis_settings` | —（MCP） | 读取可调运行时限额（admission 大小、deadline、worker heap）与取值来源 |
| `update_analysis_settings` | —（MCP） | 原子设置/重置运行时默认值，仅影响新工作 |
| `export_environment_bundle` | `environment-export` | 由 capture Evidence 写出 agent environment bundle（`src/contracts/environmentToolContracts.ts`） |

仅 CLI 存在的新命令（无同名 MCP 工具，属服务器/构建工作流）：

| CLI 命令 | 说明 |
| --- | --- |
| `environment-build` | 由网络抓包、浏览器场景或提示构建本地 agent 环境 |
| `environment-serve` | 以 MCP 提供环境的派生读取与证据门控写入 |
| `environment-compare` | 将环境与新的应用抓包对比 |

（证据：`src/cli/environmentCommands.ts`；[docs/cli.md](docs/cli.md) 新增小节 “Serve an environment manifest / Build an environment bundle / Export an environment bundle / Compare an environment with its application”）

---

## 5. 既有工具与接口的契约变化

### 5.1 破坏性变更（CHANGELOG 共 21 条）

| 类别 | 变更 | 迁移动作 | 证据 |
| --- | --- | --- | --- |
| 交付形态 | `analyze_function` 默认 `detail: "summary"`，完整体需 `detail: "complete"`；CLI 仍默认 complete，选 summary 时必须 `--evidence_output` | 需要内联完整卷宗的调用方显式传 `complete` | [CHANGELOG.md](CHANGELOG.md) 第 13 行；`src/contracts/analysisDetail.ts`（`analysisDetailSummaryDefaultSchema`） |
| MCP schema | 输入 advertise 默认 compact；`REA_MCP_INPUT_SCHEMA_PROFILE=full` 恢复完整嵌套约束 | 依赖完整 schema 的网关需设环境变量 | 第 23 行；`src/application/SetupClientConfiguration.ts:806-810` |
| CLI 输出 | `--format jsonl` 改为“对象集合行 + `$rea:"jsonl/v1"` / `type:"metadata"` 控制记录”，标量与不支持的报表被拒绝 | 解析侧需单独处理控制记录；整体文档输出改用 `--format json` | 第 15 行；`src/cli/jsonLines.ts`、`jsonLinesOutput.ts` |
| 环境服务 | `environment-serve` 默认服务派生状态（含经证据确认的写入工具）；纯回放需 `--replay-only`；停止摘要改读 `state` | 旧脚本如需无状态回放加 `--replay-only`；读取 `state` 替代 `state_evidence_id` | 第 22 行；`src/application/environment/environmentCompare.ts:105` |
| 运行时 | Node 需 `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1`，Node 23/25 不支持 | 升级 Node 后再安装（安装器不会代升级） | 第 20 行；`package.json#engines` |
| 身份语义 | Interface Builder keyed archive 图身份改用十进制 table UID | 把 authored `objectID` 当属性，更新持久化查找 | 第 16 行 |
| 身份语义 | Mach-O 导入 `name` 可为 null，用 `raw_name` / `name_status` 区分观测表达式与精确符号 | 处理 null 分支 | 第 19 行 |
| 身份语义 | APK locale 旧式数字选择器（`es-r419`）改为 `es-419` / `b+es+419` | 更新选择器 | 第 32 行 |
| 结构语义 | Frida `instrument-with-frida` 直接返回 canonical Evidence，`cleanup_error` 在 `normalized_result` 内 | 改读 `normalized_result.cleanup_error` | 第 17 行 |
| 结构语义 | 浏览器节点 `value` 接受 JSON 数字与布尔（原仅字符串/null） | 消费方不能假设纯文本 | 第 14 行 |
| 结构语义 | WebSocket 帧 opcode 可空；数字 opcode 限定 4-bit 范围 | 保留未知 | 第 27 行 |
| 结构语义 | 浏览器 console/session 时间戳可空 | 排序/比较保留未知 | 第 29 行 |
| 结构语义 | 资源型检查的 Evidence subject 与可执行摘要可空，改用 `resource_root` 与各资源 provenance | 去掉“必须有可执行目标”的假设 | 第 28 行 |
| 结构语义 | XML plist 标量未解析时用 `$plist_type:"unknown"` 包裹（`element`/`literal`/`reason`） | 替换旧的 real/null 未知标记 | 第 33 行 |
| 结构语义 | 重建摘要 `summary.by_evidence_authority` 改按 Evidence authority 键控，原来源计数移到必需字段 `by_source_state` | 重新生成依赖旧投影的 ledger | 第 25 行 |
| 结构语义 | 重建证明：ID 数组不再建立 verified/ready ledger，需实现/修订绑定与单条 claim 结果 | 补齐证明绑定 | 第 18 行 |
| 结构语义 | Swift conformance `type_name`/`protocol_name` 可空；用 `type_binding`/`protocol_binding`；原 Objective-C 专用导入绑定类型改为 `MachoImportBinding` | 更新类型/schema | 第 26 行 |
| 结构语义 | 浏览器历史 hashed storage 仍可读，但两侧需按新表示重录后才能比较 | 重录抓包 | 第 21 行 |
| 结构语义 | 引用源根枚举失败改读 `rootFailure`（不再合成 `.` 失败子节点） | 更新消费逻辑 | 第 30 行 |
| 结构语义 | 文件系统抓包新增 `entry_unavailable`、`identity_changed` 省略原因 | 接受新字面量 | 第 31 行 |

### 5.2 非破坏性但需注意的契约扩展

- **新增 CLI 输入/输出通道**：stdin 结构化请求文档；`--version` 支持多格式输出；Bash 补全（`src/cli/completions.ts`、`bashCompletionRegistration.ts`）。证据：CHANGELOG 第 53 行；`docs/cli.md` 新增 “JSON Lines record output”“Shell completion”“Report version and runtime”小节。
- **MCP 传输**：新增 opt-in Streamable HTTP（`--http`/`--host`/`--port`，`src/server/http/serveStreamableHttp.ts`、`listenHttpServer.ts`、`NodeHttpRequestOwner.ts`）。证据：CHANGELOG 第 54 行；`docs/cli.md` 新增 “Serve MCP over streamable HTTP”。
- **客户端接入**：新增 FreeBuff 注册支持（`src/application/SupportedClients.ts`、`Uninstall.ts`、`UpdateMaintenance.ts`）。CHANGELOG 明确“FreeBuff 首次出现在 6.8.0；已安装原生 FreeBuff 加载与 skill 发现仍未验证”。
- **交付与分页**：retained summary + `inspect_analysis_view` 分页成为默认路径；`inspect_artifact`/`list_procedures`/原生清单等支持 summary 与选中事实查询。证据：CHANGELOG 第 57–58 行。
- **恢复控制**：WASM/SQLite/firmware 期限、MCP 启动预算、正则 deadline 与 worker heap、抓包解码 heap、ASAR header 准入、桥接请求上限均可调，且由 `inspect_analysis_settings`/`update_analysis_settings` 对外暴露。证据：CHANGELOG 第 55 行。
- **APK 输出**：新增 `string_tables_only` / `--string-tables-only` 以省去重复主字符串及其容量计费。证据：CHANGELOG 第 56 行。

---

## 6. 功能扩展（按能力域）

| 域 | 新增能力 | 证据 |
| --- | --- | --- |
| Agent 环境 | 把网络抓包与 Evidence 投影为 manifest、导出 AgentEnv、作为 replay 环境服务、由场景/提示构建环境并与应用探针抓包对比 | CHANGELOG 第 38–42 行 |
| 分析引擎 | 单次 Ghidra 反编译限时不关会话；GameCube/Wii DOL 分析；静态 CUDA/HIP code object | 第 44 行；`bridge/ghidra/ReaGhidraPrepareDol.java` |
| PE/ELF | 无引擎读导出表、PE 导入/delay-load、Authenticode、TLS/load config、ELF notes、内核模块、Zstandard 节名表 | 第 45 行 |
| 原生布局 | Linux x64 上用调用方 pwntools 环境检查 ELF32 i386、LE ARM、LE/BE MIPS 的 EXEC/DYN/REL 布局 | 第 37 行；`bridge/pwntools/layout_impl.py` |
| Apple/原生元数据 | IPS 崩溃报告、Swift nominal 声明、Go/Rust 元数据读取器选择通用 Mach-O slice | 第 46 行 |
| 打包应用 | 桌面安装目录分诊、Godot PCK、PyInstaller、Node.js SEA | 第 47 行 |
| Unity/托管 | IL2CPP 清单与 Ghidra seeds、托管调用/字段访问边、成员摘要分页 | 第 48 行 |
| Android | APK 签名声明、结构化 manifest 组件、DEX static-final 字段值 | 第 49 行 |
| 字节码/固件 | pyc、BEAM、flattened devicetree、MMIO 外设归属 | 第 50 行 |
| JavaScript | 可查询静态路由清单、赋值到写入的链接、源码选择支持数组或文件 | 第 51 行 |
| 数据检查 | protobuf/gRPC body 解码、GGUF/safetensors 声明、字节熵画像 | 第 52 行 |
| 原生调查 | 原生清单分页、跨构建函数匹配、伪代码导出目录、按符号选 objdump | 第 43 行 |

---

## 7. 问题修复

CHANGELOG “Fixes” 段 37 条（第 65–101 行），按根因归组：

| 组 | 代表修复 | 证据 |
| --- | --- | --- |
| Provider 生命周期与清理 | Windows 原生句柄保留到确认关闭；native/Inspector/Electron 清理归属；Kuna 探测身份；IDA 注册配置；Hopper 准备归属 | 第 76 行 |
| 进程与取消 | 保留部分采样与关闭缺口、未解析子进程与调用方中止原因、清理错误绑定其所有者、被信号终止不再报“正常退出码” | 第 75 行 |
| MCP 结果 | 超大错误保留协议信封、强制绝对 Evidence 路径、typed 输出过滤错误、客户端/provider 超时恢复、compact advertise 归一 enum/union | 第 78 行 |
| 浏览器生命周期 | 历史结果跨清理保留、会话释放前停止迟到导航、失败/取消后标记 skip、观察到 aborted fetch settle | 第 79–80 行 |
| JS 源码映射与语义 | 未映射保持 unknown、部分 indexed-map 事实、`fork(){silent:true}` 推为 piped stdio（除非 stdio 覆盖） | 第 82–84 行 |
| Mach-O/dylib | 容器框架、dyld 缺 UUID 时保留事实、已验证签名快照身份、lazy-load 负载、拒绝原因 | 第 70 行 |
| 归档与文件 | ZIP 位置读完整、ASAR 签名有界、稳定 symlink 环报解析失败、遍历覆盖未知 | 第 73–74 行 |
| 格式边界 | model/GPU/WASM/Rust/Android/SQLite 畸形输入下保留独立事实；可选元数据告警不丢核心结果 | 第 86 行 |
| 抓包解码 | protobuf trailer 事实、HTTP/2 URI 与 UTF-8 失败事实、gRPC-web trailer 去 SP/HTAB | 第 87 行 |
| Evidence 与错误 | 提交前认证 ledger Evidence、保留父 schema 诊断、固定配额报出真实上限 | 第 88 行 |
| 设置与安装 | 空 APPDATA 视为未设置、MSIX Claude Desktop 进程视图、Hermes 别名表、Hopper URL 准入 | 第 67–68 行 |

其中 6.7.0 自身的唯一修复（客户端配置重复成员语义）已包含在上一基线内：[CHANGELOG.md](CHANGELOG.md) 第 117 行。

---

## 8. 依赖与配置变化

### 8.1 运行时与开发依赖

| 项 | 6.7.0 | 6.8.0 | 说明 |
| --- | --- | --- | --- |
| `engines.node` | `^22.19.0 \|\| ^24.11.0 \|\| >=26.0.0` | `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1` | 破坏性（Node 23/25 不支持） |
| `.nvmrc` | 24.18.0 | 24.22.1 | 固定工具链 |
| 运行时依赖 | — | `@bufbuild/protobuf` 2.16.0、`@msgpack/msgpack` 3.1.3 | protobuf/gRPC 与 msgpack 解码 |
| 开发依赖 | — | `oxlint-tsgolint` 7.0.2005、`release-please` 17.3.0、`tsrs` 0.18.0-ts7.1.0-dev | typed lint、发布自动化、TS 运行器 |
| 依赖移除 | — | 无 | `git diff … -- package.json` |
| `package-lock.json` | — | 8775 行变动 | 上述新增 + 传递依赖 |

### 8.2 包元数据与脚本

- `package.json#imports` 新增 `#web-bundle-analysis-worker`（Web bundle 分析独立 worker）。
- `files` 新增需随包发布的桥接脚本：`bridge/native/NativeUIValues.swift`、`bridge/ghidra/ReaGhidraPrepareDol.java`、`scripts/lib/cli-process-environment.mjs`。
- 构建/检查链改动：
  - `turbo` 统一经 `scripts/run-turbo.mjs` 调用；`tsc` 经 `scripts/run-typescript.mjs`。
  - `check:ci` 拆分为 `check:ci:fast`（typecheck/lint/format）与 `check:ci:deep`（knip、metadata、jscpd、todos、python、typed lint、架构守卫、测试发现校验）。
  - 新增 `lint:typed`（`scripts/ci/static-check-report.mjs typed-lint`）、`knip:production`（`scripts/ci/production-reachability-report.mjs`）；`knip` 加 `--cache`。
  - `test:python` 纳入 `bridge/pwndbg/test_core_context.py`。
  - 新增 verify 脚本 8 个：`verify:node-sea`、`verify:pe:load-config`、`verify:ghidra:dol`、`verify:browser:request`、`verify:agentenv:environment`、`verify:il2cpp:metadata`、`verify:apk-signature`、`verify:devicetree`。
- `server.json`（MCP registry 元数据）：`version` 与 package `version` 均 6.7.0 → 6.8.0。
- 新增 `scripts/` 89 个文件，含 `ci/prepare-npm-publication.mjs`、`ci/npm-release-state.mjs`、`ci/cache-retention.mjs`、`lib/release-proposal.mjs`、`lint/*`。

### 8.3 CI / 发布流程

- 新增 4 个 workflow：`cache-retention.yml`、`real-agentenv.yml`、`real-android-metadata.yml`、`real-apk-signature.yml`。
- `release.yml` 大改（167 行）：Turbo 远端缓存按分支/事件授予读写（PR 只读）；release-please 提案查询改用 GitHub GraphQL 连接式分页 + 严格 jq 校验（去除对搜索索引的依赖）。
- `lint-staged` 顺序调整为 `oxlint --fix` 先于 `oxfmt`。

---

## 9. 破坏性变更与迁移清单（按升级动作）

1. **升级 Node** 至 22.23.4+/24.22.1+/26.12.1+（安装器不会代升级）。
2. **MCP 调用方**：`analyze_function` 想要完整卷宗需显式 `detail: "complete"`；需要完整输入 schema 时设 `REA_MCP_INPUT_SCHEMA_PROFILE=full`。
3. **CLI 脚本**：若解析 `--format jsonl`，改为逐行处理行记录并单独消费 `$rea:"jsonl/v1"` 的 metadata 记录；整体文档输出用 `--format json`。
4. **环境服务**：需要无状态回放时加 `--replay-only`；从 stop-summary 读 `state`。
5. **字段消费方**：处理以下新可空/新字面量——Mach-O import `name`、Swift conformance `type_name`/`protocol_name`、WebSocket opcode、浏览器时间戳、资源型 Evidence subject/digest、文件系统抓包省略原因。
6. **身份与持久化**：Interface Builder keyed archive 图身份改用十进制 UID；重建摘要改用 `by_source_state` 并重建依赖旧投影的 ledger；重建证明需补实现/修订绑定与单条 claim 结果。
7. **抓包对比**：浏览器 hashed storage 需按新表示重录两侧后才能比较（在重录前保持 unknown）。

---

## 10. 未发布部分：6.8.0 发布提交 → 当前 main

| 指标 | 数值 |
| --- | --- |
| 提交数 | 1510（`160d821ac..HEAD`，2026-10-25 → 2026-11-11） |
| 类型分布 | fix 993、refactor 159、feat 128、test 127、docs 67、perf 20、chore 5、style 4、ci 4、revert 2 |
| 热点 scope | `cli` 93、`artifacts` 90、`javascript` 87、`native` 68、`mcp` 65、`ghidra` 60、`browser` 56、`setup` 48、`desktop` 46、`process` 45 |
| 改动规模 | 5715 files、+708196 / −311275 |
| MCP 工具 | 229 → 254（+24，0 移除）：`guided_workflows`、`read_guidance_section`、`search_guidance`、`record_build_consent`、`start/stop_build_capture`、`start/measure/check/act_on/close_build_computer`、`mark_build_checkpoint`、`export_build_environment`、`inspect_v8_code_cache`、`inspect_playwright_trace`、`inspect_api_contract`、`inspect_binary_hardening`、`inspect_elf_unwind_ranges`、`inspect_kernel_build_config`、`inspect_native_initializers`、`inspect_android_jni_bindings`、`inspect_windows_shortcut`、`compare_static_and_observed_endpoints`、`reset_investigation` 等 |
| CLI 命令 | 175 → 194（+19，0 移除） |
| 版本号 | 仍为 6.8.0（无新发布提交，`main` 上无 6.9.0+ 的 release commit） |

说明：这批改动属于 6.8.0 之后的未发布工作（构建计算机/引导工作流、Playwright trace、V8 code cache、V8 快照、安卓 JNI、Windows 快捷方式等）。若需要“最新代码 vs 最新发布”的第三基线，可直接以 `160d821ac..HEAD` 复跑本报告的方法。

---

## 11. 局限与未验证项

- 远端无 tag，版本边界依赖 release-please 提交与 CHANGELOG 的一致性，而非不可变的 tag 对象；若上游重新打 tag，基线需重新确认。
- 上游 `morluto/rea` 的 6.9.0/7.0.0/7.1.0 tag 与 npm `latest=7.1.0` 指向的提交不在本仓库，未纳入对比，也未验证其与本仓库 `main` 的关系。
- 本次**未执行构建、未运行测试、未运行任何真实 provider 验证**；所有结论均来自 Git 历史、契约源码与文档。CHANGELOG 中“已验证”的表述属于发布方证据，未在本环境复现。
- 提交类型统计基于 Conventional Commit 前缀；少部分非规范标题（如 `merge:`）已单独归类。
- 工具/命令数量以 effect 审计表与命令表为准，未通过实际 MCP `tools/list` 或 `rea --help` 运行核对。

---

## 12. 证据复现命令

```bash
# 版本边界（无 tag，改用 release commit）
git ls-remote --tags origin
git log --oneline -20 --grep="release rea-agents" -- package.json
git show -s --format='%H %ad %s' --date=iso 160d821ac 27dc42d10

# 提交概览
git rev-list --count 27dc42d10..160d821ac
git log --format='%s' 27dc42d10..160d821ac | grep -oE '^[a-z]+(\([^)]*\))?!?:' | sort | uniq -c | sort -rn
git diff --shortstat 27dc42d10 160d821ac
git diff --name-status 27dc42d10 160d821ac | cut -f1 | sort | uniq -c

# 工具与命令清单（权威口径）
git show 160d821ac:src/contracts/toolEffects.ts | awk '/export const TOOL_EFFECTS/{f=1;next} f && /^\};/{f=0} f' | grep -oE '^  [a-z][a-z0-9_]*:'
git show 27dc42d10:src/contracts/toolEffects.ts | awk '/export const TOOL_EFFECTS/{f=1;next} f && /^\};/{f=0} f' | grep -oE '^  [a-z][a-z0-9_]*:'
git show 160d821ac:src/cliCommandNames.ts | grep -oE '"[a-z0-9][a-z0-9-]*"'

# 未发布区间
git rev-list --count 160d821ac..HEAD
git diff --shortstat 160d821ac HEAD
```
