# Changelog

## [7.1.0](https://github.com/morluto/rea/compare/rea-agents-7.0.0...rea-agents-7.1.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* **ghidra:** Ghidra now refuses Xtensa ELF files whose .xtensa.info section declares absolute literals (USE_ABSOLUTE_LITERALS=1), declares a literal or ABI value other than 0 or 1, cannot be read, or is missing. Main opened them and decoded every L32R as PC-relative. No setting restores the old behavior.
* **firmware:** inspect_firmware_literal_pools and inspect_firmware_mmio_synthesis (CLI inspect-firmware-literal-pools and inspect-firmware-mmio-synthesis) and the retained view kinds firmware-literal-pools and firmware-mmio-synthesis are replaced by inspect_firmware_mmio (inspect-firmware-mmio) and view kind firmware-mmio. isa becomes architecture, max_svd_nodes becomes max_svd_xml_nodes, and max_references and max_syntheses are removed. Neither old tool has been released.
* **resources:** On Windows, extract_artifact and other output-tree writers now refuse a path with a segment ending in a dot or space, where they used to write it. To extract the rest of such an archive on Windows, select occurrence_ids that leave those members out, or extract on a non-Windows host. Web script export on Windows writes such URL paths under its isolated layout instead.
* **pe:** inspect_pe_imports and inspect_pe_resources output is now complete Evidence or, when detail is omitted and the Evidence exceeds the agent result budget, the inspect_analysis_view summary with delivery facts. Callers that need the complete record inline pass detail "complete" (CLI --detail complete); otherwise follow delivery.next.
* **native:** read_bytes refuses length above 1048576 with invalid_request on length. Read longer ranges as consecutive calls that start at the previous address plus returned_bytes.
* **evtx:** inspect_evtx_archive results now require page. Evidence saved before this change has no page, and inspect_analysis_view refuses to summarise it. Re-run inspect_evtx_archive on the log to produce current Evidence.
* **errors:** error codes change for three refusals. A non-LabVIEW file given to inspect_labview_artifact is unsupported_target (was invalid_request). A missing or non-regular selected file for inspect_gpu_code_objects, inspect_model_artifact or Apktool operations is invalid_request (was target_unavailable). A missing retained Evidence reference (details.reason "missing") is invalid_request with category invalid_input (was evidence_integrity_mismatch / integrity_mismatch). Callers that branch on these codes should match the new values; details.reason, retry_class and the remediation are unchanged in meaning.
* **artifacts:** artifact refusals with details.reason "limit" and a details.reader_limit or fixed allowance report code and category resource_constraint instead of partial. Match resource_constraint, or read details.reason and details.reader_limit, which are unchanged.
* **adb:** list_adb_packages, list_adb_processes, list_adb_directory, list_adb_features and list_adb_services no longer set coverage partial or add a paging limitation when a page omits rows. Read page.next_offset (null when none remain) and page.total instead.
* **call-graph:** get_call_graph nodes no longer repeat relationship_coverage limitations, reason or diagnostics in their limitations field. Read relationship_coverage for a node's coverage limits; node limitations now hold only unclassified provider caveats.
* **views:** inspect_analysis_view on a parent Evidence operation without a projector for the requested view now fails with code invalid_request (category invalid_input, retry_class change_first) and a view.kind issue, instead of unsupported_target with details.failure_kind "unsupported", format "evidence" and related_operations.
* **deb:** inspect_deb_package with detail omitted now returns its retained summary when complete Evidence exceeds the agent result budget in a session that can page it. Pass detail "complete" (CLI --detail complete) for complete inline delivery.
* **errors:** target failures no longer include `retry`, and the error schema rejects it. Read `retry_class` instead: `backoff` is `same_call`, `after_change` is `change_first` and `none` is `never`.
* **errors:** these refusals now report `retryable: false` (descriptor pressure now reports `retryable: true` as `resource_constraint`). Callers that repeated them unchanged should follow the remediation first: re-read the unknown and retry with details.current_revision, dispose GDB inferiors, raise the reported reader limit, or restart the Hopper provider.
* **delivery:** When a budgeted tool's omitted detail returns a retained summary, structuredContent is {"summary": <summary Evidence>, "delivery": <delivery facts>} instead of the summary Evidence, the second {"delivery": ...} text block is gone, and _meta["rea/agent-budget-delivery"] is no longer set. Read the summary from structuredContent.summary and the delivery facts from structuredContent.delivery (or the same members of the text block). Pass detail "summary" or "complete" to receive Evidence at the root as before.
* **hopper:** binary_session `analysis_activity.providers[].active.caller_state` can now be `timed_out`. Previously a caller whose deadline expired while Hopper still ran its request was reported as `cancelled`. Clients that validate the output against the previous schema must accept `timed_out`; `cancelled` now means only an explicit cancellation.
* **artifacts:** extract_artifact reports a refused output_root as invalid_request with an issue at output_root (CLI: outputRoot) instead of artifact_operation_failed with reason path. Destination refusals of extract_firmware, UEFI extraction, export_web_scripts, export_environment_bundle, environment-export/build and desktop build exports no longer carry recovery.kind inspect_input_contract; read remediation.action and details.issues instead.
* **debuggers:** close_gdb_session and close_rizin_debug_session output `target_state` is now one of none_observed, detached, exited or unknown. close_gdb_session previously returned only none_observed or unknown; close_rizin_debug_session always returned unknown. Clients that validate output against the previous schemas must accept the new values; `unknown` keeps its meaning (the debugger was terminated without a verified detach, so the inferior may still be running).
* **managed:** inspect_managed_* tools no longer reuse a path from an earlier call. Pass path on each call, or open the managed PE with open_binary.
* **oci:** OCI layout Evidence now reports an unknown subject. The selected path and layout-document snapshot digest are available in normalized_result.artifact.

### Features

* **api-contract:** resolve same-document OpenAPI path item references ([#15966](https://github.com/morluto/rea/issues/15966)) ([d318d75](https://github.com/morluto/rea/commit/d318d752a598a3389b9ddfeb9c414e04d878f732))
* **artifacts:** extract stored Unix ar members ([#15248](https://github.com/morluto/rea/issues/15248)) ([dd52af8](https://github.com/morluto/rea/commit/dd52af8c92d614a02f13270bb6ac64aa2262406a))
* **artifacts:** inspect and extract MCUboot firmware images ([#15414](https://github.com/morluto/rea/issues/15414)) ([6c62768](https://github.com/morluto/rea/commit/6c627682ba89e7c6319818f6458ac0ace9927f92))
* **artifacts:** inspect Game Boy and GBA ROM headers ([#16249](https://github.com/morluto/rea/issues/16249)) ([208b81d](https://github.com/morluto/rea/commit/208b81d724bebfeffc7846665d112ad099bcb70a))
* **artifacts:** inspect MetaTrader EX4 and EX5 program headers and resources ([#16501](https://github.com/morluto/rea/issues/16501)) ([a37994b](https://github.com/morluto/rea/commit/a37994b3e83a392620e4b2ef98c4790de15cba09))
* **artifacts:** inspect PlayStation PS-X EXE headers ([#16251](https://github.com/morluto/rea/issues/16251)) ([33b2763](https://github.com/morluto/rea/commit/33b27634235a7a22708f205fde81814a54b767fc))
* **artifacts:** inspect SWF and extract embedded payloads ([#15264](https://github.com/morluto/rea/issues/15264)) ([3e3c2ba](https://github.com/morluto/rea/commit/3e3c2ba1cca0b65e53f3e194c70d24cffb75a55a)), refs [#3614](https://github.com/morluto/rea/issues/3614)
* **artifacts:** inventory and extract .NET resource sets ([#17072](https://github.com/morluto/rea/issues/17072)) ([c07901b](https://github.com/morluto/rea/commit/c07901b9c9fce33cce65c6baf2fe5a2a93059986))
* **artifacts:** inventory Android super image metadata ([#14928](https://github.com/morluto/rea/issues/14928)) ([a5aee4f](https://github.com/morluto/rea/commit/a5aee4f9e954e68496b0e50d377dab79baae29cf))
* **artifacts:** inventory resources embedded in .NET assemblies ([#17105](https://github.com/morluto/rea/issues/17105)) ([c2960db](https://github.com/morluto/rea/commit/c2960db49f42fc7b628c998652d2011ee32d62ad))
* **artifacts:** inventory standalone Unix ar archives offline ([#15224](https://github.com/morluto/rea/issues/15224)) ([bd6ff67](https://github.com/morluto/rea/commit/bd6ff678c4e73aedf2a096e3e8bc35bc5554e6df))
* **artifacts:** read ESP8266 images when the caller names the chip ([#16662](https://github.com/morluto/rea/issues/16662)) ([639da1a](https://github.com/morluto/rea/commit/639da1a3cf8ec1bf573cc6908db5fc529191d1f7))
* **build:** add non-turbo source-build path for freebsd ([#15247](https://github.com/morluto/rea/issues/15247)) ([cfaee2f](https://github.com/morluto/rea/commit/cfaee2f5f75e25d55f600a5e3647e580e82bd94f))
* **config:** persist REA_WABT_BIN_DIRECTORY in the user config file ([30bac88](https://github.com/morluto/rea/commit/30bac88e18d3d79908e388c7c583dd3c4135a0ec))
* **desktop:** suggest the resource, protobuf and UniFFI readers ([#17338](https://github.com/morluto/rea/issues/17338)) ([2827a32](https://github.com/morluto/rea/commit/2827a327d667bd6153e150278ed5a769e49ca7de))
* **dotnet:** inventory a managed assembly's enums, enum arguments and GUID literals ([#17366](https://github.com/morluto/rea/issues/17366)) ([c2ed07f](https://github.com/morluto/rea/commit/c2ed07fdc063a1e5cfc11c04326ecf0e3631fa36))
* **evidence:** page retained procedure aliases ([#9325](https://github.com/morluto/rea/issues/9325)) ([6a728ba](https://github.com/morluto/rea/commit/6a728ba419aa09867b4adff5477b9fcf99e631c2))
* **evtx:** inventory Windows event log records offline ([aea385c](https://github.com/morluto/rea/commit/aea385cda1f940cc069ddabe469f94d49f03134b))
* **evtx:** page event records with offset and report page facts ([#15636](https://github.com/morluto/rea/issues/15636)) ([44fbcfc](https://github.com/morluto/rea/commit/44fbcfc787e5daee1bb0956236742bc3279752b4))
* **firmware:** classify privileged system-register, CSR, and port-I/O instructions ([#14422](https://github.com/morluto/rea/issues/14422)) ([bf7646b](https://github.com/morluto/rea/commit/bf7646b0c7ae641f5abbc3a04e353da5b36bd655))
* **firmware:** disassemble ARM A/R, Atmel AVR, and Motorola 68000 vector tables ([#15404](https://github.com/morluto/rea/issues/15404)) ([60d8040](https://github.com/morluto/rea/commit/60d804050cfae961ae7cfd6e9640ea9dcb3b5a45))
* **firmware:** disassemble ARM and Xtensa PC-relative literal-pool MMIO loads ([#14447](https://github.com/morluto/rea/issues/14447)) ([04d473c](https://github.com/morluto/rea/commit/04d473ca0b4250b68ff4799836206779a5948cff))
* **firmware:** disassemble RISC-V, MIPS32, PowerPC, and ARM64 split-immediate MMIO accesses ([#15413](https://github.com/morluto/rea/issues/15413)) ([0af842a](https://github.com/morluto/rea/commit/0af842ad26181ba834d0bb43d6bac9ac70461623))
* **firmware:** propose CPU, endianness, and load-base candidates for firmware blobs ([#14419](https://github.com/morluto/rea/issues/14419)) ([c50b1ba](https://github.com/morluto/rea/commit/c50b1bae9d47b34954bdaa0ec22dba25ac471f4d))
* **firmware:** replace the literal-pool and split-immediate MMIO tools with inspect_firmware_mmio ([766c45d](https://github.com/morluto/rea/commit/766c45de1d6afe273bbe40c3d761326a89036b3a))
* **iso9660:** stream files across separated extents ([#15190](https://github.com/morluto/rea/issues/15190)) ([358e4e5](https://github.com/morluto/rea/commit/358e4e52ad25a8c61860fb7d6a2809e8d97cbb6d))
* **managed:** inspect WPF BAML documents ([#17167](https://github.com/morluto/rea/issues/17167)) ([e594580](https://github.com/morluto/rea/commit/e5945805a478fdbc7ac0f311e1ca83b9e9eca998))
* **managed:** recover protobuf descriptors from .NET assemblies ([#17287](https://github.com/morluto/rea/issues/17287)) ([e5004c1](https://github.com/morluto/rea/commit/e5004c11eaed3c44d003f8994dee4696f0dd149c))
* **mcp:** advertise each tool's family in tools/list _meta ([#7154](https://github.com/morluto/rea/issues/7154)) ([d840860](https://github.com/morluto/rea/commit/d840860bd79472e167fb74c7a0219c8823a2ebf3))
* **model:** inspect PyTorch checkpoints and pickle opcodes statically ([#16257](https://github.com/morluto/rea/issues/16257)) ([d28ee2b](https://github.com/morluto/rea/commit/d28ee2b6390ea2df665ce5520768ba89f5cd0b27))
* **native:** add read-only Windows process sampling (sample_windows_process) ([#17483](https://github.com/morluto/rea/issues/17483)) ([a4cb2b3](https://github.com/morluto/rea/commit/a4cb2b386675ff538a4bc674ce4ed90cc0cd3a48))
* **native:** add Windows UI Automation and PrintWindow backend for observe_native_ui ([#17457](https://github.com/morluto/rea/issues/17457)) ([db62a2b](https://github.com/morluto/rea/commit/db62a2b31b8035be90166d77c3804d021bbe8904))
* **native:** identify Nim, Zig, GHC, OCaml and D toolchains ([#16252](https://github.com/morluto/rea/issues/16252)) ([73582aa](https://github.com/morluto/rea/commit/73582aa342a731361de9d0b7f4658f6629ccb6a8))
* **native:** recover UniFFI library interfaces from exports ([#17215](https://github.com/morluto/rea/issues/17215)) ([e1b66df](https://github.com/morluto/rea/commit/e1b66df5bc61072b5a4a7a641b6a12ce6a61cabd))
* **setup:** register Mistral Vibe CLI client ([#15278](https://github.com/morluto/rea/issues/15278)) ([07de725](https://github.com/morluto/rea/commit/07de725f17f2d6a1cf76a9c348cdc9a45bb41f0f))
* **website:** add a beginner's guide, case-study pictures and FAQ answers ([#16987](https://github.com/morluto/rea/issues/16987)) ([1da3afc](https://github.com/morluto/rea/commit/1da3afc139b862599003ca63869a79e48d8f446d))
* **website:** add a footer with product and community links ([0a9eb0a](https://github.com/morluto/rea/commit/0a9eb0af6b17a89a03a2ee4bec4582edf173c456))
* **website:** add a night canal scene behind the homepage hero ([#17275](https://github.com/morluto/rea/issues/17275)) ([5685fb0](https://github.com/morluto/rea/commit/5685fb0538645de695cb43f3155d802d901930bd))
* **website:** add visuals to the guides and lighten the Contributors page ([#17138](https://github.com/morluto/rea/issues/17138)) ([eccf555](https://github.com/morluto/rea/commit/eccf55555a9fa2ba282c14b98bf853e1066150ea))
* **website:** improve search reach and complete 27 language editions ([#16783](https://github.com/morluto/rea/issues/16783)) ([ca66ab6](https://github.com/morluto/rea/commit/ca66ab63baceffdc9f22bea9490c07aed179ca54))
* **website:** lead the homepage with the REA tagline ([#17159](https://github.com/morluto/rea/issues/17159)) ([cb7b2b0](https://github.com/morluto/rea/commit/cb7b2b0c0954625b901fa78b36660b117f01d07f))
* **website:** offer the reader's language when the browser prefers another edition ([#16765](https://github.com/morluto/rea/issues/16765)) ([78ac4ae](https://github.com/morluto/rea/commit/78ac4ae5f678fbfb9e03e0cb73044ae91d6ddc39))
* **website:** split the homepage introduction into two paragraphs ([#17176](https://github.com/morluto/rea/issues/17176)) ([09b6ecd](https://github.com/morluto/rea/commit/09b6ecdc464fc5f1568b6ae57167e807e19f4386))
* **website:** use the v2 social preview under a new image URL ([#16796](https://github.com/morluto/rea/issues/16796)) ([785883b](https://github.com/morluto/rea/commit/785883b01d586b0b1f6fe4f3b75c9298d849824d))


### Bug Fixes

* **adb:** refuse device directories before pulling ([#15433](https://github.com/morluto/rea/issues/15433)) ([cad578e](https://github.com/morluto/rea/commit/cad578e74a637f01cf45a4954f9bda7eaedbea86))
* **adb:** report listing pages as facts instead of partial coverage ([#15620](https://github.com/morluto/rea/issues/15620)) ([d59cfed](https://github.com/morluto/rea/commit/d59cfed040cc5190d584745d97c5d8c5b2700378))
* **adb:** validate resolved launcher identity before starting apps ([#15420](https://github.com/morluto/rea/issues/15420)) ([4e4ad4c](https://github.com/morluto/rea/commit/4e4ad4cba3b24d65067596730848a94a048dedbe))
* **agentenv:** reject COM0 and LPT0 bundle names ([#14971](https://github.com/morluto/rea/issues/14971)) ([b5ff2de](https://github.com/morluto/rea/commit/b5ff2dece25f6860288de894755d69521907c4ba))
* **agentenv:** stop dry-run tarball reads on cancellation ([#15205](https://github.com/morluto/rea/issues/15205)) ([d0694fb](https://github.com/morluto/rea/commit/d0694fb5b7d8426d7c776f6ecc904f8e03839976))
* **analysis-view:** fit Android JNI row pages to the byte budget ([#15276](https://github.com/morluto/rea/issues/15276)) ([181fd31](https://github.com/morluto/rea/commit/181fd31f1658e0ee442b8f1549ce4af78b73f324))
* **analysis-view:** fit capture record pages to byte budget ([#15237](https://github.com/morluto/rea/issues/15237)) ([181bbb2](https://github.com/morluto/rea/commit/181bbb2f897c126bce689a2f32bdff28c5969ab6))
* **analysis-view:** fit devicetree property pages to the response budget ([#15269](https://github.com/morluto/rea/issues/15269)) ([6940e96](https://github.com/morluto/rea/commit/6940e960baa948ce416a6873286bdebb4e1af7d4))
* **analysis-view:** fit GraphQL contract pages to byte budget ([#15240](https://github.com/morluto/rea/issues/15240)) ([1f1dd15](https://github.com/morluto/rea/commit/1f1dd15a92bc0f70bd9685464589d96e07ccc47f))
* **analysis-view:** fit managed member pages to byte budget ([#15564](https://github.com/morluto/rea/issues/15564)) ([ba7a66b](https://github.com/morluto/rea/commit/ba7a66b6a2121af0a0eedb1ce113cb0084ed5342))
* **analysis-view:** fit pcap fact pages to byte budget ([#15226](https://github.com/morluto/rea/issues/15226)) ([2253954](https://github.com/morluto/rea/commit/2253954eeecfefd6574d7634b03b3758d6639ba0))
* **analysis-view:** fit Playwright trace row pages to byte budget ([#15231](https://github.com/morluto/rea/issues/15231)) ([5367fe5](https://github.com/morluto/rea/commit/5367fe5a5f84b7448d375cf8458a0d9f68cac31b))
* **analysis-view:** fit protobuf capture pages to byte budget ([#15241](https://github.com/morluto/rea/issues/15241)) ([90777b0](https://github.com/morluto/rea/commit/90777b00a1a9502274a05213df85824bf77bc256))
* **analysis-view:** fit qlog fact pages to byte budget ([#15228](https://github.com/morluto/rea/issues/15228)) ([710ce86](https://github.com/morluto/rea/commit/710ce86d23bcd9c7c29c3c29bd1c30a28917efea))
* **analysis-view:** keep PTX text pages on Unicode boundaries ([#15222](https://github.com/morluto/rea/issues/15222)) ([913406f](https://github.com/morluto/rea/commit/913406fcf8396c33c793a2cc5b44a3db043f10a3))
* **analysis-view:** preserve indexed batch paging ([#15852](https://github.com/morluto/rea/issues/15852)) ([2b6599c](https://github.com/morluto/rea/commit/2b6599c0e7027c381ff26b3c2e7a4779a585df65))
* **analysis-view:** preserve indexed web bundle paging ([#15855](https://github.com/morluto/rea/issues/15855)) ([9ad8631](https://github.com/morluto/rea/commit/9ad8631efd99a64a596a165b9cf5f5336a3bb4ec))
* **analysis-view:** refuse firmware-mmio filters a collection cannot apply ([bdf9c34](https://github.com/morluto/rea/commit/bdf9c347e9ccb4caef80d1f33e5584314e632699))
* **analysis-view:** return continuation for GPU pages at the byte limit ([#15206](https://github.com/morluto/rea/issues/15206)) ([81657cc](https://github.com/morluto/rea/commit/81657ccedea257a7138c11908a4681dc5986eca3))
* **analysis-view:** return continuation for oversized batch decompile pages ([#15557](https://github.com/morluto/rea/issues/15557)) ([c06ed13](https://github.com/morluto/rea/commit/c06ed13ddf661c74d68fcca487126d07af304113))
* **android-ota:** report bytes beyond the declared payload ([#15113](https://github.com/morluto/rea/issues/15113)) ([18dfe17](https://github.com/morluto/rea/commit/18dfe174253e20dff692f6cc89c2f97d4c31417d))
* **android:** advertise portable DEX descriptor patterns ([#15392](https://github.com/morluto/rea/issues/15392)) ([1c00958](https://github.com/morluto/rea/commit/1c00958431c4b3d691e2607890473acabe12cbb3))
* **android:** declare Android mapping and JNI fixed allowances ([#15183](https://github.com/morluto/rea/issues/15183)) ([31cec30](https://github.com/morluto/rea/commit/31cec30f51fb59b28a1849a67d09ab79b1c40094))
* **api-contract:** report structured retained-facts allowance ([#15256](https://github.com/morluto/rea/issues/15256)) ([3f62602](https://github.com/morluto/rea/commit/3f6260249cdba6e665264308e48bc9d5daaeb049))
* **apktool:** name apktool.yml when an Apktool 3 string escape is invalid ([#15530](https://github.com/morluto/rea/issues/15530)) ([8e4e067](https://github.com/morluto/rea/commit/8e4e06704fa4c66045b38f02f088a9c799e7cec9))
* **artifacts/ar:** list members recorded under absolute paths ([#15631](https://github.com/morluto/rea/issues/15631)) ([3ff4a50](https://github.com/morluto/rea/commit/3ff4a5048169cc6af5d015a173d3aebc30fba6b3)), refs [#15618](https://github.com/morluto/rea/issues/15618)
* **artifacts/ar:** read COFF long names before llvm-lib's newline pad ([#16274](https://github.com/morluto/rea/issues/16274)) ([f4e6c87](https://github.com/morluto/rea/commit/f4e6c8716373b44d00b24e3d954c38562bcb52f0))
* **artifacts/ar:** recognize COFF EC symbol tables ([#16467](https://github.com/morluto/rea/issues/16467)) ([bde2994](https://github.com/morluto/rea/commit/bde2994aa7263aab3f4731c6f010798387e8e2ff))
* **artifacts:** bound embedded GLB images by the declared buffer length ([#15207](https://github.com/morluto/rea/issues/15207)) ([177e26e](https://github.com/morluto/rea/commit/177e26effb0a40247ae4c633491b2e23e83129a7))
* **artifacts:** bound GLB embedded images by their declared buffer ([177e26e](https://github.com/morluto/rea/commit/177e26effb0a40247ae4c633491b2e23e83129a7))
* **artifacts:** check packed DDS payload extents ([#15731](https://github.com/morluto/rea/issues/15731)) ([ff188a3](https://github.com/morluto/rea/commit/ff188a3d29eccd87ff309dc39f9d45d6b6f6f0d5))
* **artifacts:** check signed BC4 and BC5 DDS payload extents ([#15208](https://github.com/morluto/rea/issues/15208)) ([d6c767b](https://github.com/morluto/rea/commit/d6c767b3f8b11c448de8aa9c7a26d926fd4b6168))
* **artifacts:** classify member presence from the absent side coverage ([#15200](https://github.com/morluto/rea/issues/15200)) ([7f7d34a](https://github.com/morluto/rea/commit/7f7d34ad7c30a5fe015b642118dd40e8e9ac093d))
* **artifacts:** derive the DDS payload size for every fixed-size DXGI format ([ea8b79b](https://github.com/morluto/rea/commit/ea8b79b3629558d8d23f2ec6be35c80c94020f85))
* **artifacts:** distinguish content from containment changes ([#15165](https://github.com/morluto/rea/issues/15165)) ([784c3df](https://github.com/morluto/rea/commit/784c3df92566aa72579226720fcec1beaef8ec8e))
* **artifacts:** honor expanded_bytes for FIT images and share repeated-range admission ([#16517](https://github.com/morluto/rea/issues/16517)) ([f33f0e1](https://github.com/morluto/rea/commit/f33f0e1c0c7bc9c6f9540c82fbb94ef5f9c03117))
* **artifacts:** keep universal Mach-O coverage unknown when bytes lie outside every slice ([d4cefde](https://github.com/morluto/rea/commit/d4cefde290f8d517473b1d5ec79e9b4798deb6fc)), refs [#15534](https://github.com/morluto/rea/issues/15534)
* **artifacts:** normalize Godot PCK member paths for extraction ([#8810](https://github.com/morluto/rea/issues/8810)) ([16a1fc1](https://github.com/morluto/rea/commit/16a1fc17c6f23f000de00a6f6b055cebfe2afa3a))
* **artifacts:** preserve embedded newlines in GNU ar long names ([534428c](https://github.com/morluto/rea/commit/534428cf256f085ad4dd6d066dea4feab3e5f869))
* **artifacts:** preserve FAT table coverage for unsupported Mach-O slices ([#15802](https://github.com/morluto/rea/issues/15802)) ([624d2f1](https://github.com/morluto/rea/commit/624d2f1ec14b5fc89bc691c9b6ed9a2d0228fcc5))
* **artifacts:** preserve pre-epoch ar member timestamps ([#15502](https://github.com/morluto/rea/issues/15502)) ([78243cb](https://github.com/morluto/rea/commit/78243cb17dc517427c135fbdc602330c0f7bf65b))
* **artifacts:** read NUL-terminated long names in Microsoft ar archives ([#15453](https://github.com/morluto/rea/issues/15453)) ([6ebe220](https://github.com/morluto/rea/commit/6ebe220e8be0d755716407123c1dbc56a8146db7)), refs [#15452](https://github.com/morluto/rea/issues/15452)
* **artifacts:** read Ogg Opus channel mapping tables ([#14975](https://github.com/morluto/rea/issues/14975)) ([0fd18df](https://github.com/morluto/rea/commit/0fd18dfc951d34f753f285b5a9361237b8b2efb7))
* **artifacts:** read paletted KTX mip chains as one block ([#16000](https://github.com/morluto/rea/issues/16000)) ([c80acb9](https://github.com/morluto/rea/commit/c80acb9c1df97ce22aad7b9eabfe0a81fbfeb55f))
* **artifacts:** refuse an unrepresentable Windows name as such ([#15246](https://github.com/morluto/rea/issues/15246)) ([7741d92](https://github.com/morluto/rea/commit/7741d92531a17d67782291f144df4b1bec89cb28))
* **artifacts:** refuse an unusable extract_artifact output_root first, as caller input ([#15387](https://github.com/morluto/rea/issues/15387)) ([080635e](https://github.com/morluto/rea/commit/080635e7eba3245c8541eccd53391e0462c38319))
* **artifacts:** report a DDS with no payload bytes as truncated ([3474dd6](https://github.com/morluto/rea/commit/3474dd6716fb91ff3c5f6f9a0f90474379852479)), refs [#15674](https://github.com/morluto/rea/issues/15674)
* **artifacts:** report an unrecognized file's leading bytes and working fallbacks ([#16508](https://github.com/morluto/rea/issues/16508)) ([35d0d01](https://github.com/morluto/rea/commit/35d0d013c1f742d4dcfbfea7c8cf419df45f9d89))
* **artifacts:** report macOS package bundle release versions ([#14860](https://github.com/morluto/rea/issues/14860)) ([e18ed55](https://github.com/morluto/rea/commit/e18ed55bac14191010efe91ba61489cab1d2ba55))
* **artifacts:** report reader admission limits as resource_constraint ([#15588](https://github.com/morluto/rea/issues/15588)) ([a5bf175](https://github.com/morluto/rea/commit/a5bf175e0696d8bc6364353a92b23a281988b743))
* **artifacts:** report unmapped bFLT loader image bytes ([#15981](https://github.com/morluto/rea/issues/15981)) ([50d3c11](https://github.com/morluto/rea/commit/50d3c11ba9851c56b70789992202684d5df631e9))
* **artifacts:** retain deep comparison source chains ([#15191](https://github.com/morluto/rea/issues/15191)) ([ad7d590](https://github.com/morluto/rea/commit/ad7d590ecdb7f26df618f7d665ce9264ece76f7c))
* **artifacts:** retain stored files in Godot PCK patches ([#15180](https://github.com/morluto/rea/issues/15180)) ([c86e86d](https://github.com/morluto/rea/commit/c86e86d697cc00dd00367ee2a4e726d4552e637e))
* **artifacts:** treat GLB data URI images as embedded ([#15654](https://github.com/morluto/rea/issues/15654)) ([ebf4efa](https://github.com/morluto/rea/commit/ebf4efaabda219d00c59982e3738eb77c52c3583))
* **artifacts:** verify legacy signed BC4 and BC5 DDS payload extents ([d6c767b](https://github.com/morluto/rea/commit/d6c767b3f8b11c448de8aa9c7a26d926fd4b6168))
* **asar:** report bytes outside every packed member as unknown coverage ([3741bee](https://github.com/morluto/rea/commit/3741beeafc3a51b826b1266216ef962d28611986)), refs [#16588](https://github.com/morluto/rea/issues/16588)
* **audit:** preserve env shebang argument ownership ([#14075](https://github.com/morluto/rea/issues/14075)) ([7485377](https://github.com/morluto/rea/commit/748537728fd7799f2d615bea9f6992b7653ba944))
* **bflt:** reject relocation tables overlapping image segments ([#15188](https://github.com/morluto/rea/issues/15188)) ([6ea03cd](https://github.com/morluto/rea/commit/6ea03cd5c3411e14ec99c7baa66e39c0a519830a))
* **bflt:** retain complete text when data is truncated ([#15160](https://github.com/morluto/rea/issues/15160)) ([309712c](https://github.com/morluto/rea/commit/309712cd0fe07ca0208974bd87a36d19d8b574a2))
* **binary:** carry the runtime refusal's repair instruction in remediation ([#14123](https://github.com/morluto/rea/issues/14123)) ([a4f584f](https://github.com/morluto/rea/commit/a4f584f4a8ebecb66e883927e4df15a0e911c148))
* **browser:** compare saved captures without a CDP provider ([#16756](https://github.com/morluto/rea/issues/16756)) ([ee76d1a](https://github.com/morluto/rea/commit/ee76d1a05a3da619e30dbabee6d54538aa29c7a5))
* **browser:** redact literal credentials in browser scenarios unless retained ([#15347](https://github.com/morluto/rea/issues/15347)) ([2d17481](https://github.com/morluto/rea/commit/2d1748117e42d9d724cebcf74f9b1d534e76c410))
* **call-graph:** report each node's coverage limits once, in relationship_coverage ([#15582](https://github.com/morluto/rea/issues/15582)) ([65499cd](https://github.com/morluto/rea/commit/65499cd329586468bc4ef8e9698dcd896551c2bc))
* **ci:** retry transient release-host failures when fetching pinned fixtures ([#15426](https://github.com/morluto/rea/issues/15426)) ([53e892d](https://github.com/morluto/rea/commit/53e892d43e63dc2866aca55364efcbeb7f559a1b))
* **ci:** run npm lifecycle hooks in selected host lanes ([#15169](https://github.com/morluto/rea/issues/15169)) ([91380cf](https://github.com/morluto/rea/commit/91380cff6a6ce8b82b042ceb4e5013f3cc87a9d0))
* **ci:** use the Ubuntu Azure archive on Noble and Resolute ([#17341](https://github.com/morluto/rea/issues/17341)) ([cff9edb](https://github.com/morluto/rea/commit/cff9edbfbcf4bc859a0e17e847ef05b960271c61))
* **cli:** base the array repeat hint on the field description ([9071a41](https://github.com/morluto/rea/commit/9071a418b75934b0290ddfab146061997771441c))
* **cli:** honor index and open-ended output selectors ([#15417](https://github.com/morluto/rea/issues/15417)) ([dfc9875](https://github.com/morluto/rea/commit/dfc987577ed243c3e8e9f9ef6787077065f6cbd8))
* **cli:** reject non-integer output filter indices ([#15491](https://github.com/morluto/rea/issues/15491)) ([2c78ff1](https://github.com/morluto/rea/commit/2c78ff1f755e6c13a0fe436de88aa3b1e9c96e00))
* **cli:** say array options repeat per value in help ([77b43be](https://github.com/morluto/rea/commit/77b43be692c55b6c5cc2b93c34f57fc13dbb7776))
* **cli:** suggest npx rea-agents@latest setup in the update notice under npx ([#15251](https://github.com/morluto/rea/issues/15251)) ([02c6d3c](https://github.com/morluto/rea/commit/02c6d3c8bc637be49a4abb8bb130f8c25f491106))
* **comparison:** retain function CFG entry identity ([#14082](https://github.com/morluto/rea/issues/14082)) ([4dccd4d](https://github.com/morluto/rea/commit/4dccd4d252a88a1d479ce92cc86d866904c125ee))
* **config:** leave environment WABT directory admission to the WASM lane ([75b8a9f](https://github.com/morluto/rea/commit/75b8a9f9ebcd55d3e56cf9d1d112e03c0f347e61))
* **config:** validate target and loader options before printing MCP registrations ([#9279](https://github.com/morluto/rea/issues/9279)) ([66f0882](https://github.com/morluto/rea/commit/66f0882ece9c4c7b96d7d5633a9622dee27d7de4))
* **conformance:** validate paired fixture count expectations ([#14125](https://github.com/morluto/rea/issues/14125)) ([81384ec](https://github.com/morluto/rea/commit/81384ecfdc58ea132a0b773d3bf91bdd8e50e7ab))
* **contracts:** refuse empty enhanced selector strings ([#15589](https://github.com/morluto/rea/issues/15589)) ([81adf5f](https://github.com/morluto/rea/commit/81adf5ff742ffa19380658d45d1f82b38f6f0a8a))
* **deb:** deliver inspect_deb_package within the agent result budget ([#15432](https://github.com/morluto/rea/issues/15432)) ([8ca74c4](https://github.com/morluto/rea/commit/8ca74c46c7a2db441a2a44304bd42a8acb0306dd))
* **deb:** read saved reports that list the triggers file ([0ff3cad](https://github.com/morluto/rea/commit/0ff3cad247fd50fdafdcadf6d2a275c0b610cb1e))
* **deb:** stop counting the triggers file as a maintainer script ([57956be](https://github.com/morluto/rea/commit/57956be4c43dbe1626903957845b89a866f3bd93))
* **debuggers:** report the inferior disposition that debugger cleanup established ([#15353](https://github.com/morluto/rea/issues/15353)) ([d09fa76](https://github.com/morluto/rea/commit/d09fa76ecafce8a681c79947745eae80f23459e3))
* **delivery:** deliver over-budget results and errors inside the agent result budget ([#15396](https://github.com/morluto/rea/issues/15396)) ([0e07a3c](https://github.com/morluto/rea/commit/0e07a3c876c845cc9294e86b44fd8242376d4444))
* **delivery:** read the open-target prerequisite from the availability declaration ([#15421](https://github.com/morluto/rea/issues/15421)) ([c18e776](https://github.com/morluto/rea/commit/c18e77607a0617527e6d650b47247b2a633cb203))
* **delivery:** refuse within the budget when even the summary is over it ([#15591](https://github.com/morluto/rea/issues/15591)) ([6b57e8e](https://github.com/morluto/rea/commit/6b57e8e17de44763b263fcbd79ce2eac7c1bfba6))
* **deps:** update tokenx while preserving Node 22 support ([#16378](https://github.com/morluto/rea/issues/16378)) ([b0850d0](https://github.com/morluto/rea/commit/b0850d029eff912de662694b5547d0b6ea33f56e))
* **deps:** use patched tar in the private Skills verifier ([#16168](https://github.com/morluto/rea/issues/16168)) ([62a620b](https://github.com/morluto/rea/commit/62a620b94949334b4816ecf1e05244cada9fc545))
* **desktop:** install the packages that provided a package file's virtual dependencies ([#15779](https://github.com/morluto/rea/issues/15779)) ([82ce15e](https://github.com/morluto/rea/commit/82ce15e20ad3c13f8d846696297f2e63000956ad)), refs [#15682](https://github.com/morluto/rea/issues/15682)
* **desktop:** recognize unpacked resources/app Electron applications ([#15632](https://github.com/morluto/rea/issues/15632)) ([05a9e8f](https://github.com/morluto/rea/commit/05a9e8fb660d5e9ea750d88edd139110fc970391))
* **desktop:** refuse an invalid withheld-file handle as invalid, not as no free handle ([#15571](https://github.com/morluto/rea/issues/15571)) ([c082574](https://github.com/morluto/rea/commit/c082574efc2fcbc655745cf6afe58f2e6ea73b9c))
* **devicetree:** keep limit recovery out of the refusal reason ([#15443](https://github.com/morluto/rea/issues/15443)) ([91b9999](https://github.com/morluto/rea/commit/91b9999d99fcc726346593d78a10626b2256a29f))
* **devicetree:** read later FDT versions backwards compatible with v17 ([#14136](https://github.com/morluto/rea/issues/14136)) ([eb5cd34](https://github.com/morluto/rea/commit/eb5cd34258f35b7f12602c9fc95c4c9509c7be10))
* **doctor:** omit package-runner cache shims from installations ([#15059](https://github.com/morluto/rea/issues/15059)) ([66ed787](https://github.com/morluto/rea/commit/66ed78735aab6490dd034b541b12d4d167ad47f8))
* **doctor:** stop offering Hopper setup where its installer cannot run ([#15633](https://github.com/morluto/rea/issues/15633)) ([6943bc3](https://github.com/morluto/rea/commit/6943bc32b5ec052927d32971f70e6f2431c60b39))
* **dtbo:** keep coverage unknown beyond the declared image ([#15182](https://github.com/morluto/rea/issues/15182)) ([5c3c1ed](https://github.com/morluto/rea/commit/5c3c1edd72453746266691deca2c7355a8df9b0d))
* **errors:** let typed limit refusals state recovery from the measured requirement ([#15447](https://github.com/morluto/rea/issues/15447)) ([3070116](https://github.com/morluto/rea/commit/307011622283ac0c2d8a722e4e70e73bedef0728)), refs [#15325](https://github.com/morluto/rea/issues/15325)
* **errors:** make retry_class the only retry field of a target failure ([#15450](https://github.com/morluto/rea/issues/15450)) ([6ac8769](https://github.com/morluto/rea/commit/6ac87697e7cc37f8e8913e7bcaf56b431aaf5802))
* **errors:** name the next step for schema-valid refusals, including missing files ([#15435](https://github.com/morluto/rea/issues/15435)) ([6549264](https://github.com/morluto/rea/commit/6549264a5475e27d303094a2ce64e8652e1b70e1)), refs [#15312](https://github.com/morluto/rea/issues/15312)
* **errors:** producers declare retry class, refusal recovery and real error codes ([#15372](https://github.com/morluto/rea/issues/15372)) ([bd353e7](https://github.com/morluto/rea/commit/bd353e7e5cc54d445f1866c02211d4c2beb1db65))
* **errors:** report wrong-format, missing-file and missing-Evidence refusals by their cause ([#15581](https://github.com/morluto/rea/issues/15581)) ([efbb66c](https://github.com/morluto/rea/commit/efbb66c16aecf6ab7b6662b04fa32c0005e1b511))
* **errors:** require one of the argument sets that alternatives each require ([daf6a8e](https://github.com/morluto/rea/commit/daf6a8e21cc068781fded0a7f41368584c210388)), refs [#15319](https://github.com/morluto/rea/issues/15319)
* **errors:** select the alternative that admits the omitted arguments ([687e90e](https://github.com/morluto/rea/commit/687e90ef377f9b471db4e64d470b0802417cf367)), refs [#15319](https://github.com/morluto/rea/issues/15319)
* **errors:** vsix and pyc limit refusals state recovery from the measured requirement ([#15407](https://github.com/morluto/rea/issues/15407)) ([b211f21](https://github.com/morluto/rea/commit/b211f216d8dac0d8a9f78908c8a1f774faa935f0))
* **evidence:** route web script export and WASM comparison through shared Evidence inputs ([#15385](https://github.com/morluto/rea/issues/15385)) ([fbfcad3](https://github.com/morluto/rea/commit/fbfcad3152af4eab7ad57dbc296316047a539d05))
* **evtx:** treat zero-filled slots after the declared chunks as unused ([#15621](https://github.com/morluto/rea/issues/15621)) ([5b5d66d](https://github.com/morluto/rea/commit/5b5d66dcfc552fda17c02987424bad594b1c44e6)), refs [#15611](https://github.com/morluto/rea/issues/15611)
* **firmware:** bound competing peripheral names in ambiguous CMSIS-SVD anomalies ([9b8eb0b](https://github.com/morluto/rea/commit/9b8eb0b07e4421ac225806335fe5c189e44400e7))
* **firmware:** group a page's MMIO accesses by region kind ([24f37be](https://github.com/morluto/rea/commit/24f37becf57dee71a46ea885e9398de591ab32d5))
* **firmware:** keep literal-pool constants that competing SVD peripherals cover ([505fc0c](https://github.com/morluto/rea/commit/505fc0cdb79b89bc0fb179d399b49ee5e5adbac8))
* **firmware:** name a phandle two nodes declare instead of resolving it silently ([#14119](https://github.com/morluto/rea/issues/14119)) ([bbc3699](https://github.com/morluto/rea/commit/bbc369979b3126e8ee311460fe1a92879055b0cf))
* **firmware:** recheck decoded member source on completion ([#15211](https://github.com/morluto/rea/issues/15211)) ([78c6d4c](https://github.com/morluto/rea/commit/78c6d4c5a862c8cad8fd74cb74d5bf10bb522731))
* **fit:** account for legacy external devicetree alignment ([68a7ab7](https://github.com/morluto/rea/commit/68a7ab70cfe2cde8470906dfb9d542172e99756a))
* **fit:** report bytes after the image data as unknown coverage ([c75b676](https://github.com/morluto/rea/commit/c75b6766376fd3adbc5bc72785e7801c2407c5e8)), refs [#16230](https://github.com/morluto/rea/issues/16230)
* **fit:** require exact external image padding ([46e92e2](https://github.com/morluto/rea/commit/46e92e2b64b4c7e870d51056b9e7e5fecf734f54))
* **frida:** recover detached sessions and report why Frida detached them ([#15357](https://github.com/morluto/rea/issues/15357)) ([4d84c69](https://github.com/morluto/rea/commit/4d84c6919f25880e5032c378b7060610597d7d76))
* **ghidra:** close rejected shared startup once ([#15399](https://github.com/morluto/rea/issues/15399)) ([517e949](https://github.com/morluto/rea/commit/517e949f547db33b4bc3af5a2d428d3371b211f1))
* **ghidra:** explain Windows P0 database edit limits ([#15225](https://github.com/morluto/rea/issues/15225)) ([2203740](https://github.com/morluto/rea/commit/220374038be5c7fedb465d81ba21b2c8a2886651))
* **ghidra:** refuse Xtensa ELF unless .xtensa.info declares PC-relative literals ([#16664](https://github.com/morluto/rea/issues/16664)) ([782b12a](https://github.com/morluto/rea/commit/782b12a8260d48787d63d549f847625f00ea6850))
* **ghidra:** use host transport defaults for direct clients ([#6410](https://github.com/morluto/rea/issues/6410)) ([54a700e](https://github.com/morluto/rea/commit/54a700e18c1973ab1965d38f36499504ec094730))
* **glb:** preserve JSON chunk read failures ([#15181](https://github.com/morluto/rea/issues/15181)) ([e9d024a](https://github.com/morluto/rea/commit/e9d024af7784624f291c2f68241d190efcc57cac))
* **guidance:** report an oversized guide file as over its allowance ([#15568](https://github.com/morluto/rea/issues/15568)) ([a1a0f42](https://github.com/morluto/rea/commit/a1a0f4287cc8e9ee8e4d0f8b3f23269f3696dc3e))
* **hopper:** clarify publisher verification failures ([aeea7c2](https://github.com/morluto/rea/commit/aeea7c25ede5c5e6b16198e60c0eb0475ff6f5d8))
* **hopper:** derive cancel and timeout outcomes from one request stage ([#15354](https://github.com/morluto/rea/issues/15354)) ([9258370](https://github.com/morluto/rea/commit/9258370c14e8dd5ea11b4c9aa57843e65bd72dd9))
* **ida:** bound each MCP HTTP reply message like stdio frames ([#15436](https://github.com/morluto/rea/issues/15436)) ([184e371](https://github.com/morluto/rea/commit/184e371e04d434b390b8e9b4af5a4b4212b8440b))
* **ida:** list each xref source address once ([#15441](https://github.com/morluto/rea/issues/15441)) ([f559766](https://github.com/morluto/rea/commit/f559766c551fd630966dfad0c3d908fcc1f209ce))
* **iso9660:** read a directory record whose identifier padding byte is not zero ([#15020](https://github.com/morluto/rea/issues/15020)) ([72b74f0](https://github.com/morluto/rea/commit/72b74f090f3cfc78fc3a911609d3ab15456e127a))
* **iso9660:** read a directory record's data length from its little-endian half ([#14801](https://github.com/morluto/rea/issues/14801)) ([244147a](https://github.com/morluto/rea/commit/244147a2a015961273b62853cc840e5cfa5b74b7))
* **javascript:** explain relation omissions at semantic node ceilings ([#15295](https://github.com/morluto/rea/issues/15295)) ([e8419ac](https://github.com/morluto/rea/commit/e8419acaf51eeeda942f7e721f633c14158b0dfb))
* **javascript:** name callables assigned to static properties ([#15297](https://github.com/morluto/rea/issues/15297)) ([4489924](https://github.com/morluto/rea/commit/44899242654699f2f0f7a7f85f2fc1a9a37efc4e))
* **javascript:** recover webpack chunks with array module tables ([#13829](https://github.com/morluto/rea/issues/13829)) ([aeca62b](https://github.com/morluto/rea/commit/aeca62b117abc3b9677ad3f9384749e2339994a3))
* **javascript:** resolve Electron paths held in definite constants ([#9540](https://github.com/morluto/rea/issues/9540)) ([fafde7b](https://github.com/morluto/rea/commit/fafde7b243fae4ef808d6cbe13780420536721d5))
* **javascript:** retain import edges through cyclic mutation aliases ([#15279](https://github.com/morluto/rea/issues/15279)) ([eeba69c](https://github.com/morluto/rea/commit/eeba69c9aae30c4cbd36426a042ccf44ec9d1216))
* **javascript:** scope candidate this event receivers ([#4656](https://github.com/morluto/rea/issues/4656)) ([1794085](https://github.com/morluto/rea/commit/17940852ed2a3123e950e3a8f085ad1fc00ee52d))
* **javascript:** scope the missing-listener rule to proven Node emitters ([#8663](https://github.com/morluto/rea/issues/8663)) ([7bedbcb](https://github.com/morluto/rea/commit/7bedbcb6f6a9c6f556ed581047d48898cecfcc2c))
* **json:** classify JSON input heap headroom and string-ceiling refusals ([#14949](https://github.com/morluto/rea/issues/14949)) ([6c7dffc](https://github.com/morluto/rea/commit/6c7dffc59b970fcfae023af3171d92ee0ac50f94))
* **limits:** report a limit requirement only when the reader knows it ([#15685](https://github.com/morluto/rea/issues/15685)) ([4c31595](https://github.com/morluto/rea/commit/4c3159568c79b616a0295359921f39a774fd0adf))
* **limits:** report details.limit for pyc budget refusals ([#14386](https://github.com/morluto/rea/issues/14386)) ([52b3358](https://github.com/morluto/rea/commit/52b3358f7e9abb8d2655b0bc66ed35c5fc539842))
* **linux:** decode unsigned glibc utmp seconds explicitly ([b56f5d3](https://github.com/morluto/rea/commit/b56f5d32e631f5093f337ce14279c10493ba378f))
* **macos-pkg:** retain cpio hard-link contents ([#15157](https://github.com/morluto/rea/issues/15157)) ([76cb664](https://github.com/morluto/rea/commit/76cb6645be39cf3844f7a8bb4568b02d8a713595))
* **managed:** read an omitted path from the open target, not a remembered selection ([#15345](https://github.com/morluto/rea/issues/15345)) ([87dcb53](https://github.com/morluto/rea/commit/87dcb534ba4f684c98a93333a4388e849a66025e))
* **managed:** refuse contradictory reconstruction imports at admission ([#15438](https://github.com/morluto/rea/issues/15438)) ([5a0ab31](https://github.com/morluto/rea/commit/5a0ab318128dc61ab67dd6384450a68c7d0d6546))
* **maven:** read POMs in their declared XML encoding ([e2fce6b](https://github.com/morluto/rea/commit/e2fce6bb6c99d090bd9e0eb5ad958e653e9b6451)), refs [#15664](https://github.com/morluto/rea/issues/15664)
* **mcp:** admit declared hosts on a loopback HTTP bind ([#15439](https://github.com/morluto/rea/issues/15439)) ([b26c2dd](https://github.com/morluto/rea/commit/b26c2ddd57a5ff94135167ea1ee67d6f86a89685))
* **mcp:** serve input rules agents need within every client's schema budget ([#15393](https://github.com/morluto/rea/issues/15393)) ([bdba620](https://github.com/morluto/rea/commit/bdba620af3dff0bcfac837dc89e9d1c445a6dc6d))
* **mcp:** serve refinement-only input rules agents need before the first call ([#15437](https://github.com/morluto/rea/issues/15437)) ([d958391](https://github.com/morluto/rea/commit/d958391201835383212d0fef6b5166c4056a2b04)), refs [#15311](https://github.com/morluto/rea/issues/15311)
* **model:** report a file that is not a model as unrecognized ([#15444](https://github.com/morluto/rea/issues/15444)) ([6dae75e](https://github.com/morluto/rea/commit/6dae75eae040ef819c16a326a00a94c3e5662d69))
* **native:** bound read_bytes to what a minimum MCP response delivers ([#15583](https://github.com/morluto/rea/issues/15583)) ([21a5122](https://github.com/morluto/rea/commit/21a5122a9aea69809380d0920582f2173fbdd901))
* **native:** honor cancellation during PE alias expansion ([#9063](https://github.com/morluto/rea/issues/9063)) ([7dc0356](https://github.com/morluto/rea/commit/7dc03565311e11401e19e9730ff2c7dd3a907ee3))
* **native:** keep inspect_macho usable when dyld_info rejects the chained-fixups seg_count ([#15147](https://github.com/morluto/rea/issues/15147)) ([c552392](https://github.com/morluto/rea/commit/c5523922480e7a9e13c7a4732a45e22ed656d2f5))
* **nds:** bind file names to disjoint FNT subtables ([#15178](https://github.com/morluto/rea/issues/15178)) ([6053481](https://github.com/morluto/rea/commit/6053481d47c518af7de8e6a88a3579f1f95e7851))
* **nds:** report unreachable file name directories ([#15192](https://github.com/morluto/rea/issues/15192)) ([c73940a](https://github.com/morluto/rea/commit/c73940aa722d9532f018f226c67cad49d38fab67))
* **nro:** exclude ASET header bytes from asset ranges ([#15185](https://github.com/morluto/rea/issues/15185)) ([c91c504](https://github.com/morluto/rea/commit/c91c504089557f048b72989c632f504954757d46))
* **oci:** keep unobserved directory identity unknown ([#15164](https://github.com/morluto/rea/issues/15164)) ([e98a1e6](https://github.com/morluto/rea/commit/e98a1e66ef231743144911e4dfd136bd7ad65f3f))
* **oci:** recognize Docker foreign layers ([#15676](https://github.com/morluto/rea/issues/15676)) ([abada9b](https://github.com/morluto/rea/commit/abada9bc76d4fef2bdb9ca90d2ad203b861bc22f))
* **ogg:** accept compatible OpusHead minor versions ([#16009](https://github.com/morluto/rea/issues/16009)) ([2a96f92](https://github.com/morluto/rea/commit/2a96f92293bb0916c994bf0a24a44686419cbae2))
* **ogg:** require OpusTags before classifying audio ([#15972](https://github.com/morluto/rea/issues/15972)) ([6dee08c](https://github.com/morluto/rea/commit/6dee08cdd1f0bf04301d5041a180537387824345))
* **packages:** report the declared ZIP entry total in entry-count refusals ([#15634](https://github.com/morluto/rea/issues/15634)) ([0f1bedc](https://github.com/morluto/rea/commit/0f1bedc65a1766787fb537922891da7c350147d2))
* **paths:** keep console device extensions nonportable ([8f3878c](https://github.com/morluto/rea/commit/8f3878cc11413a9091a02e05b1116c0970969908))
* **paths:** reject dotted console device names for portability ([#15220](https://github.com/morluto/rea/issues/15220)) ([8f3878c](https://github.com/morluto/rea/commit/8f3878cc11413a9091a02e05b1116c0970969908))
* **paths:** reject Windows console device names ([#14972](https://github.com/morluto/rea/issues/14972)) ([4ca43e2](https://github.com/morluto/rea/commit/4ca43e2cb20f0edd86cdbf315a9c99c7b9b87468))
* **pe:** deliver inspect_pe_imports and inspect_pe_resources within the agent result budget ([#15687](https://github.com/morluto/rea/issues/15687)) ([925dce1](https://github.com/morluto/rea/commit/925dce1ded628af7770fd5e9e72a747e09c92857))
* **process:** accept legal characters in Windows batch paths ([#15128](https://github.com/morluto/rea/issues/15128)) ([9d5c5f6](https://github.com/morluto/rea/commit/9d5c5f687d66e6da45e9bea552b64bc48c8ec629))
* **process:** compare Windows server paths by native realpath ([#15044](https://github.com/morluto/rea/issues/15044)) ([60de294](https://github.com/morluto/rea/commit/60de294646b7a2fa2d651a78e092ffbdb82f7175))
* **process:** report denied inspection as typed cleanup failures ([#9261](https://github.com/morluto/rea/issues/9261)) ([f5055cd](https://github.com/morluto/rea/commit/f5055cd2ed46a6d3bab28e8f90d82fd9381a5dbe))
* **release:** bind every publication preflight to its target branch ([#15232](https://github.com/morluto/rea/issues/15232)) ([8c34914](https://github.com/morluto/rea/commit/8c3491439edefc9492457989d3a13f77fbd16b2c))
* **release:** confirm npm absence with an exact-version lookup ([#15233](https://github.com/morluto/rea/issues/15233)) ([fbb113b](https://github.com/morluto/rea/commit/fbb113b0d0a15f762ad9492e3c4953b5f5297b60))
* **release:** recover verified versions after npm advances ([#15234](https://github.com/morluto/rea/issues/15234)) ([4886a40](https://github.com/morluto/rea/commit/4886a406f9c86f7a286ea20cc1a9b46c2bfd3913))
* **resources:** refuse Windows names ending in a dot or space ([#15653](https://github.com/morluto/rea/issues/15653)) ([61f1ded](https://github.com/morluto/rea/commit/61f1dede46378364c6b182a192fa793a5f9258b4))
* **rizin:** report close during server shutdown as an owner-closed cancellation ([#15440](https://github.com/morluto/rea/issues/15440)) ([34f6ac1](https://github.com/morluto/rea/commit/34f6ac1ec3d993385fbb8e9dab3e59422e06e6b8))
* **screenshots:** report the PNG comparison memory allowance ([#15217](https://github.com/morluto/rea/issues/15217)) ([6ec105b](https://github.com/morluto/rea/commit/6ec105be6df5223494ce440a799a18bc3ddf0a38))
* **session:** declare, admit and advertise the open-target prerequisite through one owner ([#15356](https://github.com/morluto/rea/issues/15356)) ([402ce20](https://github.com/morluto/rea/commit/402ce20b807231efc9b7f209360aed158c4adc5f))
* **session:** never overwrite the open target with a snapshot or bundle ([#15449](https://github.com/morluto/rea/issues/15449)) ([82613c0](https://github.com/morluto/rea/commit/82613c0aceb755e2f69f346f0e8e947514689542))
* **settings:** refuse unknown inspect_analysis_settings operations ([d5cf615](https://github.com/morluto/rea/commit/d5cf615e920331c5f5dacc874644b30c364b20fa))
* **setup:** derive client deadlines from one record per client ([#15371](https://github.com/morluto/rea/issues/15371)) ([089dfa3](https://github.com/morluto/rea/commit/089dfa3a8b29a745457dfafdcdb4c933380a698c))
* **setup:** do not persist versioned launcher paths ([#15123](https://github.com/morluto/rea/issues/15123)) ([92c61a7](https://github.com/morluto/rea/commit/92c61a7c61a3ceed0e58ea22f60a3b7991e63eb1))
* **setup:** follow the registration Copilot, Codex, and Kiro load ([#15230](https://github.com/morluto/rea/issues/15230)) ([061239a](https://github.com/morluto/rea/commit/061239a5defbba8062189d73b85f2f9fd8396556))
* **setup:** honor OpenCode system, managed and policy configuration ([#15081](https://github.com/morluto/rea/issues/15081)) ([2afad5b](https://github.com/morluto/rea/commit/2afad5b789cd872a086289014535d544f34727a8))
* **setup:** keep Hopper advice and plans off hosts without Hopper ([#15635](https://github.com/morluto/rea/issues/15635)) ([2271e21](https://github.com/morluto/rea/commit/2271e21a0071c8a6c529f75e3338d76ec07f2f73))
* **setup:** name the analysis tool to add and explain missing tools ([#17297](https://github.com/morluto/rea/issues/17297)) ([fbd8952](https://github.com/morluto/rea/commit/fbd895281c3c8e0c943bdee767a871f2a0bd8fe3))
* **setup:** name the detected host when Hopper setup does not apply ([#14449](https://github.com/morluto/rea/issues/14449)) ([57d817c](https://github.com/morluto/rea/commit/57d817cca3a3d7dbfd6f76d7046dec782476739f))
* **setup:** name the next step after setup and preselect detected agents ([#17237](https://github.com/morluto/rea/issues/17237)) ([308e7ab](https://github.com/morluto/rea/commit/308e7aba3005f647f9b401f63f0c389cd54889f9))
* **setup:** own bare rea only when PATH resolves to this package ([#15046](https://github.com/morluto/rea/issues/15046)) ([7915d15](https://github.com/morluto/rea/commit/7915d159387b14c1275d303aa27457d8da1fdef8))
* **setup:** own REA scripts when the registered Node path is gone ([#15281](https://github.com/morluto/rea/issues/15281)) ([4b19f28](https://github.com/morluto/rea/commit/4b19f283d349cfa32589122635a084e9d87067f4))
* **setup:** recognize path-qualified cmd.exe and npm rea.cmd shims ([#15045](https://github.com/morluto/rea/issues/15045)) ([130243a](https://github.com/morluto/rea/commit/130243a7c1cba11789c0b975f129432c9f4d4127))
* **setup:** repair npx registrations after the npx cache is pruned ([#15249](https://github.com/morluto/rea/issues/15249)) ([3ab956b](https://github.com/morluto/rea/commit/3ab956b3273b2dfadd40cc99a10e082c24fe768a))
* **setup:** show a plain review of setup changes ([#17241](https://github.com/morluto/rea/issues/17241)) ([48eaa07](https://github.com/morluto/rea/commit/48eaa07b8286457794c7fe09a989848db650057c))
* **tar:** account for retained pax owner names ([#15195](https://github.com/morluto/rea/issues/15195)) ([2f01f65](https://github.com/morluto/rea/commit/2f01f653cee86e3544f0e8fb892453c024d7e32d))
* **target:** name the raw-binary load when no route recognizes a header ([630ce39](https://github.com/morluto/rea/commit/630ce39c220228209b9feb48afaf2bcd0da731ce)), refs [#15319](https://github.com/morluto/rea/issues/15319)
* **tar:** read archives with binary extended attributes ([#15431](https://github.com/morluto/rea/issues/15431)) ([4d183de](https://github.com/morluto/rea/commit/4d183de844e88353f846d71f97ad4560498de267))
* **tar:** recognize gzip archives with long comments ([#16188](https://github.com/morluto/rea/issues/16188)) ([0a71a25](https://github.com/morluto/rea/commit/0a71a25e4d22d1d5e3f2e0e5202dddd20bb77617))
* **test:** verify retained worker checkpoints on cancellation ([#16815](https://github.com/morluto/rea/issues/16815)) ([819ecf1](https://github.com/morluto/rea/commit/819ecf1ad425c3cec29a59d64559258cc04ead92))
* **ubi:** bound smaller-grid probe memoization ([#15168](https://github.com/morluto/rea/issues/15168)) ([9ab90fd](https://github.com/morluto/rea/commit/9ab90fd7f0bea8090f0e35ce0518abdfca00d9be))
* **ubi:** report unknown coverage for conflicting volume tables ([#16233](https://github.com/morluto/rea/issues/16233)) ([a143031](https://github.com/morluto/rea/commit/a143031b8f5c22472e737bf05c35a6d0bc0167e0))
* **uefi:** name the output budget and depth limit that stopped extraction ([#15434](https://github.com/morluto/rea/issues/15434)) ([9b471ab](https://github.com/morluto/rea/commit/9b471ab6cad24dc192bdf8c02e4a190e267cf99e)), refs [#15343](https://github.com/morluto/rea/issues/15343)
* **unknowns:** include current revision in duplicate refusals ([a25558c](https://github.com/morluto/rea/commit/a25558c24e47dd2ea316058436d339df6277f471))
* **update:** drain output after progress destination closes ([#4894](https://github.com/morluto/rea/issues/4894)) ([4904619](https://github.com/morluto/rea/commit/490461938bd92cea88a8e17c48c7dde2a76f67cb))
* **update:** report Frida native module readiness ([#7216](https://github.com/morluto/rea/issues/7216)) ([b0a910b](https://github.com/morluto/rea/commit/b0a910b8f4d2483528e382d54f9742af7c7ec28d))
* **update:** report Frida readiness after verified updates ([b0a910b](https://github.com/morluto/rea/commit/b0a910b8f4d2483528e382d54f9742af7c7ec28d))
* **views:** refuse an unsupported parent's view kind and name evidence-json ([#15535](https://github.com/morluto/rea/issues/15535)) ([2f92d26](https://github.com/morluto/rea/commit/2f92d2699bf9e61ce9844b6b989cb33e963e5cf7))
* **views:** size evidence-json pages to the effective agent result budget ([#15638](https://github.com/morluto/rea/issues/15638)) ([62e7c0b](https://github.com/morluto/rea/commit/62e7c0b05018b282ed5b3c20345e2d178401a5c0))
* **website:** format the homepage intro ([#17166](https://github.com/morluto/rea/issues/17166)) ([e119ebc](https://github.com/morluto/rea/commit/e119ebcfebdbaa0ae19cb9e5748bd14bea0f24d1))
* **website:** redraw the site icon so it reads clearly in browser tabs ([22e5dd2](https://github.com/morluto/rea/commit/22e5dd25dbc98158e2a5a2c140b91ac4c937c5ec))
* **website:** stop the header links shifting after each page loads ([#17175](https://github.com/morluto/rea/issues/17175)) ([47cd5e5](https://github.com/morluto/rea/commit/47cd5e58f302a56a62981d5a41f9a9926d76629f))
* **windows:** name the stale native artifact's version and its recovery ([#16741](https://github.com/morluto/rea/issues/16741)) ([a02a982](https://github.com/morluto/rea/commit/a02a982b2d253584b78183a0a52713985a77d60e))
* **windows:** reject native addons with unusable delay-import tables ([#15216](https://github.com/morluto/rea/issues/15216)) ([608378c](https://github.com/morluto/rea/commit/608378c3112d146d6256653ceb3977932ffebd14))
* **windows:** report the ACE count a private DACL check observed ([#14450](https://github.com/morluto/rea/issues/14450)) ([0985a6b](https://github.com/morluto/rea/commit/0985a6b053ae65932cf718040bd3b660a7a75bd5))
* **yara:** resolve the yara command before copying the scanned file ([#15386](https://github.com/morluto/rea/issues/15386)) ([77ba430](https://github.com/morluto/rea/commit/77ba430ffb8518709d7894302b03ba9f2ad7bddc))


### Performance Improvements

* **analysis-view:** bound JavaScript fact group sorting for small pages ([#15265](https://github.com/morluto/rea/issues/15265)) ([72d2b74](https://github.com/morluto/rea/commit/72d2b749459819adf7fd20b4cf3db70f717f7c53))
* **analysis-view:** count JavaScript fact group nodes without retaining ID sets ([#15261](https://github.com/morluto/rea/issues/15261)) ([88eaed6](https://github.com/morluto/rea/commit/88eaed6fa7401fbdbadcfab8d06cb8a13156c948))
* **analysis-view:** reuse the owner's sealed JavaScript result without a graph walk ([#16864](https://github.com/morluto/rea/issues/16864)) ([7b1d174](https://github.com/morluto/rea/commit/7b1d1749e6d76a700e2ed0df8c65c5e06f113d50))
* **analysis-view:** stream indexed JavaScript fact matches in graph order ([#15267](https://github.com/morluto/rea/issues/15267)) ([f7bfa77](https://github.com/morluto/rea/commit/f7bfa770f35c539bce0f5d4a4fe896c19738ba80))
* **apple:** build only the requested asset catalog page ([#14032](https://github.com/morluto/rea/issues/14032)) ([525b766](https://github.com/morluto/rea/commit/525b766213a4a44c0a9a0a8924e9a8189b166d8b))
* **artifacts:** defer unrelated modules during CLI inspection ([#15268](https://github.com/morluto/rea/issues/15268)) ([f9053a2](https://github.com/morluto/rea/commit/f9053a26ec6f84f24fc26248469497cc28eb05cc))
* **artifacts:** isolate offline session composition from deep providers ([#15194](https://github.com/morluto/rea/issues/15194)) ([aa01be1](https://github.com/morluto/rea/commit/aa01be1d0d5b333ce659024e5627455ca38cb1fa))
* **artifacts:** verify and decode journal header pages in one pass ([#15835](https://github.com/morluto/rea/issues/15835)) ([76c4e7f](https://github.com/morluto/rea/commit/76c4e7fa184c5749682dc076ba5b02c0f9b6e898))
* **audit:** avoid copying complete log lines ([#15184](https://github.com/morluto/rea/issues/15184)) ([2910817](https://github.com/morluto/rea/commit/291081729c2dd7565e0518687923a9f265ab0e49))
* **ci:** confirm test-only macOS selection on Linux ([#15203](https://github.com/morluto/rea/issues/15203)) ([c12177c](https://github.com/morluto/rea/commit/c12177ce0dec26450538c6c7d71e04a345006780))
* **ci:** narrow the Android metadata checkout ([#15794](https://github.com/morluto/rea/issues/15794)) ([38a0750](https://github.com/morluto/rea/commit/38a075041b469ea31ad3a59dffc05bc56e38bed1))
* **ci:** narrow the Windows native build checkout ([#15854](https://github.com/morluto/rea/issues/15854)) ([f5a5e70](https://github.com/morluto/rea/commit/f5a5e7024b0eab3ed0b2afe8cdc44e27afaf1547))
* **ci:** narrow the Windows NativeAOT fixture checkout ([#15462](https://github.com/morluto/rea/issues/15462)) ([6a06b3d](https://github.com/morluto/rea/commit/6a06b3defa2899057fe95901d33fb23b6bdcb047))
* **ci:** summarize coverage on qualification shards ([#15145](https://github.com/morluto/rea/issues/15145)) ([4446a71](https://github.com/morluto/rea/commit/4446a71d705d840c4d4cf2a1a864e200d02ff520))
* **cli:** isolate JavaScript application command startup ([#15209](https://github.com/morluto/rea/issues/15209)) ([bb3bf13](https://github.com/morluto/rea/commit/bb3bf139ea211b074550b7fa0f37346990541102))
* **cli:** reuse encoded Markdown table cells ([#16326](https://github.com/morluto/rea/issues/16326)) ([3132c9a](https://github.com/morluto/rea/commit/3132c9a88b648a1d3246552142ea3e94dfcfffdd))
* **contracts:** shorten the shared detail parameter description ([#16823](https://github.com/morluto/rea/issues/16823)) ([4e93e5a](https://github.com/morluto/rea/commit/4e93e5a8d6c2819e63ed9da278370aff802ad7cc))
* **delivery:** skip retaining failures that embed Evidence the ledger just refused ([#16844](https://github.com/morluto/rea/issues/16844)) ([486eab8](https://github.com/morluto/rea/commit/486eab84775537a1d7fcff88f26af9decd6ba050))
* **evidence:** bound investigation closure worklist by depth ([#15193](https://github.com/morluto/rea/issues/15193)) ([62a4ac4](https://github.com/morluto/rea/commit/62a4ac4a1ce54fc7ff6a32c74322a7fc93bf824c))
* **evidence:** bound link inspection frontier by records ([#15189](https://github.com/morluto/rea/issues/15189)) ([ba90eb2](https://github.com/morluto/rea/commit/ba90eb225510c1342c7513754e62d1139d73f472))
* **evidence:** bound temporary storage for filtered unknown pages ([#15747](https://github.com/morluto/rea/issues/15747)) ([8dc37bf](https://github.com/morluto/rea/commit/8dc37bfceae255e465f627c91431a72c33dee7cd))
* **evidence:** inspect retained records without building a bundle ([#15219](https://github.com/morluto/rea/issues/15219)) ([5f15fdf](https://github.com/morluto/rea/commit/5f15fdf457a890a149cbe574cce96e32422c1904))
* **evidence:** resume oversized JSON paging across requests ([#15752](https://github.com/morluto/rea/issues/15752)) ([afd746f](https://github.com/morluto/rea/commit/afd746fba4e148b98cabc54c8e20728ad25a35fa))
* **evidence:** retain snapshots across duplicate imports ([#15186](https://github.com/morluto/rea/issues/15186)) ([ea9dad0](https://github.com/morluto/rea/commit/ea9dad0039df6a50f09eb53251e10f7392e60313))
* **evidence:** use ledger lookups for exact record selection ([#15221](https://github.com/morluto/rea/issues/15221)) ([d99b510](https://github.com/morluto/rea/commit/d99b51051c09f1e13dd430151ec78bac9b036555))
* **firmware:** measure each literal-pool peripheral name once ([3d41ed7](https://github.com/morluto/rea/commit/3d41ed79acb270fd673fa69d5adefbceadcd9f4f))
* **go:** size quoted build-info decoding to the field ([#15445](https://github.com/morluto/rea/issues/15445)) ([ebffd53](https://github.com/morluto/rea/commit/ebffd53a8970c810f376ebad19d6f7f5a0eee383))
* **mcp:** complete retained Evidence without rebuilding bundles ([#15210](https://github.com/morluto/rea/issues/15210)) ([891a999](https://github.com/morluto/rea/commit/891a999a127e47c93a53de817a4953f799364a6c))
* **mcp:** measure and serialize retained Evidence in one pass ([#15749](https://github.com/morluto/rea/issues/15749)) ([bde7ff5](https://github.com/morluto/rea/commit/bde7ff59e55c1f5c18f522e633a8a2f4b0fe5b35))
* **n64:** stream ROM byte-order normalization ([#15179](https://github.com/morluto/rea/issues/15179)) ([2b1f078](https://github.com/morluto/rea/commit/2b1f078f4dc5d64ab97e2bf76d56c3e46f0de7fb))
* **png:** dispatch reconstruction filters once per scanline ([901d9a1](https://github.com/morluto/rea/commit/901d9a188efc96fb726c338d2820334a36ba8f7d))
* **png:** reconstruct scanlines with one filter dispatch ([#11818](https://github.com/morluto/rea/issues/11818)) ([901d9a1](https://github.com/morluto/rea/commit/901d9a188efc96fb726c338d2820334a36ba8f7d))
* **png:** reuse inflated scanline storage in screenshot comparisons ([6af7a04](https://github.com/morluto/rea/commit/6af7a04dd9661c65ca64648e17c9e117dc00cc77))
* **png:** reuse scanline storage in screenshot comparisons ([#15215](https://github.com/morluto/rea/issues/15215)) ([6af7a04](https://github.com/morluto/rea/commit/6af7a04dd9661c65ca64648e17c9e117dc00cc77))
* **source-maps:** reuse the codec across MCP calls ([#15748](https://github.com/morluto/rea/issues/15748)) ([700bd09](https://github.com/morluto/rea/commit/700bd0952f2200b9a094350760589817f760fad8))
* **zip:** use the bundled decoder for small deflated members ([#15753](https://github.com/morluto/rea/issues/15753)) ([b67c7b0](https://github.com/morluto/rea/commit/b67c7b0eca9c28bafad5bd57c77773c1b8eedc43))


### Code Refactoring

* **adb:** share paged listing result fields ([#17069](https://github.com/morluto/rea/issues/17069)) ([521d31a](https://github.com/morluto/rea/commit/521d31ab5cfa7f51b911298d880f12080e3cedd3))
* **adb:** share parsed package fields ([#17036](https://github.com/morluto/rea/issues/17036)) ([ca665ed](https://github.com/morluto/rea/commit/ca665ed83fdf512d08b4e486e0803f6af17d0680))
* **analysis-view:** derive firmware summary from report schema ([#16346](https://github.com/morluto/rea/issues/16346)) ([744ed63](https://github.com/morluto/rea/commit/744ed63c1b30439e695905ed861b05bcffd4091d))
* **analysis-view:** derive manifest JSON type names ([#17185](https://github.com/morluto/rea/issues/17185)) ([1925dd8](https://github.com/morluto/rea/commit/1925dd8436eb2730d64e52dfa081611ed2036397))
* **analysis-view:** pick the firmware-mmio page context from the report schema ([78fed40](https://github.com/morluto/rea/commit/78fed40e50749be0f18a18f8178d5fb41dd4f45d))
* **analysis-view:** project native observation rows directly ([#16351](https://github.com/morluto/rea/issues/16351)) ([f9e3634](https://github.com/morluto/rea/commit/f9e363435f2749c7158d9ffc79d8ffa7c5693639))
* **analysis-view:** reuse Devicetree page selection ([#16096](https://github.com/morluto/rea/issues/16096)) ([9880145](https://github.com/morluto/rea/commit/9880145c572f156879fe0599d6be63f850ff041c))
* **analysis-view:** reuse optional IL2CPP metadata filters ([#16488](https://github.com/morluto/rea/issues/16488)) ([289f6bc](https://github.com/morluto/rea/commit/289f6bcda6c7e8ea10f7c1cf4ffb03ae6e0dfc90))
* **analysis-view:** reuse read identity fields ([#17074](https://github.com/morluto/rea/issues/17074)) ([4b5894c](https://github.com/morluto/rea/commit/4b5894ccfff1640eafe317f737b46d1271b779de))
* **analysis-view:** reuse retained load-image collections ([#16197](https://github.com/morluto/rea/issues/16197)) ([b2ff7b0](https://github.com/morluto/rea/commit/b2ff7b01105f920eca21e2fa4af6894807177ff0))
* **analysis-view:** reuse state list query page fields ([#17083](https://github.com/morluto/rea/issues/17083)) ([56a03e3](https://github.com/morluto/rea/commit/56a03e349b36a70cc0e84120708aa7aeb4ef8aa1))
* **analysis-view:** seal selected projections once ([#16651](https://github.com/morluto/rea/issues/16651)) ([f31b2e1](https://github.com/morluto/rea/commit/f31b2e14b2c93a9b40ee2983e59e668abe7701c1))
* **analysis-view:** share capture facet page schemas ([#16607](https://github.com/morluto/rea/issues/16607)) ([13e1ad9](https://github.com/morluto/rea/commit/13e1ad95686a248c8c4fb775ee026db872079029))
* **analysis-view:** share endpoint comparison filters ([#16637](https://github.com/morluto/rea/issues/16637)) ([a6d1b6c](https://github.com/morluto/rea/commit/a6d1b6c5eddfe1651094d9f6fb21d2b3cd9adc6c))
* **analysis-view:** share JavaScript fact selection ([#16164](https://github.com/morluto/rea/issues/16164)) ([69d68e2](https://github.com/morluto/rea/commit/69d68e2b504b64e1c1fce5a00e097558c9bbaa90))
* **analysis-view:** share optional metadata filter sets ([#16489](https://github.com/morluto/rea/issues/16489)) ([dcfa720](https://github.com/morluto/rea/commit/dcfa7201e5b2ba52815c878acf3260600c60291a))
* **analysis-view:** share required Protobuf page fields ([#16087](https://github.com/morluto/rea/issues/16087)) ([f910b59](https://github.com/morluto/rea/commit/f910b59e58e8f8cf6257a3a191f89f91f10f6e03))
* **analysis-view:** share retained capture facet paging ([#16189](https://github.com/morluto/rea/issues/16189)) ([ac37460](https://github.com/morluto/rea/commit/ac37460f8e964dc01aaa1c236eee50f7029c8529))
* **analysis-view:** share retained evidence examples ([#16628](https://github.com/morluto/rea/issues/16628)) ([59c4723](https://github.com/morluto/rea/commit/59c4723e28c4efc78f1249f3f570abf6362b0f1b))
* **analysis-view:** share source-text result assembly ([#16343](https://github.com/morluto/rea/issues/16343)) ([663e48f](https://github.com/morluto/rea/commit/663e48fd73578f077c0f56e84805f27b1acbf500))
* **analysis:** reuse managed graph coverage ([#16419](https://github.com/morluto/rea/issues/16419)) ([63acffa](https://github.com/morluto/rea/commit/63acffaca4a46405236be4cd527aa0a138e49491))
* **analysis:** reuse one-shot operation type ([#17143](https://github.com/morluto/rea/issues/17143)) ([d006e2f](https://github.com/morluto/rea/commit/d006e2fa7f85444354ba7452d86462594287d61f))
* **analysis:** reuse repeated string content counts ([#17298](https://github.com/morluto/rea/issues/17298)) ([1075847](https://github.com/morluto/rea/commit/1075847fc32e1189454d549bec43d705fc9b0105))
* **analysis:** share browser transaction singleton selection ([#17474](https://github.com/morluto/rea/issues/17474)) ([6c6204e](https://github.com/morluto/rea/commit/6c6204efb66d4167801eddaac62dd8ec9b2773cf))
* **analysis:** share feature trace collection paging ([#16412](https://github.com/morluto/rea/issues/16412)) ([fd4c5aa](https://github.com/morluto/rea/commit/fd4c5aa1497d6bb7d30cb5a691e40d38cc9153f2))
* **analysis:** share Go and Rust metadata report readers ([#17494](https://github.com/morluto/rea/issues/17494)) ([71ab504](https://github.com/morluto/rea/commit/71ab50423e28b0b042aca2ad27b44b2a4169301b))
* **analysis:** share managed collection selection context ([#16387](https://github.com/morluto/rea/issues/16387)) ([cef2112](https://github.com/morluto/rea/commit/cef21127f7ff06fa2bcf8b598c0d5754389b8bbe))
* **analysis:** share mapping limitation representation ([#16394](https://github.com/morluto/rea/issues/16394)) ([0f3e495](https://github.com/morluto/rea/commit/0f3e4955ac26038d852049b25577f92f2b8fa1e0))
* **analysis:** share native view parent provenance ([#17489](https://github.com/morluto/rea/issues/17489)) ([01c2819](https://github.com/morluto/rea/commit/01c281979e0ed51d90226dec39d158917b59125b))
* **analysis:** share summary text clipping ([#17484](https://github.com/morluto/rea/issues/17484)) ([c7d1c7b](https://github.com/morluto/rea/commit/c7d1c7be76267f173ce6bb2f073da7a82a207f34))
* **analysis:** share summary view report admission ([#17502](https://github.com/morluto/rea/issues/17502)) ([a161603](https://github.com/morluto/rea/commit/a161603e67d768d0d72155e803f7d1f6e2628590))
* **analysis:** share unknown relationship endpoint construction ([#16377](https://github.com/morluto/rea/issues/16377)) ([8bb23fb](https://github.com/morluto/rea/commit/8bb23fb25170b471068c70432615c50999fc8b4f))
* **analysis:** share unknown return-field projection ([#16409](https://github.com/morluto/rea/issues/16409)) ([f7de74a](https://github.com/morluto/rea/commit/f7de74a2ac5791ac233f243fd3b6daffa98e8742))
* **android:** bound overload summary row projection ([#17531](https://github.com/morluto/rea/issues/17531)) ([72322f9](https://github.com/morluto/rea/commit/72322f9dfe14c7499c9eb255e3a1b3b860840677))
* **android:** centralize sparse image parse failures ([#17055](https://github.com/morluto/rea/issues/17055)) ([383f52b](https://github.com/morluto/rea/commit/383f52b3eb47f05bd79757597b4bccf2c5f25a12))
* **android:** classify runtime families with components ([#16630](https://github.com/morluto/rea/issues/16630)) ([dbd1495](https://github.com/morluto/rea/commit/dbd14959ca887d8ce7d2fd59f51dff0ab9373203))
* **android:** consolidate boot OS metadata decoding ([#16682](https://github.com/morluto/rea/issues/16682)) ([6bd33dc](https://github.com/morluto/rea/commit/6bd33dcc7f0626ab308939ec461338c6c30dace7))
* **android:** derive boot parser fields from defaults ([#17108](https://github.com/morluto/rea/issues/17108)) ([22e6fe1](https://github.com/morluto/rea/commit/22e6fe1d7c888853622243b0cef0428bfc7b8153))
* **android:** derive ProGuard report facts from schema ([#16660](https://github.com/morluto/rea/issues/16660)) ([246553a](https://github.com/morluto/rea/commit/246553a77982e863cb527b08812e4ba43a87410d))
* **android:** retain intent names in ordered sets ([#16748](https://github.com/morluto/rea/issues/16748)) ([f0f27af](https://github.com/morluto/rea/commit/f0f27af98b56acfe9c11393fc4d9063036e80d23))
* **android:** reuse legacy boot layout defaults ([#17254](https://github.com/morluto/rea/issues/17254)) ([27598a8](https://github.com/morluto/rea/commit/27598a8edaee131528dcb1b173ba2cd1fe0342c6))
* **android:** share boot component placement ([#16110](https://github.com/morluto/rea/issues/16110)) ([cccee45](https://github.com/morluto/rea/commit/cccee4500d1054355a1ca2e01f1332cdf61ef994))
* **android:** share boot image wide integer decoding ([#17025](https://github.com/morluto/rea/issues/17025)) ([3750bd8](https://github.com/morluto/rea/commit/3750bd83fda4b1633128aed865a747e6883efacd))
* **android:** share class member page selection ([#16620](https://github.com/morluto/rea/issues/16620)) ([2bcd26a](https://github.com/morluto/rea/commit/2bcd26a90330af2188c35b965815bf083ccbb27d))
* **android:** share decoded string child traversal ([#16743](https://github.com/morluto/rea/issues/16743)) ([3a7984c](https://github.com/morluto/rea/commit/3a7984c4189fde60dba20d395da486d2ee6ede37))
* **android:** share JADX summary record checks ([#17472](https://github.com/morluto/rea/issues/17472)) ([159433b](https://github.com/morluto/rea/commit/159433b869cc8be963aff572ccaa6c13df7d5506))
* **android:** share manifest partial-coverage updates ([#16883](https://github.com/morluto/rea/issues/16883)) ([0029579](https://github.com/morluto/rea/commit/00295795de79ed846f02458a29aa5642934ca722))
* **android:** share named member paging ([#15850](https://github.com/morluto/rea/issues/15850)) ([1f51cd9](https://github.com/morluto/rea/commit/1f51cd9adfe644ea9a174e85045b21c11c57517b))
* **android:** share OTA protobuf integer checks ([#17147](https://github.com/morluto/rea/issues/17147)) ([7d219eb](https://github.com/morluto/rea/commit/7d219eb4d6c7cf11c8c7103902ff5d75b62818c0))
* **android:** share OTA truncation results ([#17067](https://github.com/morluto/rea/issues/17067)) ([cdd16e7](https://github.com/morluto/rea/commit/cdd16e7d23e72722e017ac8f17d05888ef7afd52))
* **android:** share ProGuard ambiguity results ([#16297](https://github.com/morluto/rea/issues/16297)) ([827222b](https://github.com/morluto/rea/commit/827222b1fb0622ec75cb3cc876062337906b125e))
* **android:** share reference page assembly ([#16114](https://github.com/morluto/rea/issues/16114)) ([0f464dd](https://github.com/morluto/rea/commit/0f464ddd7e09f6e994980e162ffbc1acd53d3417))
* **android:** share sparse chunk range fields ([#16627](https://github.com/morluto/rea/issues/16627)) ([4173462](https://github.com/morluto/rea/commit/4173462fb0dbd4799626b8486b5e93f77bb140a7))
* **android:** share sparse output-size arithmetic ([#16949](https://github.com/morluto/rea/issues/16949)) ([27c2293](https://github.com/morluto/rea/commit/27c2293f01c537ed48e1ad747ad5ea8577e486a2))
* **android:** share super table record context ([#16010](https://github.com/morluto/rea/issues/16010)) ([a7c1206](https://github.com/morluto/rea/commit/a7c1206b5bfce9c78a37af9270f221b533aedf20))
* **android:** share the observed ProGuard member type ([#17553](https://github.com/morluto/rea/issues/17553)) ([80c09b2](https://github.com/morluto/rea/commit/80c09b2c7d751b9424c370b687c7c131337217cd))
* **api-contract:** share parser heap admission ([#15725](https://github.com/morluto/rea/issues/15725)) ([cacaefe](https://github.com/morluto/rea/commit/cacaefe8f827b6bc01ea511df04380a2bd410805))
* **api:** share OpenAPI view row selection ([#17448](https://github.com/morluto/rea/issues/17448)) ([417d567](https://github.com/morluto/rea/commit/417d5673afba03061304bbc33a60fb93b2c8fbc7))
* **apktool:** derive unavailable string counts from status ([#16130](https://github.com/morluto/rea/issues/16130)) ([727331e](https://github.com/morluto/rea/commit/727331ed9571f8afe640658d376cf9e224bf4c12))
* **apktool:** share decoded string table projection ([#16597](https://github.com/morluto/rea/issues/16597)) ([ce40316](https://github.com/morluto/rea/commit/ce40316185a3e11c85943449f04d0287f11a36a0))
* **apple-ips:** share lossless JSON container parsing ([#15730](https://github.com/morluto/rea/issues/15730)) ([3454894](https://github.com/morluto/rea/commit/34548945c5d20bf24a55c1bd058f1d55b2fd7291))
* **apple:** derive Interface Builder coverage from reasons ([#17226](https://github.com/morluto/rea/issues/17226)) ([f836351](https://github.com/morluto/rea/commit/f836351d966f7db3cbc37ae8151dd7dcd429504d))
* **apple:** derive Interface Builder graph truncation from coverage ([#16167](https://github.com/morluto/rea/issues/16167)) ([0722a52](https://github.com/morluto/rea/commit/0722a5291b7faf01218837058e4261e80a333b2d))
* **apple:** project macOS Distribution metadata directly ([#16688](https://github.com/morluto/rea/issues/16688)) ([aa6b6ea](https://github.com/morluto/rea/commit/aa6b6ea289ef9b7e1fa5ac752d5e75d0de20bd90))
* **apple:** resolve bundle content directories once ([#16046](https://github.com/morluto/rea/issues/16046)) ([fa7853d](https://github.com/morluto/rea/commit/fa7853d9a7555d882387dca0de65f0191d431f2e))
* **apple:** reuse asset catalog coverage defaults ([#15938](https://github.com/morluto/rea/issues/15938)) ([c3e73a8](https://github.com/morluto/rea/commit/c3e73a808c0113b89611dad28718d8a83fffd9f0))
* **apple:** reuse asset catalog record typing ([#16997](https://github.com/morluto/rea/issues/16997)) ([cdc40f3](https://github.com/morluto/rea/commit/cdc40f3f158974e383eb6c489ea0d280625e8ccf))
* **apple:** reuse installer XML record budget results ([#17005](https://github.com/morluto/rea/issues/17005)) ([49dde7e](https://github.com/morluto/rea/commit/49dde7e16a4785d8b07f4a08d3670d4a4b2d712b))
* **apple:** reuse keyed archive object class facts ([#17373](https://github.com/morluto/rea/issues/17373)) ([f776552](https://github.com/morluto/rea/commit/f77655285e64b3fe7c3c6da8e95784680fe75255))
* **apple:** reuse the catalog output byte count ([#17368](https://github.com/morluto/rea/issues/17368)) ([ec7c038](https://github.com/morluto/rea/commit/ec7c038355be073f4a245212a64fc426abe5d7be))
* **apple:** share asset rendition-name projection ([#16798](https://github.com/morluto/rea/issues/16798)) ([e27d75c](https://github.com/morluto/rea/commit/e27d75c44c55fcc4e150f9d60e0c5de59950e02c))
* **apple:** share bundle executable error handling ([#15869](https://github.com/morluto/rea/issues/15869)) ([0b24390](https://github.com/morluto/rea/commit/0b243905e47cda04688af82788e069680d32324c))
* **apple:** share bundle reader cleanup ownership ([#15865](https://github.com/morluto/rea/issues/15865)) ([2f19d05](https://github.com/morluto/rea/commit/2f19d0527a15fd9f2299ee673415b5c6010ebff6))
* **apple:** share Interface Builder decode coverage assembly ([#16198](https://github.com/morluto/rea/issues/16198)) ([a76b065](https://github.com/morluto/rea/commit/a76b065bd59469c48c8767e17afc693f32998341))
* **apple:** share Interface Builder edge endpoint resolution ([#16578](https://github.com/morluto/rea/issues/16578)) ([4dbc57d](https://github.com/morluto/rea/commit/4dbc57d25a9836c4557bf3cf3756ade49fcb1e40))
* **apple:** share keyed archive field traversal order ([#16992](https://github.com/morluto/rea/issues/16992)) ([ff9994f](https://github.com/morluto/rea/commit/ff9994f7ea22d7003efb79dba93d4d39b1aac68c))
* **apple:** share keyed archive hierarchy traversal ([#16095](https://github.com/morluto/rea/issues/16095)) ([69458f3](https://github.com/morluto/rea/commit/69458f3077e138696ded90e2a61984039bb51d48))
* **apple:** share macOS package compression vocabulary ([#16689](https://github.com/morluto/rea/issues/16689)) ([124d287](https://github.com/morluto/rea/commit/124d287a90cb72029eea80e08a91062f18de499a))
* **apple:** share missing bundle layout reporting ([#15757](https://github.com/morluto/rea/issues/15757)) ([6bb42af](https://github.com/morluto/rea/commit/6bb42af594bda51d61982d7b547658498bae8a4d))
* **apple:** share the asset catalog reader type ([#17164](https://github.com/morluto/rea/issues/17164)) ([96c5aef](https://github.com/morluto/rea/commit/96c5aef6156d1c73050d2fc14feb2196de3dfe2d))
* **apple:** share XAR table size limit results ([#17006](https://github.com/morluto/rea/issues/17006)) ([969b4e3](https://github.com/morluto/rea/commit/969b4e3859dd778e6ba73390f152734e9cc1705f))
* **application:** share paired retained Evidence examples ([#16631](https://github.com/morluto/rea/issues/16631)) ([f48a6ca](https://github.com/morluto/rea/commit/f48a6ca4f3829faf21675587b4b2b3f6e8a45f90))
* **architecture:** share ARM M-profile rows ([#17233](https://github.com/morluto/rea/issues/17233)) ([c0c857f](https://github.com/morluto/rea/commit/c0c857f454a8454a6aa3bc3e23fb470729558046))
* **architecture:** share module boundary decisions ([#16006](https://github.com/morluto/rea/issues/16006)) ([d167474](https://github.com/morluto/rea/commit/d16747462d239026a3460ef6f2ef538494e5e13a))
* **archive:** reuse UnityFS block table facts ([#17296](https://github.com/morluto/rea/issues/17296)) ([f0c2d62](https://github.com/morluto/rea/commit/f0c2d622660952ad98e825a800f564661b14e05b))
* **artifacts:** build comparison example Evidence once per side ([#16676](https://github.com/morluto/rea/issues/16676)) ([4f01844](https://github.com/morluto/rea/commit/4f01844c1f43bf3bd9fb9a76f7700cc60a1a19ee))
* **artifacts:** compare root digest schemes directly ([#17299](https://github.com/morluto/rea/issues/17299)) ([9391464](https://github.com/morluto/rea/commit/93914646899e3fdd2c96aa7c45b43cf53a9c19bb))
* **artifact:** simplify comparison exclusion reasons ([#16458](https://github.com/morluto/rea/issues/16458)) ([8ed9546](https://github.com/morluto/rea/commit/8ed9546809e288066cba9a4d65b728d3d1f98b72))
* **artifacts:** reuse canonical occurrence type ([#16644](https://github.com/morluto/rea/issues/16644)) ([2ac3716](https://github.com/morluto/rea/commit/2ac3716899c5fbab0856ca1864eeda5137206585))
* **artifacts:** reuse occurrence differences in comparisons ([#16302](https://github.com/morluto/rea/issues/16302)) ([9a4c7b6](https://github.com/morluto/rea/commit/9a4c7b6ddff29b6c58e5b84267961f8f0f2513dc))
* **artifacts:** reuse signature word readers ([#15603](https://github.com/morluto/rea/issues/15603)) ([c04b064](https://github.com/morluto/rea/commit/c04b0649451b460256abe856ea5d745a29d0457c))
* **artifacts:** share Android parser limit projection ([#15469](https://github.com/morluto/rea/issues/15469)) ([6625dc1](https://github.com/morluto/rea/commit/6625dc153b3746a4a3e1f439dad3917f5b684e7a))
* **artifacts:** share asset layout entry coverage ([#16215](https://github.com/morluto/rea/issues/16215)) ([2b37694](https://github.com/morluto/rea/commit/2b37694324726a33e148ac0aef4b1028760bd434))
* **artifacts:** share audit log reader lifecycle ([#15148](https://github.com/morluto/rea/issues/15148)) ([09a6374](https://github.com/morluto/rea/commit/09a6374afefa7cde2cbb8609a89661de4114977e))
* **artifacts:** share bridge candidate byte accounting ([#16609](https://github.com/morluto/rea/issues/16609)) ([d914144](https://github.com/morluto/rea/commit/d914144676d86dd319b9336c92288bef285dc906))
* **artifacts:** share exact preparation reads ([#15579](https://github.com/morluto/rea/issues/15579)) ([ab426d5](https://github.com/morluto/rea/commit/ab426d590b2b7c18cdb8b3950fcec612643a705e))
* **artifacts:** share extractable role container capabilities ([#16032](https://github.com/morluto/rea/issues/16032)) ([f2506d0](https://github.com/morluto/rea/commit/f2506d0378a523b44961f17265456b1d3c5e28ee))
* **artifacts:** share GPU and media asset layout rules ([#15150](https://github.com/morluto/rea/issues/15150)) ([c83031b](https://github.com/morluto/rea/commit/c83031bac5f0a25306d702ee4219d697e226c240))
* **artifacts:** share inspection root metadata lookup ([#16758](https://github.com/morluto/rea/issues/16758)) ([5e2489e](https://github.com/morluto/rea/commit/5e2489e1284ea790472d087fd0fa27273d95ace3))
* **artifacts:** share macOS package budget returns ([#15816](https://github.com/morluto/rea/issues/15816)) ([1fc6226](https://github.com/morluto/rea/commit/1fc62269e71cd5037b9f5cfb1528db31236b6a9b))
* **artifacts:** share media and GPU signature matching ([#16838](https://github.com/morluto/rea/issues/16838)) ([874ed92](https://github.com/morluto/rea/commit/874ed929d20e8b0003924258951cea097491900a))
* **artifacts:** share occurrence fact comparison states ([#16603](https://github.com/morluto/rea/issues/16603)) ([dceb206](https://github.com/morluto/rea/commit/dceb206a3f45a3b827ca55e28fd738b6a832a823))
* **artifacts:** share ordered metadata declaration projections ([#16691](https://github.com/morluto/rea/issues/16691)) ([776ddca](https://github.com/morluto/rea/commit/776ddcaf00d3d6ba626705bf764e9f09a4403198))
* **artifacts:** share prepared metadata snapshots ([#16852](https://github.com/morluto/rea/issues/16852)) ([769753f](https://github.com/morluto/rea/commit/769753f140d59ec08b199553fc14cb6fa96d7a70))
* **artifacts:** share recognizer claim mapping ([#15807](https://github.com/morluto/rea/issues/15807)) ([d071d24](https://github.com/morluto/rea/commit/d071d240febdda356d1f8b3f28fdaa28b8970067))
* **artifacts:** share stable chunk option types ([#17000](https://github.com/morluto/rea/issues/17000)) ([fab10a3](https://github.com/morluto/rea/commit/fab10a360964f976f42c526d78f9bd11b3ba3e83))
* **artifacts:** share stored record comparison ([#15493](https://github.com/morluto/rea/issues/15493)) ([e62fb2c](https://github.com/morluto/rea/commit/e62fb2cf494800f9ce716f2cdb450e96cec1b90b))
* **artifacts:** share unavailable JavaScript evidence construction ([#15821](https://github.com/morluto/rea/issues/15821)) ([26756f3](https://github.com/morluto/rea/commit/26756f3c28f4252da03549440eb0c487e6cbd6e6))
* **asn1:** share constructed BER child traversal ([#16895](https://github.com/morluto/rea/issues/16895)) ([92c1a57](https://github.com/morluto/rea/commit/92c1a577fe7edf52787a731e4c8d8641d4cc496f))
* **audit:** derive readonly Linux metadata from schemas ([#16654](https://github.com/morluto/rea/issues/16654)) ([a05ea54](https://github.com/morluto/rea/commit/a05ea5413004505bacd81c54555599af2f6933d5))
* **audit:** reuse owned Kubernetes audit strings ([#15699](https://github.com/morluto/rea/issues/15699)) ([5b4ed46](https://github.com/morluto/rea/commit/5b4ed4660e871e875b5207d90746d60c023ef6b8))
* **audit:** share byte framing for offline audit logs ([#15162](https://github.com/morluto/rea/issues/15162)) ([40014da](https://github.com/morluto/rea/commit/40014da6e8d1264ac1cedc8ea2ebe03e7d7849d1))
* **audit:** share file-size validation ([#17533](https://github.com/morluto/rea/issues/17533)) ([c065324](https://github.com/morluto/rea/commit/c065324a50c54026be75c8bd5a08030a8a4ee3a3))
* **audit:** share Kubernetes list field parsing ([#16902](https://github.com/morluto/rea/issues/16902)) ([28b5ab4](https://github.com/morluto/rea/commit/28b5ab4937081e76c960b7b8b7b03af43807d9b1))
* **audit:** share Kubernetes record object resets ([#15593](https://github.com/morluto/rea/issues/15593)) ([7acd2e6](https://github.com/morluto/rea/commit/7acd2e68a150c2807fa48256fbd4f632e2383fa4))
* **audit:** share Kubernetes rejected-value handling ([#16142](https://github.com/morluto/rea/issues/16142)) ([069fa7c](https://github.com/morluto/rea/commit/069fa7ce92e74b196499e06ba6cef14612be95dd))
* **baml:** share property record construction ([#17224](https://github.com/morluto/rea/issues/17224)) ([4dae732](https://github.com/morluto/rea/commit/4dae73289a2bb80f4d156dcf01f7cea225cc6b9e))
* **beam:** report encoding from the selected atom decoder ([#16736](https://github.com/morluto/rea/issues/16736)) ([5a756cb](https://github.com/morluto/rea/commit/5a756cb68abdf30211484ec85e730f1d9ac7d811))
* **beam:** reuse the validated compact atom tag ([#17194](https://github.com/morluto/rea/issues/17194)) ([f3338d9](https://github.com/morluto/rea/commit/f3338d9413f6a0364d45dd1068977a4c54c69b61))
* **beam:** share collection schema declarations ([#15823](https://github.com/morluto/rea/issues/15823)) ([656a974](https://github.com/morluto/rea/commit/656a974c4c276bb700e89e4b93e54378c5f282c6))
* **beam:** share function row decoding ([#16201](https://github.com/morluto/rea/issues/16201)) ([a704390](https://github.com/morluto/rea/commit/a70439052beff70b7a507db82c8d64706a851da9))
* **beam:** share optional row table framing ([#15781](https://github.com/morluto/rea/issues/15781)) ([f3dcbc0](https://github.com/morluto/rea/commit/f3dcbc06759fcf49c32b99f8ce9570dca264717f))
* **beam:** share retained page envelopes ([#16084](https://github.com/morluto/rea/issues/16084)) ([d3d6b72](https://github.com/morluto/rea/commit/d3d6b7212049aa12d941c0c79c5b92a60c84c4b4))
* **beam:** share streamed chunk digestion ([#16935](https://github.com/morluto/rea/issues/16935)) ([bbd3d61](https://github.com/morluto/rea/commit/bbd3d61f35066ea83b7b727917ac12a5a6a66af9))
* **binary:** reuse bflt and mega drive integer reads ([#15656](https://github.com/morluto/rea/issues/15656)) ([56aa273](https://github.com/morluto/rea/commit/56aa273ee4ed8337e1506bd68220eb6f0a3acdf3))
* **binary:** reuse session open options ([#17052](https://github.com/morluto/rea/issues/17052)) ([fd86f1f](https://github.com/morluto/rea/commit/fd86f1f7fd00dfc71b4157c2252cec678acee71d))
* **binary:** reuse the 64-bit scalar reader for signed values ([#16770](https://github.com/morluto/rea/issues/16770)) ([2fc5459](https://github.com/morluto/rea/commit/2fc54591f85c3a90023fe2c78de2b7c4f032aed1))
* **binary:** share guid text formatting ([#15670](https://github.com/morluto/rea/issues/15670)) ([83785b0](https://github.com/morluto/rea/commit/83785b0b97cbb90f7d72f50455d86e766bc235b0))
* **binary:** share raw load address projection ([#15901](https://github.com/morluto/rea/issues/15901)) ([c6aa2a0](https://github.com/morluto/rea/commit/c6aa2a0f858553f4442864180161cac72d8e4999))
* **binary:** share session status options ([#17057](https://github.com/morluto/rea/issues/17057)) ([37da005](https://github.com/morluto/rea/commit/37da005e14bdf458bfb15f23b04f90686aad0a51))
* **binary:** share snapshot recording inputs ([#17028](https://github.com/morluto/rea/issues/17028)) ([04d4a20](https://github.com/morluto/rea/commit/04d4a2039f7b7d7b135cd4e921023a514260b0c7))
* **bink:** share table layout results ([#15736](https://github.com/morluto/rea/issues/15736)) ([67a4531](https://github.com/morluto/rea/commit/67a4531be25d7bf393178c08007e3857eb47c1ad))
* **browser:** pass retained trace rows and filters directly ([#16673](https://github.com/morluto/rea/issues/16673)) ([0171965](https://github.com/morluto/rea/commit/01719650d3f698b9c122147e10fcf7e9e418add3))
* **browser:** reuse aligned step comparison context ([#16666](https://github.com/morluto/rea/issues/16666)) ([4cf68e6](https://github.com/morluto/rea/commit/4cf68e60346daba3a927960a82e61776ce5294e8))
* **browser:** share accessibility focus summary construction ([#16542](https://github.com/morluto/rea/issues/16542)) ([f3fb125](https://github.com/morluto/rea/commit/f3fb125428181ec77f010c87191592d3085cd05f))
* **browser:** share capture dimension result assembly ([#15988](https://github.com/morluto/rea/issues/15988)) ([f8eea84](https://github.com/morluto/rea/commit/f8eea8407662515c637de11010a9cfe69cd94e29))
* **browser:** share captured-script resource ownership ([#15537](https://github.com/morluto/rea/issues/15537)) ([866dac2](https://github.com/morluto/rea/commit/866dac2e9bf6ecf644641a71caa303c640a41dae))
* **browser:** share Evidence operation predicate map ([#17229](https://github.com/morluto/rea/issues/17229)) ([f55821a](https://github.com/morluto/rea/commit/f55821a952657e1bb4edc4254b7d8383a8d0172d))
* **browser:** share network omission counting ([#16535](https://github.com/morluto/rea/issues/16535)) ([2c9d4d7](https://github.com/morluto/rea/commit/2c9d4d728b6abd7749cf01e579adeabf4e006791))
* **browser:** share ordinary event digest projection ([#16300](https://github.com/morluto/rea/issues/16300)) ([b485510](https://github.com/morluto/rea/commit/b4855108d28562898b5fd79afc1324707aca3222))
* **browser:** share scenario artifact difference formatting ([#15710](https://github.com/morluto/rea/issues/15710)) ([8441418](https://github.com/morluto/rea/commit/84414182c9ed6b0154cc903219388b1cee63b132))
* **browser:** share scenario artifact pairing ([#16581](https://github.com/morluto/rea/issues/16581)) ([4e6a7f6](https://github.com/morluto/rea/commit/4e6a7f6aeafc457ad94e19f6132265006634ee43))
* **browser:** share scenario record page assembly ([#15797](https://github.com/morluto/rea/issues/15797)) ([f0173f7](https://github.com/morluto/rea/commit/f0173f7f308f0a2dbbbc18a2e90808ab0e65fadc))
* **browser:** share storage fingerprint key selection ([#16364](https://github.com/morluto/rea/issues/16364)) ([ced5981](https://github.com/morluto/rea/commit/ced598117cddde49a9695b19fbed52a0266e80fd))
* **build:** share Cargo artifact path deduplication ([#16407](https://github.com/morluto/rea/issues/16407)) ([634b893](https://github.com/morluto/rea/commit/634b893269b556e0f2ed82879165519fc1d4487f))
* **build:** share Cursor plugin metadata reads ([#16382](https://github.com/morluto/rea/issues/16382)) ([d470cc8](https://github.com/morluto/rea/commit/d470cc88b6de461ac2ee45b43d365a9e02cd14cf))
* **build:** share generated skill text normalization ([#16375](https://github.com/morluto/rea/issues/16375)) ([791d3c6](https://github.com/morluto/rea/commit/791d3c665b16b2791c3d80693effe13a713aed7e))
* **bun:** share graph suffix reads ([#15975](https://github.com/morluto/rea/issues/15975)) ([4e4b508](https://github.com/morluto/rea/commit/4e4b508509f3788f2faa927d4f7b9176bc6e7f57))
* **bun:** share standalone graph result types ([#16888](https://github.com/morluto/rea/issues/16888)) ([acab699](https://github.com/morluto/rea/commit/acab699a31aac9b5f0b64776b35d6c10e527b96f))
* **bun:** share standalone region declarations ([#16799](https://github.com/morluto/rea/issues/16799)) ([f852f9c](https://github.com/morluto/rea/commit/f852f9c7a87d17e3dd86ee528b6a61e2353a54c5))
* **call-path:** reuse search input fields in enumeration ([#16963](https://github.com/morluto/rea/issues/16963)) ([e7237a1](https://github.com/morluto/rea/commit/e7237a1b2b2a735e7b288bd83f25159edab7ea55))
* **capabilities:** build published mode rows directly ([#17503](https://github.com/morluto/rea/issues/17503)) ([1b983b4](https://github.com/morluto/rea/commit/1b983b41217cc88ac31ef7190b47dfa6b538239b))
* **capabilities:** reuse public mode fields ([#16256](https://github.com/morluto/rea/issues/16256)) ([b6ca131](https://github.com/morluto/rea/commit/b6ca1310ad403c968b9744fd7fd4364da6859c56))
* **capabilities:** share configured provider availability ([#15555](https://github.com/morluto/rea/issues/15555)) ([11cbd62](https://github.com/morluto/rea/commit/11cbd62d11c95ee7285f3b5e26fef6eb34b3c157))
* **capabilities:** share single-operation declarations ([#17222](https://github.com/morluto/rea/issues/17222)) ([cd867bd](https://github.com/morluto/rea/commit/cd867bd4117747ca3cf59be5bc38780bc2ef2e4e))
* **capture:** reuse JSON slice detachment ([#17335](https://github.com/morluto/rea/issues/17335)) ([e545408](https://github.com/morluto/rea/commit/e545408b84f4833aff09c98970aba355e979a4e7))
* **capture:** share JSON delimiter handling ([#15517](https://github.com/morluto/rea/issues/15517)) ([2426bb6](https://github.com/morluto/rea/commit/2426bb6383fa897c9983f96619c27b0e5d0960ef))
* **capture:** share JSON digit scanning ([#16129](https://github.com/morluto/rea/issues/16129)) ([73db34b](https://github.com/morluto/rea/commit/73db34bf42d983123e174a38e079f26a7d2aab08))
* **capture:** share JSON value dispatch ([#15539](https://github.com/morluto/rea/issues/15539)) ([91a6856](https://github.com/morluto/rea/commit/91a6856c0781b92a5d50f22d81e98b919cefe2d5))
* **capture:** share literal normalization finalization ([#15891](https://github.com/morluto/rea/issues/15891)) ([d86ff13](https://github.com/morluto/rea/commit/d86ff13135ee994bd97e0a79bb6991cb392fc7fe))
* **catalog:** consolidate digest presentation ([#17447](https://github.com/morluto/rea/issues/17447)) ([74712cd](https://github.com/morluto/rea/commit/74712cde2b45693953d36bf295eccaea80face3b))
* **ci:** collect fixed-ceiling facts in one AST walk ([#16141](https://github.com/morluto/rea/issues/16141)) ([e6e7420](https://github.com/morluto/rea/commit/e6e7420ed0253808871285cf1ee4e4f337687f88))
* **ci:** collect verifier import edges in one parse ([#16124](https://github.com/morluto/rea/issues/16124)) ([595867a](https://github.com/morluto/rea/commit/595867a90c3203226cb2b2cb6dcb9f5c31f18966))
* **ci:** consolidate health report input validation ([#16117](https://github.com/morluto/rea/issues/16117)) ([3e2547f](https://github.com/morluto/rea/commit/3e2547f44df9be5721cf5b1d15c2c3b72813fdbf))
* **ci:** consolidate Python test phase dispatch ([#16120](https://github.com/morluto/rea/issues/16120)) ([dba1a37](https://github.com/morluto/rea/commit/dba1a371b5223e2bdce2148f7b814cfceb3f7595))
* **ci:** reuse job timing samples in report totals ([#15985](https://github.com/morluto/rea/issues/15985)) ([c58cc71](https://github.com/morluto/rea/commit/c58cc7151cb07a4951d85713d5ca457e1db51263))
* **ci:** share architecture guard file traversal ([#17278](https://github.com/morluto/rea/issues/17278)) ([2be8695](https://github.com/morluto/rea/commit/2be8695c0e6aeb7eff2a8860d5313054db18322e))
* **ci:** share changed-path lane ownership lookup ([#16058](https://github.com/morluto/rea/issues/16058)) ([3930e84](https://github.com/morluto/rea/commit/3930e84b1033237aa7d38cabaab23fd38911e441))
* **ci:** share direct member checks for Darwin gates ([#16136](https://github.com/morluto/rea/issues/16136)) ([7b247b4](https://github.com/morluto/rea/commit/7b247b4946d16d97123fa99ee8f73ad343731b2f))
* **ci:** share duplication report clone-file schema ([#16384](https://github.com/morluto/rea/issues/16384)) ([bfe132c](https://github.com/morluto/rea/commit/bfe132cc01b62f17ac879eef29e2ee3af75133da))
* **ci:** share job timing percentile summaries ([#16389](https://github.com/morluto/rea/issues/16389)) ([4233790](https://github.com/morluto/rea/commit/42337906b67218635d3e7d2c69311e04cc08a112))
* **ci:** share portable cache file requirements ([#16401](https://github.com/morluto/rea/issues/16401)) ([89ecc75](https://github.com/morluto/rea/commit/89ecc756bb218491f742c0d6e810ac3c37ec51fc))
* **ci:** share PR detail identity normalization ([#16395](https://github.com/morluto/rea/issues/16395)) ([7094cd4](https://github.com/morluto/rea/commit/7094cd4b5eb886838e6a1537a9beaf06aa54de44))
* **ci:** share PR health page scanning ([#15994](https://github.com/morluto/rea/issues/15994)) ([71340a7](https://github.com/morluto/rea/commit/71340a7ab977945b7ae62b2469bc63ddbf5cecc7))
* **ci:** share static task receipt hashes ([#16404](https://github.com/morluto/rea/issues/16404)) ([096f25b](https://github.com/morluto/rea/commit/096f25ba23230e8849ebfa706656fe646f33de05))
* **ci:** share workflow identity validation ([#16204](https://github.com/morluto/rea/issues/16204)) ([b894741](https://github.com/morluto/rea/commit/b8947412f7a1617990fb71e9f60e452a4ea37549))
* **ci:** simplify ordered failure predicates ([#16113](https://github.com/morluto/rea/issues/16113)) ([e6a4a20](https://github.com/morluto/rea/commit/e6a4a20ea8224298161a97cab6784e60f64806ed))
* **ci:** simplify portable test failure details ([#16415](https://github.com/morluto/rea/issues/16415)) ([c2b3ca2](https://github.com/morluto/rea/commit/c2b3ca2b112f7742da702a33e9b4710ff46d2e4d))
* **cli:** collect projected command fields once ([#16206](https://github.com/morluto/rea/issues/16206)) ([f464877](https://github.com/morluto/rea/commit/f4648773cffb974540a4b8486142f94b2f5b1037))
* **cli:** derive Android dispatch from the selected contract ([#16600](https://github.com/morluto/rea/issues/16600)) ([d96b027](https://github.com/morluto/rea/commit/d96b0274496b08330e9f99db016fb71b7d54feea))
* **cli:** let Markdown children render their own sections ([#16475](https://github.com/morluto/rea/issues/16475)) ([224e76b](https://github.com/morluto/rea/commit/224e76b6ab9417000bc4d5016f842d19c510ceab))
* **cli:** reuse canonical application command names ([#16598](https://github.com/morluto/rea/issues/16598)) ([095ffd7](https://github.com/morluto/rea/commit/095ffd7530b5e72a84b0e14556c740a2f1501149))
* **cli:** reuse delimited output input errors ([#16860](https://github.com/morluto/rea/issues/16860)) ([2459b0e](https://github.com/morluto/rea/commit/2459b0ee30fab3b596c8cf3933fd8f1d3d28519e))
* **cli:** reuse filter path grouping ([#16552](https://github.com/morluto/rea/issues/16552)) ([874fb46](https://github.com/morluto/rea/commit/874fb46f58b1fb15264d4f65150cdf75afcf63f2))
* **cli:** reuse help schema fields ([#17066](https://github.com/morluto/rea/issues/17066)) ([70b253f](https://github.com/morluto/rea/commit/70b253f6bbf47c60e6e4e848a39fdaebf45006f8))
* **cli:** reuse owned result writes ([#16573](https://github.com/morluto/rea/issues/16573)) ([24ca2cb](https://github.com/morluto/rea/commit/24ca2cbbe5e5ce8a0832c9447d2626078b88eeb7))
* **cli:** reuse parsed completion flags ([#16248](https://github.com/morluto/rea/issues/16248)) ([a6533ca](https://github.com/morluto/rea/commit/a6533ca1602cd085473aa43d317e484f4e0c9b9b))
* **cli:** reuse shared projection fields ([#17043](https://github.com/morluto/rea/issues/17043)) ([eb2597e](https://github.com/morluto/rea/commit/eb2597e48712ee7d8b7aed539bd20f52c9a5f460))
* **cli:** share application workflow registration ([#15872](https://github.com/morluto/rea/issues/15872)) ([76259e7](https://github.com/morluto/rea/commit/76259e71cd67d5db3f103c8ae0e7dce03a053364))
* **cli:** share bare flag assignment ([#15845](https://github.com/morluto/rea/issues/15845)) ([7e5531e](https://github.com/morluto/rea/commit/7e5531ec3c24a7e12a19fc1a442be398d91f342f))
* **cli:** share binary diagnostics path declarations ([#15810](https://github.com/morluto/rea/issues/15810)) ([3cb459d](https://github.com/morluto/rea/commit/3cb459d8ad6332b2552d34a5b8d0577fe5208262))
* **cli:** share command index insertion ([#16279](https://github.com/morluto/rea/issues/16279)) ([6dddf4c](https://github.com/morluto/rea/commit/6dddf4c9a8f4f94152f16e0640dff96678d4517f))
* **cli:** share CSV and TSV field encoding ([#16546](https://github.com/morluto/rea/issues/16546)) ([476313f](https://github.com/morluto/rea/commit/476313f15b40d31fe44e326f81b7551e0664694f))
* **cli:** share decimal wrapper traversal ([#15849](https://github.com/morluto/rea/issues/15849)) ([dee1c8c](https://github.com/morluto/rea/commit/dee1c8c1a07b92efc9cff92f033a45206d3aeb9a))
* **cli:** share delimited metadata owner lookup ([#16323](https://github.com/morluto/rea/issues/16323)) ([4b2e58d](https://github.com/morluto/rea/commit/4b2e58d21913f40c85ed62c08d866b88b6ef0e0e))
* **cli:** share destination write ownership ([#15815](https://github.com/morluto/rea/issues/15815)) ([02d8457](https://github.com/morluto/rea/commit/02d8457458871b9bfe8cb8398ee36b2139883ea6))
* **cli:** share discovery failure answers ([#16580](https://github.com/morluto/rea/issues/16580)) ([b701cd3](https://github.com/morluto/rea/commit/b701cd35ee5bb8970a225ae0082ace0365bf74fc))
* **cli:** share error command projection ([#16584](https://github.com/morluto/rea/issues/16584)) ([08dfb90](https://github.com/morluto/rea/commit/08dfb90b6f58ef3eb28913c514065ade25bfc2a5))
* **cli:** share error detail projection ([#17506](https://github.com/morluto/rea/issues/17506)) ([030834a](https://github.com/morluto/rea/commit/030834ad9d9a8d9012af86f8691abf39ad99f197))
* **cli:** share failure envelope rendering ([#16463](https://github.com/morluto/rea/issues/16463)) ([f937c81](https://github.com/morluto/rea/commit/f937c81af77cb260f4050e79250fe55dbae5b459))
* **cli:** share failure output presentation ([#16202](https://github.com/morluto/rea/issues/16202)) ([54c2b14](https://github.com/morluto/rea/commit/54c2b1456b5ecfe1fe3361cc8f87bb4438c7c491))
* **cli:** share formatting failure documents ([#16479](https://github.com/morluto/rea/issues/16479)) ([daa6a88](https://github.com/morluto/rea/commit/daa6a8842f134d055c4ad6493b46dc65568a32c1))
* **cli:** share help option row formatting ([#17563](https://github.com/morluto/rea/issues/17563)) ([d145677](https://github.com/morluto/rea/commit/d145677e9ff704b8c402cd60bae21ea977638732))
* **cli:** share help row alignment ([#16336](https://github.com/morluto/rea/issues/16336)) ([ae19a87](https://github.com/morluto/rea/commit/ae19a87dd51e496b3aa44912137ee4b7b38f71e2))
* **cli:** share help schema field projection ([#16470](https://github.com/morluto/rea/issues/16470)) ([515d9b6](https://github.com/morluto/rea/commit/515d9b6580edff6e6c4a399c0b6eca33db4fa4b4))
* **cli:** share JSON Lines failure output ([#16529](https://github.com/morluto/rea/issues/16529)) ([fdac54f](https://github.com/morluto/rea/commit/fdac54f9bc86b97aa1342032d8fc6030c25af9ef))
* **cli:** share JSON option text decoding ([#15842](https://github.com/morluto/rea/issues/15842)) ([6261699](https://github.com/morluto/rea/commit/62616992ebecc0b4c7700dab9ed94b7ec6dcae01))
* **cli:** share managed inspection runner ([#16224](https://github.com/morluto/rea/issues/16224)) ([c9eaf85](https://github.com/morluto/rea/commit/c9eaf853bedc1aa71c67b9e32a046d6788de6dc5))
* **cli:** share Markdown table key inventory ([#16381](https://github.com/morluto/rea/issues/16381)) ([33bffa3](https://github.com/morluto/rea/commit/33bffa3fe712f64b327a945c71acdf77d19dd1fb))
* **cli:** share one-shot artifact inspection scopes ([#15836](https://github.com/morluto/rea/issues/15836)) ([a442621](https://github.com/morluto/rea/commit/a442621e8316f9a2a5627d371db3d2fe218653fc))
* **cli:** share output control rejection construction ([#16236](https://github.com/morluto/rea/issues/16236)) ([0c37579](https://github.com/morluto/rea/commit/0c375797264aa71ec3af65d2e310344cef60859a))
* **cli:** share projected flag binding lookup ([#16333](https://github.com/morluto/rea/issues/16333)) ([175fc29](https://github.com/morluto/rea/commit/175fc298af7179aa03a446fed707abc01020c598))
* **cli:** share structured manifest construction ([#16220](https://github.com/morluto/rea/issues/16220)) ([66ab139](https://github.com/morluto/rea/commit/66ab13961ac161ef9da3719fd60686f12fcd33ad))
* **cli:** share token window metadata ([#16533](https://github.com/morluto/rea/issues/16533)) ([1f0506e](https://github.com/morluto/rea/commit/1f0506e5bebfaa7533218703a1cf4568e6b071d6))
* **compare:** share call and reference dimension results ([#16925](https://github.com/morluto/rea/issues/16925)) ([aed7ebb](https://github.com/morluto/rea/commit/aed7ebb4864c675919e941f689757c83b9261eb0))
* **compare:** share referenced string grouping ([#17519](https://github.com/morluto/rea/issues/17519)) ([cb1c091](https://github.com/morluto/rea/commit/cb1c0917b87075675d63738765a55272a1645b83))
* **comparison:** share function-match name projection ([#17269](https://github.com/morluto/rea/issues/17269)) ([e827275](https://github.com/morluto/rea/commit/e8272757ba24ab148a57aa5feac4bae99dd207ae))
* **comparison:** share semantic input refusals ([#15460](https://github.com/morluto/rea/issues/15460)) ([82bdf33](https://github.com/morluto/rea/commit/82bdf33eac7af5e48ff1f560da3639a74a9da0a9))
* **compression:** centralize the decoded Zstandard output check ([#17554](https://github.com/morluto/rea/issues/17554)) ([ad1ddc4](https://github.com/morluto/rea/commit/ad1ddc4301f3fbf331a1108273cd65e4a217936c))
* **config:** index YAML annotation targets once ([#16762](https://github.com/morluto/rea/issues/16762)) ([35b1cd7](https://github.com/morluto/rea/commit/35b1cd7e7a8c63565735cf214a2edf7b8eafa5ba))
* **config:** reuse YAML sequence item source retention ([#16780](https://github.com/morluto/rea/issues/16780)) ([0838169](https://github.com/morluto/rea/commit/0838169c593f502b4bffca4892051aae601adde2))
* **config:** reuse YAML source-key resolution ([#16769](https://github.com/morluto/rea/issues/16769)) ([1d22bd0](https://github.com/morluto/rea/commit/1d22bd05804afeeb042b0739e484e2e4cdd0e61d))
* **config:** reuse YAML source-only key groups ([#16785](https://github.com/morluto/rea/issues/16785)) ([d1c930c](https://github.com/morluto/rea/commit/d1c930c3e5240ae8761ec1bd90e517a5425dc270))
* **config:** share debugger runtime limit resolution ([#17488](https://github.com/morluto/rea/issues/17488)) ([d08c332](https://github.com/morluto/rea/commit/d08c33279d2ca2f0e289c2f1c013f68eedfaff94))
* **config:** share delimited TOML server edits ([#16034](https://github.com/morluto/rea/issues/16034)) ([6275181](https://github.com/morluto/rea/commit/62751819440179c782161dc4f441b197c0a08f9c))
* **config:** share the final YAML member edit ([#15766](https://github.com/morluto/rea/issues/15766)) ([c19f474](https://github.com/morluto/rea/commit/c19f47445365035d72e141e4b1aa23b64302af60))
* **config:** share Vibe TOML section writing ([#16239](https://github.com/morluto/rea/issues/16239)) ([45dc99a](https://github.com/morluto/rea/commit/45dc99a88f7e3f45836ded203046f19cc3132839))
* **contracts:** merge validated enum branches directly ([#17475](https://github.com/morluto/rea/issues/17475)) ([f1547b0](https://github.com/morluto/rea/commit/f1547b09d32bf6b25ef48b76067a13d5139f2d99))
* **contracts:** share API Evidence construction ([#15623](https://github.com/morluto/rea/issues/15623)) ([cab1047](https://github.com/morluto/rea/commit/cab10478700af19157abdf5c436bc729a6ef5cf6))
* **contracts:** share compact schema alternative traversal ([#16698](https://github.com/morluto/rea/issues/16698)) ([6a8f09a](https://github.com/morluto/rea/commit/6a8f09aafe490c30872ba1cc94fdca8f59a59cf4))
* **contracts:** share empty Evidence bundle examples ([#17077](https://github.com/morluto/rea/issues/17077)) ([0de82e5](https://github.com/morluto/rea/commit/0de82e59ed71672bc5a27b71d94c36ecd10cda87))
* **contracts:** share Evidence example construction ([#15526](https://github.com/morluto/rea/issues/15526)) ([a7039c7](https://github.com/morluto/rea/commit/a7039c73e59b1b8daa3e7984806b2ad3ec18946a))
* **contracts:** share indexed schema traversal ([#15540](https://github.com/morluto/rea/issues/15540)) ([6efdece](https://github.com/morluto/rea/commit/6efdece1bf8c523909346ce5027be0251ee004c0))
* **contracts:** share verified API document identity ([#15616](https://github.com/morluto/rea/issues/15616)) ([9decdc0](https://github.com/morluto/rea/commit/9decdc0e2f716418ba6e2d8abd85aadde6727c73))
* **cursor:** share plugin string field validation ([#16126](https://github.com/morluto/rea/issues/16126)) ([f6cd4c8](https://github.com/morluto/rea/commit/f6cd4c842bcaeddc5bf8b8ec47f6d83fc2f9616e))
* **dates:** share Gregorian calendar day validation ([#15463](https://github.com/morluto/rea/issues/15463)) ([9630249](https://github.com/morluto/rea/commit/963024935e46743f08d273e31fc4811cf3327ddc))
* **dds:** use one map for storage geometry ([#16723](https://github.com/morluto/rea/issues/16723)) ([05cd2ec](https://github.com/morluto/rea/commit/05cd2ec61b0414f10c20fd8fd87689ce5c423560))
* **deb:** classify dependency architecture polarity once ([#16871](https://github.com/morluto/rea/issues/16871)) ([554c752](https://github.com/morluto/rea/commit/554c752d383457926d5f0dff50e4465be2d5a8ff))
* **deb:** count relationship separators in one branch ([#15895](https://github.com/morluto/rea/issues/15895)) ([dba4dc2](https://github.com/morluto/rea/commit/dba4dc246a8911a5ff343b153e3ad664542ba588))
* **debian:** retain one tar inventory result ([#15743](https://github.com/morluto/rea/issues/15743)) ([d81ec91](https://github.com/morluto/rea/commit/d81ec9193fe95ea67ef2f983d71e3de4b1f5f239))
* **deb:** retain decoded GNU tar metadata ([#17382](https://github.com/morluto/rea/issues/17382)) ([1e59087](https://github.com/morluto/rea/commit/1e59087c47ff6dc4ec250a2a536092a4afa41960))
* **deb:** reuse observed file evidence assembly ([#16021](https://github.com/morluto/rea/issues/16021)) ([fa712e9](https://github.com/morluto/rea/commit/fa712e9aa7328484e51dd8c75b7575ca8cdf8903))
* **deb:** reuse the parsed dependency type ([#17206](https://github.com/morluto/rea/issues/17206)) ([e7608a8](https://github.com/morluto/rea/commit/e7608a8f11ebb910f28255d93d98fc327c007a9e))
* **deb:** share malformed control diagnostics ([#16807](https://github.com/morluto/rea/issues/16807)) ([2098753](https://github.com/morluto/rea/commit/20987530e471de543b6ff50810619055f7df3cb2))
* **deb:** share package report construction ([#17246](https://github.com/morluto/rea/issues/17246)) ([92b3598](https://github.com/morluto/rea/commit/92b3598775a3060d89ed7d8ba12eab883cc74c6f))
* **deb:** share partial ar format failures ([#16919](https://github.com/morluto/rea/issues/16919)) ([27d85f0](https://github.com/morluto/rea/commit/27d85f0659994bd4450d4d690977eee2010789c2))
* **deb:** share the relationship report field list ([#16583](https://github.com/morluto/rea/issues/16583)) ([d2323a4](https://github.com/morluto/rea/commit/d2323a454f910b66f7db6db3c87da4064b83f2cb))
* **deb:** track the first archive member by role ([#16717](https://github.com/morluto/rea/issues/16717)) ([0408e14](https://github.com/morluto/rea/commit/0408e14e18b462a0d9b2582a64d2d69c3bf1816e))
* **deno:** reuse section UTF-8 decoders ([#17363](https://github.com/morluto/rea/issues/17363)) ([a80b6b7](https://github.com/morluto/rea/commit/a80b6b79a93501161d5353fe1f8617bd26efc740))
* **deno:** share embedded module region projection ([#16781](https://github.com/morluto/rea/issues/16781)) ([f330848](https://github.com/morluto/rea/commit/f3308487e9e418d699662cc02b05e01d3f26c3d2))
* **deno:** share extracted text assertions in verifier ([#16151](https://github.com/morluto/rea/issues/16151)) ([b29d9d0](https://github.com/morluto/rea/commit/b29d9d0a4357df5b1fa33aa591b9a09ff1e3c52f))
* **deno:** share record copying in the reader ([#15641](https://github.com/morluto/rea/issues/15641)) ([ecc6ba0](https://github.com/morluto/rea/commit/ecc6ba0f96825e86a6277ce3da4b2fcfaf1c6b9a))
* **deno:** share VFS child range declarations ([#16794](https://github.com/morluto/rea/issues/16794)) ([c94607f](https://github.com/morluto/rea/commit/c94607feb58a3d88e24d09c29dceac71d4311e88))
* **desktop:** classify added line checks in one pass ([#17324](https://github.com/morluto/rea/issues/17324)) ([9f71230](https://github.com/morluto/rea/commit/9f712309da671afb25fcd08468996b5774ee2072))
* **desktop:** derive key-file draft pointers ([#16452](https://github.com/morluto/rea/issues/16452)) ([610217e](https://github.com/morluto/rea/commit/610217ed87a49e8824c82dcc8e5486bde2a62d81))
* **desktop:** derive state roles from the path schema ([#17170](https://github.com/morluto/rea/issues/17170)) ([18c8664](https://github.com/morluto/rea/commit/18c8664072b4af2a8d63edc15c934c08d9c57fa6))
* **desktop:** derive summary group types from schema ([#17422](https://github.com/morluto/rea/issues/17422)) ([3a05b53](https://github.com/morluto/rea/commit/3a05b5347ad6ffd7b90333cac2aa4903c33affde))
* **desktop:** derive the detected state format type ([#17188](https://github.com/morluto/rea/issues/17188)) ([6ec5c15](https://github.com/morluto/rea/commit/6ec5c1504213e6f2e794b71a613ffd6f5512082b))
* **desktop:** index mirrored text sources once ([#16511](https://github.com/morluto/rea/issues/16511)) ([0c80c2f](https://github.com/morluto/rea/commit/0c80c2fb0d8a1237b91fd62e8e13cf958e955957))
* **desktop:** index SQLite draft rows once ([#16486](https://github.com/morluto/rea/issues/16486)) ([f9d1f46](https://github.com/morluto/rea/commit/f9d1f4658c4030a7be67ccf12b9c48c201bcd840))
* **desktop:** index unique positional key values directly ([#17316](https://github.com/morluto/rea/issues/17316)) ([3a4c156](https://github.com/morluto/rea/commit/3a4c1568810251008b1fc345d3a338e7e2a6a43b))
* **desktop:** own APT policy indentation in the row parser ([#17162](https://github.com/morluto/rea/issues/17162)) ([1bcfeaf](https://github.com/morluto/rea/commit/1bcfeaf2d3ca6a13aa75fd29841b01c5778844e3))
* **desktop:** own classification collections once ([#16652](https://github.com/morluto/rea/issues/16652)) ([65a98e0](https://github.com/morluto/rea/commit/65a98e09b59784f096423252d79021e93bf08064))
* **desktop:** prepare each member pairing side once ([#16468](https://github.com/morluto/rea/issues/16468)) ([85308d9](https://github.com/morluto/rea/commit/85308d9873e0ee5507283a097f97939bb1ae4775))
* **desktop:** retain generated JSON record selectors directly ([#16143](https://github.com/morluto/rea/issues/16143)) ([7439a26](https://github.com/morluto/rea/commit/7439a26be50ebd1aac726aa8db8228942fe990dc))
* **desktop:** reuse added XML field text and ancestor resolution ([#16471](https://github.com/morluto/rea/issues/16471)) ([ee683fe](https://github.com/morluto/rea/commit/ee683fe8270465e51837d48a3f252d5669eee417))
* **desktop:** reuse added-element selector parsing ([#17321](https://github.com/morluto/rea/issues/17321)) ([0e3eff3](https://github.com/morluto/rea/commit/0e3eff34983d5f8d2d7a66a96e6d55f2ae9098c2))
* **desktop:** reuse app draft JSON endpoint type ([#17136](https://github.com/morluto/rea/issues/17136)) ([17d7d99](https://github.com/morluto/rea/commit/17d7d9940ae47ab66f675dd3ecd9266a3164c547))
* **desktop:** reuse attribute text ancestors ([#16499](https://github.com/morluto/rea/issues/16499)) ([86324f6](https://github.com/morluto/rea/commit/86324f6cc888cf7fa6fce54f2e400f882bb0f553))
* **desktop:** reuse escaped paths in state diffs ([#16490](https://github.com/morluto/rea/issues/16490)) ([66a670a](https://github.com/morluto/rea/commit/66a670a6c405d420366e3dcc7fd8324489d0ec56))
* **desktop:** reuse JSON array count facts ([#16474](https://github.com/morluto/rea/issues/16474)) ([726fd2d](https://github.com/morluto/rea/commit/726fd2d86caf44c7b49aee86f61ef4cd418b1ea4))
* **desktop:** reuse located values in draft previews ([#16478](https://github.com/morluto/rea/issues/16478)) ([7d90ec9](https://github.com/morluto/rea/commit/7d90ec913f49a7f7181632178cebe64ea20f86c6))
* **desktop:** reuse the captured state alias type ([#17021](https://github.com/morluto/rea/issues/17021)) ([25e9c60](https://github.com/morluto/rea/commit/25e9c60b2cfef0c874427148c97ef8fb23c43949))
* **desktop:** reuse withheld export refusal helper ([#15580](https://github.com/morluto/rea/issues/15580)) ([38de12c](https://github.com/morluto/rea/commit/38de12c9b9ff0c9f71a2df79bfd19dfc58e2551a))
* **desktop:** reuse XML member counts in draft checks ([#16477](https://github.com/morluto/rea/issues/16477)) ([24ac6b6](https://github.com/morluto/rea/commit/24ac6b67cf1a519abc8483d214d1bec8fa649e4c))
* **desktop:** reuse XML text ancestor order ([#17317](https://github.com/morluto/rea/issues/17317)) ([0550f5f](https://github.com/morluto/rea/commit/0550f5f0b413611015d8979562b5ca134be596d1))
* **desktop:** reuse XML text candidate projection ([#16001](https://github.com/morluto/rea/issues/16001)) ([aad8b47](https://github.com/morluto/rea/commit/aad8b47f7eea3c2208eeac4baf8d0dff9d3374f4))
* **desktop:** share checkpoint difference rows ([#16425](https://github.com/morluto/rea/issues/16425)) ([00c8617](https://github.com/morluto/rea/commit/00c8617f6932c7d939946974b1c97261a382b92f))
* **desktop:** share checkpoint version traversal ([#16272](https://github.com/morluto/rea/issues/16272)) ([ad6f213](https://github.com/morluto/rea/commit/ad6f2130ed0871969eba7889cc53718debad50c9))
* **desktop:** share completed command answer recovery ([#15156](https://github.com/morluto/rea/issues/15156)) ([e6a39f8](https://github.com/morluto/rea/commit/e6a39f815a0854b25b7cd99c2935ba29312f802c))
* **desktop:** share draft end value lookups ([#17328](https://github.com/morluto/rea/issues/17328)) ([2b5019b](https://github.com/morluto/rea/commit/2b5019ba034494691a5c42f422b23480db17eeaa))
* **desktop:** share draft view selection ([#16439](https://github.com/morluto/rea/issues/16439)) ([afde236](https://github.com/morluto/rea/commit/afde23660b4cd448654a31f328df960c16809452))
* **desktop:** share listed state difference construction ([#16374](https://github.com/morluto/rea/issues/16374)) ([6b109f7](https://github.com/morluto/rea/commit/6b109f7aa44c937083d178c49b8571e64fe70cc6))
* **desktop:** share placed note text checks ([#16416](https://github.com/morluto/rea/issues/16416)) ([3a78b43](https://github.com/morluto/rea/commit/3a78b4324cdc52b564cff996746345cf8733b062))
* **desktop:** share same-tag member selection ([#16448](https://github.com/morluto/rea/issues/16448)) ([cb5198b](https://github.com/morluto/rea/commit/cb5198b4afa55e8ca8ee808de996de6c387f6055))
* **desktop:** share sibling text guard checks ([#16504](https://github.com/morluto/rea/issues/16504)) ([a8d6a9f](https://github.com/morluto/rea/commit/a8d6a9f439aed970a458e6e61575dd9dad7879e2))
* **desktop:** share text draft line observations ([#16457](https://github.com/morluto/rea/issues/16457)) ([71331d2](https://github.com/morluto/rea/commit/71331d21bade62b4808993319d1054f5c3281036))
* **desktop:** share the draft change type ([#17195](https://github.com/morluto/rea/issues/17195)) ([6e716e4](https://github.com/morluto/rea/commit/6e716e4e9207acfe2be99c17281b2b217d0ed34c))
* **desktop:** share XML field-record list recognition ([#16485](https://github.com/morluto/rea/issues/16485)) ([2f4140c](https://github.com/morluto/rea/commit/2f4140cc7822be1df047b47db14e73997f6b926d))
* **desktop:** share xml member attribute lookup ([#15657](https://github.com/morluto/rea/issues/15657)) ([5bfd26f](https://github.com/morluto/rea/commit/5bfd26f719155b085da9982d5b3104ca3f0d3d94))
* **desktop:** share XML member position analysis ([#15572](https://github.com/morluto/rea/issues/15572)) ([07a7135](https://github.com/morluto/rea/commit/07a7135762c789932ab24d591e090b4e534594a1))
* **desktop:** share XML selector container checks ([#16329](https://github.com/morluto/rea/issues/16329)) ([57274a7](https://github.com/morluto/rea/commit/57274a7cdff6da87d4d84a01eb6720c3cbe2c349))
* **devicetree:** reuse the node property index ([#15936](https://github.com/morluto/rea/issues/15936)) ([b297fbd](https://github.com/morluto/rea/commit/b297fbd47d74a267c75834529fc93b2837c249e4))
* **dfuse:** share malformed parse result construction ([#16915](https://github.com/morluto/rea/issues/16915)) ([0b633f7](https://github.com/morluto/rea/commit/0b633f747fd7e714b8a399e476d0772470ce2c89))
* **diagnostics:** reuse artifact range validation ([#16011](https://github.com/morluto/rea/issues/16011)) ([690b109](https://github.com/morluto/rea/commit/690b109ad25fd292854e0c184f0377a81be03e13))
* **docs:** compare translated readme links directly ([#16068](https://github.com/morluto/rea/issues/16068)) ([7bf3850](https://github.com/morluto/rea/commit/7bf3850b8fe064c882c4289385ec667b670593ce))
* **docs:** derive guide sources from unchanged routes ([#16093](https://github.com/morluto/rea/issues/16093)) ([00a0d98](https://github.com/morluto/rea/commit/00a0d986202357c28e0a4a27ced9d3e8025a0e07))
* **docs:** reuse the package guide route builder ([#17374](https://github.com/morluto/rea/issues/17374)) ([c88114c](https://github.com/morluto/rea/commit/c88114c3a3f9948c60368a4d514b383b091f212c))
* **docs:** share guide source path prefixes ([#16422](https://github.com/morluto/rea/issues/16422)) ([d4c100e](https://github.com/morluto/rea/commit/d4c100e9956430b0452f387eba402900aa0c58bb))
* **docs:** share product catalog reference checks ([#16340](https://github.com/morluto/rea/issues/16340)) ([d422981](https://github.com/morluto/rea/commit/d422981f4d8a1835f621cb503f21d068dc5bfa98))
* **doctor:** share provider check classification ([#15754](https://github.com/morluto/rea/issues/15754)) ([8412025](https://github.com/morluto/rea/commit/8412025724edbb4c153b22f98820a915c00bacbe))
* **doctor:** share the runtime check result ([#17361](https://github.com/morluto/rea/issues/17361)) ([a545387](https://github.com/morluto/rea/commit/a545387d462f2cbf34de35b4577662867784b26d))
* **dol:** reuse validated header sections ([#15978](https://github.com/morluto/rea/issues/15978)) ([1085c14](https://github.com/morluto/rea/commit/1085c1449114172510c483942674cdc1080ee61d))
* **domain:** derive projected error tags from the schema ([#17182](https://github.com/morluto/rea/issues/17182)) ([b37f453](https://github.com/morluto/rea/commit/b37f453baeff81a0e5c516a6a0c63e8d76051c3f))
* **domain:** reuse graph projection and validation helpers ([#15173](https://github.com/morluto/rea/issues/15173)) ([5a213e4](https://github.com/morluto/rea/commit/5a213e43cac104918ce22f322121d6af4de77627))
* **domain:** share exact timestamp fraction trimming ([#17158](https://github.com/morluto/rea/issues/17158)) ([137b69e](https://github.com/morluto/rea/commit/137b69ed504640459fd8a37e3afc019d622bb92c))
* **domain:** share string and name comparison results ([#16334](https://github.com/morluto/rea/issues/16334)) ([7e1cb05](https://github.com/morluto/rea/commit/7e1cb05849f70ec0090d282f347682e602ea02b0))
* **dotnet:** infer the inventory identity type ([#17210](https://github.com/morluto/rea/issues/17210)) ([5ab97d2](https://github.com/morluto/rea/commit/5ab97d24ef84c6893060fe6b6a80db51bfb063ee))
* **dotnet:** share artifact resource path handling ([#17486](https://github.com/morluto/rea/issues/17486)) ([d1966a5](https://github.com/morluto/rea/commit/d1966a5f987ad2eb42300fdd7f3746091c4ff422))
* **dotnet:** share assembly key classification ([#17040](https://github.com/morluto/rea/issues/17040)) ([7b7fe6b](https://github.com/morluto/rea/commit/7b7fe6bbbeab76cea1aedcf0e5159ffec4c67958))
* **dotnet:** share assembly reference row identity ([#15702](https://github.com/morluto/rea/issues/15702)) ([7851c78](https://github.com/morluto/rea/commit/7851c78de1d0dd1beb5f0bc2768e7d6383c91034))
* **dotnet:** share bundle cursor number reads ([#17134](https://github.com/morluto/rea/issues/17134)) ([4cc7571](https://github.com/morluto/rea/commit/4cc7571126a85375e4d42bca2b995596c0c8b55d))
* **dotnet:** share inline metadata string reads ([#15889](https://github.com/morluto/rea/issues/15889)) ([ccf6c6d](https://github.com/morluto/rea/commit/ccf6c6d1b82c3f86ea41c1f204ed3b29c52daaa2))
* **dotnet:** share managed signature decode issue classification ([#15689](https://github.com/morluto/rea/issues/15689)) ([c7cb5b1](https://github.com/morluto/rea/commit/c7cb5b15058f903081aeff5338fc6765efbdde3b))
* **dotnet:** share partial metadata failure projection ([#15723](https://github.com/morluto/rea/issues/15723)) ([3c79efe](https://github.com/morluto/rea/commit/3c79efe7197365cb477d431caf6d4f953b1b878d))
* **dotnet:** share resource payload range construction ([#17282](https://github.com/morluto/rea/issues/17282)) ([2bd179b](https://github.com/morluto/rea/commit/2bd179beadf36177806f50c54cb8277fe27b4ea5))
* **dotnet:** share serialized resource value construction ([#17114](https://github.com/morluto/rea/issues/17114)) ([b989672](https://github.com/morluto/rea/commit/b989672bf095209747095f80256140278bf33359))
* **dtbo:** consolidate header diagnostics ([#15774](https://github.com/morluto/rea/issues/15774)) ([a4c5180](https://github.com/morluto/rea/commit/a4c51800280b7a4f4c915422c9576107b12808e9))
* **dtbo:** share malformed field failures ([#17063](https://github.com/morluto/rea/issues/17063)) ([5a48a94](https://github.com/morluto/rea/commit/5a48a94961146801e70b52fee6e7ce6b0b962989))
* **dtbo:** share truncated field diagnostics ([#17098](https://github.com/morluto/rea/issues/17098)) ([40109b8](https://github.com/morluto/rea/commit/40109b81c80407654192f7620f337926e071ce40))
* **dwarf:** derive the compile-unit draft from its schema ([#16690](https://github.com/morluto/rea/issues/16690)) ([64f2e3e](https://github.com/morluto/rea/commit/64f2e3e93204371b8a85c8ad9c3b1ed7d6b81135))
* **dwarf:** reuse file inspection evidence ([#15585](https://github.com/morluto/rea/issues/15585)) ([1497102](https://github.com/morluto/rea/commit/14971020db80a68cb21f7ee4a11a8768d4e8c776))
* **dwarf:** share section and image metadata types ([#16985](https://github.com/morluto/rea/issues/16985)) ([27d1f06](https://github.com/morluto/rea/commit/27d1f06a8f788a6423e12268fc1559b788d7b908))
* **dwarf:** share validation issue construction ([#17256](https://github.com/morluto/rea/issues/17256)) ([ee635ae](https://github.com/morluto/rea/commit/ee635aec1c5a3678312fc27a9b39366835e17cda))
* **electron:** reuse AST edge input fields ([#17092](https://github.com/morluto/rea/issues/17092)) ([1212407](https://github.com/morluto/rea/commit/1212407b96bb2a68606a9cd08916772dd7285310))
* **electron:** share ESM native binding projection ([#16397](https://github.com/morluto/rea/issues/16397)) ([8eb8ea6](https://github.com/morluto/rea/commit/8eb8ea6873efce8e82e5ccdd93381fa336c84811))
* **electron:** share finding Evidence classification ([#16610](https://github.com/morluto/rea/issues/16610)) ([37881b8](https://github.com/morluto/rea/commit/37881b864fd7805c2b3db917e65100df07d46856))
* **electron:** share finding location types ([#16904](https://github.com/morluto/rea/issues/16904)) ([d17c2d5](https://github.com/morluto/rea/commit/d17c2d5b25d7cb5e815087d0d07893f38e9ae021))
* **elf:** centralize empty table range handling ([#15893](https://github.com/morluto/rea/issues/15893)) ([ecb62d0](https://github.com/morluto/rea/commit/ecb62d06169ff055d4b51227d41cf7c3fb6b05e1))
* **elf:** derive unwind records from the retained schema ([#16693](https://github.com/morluto/rea/issues/16693)) ([3f130ac](https://github.com/morluto/rea/commit/3f130ac90b68c4c0b968ba55f69ed5c880a436d7))
* **elf:** reuse classified note types for descriptor decoding ([#17304](https://github.com/morluto/rea/issues/17304)) ([334e65a](https://github.com/morluto/rea/commit/334e65a8cb710bd3350d90aac9197b0deea755d8))
* **elf:** reuse debug section location outcomes ([#15655](https://github.com/morluto/rea/issues/15655)) ([86239c7](https://github.com/morluto/rea/commit/86239c716b2b17d1163c53bc8687c6b6112c6954))
* **elf:** share dependency page assembly ([#16154](https://github.com/morluto/rea/issues/16154)) ([a8973af](https://github.com/morluto/rea/commit/a8973af87480d25295b14a716429f354d06e63bf))
* **elf:** share dependency view collection schemas ([#15780](https://github.com/morluto/rea/issues/15780)) ([6caa141](https://github.com/morluto/rea/commit/6caa141b3605869e886c1766302084851aee0abc))
* **elf:** share empty debug-link build ID records ([#16135](https://github.com/morluto/rea/issues/16135)) ([56f9215](https://github.com/morluto/rea/commit/56f9215346f1ea8104b652880ee6d04566154471))
* **elf:** share executable target family typing ([#16947](https://github.com/morluto/rea/issues/16947)) ([1dae82a](https://github.com/morluto/rea/commit/1dae82a0bf7f451ebb6bfce99ffcf060d39ee2de))
* **elf:** share GNU version record accounting ([#16133](https://github.com/morluto/rea/issues/16133)) ([7fe0c02](https://github.com/morluto/rea/commit/7fe0c023c26b61ef6b0018b2d63c85612c9dd2a2))
* **elf:** share kernel module entry-section validation ([#15875](https://github.com/morluto/rea/issues/15875)) ([48a29fc](https://github.com/morluto/rea/commit/48a29fcc15f0c6e3e265ea5c336fdc26c332b79f))
* **elf:** share kernel version report fields ([#16286](https://github.com/morluto/rea/issues/16286)) ([f1c1787](https://github.com/morluto/rea/commit/f1c1787b8fb7a72b6027a4395e31e44536648903))
* **elf:** share note table scanning ([#15488](https://github.com/morluto/rea/issues/15488)) ([ee3f887](https://github.com/morluto/rea/commit/ee3f8879676604f8a630f3e9d479d4e4852206e7))
* **elf:** share unwind-header result assembly ([#15735](https://github.com/morluto/rea/issues/15735)) ([160df1c](https://github.com/morluto/rea/commit/160df1cda3f833ac0a155ca143e0b558e29a2dd1))
* **elf:** share version table admission ([#15514](https://github.com/morluto/rea/issues/15514)) ([8535d82](https://github.com/morluto/rea/commit/8535d8215884ab87fbfb6de91fd0f30de8eaad5a))
* **environment:** classify learned identifier pairs once ([#15828](https://github.com/morluto/rea/issues/15828)) ([74fa22c](https://github.com/morluto/rea/commit/74fa22cc71fa9d7360bc9d7498853f7f7f48bb7b))
* **environment:** reuse applied write effect fields ([#17110](https://github.com/morluto/rea/issues/17110)) ([f6dc1c7](https://github.com/morluto/rea/commit/f6dc1c7f848ba5de016a5917fe7105a40b553f25))
* **environment:** reuse comparison position type ([#17103](https://github.com/morluto/rea/issues/17103)) ([ce3d14f](https://github.com/morluto/rea/commit/ce3d14f5e3112e49700cfe9b159fdecee8236c45))
* **environment:** reuse create write evidence ([#17133](https://github.com/morluto/rea/issues/17133)) ([7f2e2c0](https://github.com/morluto/rea/commit/7f2e2c0e06de550959b55ec64f8ee0415efd8b25))
* **environment:** reuse state entity provenance fields ([#17097](https://github.com/morluto/rea/issues/17097)) ([ef161b0](https://github.com/morluto/rea/commit/ef161b00b075267bb064667a732da38e800a5612))
* **environment:** share argument name reservation ([#15896](https://github.com/morluto/rea/issues/15896)) ([c8beaeb](https://github.com/morluto/rea/commit/c8beaeb995f8f5a326894e80ae5d54fe6d2dd2db))
* **environment:** share epoch clock result assembly ([#17556](https://github.com/morluto/rea/issues/17556)) ([f6a6420](https://github.com/morluto/rea/commit/f6a642017f634a73955543192d9ceca2fc485758))
* **environment:** share item read target typing ([#16959](https://github.com/morluto/rea/issues/16959)) ([7e3b70e](https://github.com/morluto/rea/commit/7e3b70e43a2936a37aa9b0e42aaa58485355e326))
* **environment:** share JSON scalar traversal ([#17560](https://github.com/morluto/rea/issues/17560)) ([020050d](https://github.com/morluto/rea/commit/020050dfb89f41c9423a4a3e293ca52c1dc62ef5))
* **environment:** share nested response member updates ([#17555](https://github.com/morluto/rea/issues/17555)) ([671c2f9](https://github.com/morluto/rea/commit/671c2f93a364c17b9d1fb50b6281c244f863c128))
* **environment:** share recorded list selection ([#16287](https://github.com/morluto/rea/issues/16287)) ([504064c](https://github.com/morluto/rea/commit/504064c4b9af493dc23f8634ab8169c2953100a2))
* **environment:** share recorded query matching ([#16623](https://github.com/morluto/rea/issues/16623)) ([f42d7bf](https://github.com/morluto/rea/commit/f42d7bfd494023962e091d7df5a5abb5744a9f81))
* **environment:** share recorded-answer fallback ([#16284](https://github.com/morluto/rea/issues/16284)) ([bfe2c7c](https://github.com/morluto/rea/commit/bfe2c7cf0c54d53531c3048e052141df927156d8))
* **environment:** share sibling route grouping keys ([#16146](https://github.com/morluto/rea/issues/16146)) ([a365354](https://github.com/morluto/rea/commit/a365354ec5c85645eb1818f9e93236f3567766c3))
* **environment:** share state entity key extraction ([#15688](https://github.com/morluto/rea/issues/15688)) ([c62e1fe](https://github.com/morluto/rea/commit/c62e1fe51eba0674372c953cf01601f82d3cc720))
* **environment:** share trimmed clock format widening ([#17568](https://github.com/morluto/rea/issues/17568)) ([5770300](https://github.com/morluto/rea/commit/57703008f39a50e62c1d732358733bae6f36bfed))
* **environment:** share two-value difference formatting ([#16269](https://github.com/morluto/rea/issues/16269)) ([53afc0b](https://github.com/morluto/rea/commit/53afc0b14a06f96c13a065e6e5d16f7199bcce84))
* **environment:** share write change evidence fields ([#17107](https://github.com/morluto/rea/issues/17107)) ([e7849a1](https://github.com/morluto/rea/commit/e7849a193662f9010c6451ae22c3badbbd459de4))
* **errors:** reuse nested input issue traversal ([#15467](https://github.com/morluto/rea/issues/15467)) ([773903d](https://github.com/morluto/rea/commit/773903d90f489b224d90a42b37e9de897b6e4422))
* **errors:** share top-level projection options ([#15768](https://github.com/morluto/rea/issues/15768)) ([3e25603](https://github.com/morluto/rea/commit/3e2560349674b3753769b4d11d5d96e6fcac4e95))
* **errors:** share unavailable binary target classifications ([#15764](https://github.com/morluto/rea/issues/15764)) ([64fbea6](https://github.com/morluto/rea/commit/64fbea619128f7629e2f461c4572319a747cf859))
* **esp-nvs:** share caller evidence finalization ([#16101](https://github.com/morluto/rea/issues/16101)) ([f6de954](https://github.com/morluto/rea/commit/f6de954b8bbddde445ea94cc1ee5081bebd7dd9f))
* **esp-nvs:** track claims by selected chunk ([#15765](https://github.com/morluto/rea/issues/15765)) ([79855af](https://github.com/morluto/rea/commit/79855af75597d25157a23fb51dd2570036c82d55))
* **esp:** derive OTA report types from the metadata schema ([#16702](https://github.com/morluto/rea/issues/16702)) ([5135ffc](https://github.com/morluto/rea/commit/5135ffc030b39fb17c5e50e877d4880718a21aa5))
* **esp:** reuse flash plan location field types ([#17123](https://github.com/morluto/rea/issues/17123)) ([039fd9b](https://github.com/morluto/rea/commit/039fd9b3a6db2241bfaf88f1d4460108ee60fc29))
* **esp:** share NVS primitive projection ([#17150](https://github.com/morluto/rea/issues/17150)) ([40be9a3](https://github.com/morluto/rea/commit/40be9a3a1cae1a58ad750e6bc3297e2917ea1420))
* **evaluation:** summarize scenario totals in one pass ([#16481](https://github.com/morluto/rea/issues/16481)) ([5cfc8ed](https://github.com/morluto/rea/commit/5cfc8edb98caf86224d4e5a67af501dde52948c1))
* **evidence:** compare bundle history prefixes directly ([#16173](https://github.com/morluto/rea/issues/16173)) ([c455a85](https://github.com/morluto/rea/commit/c455a85916b6a64abc15753a5724bbdfe53f1696))
* **evidence:** derive artifact comparison status from counts ([#16531](https://github.com/morluto/rea/issues/16531)) ([e32bb0e](https://github.com/morluto/rea/commit/e32bb0e3acbbb84fa5ed024406a3aa59a761c943))
* **evidence:** derive inventory root format metadata once ([#16575](https://github.com/morluto/rea/issues/16575)) ([a35aaf5](https://github.com/morluto/rea/commit/a35aaf54a241b1de536808da065f84155436d6c4))
* **evidence:** derive managed method status from diagnostics ([#16525](https://github.com/morluto/rea/issues/16525)) ([d955fa2](https://github.com/morluto/rea/commit/d955fa2b02fb314b220ea4a6d0023acc014399a8))
* **evidence:** inline shared capture record grouping ([#16537](https://github.com/morluto/rea/issues/16537)) ([fb56a26](https://github.com/morluto/rea/commit/fb56a26b0b99acec2c4e5b0fc1add8df38e350d3))
* **evidence:** keep the first serialized page with its cursor ([#16709](https://github.com/morluto/rea/issues/16709)) ([7caaf69](https://github.com/morluto/rea/commit/7caaf696431ea7c02859ef95044da95e65f185a1))
* **evidence:** reuse artifact inventory member lookups ([#17466](https://github.com/morluto/rea/issues/17466)) ([f1bc475](https://github.com/morluto/rea/commit/f1bc4757b3cb6a9af9bfd19748c8d53bee8ddf76))
* **evidence:** reuse canonical manifest ordering ([#15574](https://github.com/morluto/rea/issues/15574)) ([cb9e54a](https://github.com/morluto/rea/commit/cb9e54afbb43dbde9ee633e9912646e3f4399a2b))
* **evidence:** reuse LabVIEW artifact context fields ([#16567](https://github.com/morluto/rea/issues/16567)) ([297c5e6](https://github.com/morluto/rea/commit/297c5e6eabe17012ba348bc8e63f454557458dae))
* **evidence:** reuse observed file reports for binary metadata ([#15161](https://github.com/morluto/rea/issues/15161)) ([546f94f](https://github.com/morluto/rea/commit/546f94f76678879c088e1779784a3c389ff2bcd1))
* **evidence:** reuse reconstruction ledger canonical ordering ([#16549](https://github.com/morluto/rea/issues/16549)) ([0cce417](https://github.com/morluto/rea/commit/0cce4177856335944cad50a90b6afe559f7f2120))
* **evidence:** reuse runtime mapping canonical ordering ([#16544](https://github.com/morluto/rea/issues/16544)) ([fdd43a5](https://github.com/morluto/rea/commit/fdd43a5a920b9fca65b4c70b92a223c9268c4dc1))
* **evidence:** reuse summary excerpt cut points ([#17221](https://github.com/morluto/rea/issues/17221)) ([6086f1b](https://github.com/morluto/rea/commit/6086f1b7440a741840fc081cc9819a271fd29442))
* **evidence:** reuse unpaired bundle membership ([#17303](https://github.com/morluto/rea/issues/17303)) ([5601f32](https://github.com/morluto/rea/commit/5601f32cce404ad2c7d2461d6b4cfde8c510117a))
* **evidence:** share artifact inventory index lookup ([#16498](https://github.com/morluto/rea/issues/16498)) ([19c113a](https://github.com/morluto/rea/commit/19c113a89351bdd8fd1062639b6fb1025eaaeded))
* **evidence:** share bundle comparison change keys ([#16570](https://github.com/morluto/rea/issues/16570)) ([23c684e](https://github.com/morluto/rea/commit/23c684e226e14702d553f558b67ce59911e797c0))
* **evidence:** share bundle comparison source index ([#16519](https://github.com/morluto/rea/issues/16519)) ([a59694d](https://github.com/morluto/rea/commit/a59694d492413750108b205ac5b2a332e5a29230))
* **evidence:** share bundle inspection option types ([#16509](https://github.com/morluto/rea/issues/16509)) ([474c053](https://github.com/morluto/rea/commit/474c0537c3a37b864127c155ab8cab1c903358a6))
* **evidence:** share call comparison coverage projection ([#16522](https://github.com/morluto/rea/issues/16522)) ([47c6be0](https://github.com/morluto/rea/commit/47c6be04ee814f1dfeb3392f1e9f0de880d20965))
* **evidence:** share cleanup observation promotion ([#15825](https://github.com/morluto/rea/issues/15825)) ([ac02fee](https://github.com/morluto/rea/commit/ac02fee207dcabec3e69c5e901a6a3b61e75a544))
* **evidence:** share composed observation mapping ([#16512](https://github.com/morluto/rea/issues/16512)) ([a0fa9a2](https://github.com/morluto/rea/commit/a0fa9a2618786e090ea96f075192086e78e9169a))
* **evidence:** share JavaScript fact bucket selection ([#16565](https://github.com/morluto/rea/issues/16565)) ([b8f19d0](https://github.com/morluto/rea/commit/b8f19d07a6ef31e30a9a3078f7b62ea96e1fd1f6))
* **evidence:** share metadata report subject facts ([#15678](https://github.com/morluto/rea/issues/15678)) ([f147d79](https://github.com/morluto/rea/commit/f147d79efd237e27b3ff49ac38d6694a30a21a9b))
* **evidence:** share mobile inventory projection setup ([#16503](https://github.com/morluto/rea/issues/16503)) ([e6caca1](https://github.com/morluto/rea/commit/e6caca151f40293612ab766d9ead8c8de96a2e37))
* **evidence:** share native export page projection ([#16571](https://github.com/morluto/rea/issues/16571)) ([4f0ede3](https://github.com/morluto/rea/commit/4f0ede3153e15cc3a94b2957a638baac8ef446dd))
* **evidence:** share normalized result validation ([#16029](https://github.com/morluto/rea/issues/16029)) ([4a431f9](https://github.com/morluto/rea/commit/4a431f9302624f700bb65d4510c7402d328cfefb))
* **evidence:** share PE summary DLL row projection ([#16551](https://github.com/morluto/rea/issues/16551)) ([8c780e6](https://github.com/morluto/rea/commit/8c780e60d5c60156fb096e7bc40f24d57257a3c6))
* **evidence:** share record paging options ([#17140](https://github.com/morluto/rea/issues/17140)) ([cc2aab0](https://github.com/morluto/rea/commit/cc2aab01fd30cd3e9f4101e334648965cfae84f7))
* **evidence:** share request input type projection ([#16451](https://github.com/morluto/rea/issues/16451)) ([524c763](https://github.com/morluto/rea/commit/524c76396a1acc51b80538d1834ab8dea49d11c4))
* **evidence:** share retained-page schema dispatch ([#17232](https://github.com/morluto/rea/issues/17232)) ([8d23aef](https://github.com/morluto/rea/commit/8d23aefb89e610047b636a7161be52ebb8e9d3e9))
* **evidence:** share revision field issue construction ([#17261](https://github.com/morluto/rea/issues/17261)) ([b8aa14f](https://github.com/morluto/rea/commit/b8aa14f2bbd968a5f132550e6cecd671d7d93aca))
* **evidence:** share semantic event relation projection ([#16528](https://github.com/morluto/rea/issues/16528)) ([5e94333](https://github.com/morluto/rea/commit/5e94333dcbb88aafd935f4d0bb9b8313a90b2fa6))
* **evidence:** share snapshot entry traversal ([#17537](https://github.com/morluto/rea/issues/17537)) ([5f05287](https://github.com/morluto/rea/commit/5f0528753bc42680c3653250cf911ebbb712b8a8))
* **evidence:** share the function comparison record builder ([#16679](https://github.com/morluto/rea/issues/16679)) ([f7f3d61](https://github.com/morluto/rea/commit/f7f3d61d0b41fb87af223f70b4e8fef63ced8854))
* **evidence:** share unknown history grouping ([#15599](https://github.com/morluto/rea/issues/15599)) ([86a56f2](https://github.com/morluto/rea/commit/86a56f23c22ab92b707350bf10455609e0abf3d2))
* **evidence:** share unresolved text comparison output ([#16493](https://github.com/morluto/rea/issues/16493)) ([47906c1](https://github.com/morluto/rea/commit/47906c1c1da2361ca199f877a6f5651144187ba2))
* **evidence:** share UTF-16 page boundary checks ([#16539](https://github.com/morluto/rea/issues/16539)) ([9cf7aeb](https://github.com/morluto/rea/commit/9cf7aeb770dee7b04d76ffd346ab4af1d003aac2))
* **evidence:** share web bundle page finalization ([#16527](https://github.com/morluto/rea/issues/16527)) ([d0e94a1](https://github.com/morluto/rea/commit/d0e94a19e1f76f083493db4ec04427ae0aa92436))
* **evidence:** share web-bundle capture omission facts ([#16548](https://github.com/morluto/rea/issues/16548)) ([6ab5539](https://github.com/morluto/rea/commit/6ab5539150d0f580a28a4b7db93c63f6d9fa4437))
* **evidence:** simplify artifact inspection coverage ([#16530](https://github.com/morluto/rea/issues/16530)) ([e259556](https://github.com/morluto/rea/commit/e25955686d775f0483bda4ecc7a2df83ca556511))
* **evidence:** simplify function comparison IDs ([#16800](https://github.com/morluto/rea/issues/16800)) ([8c92c75](https://github.com/morluto/rea/commit/8c92c75dacdfac4c572e734eb23ced73e6fdcb4c))
* **evidence:** slice retained byte entropy pages directly ([#16564](https://github.com/morluto/rea/issues/16564)) ([1de34cb](https://github.com/morluto/rea/commit/1de34cb530419683fe26a1f64f2efea89ab6dd4b))
* **evidence:** tally changed-behavior findings once ([#16491](https://github.com/morluto/rea/issues/16491)) ([5305166](https://github.com/morluto/rea/commit/53051663d3c5e262be112692d6f52444d034e8e5))
* **evm:** reuse interface observation fields ([#17046](https://github.com/morluto/rea/issues/17046)) ([ebe2feb](https://github.com/morluto/rea/commit/ebe2feb908674dfa9d1043efb79d60fd55b1c74f))
* **evtx:** return the published chunk row from the reader ([#16158](https://github.com/morluto/rea/issues/16158)) ([1cfca6c](https://github.com/morluto/rea/commit/1cfca6c987c1b08f288ee8804187135496184ee7))
* **evtx:** reuse caller parameters for evidence ([#17118](https://github.com/morluto/rea/issues/17118)) ([58a8f14](https://github.com/morluto/rea/commit/58a8f14a3f79310c323dc5fc8ff19785a77ca2e8))
* **evtx:** share archive result construction ([#16264](https://github.com/morluto/rea/issues/16264)) ([7c7cd6b](https://github.com/morluto/rea/commit/7c7cd6bc4accd664658f38f3c9d9e7e21739215b))
* **evtx:** share artifact summary projection helpers ([#15783](https://github.com/morluto/rea/issues/15783)) ([11ff41d](https://github.com/morluto/rea/commit/11ff41ddbbe0830972dc0b292751a89f463b1948))
* **evtx:** share chunk truncation diagnostics ([#16886](https://github.com/morluto/rea/issues/16886)) ([1add981](https://github.com/morluto/rea/commit/1add98146bffde3567417d4017cfd058b1894917))
* **evtx:** share record endpoint diagnostics ([#17283](https://github.com/morluto/rea/issues/17283)) ([35a1953](https://github.com/morluto/rea/commit/35a19537b4d327d0e413605354bbe3112049a227))
* **exports:** share exact and prefix name identity checks ([#16137](https://github.com/morluto/rea/issues/16137)) ([538e388](https://github.com/morluto/rea/commit/538e388e7428e56dcdf4ce531545c9016f8bf40a))
* **filesystem:** share Error-only missing-path checks ([#16870](https://github.com/morluto/rea/issues/16870)) ([2009922](https://github.com/morluto/rea/commit/20099225331f41100899737f4d3d0c86cc6621ec))
* **filesystem:** share reported missing-file checks ([#16865](https://github.com/morluto/rea/issues/16865)) ([0af8817](https://github.com/morluto/rea/commit/0af8817643d3a7d9f5169563d8e16fe7eb284138))
* **firmware:** aggregate source spans with address runs ([#16165](https://github.com/morluto/rea/issues/16165)) ([6da69f7](https://github.com/morluto/rea/commit/6da69f7f842912da6cbf50c48f35284e7ef6af57))
* **firmware:** derive the vector table summary schema ([#16070](https://github.com/morluto/rea/issues/16070)) ([c9b9376](https://github.com/morluto/rea/commit/c9b9376fc647b976a2878927eec70c22663be4d1))
* **firmware:** reuse resolved SVD item scope ([#17543](https://github.com/morluto/rea/issues/17543)) ([70738d0](https://github.com/morluto/rea/commit/70738d0ee3b83f168bbd6a680d9e21b5cf626663))
* **firmware:** reuse the DfuSe overlap range end ([#17183](https://github.com/morluto/rea/issues/17183)) ([3b7e6bb](https://github.com/morluto/rea/commit/3b7e6bb0193398d6882d0b573ec47eda0951ff49))
* **firmware:** reuse unsigned big-endian readers ([#15646](https://github.com/morluto/rea/issues/15646)) ([1bcf6ed](https://github.com/morluto/rea/commit/1bcf6eda476bb860607843da43937678a4250920))
* **firmware:** reuse vector table header context ([#16944](https://github.com/morluto/rea/issues/16944)) ([6815eb4](https://github.com/morluto/rea/commit/6815eb481fe0dd9d69c42dfc7ce4f4d3bf038f99))
* **firmware:** share admitted-file decoder buffering ([#15198](https://github.com/morluto/rea/issues/15198)) ([22511ed](https://github.com/morluto/rea/commit/22511ed8c4a81ac2bdee2545ec9d425e4bab715e))
* **firmware:** share ARM vector literal rows ([#17080](https://github.com/morluto/rea/issues/17080)) ([0413488](https://github.com/morluto/rea/commit/04134884455fd3fe9dc336d8799f665b10857f69))
* **firmware:** share backward rescan control ([#17521](https://github.com/morluto/rea/issues/17521)) ([a4e5fc2](https://github.com/morluto/rea/commit/a4e5fc26471133b7eece305b8faff318284edb10))
* **firmware:** share CMSIS-SVD XML device admission ([#16778](https://github.com/morluto/rea/issues/16778)) ([ad3014f](https://github.com/morluto/rea/commit/ad3014fddd8d142ae737a654b7251c64ad35608a))
* **firmware:** share compressed RISC-V access observations ([#17086](https://github.com/morluto/rea/issues/17086)) ([3543aee](https://github.com/morluto/rea/commit/3543aeec776b12f17c6827914cc584ded7b15364))
* **firmware:** share devicetree phandle declaration rules ([#17165](https://github.com/morluto/rea/issues/17165)) ([f6f3f5c](https://github.com/morluto/rea/commit/f6f3f5cfce48aedf040e146c95b9892592d56d39))
* **firmware:** share fixed file-size admission ([#17527](https://github.com/morluto/rea/issues/17527)) ([d1ca15b](https://github.com/morluto/rea/commit/d1ca15b66e348f298151efdf363b35125cd383eb))
* **firmware:** share fixed instruction table type ([#17149](https://github.com/morluto/rea/issues/17149)) ([8008507](https://github.com/morluto/rea/commit/8008507fc5f7d6c0fb50b6e68458219c50b1fe8b))
* **firmware:** share Intel HEX record type metadata ([#17180](https://github.com/morluto/rea/issues/17180)) ([9500b95](https://github.com/morluto/rea/commit/9500b958c4e5fa0cfc1bcf5a2443e2c71a3f4d99))
* **firmware:** share M68000 vector status rows ([#17238](https://github.com/morluto/rea/issues/17238)) ([dc9d6d3](https://github.com/morluto/rea/commit/dc9d6d3fe95ccce255aafa2b38352e9607a1f962))
* **firmware:** share malformed hex record results ([#16897](https://github.com/morluto/rea/issues/16897)) ([2d74f95](https://github.com/morluto/rea/commit/2d74f95fe5110278b73e295654d97fba71d8f93a))
* **firmware:** share missing dependency gap projection ([#16290](https://github.com/morluto/rea/issues/16290)) ([4630d8a](https://github.com/morluto/rea/commit/4630d8a7dca1d5d989c509c90e41ca771412d841))
* **firmware:** share private stream decoder inputs ([#16927](https://github.com/morluto/rea/issues/16927)) ([9ef5466](https://github.com/morluto/rea/commit/9ef54663005d773bf1e85665734edd73805ddb82))
* **firmware:** share sparse-image chunk accounting ([#16877](https://github.com/morluto/rea/issues/16877)) ([6cd4770](https://github.com/morluto/rea/commit/6cd4770f0b8564a095725cbbc14fe9951796117f))
* **firmware:** share SVD child text projection ([#16634](https://github.com/morluto/rea/issues/16634)) ([ced3d78](https://github.com/morluto/rea/commit/ced3d7837c4fefca9152cdba3deadadcd80f85a6))
* **firmware:** share SVD leading-zero normalization ([#16742](https://github.com/morluto/rea/issues/16742)) ([f47c701](https://github.com/morluto/rea/commit/f47c701b150636ed18935bbeb785a73740e4ffa8))
* **firmware:** share the AVR RESET slot projection ([#16692](https://github.com/morluto/rea/issues/16692)) ([700167c](https://github.com/morluto/rea/commit/700167cf82dad34197fedf25fc511ee9d106c798))
* **firmware:** share UBI header validation ([#17155](https://github.com/morluto/rea/issues/17155)) ([1202f89](https://github.com/morluto/rea/commit/1202f892e8a9c1988ed7e543d9181d1c15e2b8aa))
* **firmware:** share vector table omission reporting ([#16761](https://github.com/morluto/rea/issues/16761)) ([22d582d](https://github.com/morluto/rea/commit/22d582d26a2038e55e9cd3aaaeead3bab4cf012c))
* **firmware:** share vector table report headers ([#15837](https://github.com/morluto/rea/issues/15837)) ([7d8c766](https://github.com/morluto/rea/commit/7d8c7666904d7bee786874a2e3f538ad412e77f3))
* **firmware:** share vector view indexed rows ([#16670](https://github.com/morluto/rea/issues/16670)) ([fa9860b](https://github.com/morluto/rea/commit/fa9860ba787f230c925d40298a21edcc67ae0f6e))
* **firmware:** share x86 targetless control records ([#17249](https://github.com/morluto/rea/issues/17249)) ([d6bd425](https://github.com/morluto/rea/commit/d6bd4258e14284c57ebe1d6ef2ebc220a6a031fe))
* **fit:** share property string decoding ([#15876](https://github.com/morluto/rea/issues/15876)) ([0d4cddc](https://github.com/morluto/rea/commit/0d4cddc6984cef53007f3039e1d06aee5d32a88d))
* **flutter:** reuse ABI library result fields ([#16268](https://github.com/morluto/rea/issues/16268)) ([184e3be](https://github.com/morluto/rea/commit/184e3befb3a01a62361d0b9970e57d4fec29ce43))
* **flutter:** share snapshot hash scan loop ([#15500](https://github.com/morluto/rea/issues/15500)) ([77b97e0](https://github.com/morluto/rea/commit/77b97e009b950ecf60df7716e0c9be9bec7e3cbb))
* **gba:** remove the repeated header recognition check ([#16960](https://github.com/morluto/rea/issues/16960)) ([6392a16](https://github.com/morluto/rea/commit/6392a169d7d4acb926ed4ced26f29c1e4e6c5f8a))
* **gguf:** retain parsed progress rows once ([#16207](https://github.com/morluto/rea/issues/16207)) ([b731fb0](https://github.com/morluto/rea/commit/b731fb00f107de147ab6589da38ae27427f6f307))
* **ghidra:** compute the bridge read-only rule once ([#15442](https://github.com/morluto/rea/issues/15442)) ([806eb54](https://github.com/morluto/rea/commit/806eb54cba3d621c6db49b3455b3ba8539537fb3))
* **glb:** reuse the first BIN chunk record ([#16786](https://github.com/morluto/rea/issues/16786)) ([baa7871](https://github.com/morluto/rea/commit/baa7871e072155b751d9aced06c76ee99863e87c))
* **godot:** share desktop PCK header facts ([#15907](https://github.com/morluto/rea/issues/15907)) ([2c550d3](https://github.com/morluto/rea/commit/2c550d392912900f82d951c88ba25719e9367d8c))
* **go:** reuse parsed module replacement identity ([#15939](https://github.com/morluto/rea/issues/15939)) ([1d8be98](https://github.com/morluto/rea/commit/1d8be981a9fc5de7ad010c04d9511af10913e249))
* **go:** share binary image result construction ([#16283](https://github.com/morluto/rea/issues/16283)) ([f046970](https://github.com/morluto/rea/commit/f0469700a063102c31322878fc2ad6c98e3b015e))
* **go:** share metadata page projection ([#15496](https://github.com/morluto/rea/issues/15496)) ([5a1dddb](https://github.com/morluto/rea/commit/5a1dddb701f6e4c9380e8c7b53796607b6236f75))
* **go:** share named build-info section ranges ([#16763](https://github.com/morluto/rea/issues/16763)) ([9308567](https://github.com/morluto/rea/commit/9308567767a3d50dce95c4a12c2ecf93c8f32742))
* **go:** share report validation issue construction ([#17259](https://github.com/morluto/rea/issues/17259)) ([b8740d1](https://github.com/morluto/rea/commit/b8740d1e0abfcfc0d5d843a802221d34b362e332))
* **go:** share retained page field projection ([#16078](https://github.com/morluto/rea/issues/16078)) ([66fb81d](https://github.com/morluto/rea/commit/66fb81d21fdf7dd64a1010d1fc80b9c6203bffc6))
* **gpu:** decode admitted AMD metadata strings directly ([#15931](https://github.com/morluto/rea/issues/15931)) ([8acbabf](https://github.com/morluto/rea/commit/8acbabf4686b72b967717b841ba3d382ab8f48bf))
* **gpu:** derive evidence budget fields from the schema ([#16116](https://github.com/morluto/rea/issues/16116)) ([726175e](https://github.com/morluto/rea/commit/726175e2f4c3e81ae8aa960cf89c4af48fb765d2))
* **gpu:** read AMDGPU processor from its target match ([#16759](https://github.com/morluto/rea/issues/16759)) ([32769c7](https://github.com/morluto/rea/commit/32769c78d2cc1aa6098695bfde33991cf7210e35))
* **gpu:** reuse codec completion result typing ([#16968](https://github.com/morluto/rea/issues/16968)) ([6119c06](https://github.com/morluto/rea/commit/6119c066b73128f7fb031647cdd3874d5c4df335))
* **gpu:** share code object budget descriptors ([#17235](https://github.com/morluto/rea/issues/17235)) ([3309ed1](https://github.com/morluto/rea/commit/3309ed145a7773871fc120e7196b7f16dd6d1bd6))
* **gpu:** share code-object Evidence assembly ([#16195](https://github.com/morluto/rea/issues/16195)) ([9c1aa59](https://github.com/morluto/rea/commit/9c1aa598d3910aa8991ec4d8576c7d68eb53aa58))
* **gpu:** share PTX kernel location construction ([#16325](https://github.com/morluto/rea/issues/16325)) ([10dda65](https://github.com/morluto/rea/commit/10dda6557dff6f4dde18a990172a9a35530f8e72))
* **gpu:** share required projection fields ([#16400](https://github.com/morluto/rea/issues/16400)) ([b7215b3](https://github.com/morluto/rea/commit/b7215b3864dd68d6c4998ad1d7d264786f97dcd2))
* **gradle:** retain validated variant rows for projection ([#16727](https://github.com/morluto/rea/issues/16727)) ([1acbf9b](https://github.com/morluto/rea/commit/1acbf9b4d3612f053efbc4825c36faa1c12365a7))
* **gradle:** share variant row projection ([#16277](https://github.com/morluto/rea/issues/16277)) ([400d282](https://github.com/morluto/rea/commit/400d282848b43cbbdd54a2e5f341be3133efd713))
* **gradle:** share version decoding defaults ([#17333](https://github.com/morluto/rea/issues/17333)) ([e8549a3](https://github.com/morluto/rea/commit/e8549a3579e30a618395ded8fee75ca0ff895683))
* **graphql:** retain facts when charging their budget ([#15960](https://github.com/morluto/rea/issues/15960)) ([646e41d](https://github.com/morluto/rea/commit/646e41d3400b29f060ed8fd05d745cbdc8e04970))
* **graphql:** reuse recorded operation definitions ([#16826](https://github.com/morluto/rea/issues/16826)) ([754b2c3](https://github.com/morluto/rea/commit/754b2c3c5ea326d51c3d964af55da807dcd3d617))
* **graphql:** share collection page selector context ([#15904](https://github.com/morluto/rea/issues/15904)) ([8e5031b](https://github.com/morluto/rea/commit/8e5031b2e51fc5ab15051691aeb8174cbb974921))
* **graphql:** share required view fields ([#16406](https://github.com/morluto/rea/issues/16406)) ([6fff8e5](https://github.com/morluto/rea/commit/6fff8e57835576d168ea87a31b2acf27ba6b3e89))
* **graph:** reuse source-to-bundle candidate identities ([#16824](https://github.com/morluto/rea/issues/16824)) ([e5f4068](https://github.com/morluto/rea/commit/e5f4068a089cf9e054087f79454322a3fd2a6239))
* **graph:** share the feature seed text matcher ([#16829](https://github.com/morluto/rea/issues/16829)) ([37fbd69](https://github.com/morluto/rea/commit/37fbd6964e1f1278e3070ed8ad55ddef68f721b3))
* **graph:** share version relationship pair indexing ([#16810](https://github.com/morluto/rea/issues/16810)) ([42c9047](https://github.com/morluto/rea/commit/42c90474cb0b560d6a5bcade6f4ec57d625353d7))
* **guidance:** keep cache selection with bundle reads ([#16030](https://github.com/morluto/rea/issues/16030)) ([cc33989](https://github.com/morluto/rea/commit/cc339895c72f4bb914025c9a795a46e86a42794e))
* **guidance:** resolve parents from the section index ([#17357](https://github.com/morluto/rea/issues/17357)) ([f092e98](https://github.com/morluto/rea/commit/f092e98c2b8c2e2ead78f1506ff985d7cf6f4f88))
* **guidance:** share argument correction formatting ([#17384](https://github.com/morluto/rea/issues/17384)) ([91eac69](https://github.com/morluto/rea/commit/91eac692facace7ba0502a831ee0e08c7d676b9b))
* **guidance:** share documentation result formatting ([#15700](https://github.com/morluto/rea/issues/15700)) ([8c9516a](https://github.com/morluto/rea/commit/8c9516ae3e45294f842b8ff8ca4510f1c83c1d35))
* **guidance:** share invalid cursor errors ([#15806](https://github.com/morluto/rea/issues/15806)) ([b9e5a53](https://github.com/morluto/rea/commit/b9e5a53ff93da00055a3f4ede85936e54606e1ea))
* **guidance:** share token envelope decoding ([#15578](https://github.com/morluto/rea/issues/15578)) ([d3544eb](https://github.com/morluto/rea/commit/d3544eb95d542c38b2204b69ca94f95f78685c0e))
* **harmony:** collect runtime families during classification ([#15958](https://github.com/morluto/rea/issues/15958)) ([109c7c5](https://github.com/morluto/rea/commit/109c7c5ae3190d7e9fab7e5b8a34f708273bd01f))
* **il2cpp:** pair member table widths with their sections ([#16432](https://github.com/morluto/rea/issues/16432)) ([4f4ff76](https://github.com/morluto/rea/commit/4f4ff767e8da2a62578cfbe7ea16e44f8d05e8fd))
* **il2cpp:** select retained metadata rows directly ([#16081](https://github.com/morluto/rea/issues/16081)) ([a71a4b5](https://github.com/morluto/rea/commit/a71a4b55e9e97762928d08ec5117c8123c7f373c))
* **il2cpp:** share collection availability for counts ([#17431](https://github.com/morluto/rea/issues/17431)) ([0cb7fef](https://github.com/morluto/rea/commit/0cb7fef560e05f425052722545169910e9ba6902))
* **il2cpp:** share indexed row projection schemas ([#16616](https://github.com/morluto/rea/issues/16616)) ([6193977](https://github.com/morluto/rea/commit/61939775ca0645ed57168cf490fa718364ea5070))
* **il2cpp:** share metadata issue construction ([#17239](https://github.com/morluto/rea/issues/17239)) ([d459c17](https://github.com/morluto/rea/commit/d459c17b121d6d8fd1c726d53bc74df9718f6efc))
* **il2cpp:** share metadata prefix version construction ([#17273](https://github.com/morluto/rea/issues/17273)) ([0dc4e94](https://github.com/morluto/rea/commit/0dc4e94f2b46c8c3719de870aea72f4f549995e1))
* **il2cpp:** share metadata view state counts ([#15650](https://github.com/morluto/rea/issues/15650)) ([be205c9](https://github.com/morluto/rea/commit/be205c981c0aa24f9f454992c6e283f5d21360b3))
* **il2cpp:** share summary row omissions ([#16638](https://github.com/morluto/rea/issues/16638)) ([cef9ef4](https://github.com/morluto/rea/commit/cef9ef4adf7b302c809d8a81500ae52240042f25))
* **il2cpp:** share type member readback ([#17415](https://github.com/morluto/rea/issues/17415)) ([69e0059](https://github.com/morluto/rea/commit/69e00599fe7a65b17e622ca5d9bf04881fee205d))
* **image4:** derive reader facts from metadata schema ([#16657](https://github.com/morluto/rea/issues/16657)) ([5dd4efa](https://github.com/morluto/rea/commit/5dd4efa5accb24b1ebd7bd74a53695a28ca044f3))
* **image4:** reuse manifest contents state ([#17093](https://github.com/morluto/rea/issues/17093)) ([1ad61b1](https://github.com/morluto/rea/commit/1ad61b1441026803a41ccc0efe1eddce0bca699c))
* **image4:** share DER entry projection ([#16185](https://github.com/morluto/rea/issues/16185)) ([1018091](https://github.com/morluto/rea/commit/101809195508b9a98ac5bf4cd0871512f652cd10))
* **image4:** share fixed-limit failure projection ([#15484](https://github.com/morluto/rea/issues/15484)) ([16b91f3](https://github.com/morluto/rea/commit/16b91f3e67ac0a1b98e53dea20592d926f40cfb5))
* **image4:** share header result construction ([#17053](https://github.com/morluto/rea/issues/17053)) ([01f4bf7](https://github.com/morluto/rea/commit/01f4bf79c029a1fccea6089cb43f7253d3cf707f))
* **ines:** construct failures at their factory ([#16970](https://github.com/morluto/rea/issues/16970)) ([89455ae](https://github.com/morluto/rea/commit/89455aecbc3f6c1309a3cfe1a8fba2ea2a26fa47))
* **ines:** share region offset construction ([#16104](https://github.com/morluto/rea/issues/16104)) ([33790f4](https://github.com/morluto/rea/commit/33790f479f8aa45f189e295f748b9aa8f2b39478))
* **inventory:** forward reader-owned snapshot facts ([#15846](https://github.com/morluto/rea/issues/15846)) ([d70e3c0](https://github.com/morluto/rea/commit/d70e3c0afe11a9d3f6428d217d5429bded978c5e))
* **inventory:** infer extraction wrapper result types ([#16993](https://github.com/morluto/rea/issues/16993)) ([9af9305](https://github.com/morluto/rea/commit/9af9305a1764e8d203455b008ca8ce1d62cb7c91))
* **inventory:** reuse ordered row pagination ([#16441](https://github.com/morluto/rea/issues/16441)) ([986e5ad](https://github.com/morluto/rea/commit/986e5ad05d9b858901dfdb0a010a89ed3fc42657))
* **inventory:** reuse parsed inspection sources ([#15984](https://github.com/morluto/rea/issues/15984)) ([19b9c89](https://github.com/morluto/rea/commit/19b9c89e88577dbaa858ee4ae630a9a8a2a20dde))
* **inventory:** share page result projection ([#15909](https://github.com/morluto/rea/issues/15909)) ([e31cdb4](https://github.com/morluto/rea/commit/e31cdb45c9dc47c90b1f32e363bf124c7a3129b2))
* **inventory:** share scan result collections ([#16437](https://github.com/morluto/rea/issues/16437)) ([6dda69d](https://github.com/morluto/rea/commit/6dda69dc1d162d1b00034e5d3950e2957c6d35da))
* **investigation:** finish linked Evidence through one path ([#15860](https://github.com/morluto/rea/issues/15860)) ([761b7a4](https://github.com/morluto/rea/commit/761b7a439a6e084744f4b23e9518d296103f3338))
* **investigation:** reuse Unknown registry read contracts ([#16972](https://github.com/morluto/rea/issues/16972)) ([56e38d0](https://github.com/morluto/rea/commit/56e38d08483492e3f6e6bbb9dcb4a05747bb6679))
* **investigation:** share retained evidence resolution ([#16229](https://github.com/morluto/rea/issues/16229)) ([18dad5a](https://github.com/morluto/rea/commit/18dad5a9e1ae6a5a44f10555787fdac89cc1ce4b))
* **iso9660:** derive primary volume type from its parser ([#17313](https://github.com/morluto/rea/issues/17313)) ([ef979c6](https://github.com/morluto/rea/commit/ef979c652838ef17677f02f9017b246a4c4a91e9))
* **iso9660:** reuse exact preparation reads ([#17129](https://github.com/morluto/rea/issues/17129)) ([23a1256](https://github.com/morluto/rea/commit/23a12565688b3e36cc10de4d468fac5a9b958144))
* **iso9660:** reuse unpaired surrogate matcher ([#15902](https://github.com/morluto/rea/issues/15902)) ([8333d1c](https://github.com/morluto/rea/commit/8333d1c655a07176f9c1f03826409eb576381abc))
* **iso9660:** share primary volume descriptor fields ([#17087](https://github.com/morluto/rea/issues/17087)) ([fc1d3d3](https://github.com/morluto/rea/commit/fc1d3d38647fda98cb18edf538603e58fec1c890))
* **iso9660:** share reader limit metadata construction ([#17207](https://github.com/morluto/rea/issues/17207)) ([f2883cf](https://github.com/morluto/rea/commit/f2883cfe50cdb19082df9c72eb3911e457f01697))
* **iso9660:** share timestamp formatting ([#16226](https://github.com/morluto/rea/issues/16226)) ([dc6f34c](https://github.com/morluto/rea/commit/dc6f34cad7ad3afc508a4f334c092540a8f6386e))
* **javascript:** append matched comparison limitations directly ([#17570](https://github.com/morluto/rea/issues/17570)) ([8add0d0](https://github.com/morluto/rea/commit/8add0d054cf57cf217dc5dc90d39bcc9f923e9cf))
* **javascript:** count version comparison outcomes together ([#16057](https://github.com/morluto/rea/issues/16057)) ([345caad](https://github.com/morluto/rea/commit/345caadc6c69ebfb85362efc87e6d790d0564dea))
* **javascript:** derive the reconstruction result from its canonical schema ([#16705](https://github.com/morluto/rea/issues/16705)) ([b8492da](https://github.com/morluto/rea/commit/b8492dac721686b2bf7a3526e1e546a72ec607ed))
* **javascript:** derive version match keys from the schema ([#17179](https://github.com/morluto/rea/issues/17179)) ([0cb54bb](https://github.com/morluto/rea/commit/0cb54bbd0815ff8709d915f63f10786cc94d96a5))
* **javascript:** inline application graph identity inputs ([#17204](https://github.com/morluto/rea/issues/17204)) ([de1a871](https://github.com/morluto/rea/commit/de1a8719acfeced82d40d2659b4f1159e7941647))
* **javascript:** pass unmatched application nodes directly ([#16694](https://github.com/morluto/rea/issues/16694)) ([e32651e](https://github.com/morluto/rea/commit/e32651e413c6dbec84315d969a649341b4264804))
* **javascript:** remove constant return-shape projection counters ([#16735](https://github.com/morluto/rea/issues/16735)) ([a682c9c](https://github.com/morluto/rea/commit/a682c9c12bf7e3b26bad1976b770b9c2ee0ded18))
* **javascript:** reuse authenticated comparison source projection ([#16024](https://github.com/morluto/rea/issues/16024)) ([880d032](https://github.com/morluto/rea/commit/880d0325597297e50caf63bebdc76e0fe9e71747))
* **javascript:** reuse graph Evidence context type ([#17161](https://github.com/morluto/rea/issues/17161)) ([fcec03f](https://github.com/morluto/rea/commit/fcec03f16cd98e8b9a58f24e399117311c83dec5))
* **javascript:** reuse invalid source-map projection ([#16265](https://github.com/morluto/rea/issues/16265)) ([100dcab](https://github.com/morluto/rea/commit/100dcabeb615dda73d0034e473bd89fcfc9a3938))
* **javascript:** reuse projected runtime entities for edges ([#16658](https://github.com/morluto/rea/issues/16658)) ([944a998](https://github.com/morluto/rea/commit/944a998caf1a5e9d841297b0d560ff028cd2ab80))
* **javascript:** reuse registered limit provenance types ([#16913](https://github.com/morluto/rea/issues/16913)) ([c1494f5](https://github.com/morluto/rea/commit/c1494f5aa8b307f8d65c3b8e3e3df0a988900229))
* **javascript:** reuse route inventory row types ([#17154](https://github.com/morluto/rea/issues/17154)) ([d417ef9](https://github.com/morluto/rea/commit/d417ef94b55928398e599d6ac818680d6187c813))
* **javascript:** reuse semantic call collector output ([#17113](https://github.com/morluto/rea/issues/17113)) ([dbf65d0](https://github.com/morluto/rea/commit/dbf65d093f603599ca550c4711a2a536f13de57d))
* **javascript:** reuse source-map original evidence ([#15989](https://github.com/morluto/rea/issues/15989)) ([1ef8442](https://github.com/morluto/rea/commit/1ef8442117690d928e580c4857bb0f6108c1cec5))
* **javascript:** reuse the semantic extractor identity ([#17024](https://github.com/morluto/rea/issues/17024)) ([bac436a](https://github.com/morluto/rea/commit/bac436aba87bbc9c37d4cbfe98ee4f97ecd20ff2))
* **javascript:** reuse V8 target location typing ([#17004](https://github.com/morluto/rea/issues/17004)) ([a4a5506](https://github.com/morluto/rea/commit/a4a5506ba680dbadf82d881bf5a73b8290c40085))
* **javascript:** share application Evidence example counts ([#16655](https://github.com/morluto/rea/issues/16655)) ([efeba59](https://github.com/morluto/rea/commit/efeba59fdadbdb1185777542334e615332704540))
* **javascript:** share artifact graph evidence construction ([#16109](https://github.com/morluto/rea/issues/16109)) ([40dda21](https://github.com/morluto/rea/commit/40dda21d9091bf49a55344270d7f331d4b16da9d))
* **javascript:** share binding input fields ([#16965](https://github.com/morluto/rea/issues/16965)) ([f0dba50](https://github.com/morluto/rea/commit/f0dba5006a5f3118c885c09e8be2e1d351c5a6f0))
* **javascript:** share built-in graph relation resolution ([#15881](https://github.com/morluto/rea/issues/15881)) ([f8767e9](https://github.com/morluto/rea/commit/f8767e9b7115991567899b9c3e52ec8a780ab4e3))
* **javascript:** share bundler registration retention ([#16026](https://github.com/morluto/rea/issues/16026)) ([552fc71](https://github.com/morluto/rea/commit/552fc7149ad902ad71ee2fcd312b76e915a6a448))
* **javascript:** share bundler runtime edge projection ([#16044](https://github.com/morluto/rea/issues/16044)) ([cc01f91](https://github.com/morluto/rea/commit/cc01f9116182c79f49f5a556e85e2d7daea60448))
* **javascript:** share container entry graph identities ([#16293](https://github.com/morluto/rea/issues/16293)) ([4af8651](https://github.com/morluto/rea/commit/4af8651f6d6864974f0792b54743b52acda1931d))
* **javascript:** share Electron graph edge projection ([#15479](https://github.com/morluto/rea/issues/15479)) ([3e565f4](https://github.com/morluto/rea/commit/3e565f4bf638bee3eb19e822ed52758118a3dbf6))
* **javascript:** share Evidence parameter projection ([#16604](https://github.com/morluto/rea/issues/16604)) ([b2cf8db](https://github.com/morluto/rea/commit/b2cf8db8769f8ccca4e5f795476f7e2852f40fbd))
* **javascript:** share graph comparison input fields ([#16974](https://github.com/morluto/rea/issues/16974)) ([bff6da7](https://github.com/morluto/rea/commit/bff6da74499f86ec7079c17089d6eb32acd04a6c))
* **javascript:** share graph finding source projection ([#16243](https://github.com/morluto/rea/issues/16243)) ([103fbab](https://github.com/morluto/rea/commit/103fbabb6c2eb53307ccd0e4843f79a83fa855bd))
* **javascript:** share literal definition graph edges ([#16619](https://github.com/morluto/rea/issues/16619)) ([e1241ad](https://github.com/morluto/rea/commit/e1241ad89a96e27f44376dabc2c012784475341e))
* **javascript:** share Next package directory indexing ([#16592](https://github.com/morluto/rea/issues/16592)) ([7f944d3](https://github.com/morluto/rea/commit/7f944d35dc417a8f15428d90d711a9cc777946f8))
* **javascript:** share partial reconciliation coverage ([#16624](https://github.com/morluto/rea/issues/16624)) ([b26f745](https://github.com/morluto/rea/commit/b26f745f5a6899fdc35931353571a016cfd5b091))
* **javascript:** share pending call types ([#16978](https://github.com/morluto/rea/issues/16978)) ([0662e39](https://github.com/morluto/rea/commit/0662e39beb850bca4c40bbf733357d66451ab7d4))
* **javascript:** share Promise graph edge construction ([#16617](https://github.com/morluto/rea/issues/16617)) ([d44c398](https://github.com/morluto/rea/commit/d44c3983bffc50ee83e37c056d332a05c15ee5d0))
* **javascript:** share reference resolution projection ([#16614](https://github.com/morluto/rea/issues/16614)) ([c33ca2b](https://github.com/morluto/rea/commit/c33ca2b4f08fc8e0987ff6ee085d8acc00ac34f4))
* **javascript:** share semantic boundary relation selection ([#17227](https://github.com/morluto/rea/issues/17227)) ([009fd9a](https://github.com/morluto/rea/commit/009fd9a0b4061a4b63149b0b7b34aebc47c9f589))
* **javascript:** share semantic callable node lookup ([#16018](https://github.com/morluto/rea/issues/16018)) ([3abd5b2](https://github.com/morluto/rea/commit/3abd5b25cdf7d8ad9d34731c1f8cf6035c034a14))
* **javascript:** share semantic coverage type facts ([#16898](https://github.com/morluto/rea/issues/16898)) ([4428de6](https://github.com/morluto/rea/commit/4428de6a35eba55d055d3df895b9fb154d74ba60))
* **javascript:** share semantic discovery page projection ([#15474](https://github.com/morluto/rea/issues/15474)) ([9c6fd8a](https://github.com/morluto/rea/commit/9c6fd8a5bac089a98d2b0ccd92b36226de33cf0a))
* **javascript:** share semantic fingerprint commitments ([#15481](https://github.com/morluto/rea/issues/15481)) ([d9b9836](https://github.com/morluto/rea/commit/d9b98366d82c2d51c206f4fc4b9cb8fe7d542e8d))
* **javascript:** share semantic map list appends ([#15639](https://github.com/morluto/rea/issues/15639)) ([82eebbc](https://github.com/morluto/rea/commit/82eebbcb1e42abf2283a6a3c102c05ceb1dbe26f))
* **javascript:** share semantic query context ([#16339](https://github.com/morluto/rea/issues/16339)) ([e79a913](https://github.com/morluto/rea/commit/e79a913f203ddea564b6bb43f7c4ba28af07521c))
* **javascript:** share semantic query result finalization ([#16367](https://github.com/morluto/rea/issues/16367)) ([a0bbc9d](https://github.com/morluto/rea/commit/a0bbc9d59fb42e542922f750b9dad499b4790654))
* **javascript:** share source omission projection ([#16622](https://github.com/morluto/rea/issues/16622)) ([00ac17c](https://github.com/morluto/rea/commit/00ac17c693d2f53e990602ad348fd0cdc12cdcfe))
* **javascript:** share static finding source lookup ([#16210](https://github.com/morluto/rea/issues/16210)) ([c98e199](https://github.com/morluto/rea/commit/c98e199c526c46ea6f52e48c2df960f0c7b2292b))
* **javascript:** share static request receiver recognition ([#16684](https://github.com/morluto/rea/issues/16684)) ([283b445](https://github.com/morluto/rea/commit/283b4458d0a2e3f8d17bcf9658e1bea36d2741d1))
* **javascript:** share the data-effect argument type ([#17191](https://github.com/morluto/rea/issues/17191)) ([1945231](https://github.com/morluto/rea/commit/19452317addb12755f51c81548e1010ec28fe308))
* **javascript:** share transfer read result typing ([#16981](https://github.com/morluto/rea/issues/16981)) ([d464573](https://github.com/morluto/rea/commit/d464573d4e1b21eaba887eadaa46b71536511e24))
* **javascript:** share unknown export comparison rows ([#17015](https://github.com/morluto/rea/issues/17015)) ([25c3b3b](https://github.com/morluto/rea/commit/25c3b3b48ca951eed4ec8d09468bda1ae4e3382e))
* **javascript:** share unresolved module target projection ([#15979](https://github.com/morluto/rea/issues/15979)) ([e0a1522](https://github.com/morluto/rea/commit/e0a152291174991fc34da9e32a310f213415877b))
* **javascript:** share workflow graph input validation ([#15864](https://github.com/morluto/rea/issues/15864)) ([9ec3ca8](https://github.com/morluto/rea/commit/9ec3ca87bc524f0e2089387e2bf582ba07b9ea5c))
* **javascript:** tally export shape changes in one pass ([#15924](https://github.com/morluto/rea/issues/15924)) ([01d98ff](https://github.com/morluto/rea/commit/01d98ffe142b11092f1ade4db8654b5a06915dfc))
* **javascript:** use recorded version match confidence ([#16358](https://github.com/morluto/rea/issues/16358)) ([d5127d1](https://github.com/morluto/rea/commit/d5127d16cb94db04cdad811e6649e524157f68da))
* **java:** share build-metadata diagnostic format ([#16819](https://github.com/morluto/rea/issues/16819)) ([c2e384c](https://github.com/morluto/rea/commit/c2e384c7a1662baa067f63b85057b08c20f3d3cc))
* **java:** share Gradle module coordinate projection ([#16839](https://github.com/morluto/rea/issues/16839)) ([b4689c8](https://github.com/morluto/rea/commit/b4689c8e917b1df64681df5331f2903cb238f8b9))
* **java:** share Maven and Gradle artifact projection ([#17018](https://github.com/morluto/rea/issues/17018)) ([272ac6e](https://github.com/morluto/rea/commit/272ac6ee0a1bfa0022fee7e81c1467d1263717e6))
* **journal:** derive reader facts from metadata schema ([#16648](https://github.com/morluto/rea/issues/16648)) ([782e869](https://github.com/morluto/rea/commit/782e869838f88652f7b1f053a9fe8921cde7f775))
* **journal:** reuse the bounded header reader ([#17059](https://github.com/morluto/rea/issues/17059)) ([64ff510](https://github.com/morluto/rea/commit/64ff510afc0b2c29272a5a6d667366d18609a6e3))
* **journal:** share 128-bit header ID reads ([#17309](https://github.com/morluto/rea/issues/17309)) ([0f8d2db](https://github.com/morluto/rea/commit/0f8d2db0fc8d6d7a14d34200d513116fcd8b7c2e))
* **json:** centralize input read failure handling ([#15567](https://github.com/morluto/rea/issues/15567)) ([3b73422](https://github.com/morluto/rea/commit/3b734220048628b510d9b8617c015f82527d9b32))
* **json:** reuse API and capture record projection ([#16866](https://github.com/morluto/rea/issues/16866)) ([90acab8](https://github.com/morluto/rea/commit/90acab8e2deb18fc189ff81ff58a533e81df99a6))
* **json:** reuse reader failure type in public signatures ([#16294](https://github.com/morluto/rea/issues/16294)) ([37365a3](https://github.com/morluto/rea/commit/37365a363e45cf7e769a24887b4b92f9f46fc632))
* **json:** reuse the shape inference UTF-8 decoder ([#17360](https://github.com/morluto/rea/issues/17360)) ([865ab58](https://github.com/morluto/rea/commit/865ab5819a4ba9fa3929eb97bbdc37dcff82f5ef))
* **json:** share optional record projection ([#16851](https://github.com/morluto/rea/issues/16851)) ([f3e5e20](https://github.com/morluto/rea/commit/f3e5e20a0a182b35c676c5ab21526c23435a50c8))
* **json:** share parse failure construction ([#17044](https://github.com/morluto/rea/issues/17044)) ([2529109](https://github.com/morluto/rea/commit/252910967a3012a7ae70d93cda0ac45fea418b13))
* **json:** share surrogate-safe string chunk boundaries ([#16884](https://github.com/morluto/rea/issues/16884)) ([0026fbf](https://github.com/morluto/rea/commit/0026fbfe94b6d1777f196236d112227fc5964f4e))
* **js:** retain only unique shape discriminants ([#17508](https://github.com/morluto/rea/issues/17508)) ([d01e913](https://github.com/morluto/rea/commit/d01e913b9aae5a8e8e99ad3794d4d9a2bed494c9))
* **js:** share final with-scope property scan ([#16192](https://github.com/morluto/rea/issues/16192)) ([c9affa1](https://github.com/morluto/rea/commit/c9affa1316d7524103d7c00116caf5c4b36e3be4))
* **js:** share node observation insertion ([#17514](https://github.com/morluto/rea/issues/17514)) ([3e1bdb1](https://github.com/morluto/rea/commit/3e1bdb1ff1a25e7a3f33473b61a6927cf8a0094f))
* **js:** share returned-reference child enqueueing ([#16186](https://github.com/morluto/rea/issues/16186)) ([bfde1a4](https://github.com/morluto/rea/commit/bfde1a4b9d75ca0d9178437df01bfc740921fb05))
* **js:** share semantic graph evidence parsing ([#17517](https://github.com/morluto/rea/issues/17517)) ([3fb8251](https://github.com/morluto/rea/commit/3fb82519a6cc177dea527801b56b57e6aeb67cd0))
* **js:** share static property result assembly ([#17548](https://github.com/morluto/rea/issues/17548)) ([f1cea64](https://github.com/morluto/rea/commit/f1cea64831190372e568c570e62f8ea1d99fb1d3))
* **js:** share the type-only import predicate ([#17331](https://github.com/morluto/rea/issues/17331)) ([7d4dced](https://github.com/morluto/rea/commit/7d4dcedfe23a093ed9b2bce05bb0ed056ecad204))
* **jvm:** centralize constant-pool tag reference checks ([#16150](https://github.com/morluto/rea/issues/16150)) ([3ccf253](https://github.com/morluto/rea/commit/3ccf2532f9dad8bda1db1eb54fcdb6d51c7492d9))
* **jvm:** share constant-pool pair decoding ([#16747](https://github.com/morluto/rea/issues/16747)) ([98d8840](https://github.com/morluto/rea/commit/98d8840f00fe60bd2a038562bfc188a1b8cb222f))
* **kernel-module:** share section admission ([#15511](https://github.com/morluto/rea/issues/15511)) ([c72115f](https://github.com/morluto/rea/commit/c72115f803665ee224ec8966b36565788d4a921f))
* **ktx:** reuse the completed level count as its index ([#17211](https://github.com/morluto/rea/issues/17211)) ([6444e08](https://github.com/morluto/rea/commit/6444e084ea84c618d5aed4996581322d90c77844))
* **ktx:** share mip-level region construction ([#17037](https://github.com/morluto/rea/issues/17037)) ([1431b46](https://github.com/morluto/rea/commit/1431b4682e1411e2bad8a622afc79367243a2285))
* **kuna:** reuse installation observation types ([#17062](https://github.com/morluto/rea/issues/17062)) ([f15a2dd](https://github.com/morluto/rea/commit/f15a2ddeeab05360a859afe941e7a9db221b743c))
* **labview:** derive report facts during block traversal ([#15905](https://github.com/morluto/rea/issues/15905)) ([127b5a5](https://github.com/morluto/rea/commit/127b5a53cbc88f14d386cd711c5bb6596bded309))
* **labview:** reuse the checked section table extent ([#17171](https://github.com/morluto/rea/issues/17171)) ([03004ec](https://github.com/morluto/rea/commit/03004ec6ba095cb3f5837fdfb6a5d2e7eb23b246))
* **labview:** share PE resource count checks ([#17395](https://github.com/morluto/rea/issues/17395)) ([334c46c](https://github.com/morluto/rea/commit/334c46c9c7a0b4df2ee427ed5c59b980d4acff74))
* **layout:** slice the selected page once ([#16077](https://github.com/morluto/rea/issues/16077)) ([38abed5](https://github.com/morluto/rea/commit/38abed5337e8793cc9c0be81d04b679383a22120))
* **ledger:** reuse evaluation maps for orphan manifest IDs ([#15898](https://github.com/morluto/rea/issues/15898)) ([34fa343](https://github.com/morluto/rea/commit/34fa343534cfd27fb9ebdc0ef3add8501b46024f))
* **ledger:** share Evidence links from bindings ([#15775](https://github.com/morluto/rea/issues/15775)) ([93dcb1a](https://github.com/morluto/rea/commit/93dcb1a8a87bcabb2f48f8ca69b2b5211a2409d3))
* **libraries:** reuse closure report and path types ([#17012](https://github.com/morluto/rea/issues/17012)) ([aeb4ba4](https://github.com/morluto/rea/commit/aeb4ba4f55eb18197e381719cc3867f3910358a0))
* **licenses:** split runtime notice headings once ([#16435](https://github.com/morluto/rea/issues/16435)) ([0f3ef08](https://github.com/morluto/rea/commit/0f3ef088a977a2897b320fac5052a95935d74721))
* **lint:** reuse member property parsing in local rules ([#16089](https://github.com/morluto/rea/issues/16089)) ([dfec4a8](https://github.com/morluto/rea/commit/dfec4a83704e073f923eec9a5748dc03841252a3))
* **lint:** share keyed first-match predicate patterns ([#16163](https://github.com/morluto/rea/issues/16163)) ([dcc17fd](https://github.com/morluto/rea/commit/dcc17fd75a627c29b96ea99e5df0ff73394fdb72))
* **lint:** share positional contract import resolution ([#16153](https://github.com/morluto/rea/issues/16153)) ([8cacd27](https://github.com/morluto/rea/commit/8cacd2757dfe6da3f92055783b1bbe2024f4ab3a))
* **lint:** track ternary constraint state once per depth ([#16159](https://github.com/morluto/rea/issues/16159)) ([4155d6d](https://github.com/morluto/rea/commit/4155d6d936b50f44c6530a24840e6a78689e0cd6))
* **linux:** derive auditd inventory types from its report schema ([#16697](https://github.com/morluto/rea/issues/16697)) ([3be7f44](https://github.com/morluto/rea/commit/3be7f442247d5974023e677c0ebd66448bbccb44))
* **lnk:** share LinkInfo block validation ([#16219](https://github.com/morluto/rea/issues/16219)) ([3ad95af](https://github.com/morluto/rea/commit/3ad95af7fa47429cbd1bddc45d0e348e6fa1114c))
* **lzma:** share known-size decoding attempts ([#16924](https://github.com/morluto/rea/issues/16924)) ([311573b](https://github.com/morluto/rea/commit/311573b4dd6153ac35b8c2a3cef37117b6213e1d))
* **macho:** count summary collections in one pass ([#16595](https://github.com/morluto/rea/issues/16595)) ([0da1f02](https://github.com/morluto/rea/commit/0da1f029d2740cc5bd1c66d75282a6fa59176169))
* **macho:** derive FAT header types from table results ([#16922](https://github.com/morluto/rea/issues/16922)) ([f9f1cb7](https://github.com/morluto/rea/commit/f9f1cb726d9da7fd6b2dc46255cfa13fa8f6c9ba))
* **macho:** derive named section shape from projection ([#17128](https://github.com/morluto/rea/issues/17128)) ([276f636](https://github.com/morluto/rea/commit/276f636491f8b03f120705cbdf445b2a2a4d18ac))
* **macho:** reuse formatted versions across report rows ([#16708](https://github.com/morluto/rea/issues/16708)) ([ffc1a1e](https://github.com/morluto/rea/commit/ffc1a1e24af8bf1ee689bff0be67e2d89703575c))
* **macho:** share coded segment diagnostics ([#17017](https://github.com/morluto/rea/issues/17017)) ([f1bf91d](https://github.com/morluto/rea/commit/f1bf91df9b4bc03c5994849b9e888f990347c66d))
* **macho:** share FAT slice identity projection ([#17192](https://github.com/morluto/rea/issues/17192)) ([9ff5cfc](https://github.com/morluto/rea/commit/9ff5cfc3eaf4b11d1e9636376d188bf03edeb615))
* **macho:** share fixed-width name projection ([#16443](https://github.com/morluto/rea/issues/16443)) ([1e6d476](https://github.com/morluto/rea/commit/1e6d47667e33e82d9c55fbc342c28b2bceb104b0))
* **macho:** share fixup decode progress fields ([#17214](https://github.com/morluto/rea/issues/17214)) ([3cd232e](https://github.com/morluto/rea/commit/3cd232eeeb0901df248d9db623b20a025be932be))
* **macho:** share image table declaration checks ([#15551](https://github.com/morluto/rea/issues/15551)) ([78bd463](https://github.com/morluto/rea/commit/78bd463b3e40613fe7c1099e867b4a0447ad6661))
* **macho:** share legacy pointer resolution ([#16036](https://github.com/morluto/rea/issues/16036)) ([617ef1a](https://github.com/morluto/rea/commit/617ef1a3366aa61470eaccda899cc3f3624502c1))
* **macho:** share the truncated header diagnostic ([#17524](https://github.com/morluto/rea/issues/17524)) ([b67e667](https://github.com/morluto/rea/commit/b67e667477f9ceaf5a11c694e4210013754787f6))
* **macos-pkg:** emit retained PackageInfo fields directly ([#16731](https://github.com/morluto/rea/issues/16731)) ([80be901](https://github.com/morluto/rea/commit/80be901897a1c30754cd912c06f9ef19691bf204))
* **macos-pkg:** report XAR recovery at refusal ([#15497](https://github.com/morluto/rea/issues/15497)) ([2cb2c80](https://github.com/morluto/rea/commit/2cb2c80ce01e4e213f5e7382967f0f0a5c680ed3))
* **macos-pkg:** share XAR entry metadata projection ([#16238](https://github.com/morluto/rea/issues/16238)) ([618ae7f](https://github.com/morluto/rea/commit/618ae7fef34ea1c7fc222cecf828a6adb4b0f0b9))
* **macos:** share package archive metadata merging ([#16014](https://github.com/morluto/rea/issues/16014)) ([31082ca](https://github.com/morluto/rea/commit/31082cacc9c51bb9337983426680016301b86f09))
* **macos:** share package expanded-byte normalization ([#17569](https://github.com/morluto/rea/issues/17569)) ([c862377](https://github.com/morluto/rea/commit/c8623777010b469472ec8ff8be9bebc0c9c3f06a))
* **managed:** classify unpaired member omissions once per side ([#16472](https://github.com/morluto/rea/issues/16472)) ([371682a](https://github.com/morluto/rea/commit/371682a108b785a7409c9007be48b5e07673eba4))
* **managed:** compare absolute module paths directly ([#17565](https://github.com/morluto/rea/issues/17565)) ([e31661d](https://github.com/morluto/rea/commit/e31661d0caf61871716fdaf2d832d88993b0f2df))
* **managed:** derive completion claim IDs from scenario IDs ([#16131](https://github.com/morluto/rea/issues/16131)) ([d8e2593](https://github.com/morluto/rea/commit/d8e25935291338630b04f06941b22f0e40a29415))
* **managed:** derive graph links from source Evidence ([#16816](https://github.com/morluto/rea/issues/16816)) ([432e731](https://github.com/morluto/rea/commit/432e731aeb3ebb4121b72d7af6c0898b65e1b3f4))
* **managed:** keep unpaired counterpart names grouped by side ([#16703](https://github.com/morluto/rea/issues/16703)) ([d1dbdb4](https://github.com/morluto/rea/commit/d1dbdb4e91a877c325ae4056e000c73ad013c7eb))
* **managed:** retain validated TypeDef member ranges ([#16140](https://github.com/morluto/rea/issues/16140)) ([6970af8](https://github.com/morluto/rea/commit/6970af8213a2ed269e59452765f669a052f35f7f))
* **managed:** retain verified manifest method tokens ([#16147](https://github.com/morluto/rea/issues/16147)) ([369de39](https://github.com/morluto/rea/commit/369de39fbdb8ae3f4cd76730629913dbc6e5bba3))
* **managed:** return native verification rows directly ([#16665](https://github.com/morluto/rea/issues/16665)) ([daa1120](https://github.com/morluto/rea/commit/daa112019863c9101524ade75185ff1d16a83c4b))
* **managed:** reuse parsed ILSpy import facts ([#16145](https://github.com/morluto/rea/issues/16145)) ([cdf12a8](https://github.com/morluto/rea/commit/cdf12a874d5126c3237c7f0866c275a22c2ffc96))
* **managed:** reuse the BOM-preserving UTF-8 decoder ([#16228](https://github.com/morluto/rea/issues/16228)) ([7a2fa44](https://github.com/morluto/rea/commit/7a2fa449a9df2d2b192cef74760c0741a01ed3ba))
* **managed:** reuse the checked metadata table cursor ([#16950](https://github.com/morluto/rea/issues/16950)) ([b0ccceb](https://github.com/morluto/rea/commit/b0cccebf4d6d11d918867189ff92659145eb9a4e))
* **managed:** reuse workflow example inputs ([#16661](https://github.com/morluto/rea/issues/16661)) ([702206f](https://github.com/morluto/rea/commit/702206f4243503da7a3d69eac7e896ffc40120ff))
* **managed:** share ambiguous member projection ([#15728](https://github.com/morluto/rea/issues/15728)) ([15e539b](https://github.com/morluto/rea/commit/15e539b939615a076f9ed899b5ad16284eabf4da))
* **managed:** share artifact-local graph node projection ([#16043](https://github.com/morluto/rea/issues/16043)) ([f79a5ae](https://github.com/morluto/rea/commit/f79a5aeb42e245fa9db5acc0e3d31489e3cdf3c1))
* **managed:** share assembly version decoding ([#17562](https://github.com/morluto/rea/issues/17562)) ([1ef3c02](https://github.com/morluto/rea/commit/1ef3c027094562bbb9a39a917ef8f6f04ad7b9f7))
* **managed:** share graph coverage records ([#17242](https://github.com/morluto/rea/issues/17242)) ([0ce17fb](https://github.com/morluto/rea/commit/0ce17fb5512884933974085a380fea63d7fa844d))
* **managed:** share member comparison counters ([#16613](https://github.com/morluto/rea/issues/16613)) ([05b8a76](https://github.com/morluto/rea/commit/05b8a761226109d214c24f8e9047673275bdf548))
* **managed:** share member projection request construction ([#16601](https://github.com/morluto/rea/issues/16601)) ([88058d2](https://github.com/morluto/rea/commit/88058d2dd63731de1d50a8cf789c95c1130c0a1e))
* **managed:** share member reference shape and target alignment ([#16361](https://github.com/morluto/rea/issues/16361)) ([b9716e5](https://github.com/morluto/rea/commit/b9716e531a9c55cb1d6aa43c69460fb499d0bba1))
* **managed:** share member signature matching rounds ([#17403](https://github.com/morluto/rea/issues/17403)) ([9312efa](https://github.com/morluto/rea/commit/9312efa6584d34a2b15c903b7d1b2b727610e06c))
* **managed:** share member signature type decoding ([#17306](https://github.com/morluto/rea/issues/17306)) ([a732f67](https://github.com/morluto/rea/commit/a732f67dac78dbf18d8b405801b20671f1b90c8e))
* **managed:** share metadata row coordinates ([#16669](https://github.com/morluto/rea/issues/16669)) ([fac2475](https://github.com/morluto/rea/commit/fac247583d13f2d6275ddc3cc718a521f27ce4f9))
* **managed:** share one-item limitation lists ([#17398](https://github.com/morluto/rea/issues/17398)) ([a6987c8](https://github.com/morluto/rea/commit/a6987c820db48cc0bc728d7e2c8c5ed1d59d0f72))
* **managed:** share projected member page construction ([#15786](https://github.com/morluto/rea/issues/15786)) ([71eeaf5](https://github.com/morluto/rea/commit/71eeaf584f2c8b2df04b32f6d55248b4ab7e7de6))
* **managed:** share snapshot limit reporting ([#17479](https://github.com/morluto/rea/issues/17479)) ([a530a88](https://github.com/morluto/rea/commit/a530a88476787a8e3a18869c9dea9fdef0b17cae))
* **managed:** share the resolved type name shape ([#17157](https://github.com/morluto/rea/issues/17157)) ([509541c](https://github.com/morluto/rea/commit/509541cf5539afdb04072e2ffab8e387c6de6d73))
* **managed:** share unresolved type name cache writes ([#17406](https://github.com/morluto/rea/issues/17406)) ([ee8d013](https://github.com/morluto/rea/commit/ee8d013b0d7e299c593cb3eecc3748096b2ec9b0))
* **managed:** share user string diagnostics ([#17411](https://github.com/morluto/rea/issues/17411)) ([e0234f6](https://github.com/morluto/rea/commit/e0234f6e1ea11f84b601462c829478b58953e6d6))
* **managed:** tally graph node kinds once ([#15932](https://github.com/morluto/rea/issues/15932)) ([5a4b8c4](https://github.com/morluto/rea/commit/5a4b8c40b881cc40090df7ad216d0999a156939a))
* **managed:** unify BAML record layouts ([#17289](https://github.com/morluto/rea/issues/17289)) ([7be04f6](https://github.com/morluto/rea/commit/7be04f6488bc460b34652bd52fb8eb461e475b3a))
* **maven:** share dependency list projection ([#15930](https://github.com/morluto/rea/issues/15930)) ([fc0d417](https://github.com/morluto/rea/commit/fc0d41797db091c4e662e43ffbccc9eea09ea9c9))
* **maven:** share POM coordinate reads ([#16424](https://github.com/morluto/rea/issues/16424)) ([870ea36](https://github.com/morluto/rea/commit/870ea36d94ce8dc25009e340f0e57f55bebde2c9))
* **maven:** share POM list row selection ([#15870](https://github.com/morluto/rea/issues/15870)) ([0058744](https://github.com/morluto/rea/commit/0058744131d12b533abee95703f4b92b5123a408))
* **mbn:** reuse decoded legacy header facts ([#16952](https://github.com/morluto/rea/issues/16952)) ([21a5e41](https://github.com/morluto/rea/commit/21a5e4185f16dbc890fe6d49e4409eea3626b7c3))
* **mbn:** share ELF hash segment selection ([#15569](https://github.com/morluto/rea/issues/15569)) ([4b83645](https://github.com/morluto/rea/commit/4b8364581bc25ee82e122d5ff3bf37b55efa22ff))
* **mbn:** share unread ELF table results ([#17111](https://github.com/morluto/rea/issues/17111)) ([f38db8f](https://github.com/morluto/rea/commit/f38db8ff4ae4aed49456c772369bbe286ce8c353))
* **mcp:** project advertised Evidence examples in one pass ([#16645](https://github.com/morluto/rea/issues/16645)) ([25a0120](https://github.com/morluto/rea/commit/25a01201fd718076ac9154dedf811b268682dfa0))
* **mcp:** reuse application input parser ([#16218](https://github.com/morluto/rea/issues/16218)) ([6ed6f62](https://github.com/morluto/rea/commit/6ed6f62b21efbb58aa7dd69acd46707e18fd5079))
* **mcp:** share catalog pattern change formatting ([#16410](https://github.com/morluto/rea/issues/16410)) ([f3c6dcf](https://github.com/morluto/rea/commit/f3c6dcfd089c9dd445610241f8cd23bfb17f7c9f))
* **mcp:** share catalog recorder client setup ([#16098](https://github.com/morluto/rea/issues/16098)) ([fc9433d](https://github.com/morluto/rea/commit/fc9433d6f9a76c4945bf65ee65dc91d9a4cdb78d))
* **mcp:** share client configuration presence checks ([#15708](https://github.com/morluto/rea/issues/15708)) ([98c7ee5](https://github.com/morluto/rea/commit/98c7ee53a0d4f8dc8d6bed40dae3571f974aaf3a))
* **mcp:** share error compaction encoding ([#16543](https://github.com/morluto/rea/issues/16543)) ([103c3bc](https://github.com/morluto/rea/commit/103c3bceeb87f9f20cea15bde1434e3efa6f86db))
* **mcp:** share first collection page defaults ([#16538](https://github.com/morluto/rea/issues/16538)) ([103acfb](https://github.com/morluto/rea/commit/103acfbbbbb174f988ace51567805153d25f17eb))
* **mcp:** share input schema description traversal ([#16646](https://github.com/morluto/rea/issues/16646)) ([b0f4e8b](https://github.com/morluto/rea/commit/b0f4e8b9619f35003903097a1b1a3f0d06712dc7))
* **mcp:** share offline application summary bindings ([#16594](https://github.com/morluto/rea/issues/16594)) ([d143363](https://github.com/morluto/rea/commit/d1433635737cea82d038a72212ae6cfde9fb902c))
* **mcp:** share unknown tool diagnostic framing ([#16587](https://github.com/morluto/rea/issues/16587)) ([a0a27be](https://github.com/morluto/rea/commit/a0a27befe46b8e57d53f446d44cbf48d8af98eaa))
* **media:** derive Ogg Opus region coverage ([#17189](https://github.com/morluto/rea/issues/17189)) ([d3aba7d](https://github.com/morluto/rea/commit/d3aba7d83998232ebd4d3a1e6217734bf5929758))
* **media:** reuse Ogg Opus page facts ([#16242](https://github.com/morluto/rea/issues/16242)) ([b80a771](https://github.com/morluto/rea/commit/b80a7714497d80d1dbc1f9119e6c64f9769beb79))
* **media:** share RIFF format truncation diagnostics ([#16862](https://github.com/morluto/rea/issues/16862)) ([43a36d3](https://github.com/morluto/rea/commit/43a36d3870f905685cebc885bbc0f3762d7ea061))
* **media:** share single-index region construction ([#17231](https://github.com/morluto/rea/issues/17231)) ([aa9d13e](https://github.com/morluto/rea/commit/aa9d13e6bf5c01b3638baaa675377ae00868624b))
* **media:** share the Opus vendor UTF-8 decoder ([#17340](https://github.com/morluto/rea/issues/17340)) ([94af214](https://github.com/morluto/rea/commit/94af21484fc87d57d26e0b9101b475da0217c0d4))
* **media:** simplify RIFF XMA2 framing state ([#15961](https://github.com/morluto/rea/issues/15961)) ([96beae7](https://github.com/morluto/rea/commit/96beae708e762769a6848e9966399ee44c4b6cec))
* **mega-drive:** share ROM region projection ([#16255](https://github.com/morluto/rea/issues/16255)) ([167b880](https://github.com/morluto/rea/commit/167b880b6d4b9f516425cb1257c849d77f720d6b))
* **metadata:** share Go and Rust artifact selection validation ([#16212](https://github.com/morluto/rea/issues/16212)) ([413181e](https://github.com/morluto/rea/commit/413181e06bb9c97d09a45d38a4c996ebc019393e))
* **mobile:** share the runtime convention bridge basis ([#16701](https://github.com/morluto/rea/issues/16701)) ([e5dc6a8](https://github.com/morluto/rea/commit/e5dc6a823de97053ac0ce9c31b93df03694f3148))
* **model:** derive partial tensor schema from shared fields ([#16649](https://github.com/morluto/rea/issues/16649)) ([2db225c](https://github.com/morluto/rea/commit/2db225c2fa3ebecf22ffcbcbeeaebaec0a0e75ca))
* **model:** page histogram rows from the retained report ([#16718](https://github.com/morluto/rea/issues/16718)) ([3d87b40](https://github.com/morluto/rea/commit/3d87b407e54d6655b28e3349eb84574d008466ae))
* **model:** retain the PyTorch data record during enumeration ([#16834](https://github.com/morluto/rea/issues/16834)) ([ab066ca](https://github.com/morluto/rea/commit/ab066cac082a8e9b8c015ccc141353175f1a1a5a))
* **model:** reuse header offset validation ([#16534](https://github.com/morluto/rea/issues/16534)) ([b63d363](https://github.com/morluto/rea/commit/b63d363664235a2c2dd7a858759c14656854793c))
* **model:** reuse legacy PyTorch storage references ([#17372](https://github.com/morluto/rea/issues/17372)) ([978fefe](https://github.com/morluto/rea/commit/978fefe5af233e6de9f4f45dcd8ebf7cfeb68826))
* **model:** share complete and partial Evidence projection ([#16322](https://github.com/morluto/rea/issues/16322)) ([1ef2caa](https://github.com/morluto/rea/commit/1ef2caafde38668c15b69ab8240ecf44e1840214))
* **model:** share exact pickle integer projection ([#16837](https://github.com/morluto/rea/issues/16837)) ([5cd3af6](https://github.com/morluto/rea/commit/5cd3af623770042f92bcc045d339f2aa4b561f3c))
* **model:** share GGUF scalar metadata results ([#17022](https://github.com/morluto/rea/issues/17022)) ([0547213](https://github.com/morluto/rea/commit/0547213116e593ce8da31d87e1d4383b473d680c))
* **model:** share Safetensors digit consumption ([#15811](https://github.com/morluto/rea/issues/15811)) ([80eb15f](https://github.com/morluto/rea/commit/80eb15f70b5499ccd56d4abdd916c63df2472312))
* **model:** share safetensors JSON key parsing ([#17174](https://github.com/morluto/rea/issues/17174)) ([f906f17](https://github.com/morluto/rea/commit/f906f173ae1d051d533c63daba0ff71420bca6f8))
* **models:** select model view collections in one place ([#15996](https://github.com/morluto/rea/issues/15996)) ([7e06777](https://github.com/morluto/rea/commit/7e067771127a1a4e811c1ba0d6c408e8b781f934))
* **mql:** reuse positional region entries ([#17104](https://github.com/morluto/rea/issues/17104)) ([67616b2](https://github.com/morluto/rea/commit/67616b255bb48398b93935e4cba0b0d447a111a2))
* **mql:** simplify UTF-16 metadata decoding ([#17290](https://github.com/morluto/rea/issues/17290)) ([72a0a5a](https://github.com/morluto/rea/commit/72a0a5a1f7b48b5408e9b8930fc956081dd8a308))
* **n64:** reuse cartridge CRC report fields ([#16271](https://github.com/morluto/rea/issues/16271)) ([9192daa](https://github.com/morluto/rea/commit/9192daaf3673285ba346c71addd7f7bb6546c037))
* **nativeaot:** assemble method-table scan results once ([#16148](https://github.com/morluto/rea/issues/16148)) ([dd46f52](https://github.com/morluto/rea/commit/dd46f5289ed1273e8e57168a596f877ba68dedc1))
* **nativeaot:** share Ghidra build manifest data ([#16105](https://github.com/morluto/rea/issues/16105)) ([a2d6c71](https://github.com/morluto/rea/commit/a2d6c71c2449ebbf31518cd4a0e9c7693dc8c33b))
* **nativeaot:** share inline fixup hydration ([#16039](https://github.com/morluto/rea/issues/16039)) ([af01fb6](https://github.com/morluto/rea/commit/af01fb6abe7c1191e672c51a44771a5877df0e35))
* **nativeaot:** share report header and partial fields ([#17217](https://github.com/morluto/rea/issues/17217)) ([e0e77f5](https://github.com/morluto/rea/commit/e0e77f53e7f7d41e84d088e2cab0e6a89f0aead3))
* **native:** reuse prefix-backed hardening reads ([#15882](https://github.com/morluto/rea/issues/15882)) ([0ca5e57](https://github.com/morluto/rea/commit/0ca5e5733e5c4861e4abd75a169fc7cd7a20bdb3))
* **native:** share NativeAOT summary fields ([#16332](https://github.com/morluto/rea/issues/16332)) ([20230a1](https://github.com/morluto/rea/commit/20230a138dd9d3854ffcf9bc3bc5c4968f5c00cd))
* **native:** share segment schema fields ([#16680](https://github.com/morluto/rea/issues/16680)) ([8fe0e78](https://github.com/morluto/rea/commit/8fe0e785ec4293cb3e753096053b331220dea2f1))
* **native:** share single-observation Mach-O UUID reconciliation ([#17300](https://github.com/morluto/rea/issues/17300)) ([13ffe9b](https://github.com/morluto/rea/commit/13ffe9b42fb05cee7cd0c76ceab2b8fc0bb862d8))
* **native:** share toolchain marker construction ([#17252](https://github.com/morluto/rea/issues/17252)) ([0d183b5](https://github.com/morluto/rea/commit/0d183b58e9a01ceaac884495b82e46cf55af14b3))
* **nds:** derive layout completeness from limitations ([#17293](https://github.com/morluto/rea/issues/17293)) ([840e05a](https://github.com/morluto/rea/commit/840e05af148961b658d5df089eaf12e5b20916ed))
* **nds:** share the path allowance diagnostic ([#16943](https://github.com/morluto/rea/issues/16943)) ([e929d71](https://github.com/morluto/rea/commit/e929d712d56264eae3c4693751d540307869db2b))
* **nib:** reuse validated offsets ([#17218](https://github.com/morluto/rea/issues/17218)) ([77e70fa](https://github.com/morluto/rea/commit/77e70fa3c060ac944edfe5c20d32738d10b19b24))
* **nib:** share hierarchy collection lookup ([#16247](https://github.com/morluto/rea/issues/16247)) ([7f72b78](https://github.com/morluto/rea/commit/7f72b78d4773568bb147390cf367482ee9bfd771))
* **nib:** share length-prefixed name parsing ([#15758](https://github.com/morluto/rea/issues/15758)) ([fcac9c0](https://github.com/morluto/rea/commit/fcac9c09d73a51a37127f6afb06a746e6f8f2ad8))
* **nib:** share malformed archive diagnostics ([#17070](https://github.com/morluto/rea/issues/17070)) ([ee740b5](https://github.com/morluto/rea/commit/ee740b5152a77880c9e469cd976d49594fba248b))
* **nib:** share object traversal inputs ([#17101](https://github.com/morluto/rea/issues/17101)) ([482a38b](https://github.com/morluto/rea/commit/482a38ba3fb4b4d4abaa0fd19573b0acc9ce4009))
* **node-sea:** share budgeted table text reading ([#15776](https://github.com/morluto/rea/issues/15776)) ([3f8d97f](https://github.com/morluto/rea/commit/3f8d97f4bb6774adba739e4c50fb87af5c0c8b63))
* **node-sea:** share ELF note table scanning ([#15644](https://github.com/morluto/rea/issues/15644)) ([374f392](https://github.com/morluto/rea/commit/374f392e1556098cc239b793a7dfbc1cbbe3cb1f))
* **nro:** share file range projection ([#17549](https://github.com/morluto/rea/issues/17549)) ([2f6d899](https://github.com/morluto/rea/commit/2f6d899c99e621adb7148fb291047d753f13170c))
* **ntfs:** derive attribute coverage from the recorded issue ([#16983](https://github.com/morluto/rea/issues/16983)) ([c809ee5](https://github.com/morluto/rea/commit/c809ee5405f073eeef4e16c76e1d20a5426f8be9))
* **ntfs:** derive journal timeline rows from the report schema ([#16672](https://github.com/morluto/rea/issues/16672)) ([da5019b](https://github.com/morluto/rea/commit/da5019b8b2b739f2eed0a402a28dcca0a55213ee))
* **ntfs:** derive MFT inventory metadata from its schema ([#16677](https://github.com/morluto/rea/issues/16677)) ([e530718](https://github.com/morluto/rea/commit/e530718f7e25f975f60d4d97db9648b2a5b63e4e))
* **ntfs:** share buffered record slices ([#15645](https://github.com/morluto/rea/issues/15645)) ([b892fa3](https://github.com/morluto/rea/commit/b892fa37fd2bf6d242ccc0a609d23c8f2c940dfc))
* **ntfs:** share MFT header diagnostics ([#17137](https://github.com/morluto/rea/issues/17137)) ([0ad9c2f](https://github.com/morluto/rea/commit/0ad9c2fda45968345cf8376827164710cfb187e7))
* **ntfs:** share MFT inventory accounting ([#16182](https://github.com/morluto/rea/issues/16182)) ([0bd7b96](https://github.com/morluto/rea/commit/0bd7b9625cc69ef48ed196e9743c67c3169d9c1b))
* **nuget:** derive folder lookup from declared roles ([#17376](https://github.com/morluto/rea/issues/17376)) ([bb57c90](https://github.com/morluto/rea/commit/bb57c90b57dddc61775bcdbf6718796369ce543f))
* **nuget:** represent the selected nuspec once ([#16712](https://github.com/morluto/rea/issues/16712)) ([af8aefe](https://github.com/morluto/rea/commit/af8aefe0a1175d7eca7d52e575665b83217c4bf3))
* **nuget:** share manifest report construction ([#15483](https://github.com/morluto/rea/issues/15483)) ([be4cdec](https://github.com/morluto/rea/commit/be4cdec7ca8913928a7986433ee70bbaabb6c07a))
* **nuget:** share nuspec metadata child lookup ([#16421](https://github.com/morluto/rea/issues/16421)) ([d918061](https://github.com/morluto/rea/commit/d91806102f81a9b71364127d8eb514a3fcdaa7fe))
* **nuget:** share package XML metadata parsing ([#15873](https://github.com/morluto/rea/issues/15873)) ([f3df7b5](https://github.com/morluto/rea/commit/f3df7b54708d76e2ab551738d717085114db5c0c))
* **nvs:** share blob series lookup ([#17318](https://github.com/morluto/rea/issues/17318)) ([a14c07f](https://github.com/morluto/rea/commit/a14c07f96ccee89f9c707cdccfb64630de092f87))
* **nvs:** share decoded slot provenance ([#16199](https://github.com/morluto/rea/issues/16199)) ([7cfee63](https://github.com/morluto/rea/commit/7cfee63b4323d2dd9e7d863b619c5158a6ad2a84))
* **nvs:** share variable-span entry assembly ([#15993](https://github.com/morluto/rea/issues/15993)) ([e83aa9f](https://github.com/morluto/rea/commit/e83aa9f1127f9d4ce1ee7a98092d3189cbdb70e4))
* **oci:** bind referenced blob row identity once ([#16062](https://github.com/morluto/rea/issues/16062)) ([15e6cd8](https://github.com/morluto/rea/commit/15e6cd894363dd1de8b7e97d96ba5ed59b86893b))
* **oci:** give each inventory its finding recorder ([#15826](https://github.com/morluto/rea/issues/15826)) ([b8c3210](https://github.com/morluto/rea/commit/b8c321097ccf271bc8686cb72ed55d470fd8dd30))
* **oci:** infer config facts from defaults ([#17243](https://github.com/morluto/rea/issues/17243)) ([102fb79](https://github.com/morluto/rea/commit/102fb792949075a351fe92e3cfcaa974956808f1))
* **oci:** share config alias and diagnostic lookup ([#16830](https://github.com/morluto/rea/issues/16830)) ([bbc2266](https://github.com/morluto/rea/commit/bbc2266465f459432372d5cfd75d486c4cc3230b))
* **oci:** share metadata string pair parsing ([#15899](https://github.com/morluto/rea/issues/15899)) ([8fa5cfd](https://github.com/morluto/rea/commit/8fa5cfd0db68b10f5257bbbf70f8fbe0318ffab5))
* **oci:** share referenced blob classification ([#16222](https://github.com/morluto/rea/issues/16222)) ([caa0935](https://github.com/morluto/rea/commit/caa0935064ede5f5ed304f7e2af22de0b946565e))
* **oci:** share string record byte accounting ([#17144](https://github.com/morluto/rea/issues/17144)) ([9de45a0](https://github.com/morluto/rea/commit/9de45a0b8d16fd34183d997458b4cf7735529524))
* **ogg:** share OpusTags prefix reads ([#17081](https://github.com/morluto/rea/issues/17081)) ([dcee5d1](https://github.com/morluto/rea/commit/dcee5d1d7da435d1cbf208c6aa63d68ab510de74))
* **openapi:** share path operation context ([#16309](https://github.com/morluto/rea/issues/16309)) ([5dd322b](https://github.com/morluto/rea/commit/5dd322bc9c595c97dfe2159cb1c93e58040cabba))
* **ota:** share partition metadata projection ([#15473](https://github.com/morluto/rea/issues/15473)) ([97364a1](https://github.com/morluto/rea/commit/97364a1bda8be89661b4268b7bbb3bc9650b2f9b))
* **ota:** share readable major-version decoding ([#16792](https://github.com/morluto/rea/issues/16792)) ([0363798](https://github.com/morluto/rea/commit/03637981800f43502d888411579e98514b236176))
* **ota:** share safe metadata integer conversion ([#16868](https://github.com/morluto/rea/issues/16868)) ([fc0b425](https://github.com/morluto/rea/commit/fc0b42544cb899355f7c0855343075542d4b3776))
* **package:** reuse the archive membership index ([#16083](https://github.com/morluto/rea/issues/16083)) ([ac13b8f](https://github.com/morluto/rea/commit/ac13b8f3a64bde4c4a6d59f188411fd22c992d6d))
* **package:** reuse the installed PTY capability probe ([#16080](https://github.com/morluto/rea/issues/16080)) ([f5e448a](https://github.com/morluto/rea/commit/f5e448aa73988a352c39890d0ab0106b6a52dfe7))
* **package:** share the update CLI probe ([#16085](https://github.com/morluto/rea/issues/16085)) ([eeeb1f4](https://github.com/morluto/rea/commit/eeeb1f43d0fa25aa5ed65153af684fa158521259))
* **packages:** share package inspection budget contracts ([#15158](https://github.com/morluto/rea/issues/15158)) ([18f1086](https://github.com/morluto/rea/commit/18f108675693ffe0f0be609de8041a803a1f5602))
* **parsers:** share ascii hex digit decoding ([#15669](https://github.com/morluto/rea/issues/15669)) ([c99dd57](https://github.com/morluto/rea/commit/c99dd5703935bc1cab8d5ae622e3a1fbe29fc44a))
* **pcap:** reuse joined DNS frame membership ([#16127](https://github.com/morluto/rea/issues/16127)) ([06f5729](https://github.com/morluto/rea/commit/06f57297c4b8a5e2179dac9142ea5eccd6ac327e))
* **pcap:** share DNS wire diagnostic text ([#17320](https://github.com/morluto/rea/issues/17320)) ([b209285](https://github.com/morluto/rea/commit/b20928542c38afa3691057336b3a20b82cecd2e7))
* **pcap:** share passive metadata counter updates ([#16881](https://github.com/morluto/rea/issues/16881)) ([7ecdf9e](https://github.com/morluto/rea/commit/7ecdf9e138c59ffbe1ebe1e2a00772dc6be5e084))
* **pe:** reuse load-config evidence range projection ([#15692](https://github.com/morluto/rea/issues/15692)) ([017c2de](https://github.com/morluto/rea/commit/017c2de642e10307120f6718055b9937a2e71d31))
* **pe:** share bounded resource count row construction ([#16591](https://github.com/morluto/rea/issues/16591)) ([09c84ec](https://github.com/morluto/rea/commit/09c84ecaffc003a8066de15a4e053dd2e92cdfbd))
* **pe:** share import descriptor walking ([#16225](https://github.com/morluto/rea/issues/16225)) ([a52d543](https://github.com/morluto/rea/commit/a52d543f735f8471606366f80fb2fb95b08d90fc))
* **pe:** share optional header truncation diagnostics ([#17029](https://github.com/morluto/rea/issues/17029)) ([6cc2857](https://github.com/morluto/rea/commit/6cc285714bbb9fee3433f11ad54b41cc87ca7565))
* **pickle:** reuse decoded decimal operand text ([#17308](https://github.com/morluto/rea/issues/17308)) ([5cdd042](https://github.com/morluto/rea/commit/5cdd0422df0b8276ff482409c8a3e9bd103231a8))
* **pkg:** fold the CPIO scan into the prefix reader ([#16921](https://github.com/morluto/rea/issues/16921)) ([8aace05](https://github.com/morluto/rea/commit/8aace05d1600ecedc0daf52bbc06b25e2ab3df49))
* **pkg:** share partial XAR inventory publication ([#16194](https://github.com/morluto/rea/issues/16194)) ([d4c64e6](https://github.com/morluto/rea/commit/d4c64e63fb49992cc3524a8383f2ad4b4ae2bf7f))
* **playwright-trace:** share indexed row selection ([#16060](https://github.com/morluto/rea/issues/16060)) ([54a73a3](https://github.com/morluto/rea/commit/54a73a3840cd17166f5dc7dd0579c69aead7396b))
* **playwright:** share single-field trace selection ([#15787](https://github.com/morluto/rea/issues/15787)) ([fc30dd7](https://github.com/morluto/rea/commit/fc30dd702924b857b4af031731c4889930ae6efa))
* **plist:** consume the OpenStep array delimiter once ([#16857](https://github.com/morluto/rea/issues/16857)) ([1f07a6a](https://github.com/morluto/rea/commit/1f07a6a3f89fc3fb7993e5f56a3ca825b6b07975))
* **plist:** derive the prolog offset per chunk ([#17205](https://github.com/morluto/rea/issues/17205)) ([bdb6f57](https://github.com/morluto/rea/commit/bdb6f57f0352e09251938a9aacce9764d0453fec))
* **plist:** reuse default handling for literal escapes ([#17199](https://github.com/morluto/rea/issues/17199)) ([298c04d](https://github.com/morluto/rea/commit/298c04d9232381455896415a941f51f3df690a4c))
* **plist:** reuse the preflight layout for scalar cloning ([#17031](https://github.com/morluto/rea/issues/17031)) ([3af8b0a](https://github.com/morluto/rea/commit/3af8b0a3f138c45039d47a44da273d6338c1c72e))
* **plist:** share binary copy planning ([#15495](https://github.com/morluto/rea/issues/15495)) ([5becc3e](https://github.com/morluto/rea/commit/5becc3e7b227389c75f5106c38dd3ed59fd9b827))
* **plist:** share binary decode plan fields ([#16750](https://github.com/morluto/rea/issues/16750)) ([5dbfc09](https://github.com/morluto/rea/commit/5dbfc097e2277f3d030d369455d80b4c560b6357))
* **plist:** share cached UTF-16 decoder setup ([#16874](https://github.com/morluto/rea/issues/16874)) ([e750bf8](https://github.com/morluto/rea/commit/e750bf8d93547867f393260ca1a1226e758497f6))
* **plist:** share expansion budget diagnostics ([#16955](https://github.com/morluto/rea/issues/16955)) ([fa814c3](https://github.com/morluto/rea/commit/fa814c34608780d8613e5eb4e00597ca6fa7c410))
* **plist:** share extended length decoding ([#15719](https://github.com/morluto/rea/issues/15719)) ([5b44553](https://github.com/morluto/rea/commit/5b44553e4b12d4274b53cd03c53ee035db700de4))
* **plist:** share native number projection ([#17257](https://github.com/morluto/rea/issues/17257)) ([46bac18](https://github.com/morluto/rea/commit/46bac1897045a4f86985111cb18bb81d0b102399))
* **plist:** share OpenStep Unicode escape scans ([#16017](https://github.com/morluto/rea/issues/16017)) ([9f2e7a5](https://github.com/morluto/rea/commit/9f2e7a52608adf058e7ab77cafa2a13b807fbab5))
* **plist:** share preflight table width calculation ([#17075](https://github.com/morluto/rea/issues/17075)) ([c01de55](https://github.com/morluto/rea/commit/c01de55ec44b1a5042440ad0dc9e14593bc24d89))
* **plist:** share projected scalar limitations ([#16392](https://github.com/morluto/rea/issues/16392)) ([542c07a](https://github.com/morluto/rea/commit/542c07ab98e687b2fa4a484e3f36a5cc805eb4bc))
* **plist:** share streamed XML probe boundary handling ([#16905](https://github.com/morluto/rea/issues/16905)) ([d79b009](https://github.com/morluto/rea/commit/d79b009bc570c4ac81145a068866ba47d58af16a))
* **plist:** share XML scalar source checks ([#17391](https://github.com/morluto/rea/issues/17391)) ([1a8b783](https://github.com/morluto/rea/commit/1a8b783331447483116316024ae1e2744fc58c01))
* **plist:** share XML signature delimiter checks ([#15784](https://github.com/morluto/rea/issues/15784)) ([134af8f](https://github.com/morluto/rea/commit/134af8fa5aae587ca0a1a8d0ef728ddb68577324))
* **png:** reuse IHDR facts in pixel comparison ([#17089](https://github.com/morluto/rea/issues/17089)) ([f8415b1](https://github.com/morluto/rea/commit/f8415b168d38344784052048aa8a039706f56667))
* **process:** share found divergence types ([#17198](https://github.com/morluto/rea/issues/17198)) ([07dbd71](https://github.com/morluto/rea/commit/07dbd713223d9debd04555695f0ca1c111e715d6))
* **prompts:** check required tool families once ([#17493](https://github.com/morluto/rea/issues/17493)) ([38293c6](https://github.com/morluto/rea/commit/38293c6fda379a6b310806d4a61b40f45155f920))
* **protobuf:** pair scalar wire types with decoders ([#17286](https://github.com/morluto/rea/issues/17286)) ([a0186fd](https://github.com/morluto/rea/commit/a0186fdfaa5dfb8307246e0821d6d8eedec7520b))
* **protobuf:** share descriptor admission failures ([#15926](https://github.com/morluto/rea/issues/15926)) ([0fb0814](https://github.com/morluto/rea/commit/0fb08144643ce9a74b533edb259839f5de12df63))
* **protobuf:** share row field filtering ([#17442](https://github.com/morluto/rea/issues/17442)) ([55ac559](https://github.com/morluto/rea/commit/55ac5597b339812a8e812df11b0b1acae4047125))
* **protobuf:** share the summary excerpt boundary ([#17339](https://github.com/morluto/rea/issues/17339)) ([bde0d92](https://github.com/morluto/rea/commit/bde0d92822047c33f974b3b468467ddc5c4da599))
* **protobuf:** share trailer observation failures ([#16319](https://github.com/morluto/rea/issues/16319)) ([a290975](https://github.com/morluto/rea/commit/a290975e53f8e4e3b621d465b1d6756d73c0e377))
* **ptx:** share version scanner comment states ([#17315](https://github.com/morluto/rea/issues/17315)) ([84f20ae](https://github.com/morluto/rea/commit/84f20aec9fa097207144b8db768b468cc75a8845))
* **pyinstaller:** assign PYZ metadata fields once ([#17443](https://github.com/morluto/rea/issues/17443)) ([075a6a0](https://github.com/morluto/rea/commit/075a6a04a5675a6533be0e2b0ef75ad5e17171cd))
* **pyinstaller:** share CArchive name decoding ([#16090](https://github.com/morluto/rea/issues/16090)) ([da3c31b](https://github.com/morluto/rea/commit/da3c31b346fd8dfc219184fce72492ea6008b29a))
* **pyinstaller:** share entry source metadata ([#15843](https://github.com/morluto/rea/issues/15843)) ([6ac2074](https://github.com/morluto/rea/commit/6ac20743d044d0f2111664c34c13cd156ac43fd1))
* **pyinstaller:** share opaque PYZ result construction ([#16313](https://github.com/morluto/rea/issues/16313)) ([795bb16](https://github.com/morluto/rea/commit/795bb16dbc0bd93485d73653c70e591ed855a9d5))
* **pyinstaller:** share PYZ container projection ([#15485](https://github.com/morluto/rea/issues/15485)) ([e233afb](https://github.com/morluto/rea/commit/e233afbe50762131a29efe216b63069ef5652eda))
* **pyinstaller:** simplify the bounded cookie sum ([#16946](https://github.com/morluto/rea/issues/16946)) ([6038cea](https://github.com/morluto/rea/commit/6038cea422459cf8b43c2b14dc3d409f3a0f13f3))
* **python:** reuse marshal container classification ([#17311](https://github.com/morluto/rea/issues/17311)) ([3e89e18](https://github.com/morluto/rea/commit/3e89e187fa7ebe44ed4ac94f35dc5ec33461a112))
* **python:** share constant summary cases ([#16276](https://github.com/morluto/rea/issues/16276)) ([7c88b2e](https://github.com/morluto/rea/commit/7c88b2ea920c7e3746a18917b33210fbc253c88d))
* **python:** share marshal remaining-byte checks ([#15799](https://github.com/morluto/rea/issues/15799)) ([16e14fa](https://github.com/morluto/rea/commit/16e14faf94e86f2567c65b9ee1467d29f212c0c6))
* **python:** share marshal sequence length decoding ([#16890](https://github.com/morluto/rea/issues/16890)) ([c6438a8](https://github.com/morluto/rea/commit/c6438a886adc347d0d806334b23cbb215a2f65dd))
* **python:** share marshal string projection ([#16385](https://github.com/morluto/rea/issues/16385)) ([51475a6](https://github.com/morluto/rea/commit/51475a6341c256530f9f9e943692962d414e7e38))
* **python:** use code index map for report order ([#17458](https://github.com/morluto/rea/issues/17458)) ([8fce350](https://github.com/morluto/rea/commit/8fce350bf412d557022f146210755c2ce1f152a7))
* **pytorch:** share archive record projection ([#17213](https://github.com/morluto/rea/issues/17213)) ([3a7de70](https://github.com/morluto/rea/commit/3a7de70d268701cc9f02d946292024db6db87d3d))
* **pyz:** share malformed archive result construction ([#17001](https://github.com/morluto/rea/issues/17001)) ([1725e9b](https://github.com/morluto/rea/commit/1725e9bbe57f4a226721ee71221415fadf36ec3f))
* **qlog:** reuse facet request shapes ([#16023](https://github.com/morluto/rea/issues/16023)) ([8393d3b](https://github.com/morluto/rea/commit/8393d3bf07d3f18294b21aed6753b96fcba5a4f2))
* **qlog:** share facet page schema construction ([#16585](https://github.com/morluto/rea/issues/16585)) ([1f6575b](https://github.com/morluto/rea/commit/1f6575b15e9cb76f0c4f74e160127b4f08874568))
* **qlog:** share retained request facet schemas ([#16641](https://github.com/morluto/rea/issues/16641)) ([d197742](https://github.com/morluto/rea/commit/d1977426f1582eda98527bfa7ca48f365cb32e36))
* **query:** reuse canonical ordering for environment roles ([#15857](https://github.com/morluto/rea/issues/15857)) ([e1c8b0b](https://github.com/morluto/rea/commit/e1c8b0b0de4a7315741dec81c1158731ae8e0bbf))
* **reconstruction:** share claim summary counting ([#16465](https://github.com/morluto/rea/issues/16465)) ([4a14051](https://github.com/morluto/rea/commit/4a140519f96d49901273da7940dd4ec3b404d78e))
* **reconstruction:** share obligation case defaults ([#16606](https://github.com/morluto/rea/issues/16606)) ([85c6312](https://github.com/morluto/rea/commit/85c6312087a31c328fcc8aa72abd3a41774a2509))
* **reconstruction:** share obligation requirement fields ([#16751](https://github.com/morluto/rea/issues/16751)) ([ac291bb](https://github.com/morluto/rea/commit/ac291bb4ab363edbc648a339fd3870b219cacf11))
* **reconstruction:** share surface artifact digest lookup ([#16152](https://github.com/morluto/rea/issues/16152)) ([0cf144d](https://github.com/morluto/rea/commit/0cf144d516b9025386e5a101a0eec39dc632c3a3))
* **redaction:** keep one longest-match owner and drop a redundant budget guard ([#15403](https://github.com/morluto/rea/issues/15403)) ([18f3ea0](https://github.com/morluto/rea/commit/18f3ea0bc2793ec1f05dc6e79660f365612a3736))
* **reference:** consolidate source extension classification ([#16053](https://github.com/morluto/rea/issues/16053)) ([5000433](https://github.com/morluto/rea/commit/5000433e44dd40a81f99b383db2ab024bb495075))
* **reference:** derive source indexes together ([#17477](https://github.com/morluto/rea/issues/17477)) ([0004711](https://github.com/morluto/rea/commit/00047111d94965f195143960a9d14fbcbd8be8cb))
* **reference:** remove redundant documentation classifiers ([#17380](https://github.com/morluto/rea/issues/17380)) ([d634b7c](https://github.com/morluto/rea/commit/d634b7c7f2c2df8ae1574eea00736ae9002902d3))
* **reference:** remove redundant source suffix checks ([#17362](https://github.com/morluto/rea/issues/17362)) ([06d1caf](https://github.com/morluto/rea/commit/06d1cafd2ec6d1863d77fdcdc271a3cca4df2038))
* **reference:** reuse graph relationship fields in import parsing ([#17173](https://github.com/morluto/rea/issues/17173)) ([26346b3](https://github.com/morluto/rea/commit/26346b34c4f95b8becf35faa6b434870be36540f))
* **reference:** reuse source reader error fields ([#17058](https://github.com/morluto/rea/issues/17058)) ([b0b4b5b](https://github.com/morluto/rea/commit/b0b4b5b58bdfd6c3d6e4b85f5f6e7c2729de7d60))
* **reference:** reuse the import UTF-8 decoder ([#17356](https://github.com/morluto/rea/issues/17356)) ([9088c8d](https://github.com/morluto/rea/commit/9088c8d42613b9cadf6ab89298e8e3ee6e7061c4))
* **reference:** share import failure construction ([#16015](https://github.com/morluto/rea/issues/16015)) ([94a5880](https://github.com/morluto/rea/commit/94a5880616c2547a31d19174c736ccc013264b00))
* **reference:** share import key ordering ([#15642](https://github.com/morluto/rea/issues/15642)) ([2e5147f](https://github.com/morluto/rea/commit/2e5147ffd25a6dfa725633347f0d5a71d54cb3a9))
* **reference:** share source graph index checks ([#16005](https://github.com/morluto/rea/issues/16005)) ([2fb9c2d](https://github.com/morluto/rea/commit/2fb9c2d6b0e5870715c3c1b105fe5fb5a340f2e2))
* **regex:** share literal candidate quantifier decoding ([#17119](https://github.com/morluto/rea/issues/17119)) ([93d5ab3](https://github.com/morluto/rea/commit/93d5ab31e21bb858e8b0c80332c527c37b9ca7fc))
* **release:** bind checkpoint reads to the candidate ([#16107](https://github.com/morluto/rea/issues/16107)) ([37e47cd](https://github.com/morluto/rea/commit/37e47cd7bc4942a69e256d29253d48340b726414))
* **release:** render only the selected contribution format ([#16469](https://github.com/morluto/rea/issues/16469)) ([2f0bfa1](https://github.com/morluto/rea/commit/2f0bfa1f3165d0551df3dad13c495dfa2eff724b))
* **release:** share editorial reference membership ([#16398](https://github.com/morluto/rea/issues/16398)) ([c3634c7](https://github.com/morluto/rea/commit/c3634c71fb4738f751543c6de4b8178f0e4ac523))
* **release:** share linker operand selection ([#17542](https://github.com/morluto/rea/issues/17542)) ([c9ac31f](https://github.com/morluto/rea/commit/c9ac31f518544ca74784e27aa32ba6d00ad158ee))
* **release:** share metadata report assembly ([#17536](https://github.com/morluto/rea/issues/17536)) ([4496836](https://github.com/morluto/rea/commit/4496836f879e22fdeb8c52790ef6c7e7497f4969))
* **release:** share reviewed commit resolution ([#16047](https://github.com/morluto/rea/issues/16047)) ([cf93b37](https://github.com/morluto/rea/commit/cf93b37240206a65957f6a0c9763c24175186ce8))
* **resources:** reuse artifact cleanup failure composition ([#15459](https://github.com/morluto/rea/issues/15459)) ([b7ad8b4](https://github.com/morluto/rea/commit/b7ad8b4b219b2f26bae78ed4194b9ec966032034))
* **rom:** reuse handheld parser image types ([#17124](https://github.com/morluto/rea/issues/17124)) ([ec9f142](https://github.com/morluto/rea/commit/ec9f14206085f20a427c9d79f1b00ac4fa506219))
* **rom:** share byte-to-hex projection ([#17014](https://github.com/morluto/rea/issues/17014)) ([57a3316](https://github.com/morluto/rea/commit/57a33161a36411c796049312045bd5a3dea0d265))
* **rom:** share Mega Drive external RAM descriptor fields ([#16984](https://github.com/morluto/rea/issues/16984)) ([2b0f0fa](https://github.com/morluto/rea/commit/2b0f0fa154ddb747db2ccd71ac57171766c6191f))
* **routes:** share inventory validation issue construction ([#17262](https://github.com/morluto/rea/issues/17262)) ([ab1f22e](https://github.com/morluto/rea/commit/ab1f22e286860a3a60e307ca06e13541ff27d097))
* **rust:** index compiler paths by first observation ([#16768](https://github.com/morluto/rea/issues/16768)) ([25def6f](https://github.com/morluto/rea/commit/25def6f31f596e800a13b397000cc7b0fa5e97d2))
* **rust:** reuse indexed dependency row projection ([#16020](https://github.com/morluto/rea/issues/16020)) ([edb3b9a](https://github.com/morluto/rea/commit/edb3b9a99600ae69c9ac8863eb4c0949e1fa2268))
* **rust:** share auditable metadata field validation ([#17263](https://github.com/morluto/rea/issues/17263)) ([a118169](https://github.com/morluto/rea/commit/a1181695ab614e0e53e979cf85ba228375062a28))
* **rust:** share view page assembly ([#15651](https://github.com/morluto/rea/issues/15651)) ([2f304e5](https://github.com/morluto/rea/commit/2f304e5c293d86ed23fd153c3a526cfa0ba46d2b))
* **saz:** share HTTP parse error construction ([#17279](https://github.com/morluto/rea/issues/17279)) ([fbc7bd1](https://github.com/morluto/rea/commit/fbc7bd197c06603b0eacba3642dc96d9623ac03f))
* **sbom:** reuse Go module records for graph coverage ([#17451](https://github.com/morluto/rea/issues/17451)) ([d01a315](https://github.com/morluto/rea/commit/d01a315e3105953a00a6a52970c1f2aa9a7992c2))
* **sbom:** share CycloneDX component ref assignment ([#17463](https://github.com/morluto/rea/issues/17463)) ([3dafcab](https://github.com/morluto/rea/commit/3dafcabe0b1fb11a99afa02e3a36666932b74c2a))
* **sbom:** share CycloneDX projection result type ([#16429](https://github.com/morluto/rea/issues/16429)) ([6697cfb](https://github.com/morluto/rea/commit/6697cfbee0a68dce09981fa111978438b5eedf48))
* **sbom:** use one ordered dependency set ([#17424](https://github.com/morluto/rea/issues/17424)) ([bfbfd43](https://github.com/morluto/rea/commit/bfbfd4316d95e25490a35d8997fcd978d33aead1))
* **schema:** build type-list branches once ([#17459](https://github.com/morluto/rea/issues/17459)) ([fc5fd50](https://github.com/morluto/rea/commit/fc5fd502b87675874d65f7742fc7483131c9589b))
* **schema:** derive negotiated client feature names once ([#17498](https://github.com/morluto/rea/issues/17498)) ([f951daa](https://github.com/morluto/rea/commit/f951daa0eedb271a06089d4a4877f0330e56e0b0))
* **schema:** pass alias callback directly ([#17455](https://github.com/morluto/rea/issues/17455)) ([698e766](https://github.com/morluto/rea/commit/698e7660046cd8ade175d894af679968e0967b60))
* **schema:** resolve output budget at advertisement ([#17465](https://github.com/morluto/rea/issues/17465)) ([eb9cb8a](https://github.com/morluto/rea/commit/eb9cb8a7c22cf31feb8e024715083a26836eae18))
* **schema:** restore compact detail guidance directly ([#17445](https://github.com/morluto/rea/issues/17445)) ([b0abbfc](https://github.com/morluto/rea/commit/b0abbfc61f2933e3cc87c24d6bfd1128c4e2485b))
* **schema:** reuse freshly reduced output schemas ([#17429](https://github.com/morluto/rea/issues/17429)) ([737c2a9](https://github.com/morluto/rea/commit/737c2a9250ded53955ae9806b7552e67abce865c))
* **schema:** reuse input group selector facts ([#17471](https://github.com/morluto/rea/issues/17471)) ([c916862](https://github.com/morluto/rea/commit/c916862313f4c35a1de7fb3856530a6a6cb8ce08))
* **schema:** reuse output pattern projections ([#17450](https://github.com/morluto/rea/issues/17450)) ([113368c](https://github.com/morluto/rea/commit/113368cc82a55668f35df8ba9b076bd20a41bea0))
* **schema:** select output pattern path in one pass ([#17461](https://github.com/morluto/rea/issues/17461)) ([11da754](https://github.com/morluto/rea/commit/11da7544eb02d42cd744806415ec3a3768f65294))
* **schema:** share address context facet structure ([#17501](https://github.com/morluto/rea/issues/17501)) ([74558dd](https://github.com/morluto/rea/commit/74558dd72ffdf887e4c5e644c972683692ec2d88))
* **schema:** share changed schema fact recording ([#17401](https://github.com/morluto/rea/issues/17401)) ([6ced697](https://github.com/morluto/rea/commit/6ced6970fc1cbf5290527b5434e5648a6029af83))
* **schema:** share compact input fit checks ([#17440](https://github.com/morluto/rea/issues/17440)) ([76e0f8e](https://github.com/morluto/rea/commit/76e0f8ede80b6837158a370c7b2097e7436e81c0))
* **schema:** share compact schema field checks ([#17392](https://github.com/morluto/rea/issues/17392)) ([db54e1e](https://github.com/morluto/rea/commit/db54e1eca03d8909868348a3579d171fa492666c))
* **schema:** share definition alias merge steps ([#17487](https://github.com/morluto/rea/issues/17487)) ([daaf99d](https://github.com/morluto/rea/commit/daaf99d7de613631c41b03954e955aade5859f08))
* **schema:** share definition child traversal ([#17405](https://github.com/morluto/rea/issues/17405)) ([cf30c49](https://github.com/morluto/rea/commit/cf30c499bee4e937c07f66ff80b335a3011072b2))
* **schema:** share guidance result provenance ([#17505](https://github.com/morluto/rea/issues/17505)) ([4733862](https://github.com/morluto/rea/commit/4733862f1336d29a9eb23c6aeb4b09e5586cd662))
* **schema:** share managed workflow example module facts ([#17515](https://github.com/morluto/rea/issues/17515)) ([a98c945](https://github.com/morluto/rea/commit/a98c94533c0ef46361f1e50ad646b8d1d1e0a903))
* **schema:** share native inventory output construction ([#17509](https://github.com/morluto/rea/issues/17509)) ([4cb6740](https://github.com/morluto/rea/commit/4cb6740cbfe7113f3b5748b9fe279190058e1d21))
* **schema:** share nested default array walk ([#17420](https://github.com/morluto/rea/issues/17420)) ([8454d2a](https://github.com/morluto/rea/commit/8454d2a9bc7be151e6f649da16730f4701f23865))
* **schema:** share omitted JSON value check ([#17478](https://github.com/morluto/rea/issues/17478)) ([1e4600f](https://github.com/morluto/rea/commit/1e4600f19fe43dba9a7362bc2f1d0db6852510dc))
* **schema:** share reference site recording ([#17379](https://github.com/morluto/rea/issues/17379)) ([7a12719](https://github.com/morluto/rea/commit/7a12719fbee6c7c893d018ed86191833bf738f8f))
* **schema:** share resource ID collision handling ([#17426](https://github.com/morluto/rea/issues/17426)) ([ae5e3d4](https://github.com/morluto/rea/commit/ae5e3d42765e0ecb2505297d4b19880b77edc0c1))
* **schema:** simplify shallow output composition ([#17491](https://github.com/morluto/rea/issues/17491)) ([85898cc](https://github.com/morluto/rea/commit/85898cc6116d48264fe8d345b9eee1084fdfc508))
* **schema:** use one ordered guidance set ([#17413](https://github.com/morluto/rea/issues/17413)) ([aa158d4](https://github.com/morluto/rea/commit/aa158d4180ba8e762c5af5145f32c8f9d1a62ac5))
* **schema:** use serializer result for resolution ([#17407](https://github.com/morluto/rea/issues/17407)) ([baf2afa](https://github.com/morluto/rea/commit/baf2afa75fc8dd873c55c170e3dd72a980b6be93))
* **session:** reuse port lifecycle option types ([#17090](https://github.com/morluto/rea/issues/17090)) ([ce6a324](https://github.com/morluto/rea/commit/ce6a324eeee04b8ea1f69d9a59f9e19bdc3f2c38))
* **settings:** return the unknown-operation refusal as a Result ([9841b45](https://github.com/morluto/rea/commit/9841b45512317cef10a4dff1e77768dbb88d9b14))
* **settings:** share ASAR setting scope metadata ([#15772](https://github.com/morluto/rea/issues/15772)) ([9cd574c](https://github.com/morluto/rea/commit/9cd574c50718080cf3a1a69866667418f41cfdfa))
* **setup:** reuse client layer location fields ([#17100](https://github.com/morluto/rea/issues/17100)) ([fea4f9d](https://github.com/morluto/rea/commit/fea4f9db56aaac7cb23cd00f8d4b2528d4102e54))
* **setup:** reuse client registration file probes ([#16855](https://github.com/morluto/rea/issues/16855)) ([bfecf4e](https://github.com/morluto/rea/commit/bfecf4e00dd2f7780bc68cdc2e78dcc4dc7bb4c5))
* **setup:** reuse configuration cleanup failure handling ([#15856](https://github.com/morluto/rea/issues/15856)) ([552ec32](https://github.com/morluto/rea/commit/552ec327fe4faf5f730d35d5a3bea251c71927f8))
* **setup:** reuse unresolved registration status projection ([#15742](https://github.com/morluto/rea/issues/15742)) ([cd2f4dd](https://github.com/morluto/rea/commit/cd2f4dd985b3cfb39202bf9fc736c70146ded63d))
* **setup:** share aggregate uninstall status ([#15629](https://github.com/morluto/rea/issues/15629)) ([52c712c](https://github.com/morluto/rea/commit/52c712c26d0fc6293dc40c7ca4bff11078780886))
* **setup:** share client inspection result type ([#17220](https://github.com/morluto/rea/issues/17220)) ([1002ac6](https://github.com/morluto/rea/commit/1002ac6fbcb987040b3ca3526ab682a73941a245))
* **setup:** share Cline editor registration defaults ([#16213](https://github.com/morluto/rea/issues/16213)) ([3b8a105](https://github.com/morluto/rea/commit/3b8a1057dad7865185e02f3d7e8c26b4ef23e2ae))
* **setup:** share Git client configuration paths ([#15605](https://github.com/morluto/rea/issues/15605)) ([1fe1aa9](https://github.com/morluto/rea/commit/1fe1aa975c151b785bd0948b670ac1cd1d8ad497))
* **setup:** share installer output normalization ([#15609](https://github.com/morluto/rea/issues/15609)) ([da0760f](https://github.com/morluto/rea/commit/da0760f7f50b0dd8b58db326a49750da01c455bb))
* **setup:** share Kiro agent selection ([#15586](https://github.com/morluto/rea/issues/15586)) ([5f226de](https://github.com/morluto/rea/commit/5f226de4ae55c6cded5edc8b413fb50d90f508d4))
* **setup:** share MCP stdio connection profiles ([#15734](https://github.com/morluto/rea/issues/15734)) ([a795e1a](https://github.com/morluto/rea/commit/a795e1a46a260a4a6b5743c573c777fad393d374))
* **setup:** share missing-file checks across setup and uninstall ([#15789](https://github.com/morluto/rea/issues/15789)) ([95ac508](https://github.com/morluto/rea/commit/95ac5084cc37be7d735026beec803ce65c04055e))
* **setup:** share packaged terminal verification ([#15997](https://github.com/morluto/rea/issues/15997)) ([2f48f57](https://github.com/morluto/rea/commit/2f48f57d3a24cd2a24c21bd2e9e601c33fe18bde))
* **setup:** share registration inspection preflight ([#15477](https://github.com/morluto/rea/issues/15477)) ([0f37268](https://github.com/morluto/rea/commit/0f372680a304436f0ff601dcdb3a7e3660e5fdca))
* **setup:** share registration path containment ([#15597](https://github.com/morluto/rea/issues/15597)) ([67a348e](https://github.com/morluto/rea/commit/67a348e60e326b776070e0ed7e064aaed14d37fb))
* **shortcut:** share evidence range selection ([#15681](https://github.com/morluto/rea/issues/15681)) ([1ff9d32](https://github.com/morluto/rea/commit/1ff9d32b355891ad8da30e190d1668cf68dc76b5))
* **shortcuts:** share LinkInfo string reading ([#15492](https://github.com/morluto/rea/issues/15492)) ([5716798](https://github.com/morluto/rea/commit/57167985fa4cbd8f990bfc0564cca9191539363f))
* **signals:** share CLI Evidence verification ([#16170](https://github.com/morluto/rea/issues/16170)) ([1f72e69](https://github.com/morluto/rea/commit/1f72e699e430be477cc787b9bb0c4804dda96782))
* **signals:** share UART verifier waveform generation ([#16051](https://github.com/morluto/rea/issues/16051)) ([22c7535](https://github.com/morluto/rea/commit/22c7535b7e2742e3aabdf707cba334d513980489))
* **skill:** share manifest metadata errors ([#16811](https://github.com/morluto/rea/issues/16811)) ([5412f4b](https://github.com/morluto/rea/commit/5412f4baffb12c2e740c3c74f324fec350c0f18b))
* **snapshot:** share content digest projection ([#15478](https://github.com/morluto/rea/issues/15478)) ([5d00450](https://github.com/morluto/rea/commit/5d004504f37aa9e42c011bcb0147ef53811e48f4))
* **snapshot:** share provider and workflow entry key assembly ([#16193](https://github.com/morluto/rea/issues/16193)) ([6131c04](https://github.com/morluto/rea/commit/6131c040f0771e3c3b9f6d4c566e2d819a08b203))
* **source-map:** reuse parser failure constructors ([#16989](https://github.com/morluto/rea/issues/16989)) ([d0bab91](https://github.com/morluto/rea/commit/d0bab9178a0ff40372e6043979710006f861aa7e))
* **source-map:** share budget descriptor construction ([#17244](https://github.com/morluto/rea/issues/17244)) ([dc721ed](https://github.com/morluto/rea/commit/dc721ed0da665fb12859401545c939184988f7c2))
* **source-map:** share segment lower bound ([#15925](https://github.com/morluto/rea/issues/15925)) ([fb084e2](https://github.com/morluto/rea/commit/fb084e21b2e93aead2b5315950287f1ec2af4cea))
* **sourcemap:** share malformed input diagnostics ([#17078](https://github.com/morluto/rea/issues/17078)) ([1b519a0](https://github.com/morluto/rea/commit/1b519a0a648a85336ad516cdd94d386aa136c845))
* **sqlite:** reuse text decoding for ASCII identifiers ([#16848](https://github.com/morluto/rea/issues/16848)) ([d2342c9](https://github.com/morluto/rea/commit/d2342c949de149372eb7e70d5aed17f516ef03cb))
* **sqlite:** use primary-key names for membership checks ([#16122](https://github.com/morluto/rea/issues/16122)) ([ba601b2](https://github.com/morluto/rea/commit/ba601b28bc2da665c7cb1a886943e9cc286c17fc))
* **state:** derive report row types from the environment schema ([#16706](https://github.com/morluto/rea/issues/16706)) ([c51ab81](https://github.com/morluto/rea/commit/c51ab81d88464b82c8592e4c9a60a50ef304a759))
* **svd:** share register and cluster template fields ([#16916](https://github.com/morluto/rea/issues/16916)) ([27c695b](https://github.com/morluto/rea/commit/27c695b6c6cce55deb2b5c5674fd6139e6f4c647))
* **swf:** reuse body truncation extents ([#16967](https://github.com/morluto/rea/issues/16967)) ([96d53b6](https://github.com/morluto/rea/commit/96d53b6ea04f8c70cc5151b797aa30aa72913363))
* **swf:** reuse the symbol group append helper ([#16738](https://github.com/morluto/rea/issues/16738)) ([5c2fe25](https://github.com/morluto/rea/commit/5c2fe255fd84f6031a17fc9912344c4c87256c28))
* **swift:** share category and unclassified row types ([#17008](https://github.com/morluto/rea/issues/17008)) ([9dacdf2](https://github.com/morluto/rea/commit/9dacdf2189d8980236b5d170028f404db497c3ba))
* **swift:** share identifier prefix parsing ([#17550](https://github.com/morluto/rea/issues/17550)) ([ae669d5](https://github.com/morluto/rea/commit/ae669d5d8272da73de6c5a5aab64fe58aa75cc37))
* **swift:** share Objective-C conformance reads ([#15760](https://github.com/morluto/rea/issues/15760)) ([b5bcc21](https://github.com/morluto/rea/commit/b5bcc214bdc4fb0867b4c2b7e77061eb85e51c3f))
* **switch:** share executable root report projection ([#15867](https://github.com/morluto/rea/issues/15867)) ([4875c24](https://github.com/morluto/rea/commit/4875c24b49a5ad0e597ef12206d72ff5f21f88e8))
* **switch:** share fixed header admission ([#15672](https://github.com/morluto/rea/issues/15672)) ([f65df94](https://github.com/morluto/rea/commit/f65df94ce8df3722402f895c4a209a3bd7d9cc9d))
* **switch:** share NSO and NRO header fields ([#16954](https://github.com/morluto/rea/issues/16954)) ([d98d463](https://github.com/morluto/rea/commit/d98d463ccf7f71588c2761260c00a609e0ef00cd))
* **target:** reuse registry format types ([#17146](https://github.com/morluto/rea/issues/17146)) ([37b5460](https://github.com/morluto/rea/commit/37b546070f5a0d0918dc4be38eef35087a12f719))
* **tar:** reuse the octal accumulator for blank fields ([#17202](https://github.com/morluto/rea/issues/17202)) ([73141c7](https://github.com/morluto/rea/commit/73141c7e98e72702e54e4f183ad482e92d9ee212))
* **tar:** share gzip carrier tail accounting ([#15885](https://github.com/morluto/rea/issues/15885)) ([2601a0f](https://github.com/morluto/rea/commit/2601a0f615ff6cf9b9c14d25d1460065ec513081))
* **tar:** share malformed member diagnostics ([#17047](https://github.com/morluto/rea/issues/17047)) ([9dfbd5f](https://github.com/morluto/rea/commit/9dfbd5f981eafda8280f6f28327b9aef7d2a3c23))
* **test:** centralize conformance fixture output paths ([#16092](https://github.com/morluto/rea/issues/16092)) ([d45cb80](https://github.com/morluto/rea/commit/d45cb8016a16b1e2d04d0736d0f0885b98af8682))
* **test:** derive project groups at declaration ([#16418](https://github.com/morluto/rea/issues/16418)) ([86a3784](https://github.com/morluto/rea/commit/86a378455c9199b223319e075e06fd206f243ace))
* **test:** reuse sorted discovery inventory ([#16413](https://github.com/morluto/rea/issues/16413)) ([f58f8d8](https://github.com/morluto/rea/commit/f58f8d8afa0f54b3d35cdda5a16405f2e53e1342))
* **test:** share allocation report discovery filter ([#16427](https://github.com/morluto/rea/issues/16427)) ([bf8a092](https://github.com/morluto/rea/commit/bf8a092ddee52875201921c7c4cda5ed52f02554))
* **test:** share required readiness stage summary ([#16434](https://github.com/morluto/rea/issues/16434)) ([94c0ca8](https://github.com/morluto/rea/commit/94c0ca874b8ac9d755c9af971cc0c1a1ae9e727c))
* **tests:** reuse the devicetree CLI evidence reader ([#16744](https://github.com/morluto/rea/issues/16744)) ([1dd7550](https://github.com/morluto/rea/commit/1dd7550819f9049dd4b442d813325b31795e001d))
* **text:** share unpaired surrogate checks ([#15770](https://github.com/morluto/rea/issues/15770)) ([8f8a853](https://github.com/morluto/rea/commit/8f8a8539fc066a3d7f330ea2658171b455fa303b))
* **tooling:** collect module boundary facts in one pass ([#16111](https://github.com/morluto/rea/issues/16111)) ([6877531](https://github.com/morluto/rea/commit/6877531eae47a350a6a8548c5ba2071608f6d3a1))
* **tooling:** share generated artifact check mode ([#16063](https://github.com/morluto/rea/issues/16063)) ([fe64c85](https://github.com/morluto/rea/commit/fe64c8571b38e03c10a00063baed43e75b228a50))
* **trace:** keep the byte-bounded row prefix ([#17456](https://github.com/morluto/rea/issues/17456)) ([90923a1](https://github.com/morluto/rea/commit/90923a159ce11335cdcea38aaf355e00b37df5eb))
* **trace:** share first-record header diagnostics ([#17323](https://github.com/morluto/rea/issues/17323)) ([b564b5e](https://github.com/morluto/rea/commit/b564b5e6015062c96787eb7406f2d62aaf669ae5))
* **trace:** share required view fields ([#16403](https://github.com/morluto/rea/issues/16403)) ([45c802b](https://github.com/morluto/rea/commit/45c802bcaa57d890d5f9f655182359cda19f27ad))
* **ubi:** share erased-cache merge traversal ([#16181](https://github.com/morluto/rea/issues/16181)) ([b559cfd](https://github.com/morluto/rea/commit/b559cfdabbcec7d9fb324a1d00ef72b49e9b4f53))
* **ubi:** share volume record field types ([#16894](https://github.com/morluto/rea/issues/16894)) ([a033f8a](https://github.com/morluto/rea/commit/a033f8a3416d5d5fdc5d90b4707dc0493a7f738b))
* **uefi:** reuse retained page coverage assembly ([#16784](https://github.com/morluto/rea/issues/16784)) ([ffc3eda](https://github.com/morluto/rea/commit/ffc3eda0ca9c364c594acb89da24311bcfd4abdd))
* **uefi:** share exact name matching across views ([#15714](https://github.com/morluto/rea/issues/15714)) ([edd86ce](https://github.com/morluto/rea/commit/edd86ceefb5db6bde9a6bd3e7f42fca37f0008b9))
* **uefi:** share the NVRAM variable payload projection ([#15861](https://github.com/morluto/rea/issues/15861)) ([8aae53b](https://github.com/morluto/rea/commit/8aae53b55ce164cd1e2c6fed04d8d203937f0938))
* **uf2:** share block magic checks ([#16964](https://github.com/morluto/rea/issues/16964)) ([56d044e](https://github.com/morluto/rea/commit/56d044e9a042165ede810f4c7fc4e7616613a08a))
* **uimage:** construct format failures in one place ([#16976](https://github.com/morluto/rea/issues/16976)) ([003b9e2](https://github.com/morluto/rea/commit/003b9e29f2ff40c3fda5457de414d42c85809ffc))
* **unityfs:** reuse strict header string decoding ([#16973](https://github.com/morluto/rea/issues/16973)) ([52dbe3a](https://github.com/morluto/rea/commit/52dbe3a63a884d8e39cf989fc9f1a4b73d3d90e1))
* **unityfs:** share compressed block decoding ([#15490](https://github.com/morluto/rea/issues/15490)) ([54e6bbd](https://github.com/morluto/rea/commit/54e6bbdd208edfbcfc8f7c430e09f1da2e4b6cf7))
* **unityfs:** share compression codec selection ([#15957](https://github.com/morluto/rea/issues/15957)) ([13feb8c](https://github.com/morluto/rea/commit/13feb8c1be1d2f23718dd8fe808a4ebc2d8f01c2))
* **utmp:** reuse the parsed record layout ([#16941](https://github.com/morluto/rea/issues/16941)) ([4daa06d](https://github.com/morluto/rea/commit/4daa06d30e432d5bfda844c4872cceb340aede89))
* **utmp:** share endian profile layouts ([#15713](https://github.com/morluto/rea/issues/15713)) ([31ccc8b](https://github.com/morluto/rea/commit/31ccc8ba515b55c79a07555d27b99c8d2a1d4828))
* **v8:** derive printable run length from scan offsets ([#17327](https://github.com/morluto/rea/issues/17327)) ([108443d](https://github.com/morluto/rea/commit/108443db1db8d6487058647d2a59ca482a58b4e3))
* **validation:** share input projection byte charges ([#16191](https://github.com/morluto/rea/issues/16191)) ([b27083b](https://github.com/morluto/rea/commit/b27083b252c3ed1c773f4aa058fc15b6d81c2cfe))
* **validation:** share type and value issue projection ([#16805](https://github.com/morluto/rea/issues/16805)) ([9214ebf](https://github.com/morluto/rea/commit/9214ebf89a9264c79f8270e7cebf895c168e645a))
* **vbmeta:** share hash descriptor field decoding ([#15470](https://github.com/morluto/rea/issues/15470)) ([976f865](https://github.com/morluto/rea/commit/976f8652903440042668459f2c448a0737a1bc7a))
* **verification:** collect numeric limit assignments once ([#16037](https://github.com/morluto/rea/issues/16037)) ([a05c260](https://github.com/morluto/rea/commit/a05c2605590ff49e45bbf23639b4403e89060716))
* **verification:** reuse validated CycloneDX document bytes ([#16054](https://github.com/morluto/rea/issues/16054)) ([995f124](https://github.com/morluto/rea/commit/995f1243e33ab74ede4b94b6d361a3b6f73e1925))
* **verification:** scan arrow return types in one pass ([#16040](https://github.com/morluto/rea/issues/16040)) ([07bbaee](https://github.com/morluto/rea/commit/07bbaee8940135b2ed6309635d8858ec1ec36cca))
* **vibe:** share TOML edit context typing ([#16990](https://github.com/morluto/rea/issues/16990)) ([1610a52](https://github.com/morluto/rea/commit/1610a52985c14b53786ca70ebd537195dea6eef0))
* **views:** build GraphQL filters in the row selector ([#16760](https://github.com/morluto/rea/issues/16760)) ([18715b4](https://github.com/morluto/rea/commit/18715b45acc6b2386538b81e2c5de307ddb6964d))
* **views:** construct source-location pages once ([#16872](https://github.com/morluto/rea/issues/16872)) ([c38551a](https://github.com/morluto/rea/commit/c38551a79a79d0fc170e284acc953fc07b2cd4f0))
* **views:** count and page retained references in one pass ([#16869](https://github.com/morluto/rea/issues/16869)) ([bf4b9b0](https://github.com/morluto/rea/commit/bf4b9b0efa4ee641239951d01c09c602eca01308))
* **views:** derive the NVS page context schema ([#16892](https://github.com/morluto/rea/issues/16892)) ([8dde8c2](https://github.com/morluto/rea/commit/8dde8c2616d149d52a7bfbc7e94acbd6b23ae1f6))
* **views:** infer artifact extraction row types ([#17538](https://github.com/morluto/rea/issues/17538)) ([4bec6c4](https://github.com/morluto/rea/commit/4bec6c40d89ab4d30d0323367cc5df7a125b6887))
* **views:** join disjoint Playwright row index buckets directly ([#16740](https://github.com/morluto/rea/issues/16740)) ([ce324d8](https://github.com/morluto/rea/commit/ce324d8e8e0e69b64b12965ed2400698dbe09504))
* **views:** keep named layout matches as indices ([#16728](https://github.com/morluto/rea/issues/16728)) ([d54bf13](https://github.com/morluto/rea/commit/d54bf139534b32d58f6fab46f5150f4f3a15751a))
* **views:** read retained native facets directly ([#16863](https://github.com/morluto/rea/issues/16863)) ([a06bccf](https://github.com/morluto/rea/commit/a06bccfe61b307667251b942e3f9d4c0ae160716))
* **views:** reuse Android JNI collection filters ([#16812](https://github.com/morluto/rea/issues/16812)) ([8e5ca24](https://github.com/morluto/rea/commit/8e5ca2490b70e85ca5cb2da6cafe2fef7edb6916))
* **views:** reuse Android reference page assembly ([#16749](https://github.com/morluto/rea/issues/16749)) ([533e503](https://github.com/morluto/rea/commit/533e503827ceed7b3531827853a44536b58c3642))
* **views:** reuse BEAM source-ordered field selection ([#16745](https://github.com/morluto/rea/issues/16745)) ([d2d8ff7](https://github.com/morluto/rea/commit/d2d8ff7c89be26dd193386e946f3e7da0c0000c4))
* **views:** reuse decoded ELF version fields ([#16754](https://github.com/morluto/rea/issues/16754)) ([ed1f07b](https://github.com/morluto/rea/commit/ed1f07be1cc3d1b3bea9106971d4b34103744c2f))
* **views:** reuse endpoint comparison field matching ([#16879](https://github.com/morluto/rea/issues/16879)) ([03bc8ff](https://github.com/morluto/rea/commit/03bc8fff38c407d4975c3b6499035a18aac1de85))
* **views:** reuse indexed load-image paging ([#15628](https://github.com/morluto/rea/issues/15628)) ([e6edca0](https://github.com/morluto/rea/commit/e6edca0403d44d0167fa59e16c5bec7f43c7d741))
* **views:** reuse indexed row projection ([#15721](https://github.com/morluto/rea/issues/15721)) ([0cd6f5e](https://github.com/morluto/rea/commit/0cd6f5e0d43fa9a18ac8b0cab532d31025610c20))
* **views:** reuse native reference page selection ([#15604](https://github.com/morluto/rea/issues/15604)) ([4e07d98](https://github.com/morluto/rea/commit/4e07d9863650bdbb30e8f33fb0e62dbc26dc9268))
* **views:** reuse the producer schema for eight more summaries ([#16720](https://github.com/morluto/rea/issues/16720)) ([eaa57d2](https://github.com/morluto/rea/commit/eaa57d20a825297793a111b4e275fc542609020a))
* **views:** reuse the shared field picker for route reports ([#16734](https://github.com/morluto/rea/issues/16734)) ([06f2527](https://github.com/morluto/rea/commit/06f2527a0b1b90d1bb04dbbf66bd7b23433e4a3c))
* **views:** reuse web-page string filters ([#16808](https://github.com/morluto/rea/issues/16808)) ([7b73cdb](https://github.com/morluto/rea/commit/7b73cdb8cec243503275e2e01a08f0e27f4d94c1))
* **views:** select web page section and rows together ([#16050](https://github.com/morluto/rea/issues/16050)) ([867dd60](https://github.com/morluto/rea/commit/867dd60c2d1fe0dc30954cb40eaf11d3e89a9499))
* **views:** share Android component page selection ([#15601](https://github.com/morluto/rea/issues/15601)) ([122d23a](https://github.com/morluto/rea/commit/122d23a2247ac96a90d563d976729d6e5e59f20f))
* **views:** share API contract string filters ([#16804](https://github.com/morluto/rea/issues/16804)) ([4a02b07](https://github.com/morluto/rea/commit/4a02b07720192a1a1fb109e59cca2cf850f2a8af))
* **views:** share artifact summary fields ([#15554](https://github.com/morluto/rea/issues/15554)) ([58bd0fe](https://github.com/morluto/rea/commit/58bd0febff5083579e6ea0a747d66631b0ee2444))
* **views:** share binary-layout collection selection ([#16878](https://github.com/morluto/rea/issues/16878)) ([972b38c](https://github.com/morluto/rea/commit/972b38ce9660e47230a77dbd9c385bc2e943b559))
* **views:** share byte-bounded item page envelopes ([#15718](https://github.com/morluto/rea/issues/15718)) ([1d0588f](https://github.com/morluto/rea/commit/1d0588f6f330c1488e2fc75eae516af4ce1f758c))
* **views:** share byte-bounded items page projection ([#15928](https://github.com/morluto/rea/issues/15928)) ([d472a9e](https://github.com/morluto/rea/commit/d472a9e3cb2097c1806e972d1a3a27122269f027))
* **views:** share Go build metadata field matching ([#16840](https://github.com/morluto/rea/issues/16840)) ([cdbcd36](https://github.com/morluto/rea/commit/cdbcd3678eebbf4b63b31834e75aa63766813635))
* **views:** share indexed JavaScript module paging ([#16730](https://github.com/morluto/rea/issues/16730)) ([f681974](https://github.com/morluto/rea/commit/f6819749d3fe341c949ebff572d8bb39d08e0887))
* **views:** share Interface Builder page assembly ([#16795](https://github.com/morluto/rea/issues/16795)) ([005ce44](https://github.com/morluto/rea/commit/005ce44501b73b5c32a9e14236a908f0b60954ae))
* **views:** share JavaScript application page results ([#16316](https://github.com/morluto/rea/issues/16316)) ([95ef54b](https://github.com/morluto/rea/commit/95ef54b5251a9ef68fafeb32210b0adaded4d649))
* **views:** share managed member page selection ([#15576](https://github.com/morluto/rea/issues/15576)) ([7e6092f](https://github.com/morluto/rea/commit/7e6092fb0a46c3425f62de427dca7405f784356a))
* **views:** share native feature trace pagination ([#15592](https://github.com/morluto/rea/issues/15592)) ([a4a8076](https://github.com/morluto/rea/commit/a4a80763cc5c350d602bc416e37a9e1d6f7f268c))
* **views:** share oversized singleton paging ([#16832](https://github.com/morluto/rea/issues/16832)) ([0ad9672](https://github.com/morluto/rea/commit/0ad9672589f5dbf028084afb1d54c91b766731ab))
* **views:** share package summary fields ([#15610](https://github.com/morluto/rea/issues/15610)) ([d71836b](https://github.com/morluto/rea/commit/d71836b7f16eeb4bc18ed7ff2eb89d4d9def49ec))
* **views:** share page byte reservations ([#15152](https://github.com/morluto/rea/issues/15152)) ([f54b140](https://github.com/morluto/rea/commit/f54b1406c08fede0bca3fa13a5fe39285aaff806))
* **views:** share parent Evidence identity fields ([#15465](https://github.com/morluto/rea/issues/15465)) ([eac728f](https://github.com/morluto/rea/commit/eac728f39d5daa45654ba29363b13fe45a383973))
* **views:** share producer summary result construction ([#16714](https://github.com/morluto/rea/issues/16714)) ([5962379](https://github.com/morluto/rea/commit/596237939303e70d81bf5718594d1079524fb5ff))
* **views:** share Python pyc code-object selection ([#16849](https://github.com/morluto/rea/issues/16849)) ([5c8e144](https://github.com/morluto/rea/commit/5c8e144ddfc6bede1749799bd67154a5ee41499c))
* **views:** share qlog trace aggregation ([#16820](https://github.com/morluto/rea/issues/16820)) ([24f5071](https://github.com/morluto/rea/commit/24f507157aef7a8f168b849fd219f4cc39c4fb33))
* **views:** share remaining passive report schema construction ([#16725](https://github.com/morluto/rea/issues/16725)) ([86801c8](https://github.com/morluto/rea/commit/86801c8e7001be6bd650abb7f901574cfb362963))
* **views:** share retained anomaly row projection ([#16858](https://github.com/morluto/rea/issues/16858)) ([dd4ce1b](https://github.com/morluto/rea/commit/dd4ce1b2ad8e43439edaee687f8031ebd0db4297))
* **views:** share retained name and prefix filters ([#16827](https://github.com/morluto/rea/issues/16827)) ([909dcf3](https://github.com/morluto/rea/commit/909dcf311aaf66d65bdb7a90df2ab8edd0660e47))
* **views:** share retained UEFI file filtering ([#16889](https://github.com/morluto/rea/issues/16889)) ([b270873](https://github.com/morluto/rea/commit/b270873ba279be7d024ae1dd29ab6230c6d2b92a))
* **views:** share retained view kind admission ([#15693](https://github.com/morluto/rea/issues/15693)) ([5453b7b](https://github.com/morluto/rea/commit/5453b7bc6d22bf3bf7852fa03c659d0b2c9cc19b))
* **views:** share Rust dependency page assembly ([#16854](https://github.com/morluto/rea/issues/16854)) ([2d8e47e](https://github.com/morluto/rea/commit/2d8e47eb0f133c92c1721c77acf13234635ded51))
* **views:** share source-ordered field selection ([#15624](https://github.com/morluto/rea/issues/15624)) ([228b987](https://github.com/morluto/rea/commit/228b9871709713fbc05f07260fcebc7c883636b5))
* **views:** share source-to-bundle field matching ([#16835](https://github.com/morluto/rea/issues/16835)) ([c18bad6](https://github.com/morluto/rea/commit/c18bad693aff6dcfd597f09d7ba583772b68de6b))
* **views:** share the capture facet page selector ([#16711](https://github.com/morluto/rea/issues/16711)) ([012feba](https://github.com/morluto/rea/commit/012febae5cd50c4b9068e7920272ccb2e59e806b))
* **views:** share web bundle page selection ([#15596](https://github.com/morluto/rea/issues/15596)) ([a6c2ab8](https://github.com/morluto/rea/commit/a6c2ab8efc86393f2147d823b7692c03e3e424bf))
* **views:** share web bundle page selection and projection ([#16724](https://github.com/morluto/rea/issues/16724)) ([2d79e44](https://github.com/morluto/rea/commit/2d79e4414223660af3f081bb1e25d8d6e39ab47c))
* **vsix:** centralize package JSON report defaults ([#17251](https://github.com/morluto/rea/issues/17251)) ([bde90e2](https://github.com/morluto/rea/commit/bde90e237b95f060e6fb02a4579400387fbb53cf))
* **vsix:** reuse manifest record narrowing ([#15829](https://github.com/morluto/rea/issues/15829)) ([6555557](https://github.com/morluto/rea/commit/6555557989498b7628e129a65a4820758ad4f1e4))
* **vsix:** share entry point summary bounds ([#16577](https://github.com/morluto/rea/issues/16577)) ([4c8314d](https://github.com/morluto/rea/commit/4c8314dda69268bb618f52580efe371df456ea3c))
* **vsix:** share identity disagreement comparisons ([#16370](https://github.com/morluto/rea/issues/16370)) ([e0d3622](https://github.com/morluto/rea/commit/e0d36223adbf8875413165b85e4a8e9128198a74))
* **vsix:** share interesting-member projection ([#16280](https://github.com/morluto/rea/issues/16280)) ([6f8fe52](https://github.com/morluto/rea/commit/6f8fe529c29bf2eab64df28a2cf91f2aa930e9f3))
* **vsix:** share manifest text normalization ([#16803](https://github.com/morluto/rea/issues/16803)) ([596f942](https://github.com/morluto/rea/commit/596f9424dd3adbdf447609e01e395b3bc81e63b7))
* **vsix:** share top-level manifest reads ([#15487](https://github.com/morluto/rea/issues/15487)) ([5a33808](https://github.com/morluto/rea/commit/5a3380839a3d4810361c68a3155a599cd8b5dca4))
* **vsix:** simplify bounded summary text ([#16067](https://github.com/morluto/rea/issues/16067)) ([7c39e57](https://github.com/morluto/rea/commit/7c39e5727f268c5d22463dc33c8aed16068829cc))
* **wasm:** reuse interface inventory coverage ([#15977](https://github.com/morluto/rea/issues/15977)) ([f4b0fa3](https://github.com/morluto/rea/commit/f4b0fa3c60ef498215c0457df7be9d13cd9b3b54))
* **wasm:** reuse MCP artifact inspection in verifier ([#16157](https://github.com/morluto/rea/issues/16157)) ([4579de3](https://github.com/morluto/rea/commit/4579de3ddf15c912ff95306d9a17a0c107ab4f2f))
* **wasm:** share facet view result construction ([#16306](https://github.com/morluto/rea/issues/16306)) ([42799e8](https://github.com/morluto/rea/commit/42799e832129fccdbd3c5f1a000cb43c5501777e))
* **wasm:** share section-name range reads ([#16752](https://github.com/morluto/rea/issues/16752)) ([944cbd5](https://github.com/morluto/rea/commit/944cbd5c130b043a8e0735b0549f79f6527e37db))
* **wasm:** share WABT name integer decoding ([#16209](https://github.com/morluto/rea/issues/16209)) ([e3fcd07](https://github.com/morluto/rea/commit/e3fcd07d705d4664fe2c59be8071423e53fb4b48))
* **wasm:** share WAT index-space label lookup ([#17268](https://github.com/morluto/rea/issues/17268)) ([ca310c8](https://github.com/morluto/rea/commit/ca310c82be8596680698002920fc23c3b6f49056))
* **wasm:** share WAT whitespace and comment scanning ([#16118](https://github.com/morluto/rea/issues/16118)) ([7a4f094](https://github.com/morluto/rea/commit/7a4f09441f5c030011995afea6f8480584ca7a6a))
* **web-bundle:** share vendor detector construction ([#17248](https://github.com/morluto/rea/issues/17248)) ([595a995](https://github.com/morluto/rea/commit/595a9959796758f7b2f0ddb3c8c7ee6dc9c8e8bb))
* **web-capture:** share script comparison facts ([#17277](https://github.com/morluto/rea/issues/17277)) ([e4f4856](https://github.com/morluto/rea/commit/e4f485650dc775922775db7fd04b54db24fa40ae))
* **web:** reuse frame sibling accumulation ([#17337](https://github.com/morluto/rea/issues/17337)) ([79a0566](https://github.com/morluto/rea/commit/79a0566aa14bc8fd7c975884340eb2f1a3dd6d80))
* **web:** reuse observation grouping helper ([#17499](https://github.com/morluto/rea/issues/17499)) ([48029f5](https://github.com/morluto/rea/commit/48029f52908f34bf052691e0983dc852284e5f06))
* **web:** reuse resource key derivation ([#17334](https://github.com/morluto/rea/issues/17334)) ([5d98fdf](https://github.com/morluto/rea/commit/5d98fdf66ea047eec42804abe9b015fed76fa71c))
* **web:** reuse the unavailable script analysis type ([#17200](https://github.com/morluto/rea/issues/17200)) ([cf15be7](https://github.com/morluto/rea/commit/cf15be774e39dbfc01f5c1193740778aec1d1286))
* **web:** share indexed module match rows ([#17330](https://github.com/morluto/rea/issues/17330)) ([ce23249](https://github.com/morluto/rea/commit/ce23249888c5544cc00953d93e9400f274741f95))
* **web:** share network API surface name accounting ([#16155](https://github.com/morluto/rea/issues/16155)) ([abf09e1](https://github.com/morluto/rea/commit/abf09e1f1d36a3a61c916cea85c728af848cb098))
* **website:** compare the social preview PNG header directly ([#16072](https://github.com/morluto/rea/issues/16072)) ([88625f0](https://github.com/morluto/rea/commit/88625f0bb356165889fb1a9c12b3d980580cd3f2))
* **website:** compute Markdown preference once ([#16438](https://github.com/morluto/rea/issues/16438)) ([356b0b2](https://github.com/morluto/rea/commit/356b0b2b474cb905b572899a16aa13d1440e466a))
* **website:** find shared prose regions once per page ([#16065](https://github.com/morluto/rea/issues/16065)) ([24021db](https://github.com/morluto/rea/commit/24021dbfa43db121b2a6ba53f20319be7fa0da26))
* **website:** reuse validated README edition paths ([#17371](https://github.com/morluto/rea/issues/17371)) ([2042232](https://github.com/morluto/rea/commit/20422320acf26835896b864e0806df9307db256e))
* **website:** share edition tag rewriting ([#16028](https://github.com/morluto/rea/issues/16028)) ([68e1b2c](https://github.com/morluto/rea/commit/68e1b2c655383a6b751282a65a62c64fd23abf63))
* **website:** share head and title parser state ([#16391](https://github.com/morluto/rea/issues/16391)) ([f7ee741](https://github.com/morluto/rea/commit/f7ee741fdb4feafa1736ed57e92586f11f7c6a9c))
* **website:** share indexable page discovery ([#16002](https://github.com/morluto/rea/issues/16002)) ([480d68b](https://github.com/morluto/rea/commit/480d68b342f6d8e640d5270e16e663f4f9cbb0cd))
* **website:** share reference URL validation ([#16102](https://github.com/morluto/rea/issues/16102)) ([d95e64f](https://github.com/morluto/rea/commit/d95e64f01d02ef14669ec9012e81b4deaa004086))
* **website:** share reproducible ZIP member metadata ([#16059](https://github.com/morluto/rea/issues/16059)) ([2aeb51a](https://github.com/morluto/rea/commit/2aeb51a5f9b0d053aecbadeb8a3b7c15f6d6fa64))
* **website:** share SVG translation label selection ([#17369](https://github.com/morluto/rea/issues/17369)) ([e50f098](https://github.com/morluto/rea/commit/e50f098e04c6e64ba86e07f958091bf81696119a))
* **workflow:** reuse composed observation typing ([#17039](https://github.com/morluto/rea/issues/17039)) ([6f8b1d3](https://github.com/morluto/rea/commit/6f8b1d35484e8a1dc39ca32ee2b57e815d2de21d))
* **workflow:** share profile revision selection ([#17359](https://github.com/morluto/rea/issues/17359)) ([72d0ebd](https://github.com/morluto/rea/commit/72d0ebdebac26305f49465f496d5226ac18f61bb))
* **wxapkg:** retain one produced record per package member ([#15887](https://github.com/morluto/rea/issues/15887)) ([b9dd76c](https://github.com/morluto/rea/commit/b9dd76c687c4d34cb85017df8bbbc4680be43824))
* **xar:** reuse the signature recognizer ([#17011](https://github.com/morluto/rea/issues/17011)) ([b17cd21](https://github.com/morluto/rea/commit/b17cd21c01e4376356f5a199fceb131ff5acbb79))
* **xml:** collect outermost ranges in source order ([#16235](https://github.com/morluto/rea/issues/16235)) ([e26fa4b](https://github.com/morluto/rea/commit/e26fa4bedb5116b054d617139af9c2b4a7dc23c5))
* **xml:** let a caller admit declared ISO-8859-1 XML text ([70fc6b7](https://github.com/morluto/rea/commit/70fc6b745b7fd8cbf648b458458592d147cdb22f))
* **zip:** reuse the textual view format predicate ([#15952](https://github.com/morluto/rea/issues/15952)) ([6932f97](https://github.com/morluto/rea/commit/6932f97bf466ce2da8ab652f7c5ad4a3cfa8aa6a))
* **zip:** share local record projection ([#15716](https://github.com/morluto/rea/issues/15716)) ([1010b14](https://github.com/morluto/rea/commit/1010b14e8e503e266633cb012773376b59459f3c))
* **zip:** share package header reader construction ([#17186](https://github.com/morluto/rea/issues/17186)) ([d7487ce](https://github.com/morluto/rea/commit/d7487ce38870ba74ba4a053677f2949542d0b2c5))
* **zip:** share the entry name UTF-8 decoder ([#17358](https://github.com/morluto/rea/issues/17358)) ([5da1d35](https://github.com/morluto/rea/commit/5da1d3540a121576520b652bf0c2d8d8be44d4e9))
* **zip:** share Zip64 end record probe offsets ([#17084](https://github.com/morluto/rea/issues/17084)) ([6ea57e5](https://github.com/morluto/rea/commit/6ea57e503cfcfd8ed827d13d2e09769862daabe7))
* **zstandard:** reuse frame walk result facts ([#16999](https://github.com/morluto/rea/issues/16999)) ([26f1f5a](https://github.com/morluto/rea/commit/26f1f5a401e44fd785f51343dbe380f871e8c868))
* **zstandard:** share node decoder options ([#15680](https://github.com/morluto/rea/issues/15680)) ([8c63052](https://github.com/morluto/rea/commit/8c630520bdc89799c371bfc8ca9112f010f2783a))
* **zstd:** share frame read request construction ([#16912](https://github.com/morluto/rea/issues/16912)) ([54ea50a](https://github.com/morluto/rea/commit/54ea50acd3a67193d1899d476a88572eba444f7d))
* **zstd:** share prepared frame finalization ([#15600](https://github.com/morluto/rea/issues/15600)) ([135356a](https://github.com/morluto/rea/commit/135356a75090e75121243bbefb178e744143f8f2))


### Documentation

* **agents:** limit the understandable-text rule to what people read ([6173742](https://github.com/morluto/rea/commit/617374203af1c75dd51917a76290962dc3cff31e))
* **artifacts:** document Kubernetes audit log inventory ([#15187](https://github.com/morluto/rea/issues/15187)) ([11c8de1](https://github.com/morluto/rea/commit/11c8de1bc1c2ab922b190117e20ee48e90671db3))
* **artifacts:** explain Kubernetes audit log inventory ([11c8de1](https://github.com/morluto/rea/commit/11c8de1bc1c2ab922b190117e20ee48e90671db3))
* **captures:** describe protobuf page budget ([#15280](https://github.com/morluto/rea/issues/15280)) ([4b8019e](https://github.com/morluto/rea/commit/4b8019ec4c50772b5f5db32337d2dcc3484ef941))
* **captures:** describe qlog page budget ([#15290](https://github.com/morluto/rea/issues/15290)) ([326b3d6](https://github.com/morluto/rea/commit/326b3d664388f05e0831f22830a12526b937a41f))
* **clients:** state client tool-count limits and how to narrow REA's catalog ([#15446](https://github.com/morluto/rea/issues/15446)) ([1a85e2f](https://github.com/morluto/rea/commit/1a85e2f4f5d61c68a93fa696fda2bc8ad1d147a2))
* **cli:** list endpoint comparison among evidence-bundle commands ([#15274](https://github.com/morluto/rea/issues/15274)) ([86d1504](https://github.com/morluto/rea/commit/86d15047a99d75a99512393fec6e8d03adecaab6))
* **cline:** explain heap exhaustion and how to raise each heap ([#15394](https://github.com/morluto/rea/issues/15394)) ([3394771](https://github.com/morluto/rea/commit/33947717457bb1e07a63cd31e899beb493c71542))
* **contributing:** explain which Node.js Git hooks use ([#15448](https://github.com/morluto/rea/issues/15448)) ([1b0612c](https://github.com/morluto/rea/commit/1b0612c73ee22b0fdbd55df9e28c8f53e4a3c96d))
* **contributing:** select each repository's .nvmrc for Husky hooks ([#15451](https://github.com/morluto/rea/issues/15451)) ([6d24049](https://github.com/morluto/rea/commit/6d2404983fbc2d5d9778510cecb49e20bc08d948))
* **development:** add an artifact format guide and contributor skill ([#16506](https://github.com/morluto/rea/issues/16506)) ([cbf9e00](https://github.com/morluto/rea/commit/cbf9e0000be1213b339fbc69f51187cbb2601cb6))
* **firmware:** document inspect_firmware_mmio ([f06019c](https://github.com/morluto/rea/commit/f06019cf097e546bace17320f6c7f3883964dccc))
* **firmware:** list the filters each firmware-mmio collection accepts ([baafd35](https://github.com/morluto/rea/commit/baafd3535d82bb76079661fe31c25a6f31176b08))
* **ghidra:** correct MIPS relocatable lane identifier ([#15260](https://github.com/morluto/rea/issues/15260)) ([70c6848](https://github.com/morluto/rea/commit/70c684894d165801248d72a34a46be4d0823ac45))
* **godot:** describe normalized PCK logical paths ([#15257](https://github.com/morluto/rea/issues/15257)) ([b445a04](https://github.com/morluto/rea/commit/b445a0445f9d86ccaf942d17aebf2f95bae22a64))
* **godot:** include PCK format 1 in supported formats ([#15270](https://github.com/morluto/rea/issues/15270)) ([3772cab](https://github.com/morluto/rea/commit/3772cab2e5cff7a30e097ff270480ecf87a1e2bd))
* **il2cpp:** describe version 108 partial observation ([#15201](https://github.com/morluto/rea/issues/15201)) ([2ab890e](https://github.com/morluto/rea/commit/2ab890e2fc396d5c2a3f0952274805317e3fc5e8))
* **install:** another REA installation's launcher is owned, not foreign ([#15239](https://github.com/morluto/rea/issues/15239)) ([1a63844](https://github.com/morluto/rea/commit/1a638446388d1bafaf83fb9fda817a701d393edd))
* **install:** review a pinned release script before the curl installer ([#14451](https://github.com/morluto/rea/issues/14451)) ([1f233d0](https://github.com/morluto/rea/commit/1f233d091e9129f07fdc8a169c144f82797aafcb))
* keep onboarding text understandable for everyone ([#15253](https://github.com/morluto/rea/issues/15253)) ([9e32fae](https://github.com/morluto/rea/commit/9e32fae01dda0e0aec6d50971172fd3596996739))
* **limits:** correct Rust and SQLite producer input defaults ([#15255](https://github.com/morluto/rea/issues/15255)) ([927aefb](https://github.com/morluto/rea/commit/927aefbca26edadd1b002c44011ebd8e78641b03))
* note symlink EPERM in Windows source test failures ([#7211](https://github.com/morluto/rea/issues/7211)) ([28772e6](https://github.com/morluto/rea/commit/28772e67d245661b4a66ef5a09353eafda483367))
* **pcap:** describe analysis-view page budget ([#15289](https://github.com/morluto/rea/issues/15289)) ([ef85479](https://github.com/morluto/rea/commit/ef854794322470e47a4c72ebcbb44b914c3f080c))
* **readme:** add follow on X button beside Discord ([26ffde2](https://github.com/morluto/rea/commit/26ffde221f24b5c262726bfe9421e67e15f44667))
* **readme:** add follow on X community card ([7537f37](https://github.com/morluto/rea/commit/7537f37c85261bb170a0e69530981100e798f7a6))
* **readme:** add REA logo ([e13607b](https://github.com/morluto/rea/commit/e13607beb48909173661ec821862c9a5dfdf355b))
* **readme:** link the header showcases entry to the website ([#16253](https://github.com/morluto/rea/issues/16253)) ([47efad6](https://github.com/morluto/rea/commit/47efad6c1716f854fadb952a9cc4ece03311206d))
* **readme:** replace the header link row with a website button ([#16250](https://github.com/morluto/rea/issues/16250)) ([7cd7f5b](https://github.com/morluto/rea/commit/7cd7f5bc85c0fc2c78d27d45ccf576a51e1e84ab))
* **readme:** trim header badges and lead with quick start and showcases ([1279e52](https://github.com/morluto/rea/commit/1279e52ef9d0954909724692967a418cbbc0fdd1))
* rebuild the README around the website and real showcase images ([#16929](https://github.com/morluto/rea/issues/16929)) ([7bdf9d4](https://github.com/morluto/rea/commit/7bdf9d47dd683080ecf45b9d5763ebd0894d31d5))
* **settings:** describe the operation filter refusal ([37f2426](https://github.com/morluto/rea/commit/37f2426123e51fcc47396c2da04bdc5e1304734a))
* **setup:** correct removed npx cache repair guidance ([#15254](https://github.com/morluto/rea/issues/15254)) ([a4d89b9](https://github.com/morluto/rea/commit/a4d89b9eb10212c17ed51c65b433538d281c4dd7))
* **setup:** explain one-off CLI use without MCP registration ([#14973](https://github.com/morluto/rea/issues/14973)) ([5e51d46](https://github.com/morluto/rea/commit/5e51d46a31ae3b6612ca4570c5737b6977168a32))
* show the star history chart under the contributors ([#16931](https://github.com/morluto/rea/issues/16931)) ([2576839](https://github.com/morluto/rea/commit/2576839f0d54cf90d15b73d708a2e6c320ba2494))
* **skill:** replace the staged workflow with the rules it encodes ([#10374](https://github.com/morluto/rea/issues/10374)) ([296410b](https://github.com/morluto/rea/commit/296410b97761729dd0b76bb451ee43596287f5d9))
* **skills:** add a bug fix skill and update tool design and test audit skills ([#15400](https://github.com/morluto/rea/issues/15400)) ([1fd22f9](https://github.com/morluto/rea/commit/1fd22f9783c4fa23dffbd1ff59dff7f060242c52))
* **targets:** include universal Mach-O in Go and Rust support ([#15271](https://github.com/morluto/rea/issues/15271)) ([33997f8](https://github.com/morluto/rea/commit/33997f81c2e365e5c9fe87d3d7bad83b4ecd7e1e))
* **targets:** include Unix ar extraction in supported targets ([#15288](https://github.com/morluto/rea/issues/15288)) ([46367e5](https://github.com/morluto/rea/commit/46367e5bef348a44e301bf49c18ee9b08984f530))
* **tool-design:** require advertised prerequisites, served-schema parity and producer-owned recovery ([#15344](https://github.com/morluto/rea/issues/15344)) ([4bd5f2e](https://github.com/morluto/rea/commit/4bd5f2eaef0b58be9fac932a5c4bac2d09fe227b))
* **website:** clarify how to update REA and update the header X link ([1a16d89](https://github.com/morluto/rea/commit/1a16d89dfc06f04e1d1699fe2ce12f8ff421e05a))


### Tests

* **adb:** link stub executables to one launched dispatcher ([#15698](https://github.com/morluto/rea/issues/15698)) ([6bcec12](https://github.com/morluto/rea/commit/6bcec126c7aa820ec2c3d813f040323d65fb4356))
* **adb:** share display density expectations ([#17497](https://github.com/morluto/rea/issues/17497)) ([4b2d4f5](https://github.com/morluto/rea/commit/4b2d4f537e514c07e5fbb24e783e49221d492f08))
* **adb:** share package user ID issue fixtures ([#17091](https://github.com/morluto/rea/issues/17091)) ([8569811](https://github.com/morluto/rea/commit/856981118c11fcf5d6eb17a949468d6da0be4f20))
* **admission:** pin process-capture host, Mach-O target and timer-ceiling admission ([#15397](https://github.com/morluto/rea/issues/15397)) ([3df3253](https://github.com/morluto/rea/commit/3df325342860a429b461b5a33e8cafbc4dda18a7))
* **analysis-view:** reuse graph binding for source fixtures ([#16338](https://github.com/morluto/rea/issues/16338)) ([1b3e3ee](https://github.com/morluto/rea/commit/1b3e3ee83ed0b9feb35d08c194caffa9d9d42dc3))
* **analysis-view:** share Go build info fixtures ([#16487](https://github.com/morluto/rea/issues/16487)) ([c9fdde5](https://github.com/morluto/rea/commit/c9fdde5b4ad0940e9843a688b9827d6356f237b8))
* **analysis-view:** share JavaScript fact parent fixtures ([#17250](https://github.com/morluto/rea/issues/17250)) ([263cca5](https://github.com/morluto/rea/commit/263cca55d75e7ee93d79e3f3b2ce37b9ee92558d))
* **analysis-view:** share managed method request fixtures ([#16460](https://github.com/morluto/rea/issues/16460)) ([3d46797](https://github.com/morluto/rea/commit/3d46797864c5c2ec6578fbea022fed0d03adb996))
* **analysis-view:** share module reference page fixtures ([#16227](https://github.com/morluto/rea/issues/16227)) ([48eaf6c](https://github.com/morluto/rea/commit/48eaf6ceb71c44bd56534ba8583505634301c081))
* **analysis-view:** share procedure reference page fixtures ([#16480](https://github.com/morluto/rea/issues/16480)) ([ae83a42](https://github.com/morluto/rea/commit/ae83a42131d1c7c892af6f830e1dd61cd131325a))
* **analysis-view:** share route request fixtures ([#16462](https://github.com/morluto/rea/issues/16462)) ([32d77ca](https://github.com/morluto/rea/commit/32d77cad74e78de04e89e2a04300cb7e559f090c))
* **analysis:** share GET descriptor fixtures ([#16423](https://github.com/morluto/rea/issues/16423)) ([090e97c](https://github.com/morluto/rea/commit/090e97c90b83d523a770aae38c05d8cee3c0f557))
* **analysis:** share item view request fixtures ([#17441](https://github.com/morluto/rea/issues/17441)) ([2353712](https://github.com/morluto/rea/commit/235371230c2f66de94ee5a34aab73f96e1d81133))
* **analysis:** share native observation page requests ([#17500](https://github.com/morluto/rea/issues/17500)) ([8ba0d47](https://github.com/morluto/rea/commit/8ba0d4725978b66543b0f81b6345fa20e635d50f))
* **analysis:** share native view page requests ([#17393](https://github.com/morluto/rea/issues/17393)) ([72ada83](https://github.com/morluto/rea/commit/72ada8345b6fbc70bb9aaa811c058ba8fd7d9a2e))
* **analysis:** share pseudocode page requests ([#17326](https://github.com/morluto/rea/issues/17326)) ([73c1127](https://github.com/morluto/rea/commit/73c1127c043418858946b0a790417206253da925))
* **analysis:** share recorded GET URL projection fixtures ([#16390](https://github.com/morluto/rea/issues/16390)) ([048b396](https://github.com/morluto/rea/commit/048b39674507f7f2e7e95f1b70b38a68f04903ae))
* **android:** share AVB footer test geometry ([#17117](https://github.com/morluto/rea/issues/17117)) ([7441269](https://github.com/morluto/rea/commit/7441269cec572ec63fdcd6050759f58c35c9a98d))
* **android:** share package report fixtures ([#15785](https://github.com/morluto/rea/issues/15785)) ([4bee4d1](https://github.com/morluto/rea/commit/4bee4d199ccfda9159cf102cf32b1626607dfe50))
* **android:** share ProGuard method reference fixtures ([#17178](https://github.com/morluto/rea/issues/17178)) ([085169a](https://github.com/morluto/rea/commit/085169a60114aac0f899097ac8c0c035da04e24f))
* **api-contract:** report only the invalid field when format is omitted ([37000bb](https://github.com/morluto/rea/commit/37000bb7376f44f42d09bf95819c23ede79a8e30))
* **api-contract:** share retained view fixture calls ([#16335](https://github.com/morluto/rea/issues/16335)) ([aef3fb7](https://github.com/morluto/rea/commit/aef3fb790dd5c9a718204c736caed5a919261e48))
* **apktool:** share decoded string assertions ([#16003](https://github.com/morluto/rea/issues/16003)) ([1018ea6](https://github.com/morluto/rea/commit/1018ea65f4efa2c3d52ba350ea96229a1169aba7))
* **apktool:** share string table reader fixture setup ([#17302](https://github.com/morluto/rea/issues/17302)) ([ee0f62d](https://github.com/morluto/rea/commit/ee0f62d13b42696260532356198f369d3ecb739a))
* **apple:** share aggregate decode coverage assertions ([#17007](https://github.com/morluto/rea/issues/17007)) ([923b89c](https://github.com/morluto/rea/commit/923b89c0920d94d96d70f065f3375213d19106b3))
* **apple:** share archive CLI projection fixtures ([#16304](https://github.com/morluto/rea/issues/16304)) ([77235a7](https://github.com/morluto/rea/commit/77235a7fd365e66828bc5c70f0b620d7f279e98e))
* **apple:** share asset catalog fixture inputs ([#17102](https://github.com/morluto/rea/issues/17102)) ([bc6f999](https://github.com/morluto/rea/commit/bc6f999b8b3152f1df95ad16cdb514b06aa110c7))
* **apple:** share asset catalog page fixtures ([#16019](https://github.com/morluto/rea/issues/16019)) ([185b1b1](https://github.com/morluto/rea/commit/185b1b12cd38a3af59a70bfffedcf7de945ad95a))
* **apple:** share asset catalog reference fixtures ([#16097](https://github.com/morluto/rea/issues/16097)) ([5d69bad](https://github.com/morluto/rea/commit/5d69bad664beb3dac70dda9c81e0975be8b2a5a7))
* **apple:** share crash report diagnostic fixtures ([#16643](https://github.com/morluto/rea/issues/16643)) ([f1a4d80](https://github.com/morluto/rea/commit/f1a4d80a6e66910980a9a9fadb79e00570dcfb02))
* **apple:** share Interface Builder bundle fixture requests ([#16802](https://github.com/morluto/rea/issues/16802)) ([0e70592](https://github.com/morluto/rea/commit/0e70592b3312b5c06e2286b3417e3b429ff654a7))
* **apple:** share Interface Builder document setup ([#15990](https://github.com/morluto/rea/issues/15990)) ([43f5417](https://github.com/morluto/rea/commit/43f5417cc2e990ae4cc229adefe4ee7bbedcffa4))
* **apple:** share inventory projection fixture setup ([#16393](https://github.com/morluto/rea/issues/16393)) ([902892d](https://github.com/morluto/rea/commit/902892d45c07f24ccf4962a3a0d46a84b59c7a4a))
* **apple:** share keyed archive integer fixture layout ([#17291](https://github.com/morluto/rea/issues/17291)) ([b1dc661](https://github.com/morluto/rea/commit/b1dc661a761cf577df597c1afe1770c9c0b78444))
* **apple:** share keyed archive scalar parity fixtures ([#16190](https://github.com/morluto/rea/issues/16190)) ([dc6bf4a](https://github.com/morluto/rea/commit/dc6bf4a30651bf1e26c7c0fe06b775c8459eb3f2))
* **apple:** share keyed nib fixture envelopes ([#17122](https://github.com/morluto/rea/issues/17122)) ([ba02e58](https://github.com/morluto/rea/commit/ba02e58f0f99be9ef20e99760e4547ec873eddef))
* **apple:** share single-object Nib archive fixtures ([#16685](https://github.com/morluto/rea/issues/16685)) ([5fbe7ca](https://github.com/morluto/rea/commit/5fbe7ca210efd4f3dbbf283aeddb26e5ba7d6343))
* **apple:** share unnamed protocol conformance expectations ([#17492](https://github.com/morluto/rea/issues/17492)) ([9e1fbda](https://github.com/morluto/rea/commit/9e1fbdabc767849c5432d6e96877c9450f57254a))
* **application/desktop/browser/process:** assert the specific refusal behind each bare toThrow ([#15524](https://github.com/morluto/rea/issues/15524)) ([08db651](https://github.com/morluto/rea/commit/08db65115fe97f20056b67caa27c96206b0f7a3f))
* **application:** reuse inspection input refusals ([#15724](https://github.com/morluto/rea/issues/15724)) ([106dbf8](https://github.com/morluto/rea/commit/106dbf8e72eda293f437c5621afb14ab7a16cc4f))
* **application:** share self-import Evidence expectations ([#17253](https://github.com/morluto/rea/issues/17253)) ([8e2c638](https://github.com/morluto/rea/commit/8e2c638f39526c52b153628cc85ea25b0d59dea1))
* **apt:** share stable source identity fixtures ([#15822](https://github.com/morluto/rea/issues/15822)) ([0b5d4f0](https://github.com/morluto/rea/commit/0b5d4f0b1c14d29fef8384191c8498ab021679ad))
* **archive:** share resolved ar name expectations ([#17294](https://github.com/morluto/rea/issues/17294)) ([63ae3f0](https://github.com/morluto/rea/commit/63ae3f05b6726ed082b61f868cdfeddb5f3be3a1))
* **archive:** share UnityFS LZMA member assertions ([#17301](https://github.com/morluto/rea/issues/17301)) ([a564b3d](https://github.com/morluto/rea/commit/a564b3d4cdb4dfccd0755803be26e1b8c70ebf84))
* **ar:** share regular archive fixture construction ([#16138](https://github.com/morluto/rea/issues/16138)) ([c4ec9e4](https://github.com/morluto/rea/commit/c4ec9e48280e08a013fa61f493effea157a388ab))
* **artifacts:** assert exact refusal reasons, limits and cleanup reports ([#15379](https://github.com/morluto/rea/issues/15379)) ([db9a030](https://github.com/morluto/rea/commit/db9a0300208ff52cbb981a0213ff3b60fb1cd6c8))
* **artifacts:** expect resource_constraint for the ZIP zstd window ceiling ([#15696](https://github.com/morluto/rea/issues/15696)) ([51b91c8](https://github.com/morluto/rea/commit/51b91c873d392f288aa4f98d2db4f19628c2a8bb))
* **artifact:** share path change expectations ([#17375](https://github.com/morluto/rea/issues/17375)) ([fa73cf6](https://github.com/morluto/rea/commit/fa73cf63f50520f817e955785e75d0562766c352))
* **artifacts:** reuse Apple application inventory fixtures ([#16569](https://github.com/morluto/rea/issues/16569)) ([8e7fa41](https://github.com/morluto/rea/commit/8e7fa410ded7dce336a67ff66895ff331fb30680))
* **artifacts:** reuse occurrence inventory evidence ([#16108](https://github.com/morluto/rea/issues/16108)) ([4186af1](https://github.com/morluto/rea/commit/4186af1a5e5dadd1c00f790fcbc2a13af82333e0))
* **artifacts:** reuse the ESP flash MCP inventory reader ([#16753](https://github.com/morluto/rea/issues/16753)) ([b7104be](https://github.com/morluto/rea/commit/b7104bec93ccf83c60c5fa311fa8c85f29aa1a49))
* **artifacts:** reuse the recognition fixture helper ([#17003](https://github.com/morluto/rea/issues/17003)) ([a8636b5](https://github.com/morluto/rea/commit/a8636b5c0aa700226123ce9a04b04dd3d2bb5e55))
* **artifacts:** share asset entry region assertions ([#16969](https://github.com/morluto/rea/issues/16969)) ([b0bb67a](https://github.com/morluto/rea/commit/b0bb67a93f78c610b172d9e05c621a6f59ef215d))
* **artifacts:** share classification expectations ([#16681](https://github.com/morluto/rea/issues/16681)) ([2b0e7f7](https://github.com/morluto/rea/commit/2b0e7f764ef8ba19455368e450031d0d2258039b))
* **artifacts:** share comparison change matchers ([#16722](https://github.com/morluto/rea/issues/16722)) ([b44301c](https://github.com/morluto/rea/commit/b44301c323f308d55339eac9f2b2f94c0081b829))
* **artifacts:** share empty module source map fixtures ([#17462](https://github.com/morluto/rea/issues/17462)) ([95652e6](https://github.com/morluto/rea/commit/95652e67a7eed8e0a8c9c02947f8962a8a9b6cae))
* **artifacts:** share extraction bundle fixture ([#16540](https://github.com/morluto/rea/issues/16540)) ([0ce0bcf](https://github.com/morluto/rea/commit/0ce0bcf0faad60ac67553ce4ab994a1b4f463ac6))
* **artifacts:** share inventory Evidence fixture ([#17234](https://github.com/morluto/rea/issues/17234)) ([c12cf68](https://github.com/morluto/rea/commit/c12cf688b5f9485245875ebea781b2d6dfc68253))
* **artifacts:** share member comparison fixture logic ([#16977](https://github.com/morluto/rea/issues/16977)) ([0a6558d](https://github.com/morluto/rea/commit/0a6558d580d7f49ac91dc1bac247b0944c3d6939))
* **artifacts:** share PackageInfo XAR fixture setup ([#15808](https://github.com/morluto/rea/issues/15808)) ([68d26d5](https://github.com/morluto/rea/commit/68d26d5f4f7b054f61af67078835bdb4efa9b857))
* **artifacts:** share pre-admission cancellation checks ([#15817](https://github.com/morluto/rea/issues/15817)) ([3fdef14](https://github.com/morluto/rea/commit/3fdef14c431178ec1f22c0059b0463931db1f759))
* **artifacts:** share prefix recognition fixtures ([#16453](https://github.com/morluto/rea/issues/16453)) ([35230f2](https://github.com/morluto/rea/commit/35230f25871af88b557cd7079a591b1556205dba))
* **artifacts:** share Python 3.10 archive fixtures ([#17425](https://github.com/morluto/rea/issues/17425)) ([9639445](https://github.com/morluto/rea/commit/96394458e73e74dc78cd48cc3566d6eb40e12730))
* **artifacts:** share reader contents fixture ([#15466](https://github.com/morluto/rea/issues/15466)) ([48f7362](https://github.com/morluto/rea/commit/48f7362628cf0c1c46b330add538b030a87172ac))
* **artifacts:** share recognized format assertions ([#16625](https://github.com/morluto/rea/issues/16625)) ([fd66386](https://github.com/morluto/rea/commit/fd6638617fbfa16877547ad022ed8949a99d6733))
* **artifacts:** share selected failure projection setup ([#17265](https://github.com/morluto/rea/issues/17265)) ([cc62d52](https://github.com/morluto/rea/commit/cc62d524a8b69f0067608ea220f7918afe38e25c))
* **artifacts:** share UnityFS decoder cancellation setup ([#15812](https://github.com/morluto/rea/issues/15812)) ([da6199e](https://github.com/morluto/rea/commit/da6199ed903506961441e44acefd5612ec36ea71))
* **artifacts:** share unknown availability expectations ([#16856](https://github.com/morluto/rea/issues/16856)) ([2816928](https://github.com/morluto/rea/commit/2816928e9d733240d6bba8037df6fd479bb9fe64))
* **asar:** cover unreadable packed members in coverage ([ba5b0ae](https://github.com/morluto/rea/commit/ba5b0ae225c680a3d2127f9ce302296b5593ab1f))
* **asar:** verify cleanup on the original file handle ([#15155](https://github.com/morluto/rea/issues/15155)) ([4ccc685](https://github.com/morluto/rea/commit/4ccc685dd5ed028bc625fdd8760539ce5a492d8d))
* assert exact refusal, path and classification facts in six audit sites ([#15406](https://github.com/morluto/rea/issues/15406)) ([aa09b21](https://github.com/morluto/rea/commit/aa09b21a6e6380ec5209be7eef1692026ee9dc01))
* assert exact refusal, path and classification facts in six low-priority audit sites ([aa09b21](https://github.com/morluto/rea/commit/aa09b21a6e6380ec5209be7eef1692026ee9dc01))
* assert structured refusal facts where the error carries them ([#15573](https://github.com/morluto/rea/issues/15573)) ([86d2585](https://github.com/morluto/rea/commit/86d2585f68557f9156cab8dbc80f627d5e8234fa))
* assert the CLI-only option and DOL detection cases that checked nothing ([#15570](https://github.com/morluto/rea/issues/15570)) ([751b97a](https://github.com/morluto/rea/commit/751b97ad125a789b37be407a5974e3a4c040b13e))
* assert the refusal each Ghidra verifier and process check expects ([#15523](https://github.com/morluto/rea/issues/15523)) ([23d743f](https://github.com/morluto/rea/commit/23d743f945c75823739ce92c67236de123dd25fd))
* assert the refusal each MCP, boundary and verifier check expects ([#15531](https://github.com/morluto/rea/issues/15531)) ([fb5b6d4](https://github.com/morluto/rea/commit/fb5b6d4abb7591d50b5fd13214047c86a6367624))
* **baml:** reuse fixture integer encoders ([#17219](https://github.com/morluto/rea/issues/17219)) ([1348737](https://github.com/morluto/rea/commit/134873789e1bd68ad4d5264af89b283a96e0fa16))
* **beam:** reuse the CLI Evidence reader ([#15171](https://github.com/morluto/rea/issues/15171)) ([9732225](https://github.com/morluto/rea/commit/97322254dd95fee5dbfb72c2cf65de61ee2e282c))
* **binary-layout:** reuse shared report fixture ([#15516](https://github.com/morluto/rea/issues/15516)) ([7f54880](https://github.com/morluto/rea/commit/7f548808cbd17355cfe9256e5b550c279e23ab10))
* **binary:** share ARM64 host fixtures ([#17065](https://github.com/morluto/rea/issues/17065)) ([9a72145](https://github.com/morluto/rea/commit/9a7214567453cf27674ef3d37fcc88f9773c5abb))
* **binary:** share available capability fixtures ([#17160](https://github.com/morluto/rea/issues/17160)) ([5a1bd06](https://github.com/morluto/rea/commit/5a1bd067c84fe2772034679a29205cbb0ab23fae))
* **browser:** ask for one comparison pair when neither is supplied ([7ff5e7f](https://github.com/morluto/rea/commit/7ff5e7fa71dad203c9af210993568f952884f7b9))
* **browser:** call the scenario comparison helper directly ([#16042](https://github.com/morluto/rea/issues/16042)) ([7333b8c](https://github.com/morluto/rea/commit/7333b8c594148cbc06e009d999c665466e3152c9))
* **browser:** reuse scenario capture pair comparison ([#16041](https://github.com/morluto/rea/issues/16041)) ([8654557](https://github.com/morluto/rea/commit/865455717170f5c6a84ce3b2805f882552eb48e4))
* **browser:** share complete capture fixture ([#15755](https://github.com/morluto/rea/issues/15755)) ([8872e4b](https://github.com/morluto/rea/commit/8872e4bb921391240fb0fb6ba856e1ae2f580fc3))
* **bun:** expect resource_constraint for the Bun module-count admission ([#15686](https://github.com/morluto/rea/issues/15686)) ([761dd47](https://github.com/morluto/rea/commit/761dd472b1373802ce855b3a6db45876adb408f4))
* **bun:** share graph failure expectations ([#17281](https://github.com/morluto/rea/issues/17281)) ([41b583c](https://github.com/morluto/rea/commit/41b583caa3ecbc364ef025aee74922ffeba2507c))
* **callpath:** share unknown relationship coverage fixtures ([#17145](https://github.com/morluto/rea/issues/17145)) ([7b3bcb5](https://github.com/morluto/rea/commit/7b3bcb5b4b362e9d9167bfac384e4ee3c7a437ac))
* **capabilities:** reuse open executable status fixture ([#16025](https://github.com/morluto/rea/issues/16025)) ([7c53f21](https://github.com/morluto/rea/commit/7c53f21da2782ac1885ecc1b613ff4e818ea0f33))
* **catalog:** share generated catalog fixtures ([#15894](https://github.com/morluto/rea/issues/15894)) ([206ba46](https://github.com/morluto/rea/commit/206ba46e7d9f4787ae72c536b8a95446c94f239a))
* **ci:** reuse package lane fixture expectations ([#16027](https://github.com/morluto/rea/issues/16027)) ([21fde2f](https://github.com/morluto/rea/commit/21fde2fbfcfa75558dccec9f58241c24f108b1e6))
* **ci:** select npm for the static context fixture ([#16524](https://github.com/morluto/rea/issues/16524)) ([149378b](https://github.com/morluto/rea/commit/149378bddb71c16b45f60e556ab393205f773e0d))
* **ci:** share Apple verification scope fixtures ([#17156](https://github.com/morluto/rea/issues/17156)) ([83e1fd0](https://github.com/morluto/rea/commit/83e1fd030387d4f2e137afb49c488e5a8f9842f0))
* **ci:** share batch manifest fixture reads ([#17507](https://github.com/morluto/rea/issues/17507)) ([a1c3512](https://github.com/morluto/rea/commit/a1c3512866e57c69fed66ac2748c500c4868f10d))
* **ci:** share completed-job fixture pages ([#16700](https://github.com/morluto/rea/issues/16700)) ([94d95ca](https://github.com/morluto/rea/commit/94d95ca520be0da7d29a6a527e775740abe6ff43))
* **ci:** share docs and code scope expectations ([#16853](https://github.com/morluto/rea/issues/16853)) ([d086ce5](https://github.com/morluto/rea/commit/d086ce5d415de49a780ce8cade5269339bed9ff5))
* **ci:** share empty history selection expectation ([#16636](https://github.com/morluto/rea/issues/16636)) ([64cbcb7](https://github.com/morluto/rea/commit/64cbcb7662e428df6d3525e078a39300a839b074))
* **ci:** share full test-plan expectations ([#17184](https://github.com/morluto/rea/issues/17184)) ([9484a25](https://github.com/morluto/rea/commit/9484a258f6ddb3d577921b2805bb62af442a0b95))
* **ci:** share missing timing history assertions ([#16359](https://github.com/morluto/rea/issues/16359)) ([a095642](https://github.com/morluto/rea/commit/a095642e2c7c6b6a62d9d101e769d7dbe8c5c4ed))
* **ci:** share npm cache retention fixture setup ([#17245](https://github.com/morluto/rea/issues/17245)) ([ded29a9](https://github.com/morluto/rea/commit/ded29a9f0b3d8cbf37603ac99b269c61be02e71a))
* **ci:** share ordered compiler-cache fixture writes ([#17187](https://github.com/morluto/rea/issues/17187)) ([d7ffa07](https://github.com/morluto/rea/commit/d7ffa07535bdb5e551591a23d5cbc623ad9e593d))
* **ci:** share PR health fixture inputs ([#16292](https://github.com/morluto/rea/issues/16292)) ([5532889](https://github.com/morluto/rea/commit/553288963f12112edcba13292517f2196bf15e49))
* **ci:** share repository reads in required-lane fixtures ([#16707](https://github.com/morluto/rea/issues/16707)) ([fb131b6](https://github.com/morluto/rea/commit/fb131b6cc9787913e9328276f39cc048183ebb2e))
* **ci:** share single-head matching fixtures ([#16899](https://github.com/morluto/rea/issues/16899)) ([a60d527](https://github.com/morluto/rea/commit/a60d5278aed8bdacbac9bb24ec5cd4329156ebec))
* **ci:** share static artifact listing fixtures ([#16746](https://github.com/morluto/rea/issues/16746)) ([7e77b39](https://github.com/morluto/rea/commit/7e77b39e0f6054e9922256cb6941f8cd448285ca))
* **ci:** share static task context fixtures ([#16433](https://github.com/morluto/rea/issues/16433)) ([9873058](https://github.com/morluto/rea/commit/9873058a8dd259a88be4aa4bdc8f98cd867c90e7))
* **ci:** share tied file timing fixtures ([#16900](https://github.com/morluto/rea/issues/16900)) ([ba2f462](https://github.com/morluto/rea/commit/ba2f462b5dc79db6f12ea88dbe5369a8c0c71454))
* **ci:** share timing report fixture writes ([#15903](https://github.com/morluto/rea/issues/15903)) ([8df3a46](https://github.com/morluto/rea/commit/8df3a468d5d78a48a7cc0ea8d43f240c5cd3009e))
* **clients:** assert the scoped catalog refusal ([#15791](https://github.com/morluto/rea/issues/15791)) ([d0b4ba6](https://github.com/morluto/rea/commit/d0b4ba608c6a7fbc8a1895c4b131d658d25b2c12))
* **clients:** share JavaScript fixture literal assertions ([#16502](https://github.com/morluto/rea/issues/16502)) ([472db72](https://github.com/morluto/rea/commit/472db72f3ed601eb6887fa0825b913c83790b1b2))
* **clients:** verify native OpenCode integration against OpenCode V2 ([#10178](https://github.com/morluto/rea/issues/10178)) ([104c1c1](https://github.com/morluto/rea/commit/104c1c189e5996a7e46314744d1591e9e43036e7))
* **cli:** reuse captured result output setup ([#16045](https://github.com/morluto/rea/issues/16045)) ([e9447b2](https://github.com/morluto/rea/commit/e9447b2ad82af5f33e5c1379bc21c8164c235637))
* **cli:** reuse filtered output capture streams ([#15897](https://github.com/morluto/rea/issues/15897)) ([dda7527](https://github.com/morluto/rea/commit/dda75275169fc5592ba9f6fe33fa20eb3e968090))
* **cli:** reuse formatting recovery output capture ([#16106](https://github.com/morluto/rea/issues/16106)) ([753cd9d](https://github.com/morluto/rea/commit/753cd9d51b55f1c598a0ea3028ec351c7fb1f392))
* **cli:** reuse the JSON schema command fixture ([#16710](https://github.com/morluto/rea/issues/16710)) ([ab4b20a](https://github.com/morluto/rea/commit/ab4b20aa9b653d3c59c5ade00bb15f71c4dafc40))
* **cli:** reuse Unicode output capture streams ([#15900](https://github.com/morluto/rea/issues/15900)) ([2ab61af](https://github.com/morluto/rea/commit/2ab61af2a9bd387ca2ffc1bdb3ce2e05e2e92d5b))
* **cli:** select export-web-scripts' capture file in the contract parity check ([#15418](https://github.com/morluto/rea/issues/15418)) ([0b7f222](https://github.com/morluto/rea/commit/0b7f2229b52b02dd34b0f5e84819ef76e352171d))
* **cli:** share accessibility comparison result checks ([#16317](https://github.com/morluto/rea/issues/16317)) ([baaabb3](https://github.com/morluto/rea/commit/baaabb3dfa5c88f0d41cc0208df3afbfd1d55069))
* **cli:** share address and procedure discovery fixtures ([#15871](https://github.com/morluto/rea/issues/15871)) ([48f886b](https://github.com/morluto/rea/commit/48f886bdef398e5b49d31d8fc308c34aed1af636))
* **cli:** share analysis view request fixtures ([#16314](https://github.com/morluto/rea/issues/16314)) ([b013a2f](https://github.com/morluto/rea/commit/b013a2ff288d75b8fe41ef28cfb50d8fdb997086))
* **cli:** share artifact extraction checks ([#17230](https://github.com/morluto/rea/issues/17230)) ([c259691](https://github.com/morluto/rea/commit/c259691c0cf12048dc8e18886a21027b57ef0961))
* **cli:** share artifact inspection response parsing ([#16176](https://github.com/morluto/rea/issues/16176)) ([7214570](https://github.com/morluto/rea/commit/72145706eac9154a8433f25fb0459ce29a40d4bc))
* **cli:** share byte entropy discovery fixtures ([#16640](https://github.com/morluto/rea/issues/16640)) ([7815ed6](https://github.com/morluto/rea/commit/7815ed620c228e6b5882bff16a670437aa4bece4))
* **cli:** share command projection context fixtures ([#16408](https://github.com/morluto/rea/issues/16408)) ([dda05bf](https://github.com/morluto/rea/commit/dda05bfa5da935208d51f3066e3f06c7117fa5d8))
* **cli:** share complete model inspection arguments ([#16547](https://github.com/morluto/rea/issues/16547)) ([a7e38b2](https://github.com/morluto/rea/commit/a7e38b20b5f182755d6fd23834e28a204b434628))
* **cli:** share default parser export comparison fixtures ([#16550](https://github.com/morluto/rea/issues/16550)) ([6aa3ae4](https://github.com/morluto/rea/commit/6aa3ae45b15372191d47c52b725abf24a4cb470d))
* **cli:** share delimited selection fixture arguments ([#16639](https://github.com/morluto/rea/issues/16639)) ([235bd94](https://github.com/morluto/rea/commit/235bd94871c739316e863bdc86e5791b4105ac68))
* **cli:** share dylib resolution JSON requests ([#17056](https://github.com/morluto/rea/issues/17056)) ([d8b506a](https://github.com/morluto/rea/commit/d8b506a49e37ca69df62e521e4f5125bdf443e4d))
* **cli:** share expected require resolution edges ([#16298](https://github.com/morluto/rea/issues/16298)) ([2ecbb73](https://github.com/morluto/rea/commit/2ecbb734c8ea487bdcc484ed4281708d57b2dea1))
* **cli:** share failure-output fixture setup ([#16344](https://github.com/morluto/rea/issues/16344)) ([085ffaf](https://github.com/morluto/rea/commit/085ffaf5f388f48b7cbb0c562ce2c0b10896d51a))
* **cli:** share failure-output metadata fixtures ([#16875](https://github.com/morluto/rea/issues/16875)) ([264db87](https://github.com/morluto/rea/commit/264db8736457a839a7340c2588d7d9020186bfdb))
* **cli:** share filtered JSON Lines decoder ([#17504](https://github.com/morluto/rea/issues/17504)) ([4781b9a](https://github.com/morluto/rea/commit/4781b9ae882fd1649282407e0fad085fca1abee1))
* **cli:** share filtered rows command fixtures ([#16301](https://github.com/morluto/rea/issues/16301)) ([753feb5](https://github.com/morluto/rea/commit/753feb550d16f87e823fbae091df95f8d437ae3a))
* **cli:** share fresh providers filter fixtures ([#17020](https://github.com/morluto/rea/issues/17020)) ([a86d043](https://github.com/morluto/rea/commit/a86d043048cae3c0285ecb76e0bf44a36dfd62bb))
* **cli:** share Go binary inspection fixtures ([#16536](https://github.com/morluto/rea/issues/16536)) ([c15d9f2](https://github.com/morluto/rea/commit/c15d9f2905a82f9eda003a5ffacce5a8b14bed87))
* **cli:** share instructions completion fixtures ([#16330](https://github.com/morluto/rea/issues/16330)) ([34599ec](https://github.com/morluto/rea/commit/34599ec5ff58ece3a9fa38c5d050f1e4fbfb0320))
* **cli:** share JSON input read-failure expectations ([#17271](https://github.com/morluto/rea/issues/17271)) ([ad0dddc](https://github.com/morluto/rea/commit/ad0dddc87838873565642860a5ac427007d72c52))
* **cli:** share literal Evidence bundle arguments ([#16291](https://github.com/morluto/rea/issues/16291)) ([cf54d0a](https://github.com/morluto/rea/commit/cf54d0af983711776974189e766e813a26ad1b28))
* **cli:** share logged command fixture execution ([#16320](https://github.com/morluto/rea/issues/16320)) ([d3e70b8](https://github.com/morluto/rea/commit/d3e70b88a2c7740cd3f7962cad9141bc61e4770f))
* **cli:** share managed summary arguments ([#16442](https://github.com/morluto/rea/issues/16442)) ([917646c](https://github.com/morluto/rea/commit/917646c7237721f7ea0ea18985c1e61f6489e617))
* **cli:** share Markdown literal Evidence fixtures ([#15858](https://github.com/morluto/rea/issues/15858)) ([23c4318](https://github.com/morluto/rea/commit/23c43186c8f75e9a4c6a39c9b92b7d4db5d43c0d))
* **cli:** share Maven and Gradle metadata fixtures ([#16532](https://github.com/morluto/rea/issues/16532)) ([471c94c](https://github.com/morluto/rea/commit/471c94c908485b9904522833a75d8eafe5c95602))
* **cli:** share OpenCode teardown fixture options ([#17547](https://github.com/morluto/rea/issues/17547)) ([a0e22a4](https://github.com/morluto/rea/commit/a0e22a4554e923a321e0ae6b4286ca1c5bc9a413))
* **cli:** share output-validation fixture projection ([#16876](https://github.com/morluto/rea/issues/16876)) ([fdd1afa](https://github.com/morluto/rea/commit/fdd1afae54b1c5051a98ad50cf1b5aa0d8b8cf86))
* **cli:** share package relationship matchers ([#17421](https://github.com/morluto/rea/issues/17421)) ([9ae8b62](https://github.com/morluto/rea/commit/9ae8b62d39f8e6f1f76970e5baf25211e16f3cf3))
* **cli:** share probe contract fixtures ([#16278](https://github.com/morluto/rea/issues/16278)) ([4f0f74f](https://github.com/morluto/rea/commit/4f0f74f43bf61e7e23746723929c07bc61bd65a6))
* **cli:** share reference source link expectations ([#16695](https://github.com/morluto/rea/issues/16695)) ([598436f](https://github.com/morluto/rea/commit/598436f0ad477975fe982725667cd27cdcb71be6))
* **cli:** share reference-source import fixture ([#16166](https://github.com/morluto/rea/issues/16166)) ([5951ceb](https://github.com/morluto/rea/commit/5951ceb10587511fe777038800dc78d3ee1925d3))
* **cli:** share retained JavaScript application fixtures ([#16541](https://github.com/morluto/rea/issues/16541)) ([8a808ad](https://github.com/morluto/rea/commit/8a808adc30f528e66446d817c092f6f2c25c1f82))
* **cli:** share stream graph output fixtures ([#16388](https://github.com/morluto/rea/issues/16388)) ([fcf976e](https://github.com/morluto/rea/commit/fcf976e8aa60a6c7531c04a7fe21d121832012b3))
* **cli:** share the objdump cleanup failure fixture ([#17529](https://github.com/morluto/rea/issues/17529)) ([1134d19](https://github.com/morluto/rea/commit/1134d19401eb2183f1af6608bda187f486c456eb))
* **cli:** share timing flag fixture matrix ([#16327](https://github.com/morluto/rea/issues/16327)) ([b635ff7](https://github.com/morluto/rea/commit/b635ff751e53cb661016fe63d4ab32bd684f8c6d))
* **cli:** share Unicode output capture setup ([#16307](https://github.com/morluto/rea/issues/16307)) ([246f63a](https://github.com/morluto/rea/commit/246f63a30469d5723e8b75916f6db48a9143efde))
* **comparison:** share changed-dimension expectations ([#17068](https://github.com/morluto/rea/issues/17068)) ([4d39a2c](https://github.com/morluto/rea/commit/4d39a2cfdda8c3de86169d5a3457efdd8954fc3b))
* **config:** reuse the Codex lifecycle client fixture ([#16038](https://github.com/morluto/rea/issues/16038)) ([4357caa](https://github.com/morluto/rea/commit/4357caa24431f0c2949bab2bc73a4143b65cdb38))
* **config:** share Cursor JSON client fixtures ([#16417](https://github.com/morluto/rea/issues/16417)) ([fdaf644](https://github.com/morluto/rea/commit/fdaf644ed1e181e768fdbab190671c0a1af94a71))
* **config:** share Goose REA extension edit fixtures ([#16373](https://github.com/morluto/rea/issues/16373)) ([8901add](https://github.com/morluto/rea/commit/8901add08a6898e07f6b339c6eddf28fec5a9be0))
* **config:** share stale DeepSeek Harness registration fixtures ([#16411](https://github.com/morluto/rea/issues/16411)) ([a1e101d](https://github.com/morluto/rea/commit/a1e101db1d965b1a37f7553240491212d4393edd))
* **config:** share successful Vibe serialization fixtures ([#16369](https://github.com/morluto/rea/issues/16369)) ([6c31247](https://github.com/morluto/rea/commit/6c31247aa7b2afe6cc74a6eefe41d7fd76b94f55))
* **conformance:** share invalid fixture expectation pairs ([#16650](https://github.com/morluto/rea/issues/16650)) ([38dfd56](https://github.com/morluto/rea/commit/38dfd56d13588cc0d3d77c7de52502ed067ecdc2))
* **contracts:** share advertised branch fixtures ([#16444](https://github.com/morluto/rea/issues/16444)) ([b23a75c](https://github.com/morluto/rea/commit/b23a75cc5f09fa733609811834eea8984890eaf7))
* **contracts:** share advertised schema validator fixtures ([#16303](https://github.com/morluto/rea/issues/16303)) ([ae36c98](https://github.com/morluto/rea/commit/ae36c980ff1e66658b1d74e0e19d2bea45bac71a))
* **contracts:** share closed object schema fixtures ([#17035](https://github.com/morluto/rea/issues/17035)) ([c9f84f0](https://github.com/morluto/rea/commit/c9f84f06c4bc8ee6e47d709fc53523888fe658cd))
* **contracts:** share input issue matchers ([#17347](https://github.com/morluto/rea/issues/17347)) ([613b66b](https://github.com/morluto/rea/commit/613b66ba1c790b279d655c858e226b70f83e6dae))
* **contracts:** share output schema metadata fixtures ([#16016](https://github.com/morluto/rea/issues/16016)) ([e1afb0b](https://github.com/morluto/rea/commit/e1afb0bb15c0cfb67d95de6d7037a66a27c1c844))
* **contracts:** share recursive observation schema fixtures ([#16383](https://github.com/morluto/rea/issues/16383)) ([62c2715](https://github.com/morluto/rea/commit/62c27158c3126de36ae59fff0a028d3ad61c907c))
* **correlation:** share partial inventory setup ([#17225](https://github.com/morluto/rea/issues/17225)) ([f2e64c0](https://github.com/morluto/rea/commit/f2e64c0df7ebf30e1dab381116591a05f54aee9c))
* **coverage:** share verifier-result fixtures ([#16729](https://github.com/morluto/rea/issues/16729)) ([8de9de1](https://github.com/morluto/rea/commit/8de9de1dee557ca4f034c7efcede7532c2235d0e))
* **cyclonedx:** share complete Go report fixtures ([#15976](https://github.com/morluto/rea/issues/15976)) ([adc8321](https://github.com/morluto/rea/commit/adc83212af83df6afba0a937feb9ac75fbb46f5a))
* **cyclonedx:** share Rust report fixture ([#17312](https://github.com/morluto/rea/issues/17312)) ([4cb19d6](https://github.com/morluto/rea/commit/4cb19d6ede364f36371fa30143ab26d0101a1f0e))
* **datetime:** share explicit spelling fixtures ([#15933](https://github.com/morluto/rea/issues/15933)) ([e8cc27f](https://github.com/morluto/rea/commit/e8cc27f1e814b6437ae7851a98c08a3c173b8316))
* **deb:** share data TAR fixture wrapper ([#15830](https://github.com/morluto/rea/issues/15830)) ([1c464a5](https://github.com/morluto/rea/commit/1c464a504f01d43cb1655e6bf3aa497d9166967f))
* **deb:** share data-entry fixture setup ([#17169](https://github.com/morluto/rea/issues/17169)) ([ddb177e](https://github.com/morluto/rea/commit/ddb177ea91d61be0a76407f657cc2fb9d6571d2a))
* **deb:** share global PAX header fixtures ([#16299](https://github.com/morluto/rea/issues/16299)) ([13762a3](https://github.com/morluto/rea/commit/13762a3eb9e8c2b2732069917c61185195372ade))
* **deb:** share package service fixture setup ([#16094](https://github.com/morluto/rea/issues/16094)) ([620ba57](https://github.com/morluto/rea/commit/620ba57b522989572c97e94c21b67ad8fc34d994))
* **deb:** share XZ decoder call tracking ([#15890](https://github.com/morluto/rea/issues/15890)) ([93a81f0](https://github.com/morluto/rea/commit/93a81f06ff590f75150dc8bec74258b853346b32))
* **debuggers:** pin cleanup retry, close admission and retained-owner facts ([#15395](https://github.com/morluto/rea/issues/15395)) ([5364625](https://github.com/morluto/rea/commit/536462559a81af3c9e08f632f40c53d327426941))
* **decompile:** reuse the directory index fixture reader ([#16576](https://github.com/morluto/rea/issues/16576)) ([0ea33dd](https://github.com/morluto/rea/commit/0ea33dde6fa25f975c81055735efba3452a9803c))
* **deno:** share extraction fixture arguments ([#16825](https://github.com/morluto/rea/issues/16825)) ([f413042](https://github.com/morluto/rea/commit/f4130429778f9d32e69c35884db6705a2af003ae))
* **deno:** share Intel trailer fixture records ([#15607](https://github.com/morluto/rea/issues/15607)) ([39ec1f7](https://github.com/morluto/rea/commit/39ec1f7113604e1b0fe22dc72b98f93bc6f40ab2))
* **deno:** share malformed result expectations ([#17181](https://github.com/morluto/rea/issues/17181)) ([47de094](https://github.com/morluto/rea/commit/47de0943626dec74c81e66a9eba38c5221920366))
* **deno:** share present location expectations ([#17264](https://github.com/morluto/rea/issues/17264)) ([2cd58eb](https://github.com/morluto/rea/commit/2cd58ebe7ae5468f92421e3b114f0633e8c68c94))
* **desktop:** reuse archive draft checks ([#16061](https://github.com/morluto/rea/issues/16061)) ([330b111](https://github.com/morluto/rea/commit/330b1115860c0528496abacd2ffeb615dc5c0ab3))
* **desktop:** share archive value expectations ([#17267](https://github.com/morluto/rea/issues/17267)) ([0687fe4](https://github.com/morluto/rea/commit/0687fe439db80e018b6d0d685c1f68f10a2bd0f5))
* **desktop:** share captured home path fixtures ([#16455](https://github.com/morluto/rea/issues/16455)) ([d11c864](https://github.com/morluto/rea/commit/d11c864a273f3d6b9f1995c4d35c2006818a9d4f))
* **desktop:** share command output fixtures ([#17085](https://github.com/morluto/rea/issues/17085)) ([1b0b5a6](https://github.com/morluto/rea/commit/1b0b5a6e8ffc38272750079329fc210293535508))
* **desktop:** share controller argument replies ([#17541](https://github.com/morluto/rea/issues/17541)) ([e941fc8](https://github.com/morluto/rea/commit/e941fc80183c9229b60886dd87a6fc0046217dcc))
* **desktop:** share expected value check fixtures ([#16626](https://github.com/morluto/rea/issues/16626)) ([e27b6cf](https://github.com/morluto/rea/commit/e27b6cf96cca3c3e32cee7d3b22cea56aa7f2a05))
* **desktop:** share expected XML element fixtures ([#16887](https://github.com/morluto/rea/issues/16887)) ([dd2735c](https://github.com/morluto/rea/commit/dd2735c61b8458f8523d77962a6693dfaed9f3db))
* **desktop:** share export deadline test fixtures ([#15862](https://github.com/morluto/rea/issues/15862)) ([eec2009](https://github.com/morluto/rea/commit/eec2009d915bcfc92da96d15a63d396025300716))
* **desktop:** share exported file checks ([#16962](https://github.com/morluto/rea/issues/16962)) ([954e0a0](https://github.com/morluto/rea/commit/954e0a0696855ed3499f113a72f8a656939a92e4))
* **desktop:** share fresh bundle destinations ([#16363](https://github.com/morluto/rea/issues/16363)) ([bec6394](https://github.com/morluto/rea/commit/bec6394874bc8dc7518db88600eea94687d8a576))
* **desktop:** share library ownership query fixtures ([#15839](https://github.com/morluto/rea/issues/15839)) ([a82a42b](https://github.com/morluto/rea/commit/a82a42b3b56e1e997dba094f9564ed4d6a845b43))
* **desktop:** share library path expectations ([#16678](https://github.com/morluto/rea/issues/16678)) ([b85c128](https://github.com/morluto/rea/commit/b85c128f81080570cb1219c3f459943503a56690))
* **desktop:** share package owner fixture replies ([#16586](https://github.com/morluto/rea/issues/16586)) ([275ad75](https://github.com/morluto/rea/commit/275ad756061270e49e25d43fbbd9f930b2a66a8a))
* **desktop:** share reading-list expected value checks ([#16885](https://github.com/morluto/rea/issues/16885)) ([31f9396](https://github.com/morluto/rea/commit/31f93961ba87eec3217a9a5fd0de0608df1883ec))
* **desktop:** share single-line expectation fixtures ([#16914](https://github.com/morluto/rea/issues/16914)) ([ca2da39](https://github.com/morluto/rea/commit/ca2da39a1fd96dce39bcd03f199c7a113a98a781))
* **desktop:** share single-part guest file answer fixtures ([#16704](https://github.com/morluto/rea/issues/16704)) ([0151f94](https://github.com/morluto/rea/commit/0151f94cdafcb2fe0e71409e01ef1ef6885b962d))
* **desktop:** share state role facts setup ([#16149](https://github.com/morluto/rea/issues/16149)) ([ca71ef2](https://github.com/morluto/rea/commit/ca71ef2d5c93af009a0f1938c12570650d2489e5))
* **desktop:** share task draft text guard fixtures ([#15827](https://github.com/morluto/rea/issues/15827)) ([1f9136a](https://github.com/morluto/rea/commit/1f9136a01ec9408fc16d56723c6a44aa2ead44b1))
* **desktop:** share task value check fixtures ([#16696](https://github.com/morluto/rea/issues/16696)) ([6308d10](https://github.com/morluto/rea/commit/6308d10597764b7c2512ad6441b35551989924cc))
* **desktop:** share the Notes desktop entry fixture path ([#16582](https://github.com/morluto/rea/issues/16582)) ([6a2fe9a](https://github.com/morluto/rea/commit/6a2fe9aa532286474915b9c5e96cbb4cba8fcc82))
* **desktop:** share value check fixture builder ([#17383](https://github.com/morluto/rea/issues/17383)) ([155d664](https://github.com/morluto/rea/commit/155d664c6b67f14eef243783d53bedde4ec59f03))
* **desktop:** share XML archive diff fixtures ([#16440](https://github.com/morluto/rea/issues/16440)) ([1586825](https://github.com/morluto/rea/commit/1586825b624ee6c3d9a2f612ac45b60302fba699))
* **desktop:** share XML draft equality expectations ([#17295](https://github.com/morluto/rea/issues/17295)) ([15a68c3](https://github.com/morluto/rea/commit/15a68c32e49cee33199ec39615c028b09892d981))
* **desktop:** share XML member pairing options ([#17558](https://github.com/morluto/rea/issues/17558)) ([b51d8d7](https://github.com/morluto/rea/commit/b51d8d773fc2ecb41692f8a1b43797bc0c2009ea))
* **desktop:** share XML pointer fixtures ([#16428](https://github.com/morluto/rea/issues/16428)) ([6df357f](https://github.com/morluto/rea/commit/6df357fcb479455e43b090c4196d0153e1c8879f))
* **desktop:** share XML sibling guard fixtures ([#16464](https://github.com/morluto/rea/issues/16464)) ([473869a](https://github.com/morluto/rea/commit/473869a7e6923329d74e4642c789160073a99dc3))
* **desktop:** share zipped model fixtures ([#16906](https://github.com/morluto/rea/issues/16906)) ([6f46b12](https://github.com/morluto/rea/commit/6f46b12192cdd5c9a53d2d4fd3296b393b28cf3d))
* **devicetree:** share coverage fixtures ([#17132](https://github.com/morluto/rea/issues/17132)) ([e78e988](https://github.com/morluto/rea/commit/e78e988c095017fab633f1c3ae4bd4e94d2f379b))
* **devicetree:** share empty-root fixture setup ([#17285](https://github.com/morluto/rea/issues/17285)) ([560a772](https://github.com/morluto/rea/commit/560a77289ac01d5944c24fe76aa2163380e90465))
* **dfuse:** share single-target fixture construction ([#17314](https://github.com/morluto/rea/issues/17314)) ([a024f7a](https://github.com/morluto/rea/commit/a024f7af1975eae458c3d71e88da7f6fe51f11ff))
* **docs:** share README markdown parsing ([#16430](https://github.com/morluto/rea/issues/16430)) ([4824a91](https://github.com/morluto/rea/commit/4824a91fa1dbbeff1ad01ab7738019032ba512b0))
* **dol:** share BSS fixture setup ([#16246](https://github.com/morluto/rea/issues/16246)) ([7ef78a6](https://github.com/morluto/rea/commit/7ef78a6ac02028ca112640ccf7f4d0f4b69afbf1))
* **domain:** assert the specific refusal behind each bare toThrow ([#15521](https://github.com/morluto/rea/issues/15521)) ([1f47a2c](https://github.com/morluto/rea/commit/1f47a2ca1689d4e967c10d753cde78144b8acd8a))
* **dos:** share padded MZ image fixture ([#15575](https://github.com/morluto/rea/issues/15575)) ([7c02d53](https://github.com/morluto/rea/commit/7c02d53b1fd4de3508d18fcd9081127751f1a2fd))
* **dotnet:** reuse managed metadata fixture reader ([#15622](https://github.com/morluto/rea/issues/15622)) ([6cdf88f](https://github.com/morluto/rea/commit/6cdf88f2b371a8f4b4a5c10f496221a458f45ee3))
* **dotnet:** share artifact traversal fixture ([#17223](https://github.com/morluto/rea/issues/17223)) ([22f662e](https://github.com/morluto/rea/commit/22f662e2a33da1cc2eea0b9e4dc36a6099bdf03a))
* **dotnet:** share bundle extraction setup ([#17019](https://github.com/morluto/rea/issues/17019)) ([0ad4665](https://github.com/morluto/rea/commit/0ad4665e1dd1d98f26dab75a7a100b61454914aa))
* **dotnet:** share heap ambiguity issue expectations ([#17343](https://github.com/morluto/rea/issues/17343)) ([fedff77](https://github.com/morluto/rea/commit/fedff7791738677621684a8584c4f3078a7469b9))
* **dotnet:** share managed artifact inspector fixtures ([#16305](https://github.com/morluto/rea/issues/16305)) ([517e92b](https://github.com/morluto/rea/commit/517e92b26704aee21bc057f46d0b0467d85421f7))
* **dotnet:** share managed-member inspection fixtures ([#16574](https://github.com/morluto/rea/issues/16574)) ([c8bcb4e](https://github.com/morluto/rea/commit/c8bcb4ef8e4ab3616111a5b26029bcb2315f7abe))
* **dotnet:** share small CIL exception sections ([#17203](https://github.com/morluto/rea/issues/17203)) ([cf89054](https://github.com/morluto/rea/commit/cf890541da00b0ff2c8724af8dea174cc7131220))
* **dsh:** share YAML fixture writes ([#16896](https://github.com/morluto/rea/issues/16896)) ([679fa59](https://github.com/morluto/rea/commit/679fa590f6256e0fa51a7c1e68a7ae644931fa40))
* **dwarf:** share abbreviation table fixtures ([#17332](https://github.com/morluto/rea/issues/17332)) ([693e895](https://github.com/morluto/rea/commit/693e8956d7dceda2f4965bff96f32029fcb739a4))
* **dwarf:** share compile-unit abbreviation fixtures ([#16282](https://github.com/morluto/rea/issues/16282)) ([eb77942](https://github.com/morluto/rea/commit/eb779420bcdb23b12b3a3cefa9ca5a009f5c7a00))
* **electron:** report no issue for an omitted include_script_sources ([8be56fc](https://github.com/morluto/rea/commit/8be56fc60980bc181059074ac275b2f91e4d1f60))
* **electron:** share fallthrough coverage fixtures ([#17460](https://github.com/morluto/rea/issues/17460)) ([31274d1](https://github.com/morluto/rea/commit/31274d1f656bbbd537ebdd6eeb506006222ea384))
* **elf:** reuse architecture header fixtures ([#15598](https://github.com/morluto/rea/issues/15598)) ([6e8265a](https://github.com/morluto/rea/commit/6e8265ab573ce33f917f575f90e50f279960de07))
* **elf:** share binary record fixtures ([#15486](https://github.com/morluto/rea/issues/15486)) ([f2e7bb4](https://github.com/morluto/rea/commit/f2e7bb43d7f9ac023dbec10484c5cd3702e473fa))
* **elf:** share in-memory byte source fixtures ([#16966](https://github.com/morluto/rea/issues/16966)) ([b23d294](https://github.com/morluto/rea/commit/b23d29406199ee9cb64b087f20649e3611fdce61))
* **elf:** share ordered import name expectations ([#16675](https://github.com/morluto/rea/issues/16675)) ([fdbcb29](https://github.com/morluto/rea/commit/fdbcb29c0c4a3f363984d90df825a2ba03fabf8e))
* **elf:** share single-export fixtures ([#17322](https://github.com/morluto/rea/issues/17322)) ([0d425cc](https://github.com/morluto/rea/commit/0d425cc445c2405fa597035eff9f116046caa2ef))
* **entropy:** share zero-filled file fixtures ([#16366](https://github.com/morluto/rea/issues/16366)) ([16516cd](https://github.com/morluto/rea/commit/16516cd5b321301b1a83c19314eb9f93b5964b2a))
* **environment-state:** share timestamp-order fixtures ([#15498](https://github.com/morluto/rea/issues/15498)) ([569c4fb](https://github.com/morluto/rea/commit/569c4fbe9614cf2806333344ef9b6d322fe62e3e))
* **environment:** reuse numbered UUID fixtures ([#16948](https://github.com/morluto/rea/issues/16948)) ([313bb76](https://github.com/morluto/rea/commit/313bb76bcda8081f0e9ecf10566738c2d8a34abf))
* **environment:** share bundle export inputs ([#16115](https://github.com/morluto/rea/issues/16115)) ([bbb4a94](https://github.com/morluto/rea/commit/bbb4a949d1b587c57781a7ea04fb4949e7a0bee1))
* **environment:** share export CLI fixture arguments ([#15777](https://github.com/morluto/rea/issues/15777)) ([58d36e5](https://github.com/morluto/rea/commit/58d36e555066440b713137524c3779b978b8164d))
* **environment:** share linked create note fixtures ([#16324](https://github.com/morluto/rea/issues/16324)) ([387ddfe](https://github.com/morluto/rea/commit/387ddfebc2c58f1c87ef758e0d31cc9cbd337f4e))
* **environment:** share list query sort setup ([#17567](https://github.com/morluto/rea/issues/17567)) ([186c155](https://github.com/morluto/rea/commit/186c155a319fe991ba6dece400c99b57c38babb3))
* **environment:** share recorded probe fixtures ([#16331](https://github.com/morluto/rea/issues/16331)) ([4caa302](https://github.com/morluto/rea/commit/4caa302c809e38813793799338a5f41ec7bb95e1))
* **environment:** share served contact answer expectations ([#17280](https://github.com/morluto/rea/issues/17280)) ([4f4588f](https://github.com/morluto/rea/commit/4f4588f5c3717261d1300e04cc9b934789f7725d))
* **environment:** share tag rename responses ([#17378](https://github.com/morluto/rea/issues/17378)) ([83ba816](https://github.com/morluto/rea/commit/83ba8166f916be1dcd3aa4a7ec9e9b9522d50c3c))
* **environment:** share the loopback capture fixture ([#15196](https://github.com/morluto/rea/issues/15196)) ([6aa231d](https://github.com/morluto/rea/commit/6aa231d20fabcf6e9f7dc20a4f65fe6e9096c651))
* **environment:** share the optional reference test exemplar ([#17559](https://github.com/morluto/rea/issues/17559)) ([67bc13b](https://github.com/morluto/rea/commit/67bc13b79f9e3899bb3adcb9aa27a8d6bb835aeb))
* **environment:** share varied-call bundle fixtures ([#15800](https://github.com/morluto/rea/issues/15800)) ([6a6f1f8](https://github.com/morluto/rea/commit/6a6f1f827ccf1bfbcb76829830f8c4b3888c978a))
* **erlang:** share BEAM chunk framing ([#16184](https://github.com/morluto/rea/issues/16184)) ([24573a2](https://github.com/morluto/rea/commit/24573a2a0f964cceb995d1c87a5492f0379bd8dc))
* **esp-nvs:** share empty service report fixtures ([#16088](https://github.com/morluto/rea/issues/16088)) ([e3496a5](https://github.com/morluto/rea/commit/e3496a5c95faa21bd11abf35b67d0c39cd82a71f))
* **esp-nvs:** share MCP client setup ([#17270](https://github.com/morluto/rea/issues/17270)) ([5bc6fee](https://github.com/morluto/rea/commit/5bc6feed5e18d58d3f4a77ea8e8249bdd04f4e1f))
* **esp:** share flash layout plan fixtures ([#17319](https://github.com/morluto/rea/issues/17319)) ([eabe6b8](https://github.com/morluto/rea/commit/eabe6b80dca74a2821727df86ff210377d3fd046))
* **evaluation:** cover all scenario report totals ([#16484](https://github.com/morluto/rea/issues/16484)) ([74ecd82](https://github.com/morluto/rea/commit/74ecd82a3a6c857d764fd9c6b62470e2872c5e7d))
* **evaluation:** share completed message fixtures ([#16414](https://github.com/morluto/rea/issues/16414)) ([00d695c](https://github.com/morluto/rea/commit/00d695c944e02294eb8879b1e7bc5564e975d648))
* **evidence:** share bundle comparison pair fixtures ([#17336](https://github.com/morluto/rea/issues/17336)) ([89604e1](https://github.com/morluto/rea/commit/89604e131044046601b115ac3265a6a1a131853d))
* **evidence:** share function dossier fixture ([#17240](https://github.com/morluto/rea/issues/17240)) ([d01e3b1](https://github.com/morluto/rea/commit/d01e3b1998058d90620dd52510506a37874ba45d))
* **evidence:** share health record fixtures ([#16342](https://github.com/morluto/rea/issues/16342)) ([9958666](https://github.com/morluto/rea/commit/9958666968f555eb3bd84e21fc2694771c13e34f))
* **evidence:** share ledger import expectations ([#17428](https://github.com/morluto/rea/issues/17428)) ([e522f8c](https://github.com/morluto/rea/commit/e522f8c5b40ac58e22a2055fb6d7f3d12797a5bf))
* **evidence:** share native dossier summary fixtures ([#16716](https://github.com/morluto/rea/issues/16716)) ([431b5d7](https://github.com/morluto/rea/commit/431b5d7e80ec9ea6ad8c77365ccbe2383be1c7cf))
* **evidence:** share observation fixtures ([#17073](https://github.com/morluto/rea/issues/17073)) ([a9f761f](https://github.com/morluto/rea/commit/a9f761f0d8839a141ed402ef0a08f492ebb5ec9b))
* **evm:** share Solidity CBOR trailer fixtures ([#16399](https://github.com/morluto/rea/issues/16399)) ([20aa2e4](https://github.com/morluto/rea/commit/20aa2e4b29607ed6e5fae983dbcddb7dee9b3b6e))
* **evtx:** share single-chunk archive fixtures ([#16405](https://github.com/morluto/rea/issues/16405)) ([68448b7](https://github.com/morluto/rea/commit/68448b76608424d8d9c9374b6a9d866cb1cbf9ee))
* **export:** share web script input buffers ([#16450](https://github.com/morluto/rea/issues/16450)) ([eaec6a9](https://github.com/morluto/rea/commit/eaec6a9055422b9d25123d7e8894ba356c917a68))
* fail loudly on setup refusals and assert exact MCP refusal and linkage facts ([#15368](https://github.com/morluto/rea/issues/15368)) ([c7fa6af](https://github.com/morluto/rea/commit/c7fa6af8a336a261dcbd3db901d376b04f07f24e))
* **filesystem:** name the refusal behind bare toThrow assertions ([#15522](https://github.com/morluto/rea/issues/15522)) ([bf5a3b0](https://github.com/morluto/rea/commit/bf5a3b05c988da63f6bfa6de62aaeb1da3a07efe))
* **filesystem:** reuse artifact file selection assertions ([#15709](https://github.com/morluto/rea/issues/15709)) ([330dd59](https://github.com/morluto/rea/commit/330dd598d2c636fa91c203f79a44ba8e8ee023e0))
* **filesystem:** share file format fixture reads ([#16459](https://github.com/morluto/rea/issues/16459)) ([5272a4f](https://github.com/morluto/rea/commit/5272a4fc3c551e674387476ba3452e8d7242223b))
* **filesystem:** share file snapshot finalization checks ([#15691](https://github.com/morluto/rea/issues/15691)) ([ecd7e69](https://github.com/morluto/rea/commit/ecd7e692cfd56eb39825bb1a26a24973d1a662a8))
* **firmware:** check access counts with a schema-valid report ([823c2df](https://github.com/morluto/rea/commit/823c2df0688ef775adbceb0e9a704c45416c66c9))
* **firmware:** share absent SVD fixture inputs ([#16446](https://github.com/morluto/rea/issues/16446)) ([aa62b05](https://github.com/morluto/rea/commit/aa62b054c9b77e8ab074dec91b81ebf33253dcc2))
* **firmware:** share architecture scan fixtures ([#16653](https://github.com/morluto/rea/issues/16653)) ([237b0d9](https://github.com/morluto/rea/commit/237b0d93295f0088d40d8da1d46e0c7488204257))
* **firmware:** share literal pool file fixtures ([#16656](https://github.com/morluto/rea/issues/16656)) ([c7bbb4d](https://github.com/morluto/rea/commit/c7bbb4d41d79ebb56cfc02d0edf18bae8d9b2849))
* **firmware:** share synthetic extraction fixture requests ([#16572](https://github.com/morluto/rea/issues/16572)) ([d4114d7](https://github.com/morluto/rea/commit/d4114d703038e32d4bf540365578174f65f445d3))
* **firmware:** share the short positional read fixture ([#16953](https://github.com/morluto/rea/issues/16953)) ([2ddfb36](https://github.com/morluto/rea/commit/2ddfb362ff3652eaab88f73f112bca3674933b19))
* **firmware:** share Thumb literal classification fixtures ([#17141](https://github.com/morluto/rea/issues/17141)) ([ee20f0f](https://github.com/morluto/rea/commit/ee20f0f6958b451af55176337a394f17ec752212))
* **firmware:** share two-volume UBI fixture block setup ([#17561](https://github.com/morluto/rea/issues/17561)) ([6d3a798](https://github.com/morluto/rea/commit/6d3a798876d95dd2ba1d453b81da79046d7b46cd))
* **fit:** share incomplete zero padding fixtures ([#17013](https://github.com/morluto/rea/issues/17013)) ([50f9b9d](https://github.com/morluto/rea/commit/50f9b9dc39ec057c02fc96f602eab808bb160a7b))
* fix false-pass assertions, consolidate suites, and close coverage gaps ([#15519](https://github.com/morluto/rea/issues/15519)) ([a698376](https://github.com/morluto/rea/commit/a69837647b8757b4b7db00b44fa3285265063ba3))
* **fixtures:** share unsigned LEB128 encoding ([#15630](https://github.com/morluto/rea/issues/15630)) ([c3dbd0f](https://github.com/morluto/rea/commit/c3dbd0f1e4fab21334a955a8574beeb22799d30e))
* **flutter:** share failed ELF symbol expectations ([#17201](https://github.com/morluto/rea/issues/17201)) ([88c050a](https://github.com/morluto/rea/commit/88c050aabba4f9aef0aaedac6c9e4c8d136c8972))
* **functions:** share available reference kind fixtures ([#16217](https://github.com/morluto/rea/issues/16217)) ([0435464](https://github.com/morluto/rea/commit/0435464c38a90e98e379a2996fdefe8a6227b865))
* **functions:** share call-path lattice requests ([#16687](https://github.com/morluto/rea/issues/16687)) ([a3905ff](https://github.com/morluto/rea/commit/a3905ff75057715838324d9d887627b0b35ac61e))
* **functions:** share Evidence comparison fixtures ([#16667](https://github.com/morluto/rea/issues/16667)) ([6c6204b](https://github.com/morluto/rea/commit/6c6204b2d83c8302fc9e43eac27fc37ba9ed366e))
* **ghidra,process:** assert the refusal each verifier and process check expects ([23d743f](https://github.com/morluto/rea/commit/23d743f945c75823739ce92c67236de123dd25fd))
* **ghidra:** share the installation properties fixture ([#17520](https://github.com/morluto/rea/issues/17520)) ([249664c](https://github.com/morluto/rea/commit/249664c8a1d377bb0eff96ab16168d0e382a783b))
* **ghidra:** wait for each fixture spawn before expiring startup ([#15172](https://github.com/morluto/rea/issues/15172)) ([112aac7](https://github.com/morluto/rea/commit/112aac745bd49411922908ffbb8364769b6a2c83))
* **glb:** share malformed image document setup ([#16221](https://github.com/morluto/rea/issues/16221)) ([b6cf28e](https://github.com/morluto/rea/commit/b6cf28ed795398674eb346ed5a5861fc5aed3c27))
* **go:** share binary service fixture setup ([#16091](https://github.com/morluto/rea/issues/16091)) ([7616dea](https://github.com/morluto/rea/commit/7616dea80244a2c195214764e7718466ecd2ecb5))
* **go:** share build string location expectations ([#17355](https://github.com/morluto/rea/issues/17355)) ([c58c6e7](https://github.com/morluto/rea/commit/c58c6e768cf8edc5938598d66f78cdb173ab19a3))
* **go:** share opted-in string literal fixture reads ([#16847](https://github.com/morluto/rea/issues/16847)) ([218ae34](https://github.com/morluto/rea/commit/218ae34dca7e4984f631bc079bb8a9c550d88a2f))
* **gpu-assets:** share GLB fixture envelopes ([#15732](https://github.com/morluto/rea/issues/15732)) ([ed6f327](https://github.com/morluto/rea/commit/ed6f32720cca339ff634ee6e5bd54af45e279856))
* **gpu:** reuse CUDA resource fixtures ([#15594](https://github.com/morluto/rea/issues/15594)) ([ba5d56d](https://github.com/morluto/rea/commit/ba5d56dcfc8c632daf44c9eb3dd2fa46d38c4ca8))
* **gpu:** reuse object location fixtures ([#16082](https://github.com/morluto/rea/issues/16082)) ([dfb9329](https://github.com/morluto/rea/commit/dfb9329c9518e145b47db7c12a6cd66f32709991))
* **gpu:** share kernel inventory fixture setup ([#16345](https://github.com/morluto/rea/issues/16345)) ([e20f706](https://github.com/morluto/rea/commit/e20f7065588241ef7ff5c69d3629d2a43d75079d))
* **gpu:** share kernel report CLI fixture ([#15844](https://github.com/morluto/rea/issues/15844)) ([11e0599](https://github.com/morluto/rea/commit/11e0599256aad3d841f5962733abdb2872bfa16a))
* **gpu:** share successful inspection assertions ([#17354](https://github.com/morluto/rea/issues/17354)) ([8bb9c0a](https://github.com/morluto/rea/commit/8bb9c0a62fd3b6960f22cf12809d776e29a6708d))
* **gpu:** share validated CLI Evidence parsing ([#17258](https://github.com/morluto/rea/issues/17258)) ([64681ef](https://github.com/morluto/rea/commit/64681efda72684b088179fb8f9c71fd76c67dc79))
* **graphql:** share file-size refusal expectation ([#17228](https://github.com/morluto/rea/issues/17228)) ([87935d1](https://github.com/morluto/rea/commit/87935d15aadae2dba25610b81a5403d4a67b44d9))
* **graph:** share canonical module fixtures ([#16801](https://github.com/morluto/rea/issues/16801)) ([6697f68](https://github.com/morluto/rea/commit/6697f6842e6618fb439e5b0faaaf757f527027ff))
* **graph:** share destructuring edge lookups ([#16831](https://github.com/morluto/rea/issues/16831)) ([7e4e503](https://github.com/morluto/rea/commit/7e4e50379652de15311a39b921d79708fcc9e7c4))
* **guards:** share optional-fact default assertions ([#16757](https://github.com/morluto/rea/issues/16757)) ([6d3b582](https://github.com/morluto/rea/commit/6d3b582215e25c480a1fa36072fe3dc9ce336b9a))
* **guidance:** share fixture search reader ([#16461](https://github.com/morluto/rea/issues/16461)) ([428c279](https://github.com/morluto/rea/commit/428c27910209501283e9bf54a77b0dc3cdfb8477))
* **harmony:** reuse Stage HAP projection fixtures ([#17307](https://github.com/morluto/rea/issues/17307)) ([a9832a6](https://github.com/morluto/rea/commit/a9832a6d616625484b3b1d71f01f1b6c51715af8))
* **harmony:** share deterministic inventory projection fixture ([#16671](https://github.com/morluto/rea/issues/16671)) ([c4a076c](https://github.com/morluto/rea/commit/c4a076c07c958423d6a22b45b018dde21f03dd97))
* **hermes:** share REA registration fixture edits ([#15998](https://github.com/morluto/rea/issues/15998)) ([3ed9129](https://github.com/morluto/rea/commit/3ed912944c2a883f5d39a4bf8314aa0c57fa6a13))
* **hermes:** share required client lookups ([#17350](https://github.com/morluto/rea/issues/17350)) ([eae531c](https://github.com/morluto/rea/commit/eae531c0d30b37aea76d857d4ea74d78a1db2ed5))
* **hopper:** share launcher verification fixtures ([#17532](https://github.com/morluto/rea/issues/17532)) ([40861e9](https://github.com/morluto/rea/commit/40861e9980431374e424b9279cb22ceb4e899396))
* **hopper:** share mocked reply validation ([#16936](https://github.com/morluto/rea/issues/16936)) ([119b8b1](https://github.com/morluto/rea/commit/119b8b129b6e005b2f0f7b17536eb5bfeb8c36f1))
* **hopper:** wait for the bridge to accept before queueing a reconnect ([#15398](https://github.com/morluto/rea/issues/15398)) ([313365b](https://github.com/morluto/rea/commit/313365bdfbcfdc95426560f4164b5ae0f4356509))
* **ida:** compare verifier reads in one database state ([#16483](https://github.com/morluto/rea/issues/16483)) ([fe29cab](https://github.com/morluto/rea/commit/fe29cab95a436b7fa51da931d561e5a752fcd073))
* **il2cpp:** share fixture header prefix ([#16171](https://github.com/morluto/rea/issues/16171)) ([0d8770e](https://github.com/morluto/rea/commit/0d8770e439cf3289159897fd7b2c6245e3a48663))
* **il2cpp:** share metadata and binary request arguments ([#16112](https://github.com/morluto/rea/issues/16112)) ([fdaa06a](https://github.com/morluto/rea/commit/fdaa06a304baf369c302755df7948a777e5409a3))
* **il2cpp:** share metadata fixture refusal setup ([#15959](https://github.com/morluto/rea/issues/15959)) ([3f33f14](https://github.com/morluto/rea/commit/3f33f1411a55dfef8395c6e94adc64be352c9fc6))
* **il2cpp:** share metadata report parsing ([#16938](https://github.com/morluto/rea/issues/16938)) ([e2ae434](https://github.com/morluto/rea/commit/e2ae4345b3191b36e36cc30c3d4daaf4fa205891))
* **initializers:** share ARM64 fixture reads ([#16318](https://github.com/morluto/rea/issues/16318)) ([d29a15d](https://github.com/morluto/rea/commit/d29a15d6b3d8082fa86d17dab516f31e0c436f8e))
* **inputs:** reuse rejected input projection fixtures ([#16033](https://github.com/morluto/rea/issues/16033)) ([e874dce](https://github.com/morluto/rea/commit/e874dce51ba3894ce72f6e6167d822eed7b06b00))
* **interface-builder:** share app bundle fixture setup ([#15695](https://github.com/morluto/rea/issues/15695)) ([691e089](https://github.com/morluto/rea/commit/691e089197f4bb91f0c47cd09e45caf0237237ab))
* **ips:** share report inspection fixtures ([#16281](https://github.com/morluto/rea/issues/16281)) ([7cc831f](https://github.com/morluto/rea/commit/7cc831fef95a421670575f8ea169201817b8f997))
* **iso9660:** reuse root directory parsing fixtures ([#16056](https://github.com/morluto/rea/issues/16056)) ([d8b5fb2](https://github.com/morluto/rea/commit/d8b5fb2b58acf9e8d8383deaf7bb65ce98457b13))
* **iso9660:** share descriptor sector fixture setup ([#16845](https://github.com/morluto/rea/issues/16845)) ([1678ca4](https://github.com/morluto/rea/commit/1678ca46a5f0e16186dfc60bd2b043cc2f00aa5f))
* **jadx:** share DEX static value fixtures ([#16596](https://github.com/morluto/rea/issues/16596)) ([58567ee](https://github.com/morluto/rea/commit/58567ee9866f216867a1bbed8218d738ea11407c))
* **jadx:** share java home fixtures ([#15671](https://github.com/morluto/rea/issues/15671)) ([8626c4f](https://github.com/morluto/rea/commit/8626c4f1ac6d4dc64f14ff67f5fb492a4bd5ac91))
* **javascript:** fix the deadline phase in the oversized bundle test ([#15703](https://github.com/morluto/rea/issues/15703)) ([941af21](https://github.com/morluto/rea/commit/941af21c7330743a21526a83f720690ec1fe83e9))
* **javascript:** prove receiver ownership by source location ([#15227](https://github.com/morluto/rea/issues/15227)) ([e9a6324](https://github.com/morluto/rea/commit/e9a6324a1cfa403f8138ab32fe9f1f5c3fe1cc01))
* **javascript:** reuse package fixture file writer ([#15701](https://github.com/morluto/rea/issues/15701)) ([9006d17](https://github.com/morluto/rea/commit/9006d17aeffd768b087778f2e1f2e880cc7bbbbe))
* **javascript:** reuse package specifier fixture writer ([#16296](https://github.com/morluto/rea/issues/16296)) ([30a70b1](https://github.com/morluto/rea/commit/30a70b138bc153cec734ac85701431e1d5910e35))
* **javascript:** reuse source-to-bundle graph fixtures ([#16312](https://github.com/morluto/rea/issues/16312)) ([e414ae0](https://github.com/morluto/rea/commit/e414ae0fd20e36fd2321a22b9e71b5d9a9d5382f))
* **javascript:** reuse the application workflow result reader ([#16873](https://github.com/morluto/rea/issues/16873)) ([1a77062](https://github.com/morluto/rea/commit/1a77062a01af73fb3ceb41a75e0f54796a1954ed))
* **javascript:** reuse the export shape parser fixture ([#16590](https://github.com/morluto/rea/issues/16590)) ([defa25e](https://github.com/morluto/rea/commit/defa25eb7e91c2916c4ca83272727d859c08be81))
* **javascript:** share application graph module Evidence ([#16833](https://github.com/morluto/rea/issues/16833)) ([623a4f5](https://github.com/morluto/rea/commit/623a4f57872ab7ccecb4681f712cdbbf75a782f7))
* **javascript:** share application version comparison CLI setup ([#15986](https://github.com/morluto/rea/issues/15986)) ([567441f](https://github.com/morluto/rea/commit/567441f50cc4e34706b25cf030f2d22ac543d70d))
* **javascript:** share candidate binding expectations ([#17061](https://github.com/morluto/rea/issues/17061)) ([5944517](https://github.com/morluto/rea/commit/59445170ff253a7ccf56a3c7b80a199a0e0f7e60))
* **javascript:** share CLI and MCP Evidence checks ([#15741](https://github.com/morluto/rea/issues/15741)) ([ca0ab10](https://github.com/morluto/rea/commit/ca0ab102ababadccaec0275341ba909d84f0dac3))
* **javascript:** share CLI and MCP session app fixtures ([#16368](https://github.com/morluto/rea/issues/16368)) ([b352b30](https://github.com/morluto/rea/commit/b352b301c72c837787c1fb6b6ea50215c59da552))
* **javascript:** share CLI application result parsing ([#16867](https://github.com/morluto/rea/issues/16867)) ([e7d9d17](https://github.com/morluto/rea/commit/e7d9d17ef563e5a6b0e7a1327c03cea3fc0cb861))
* **javascript:** share configuration key expectations ([#17446](https://github.com/morluto/rea/issues/17446)) ([46b9617](https://github.com/morluto/rea/commit/46b961762976569e9b51b18030160810683c895a))
* **javascript:** share consumer module resolution setup ([#17396](https://github.com/morluto/rea/issues/17396)) ([ecab1b0](https://github.com/morluto/rea/commit/ecab1b0ca693885838d0a072e410db37ef269ab6))
* **javascript:** share empty object method fixtures ([#16621](https://github.com/morluto/rea/issues/16621)) ([47a778e](https://github.com/morluto/rea/commit/47a778e96aaec0d862bca3be8b9fcb394f75064d))
* **javascript:** share explicit AST property expectations ([#16767](https://github.com/morluto/rea/issues/16767)) ([2374426](https://github.com/morluto/rea/commit/2374426450cc0a240fd068487c7b1a2edab42846))
* **javascript:** share export shape summary expectations ([#17370](https://github.com/morluto/rea/issues/17370)) ([80202a2](https://github.com/morluto/rea/commit/80202a23e7647ea86c7eb37522ed11e74e8e8dbe))
* **javascript:** share graph comparison inputs ([#15763](https://github.com/morluto/rea/issues/15763)) ([55d86fa](https://github.com/morluto/rea/commit/55d86facac584f9884ee10f06b0ba6dd69883fd0))
* **javascript:** share literal mapping assertions ([#16360](https://github.com/morluto/rea/issues/16360)) ([7a06eba](https://github.com/morluto/rea/commit/7a06eba0f5890452bd197ba5579ff381e45266d7))
* **javascript:** share loader cases with known ownership ([#17172](https://github.com/morluto/rea/issues/17172)) ([c06ba22](https://github.com/morluto/rea/commit/c06ba222e2a149909931c7f155669bf2dfee23b5))
* **javascript:** share main module path fixtures ([#17142](https://github.com/morluto/rea/issues/17142)) ([299b616](https://github.com/morluto/rea/commit/299b616a6c5f420375c29fb390546e56de34ea07))
* **javascript:** share memo binding setup ([#16447](https://github.com/morluto/rea/issues/16447)) ([8fc70ae](https://github.com/morluto/rea/commit/8fc70aeba08e465dd0e1cb0b56b0c75c5992f1a3))
* **javascript:** share named call fixture traversal ([#15962](https://github.com/morluto/rea/issues/15962)) ([f02b3e3](https://github.com/morluto/rea/commit/f02b3e3ada232c66d0802c9bf7fdc5a65f61928b))
* **javascript:** share network endpoint expectations ([#17163](https://github.com/morluto/rea/issues/17163)) ([b9245f1](https://github.com/morluto/rea/commit/b9245f18d55ba8e98b4bc76fbba63c97ada167bd))
* **javascript:** share package subpath fixtures ([#15908](https://github.com/morluto/rea/issues/15908)) ([d4c89cc](https://github.com/morluto/rea/commit/d4c89cc7cbb861298762ddf88fab5ea6aeaf02c3))
* **javascript:** share partial stream operation assertions ([#16608](https://github.com/morluto/rea/issues/16608)) ([652aff5](https://github.com/morluto/rea/commit/652aff5c46762562a3bded4417e17977524046e4))
* **javascript:** share receiver index fixture setup ([#16861](https://github.com/morluto/rea/issues/16861)) ([d6a66ab](https://github.com/morluto/rea/commit/d6a66ab055f4414020fdc7ecf62552903f02257d))
* **javascript:** share recorded renderer path setup ([#17564](https://github.com/morluto/rea/issues/17564)) ([01a6613](https://github.com/morluto/rea/commit/01a6613d96378830986e0c060a70161f0f4f97b8))
* **javascript:** share rejected directory import fixtures ([#17002](https://github.com/morluto/rea/issues/17002)) ([58c71c4](https://github.com/morluto/rea/commit/58c71c4e09d622c4ef6969715a689956e739ff76))
* **javascript:** share resolved package export expectations ([#17212](https://github.com/morluto/rea/issues/17212)) ([47d0315](https://github.com/morluto/rea/commit/47d03153e84f443de05d3d5e2733a73f7bce4e73))
* **javascript:** share resolved package import fixtures ([#17135](https://github.com/morluto/rea/issues/17135)) ([4fefe9a](https://github.com/morluto/rea/commit/4fefe9a4576ea6064de39f538fb1db0438e1c8c3))
* **javascript:** share resolved Worker URL fixtures ([#17444](https://github.com/morluto/rea/issues/17444)) ([7980ec4](https://github.com/morluto/rea/commit/7980ec48a5b18ac0e47e589d9df4c4111bf52b18))
* **javascript:** share response consumer fixtures ([#16445](https://github.com/morluto/rea/issues/16445)) ([5c23e89](https://github.com/morluto/rea/commit/5c23e89e369e08a413bcba9deba4451a5d764a97))
* **javascript:** share semantic graph binding lookups ([#16321](https://github.com/morluto/rea/issues/16321)) ([1b6bc54](https://github.com/morluto/rea/commit/1b6bc54cea5deef9ab3ffe813cf6dc0719d2f171))
* **javascript:** share semantic result value fixtures ([#16956](https://github.com/morluto/rea/issues/16956)) ([070362b](https://github.com/morluto/rea/commit/070362bf2493dceb82a1d330a0a54389f492bb80))
* **javascript:** share semantic unknown projection fixtures ([#16647](https://github.com/morluto/rea/issues/16647)) ([bc14d29](https://github.com/morluto/rea/commit/bc14d29a0e785b5770e6656a6e5c5ecd044e7a70))
* **javascript:** share single-source map fixtures ([#15874](https://github.com/morluto/rea/issues/15874)) ([8257ffe](https://github.com/morluto/rea/commit/8257ffe5fb8fd04a984ca93132a3d9ca1d101989))
* **javascript:** share tag fact page requests ([#16012](https://github.com/morluto/rea/issues/16012)) ([9d1b1a0](https://github.com/morluto/rea/commit/9d1b1a0e720219bcafca6ccf2a995a8cb338792d))
* **javascript:** share terminal progress failure fixtures ([#16602](https://github.com/morluto/rea/issues/16602)) ([d15290f](https://github.com/morluto/rea/commit/d15290ff9a07308a167efa0dcca71bcb04dd145d))
* **javascript:** share tRPC procedure expectations ([#17402](https://github.com/morluto/rea/issues/17402)) ([e5d13c1](https://github.com/morluto/rea/commit/e5d13c1eb0bcf858349c3932df56d6afa67544b0))
* **javascript:** share unexported package import expectations ([#17266](https://github.com/morluto/rea/issues/17266)) ([b766906](https://github.com/morluto/rea/commit/b7669062ddaec67ad67ca4225bf56679f77f63eb))
* **javascript:** share unknown loader fixture rows ([#17409](https://github.com/morluto/rea/issues/17409)) ([c5aefe3](https://github.com/morluto/rea/commit/c5aefe38fdf7504cac4ff1d9ff945a70c24324d2))
* **javascript:** share unresolved path expectations ([#17045](https://github.com/morluto/rea/issues/17045)) ([d29fafc](https://github.com/morluto/rea/commit/d29fafc55310be76cce3bab22346aa9ae8ffa845))
* **javascript:** share version comparison fixture nodes ([#15679](https://github.com/morluto/rea/issues/15679)) ([00b4f99](https://github.com/morluto/rea/commit/00b4f99a6624315057054cb438d992c0c310332f))
* **javascript:** share Wakaru report execution fixtures ([#16593](https://github.com/morluto/rea/issues/16593)) ([d86ed5e](https://github.com/morluto/rea/commit/d86ed5e74fb2b8df27fd1d27e32d794cf39b870b))
* **javascript:** share worker source fixtures ([#15606](https://github.com/morluto/rea/issues/15606)) ([90c07a9](https://github.com/morluto/rea/commit/90c07a92d72377ea726f37164b3c7c53c216f95a))
* **java:** share Maven and Gradle parser failure assertions ([#15888](https://github.com/morluto/rea/issues/15888)) ([df43966](https://github.com/morluto/rea/commit/df439661d371b75fb25afa58282bcb9d86876048))
* **java:** share Maven dependency block fixtures ([#17305](https://github.com/morluto/rea/issues/17305)) ([d635408](https://github.com/morluto/rea/commit/d635408d63ae09b7f68411590347121e0f3a8b23))
* **js-app:** share unavailable renderer mapping assertions ([#17247](https://github.com/morluto/rea/issues/17247)) ([faf5df1](https://github.com/morluto/rea/commit/faf5df18c340d08aaa53645e68b53bd0be60d619))
* **json-shape:** share nested property expectations ([#16263](https://github.com/morluto/rea/issues/16263)) ([3efef07](https://github.com/morluto/rea/commit/3efef07859619106a56eb9cb77e53c58af2e12fd))
* **json:** share comparison error assertions ([#16426](https://github.com/morluto/rea/issues/16426)) ([cc2fab4](https://github.com/morluto/rea/commit/cc2fab44d1eb9f70d7cafdc648003c714dd16c6b))
* **json:** share observed property expectations ([#17490](https://github.com/morluto/rea/issues/17490)) ([7351308](https://github.com/morluto/rea/commit/7351308bfef182c0a708b6a10cce0b4a48c6d076))
* **json:** share proxy observation fixtures ([#16449](https://github.com/morluto/rea/issues/16449)) ([71b9f5c](https://github.com/morluto/rea/commit/71b9f5cc014e00fcf0b389a0b983bd7e55c8c128))
* **js:** share ambient global escape fixtures ([#17485](https://github.com/morluto/rea/issues/17485)) ([a86c17b](https://github.com/morluto/rea/commit/a86c17b3cb2350c5a9cd68bd9c95a6bb96ef8c5b))
* **js:** share path autodetection fixture ([#16172](https://github.com/morluto/rea/issues/16172)) ([31a7159](https://github.com/morluto/rea/commit/31a71597adbcb22d26e862398333bbe3c0b3090f))
* **js:** share returned require assertions ([#17473](https://github.com/morluto/rea/issues/17473)) ([9899cc5](https://github.com/morluto/rea/commit/9899cc5493f5096b7966e5cdfdca80f54a566b00))
* **keyed-archive:** share XML and bundle fixtures ([#15475](https://github.com/morluto/rea/issues/15475)) ([9bce30b](https://github.com/morluto/rea/commit/9bce30bd202a1c4d36c212977cf501e304af901f))
* **kilo:** share config home fixtures ([#17348](https://github.com/morluto/rea/issues/17348)) ([18e9f6d](https://github.com/morluto/rea/commit/18e9f6d367c3f641e2658ceb83f1c6276a46d99d))
* **kimi:** share client configuration fixtures ([#17349](https://github.com/morluto/rea/issues/17349)) ([8b2ca55](https://github.com/morluto/rea/commit/8b2ca551c9e34eec8b940d0c50114222250a008d))
* **kimi:** share registration status lookups ([#15886](https://github.com/morluto/rea/issues/15886)) ([95f6b4f](https://github.com/morluto/rea/commit/95f6b4f4f0918f669d51c184aa1941d4cac345f4))
* **kiro:** share registration default path fixtures ([#17096](https://github.com/morluto/rea/issues/17096)) ([918fedd](https://github.com/morluto/rea/commit/918feddb4d152e000f15ff0b4fe6f786d335d641))
* **labview:** share single-block RSRC fixture assembly ([#15980](https://github.com/morluto/rea/issues/15980)) ([36f26c2](https://github.com/morluto/rea/commit/36f26c263747282f67b88476bda589ef3f9410b1))
* **layout:** share ELF section backing fixture rows ([#17449](https://github.com/morluto/rea/issues/17449)) ([0f93898](https://github.com/morluto/rea/commit/0f9389858ad07b44726443fa20b0d2b95ef79c14))
* **lifecycle:** share Grok Build client fixtures ([#17054](https://github.com/morluto/rea/issues/17054)) ([f04c73a](https://github.com/morluto/rea/commit/f04c73ad743228c120b64b78d1816ede3aaff73b))
* **limits:** share single-source discovery fixtures ([#16739](https://github.com/morluto/rea/issues/16739)) ([3f11e20](https://github.com/morluto/rea/commit/3f11e2057f0e1c508e799b6615aea61881ca81fa))
* **lint:** reuse the numeric limit registry fixture ([#16156](https://github.com/morluto/rea/issues/16156)) ([27444f5](https://github.com/morluto/rea/commit/27444f5ee69a06b3f9f5c055645ea9143fcbb74e))
* **lint:** share buffer equality fixture diagnostics ([#16510](https://github.com/morluto/rea/issues/16510)) ([6e85a56](https://github.com/morluto/rea/commit/6e85a561d67a94908995e356a8c33c5c62b9b5d5))
* **lint:** share raw file-handle close expectations ([#16436](https://github.com/morluto/rea/issues/16436)) ([1a66acd](https://github.com/morluto/rea/commit/1a66acd6447b31862668221604dc9119f929707c))
* **lint:** share repository project fixture execution ([#15923](https://github.com/morluto/rea/issues/15923)) ([18e2808](https://github.com/morluto/rea/commit/18e2808013e2101ebc63dcbc30d424e32c0d1e00))
* **linux:** share utmp record defaults ([#16420](https://github.com/morluto/rea/issues/16420)) ([3df45ce](https://github.com/morluto/rea/commit/3df45ce8168231a0c3a2dcbb9095b1e46ad60604))
* **macho:** reuse lipo output fixtures ([#15461](https://github.com/morluto/rea/issues/15461)) ([0e7bb9e](https://github.com/morluto/rea/commit/0e7bb9e18e70333c014971631f4a4b148385b853))
* **macho:** share analysis view page fixtures ([#17088](https://github.com/morluto/rea/issues/17088)) ([8a58154](https://github.com/morluto/rea/commit/8a58154f6ae47edb96ecbed01d744cb2ae12e02a))
* **macho:** share chained fixup parser fixtures ([#16612](https://github.com/morluto/rea/issues/16612)) ([26bbb44](https://github.com/morluto/rea/commit/26bbb443b1be7c7eb4d3983dbaf3a1a278f2b4a4))
* **macho:** share dylib platform fixtures ([#16254](https://github.com/morluto/rea/issues/16254)) ([8eabbd1](https://github.com/morluto/rea/commit/8eabbd1ca4b8489aa6c4a5a36b29d14ffa8ccf68))
* **macho:** share fixed-width UTF-8 name fixtures ([#16961](https://github.com/morluto/rea/issues/16961)) ([963d1c5](https://github.com/morluto/rea/commit/963d1c505d9ca3d78854bda14a0520e796572abb))
* **macho:** share load-command failure expectations ([#17193](https://github.com/morluto/rea/issues/17193)) ([dc9603c](https://github.com/morluto/rea/commit/dc9603ce828e069ca15e1d5f9c57f0432ded22ed))
* **macho:** share the source-change reader fixture ([#17516](https://github.com/morluto/rea/issues/17516)) ([79701d0](https://github.com/morluto/rea/commit/79701d039f368976e22e1e144109174b8a22b948))
* **macos-pkg:** reuse gzip CPIO fixture ([#15489](https://github.com/morluto/rea/issues/15489)) ([a260cac](https://github.com/morluto/rea/commit/a260cac0205fb303a8e9d7897ad5b84168dbeb63))
* **macos-pkg:** share unknown coverage expectations ([#17272](https://github.com/morluto/rea/issues/17272)) ([8e78097](https://github.com/morluto/rea/commit/8e7809708c7b715786bcea8c0595819db07204f9))
* **macos:** share package resource fork fixtures ([#16315](https://github.com/morluto/rea/issues/16315)) ([c41d023](https://github.com/morluto/rea/commit/c41d02309795eb895e1bdbfa546777092fdcecea))
* **managed:** ask for one managed Evidence source when none is supplied ([ac9561d](https://github.com/morluto/rea/commit/ac9561d264e76fb3f0fc44310638790961407be4))
* **managed:** group assembly fixture version words ([#17566](https://github.com/morluto/rea/issues/17566)) ([e77c419](https://github.com/morluto/rea/commit/e77c419922491173d9566151d8a949d2f3a12a97))
* **managed:** reuse fixture metadata layout reader ([#15494](https://github.com/morluto/rea/issues/15494)) ([d6dc666](https://github.com/morluto/rea/commit/d6dc6669a8bba6ae1fd6914e39217356c2eb434c))
* **managed:** reuse native metadata fixture layout ([#15940](https://github.com/morluto/rea/issues/15940)) ([f16d8ab](https://github.com/morluto/rea/commit/f16d8abbcbf6dd1b6ea98c83657580c006188702))
* **managed:** share available metadata heap fixtures ([#16289](https://github.com/morluto/rea/issues/16289)) ([2f69bbd](https://github.com/morluto/rea/commit/2f69bbd44205013c4a7ec58a7379f0998f2bfac6))
* **managed:** share member Evidence fixtures ([#17079](https://github.com/morluto/rea/issues/17079)) ([28f4ef2](https://github.com/morluto/rea/commit/28f4ef26b3a508a2913479e45b760250d57ecda7))
* **managed:** share partial coverage expectations ([#17216](https://github.com/morluto/rea/issues/17216)) ([8382c42](https://github.com/morluto/rea/commit/8382c42e8b1da59334f1036e6f0fadc465afb246))
* **managed:** share structured MCP test calls ([#16615](https://github.com/morluto/rea/issues/16615)) ([c150d7e](https://github.com/morluto/rea/commit/c150d7ec66c5c33dcf69b6e02996d49a53942b4f))
* **maven:** share retained metadata Evidence assertions ([#16205](https://github.com/morluto/rea/issues/16205)) ([714f1a1](https://github.com/morluto/rea/commit/714f1a114495c39ad10eb1eeb2f462d764eae0eb))
* **mcp:** cancel analyze_javascript_application through an MCP client ([#16476](https://github.com/morluto/rea/issues/16476)) ([5919dc9](https://github.com/morluto/rea/commit/5919dc983ac68ddf5baae9913c92be384be070df))
* **mcp:** exercise real ZIP Zstandard refusals ([#16200](https://github.com/morluto/rea/issues/16200)) ([5a1515c](https://github.com/morluto/rea/commit/5a1515caa2608bb4fd187267cf81b8bfbbed03e2))
* **mcp:** follow the raw-binary recovery after an unrecognized header ([6e48fd5](https://github.com/morluto/rea/commit/6e48fd5ca291d9bd5b131f057678b3fe77aa437c))
* **mcp:** judge every site in the generated parity and first-contact sweeps ([#15499](https://github.com/morluto/rea/issues/15499)) ([419724e](https://github.com/morluto/rea/commit/419724e345de3422b8566f0badfbea1277bf092c))
* **mcp:** model target lifecycle sequences and scan Evidence for planted credentials ([#15382](https://github.com/morluto/rea/issues/15382)) ([02aa23a](https://github.com/morluto/rea/commit/02aa23afbc5dbaca27c8e413c1c6f5003600c64c))
* **mcp:** remove stale first-contact exceptions ([#15482](https://github.com/morluto/rea/issues/15482)) ([4fbb76d](https://github.com/morluto/rea/commit/4fbb76ddaf3a4dc5d6306bbcc1a8ad7ae1aa87f8))
* **mcp:** reuse keyed archive tool success fixture ([#16365](https://github.com/morluto/rea/issues/16365)) ([66ab6d5](https://github.com/morluto/rea/commit/66ab6d5e72457c55f8823a9c8acfba31e23a8816))
* **mcp:** reuse package catalog tool rows fixture ([#16066](https://github.com/morluto/rea/issues/16066)) ([c2498b8](https://github.com/morluto/rea/commit/c2498b8c756b78fdc0ff0b6cf05e456d92041b62))
* **mcp:** reuse sensitive-count capture fixtures ([#15868](https://github.com/morluto/rea/issues/15868)) ([7cfbdb0](https://github.com/morluto/rea/commit/7cfbdb058b74910fda9206017e50f56b36ed53a5))
* **mcp:** reuse the retained-facts fixture ([#16920](https://github.com/morluto/rea/issues/16920)) ([e58ecb5](https://github.com/morluto/rea/commit/e58ecb5094a204ee28ea1120b0d0a04f6c951177))
* **mcp:** share artifact client setup ([#16234](https://github.com/morluto/rea/issues/16234)) ([01ebd15](https://github.com/morluto/rea/commit/01ebd15b6c4703438f8640c8ec44b94cbf71d2b9))
* **mcp:** share artifact comparison fixture setup ([#16162](https://github.com/morluto/rea/issues/16162)) ([2d9a339](https://github.com/morluto/rea/commit/2d9a339afd23172af33d2305cd45de52952e7746))
* **mcp:** share compact catalog summary fixtures ([#16882](https://github.com/morluto/rea/issues/16882)) ([5a706a2](https://github.com/morluto/rea/commit/5a706a2a3047d07391527218ebab2c6be0b66f01))
* **mcp:** share complete browser capture assertions ([#16520](https://github.com/morluto/rea/issues/16520)) ([56d2fc1](https://github.com/morluto/rea/commit/56d2fc1138699a2cd4d78c40b24437449b2d7fba))
* **mcp:** share evidence server handshake setup ([#16237](https://github.com/morluto/rea/issues/16237)) ([b3ad7ec](https://github.com/morluto/rea/commit/b3ad7ec381ec793381f9bb736513dad7d31ec03b))
* **mcp:** share full completion page fixtures ([#16668](https://github.com/morluto/rea/issues/16668)) ([f7642e8](https://github.com/morluto/rea/commit/f7642e83634622a9aedefd02c4480c96a01d7ee6))
* **mcp:** share global registration client fixtures ([#15690](https://github.com/morluto/rea/issues/15690)) ([89fbd96](https://github.com/morluto/rea/commit/89fbd96bb90fa15a9129aaba31696796c1512fc0))
* **mcp:** share held-prompt completion fixtures ([#16563](https://github.com/morluto/rea/issues/16563)) ([d7431cd](https://github.com/morluto/rea/commit/d7431cd005f36ed2378bf55f321d7103727759a6))
* **mcp:** share keyless bundle root expectations ([#17038](https://github.com/morluto/rea/issues/17038)) ([cd166fa](https://github.com/morluto/rea/commit/cd166fa5d0c666bc86a6624977d6a032c220a425))
* **mcp:** share LabVIEW retained page fixtures ([#16362](https://github.com/morluto/rea/issues/16362)) ([6cf887e](https://github.com/morluto/rea/commit/6cf887e72dae692955742908d6d6e78463aad2a0))
* **mcp:** share listed tool calls across view suites ([#15149](https://github.com/morluto/rea/issues/15149)) ([e72779b](https://github.com/morluto/rea/commit/e72779bb268a75445a3569717ef5a201d2082614))
* **mcp:** share output-schema client fixtures ([#16903](https://github.com/morluto/rea/issues/16903)) ([e40773b](https://github.com/morluto/rea/commit/e40773bbd397174530dc077c46df755da966884d))
* **mcp:** share paged catalog server fixtures ([#16496](https://github.com/morluto/rea/issues/16496)) ([97d6db3](https://github.com/morluto/rea/commit/97d6db35c981af21c814a137e0094244f4af90d0))
* **mcp:** share retained analysis view requests ([#16513](https://github.com/morluto/rea/issues/16513)) ([3c0edce](https://github.com/morluto/rea/commit/3c0edce2a9d6a4e266d8b9503b2e4595747abc70))
* **mcp:** share retained comparison integrity setup ([#16183](https://github.com/morluto/rea/issues/16183)) ([407cedc](https://github.com/morluto/rea/commit/407cedca98a0ac6a468c36135bb2949dafe6aa2e))
* **mcp:** share Rust report validation fixtures ([#16371](https://github.com/morluto/rea/issues/16371)) ([236655a](https://github.com/morluto/rea/commit/236655afe2ca3cf3b2c3758e81a854d5a4a9c845))
* **mcp:** share server result readers ([#15174](https://github.com/morluto/rea/issues/15174)) ([0460fb7](https://github.com/morluto/rea/commit/0460fb757a990d30233524a6dbce4d9fb1b17fea))
* **mcp:** share session inventory reads ([#17545](https://github.com/morluto/rea/issues/17545)) ([5d09201](https://github.com/morluto/rea/commit/5d092018161d5642339eea24471b4c586128b1b4))
* **mcp:** share source publication recovery setup ([#16203](https://github.com/morluto/rea/issues/16203)) ([b911b39](https://github.com/morluto/rea/commit/b911b391e8b4ec975ca3c8a545baaf0d831cb560))
* **mcp:** share source publication router fixtures ([#16526](https://github.com/morluto/rea/issues/16526)) ([e8ca68f](https://github.com/morluto/rea/commit/e8ca68f6371e36677ed950488dd5c8274ae115d5))
* **mcp:** share summary Evidence envelope fixtures ([#16982](https://github.com/morluto/rea/issues/16982)) ([d2ab2d3](https://github.com/morluto/rea/commit/d2ab2d3de48b0e15681ffebed29bb9ef34deba67))
* **mcp:** share the analysis settings ASAR fixture ([#16545](https://github.com/morluto/rea/issues/16545)) ([1fb434f](https://github.com/morluto/rea/commit/1fb434f637709543110f9f9417dbcbc779b7041e))
* **mcp:** share the recovery session status reader ([#17518](https://github.com/morluto/rea/issues/17518)) ([e888b1c](https://github.com/morluto/rea/commit/e888b1c276957e1c8075654810dbca634766e225))
* **mcp:** share web bundle view fixture calls ([#16352](https://github.com/morluto/rea/issues/16352)) ([80108ae](https://github.com/morluto/rea/commit/80108ae89e6df3ee5a979ac22329f5c9c60ec287))
* **mcp:** verify canonical EVM detail guidance ([#16843](https://github.com/morluto/rea/issues/16843)) ([7885379](https://github.com/morluto/rea/commit/78853792fbf8a5ed036127802105f923302c80ac))
* **media:** share coverage limitation assertions ([#17367](https://github.com/morluto/rea/issues/17367)) ([ee10249](https://github.com/morluto/rea/commit/ee102492d1c62c4a522d5092fcd29dab6eea42c1))
* **mega-drive:** share refusal reader setup ([#16144](https://github.com/morluto/rea/issues/16144)) ([db25a43](https://github.com/morluto/rea/commit/db25a43c97545a22f73238dace4cb727c4eb8934))
* **mips:** share an in-memory ELF metadata reader ([#16787](https://github.com/morluto/rea/issues/16787)) ([0d8d45a](https://github.com/morluto/rea/commit/0d8d45a16c6a5840ac679d9e8b7ed67167763667))
* **mips:** share endian writers for ELF fixtures ([#16942](https://github.com/morluto/rea/issues/16942)) ([2ce38c0](https://github.com/morluto/rea/commit/2ce38c0cd0e9e641b8effddef80535aedf7f86d5))
* **model:** reuse empty GGUF fixture bytes ([#17325](https://github.com/morluto/rea/issues/17325)) ([b78b0b0](https://github.com/morluto/rea/commit/b78b0b0cb5e9b09f9610ae1d5ab5bb4a24841112))
* **model:** share cancellation read spy ([#15782](https://github.com/morluto/rea/issues/15782)) ([34abfa1](https://github.com/morluto/rea/commit/34abfa167c366bd9cc0fe5dd952b32247220bbbe))
* **model:** share header inspection fixture setup ([#17208](https://github.com/morluto/rea/issues/17208)) ([47655f9](https://github.com/morluto/rea/commit/47655f94c273ab0bc280033fe253a84131b07618))
* **model:** share model Evidence view assertions ([#15866](https://github.com/morluto/rea/issues/15866)) ([190fe62](https://github.com/morluto/rea/commit/190fe6275d92ea7245983489379bce35bf6740c0))
* **model:** share model header fixture reads ([#15929](https://github.com/morluto/rea/issues/15929)) ([911cbf9](https://github.com/morluto/rea/commit/911cbf9142e0a26f77c0561dad67fe519ea9bb81))
* **n64:** reuse the artifact reader fixture ([#15471](https://github.com/morluto/rea/issues/15471)) ([14b006a](https://github.com/morluto/rea/commit/14b006a5175fd1f94e624edb6240da7fa74f9cfc))
* **nativeaot:** share PE parser fixture setup ([#16396](https://github.com/morluto/rea/issues/16396)) ([7629b1a](https://github.com/morluto/rea/commit/7629b1aadabd932bb6ad05562edccc5bef535ce4))
* **native:** change the Mach-O source size when simulating a mutation ([#15798](https://github.com/morluto/rea/issues/15798)) ([044f330](https://github.com/morluto/rea/commit/044f3309a8b89c703528488d65af41410baadaae))
* **native:** give the unaligned FAT slice case its spare byte explicitly ([0bfff49](https://github.com/morluto/rea/commit/0bfff49176c0df91947f574c77f3dc6bb7bd19f0)), refs [#15534](https://github.com/morluto/rea/issues/15534)
* **native:** reuse the analysis view projection fixture ([#16957](https://github.com/morluto/rea/issues/16957)) ([aa70cd6](https://github.com/morluto/rea/commit/aa70cd60c52b01b073df3858b9661d69e1b77f3e))
* **native:** share dispatch environment fixtures ([#16357](https://github.com/morluto/rea/issues/16357)) ([059f129](https://github.com/morluto/rea/commit/059f12937787933db2b63c4f56da0fd85479b2ab))
* **native:** share dossier comparison fixtures ([#17153](https://github.com/morluto/rea/issues/17153)) ([8c6af2c](https://github.com/morluto/rea/commit/8c6af2c9c759a1fb3414741a60b075160a42aa53))
* **native:** share ELF text initializer expectations ([#16635](https://github.com/morluto/rea/issues/16635)) ([41c3963](https://github.com/morluto/rea/commit/41c3963cff16097a5510884427b6b67d834f8314))
* **native:** share empty Swift dispatch coverage fixtures ([#16473](https://github.com/morluto/rea/issues/16473)) ([803ec4a](https://github.com/morluto/rea/commit/803ec4aca8a8168f6387b10b1f644ba2a5c6097a))
* **native:** share function body entry fixtures ([#17329](https://github.com/morluto/rea/issues/17329)) ([eed1102](https://github.com/morluto/rea/commit/eed11027e908efe77f518fce8b99d687b950b901))
* **native:** share Objective-C dispatch projection fixtures ([#15892](https://github.com/morluto/rea/issues/15892)) ([65b4706](https://github.com/morluto/rea/commit/65b4706819762a06d4d81c0f349b3ab7fbf1a8eb))
* **native:** share successful export report fixtures ([#16196](https://github.com/morluto/rea/issues/16196)) ([f0e6a76](https://github.com/morluto/rea/commit/f0e6a766f6042160084712dd8f214c4334b515ff))
* **native:** share unsigned wrapped 32-bit fixture writes ([#16986](https://github.com/morluto/rea/issues/16986)) ([d1ff1a0](https://github.com/morluto/rea/commit/d1ff1a070a6625d12f6b09899874dbcf317bee65))
* **nds:** share directory-chain fixture ([#15480](https://github.com/morluto/rea/issues/15480)) ([43e69a3](https://github.com/morluto/rea/commit/43e69a39845917381e0b1c36aa3ad12f4d0ad751))
* **nib:** share registered object fixture tables ([#16350](https://github.com/morluto/rea/issues/16350)) ([655e939](https://github.com/morluto/rea/commit/655e939d6e73f65b43292fbaaaf36c4a0fe029a8))
* **node-sea:** reuse CLI artifact inspection helper ([#17255](https://github.com/morluto/rea/issues/17255)) ([b4c3229](https://github.com/morluto/rea/commit/b4c3229cf436a76c73c259f799723e61c3303356))
* **ntfs:** reuse resident attribute fixture ([#15556](https://github.com/morluto/rea/issues/15556)) ([fa1970f](https://github.com/morluto/rea/commit/fa1970fd7883f413cc14970f06443c8c6327e992))
* **ntfs:** share empty journal MFT record fixture ([#16211](https://github.com/morluto/rea/issues/16211)) ([523bb18](https://github.com/morluto/rea/commit/523bb18d890694a5315e8969c5fc8a779116ab54))
* **nuget:** share default parser fixture inputs ([#16797](https://github.com/morluto/rea/issues/16797)) ([a102106](https://github.com/morluto/rea/commit/a1021066e1c331a132123d1745087c00a58e7b6e))
* **nuget:** share parser report fixture ([#15851](https://github.com/morluto/rea/issues/15851)) ([3f4e24b](https://github.com/morluto/rea/commit/3f4e24bced143e6bb261d4269f18dd39e23c128f))
* **nuget:** share related nuspec fixture setup ([#17288](https://github.com/morluto/rea/issues/17288)) ([bb6afc4](https://github.com/morluto/rea/commit/bb6afc43b0fb753dd8738e6aa1bc43350d1768d9))
* **objc:** share class request fixtures ([#17464](https://github.com/morluto/rea/issues/17464)) ([ddd84d0](https://github.com/morluto/rea/commit/ddd84d0cdd5da5e0ab51471096643075aba0a12f))
* **oci:** reuse the index fixture serializer ([#17051](https://github.com/morluto/rea/issues/17051)) ([f1c2f02](https://github.com/morluto/rea/commit/f1c2f02657e4857e9c0bd3bb6d7b430ef5b4dd04))
* **oci:** share descriptor budget refusal assertions ([#15159](https://github.com/morluto/rea/issues/15159)) ([39fa511](https://github.com/morluto/rea/commit/39fa51184d595336dd1e8dcd9e78fd1076dc6565))
* **oci:** share fixture manifest index updates ([#17365](https://github.com/morluto/rea/issues/17365)) ([3c25661](https://github.com/morluto/rea/commit/3c25661f736d8ebfbe0cc9cecc94f9d6e2d37b18))
* **oci:** share image fixture serialization ([#16177](https://github.com/morluto/rea/issues/16177)) ([4fd6518](https://github.com/morluto/rea/commit/4fd6518d0b8bcf59f756035d763f012745bdc473))
* **oci:** share image-layout service fixtures ([#16270](https://github.com/morluto/rea/issues/16270)) ([4f5a01e](https://github.com/morluto/rea/commit/4f5a01e7b4c11ee96d9184fda8b0a24a28e3f0de))
* **oci:** share index fixture reads ([#16328](https://github.com/morluto/rea/issues/16328)) ([dd20f6d](https://github.com/morluto/rea/commit/dd20f6d42b490c119ec9aa476e7938bce8484e9c))
* **oci:** share layout fixture parser input ([#16806](https://github.com/morluto/rea/issues/16806)) ([3b5bf2d](https://github.com/morluto/rea/commit/3b5bf2d49356c93617382d003a9b1d60fc124015))
* **oci:** share malformed config finding fixtures ([#17112](https://github.com/morluto/rea/issues/17112)) ([4de5ac3](https://github.com/morluto/rea/commit/4de5ac3df3b42fd4fed3d2b92a713f63c50cc48d))
* **oci:** share manifest descriptor fixtures ([#16553](https://github.com/morluto/rea/issues/16553)) ([9b9bc9d](https://github.com/morluto/rea/commit/9b9bc9d08215a3608694b7c24d5e6360d0e7c856))
* **ogg:** reuse Opus packet fixtures ([#15788](https://github.com/morluto/rea/issues/15788)) ([bdab4b8](https://github.com/morluto/rea/commit/bdab4b8565cbb207bf3f70566e3cfaf81a27b38c))
* **package:** reuse XZ plugin lock entries ([#16086](https://github.com/morluto/rea/issues/16086)) ([2e49b46](https://github.com/morluto/rea/commit/2e49b469e95b88fa7d0e2e9f1bf54ad0d0f87dcf))
* **packages:** reuse late cancellation evidence fixture ([#15720](https://github.com/morluto/rea/issues/15720)) ([449fef2](https://github.com/morluto/rea/commit/449fef2c03be551ce0e4a32f6ff5beb823f320e8))
* **pcap:** share DNS address query fixtures ([#17106](https://github.com/morluto/rea/issues/17106)) ([fbdf8ce](https://github.com/morluto/rea/commit/fbdf8ce8121dea0128f2e25100cc8a8051731afa))
* **pcap:** share empty capture fixture fields ([#15707](https://github.com/morluto/rea/issues/15707)) ([c40e85a](https://github.com/morluto/rea/commit/c40e85a9cf39edf095e4572132c5a0b1b6dcd4a0))
* **pe:** share named resource fixtures ([#16267](https://github.com/morluto/rea/issues/16267)) ([ee85bd9](https://github.com/morluto/rea/commit/ee85bd9b8fdec669d14de1e2d481ad10bfd7047c))
* **pi:** share empty-environment registration reads ([#16893](https://github.com/morluto/rea/issues/16893)) ([09b2812](https://github.com/morluto/rea/commit/09b2812cf3ebf0d2eaa0da7ae3029372d5aa6910))
* **pi:** share registration JSON fixture writes ([#15883](https://github.com/morluto/rea/issues/15883)) ([996ab21](https://github.com/morluto/rea/commit/996ab21e101b2c51fc557b8688bb5dda18895691))
* **playwright:** share trace decoder resource scopes ([#15995](https://github.com/morluto/rea/issues/15995)) ([6e689d2](https://github.com/morluto/rea/commit/6e689d262790faed797b29c0c75b21dc650ba2ee))
* **plist:** reuse binary object table fixtures ([#15584](https://github.com/morluto/rea/issues/15584)) ([823981d](https://github.com/morluto/rea/commit/823981d1c5c982c02765c23dc93c3301f513bb94))
* **plist:** reuse the number projection plan fixture ([#16779](https://github.com/morluto/rea/issues/16779)) ([86a77f2](https://github.com/morluto/rea/commit/86a77f2c0f36fb13d413bed0d7e43166f369b522))
* **plist:** share native CLI fixture invocations ([#16310](https://github.com/morluto/rea/issues/16310)) ([d5ed402](https://github.com/morluto/rea/commit/d5ed402722b95af0dd9e9d30bf27a6f8b5459134))
* **plist:** share the signed Int64 fixture encoder ([#16951](https://github.com/morluto/rea/issues/16951)) ([47443f4](https://github.com/morluto/rea/commit/47443f4c640e320ff3d828cc55b5ac6e951b65e4))
* **plist:** share XML fallback fixtures ([#17042](https://github.com/morluto/rea/issues/17042)) ([44ca712](https://github.com/morluto/rea/commit/44ca7128c0e445289dacc27ed754c2010a4bac3b))
* **png:** share chunk encoding across image fixtures ([#16347](https://github.com/morluto/rea/issues/16347)) ([a0d9275](https://github.com/morluto/rea/commit/a0d9275951514da19c85b89f6dcbac2ea3ff3e8e))
* **png:** share screenshot comparison fixture setup ([#16836](https://github.com/morluto/rea/issues/16836)) ([9c898c8](https://github.com/morluto/rea/commit/9c898c8fdf14bc764cf9fc7e2e8c97f9025f417c))
* **png:** share visual diff fixture assembly ([#15906](https://github.com/morluto/rea/issues/15906)) ([b769284](https://github.com/morluto/rea/commit/b769284c8c261fe7c03a7c0d9be3d74606bcf3b5))
* **process:** remove duplicate pre-stat cancellation case ([#17551](https://github.com/morluto/rea/issues/17551)) ([b886f29](https://github.com/morluto/rea/commit/b886f29fa9b264916f7e74d13b7c7bae346dd121))
* **process:** share detached descendant token fixtures ([#17535](https://github.com/morluto/rea/issues/17535)) ([7a9d492](https://github.com/morluto/rea/commit/7a9d4924a0ab1a7027dc55376e5e099a4df07887))
* **process:** share directory close failure fixture ([#16497](https://github.com/morluto/rea/issues/16497)) ([5849d41](https://github.com/morluto/rea/commit/5849d4182e967e0715d578feadfc4b2d8c7896aa))
* **process:** share native observation fixtures ([#17534](https://github.com/morluto/rea/issues/17534)) ([621f302](https://github.com/morluto/rea/commit/621f3027a0e0eed70400978f79a6aacb3030a8d8))
* **process:** share preparation timeout fixtures ([#17546](https://github.com/morluto/rea/issues/17546)) ([96b52b8](https://github.com/morluto/rea/commit/96b52b8618e810aff173dc6533e877a744f24d44))
* **process:** share recorded finalization fixtures ([#16599](https://github.com/morluto/rea/issues/16599)) ([de21915](https://github.com/morluto/rea/commit/de219154c6a3e11f47271b59cc96ba93879717b8))
* **process:** share the bounded normalizer fixture ([#17530](https://github.com/morluto/rea/issues/17530)) ([c7d7814](https://github.com/morluto/rea/commit/c7d7814fe4bae87d596ef85e8ea9a389d6cb63d2))
* **process:** share V8 heap exhaustion snapshots ([#15769](https://github.com/morluto/rea/issues/15769)) ([2e8babb](https://github.com/morluto/rea/commit/2e8babb23a3eb1445e47958e259af9916af78a67))
* **protobuf:** reuse frozen capture projection fixtures ([#16069](https://github.com/morluto/rea/issues/16069)) ([0152b21](https://github.com/morluto/rea/commit/0152b2195cf59f85dd969af4fd29dc1c6ffb8448))
* **protobuf:** share HAR record request fixtures ([#15767](https://github.com/morluto/rea/issues/15767)) ([142bc62](https://github.com/morluto/rea/commit/142bc6247126a27b2fa4b577b59bba2963ecb9e5))
* **providers:** assert exact cancellation, cleanup and identity facts ([#15378](https://github.com/morluto/rea/issues/15378)) ([87fca13](https://github.com/morluto/rea/commit/87fca13536fb5191f21c2558c8769f16f0e47b7f))
* **providers:** assert the specific refusal behind each bare toThrow ([#15528](https://github.com/morluto/rea/issues/15528)) ([9fabd03](https://github.com/morluto/rea/commit/9fabd0323f6b47a89d35eab41e4ddb5f56e68db4))
* **providers:** name the refusal behind bare toThrow assertions ([#15525](https://github.com/morluto/rea/issues/15525)) ([182cca1](https://github.com/morluto/rea/commit/182cca1cbebf65bbf4814622eab5c67704937816))
* **providers:** share effect declarations for inert fixtures ([#15204](https://github.com/morluto/rea/issues/15204)) ([4766b20](https://github.com/morluto/rea/commit/4766b20a1ea64bd8bd57f272ece9ab65c3943f16))
* **pyc:** share bytecode artifact fixtures ([#17352](https://github.com/morluto/rea/issues/17352)) ([9db36ae](https://github.com/morluto/rea/commit/9db36ae19d4379842f838eddb219414747d23cf7))
* **pyinstaller:** reuse interned PYZ fixture builder ([#15617](https://github.com/morluto/rea/issues/15617)) ([f8ed8c7](https://github.com/morluto/rea/commit/f8ed8c70af259eeefd3d5aa48fc9912f6011c819))
* **pyinstaller:** share stored data member fixtures ([#17082](https://github.com/morluto/rea/issues/17082)) ([9aa48b0](https://github.com/morluto/rea/commit/9aa48b05b884bf05ccd9a5680bda8d8833d89535))
* **pyinstaller:** share stored PYZ member fixtures ([#15643](https://github.com/morluto/rea/issues/15643)) ([a3a57ef](https://github.com/morluto/rea/commit/a3a57ef998c990a546767e0692012940063b858b))
* **python:** reuse the marshal small tuple fixture ([#16975](https://github.com/morluto/rea/issues/16975)) ([cf1d2c0](https://github.com/morluto/rea/commit/cf1d2c0f932bc4c8afe23d1f6c0d6f609d036d39))
* **python:** share bytecode provider fixtures ([#16376](https://github.com/morluto/rea/issues/16376)) ([ee7ef5d](https://github.com/morluto/rea/commit/ee7ef5da47d5a53d572a0c38e3ab739123b0bbe3))
* **python:** share pyc code fixture construction ([#15652](https://github.com/morluto/rea/issues/15652)) ([caf4550](https://github.com/morluto/rea/commit/caf4550b42a2adaa9bbede7ff9938a94e292e89a))
* **python:** share signed 64-bit marshal constants ([#16945](https://github.com/morluto/rea/issues/16945)) ([a0c836d](https://github.com/morluto/rea/commit/a0c836d6193101d94c49f506be6ff0d38ae01894))
* read project registrations on the host platform and assert every unchanged loader history ([#15520](https://github.com/morluto/rea/issues/15520)) ([38215cd](https://github.com/morluto/rea/commit/38215cdf5b8651fd0ffe87ee859602996ba25b2f))
* **readiness:** reuse the second obligation fixture ([#16071](https://github.com/morluto/rea/issues/16071)) ([9fd0a88](https://github.com/morluto/rea/commit/9fd0a881233e97809817440813f2617bde97a6ba))
* **reconstruction:** share coverage fixture defaults ([#15935](https://github.com/morluto/rea/issues/15935)) ([500e9e5](https://github.com/morluto/rea/commit/500e9e5fdc85cb1722e3eb06be5f13fb6ffe2373))
* **reconstruction:** share pseudocode unknown fixtures ([#16123](https://github.com/morluto/rea/issues/16123)) ([83f9567](https://github.com/morluto/rea/commit/83f95677392fc5ff3d080d6f9af9a52290124ad2))
* **reconstruction:** share semantic request graph fixtures ([#16132](https://github.com/morluto/rea/issues/16132)) ([2ed23f3](https://github.com/morluto/rea/commit/2ed23f31bbd9a36af4747e9cde9d987630c3a2c1))
* **reconstruction:** share unchanged comparison summaries ([#17030](https://github.com/morluto/rea/issues/17030)) ([2e583f0](https://github.com/morluto/rea/commit/2e583f0b607c17c5857e22521bf57d386dfa28ac))
* **redaction:** pin overlap, failure, marker-join and header-case redaction ([#15390](https://github.com/morluto/rea/issues/15390)) ([2375aca](https://github.com/morluto/rea/commit/2375aca0aadbcd067f48f6445c3eb4ae8e4367d6))
* **reference-source:** share file entry fixtures ([#16099](https://github.com/morluto/rea/issues/16099)) ([64fcc7f](https://github.com/morluto/rea/commit/64fcc7f65fd57fb36bf2a32415b5ea15c3109fd7))
* **reference:** share cancellable import fixtures ([#17454](https://github.com/morluto/rea/issues/17454)) ([3aa1ff8](https://github.com/morluto/rea/commit/3aa1ff8160e7dbeeaf1628682dbb9e578cbb109f))
* **reference:** share Git identity expectations ([#17190](https://github.com/morluto/rea/issues/17190)) ([11cb967](https://github.com/morluto/rea/commit/11cb967d329e3836eaa17eb4d9589a66c4dc1e29))
* **reference:** share source relationship fixtures ([#17148](https://github.com/morluto/rea/issues/17148)) ([bd110e4](https://github.com/morluto/rea/commit/bd110e475299cf28df3e65fa2ef45535602c4f60))
* **reference:** share successful source read fixtures ([#15927](https://github.com/morluto/rea/issues/15927)) ([b25f05e](https://github.com/morluto/rea/commit/b25f05e886d2c8a8907274abc70f2cd40790c6b8))
* **reference:** share uncounted source read fixtures ([#17023](https://github.com/morluto/rea/issues/17023)) ([0623b0d](https://github.com/morluto/rea/commit/0623b0dca7e22341b94400043db71b54cffc9437))
* **release-exposure:** share directory target fixtures ([#17476](https://github.com/morluto/rea/issues/17476)) ([424dd44](https://github.com/morluto/rea/commit/424dd4406dc37ef8d0de06a9f036b85093a88ff6))
* **release:** share checkpoint migration fixtures ([#16521](https://github.com/morluto/rea/issues/16521)) ([ce43425](https://github.com/morluto/rea/commit/ce43425191b987d54d017ce7dcb7af4b42f11f04))
* **release:** share manifest check fixtures ([#16505](https://github.com/morluto/rea/issues/16505)) ([76cb7f3](https://github.com/morluto/rea/commit/76cb7f37e751c3ec9ccdb8c7201bb2f253059a62))
* **release:** share proposal GitHub fixture setup ([#17274](https://github.com/morluto/rea/issues/17274)) ([67359c2](https://github.com/morluto/rea/commit/67359c2b1acd6cf6517a7a4cca7af0c74d9bda09))
* **release:** share proposal sleep spy setup ([#17209](https://github.com/morluto/rea/issues/17209)) ([5536e04](https://github.com/morluto/rea/commit/5536e0443ab5551f1216ca64b0fd6ac2749f4fb6))
* **release:** share publication verification fixture calls ([#15954](https://github.com/morluto/rea/issues/15954)) ([e59e558](https://github.com/morluto/rea/commit/e59e5589931a6901cbc477a48d77bfc3d49d2399))
* **release:** share workflow step command fixtures ([#16618](https://github.com/morluto/rea/issues/16618)) ([98f5910](https://github.com/morluto/rea/commit/98f5910898909755574d8e4f0a25a174e581d3ad))
* require a matcher for every toThrow assertion ([#15577](https://github.com/morluto/rea/issues/15577)) ([6991e73](https://github.com/morluto/rea/commit/6991e735a27e5c6bcf19483f9968ac2ecd4e308a))
* **resources:** reuse artifact lease owner fixture ([#16022](https://github.com/morluto/rea/issues/16022)) ([616005e](https://github.com/morluto/rea/commit/616005e7c5cc58841f299f6dcaf363b512a3f2b0))
* **resources:** reuse bundle cleanup promise fixtures ([#15715](https://github.com/morluto/rea/issues/15715)) ([35a4370](https://github.com/morluto/rea/commit/35a43708bfa33c97bdb9e9da2e1fa6a7942eb241))
* reuse the artifact comparison fixture for FIT ([#16926](https://github.com/morluto/rea/issues/16926)) ([fc99468](https://github.com/morluto/rea/commit/fc9946838e71af3a3c9534d53369bfa35674e685))
* **rom:** share Mega Drive decode fixtures ([#16402](https://github.com/morluto/rea/issues/16402)) ([e8bad47](https://github.com/morluto/rea/commit/e8bad4744addaf0f11a7d869cfee28f7310dfaa9))
* **runtime:** assert exact device effects, limitations and cleanup resources ([#15380](https://github.com/morluto/rea/issues/15380)) ([44d3658](https://github.com/morluto/rea/commit/44d3658e4aad9322e5ab592e137cff6c32b8e5e4))
* **rust:** reuse the package paging fixture ([#16079](https://github.com/morluto/rea/issues/16079)) ([be815bb](https://github.com/morluto/rea/commit/be815bbd4da44e43947c1f3ed9020ad53e87a1cc))
* **rust:** share binary service fixture setup ([#16241](https://github.com/morluto/rea/issues/16241)) ([28dcb84](https://github.com/morluto/rea/commit/28dcb8478a5772fbb2870b4590f058e0743dc97a))
* **rust:** share CLI inspection success fixtures ([#17470](https://github.com/morluto/rea/issues/17470)) ([d53daca](https://github.com/morluto/rea/commit/d53daca06042f09e7eb7e0170d6b46164135d8c7))
* **schema:** reuse AJV 2020 validator fixtures ([#17120](https://github.com/morluto/rea/issues/17120)) ([99bbbc1](https://github.com/morluto/rea/commit/99bbbc1c48f4b2fc6d926db78aac759a7ff608a7))
* **schema:** share advertised-budget fixtures ([#16891](https://github.com/morluto/rea/issues/16891)) ([9f8a563](https://github.com/morluto/rea/commit/9f8a5633b06376c5a9b9437eab1c5ce93c447fc5))
* **schemas:** share dialect union fixture branches ([#17284](https://github.com/morluto/rea/issues/17284)) ([877c6e0](https://github.com/morluto/rea/commit/877c6e094acc387def0d6c402de97681ebde8909))
* **schemas:** share inline alternative size fixtures ([#17276](https://github.com/morluto/rea/issues/17276)) ([e3ebe72](https://github.com/morluto/rea/commit/e3ebe7235eb3143665679ffad97727f08af31bdc))
* **search:** share predicate input fixtures ([#16275](https://github.com/morluto/rea/issues/16275)) ([8038e8e](https://github.com/morluto/rea/commit/8038e8e0efabdec9914b81170d27b6d05b3dd913))
* **server:** share tool catalog message fixtures ([#16492](https://github.com/morluto/rea/issues/16492)) ([5bf3586](https://github.com/morluto/rea/commit/5bf3586b8a3fa8293f09b020d6037a564290eb62))
* **session:** share bundle resource fixture responses ([#17525](https://github.com/morluto/rea/issues/17525)) ([a487e8f](https://github.com/morluto/rea/commit/a487e8f92888251063cf199fe3e119420ba1b57e))
* **settings:** fail analysis settings setup steps with the refusal ([#15704](https://github.com/morluto/rea/issues/15704)) ([7547407](https://github.com/morluto/rea/commit/75474075c46a7b6d9529265eb4ed5986fd796825))
* **settings:** refuse an unknown operation through MCP ([1eb6b08](https://github.com/morluto/rea/commit/1eb6b081750ff7230c030df78d1192dcc697ba0f))
* **setup:** cover shared Copilot CLI project configuration ([#15275](https://github.com/morluto/rea/issues/15275)) ([a8fa921](https://github.com/morluto/rea/commit/a8fa92107cb6dabe7aa83000d4f812b8ba3f7314))
* **setup:** declare ownership in Hermes CLI fixtures ([#15277](https://github.com/morluto/rea/issues/15277)) ([ea2db35](https://github.com/morluto/rea/commit/ea2db355a56b3bac8564512bd542df22647f336f))
* **setup:** give the aliased Hermes fixture entry a tool timeout ([#15416](https://github.com/morluto/rea/issues/15416)) ([3bc9cfc](https://github.com/morluto/rea/commit/3bc9cfc379975796d2e390aee663e1d6bd6c4316))
* **setup:** remove PATH assumptions from launcher fixtures ([#15282](https://github.com/morluto/rea/issues/15282)) ([b3cf255](https://github.com/morluto/rea/commit/b3cf255894245aea3918f95736764a40b3ec8f29))
* **setup:** reuse Cline setup helpers ([#15773](https://github.com/morluto/rea/issues/15773)) ([d8f79e1](https://github.com/morluto/rea/commit/d8f79e1122360633f91f41a2b378c9a0d107acb0))
* **setup:** reuse project registration fixtures ([#15476](https://github.com/morluto/rea/issues/15476)) ([93cc3d3](https://github.com/morluto/rea/commit/93cc3d357a07773ab905bdf25145ce2abed04b04))
* **setup:** reuse Windows npm shim fixtures ([#15587](https://github.com/morluto/rea/issues/15587)) ([5d7a342](https://github.com/morluto/rea/commit/5d7a3422ae6f0b105311fed4eb0b36a3e20fd341))
* **setup:** share capacity-test registration setup ([#16991](https://github.com/morluto/rea/issues/16991)) ([7800883](https://github.com/morluto/rea/commit/78008836dc8b98df4582f5c826d3959bc4b8a6dd))
* **setup:** share Claude Desktop enumeration probes ([#17526](https://github.com/morluto/rea/issues/17526)) ([23e954a](https://github.com/morluto/rea/commit/23e954ac98c2aaf604c009fae45c33d63b84ffce))
* **setup:** share client descriptor fixtures ([#16103](https://github.com/morluto/rea/issues/16103)) ([48cb818](https://github.com/morluto/rea/commit/48cb8187c8ca5bff264cf2edd162a1bb19398a88))
* **setup:** share configuration transaction fixtures ([#17414](https://github.com/morluto/rea/issues/17414)) ([c10a94b](https://github.com/morluto/rea/commit/c10a94bea7e20cbcf28eecd9fb5f70b6b72d801d))
* **setup:** share Cursor client descriptors ([#16566](https://github.com/morluto/rea/issues/16566)) ([042f330](https://github.com/morluto/rea/commit/042f3308f63b2f07b561cc9a3c0db65c551954bd))
* **setup:** share Cursor conflict fixtures ([#17032](https://github.com/morluto/rea/issues/17032)) ([16fedbc](https://github.com/morluto/rea/commit/16fedbc1b0a07e095b3540a651085ade2930eec9))
* **setup:** share default DSH configuration fixture ([#17404](https://github.com/morluto/rea/issues/17404)) ([e666e95](https://github.com/morluto/rea/commit/e666e9533b5b3f37e61755892b221d93b2213314))
* **setup:** share Goose registration fixtures ([#17528](https://github.com/morluto/rea/issues/17528)) ([1f8897f](https://github.com/morluto/rea/commit/1f8897fecd742d99a254ab7cf9deace06e87e830))
* **setup:** share Hermes setup argument fixtures ([#16523](https://github.com/morluto/rea/issues/16523)) ([6195b3d](https://github.com/morluto/rea/commit/6195b3d66bc45e1656813508b640dc52ff397eb0))
* **setup:** share Pi project status expectations ([#17513](https://github.com/morluto/rea/issues/17513)) ([bad6111](https://github.com/morluto/rea/commit/bad611131c8aafcf68084ace7191d3908d398921))
* **setup:** share provider settings registration fixtures ([#17060](https://github.com/morluto/rea/issues/17060)) ([ff1a68d](https://github.com/morluto/rea/commit/ff1a68da13e87120b6cfa59f2b7f0f3a2a1d6eb4))
* **setup:** share stdio configuration fixtures ([#16971](https://github.com/morluto/rea/issues/16971)) ([e140114](https://github.com/morluto/rea/commit/e14011421bf1a9678a8beab70ca8aad5317fc7db))
* **setup:** share supported Ubuntu fixtures ([#17027](https://github.com/morluto/rea/issues/17027)) ([9c698f2](https://github.com/morluto/rea/commit/9c698f2ac2850aa9e57651595c83ef5633118523))
* **setup:** share the test-owned home runner ([#15468](https://github.com/morluto/rea/issues/15468)) ([123f357](https://github.com/morluto/rea/commit/123f35749af127b6220fc7d3216df94d497c310f))
* **setup:** share Vibe registration status fixtures ([#16605](https://github.com/morluto/rea/issues/16605)) ([941f9d3](https://github.com/morluto/rea/commit/941f9d30740ac5145a9d7874f72411fbe8afe234))
* **setup:** use owned launchers in uninstall fixtures ([#15296](https://github.com/morluto/rea/issues/15296)) ([fcdb137](https://github.com/morluto/rea/commit/fcdb1371205c576b1c0300066a7f44aeb20f7110))
* share artifact entry and coverage collection ([#16937](https://github.com/morluto/rea/issues/16937)) ([f97e823](https://github.com/morluto/rea/commit/f97e823e7d4cc5ad008001b2447c2ac0a9568366))
* share the cooperative iterator completion helper ([#16923](https://github.com/morluto/rea/issues/16923)) ([3314cf2](https://github.com/morluto/rea/commit/3314cf250d2475c3f7a1cbc516584c6a9967380b))
* share unrelated TOML value assertions ([#16928](https://github.com/morluto/rea/issues/16928)) ([2ee94d4](https://github.com/morluto/rea/commit/2ee94d4a18ec77d0ef8271cc26390ff83d549429))
* **skills:** share manifest metadata fixtures ([#17344](https://github.com/morluto/rea/issues/17344)) ([7b8f6a6](https://github.com/morluto/rea/commit/7b8f6a6623ac03c389ec3738e666639bdd0267d4))
* **snapshot:** reuse cached execution fixtures ([#16031](https://github.com/morluto/rea/issues/16031)) ([372be8c](https://github.com/morluto/rea/commit/372be8c5d0840c5ad1388c4b66679ba6d12d232a))
* **snapshot:** share procedure cache fixtures ([#17109](https://github.com/morluto/rea/issues/17109)) ([b495bfc](https://github.com/morluto/rea/commit/b495bfcd1d50db25290e65cfd84ecb6a0a9fac43))
* **sourcemaps:** share flat source map fixtures ([#16726](https://github.com/morluto/rea/issues/16726)) ([1e1d1b3](https://github.com/morluto/rea/commit/1e1d1b3f9372acd94ed0574a38598c2374071e99))
* **sqlite:** share catalog selection fixtures ([#17099](https://github.com/morluto/rea/issues/17099)) ([9536c19](https://github.com/morluto/rea/commit/9536c1983604c83eab5b81254faf86de2c92ebec))
* **sqlite:** share CLI fixture options ([#17197](https://github.com/morluto/rea/issues/17197)) ([482ffeb](https://github.com/morluto/rea/commit/482ffeb9bf60badbf2060ba3d88a26197a416913))
* **sqlite:** share exact schema-name parity assertions ([#15877](https://github.com/morluto/rea/issues/15877)) ([9df3dd2](https://github.com/morluto/rea/commit/9df3dd2fbab4d1ec568284c7e0d5ef05041d1a71))
* **sqlite:** share inspection fixture requests ([#16119](https://github.com/morluto/rea/issues/16119)) ([58a2256](https://github.com/morluto/rea/commit/58a22567423d42e0d477e32547f89216d80ad250))
* **sqlite:** share row assertion projection ([#16817](https://github.com/morluto/rea/issues/16817)) ([3b690f6](https://github.com/morluto/rea/commit/3b690f65233ccc1d914ed9eac2074913da5d9013))
* **sqlite:** share short-lived database fixtures ([#16737](https://github.com/morluto/rea/issues/16737)) ([76fb4f1](https://github.com/morluto/rea/commit/76fb4f1850d550fe204a6932983c2bd5121b9518))
* **svd:** assert the inheritance measurement bound ([#17353](https://github.com/morluto/rea/issues/17353)) ([fa83020](https://github.com/morluto/rea/commit/fa83020b60ce32ab0af14f40b5acc6471f33eb1c))
* **swift:** reuse witness table fixture maps ([#16055](https://github.com/morluto/rea/issues/16055)) ([cadaa42](https://github.com/morluto/rea/commit/cadaa428b8ce6a882ef8f2ddd3969438cde27102))
* **swift:** share nominal declaration fixtures ([#16659](https://github.com/morluto/rea/issues/16659)) ([65f18c4](https://github.com/morluto/rea/commit/65f18c4ca79df4331d6160185c7e2967f5c26fc4))
* **swift:** share relative pointer fixtures ([#16308](https://github.com/morluto/rea/issues/16308)) ([958864a](https://github.com/morluto/rea/commit/958864a2ac3c34348090bb12f36c759559f9b169))
* **systemd:** share journal scan setup ([#16125](https://github.com/morluto/rea/issues/16125)) ([32cbb5e](https://github.com/morluto/rea/commit/32cbb5e5c05ddb55d3206c5162348fa060ae5384))
* **targets:** share single-architecture fixtures ([#16642](https://github.com/morluto/rea/issues/16642)) ([a689605](https://github.com/morluto/rea/commit/a6896054e73f7db1d82eba03a379efb74db14d40))
* **tar:** share GNU long-name fixture members ([#17016](https://github.com/morluto/rea/issues/17016)) ([3f9f6fc](https://github.com/morluto/rea/commit/3f9f6fce6ca9557ae322bf64ef6802561957b03d))
* **ubi:** share first logical block fixtures ([#17076](https://github.com/morluto/rea/issues/17076)) ([bf1ab68](https://github.com/morluto/rea/commit/bf1ab68443da7c1f43ec2b348a2c2c4c37410b7b))
* **ubi:** share malformed diagnostic matchers ([#16764](https://github.com/morluto/rea/issues/16764)) ([51febde](https://github.com/morluto/rea/commit/51febde19490e65ac0a0480c8b360ba6d1833d07))
* **ubi:** share malformed image assertions and cleanup ([#16994](https://github.com/morluto/rea/issues/16994)) ([d9dc823](https://github.com/morluto/rea/commit/d9dc82316b2cc29ee07357c4638928deebd5c5c4))
* **ubi:** share volume table padding fixture ([#15529](https://github.com/morluto/rea/issues/15529)) ([a7000d5](https://github.com/morluto/rea/commit/a7000d50880362d84c32d7f317225046d3a37fd6))
* **uefi:** reuse NVRAM GUID encoding fixture ([#15602](https://github.com/morluto/rea/issues/15602)) ([980e1dd](https://github.com/morluto/rea/commit/980e1ddfd82984ffc8964337b0a24176ee4c4216))
* **uf2:** share standalone block setup ([#16214](https://github.com/morluto/rea/issues/16214)) ([4135b14](https://github.com/morluto/rea/commit/4135b14dc69a35e91580c41d1d2f78eb46f5f563))
* **unblob:** share firmware stat fixture records ([#16007](https://github.com/morluto/rea/issues/16007)) ([47cf740](https://github.com/morluto/rea/commit/47cf740665b3e8fcead7c73146700e700df510f8))
* **uninstall:** share filesystem operations across client suites ([#15197](https://github.com/morluto/rea/issues/15197)) ([68111c8](https://github.com/morluto/rea/commit/68111c83e2705af8003023eec322adf0529d1a61))
* **unknowns:** verify duplicate recovery facts over MCP ([2f83551](https://github.com/morluto/rea/commit/2f83551fb53a365bf14f9015b22b81e56ba09394))
* **utf8:** share excerpt assertions ([#16456](https://github.com/morluto/rea/issues/16456)) ([a1ffdf1](https://github.com/morluto/rea/commit/a1ffdf1716bfe5430e0fc900e5b17ffd6e65a93c))
* **views:** share retained view success projection ([#16846](https://github.com/morluto/rea/issues/16846)) ([48fc711](https://github.com/morluto/rea/commit/48fc7116fb772e11f91d3099f5665dcb19e95e96))
* **vsix:** share base manifest fixture fields ([#16998](https://github.com/morluto/rea/issues/16998)) ([e59773a](https://github.com/morluto/rea/commit/e59773a6c6b4d2ec8bc9c8e54ca525611f448a54))
* **vsix:** share main manifest fixtures ([#16285](https://github.com/morluto/rea/issues/16285)) ([8375d83](https://github.com/morluto/rea/commit/8375d83dc25bb93ebd787f96818ed85cee6736a3))
* **vsix:** share main-file fixtures ([#17126](https://github.com/morluto/rea/issues/17126)) ([b218630](https://github.com/morluto/rea/commit/b218630ec087bafa1a616b7c3f6a84813f4afd56))
* **vsix:** share member-kind assertions ([#17351](https://github.com/morluto/rea/issues/17351)) ([a016d88](https://github.com/morluto/rea/commit/a016d88d504606dd7adbfed8a0351b69518697e8))
* **vsix:** share missing directory entry-point expectations ([#16793](https://github.com/morluto/rea/issues/16793)) ([016dd50](https://github.com/morluto/rea/commit/016dd501c7fbf229b6b94ab8b3970b6a93f20b89))
* **vsix:** share resolved main entry assertions ([#17260](https://github.com/morluto/rea/issues/17260)) ([c62b9ab](https://github.com/morluto/rea/commit/c62b9abdfef841d268037f24f3fd99ca2000a12f))
* **vsix:** share the inspection report fixture ([#15729](https://github.com/morluto/rea/issues/15729)) ([b0a6081](https://github.com/morluto/rea/commit/b0a6081ef2e8e334bcb7f77e4916ba824a73eaee))
* **vsix:** share the parser report fixture ([#16579](https://github.com/morluto/rea/issues/16579)) ([b3dc1e1](https://github.com/morluto/rea/commit/b3dc1e1eab61a3c51f9ab3360b11de5c0d0235f6))
* **wasm:** assert the structured refusal facts, not the reason sentence ([#15419](https://github.com/morluto/rea/issues/15419)) ([8ae69d7](https://github.com/morluto/rea/commit/8ae69d7f2e62c6da8e24aaeb0fa433ee44eedf31))
* **wasm:** expect the shared Evidence identity refusal in compare_wasm_interfaces ([#15415](https://github.com/morluto/rea/issues/15415)) ([ff3c1d2](https://github.com/morluto/rea/commit/ff3c1d23b4e63f5fac48081bf13a667d0c835da8))
* **wasm:** reuse inspect provider fixtures ([#16052](https://github.com/morluto/rea/issues/16052)) ([6f70686](https://github.com/morluto/rea/commit/6f7068642eb58beba4aabb169a2f4dbfd40cd648))
* **wasm:** share comparison Evidence fixtures ([#15847](https://github.com/morluto/rea/issues/15847)) ([0e23515](https://github.com/morluto/rea/commit/0e2351593619653de1c4da7f8a296aa6b2a485a0))
* **web-bundle:** reuse merged endpoint fixtures ([#16064](https://github.com/morluto/rea/issues/16064)) ([a702a34](https://github.com/morluto/rea/commit/a702a3478fa5f2da953c2f87f4c7e66e88fe58ca))
* **webmcp:** share schema field expectations ([#17139](https://github.com/morluto/rea/issues/17139)) ([9cf7ec3](https://github.com/morluto/rea/commit/9cf7ec3f3a09dfd565ee09428a4b60ee296f8905))
* **web:** share paired script capture fixtures ([#16454](https://github.com/morluto/rea/issues/16454)) ([235199c](https://github.com/morluto/rea/commit/235199cdb99e1a1e0f8c6e9ad5222239252f718c))
* **website:** share worker asset request fixtures ([#16380](https://github.com/morluto/rea/issues/16380)) ([8b7d81e](https://github.com/morluto/rea/commit/8b7d81ecdb65d90ff6a3c55ead84491bffaf5765))
* **workflow:** reuse limitation provider fixtures ([#16048](https://github.com/morluto/rea/issues/16048)) ([cc137e6](https://github.com/morluto/rea/commit/cc137e61aa273363db16118aaeea0588b15aadad))
* **xml:** share element-depth refusal assertions ([#15759](https://github.com/morluto/rea/issues/15759)) ([f31076d](https://github.com/morluto/rea/commit/f31076d3ca11ab3a22bea43667f3c34451027d5e))
* **zcode:** share registration status fixture reads ([#16629](https://github.com/morluto/rea/issues/16629)) ([2cb23ab](https://github.com/morluto/rea/commit/2cb23ab6fc204f9d991e7cc6e4dcabfd9c17448e))
* **zip:** share descriptor directory record setup ([#16223](https://github.com/morluto/rea/issues/16223)) ([49c4a91](https://github.com/morluto/rea/commit/49c4a91540f419fd844aa7288c34b3d6e9820cca))
* **zip:** share member name rewrite fixture ([#15552](https://github.com/morluto/rea/issues/15552)) ([787fa92](https://github.com/morluto/rea/commit/787fa92757804e31df6cb02ec8330a4817633f11))
* **zip:** share member-region fixture reader ([#16809](https://github.com/morluto/rea/issues/16809)) ([04a628c](https://github.com/morluto/rea/commit/04a628c8f36ee4195e4d46556cd7d2ec3798c58d))
* **zip:** share the stored text member fixture ([#16958](https://github.com/morluto/rea/issues/16958)) ([c3c6f46](https://github.com/morluto/rea/commit/c3c6f4627a5d0614dc3521846793f103534b7047))
* **zstd:** share the single-byte frame fixture ([#16934](https://github.com/morluto/rea/issues/16934)) ([311b73f](https://github.com/morluto/rea/commit/311b73f1fffece7ce7ace6be33fbb6aaf924108e))


### Continuous Integration

* **hooks:** check the advertised-schema summary before pushing source changes ([#15428](https://github.com/morluto/rea/issues/15428)) ([866ff01](https://github.com/morluto/rea/commit/866ff0104f26dbed9c2efad3b3428ced7a33f3c9))
* **test-selection:** run every portable test when error classification changes ([#15705](https://github.com/morluto/rea/issues/15705)) ([df081bf](https://github.com/morluto/rea/commit/df081bf7ac61538275ebe28e46e8d00d38910dd6))
* **website:** refresh the contributor list weekly ([#17116](https://github.com/morluto/rea/issues/17116)) ([bce9e5d](https://github.com/morluto/rea/commit/bce9e5dbe97f20d21c818b7a595d34dfe569ed56))

## [7.0.0](https://github.com/morluto/rea/compare/rea-agents-6.10.1...rea-agents-7.0.0) (2026-11-30)

### Highlights

- Large analyses stay usable in agent sessions. REA can return a compact answer and keep the complete Evidence available to page, including partial observations from failed calls.
- Focused CLI commands and MCP sessions load less at startup. Native readers use bounded file reads, and JavaScript analysis reuses indexing work across passes.
- Inspect more shipped software and acquired data offline, including macOS installers, Debian packages, VS Code extensions, OCI image layouts, console ROMs, and system audit logs.
- Inspect firmware offline. Read Apple Image4 and Qualcomm MBN images, extract UBI volumes and Android DTBO blobs, and decode ARM M-profile and RISC-V interrupt vectors, ESP-IDF NVS partitions, and EDK2 UEFI variable stores.
- Analyze more embedded CPU targets in Ghidra. Open raw 8051 images, set a load address for ARM M-profile firmware, and analyze RISC-V `ilp32f` ELF or supported MIPS32 `o32` images with missing section tables.
- Use the official Hex-Rays IDA MCP headlessly or select Kuna to analyze x86-64 PE binaries.
- Compare two release directories directly and see which members changed. Each complete tree gets a reproducible content digest.
- Define Ghidra function signatures and data types in the analysis project. Long batches can decompile ahead, and an acknowledged read cancellation can leave the session open.
- Automate recovery with structured target errors, retry hints, and the exact control to adjust when an analysis hits a configurable budget.
- Set provider preferences once for the CLI and MCP. Doctor can find project-level registrations and read more clients' native configuration.

### Changes

- Use the official Hex-Rays IDA MCP server via a headless stdio registration with `"protocol": "hexrays"`. REA opens a private database from the selected input and releases that lease when the session closes. The feature PR records real Linux x64 verification with x86-64 and AArch64 ELF fixtures. [#4813](https://github.com/morluto/rea/pull/4813). Thanks @kaoru0822-kitauji, @NaiJii.
- Analyze x86-64 PE files with Kuna. A source-built engine can receive its selected `KUNA_SPECS` or `SLEIGHHOME` tree, whose identity is recorded for analysis reuse. [#15058](https://github.com/morluto/rea/pull/15058). Thanks @sharifhsn.
- Open raw 8051 images in Ghidra, load ARM M-profile images at an explicit address, and analyze RISC-V `ilp32f` ELF with its derived calling convention. [#15057](https://github.com/morluto/rea/pull/15057) [#7951](https://github.com/morluto/rea/pull/7951) [#8401](https://github.com/morluto/rea/pull/8401) [morluto/rea#7477](https://github.com/morluto/rea/issues/7477). Thanks @Entrpi, @jgranie, @petrochen.
- Set Ghidra function signatures and define structs, typedefs, and function-pointer members in REA's analysis project. Windows P0 remains read-only. [#14859](https://github.com/morluto/rea/pull/14859) [#14889](https://github.com/morluto/rea/pull/14889) [morluto/rea#14887](https://github.com/morluto/rea/issues/14887).
- Inventory macOS flat installers, Debian packages, VS Code extensions, and OCI image layouts offline. VSIX inspection reports manifest and package identity, entry points, activation events, and native members. [#11377](https://github.com/morluto/rea/pull/11377) [#10689](https://github.com/morluto/rea/pull/10689) [#12469](https://github.com/morluto/rea/pull/12469) [#12470](https://github.com/morluto/rea/pull/12470). Thanks @mvanhorn.
- Inventory and extract ISO 9660 disc images and stored or gzip-compressed tar archives. Inspect Zip64 archives with leading bytes and decode UnityFS LZMA blocks, keeping the member directory available when a block exceeds its decode budget. [#13290](https://github.com/morluto/rea/pull/13290) [#14245](https://github.com/morluto/rea/pull/14245) [morluto/rea#14177](https://github.com/morluto/rea/issues/14177) [#14105](https://github.com/morluto/rea/pull/14105) [#14699](https://github.com/morluto/rea/pull/14699) [morluto/rea#14176](https://github.com/morluto/rea/issues/14176). Thanks @Afloat16, @BeqaKs, @mvanhorn.
- Set the default archive member budget for an MCP session with `artifact.member_count`. [#14650](https://github.com/morluto/rea/pull/14650).
- Inspect and compare local directories by a versioned content digest, with exact stored names and symlink targets. Pass a path directly to `inspect_artifact` or use a path on either side of `compare_artifacts`. [#14270](https://github.com/morluto/rea/pull/14270) [morluto/rea#14159](https://github.com/morluto/rea/issues/14159).
- Inspect Apple Image4 containers, Qualcomm MBN image headers and hash segments, and uClinux bFLT executables. Inventory and extract volumes from UBI images. [#14907](https://github.com/morluto/rea/pull/14907) [#14649](https://github.com/morluto/rea/pull/14649) [#14663](https://github.com/morluto/rea/pull/14663) [#13333](https://github.com/morluto/rea/pull/13333). Thanks @mvanhorn.
- Decode ARM M-profile and RISC-V interrupt vector tables, read ESP-IDF NVS partitions, and inspect TianoCore EDK2 NVRAM variable stores alongside AMI NVAR stores. UEFI extraction now identifies the owning FFS file for extracted payloads. [#14421](https://github.com/morluto/rea/pull/14421) [#14436](https://github.com/morluto/rea/pull/14436) [#14701](https://github.com/morluto/rea/pull/14701) [morluto/rea#13229](https://github.com/morluto/rea/issues/13229) [465079c](https://github.com/morluto/rea/commit/465079cb41d9cb4a6aa992c6533b8e6d617db440). Thanks @BeqaKs, @fp2s92d5pd-bit, @gensokyo-dev, @liziye627-design.
- Expand Android sparse images, inspect Android Verified Boot metadata, and inventory or extract devicetree blobs from DTBO partitions. [#13244](https://github.com/morluto/rea/pull/13244) [#13239](https://github.com/morluto/rea/pull/13239) [#14398](https://github.com/morluto/rea/pull/14398). Thanks @iamcipherdev, @mvanhorn, @saariuslystoned, @vincentkoc.
- Inspect Nintendo 64 and Nintendo DS ROMs, Mega Drive and Genesis ROM headers, Nintendo Switch NSO and NRO executables, and LabVIEW RSRC containers with embedded VI trees. [#14911](https://github.com/morluto/rea/pull/14911) [#14664](https://github.com/morluto/rea/pull/14664) [#14895](https://github.com/morluto/rea/pull/14895) [#14655](https://github.com/morluto/rea/pull/14655) [#13337](https://github.com/morluto/rea/pull/13337). Thanks @Antruly, @mvanhorn.
- Read Kubernetes audit logs, Linux auditd logs, systemd journal headers and object tables, and utmp, wtmp, and btmp login records from acquired files. Kubernetes inventory groups events by audit ID while preserving the stages actually recorded. [#14952](https://github.com/morluto/rea/pull/14952) [#12062](https://github.com/morluto/rea/pull/12062) [morluto/rea#11345](https://github.com/morluto/rea/issues/11345) [#10151](https://github.com/morluto/rea/pull/10151) [morluto/rea#10123](https://github.com/morluto/rea/issues/10123) [#11853](https://github.com/morluto/rea/pull/11853) [morluto/rea#11351](https://github.com/morluto/rea/issues/11351). Thanks @2SinceJuly, @jayykernel, @XiaoBinGan.
- Inspect declared headers and regions in DDS, GLB, KTX, KTX2, Ogg Opus, RIFF/XMA2, Bink 2, and Vulkan pipeline caches. Scan a local file with installed YARA and caller-supplied rule files, with digests for the target and rules. [#14248](https://github.com/morluto/rea/pull/14248) [#14700](https://github.com/morluto/rea/pull/14700) [morluto/rea#14155](https://github.com/morluto/rea/issues/14155) [#14688](https://github.com/morluto/rea/pull/14688). Thanks @BeqaKs, @mvanhorn.
- Read Mach-O function starts and data-in-code entries, PE overlays and x64 unwind ranges, and ELF exports in images without section headers. PE export rows include the stored RVA. [#14897](https://github.com/morluto/rea/pull/14897) [#13245](https://github.com/morluto/rea/pull/13245) [#14254](https://github.com/morluto/rea/pull/14254) [#9083](https://github.com/morluto/rea/pull/9083) [bf8448c](https://github.com/morluto/rea/commit/bf8448cdfc90c4c077f03b877cf09ea150509092). Thanks @Afloat16, @gensokyo-dev, @mvanhorn.
- Read ELF note, dependency, debug-link, unwind, and kernel metadata through bounded file reads, making those inspections practical on larger images. [#13904](https://github.com/morluto/rea/pull/13904) [morluto/rea#13903](https://github.com/morluto/rea/issues/13903) [#13915](https://github.com/morluto/rea/pull/13915) [morluto/rea#13914](https://github.com/morluto/rea/issues/13914) [#13980](https://github.com/morluto/rea/pull/13980) [#13931](https://github.com/morluto/rea/pull/13931) [morluto/rea#13930](https://github.com/morluto/rea/issues/13930) [#13942](https://github.com/morluto/rea/pull/13942) [morluto/rea#13941](https://github.com/morluto/rea/issues/13941) [#13917](https://github.com/morluto/rea/pull/13917) [morluto/rea#13916](https://github.com/morluto/rea/issues/13916).
- Inspect PE imports, resources, load config, and certificates through bounded file reads. [#13924](https://github.com/morluto/rea/pull/13924) [morluto/rea#13923](https://github.com/morluto/rea/issues/13923) [#13899](https://github.com/morluto/rea/pull/13899) [morluto/rea#13898](https://github.com/morluto/rea/issues/13898) [#13901](https://github.com/morluto/rea/pull/13901) [morluto/rea#13900](https://github.com/morluto/rea/issues/13900) [#13884](https://github.com/morluto/rea/pull/13884) [morluto/rea#13883](https://github.com/morluto/rea/issues/13883).
- Load focused CLI commands on demand. MCP can serve compact output schemas from the build-recorded catalog and defer more startup work until the first tool call. [#13435](https://github.com/morluto/rea/pull/13435) [#13254](https://github.com/morluto/rea/pull/13254) [#14121](https://github.com/morluto/rea/pull/14121) [#13039](https://github.com/morluto/rea/pull/13039). Thanks @kaoru0822-kitauji.
- Reuse completed JavaScript static work and share a lexical index across compatible passes. Browser source-map loading overlaps the next fetch with decoding while preserving request order, and Playwright trace parsing can skip unrequested values. [#14098](https://github.com/morluto/rea/pull/14098) [#14148](https://github.com/morluto/rea/pull/14148) [#14115](https://github.com/morluto/rea/pull/14115) [morluto/rea#14109](https://github.com/morluto/rea/issues/14109) [#13427](https://github.com/morluto/rea/pull/13427). Thanks @gensokyo-dev, @N0zoM1z0.
- Recognize native Qt, SDL, wxWidgets, and GTK desktop releases. Desktop inspection prioritizes .NET application assemblies, counts deferred runtime facades, and offers a follow-up probe for Godot pack carriers. [#14264](https://github.com/morluto/rea/pull/14264) [morluto/rea#14173](https://github.com/morluto/rea/issues/14173).
- Use `semantic_analysis: "structure-only"` for JavaScript application graphs when semantic effects are unnecessary. Expo Router analysis inventories route keys from `require.context`. [#14117](https://github.com/morluto/rea/pull/14117) [morluto/rea#14116](https://github.com/morluto/rea/issues/14116) [#10624](https://github.com/morluto/rea/pull/10624). Thanks @Davmunrey, @gensokyo-dev.
- Compare web captures by retained Evidence ID without exporting complete observations first. API-surface views report header names without values, HAR inspection counts credential-named members, and web-bundle analysis groups the same finding across scripts. [#14671](https://github.com/morluto/rea/pull/14671) [#9504](https://github.com/morluto/rea/pull/9504) [morluto/rea#3592](https://github.com/morluto/rea/issues/3592) [#8708](https://github.com/morluto/rea/pull/8708) [#11354](https://github.com/morluto/rea/pull/11354). Thanks @2SinceJuly, @abhisheksharma001, @gensokyo-dev, @mshzy, @N0zoM1z0, @Y0UW1SH.
- Use jadx-headless-mcp 0.8.0 for the Android bridge and mitmdump 12.3.1 for native mitmproxy capture decoding. [#7772](https://github.com/morluto/rea/pull/7772) [#8088](https://github.com/morluto/rea/pull/8088) [morluto/rea#8078](https://github.com/morluto/rea/issues/8078). Thanks @cainiao1992, @gensokyo-dev, @gyanu2507, @ristoxy.
- Filter retained inventories by path glob or artifact kind and sort by size before paging. Filter native exports and ELF dependencies by prefix, and count or select retained JavaScript facts by value. [#14135](https://github.com/morluto/rea/pull/14135) [#14037](https://github.com/morluto/rea/pull/14037) [#14099](https://github.com/morluto/rea/pull/14099). Thanks @gensokyo-dev, @N0zoM1z0.
- Page ADB package, process, directory, feature, and service discovery, Frida process lists, and named cross-references. Set `max_depth` and `max_nodes` for call graphs and call-path traces. [#13873](https://github.com/morluto/rea/pull/13873) [morluto/rea#13872](https://github.com/morluto/rea/issues/13872) [#13858](https://github.com/morluto/rea/pull/13858) [morluto/rea#13857](https://github.com/morluto/rea/issues/13857) [#13854](https://github.com/morluto/rea/pull/13854) [morluto/rea#13853](https://github.com/morluto/rea/issues/13853) [#13843](https://github.com/morluto/rea/pull/13843) [morluto/rea#13842](https://github.com/morluto/rea/issues/13842) [#13828](https://github.com/morluto/rea/pull/13828) [morluto/rea#13827](https://github.com/morluto/rea/issues/13827).
- Search and page retained Evidence summaries and find records that directly reference a given Evidence ID. Native Evidence can record the selected provider, evaluated candidates, and the executable selected from an Apple bundle. [#9084](https://github.com/morluto/rea/pull/9084) [#11709](https://github.com/morluto/rea/pull/11709) [#9668](https://github.com/morluto/rea/pull/9668) [#12744](https://github.com/morluto/rea/pull/12744) [b8995f8](https://github.com/morluto/rea/commit/b8995f81489dda3e7f8be61317f366b7fabd97c7). Thanks @2SinceJuly, @Afloat16, @g1at, @gensokyo-dev, @vincentkoc, @xu91102.
- Persist provider settings with `rea config` for use by both the CLI and MCP. Environment overrides still take precedence. Doctor and uninstall can discover project-scoped MCP registrations for supported clients. [#3023](https://github.com/morluto/rea/pull/3023) [morluto/rea#3016](https://github.com/morluto/rea/issues/3016) [#7283](https://github.com/morluto/rea/pull/7283) [morluto/rea#7181](https://github.com/morluto/rea/issues/7181). Thanks @HarsH-1877, @Jackzigen, @jonidimo, @Selene0623, @zigenhan-sketch.
- Use `rea list-procedures` to produce a native procedure inventory for matching, and read terminal failures in a compact human-readable format. [#14241](https://github.com/morluto/rea/pull/14241) [morluto/rea#14185](https://github.com/morluto/rea/issues/14185) [#14355](https://github.com/morluto/rea/pull/14355) [morluto/rea#14348](https://github.com/morluto/rea/issues/14348).

### Fixes

- Ghidra keeps its session open when it acknowledges cancellation of an active read. Sessions can open private copies of the same checkpoint, and publication detects competing edits. Decompilation can reuse completed work, read ahead for batches, and inspect mapped code outside known functions. [#14857](https://github.com/morluto/rea/pull/14857) [#14856](https://github.com/morluto/rea/pull/14856) [#14843](https://github.com/morluto/rea/pull/14843) [morluto/rea#14826](https://github.com/morluto/rea/issues/14826) [#14898](https://github.com/morluto/rea/pull/14898) [morluto/rea#14836](https://github.com/morluto/rea/issues/14836) [#15072](https://github.com/morluto/rea/pull/15072). Thanks @ShuaixinHuang.
- Recognize supported MIPS32 ELF files without section tables, point stripped Mach-O recovery to `LC_MAIN` when known, and list compatible installed JDKs in Ghidra doctor remediation. [#4532](https://github.com/morluto/rea/pull/4532) [morluto/rea#3155](https://github.com/morluto/rea/issues/3155) [#14423](https://github.com/morluto/rea/pull/14423) [#12966](https://github.com/morluto/rea/pull/12966) [#15099](https://github.com/morluto/rea/pull/15099). Thanks @akushonkamen, @AshritVerma, @bqw371, @CyberVerve07, @deepujain.
- Read native MCP settings for VS Code Copilot, Devin projects, Amp workspaces, and Antigravity workspaces. Write Windsurf Cascade registrations to its native config. Respect Claude Code's managed MCP policy, Qwen Code's settings precedence, and Mastra Code's project registrations and disable flag. Preserve native Codex registration settings and honor Kiro's `KIRO_HOME` for user configuration. [#15056](https://github.com/morluto/rea/pull/15056) [23666ff](https://github.com/morluto/rea/commit/23666ff3ca2ad267dbb6b791e4466d9e961a20d8) [#15098](https://github.com/morluto/rea/pull/15098) [morluto/rea#15031](https://github.com/morluto/rea/issues/15031) [#15101](https://github.com/morluto/rea/pull/15101) [morluto/rea#15041](https://github.com/morluto/rea/issues/15041) [#15102](https://github.com/morluto/rea/pull/15102) [morluto/rea#15037](https://github.com/morluto/rea/issues/15037) [#15125](https://github.com/morluto/rea/pull/15125) [morluto/rea#15033](https://github.com/morluto/rea/issues/15033) [#15132](https://github.com/morluto/rea/pull/15132) [morluto/rea#15030](https://github.com/morluto/rea/issues/15030) [#15127](https://github.com/morluto/rea/pull/15127) [#15131](https://github.com/morluto/rea/pull/15131) [morluto/rea#15040](https://github.com/morluto/rea/issues/15040) [#15122](https://github.com/morluto/rea/pull/15122) [morluto/rea#15038](https://github.com/morluto/rea/issues/15038) [#15126](https://github.com/morluto/rea/pull/15126) [#15119](https://github.com/morluto/rea/pull/15119) [morluto/rea#15116](https://github.com/morluto/rea/issues/15116) [morluto/rea#15117](https://github.com/morluto/rea/issues/15117) [morluto/rea#15118](https://github.com/morluto/rea/issues/15118). Thanks @2SinceJuly, @Abotboot, @Iyanuoluwa007, @JayDev-27, @SomSamantray, @sx4im, @theshubh77.
- Keep configured launchers usable after setup exits, recognize Aube's stable bin shim, validate the effective OpenCode project launcher, and check restored files before reporting a successful rollback. [#13185](https://github.com/morluto/rea/pull/13185) [morluto/rea#13176](https://github.com/morluto/rea/issues/13176) [#5311](https://github.com/morluto/rea/pull/5311) [#13538](https://github.com/morluto/rea/pull/13538) [#13491](https://github.com/morluto/rea/pull/13491). Thanks @PedroMglo, @yamz8.
- Page MCP catalogs under the FastMCP SSE limit, rank discovery by matched search terms, suggest advertised tools on unknown calls, and reject stale sessions during initialization handovers. [#9142](https://github.com/morluto/rea/pull/9142) [morluto/rea#9093](https://github.com/morluto/rea/issues/9093) [#14584](https://github.com/morluto/rea/pull/14584) [morluto/rea#11707](https://github.com/morluto/rea/issues/11707) [#14305](https://github.com/morluto/rea/pull/14305) [#13195](https://github.com/morluto/rea/pull/13195). Thanks @Adolanium, @axet, @Plastic-time, @sx4im, @thejesh23, @vincentkoc.
- Admit Android ZIP packages by their root manifest or DEX entries even without an `.apk` suffix, recover package identity from Apktool metadata, and allow filtering references from the unnamed package. [#14399](https://github.com/morluto/rea/pull/14399) [morluto/rea#14389](https://github.com/morluto/rea/issues/14389) [#14767](https://github.com/morluto/rea/pull/14767) [morluto/rea#14744](https://github.com/morluto/rea/issues/14744) [#14752](https://github.com/morluto/rea/pull/14752). Thanks @Anandumv, @saariuslystoned, @ShuaixinHuang, @vincentkoc.
- Read Joliet images whose parent records describe the current directory, preserve non-UTF-8 tar and Debian PAX values, and keep ZIP inventories when one member uses an unsupported compression method. [#14817](https://github.com/morluto/rea/pull/14817) [#14923](https://github.com/morluto/rea/pull/14923) [#14958](https://github.com/morluto/rea/pull/14958) [#13026](https://github.com/morluto/rea/pull/13026) [morluto/rea#13022](https://github.com/morluto/rea/issues/13022). Thanks @cvas22, @Dev-next-gen, @Lew1sWong, @ShuaixinHuang.
- Read VSIX manifest fields in their package namespace, retain metadata when the identity element is missing, and resolve the declared web extension entry point exactly. [#14851](https://github.com/morluto/rea/pull/14851) [#14941](https://github.com/morluto/rea/pull/14941) [#14862](https://github.com/morluto/rea/pull/14862). Thanks @ShuaixinHuang, @vincentkoc.
- Report incomplete or unknown coverage when Android sparse, Android boot, ESP flash, U-Boot uImage, or wxapkg readers leave parts of the input unaccounted for. [#14883](https://github.com/morluto/rea/pull/14883) [#14370](https://github.com/morluto/rea/pull/14370) [morluto/rea#14369](https://github.com/morluto/rea/issues/14369) [#14285](https://github.com/morluto/rea/pull/14285) [morluto/rea#14284](https://github.com/morluto/rea/issues/14284) [#14896](https://github.com/morluto/rea/pull/14896) [morluto/rea#14893](https://github.com/morluto/rea/issues/14893) [#14922](https://github.com/morluto/rea/pull/14922) [morluto/rea#14921](https://github.com/morluto/rea/issues/14921). Thanks @Anurag-5ingh, @Plastic-time, @ShuaixinHuang.
- Decode Intel HEX records across linear address boundaries and summarize RISC-V interrupt vectors from decoded jumps. Retain valid UEFI output through input finalization. [#15074](https://github.com/morluto/rea/pull/15074) [#15014](https://github.com/morluto/rea/pull/15014) [#14073](https://github.com/morluto/rea/pull/14073). Thanks @ShuaixinHuang.
- Resolve Mach-O chained-bind names without folding in addends, preserve unresolved MIPS64 initializers, and keep Objective-C runtime ivar offsets unknown when Swift assigns them at load time. ELF version reads are bounded by mapped bytes, and SysV hash readers recognize eight-byte entries on 64-bit s390x and Alpha. [#14900](https://github.com/morluto/rea/pull/14900) [#15106](https://github.com/morluto/rea/pull/15106) [#15095](https://github.com/morluto/rea/pull/15095) [morluto/rea#15094](https://github.com/morluto/rea/issues/15094) [#13446](https://github.com/morluto/rea/pull/13446) [#14630](https://github.com/morluto/rea/pull/14630). Thanks @akshatgg, @Dev-next-gen, @gensokyo-dev, @Lew1sWong, @ShuaixinHuang.
- Keep completed browser scenario Evidence when cleanup is unconfirmed, retain peer observations if one page attachment fails, and reject partial HTTP source-map responses. [#6381](https://github.com/morluto/rea/pull/6381) [morluto/rea#6166](https://github.com/morluto/rea/issues/6166) [#13841](https://github.com/morluto/rea/pull/13841) [#13236](https://github.com/morluto/rea/pull/13236) [#14786](https://github.com/morluto/rea/pull/14786). Thanks @cyanseek, @debavelaerel, @sx4im, @vincentkoc.
- Trace Electron IPC channels written as exact JavaScript templates and preserve CommonJS exports through TypeScript wrappers. Recognize minified receiverless calls by their final callee. [#9538](https://github.com/morluto/rea/pull/9538) [#4784](https://github.com/morluto/rea/pull/4784) [#9095](https://github.com/morluto/rea/pull/9095) [morluto/rea#14388](https://github.com/morluto/rea/issues/14388). Thanks @2SinceJuly, @aadheel, @Adolanium, @Afloat16, @Antruly, @Anurag-5ingh, @aoli0919, @ashp15205, @benjaminkincses, @BeqaKs, @Davmunrey, @deepujain, @DeryFerd, @Dev-next-gen, @devreddy1015, @gensokyo-dev, @iamcipherdev, @jeromeskiii, @kaoru0822-kitauji, @Lew1sWong, @liziye627-design, @musaraza004, @mvanhorn, @N0zoM1z0, @pedrocormann, @Plastic-time, @RealThanhNguyxn, @rodricksz4h5, @saariuslystoned, @ShuaixinHuang, @sueun-dev, @sx4im, @vincentkoc, @WoWHellgarve-HolyDeeW, @XiaoBinGan, @xu91102, @YunzhouLi-hub.
- Keep desktop state reads bound to the admitted capture and recover an acknowledged checkpoint after screenshot cancellation. Retain ownership of scratch files through reader cleanup. [#13418](https://github.com/morluto/rea/pull/13418) [#13390](https://github.com/morluto/rea/pull/13390) [#9775](https://github.com/morluto/rea/pull/9775). Thanks @xu91102.
- The GitHub Actions example now installs the exact package version for this release. [#15144](https://github.com/morluto/rea/pull/15144).

### ⚠ BREAKING CHANGES

- On tools with a `detail` selector, omitting it can return a summary above the default 32 KiB delivery budget when REA can retain the complete result. Pass `detail: "complete"` (CLI `--detail complete`) for complete inline Evidence, or follow `delivery.next`. This includes native inventories, traces, xrefs, NuGet, and artifact extraction. Managed `type_names` also narrows member references and exported types. [#14252](https://github.com/morluto/rea/pull/14252) [morluto/rea#14172](https://github.com/morluto/rea/issues/14172) [morluto/rea#14180](https://github.com/morluto/rea/issues/14180) [#14328](https://github.com/morluto/rea/pull/14328) [morluto/rea#14295](https://github.com/morluto/rea/issues/14295) [59a7999](https://github.com/morluto/rea/commit/59a799931c13c9a8d89e490c20298882497d50d8) [#14599](https://github.com/morluto/rea/pull/14599) [#14789](https://github.com/morluto/rea/pull/14789) [981dd11](https://github.com/morluto/rea/commit/981dd11ec4cd8ea7d54840550a5214acf420eb38) [#14603](https://github.com/morluto/rea/pull/14603). Thanks @gensokyo-dev, @N0zoM1z0.
- Browser page and execution captures can return retained summaries with omitted `detail`. Page their capture views, pass a retained capture reference to `compare_web_captures`, or request `detail: "complete"` for inline captures. [#14368](https://github.com/morluto/rea/pull/14368) [#14662](https://github.com/morluto/rea/pull/14662) [42ce0ea](https://github.com/morluto/rea/commit/42ce0ea2310e310d07794955cc254e8ced3446b7). Thanks @gensokyo-dev, @N0zoM1z0.
- On the CLI, over-budget results without an explicit output path can write complete Evidence to REA's private cache. Use `--no-retain` or `REA_CLI_RETAINED_EVIDENCE_BYTES=0` to opt out. For over-budget failed operations, read `details.partial_observation_delivery` to retrieve the complete observation, or request complete detail. [#14610](https://github.com/morluto/rea/pull/14610) [morluto/rea#14594](https://github.com/morluto/rea/issues/14594) [#14607](https://github.com/morluto/rea/pull/14607) [morluto/rea#14595](https://github.com/morluto/rea/issues/14595) [#14693](https://github.com/morluto/rea/pull/14693) [morluto/rea#14618](https://github.com/morluto/rea/issues/14618). Thanks @Plastic-time, @vincentkoc.
- Android package and class summaries replace declaration lists with counts. Page components with the `android` view's `components` facet and class members with the `android-class` view, or request complete detail. Android reference traces and Apktool resource decodes can also return retained summaries when detail is omitted. [#14697](https://github.com/morluto/rea/pull/14697) [e731ca7](https://github.com/morluto/rea/commit/e731ca7bbe4242ca76870f7beac160a420413dee) [5257f40](https://github.com/morluto/rea/commit/5257f40ffbaa655f0d5f6a6308bc566257ce5815) [3228011](https://github.com/morluto/rea/commit/32280113a72538b3663158dc0e3bfc9ac1875b72) [a16facb](https://github.com/morluto/rea/commit/a16facbd9f2b323f9bd575e251af6cba7b62e48f) [#9095 migration trailers](https://github.com/morluto/rea/pull/9095). Thanks @gensokyo-dev, @N0zoM1z0.
- `search_android_classes` defaults to 256 matches and `inspect_elf_unwind_ranges` to 64 ranges. Follow `next_offset` or pass an explicit `limit`. Packet-field and sigrok discovery can return short pages at the record budget. Continue at `offset + returned` when `has_more` is true. [#13846](https://github.com/morluto/rea/pull/13846) [morluto/rea#13845](https://github.com/morluto/rea/issues/13845) [2b69ddd](https://github.com/morluto/rea/commit/2b69ddd368160556cfcc436c5e1c76130ab83738) [17eef93](https://github.com/morluto/rea/commit/17eef93a0a794e3bf943af0539be562959928133) [#14621](https://github.com/morluto/rea/pull/14621). Thanks @gensokyo-dev.
- For UEFI inspection or extraction over MCP, pass `detail: "complete"` to get every volume, file, section, or extraction entry inline. The retained views page the full maps and manifests. [#13959](https://github.com/morluto/rea/pull/13959) [11ac37a](https://github.com/morluto/rea/commit/11ac37a42ffd9f4036d422f66a369302c7154a60) [#14019](https://github.com/morluto/rea/pull/14019) [e617a55](https://github.com/morluto/rea/commit/e617a55385daf3dea0243e340a8bf3c33232b42a) [#8134 migration trailers](https://github.com/morluto/rea/pull/8134). Thanks @Anurag-5ingh, @Axyl1410, @gensokyo-dev, @N0zoM1z0, @Plastic-time, @ShuaixinHuang, @vincentkoc, @XiaoBinGan, @xu91102.
- For target failures, migrate from `details.format_failure` to `details.failure_kind` and read top-level `retry`. A malformed or truncated selected file now commonly reports `unsupported_target`. Use `failure_kind` to distinguish the two. Read `details.path` and `details.reason` for the selected file and its diagnosis. Handle `partial` for work that stopped at a result limit and `host_io_failed` for host I/O failures. CLI remediation names CLI commands and options. [#14247](https://github.com/morluto/rea/pull/14247) [#14416](https://github.com/morluto/rea/pull/14416) [#14289](https://github.com/morluto/rea/pull/14289) [#14281](https://github.com/morluto/rea/pull/14281) [#14277](https://github.com/morluto/rea/pull/14277) [#14268](https://github.com/morluto/rea/pull/14268) [#14265](https://github.com/morluto/rea/pull/14265) [#14225](https://github.com/morluto/rea/pull/14225) [#14224](https://github.com/morluto/rea/pull/14224). Thanks @akushonkamen, @Anurag-5ingh, @Axyl1410, @bqw371, @Entrpi, @gensokyo-dev, @jgranie, @N0zoM1z0, @Plastic-time, @ShuaixinHuang, @vincentkoc, @XiaoBinGan, @xu91102.
- Treat a file that changed during a read as `artifact_changed` with `retry: "backoff"`. A failed admission identity check is non-retryable until the target is reopened. Use `details.integrity_check` to identify the failed check, and accept `target_integrity_mismatch` for declared checksum or digest mismatches. [b7f662b](https://github.com/morluto/rea/commit/b7f662bd1935378559d240f17b3ff5a8e81ef544).
- A mismatched IL2CPP metadata and binary pair reports `input_conflict` with `details.inputs`. Malformed method definition tokens are target failures of the metadata file. Managed readers that stop on a recognized but unsupported signature report partial metadata and keep the managed classification. [#14272](https://github.com/morluto/rea/pull/14272) [#14230](https://github.com/morluto/rea/pull/14230).
- Read parameter-budget failures from `details.limit` and `details.refusal`. Use the reported parameter, effective value, and `required_value` when present to retry. Fixed ceilings still require narrowing or another supported route. [#14625](https://github.com/morluto/rea/pull/14625).
- Native readers expose per-call allowances for structure, export rows and text, PE directories, DWARF decompression, Rust dependency data and Wasm sections, and IL2CPP pointer indexing. Use `max_structure_bytes` for PE COFF long section names and Android APS2 packed relocations, `max_decoded_bytes` for the decoded devicetree budget, and `max_table_rows` for BEAM tables. Read the parameter named by `details.limit` where a client previously expected a fixed ceiling or old boundary name. [#14787](https://github.com/morluto/rea/pull/14787) [#14788](https://github.com/morluto/rea/pull/14788) [#14666](https://github.com/morluto/rea/pull/14666) [#14661](https://github.com/morluto/rea/pull/14661) [#14659](https://github.com/morluto/rea/pull/14659) [#14658](https://github.com/morluto/rea/pull/14658) [#14660](https://github.com/morluto/rea/pull/14660) [#14631](https://github.com/morluto/rea/pull/14631) [#14622](https://github.com/morluto/rea/pull/14622) [#14626](https://github.com/morluto/rea/pull/14626) [#14243](https://github.com/morluto/rea/pull/14243) [morluto/rea#14175](https://github.com/morluto/rea/issues/14175). Thanks @Plastic-time.
- GPU inspection reports adjustable per-call limits for object size, work, report size, metadata, structure, and parser budgets. Read the binding parameter from `details.limit`. For AMDGPU results, accept `os_abi` and `abi` in target metadata and nullable `amd_pal_metadata`. PAL objects can report complete, partial, or unsupported coverage. [#14882](https://github.com/morluto/rea/pull/14882) [#14244](https://github.com/morluto/rea/pull/14244) [morluto/rea#14154](https://github.com/morluto/rea/issues/14154). Thanks @Plastic-time.
- For SQLite and PCAP snapshots and TShark, Apktool, assetutil, signal, and pwntools output or input ceilings, handle `details.limit` for the reported `producer_limits` field when available. On packet and signal tools, `producer.output_bytes` supplies the session default when the call omits its output limit. For SQLite fixed column or reply ceilings, follow `details.refusal`. [#14624](https://github.com/morluto/rea/pull/14624) [#14648](https://github.com/morluto/rea/pull/14648) [#14627](https://github.com/morluto/rea/pull/14627) [#14280](https://github.com/morluto/rea/pull/14280) [#14208](https://github.com/morluto/rea/pull/14208).
- Use `trace_limits` for Playwright archive allowances and the reported per-call controls for Flutter APKs, NTFS, Maven, and NuGet. To preserve the previous default input cutoff, pass 256 MiB explicitly to the SQLite, Go, and Rust inspectors, or 64 MiB to NuGet. [#14628](https://github.com/morluto/rea/pull/14628) [#14623](https://github.com/morluto/rea/pull/14623) [#14629](https://github.com/morluto/rea/pull/14629) [#14653](https://github.com/morluto/rea/pull/14653).
- Re-inspect older inventory Evidence if `effective_limits` lacks the required Deno, wxapkg, tar, or ISO 9660 groups. Accept directory subjects with a `rea-directory-tree` digest, unknown subjects for incomplete walks, and symlink rows with `link_target`. [#14620](https://github.com/morluto/rea/pull/14620) [#13290](https://github.com/morluto/rea/pull/13290) [#14270](https://github.com/morluto/rea/pull/14270).
- PE static readers now charge `max_file_bytes` against reads. Handle a spent read allowance as a capacity refusal, distinct from the fixed file-size ceiling. Import walks can continue past an undersized directory declaration to a null descriptor. PE resource inspection reports an unsupported optional-header magic as `unsupported_target`. [#14262](https://github.com/morluto/rea/pull/14262) [morluto/rea#14167](https://github.com/morluto/rea/issues/14167) [#14253](https://github.com/morluto/rea/pull/14253) [morluto/rea#14168](https://github.com/morluto/rea/issues/14168) [morluto/rea#14169](https://github.com/morluto/rea/issues/14169).
- Select `arm64e` or `arm64e.x1` explicitly for universal Mach-O reads. Decode an incomplete FAT header, table, or selected slice as truncated, with the available and required extents when known. [#14881](https://github.com/morluto/rea/pull/14881) [morluto/rea#14880](https://github.com/morluto/rea/issues/14880) [#14233](https://github.com/morluto/rea/pull/14233). Thanks @Lew1sWong.
- For ESP-IDF RISC-V images with supported flash overlays, update saved Ghidra selectors to use the ELF virtual address without the `.flash.text:` prefix. Recheck scripts that assume the old address space. Other executable section overlaps can be refused with the overlapping sections named. [#8464](https://github.com/morluto/rea/pull/8464) [morluto/rea#8461](https://github.com/morluto/rea/issues/8461). Thanks @Entrpi.
- Read Ghidra session-scoped limitations from the linked health Evidence via `get_evidence_bundle`. For native references, accept addresses outside procedures with null classification and an unavailable body, and read named cross-reference resolution from `resolved_name` and `candidates`. [#14267](https://github.com/morluto/rea/pull/14267) [morluto/rea#14158](https://github.com/morluto/rea/issues/14158) [morluto/rea#14183](https://github.com/morluto/rea/issues/14183) [#14250](https://github.com/morluto/rea/pull/14250) [morluto/rea#14160](https://github.com/morluto/rea/issues/14160) [morluto/rea#14184](https://github.com/morluto/rea/issues/14184).
- `execute_rizin_command` reports the observed tool name and version, with the executable path, digest, and version banner when available. Accept an unknown version if the probe cannot establish it. [#7487](https://github.com/morluto/rea/pull/7487). Thanks @Entrpi.
- For audit-wide doctor JSON, read `checks` and accept `healthy` as the classification of a passing provider inspection. In release exposure results, get checks that cannot apply from `coverage.inapplicable_checks` instead of expecting `not_applicable` rows or counts. [#14251](https://github.com/morluto/rea/pull/14251) [morluto/rea#14166](https://github.com/morluto/rea/issues/14166) [morluto/rea#14200](https://github.com/morluto/rea/issues/14200) [#14240](https://github.com/morluto/rea/pull/14240) [morluto/rea#14163](https://github.com/morluto/rea/issues/14163).
- Update desktop inspection decoders to accept the `native` family, `ui-framework` and `runtime-library` component categories, new probe operations, and the required `priority` and `deferred_probes` fields. [#14264](https://github.com/morluto/rea/pull/14264).
- Expect devicetree coverage to be `partial` when supported inspection leaves properties undecoded. Use the reported gaps before relying on the decoded tree as complete. [#14966](https://github.com/morluto/rea/pull/14966) [morluto/rea#14965](https://github.com/morluto/rea/issues/14965). Thanks @XiaoBinGan.
- Use the documented kebab-case CLI options, such as `--max-rows` and `--dry-run`. CamelCase spellings now fail argument validation. [#14204](https://github.com/morluto/rea/pull/14204).

Full contribution record: [1900 commits and 1697 merged PRs](https://github.com/morluto/rea/blob/rea-agents-7.0.0/docs/releases/7.0.0.contributions.json).

## [6.10.1](https://github.com/morluto/rea/compare/rea-agents-6.10.0...rea-agents-6.10.1) (2026-11-20)


### Bug Fixes

* **kuna:** use one constant for the serial job count ([#12735](https://github.com/morluto/rea/issues/12735)) ([3e3faf2](https://github.com/morluto/rea/commit/3e3faf2fc32dbadc96a45f51f4361eb64ce6ed32))

## [6.10.0](https://github.com/morluto/rea/compare/rea-agents-6.9.0...rea-agents-6.10.0) (2026-11-20)

### Highlights

- Inspect and extract UEFI firmware volumes, files, and AMI NVRAM with three offline CLI and MCP tools. [#12342](https://github.com/morluto/rea/pull/12342). Thanks @bartman081523.
- Inspect Android boot images and OTA payloads, NES 2.0 containers, and Maven, Gradle, and NuGet package metadata. [a88c0a5](https://github.com/morluto/rea/commit/a88c0a55544e16a710ddaad2feb5a2c6e7011f4e) [#9487](https://github.com/morluto/rea/pull/9487) [#11378](https://github.com/morluto/rea/pull/11378) [#10674](https://github.com/morluto/rea/pull/10674) [05be423](https://github.com/morluto/rea/commit/05be423acbdf3a56673bdbd3004e4b500c0f5217) [#10353](https://github.com/morluto/rea/pull/10353) [43b9fa8](https://github.com/morluto/rea/commit/43b9fa87fbbaa74224731a1fe3a8e67a2d336ae3) [#10351](https://github.com/morluto/rea/pull/10351) [#8144](https://github.com/morluto/rea/issues/8144). Thanks @Davmunrey, @gensokyo-dev, @jayykernel, @mvanhorn.
- Evidence revision 2 gives file, process, debugger, and browser observations explicit subject identities. See the migration details below.
- The verified Ghidra 12.2 lane opens recognized DOS COM files and supports more RISC-V, MIPS32, and PowerPC64 ELF targets. [#4811](https://github.com/morluto/rea/pull/4811) [#4487](https://github.com/morluto/rea/issues/4487) [#2362](https://github.com/morluto/rea/pull/2362) [#2338](https://github.com/morluto/rea/issues/2338) [#12517](https://github.com/morluto/rea/pull/12517) [#12085](https://github.com/morluto/rea/issues/12085). Thanks @abhay-2108, @AurelioB, @Davmunrey, @kaoru0822-kitauji, @Rinkia.

### Changes

- JavaScript semantic indexing uses fixed object shapes for nested evaluation contexts to reduce allocation overhead. [#9007](https://github.com/morluto/rea/pull/9007). Thanks @mshzy.
- Inspect ELF dynamic dependencies and required symbol versions, resolve separate debug-file linkage, inspect DWARF compilation units offline, and decode FDO packaging and dlopen notes. [e9c72db](https://github.com/morluto/rea/commit/e9c72dbd1fa6b318cb3e455c92df064eed62333a) [#7868](https://github.com/morluto/rea/pull/7868) [54e3918](https://github.com/morluto/rea/commit/54e3918d1c09991970aadf8f0eb1ab6bcf6f83fb) [#9560](https://github.com/morluto/rea/pull/9560) [637e4cb](https://github.com/morluto/rea/commit/637e4cb60c99b1b17026855297cb03e299c3ba89) [#8523](https://github.com/morluto/rea/pull/8523) [#7237](https://github.com/morluto/rea/pull/7237) [#7235](https://github.com/morluto/rea/issues/7235). Thanks @AniketR10, @gensokyo-dev, @mvanhorn.
- Read cargo-auditable dependencies from WebAssembly and export Go and Rust dependency Evidence as CycloneDX. [#5069](https://github.com/morluto/rea/pull/5069) [237b1ea](https://github.com/morluto/rea/commit/237b1ea5b39ea9fc5373aa08a9f54d25715c4873) [#8445](https://github.com/morluto/rea/pull/8445). Thanks @gensokyo-dev, @kaoru0822-kitauji, @mvanhorn, @yu0809.
- Decode CPython 3.14 and 3.15 bytecode and use Kuna 1.1000. [1d08253](https://github.com/morluto/rea/commit/1d08253ff2cb68838b93cf9275000c39bf1f507a) [#10518](https://github.com/morluto/rea/pull/10518) [#12107](https://github.com/morluto/rea/pull/12107). Thanks @abhisheksharma001, @gensokyo-dev, @N0zoM1z0.
- Managed member inspection retains `unresolved_definitions` and summarizes unresolved definition coordinates. Native inspection surfaces prototype instruction conflicts, resolves RISC-V initializer pointers, and identifies which Mach-O slices a signature covers. [#12462](https://github.com/morluto/rea/pull/12462) [#8161](https://github.com/morluto/rea/pull/8161) [#1244](https://github.com/morluto/rea/issues/1244) [#12109](https://github.com/morluto/rea/pull/12109) [#11620](https://github.com/morluto/rea/pull/11620). Thanks @akshad-exe, @N0zoM1z0, @ShuaixinHuang.
- GDB and Rizin explain why stopped sessions reject commands and why a debugger stop or close could not finish. [#11652](https://github.com/morluto/rea/pull/11652) [#11517](https://github.com/morluto/rea/pull/11517) [#11185](https://github.com/morluto/rea/pull/11185).
- Setup manages fx, Junie, Goose, and Kilo registrations, supports explicit MCP catalog profile selection, and flags a shared `enable: false` as a manual conflict. Compact MCP input schemas use a portable advertised dialect. [#10709](https://github.com/morluto/rea/pull/10709) [#9354](https://github.com/morluto/rea/pull/9354) [#11019](https://github.com/morluto/rea/pull/11019) [#10632](https://github.com/morluto/rea/pull/10632). Thanks @kaoru0822-kitauji.
- Reader errors name failed integrity checks and enforced limits. Bridge refusals identify whether the request was sent, and recovery names the relevant control or the next operation for an oversized MCP result. [#11052](https://github.com/morluto/rea/pull/11052) [#11056](https://github.com/morluto/rea/pull/11056) [#11021](https://github.com/morluto/rea/pull/11021) [#11119](https://github.com/morluto/rea/pull/11119) [#11125](https://github.com/morluto/rea/pull/11125) [#11129](https://github.com/morluto/rea/pull/11129) [#11505](https://github.com/morluto/rea/pull/11505) [#11634](https://github.com/morluto/rea/pull/11634) [#11623](https://github.com/morluto/rea/pull/11623) [#11133](https://github.com/morluto/rea/pull/11133) [#11172](https://github.com/morluto/rea/pull/11172) [#11015](https://github.com/morluto/rea/pull/11015) [#11777](https://github.com/morluto/rea/pull/11777).

### Fixes

- Desktop Evidence retains dconf failures with empty stderr. APT inspection honors disabled deb822 stanzas, uses ASCII separators, preserves tokens and effective identities for one-line sources, and verifies single-stanza identities. Desktop application lookup honors hidden overrides and rejects malformed overrides or desktop group padding before masking IDs. [#10230](https://github.com/morluto/rea/pull/10230) [#10223](https://github.com/morluto/rea/issues/10223) [#12501](https://github.com/morluto/rea/pull/12501) [#12498](https://github.com/morluto/rea/issues/12498) [#12680](https://github.com/morluto/rea/pull/12680) [#12692](https://github.com/morluto/rea/pull/12692) [#12711](https://github.com/morluto/rea/pull/12711) [#12694](https://github.com/morluto/rea/issues/12694) [#12363](https://github.com/morluto/rea/pull/12363) [#12675](https://github.com/morluto/rea/pull/12675) [#12671](https://github.com/morluto/rea/issues/12671) [#12686](https://github.com/morluto/rea/pull/12686) [#12708](https://github.com/morluto/rea/pull/12708). Thanks @kaoru0822-kitauji, @Plastic-time, @ShuaixinHuang.
- Windows shortcut inspection handles pre-epoch timestamps and validates LinkInfo offsets and fixed-size ExtraData blocks. Windows executable discovery uses PATH/PATHEXT, continues past malformed entries, and refuses unresolved objdump or Rizin commands. Headless IDA stdio bounds executable discovery, handles Windows launchers, and retains failed-launch cleanup for retry. [#10305](https://github.com/morluto/rea/pull/10305) [#10303](https://github.com/morluto/rea/issues/10303) [#12403](https://github.com/morluto/rea/pull/12403) [#10361](https://github.com/morluto/rea/pull/10361) [422cff0](https://github.com/morluto/rea/commit/422cff00ab989e5c5eecbcf50ebb65ca271c8b87) [#10891](https://github.com/morluto/rea/pull/10891) [998faa4](https://github.com/morluto/rea/commit/998faa41189c6924bdb42d18dc584ec5a8775d71) [#10739](https://github.com/morluto/rea/pull/10739). Thanks @kaoru0822-kitauji, @wunianze666-netizen.
- Setup refresh preserves or repairs Hermes and Goose YAML aliases and merge-inherited settings, including inherited stdio transport. MCP records deferred schemas before protocol framing. [b138f52](https://github.com/morluto/rea/commit/b138f52e12fdda3942855232a2a5bb3ed50d0943) [#10430](https://github.com/morluto/rea/pull/10430) [#9351](https://github.com/morluto/rea/pull/9351). Thanks @kaoru0822-kitauji.
- Finalization keeps cancellation as the primary error when appropriate, captures cancellation during recovered-value publication, and preserves the initial failure after close. Cleanup reports live resources independently of failed closes, retains composite provider clients for retry, and combines provider cleanup failures while retaining their causes. Artifact readers also retain member stream failures during shutdown. [2e1e659](https://github.com/morluto/rea/commit/2e1e6593f266b859d2f0fc858d51ed2f280b6849) [#10645](https://github.com/morluto/rea/pull/10645) [#12589](https://github.com/morluto/rea/pull/12589) [#12599](https://github.com/morluto/rea/pull/12599) [#12591](https://github.com/morluto/rea/issues/12591) [#12002](https://github.com/morluto/rea/pull/12002) [#12489](https://github.com/morluto/rea/pull/12489) [#12487](https://github.com/morluto/rea/issues/12487). Thanks @anant8140, @Plastic-time.
- Browser capture admits relative Playwright trace paths through the CLI, validates large scenario reference lists, retains wide native numeric exclusions, reports capture-script semantic limits, keeps invalid CDP and Playwright response statuses unknown while preserving the trace’s reported status and error, bounds retained network-body verification memory, and speeds up script export conflict detection. [4822082](https://github.com/morluto/rea/commit/48220827c484ae0ecb82d3122ff74aa3e23859c8) [#10575](https://github.com/morluto/rea/pull/10575) [#10359](https://github.com/morluto/rea/pull/10359) [#10343](https://github.com/morluto/rea/pull/10343) [#10341](https://github.com/morluto/rea/issues/10341) [#11755](https://github.com/morluto/rea/pull/11755) [#11565](https://github.com/morluto/rea/issues/11565) [#12296](https://github.com/morluto/rea/pull/12296) [#12292](https://github.com/morluto/rea/issues/12292) [#12231](https://github.com/morluto/rea/pull/12231) [#12225](https://github.com/morluto/rea/pull/12225) [#12724](https://github.com/morluto/rea/pull/12724). Thanks @chessing234, @kaoru0822-kitauji, @ShuaixinHuang.
- JavaScript analysis retains large async chunk collections, proven property presence at reads, shared array-iterator prototype effects, projected array dependencies, and lexical ordering across standalone blocks. It preserves uncertainty before initialization and after immutable pattern targets, and fixes V8 code-cache header handling. CommonJS wrapper redeclarations no longer invent application owners. Destructuring retains dependencies across const aliases, inactive defaults, and nested numeric properties. [#10362](https://github.com/morluto/rea/pull/10362) [#12477](https://github.com/morluto/rea/pull/12477) [#7559](https://github.com/morluto/rea/issues/7559) [#12493](https://github.com/morluto/rea/pull/12493) [#12490](https://github.com/morluto/rea/issues/12490) [#12519](https://github.com/morluto/rea/pull/12519) [#12558](https://github.com/morluto/rea/pull/12558) [#12701](https://github.com/morluto/rea/pull/12701) [#12682](https://github.com/morluto/rea/pull/12682) [#12673](https://github.com/morluto/rea/pull/12673) [#10279](https://github.com/morluto/rea/pull/10279) [#12084](https://github.com/morluto/rea/pull/12084) [#12513](https://github.com/morluto/rea/pull/12513) [#12613](https://github.com/morluto/rea/pull/12613) [#12595](https://github.com/morluto/rea/pull/12595). Thanks @coygeek, @kaoru0822-kitauji, @SII-YDD, @XiaoBinGan.
- ELF readers preserve literal directories in origin expansion, decode 32-bit PRPSINFO values correctly, and retain readable build IDs beside compressed notes. They preserve GNU version slots and dynamic-string diagnostics and distinguish an exhausted string table from a capped scan. ELF admission validates dynamic table framing, section and zlib declarations, interpreter sizes, and dependency table extents, and preserves unwind budget facts. [#10215](https://github.com/morluto/rea/pull/10215) [#10189](https://github.com/morluto/rea/pull/10189) [#12674](https://github.com/morluto/rea/pull/12674) [#12685](https://github.com/morluto/rea/pull/12685) [#12678](https://github.com/morluto/rea/pull/12678) [#12693](https://github.com/morluto/rea/pull/12693) [#12445](https://github.com/morluto/rea/pull/12445) [#12193](https://github.com/morluto/rea/pull/12193) [#12113](https://github.com/morluto/rea/pull/12113) [#12344](https://github.com/morluto/rea/pull/12344) [#12308](https://github.com/morluto/rea/pull/12308). Thanks @kaoru0822-kitauji, @wunianze666-netizen, @XiaoBinGan.
- PE readers reject out-of-file resource directories before applying the entry budget, validate certificate framing before capacity checks, and bound TLS and export reads to declared section content. GGUF readers reserve framing for fields following metadata values. UEFI extraction accepts the same `max_volumes` and `max_files` scan controls as inspection. [#10375](https://github.com/morluto/rea/pull/10375) [#12336](https://github.com/morluto/rea/pull/12336) [#12432](https://github.com/morluto/rea/pull/12432) [#12338](https://github.com/morluto/rea/pull/12338) [#12538](https://github.com/morluto/rea/pull/12538).
- Gradle recognizes metadata via the root version marker, reports unfamiliar format versions, and preserves variant identity. Maven preserves qualified property keys and non-ASCII whitespace in POM version values, and matches declarations in the project namespace. NuGet handles OPC part-name equivalence and rejects invalid manifest relationship target modes. [#12488](https://github.com/morluto/rea/pull/12488) [#12648](https://github.com/morluto/rea/pull/12648) [#12677](https://github.com/morluto/rea/pull/12677) [#11860](https://github.com/morluto/rea/pull/11860) [#12672](https://github.com/morluto/rea/pull/12672) [#12691](https://github.com/morluto/rea/pull/12691) [#12684](https://github.com/morluto/rea/pull/12684) [#12714](https://github.com/morluto/rea/pull/12714). Thanks @ShuaixinHuang, @xu91102.
- Android mapping inspection reports residual signatures without a mapping member. Boot and OTA readers validate boot headers, vendor ramdisk tables, and OTA manifest and signature extents before capacity checks. MIPS inspection identifies unsupported Android relocation declarations. Harmony inspection matches manifests at exact archive-root paths. Deno lockfile inspection retains valid specifiers alongside undecodable rows. [#12494](https://github.com/morluto/rea/pull/12494) [#12396](https://github.com/morluto/rea/pull/12396) [#12395](https://github.com/morluto/rea/pull/12395) [#12431](https://github.com/morluto/rea/pull/12431) [#12397](https://github.com/morluto/rea/pull/12397) [#12700](https://github.com/morluto/rea/pull/12700) [#12667](https://github.com/morluto/rea/pull/12667).

- Mach-O parsing validates symbol extents before the hardening scan limit and maps high-backed segments in their declared virtual range. Hopper verifies the Mach-O profile signature before loader selection. ELF and Android OTA share exact-frame Zstandard decoding. [#12465](https://github.com/morluto/rea/pull/12465) [#12479](https://github.com/morluto/rea/pull/12479) [#12485](https://github.com/morluto/rea/pull/12485) [#12416](https://github.com/morluto/rea/pull/12416) [#12398](https://github.com/morluto/rea/issues/12398).
- GPU inspection reports malformed containers as `invalid_format` and validates standalone PTX encoding during discovery. Core-note reads respect the recorded source range, and PyInstaller and Swift readers check entry framing and vtable bounds before applying capacity ceilings. [#10644](https://github.com/morluto/rea/pull/10644) [#12707](https://github.com/morluto/rea/pull/12707) [#12634](https://github.com/morluto/rea/pull/12634) [#12622](https://github.com/morluto/rea/pull/12622) [#12627](https://github.com/morluto/rea/pull/12627).
- Go SBOM export retains local modules without Package URL namespaces. Managed inspection retains module identity when its name is unreadable. The reference-source importer preserves cancellation during policy-file cleanup, and process capture handles Darwin-helper exit without crashing the host. [#12293](https://github.com/morluto/rea/pull/12293) [#12441](https://github.com/morluto/rea/pull/12441) [#12323](https://github.com/morluto/rea/pull/12323) [#11714](https://github.com/morluto/rea/pull/11714). Thanks @IvenKooLab.
- MCP doctor honors output choices on argument errors. Capture image readers validate PNG headers, and trace and keyed-archive errors expose the enforced parser limit. Sigrok catalog scans retain selected decoder rows only. The documentation site resolves authored links to their published routes. [#2693](https://github.com/morluto/rea/pull/2693) [#12310](https://github.com/morluto/rea/pull/12310) [#12335](https://github.com/morluto/rea/pull/12335) [#12324](https://github.com/morluto/rea/pull/12324) [#12284](https://github.com/morluto/rea/pull/12284) [#12453](https://github.com/morluto/rea/pull/12453). Thanks @jasonchen505.

### ⚠ BREAKING CHANGES

- Evidence records and hand-built bundles require `evidence_format: 2`. Recreate older observations, bundles, and snapshots with 6.10. Re-exporting old observations does not update their identities. Read `subject.identity` in place of `subject.digest`, `subject.format`, and `subject.architecture` (file identities use `sha256`). Every record has a subject, using an explicit unknown identity when appropriate. Identity, including an artifact's selection, participates in Evidence IDs. Recreate 6.7-era artifact summaries before using `compare_artifacts`. [#11416](https://github.com/morluto/rea/pull/11416) [#10861](https://github.com/morluto/rea/pull/10861).
- Snapshots use `target: {kind, identity}` and a non-null `execution.subject: {identity, name, local_path}`. Binding errors use the same target shape. Universal Mach-O Evidence IDs include the selected slice. Live page tools and their views use a `{kind: "url", url, origin}` identity with credentials removed, null origin for opaque URLs, and null subject name and local path. Withheld or unreadable URLs retain an unknown identity. Recreate affected Evidence and snapshots. [#11551](https://github.com/morluto/rea/pull/11551) [PR 11559](https://github.com/morluto/rea/pull/11559/files).
- Process captures require `manifest.root_process`. Their subject identity is `{kind: "process", pid, start_time, executable_sha256}` when observed, `{kind: "unknown", reason: "not-observed"}` when the start identity could not be read, and `{kind: "unknown", reason: "withheld-by-caller"}` when PID normalization is enabled. Accept `cleanup_outcome: "cleaned"` on quiesced settlements. Recreate saved process Evidence. Existing omission semantics still apply: `raw_data` is omitted when it equals `data`, and `residual_unknowns` is omitted when there are none. [#11568](https://github.com/morluto/rea/pull/11568) [#10481](https://github.com/morluto/rea/pull/10481) [#8032](https://github.com/morluto/rea/issues/8032) [#10956](https://github.com/morluto/rea/pull/10956). Thanks @gensokyo-dev, @N0zoM1z0, @Rinkia, @wunianze666-netizen.
- Rizin command Evidence and GDB startup and console Evidence use `{kind: "session", session_kind, id, target}`. The session target identifies the initial launch file when REA can observe it. GDB accepts an optional executable. Without one, or when the file identity could not be observed, the target is unknown with reason `not-observed`. The binding describes the launch file only. The current inferior's identity requires a separate observation. Recreate debugger Evidence because its IDs change. [PR 11570](https://github.com/morluto/rea/pull/11570/files) [PR 11572](https://github.com/morluto/rea/pull/11572/files) [230db70](https://github.com/morluto/rea/commit/230db70fb473dd15928ae6c1a885f7e8a5507dae) [#11710](https://github.com/morluto/rea/pull/11710) [#11581](https://github.com/morluto/rea/issues/11581). Thanks @gensokyo-dev, @N0zoM1z0.
- Ghidra and Hopper profiles replace hand-bumped markers with `analysis_profile.parameters.producer` containing `rea_version` and `sources_sha256`. Ghidra drops `bridge_sources_sha256` and version suffixes on selection values. Hopper drops `function_dossier_coverage`. Profiles and Evidence IDs change. Open the target and save a fresh snapshot. [#11320](https://github.com/morluto/rea/pull/11320).
- Ghidra requires a supported 12.x build starting at 12.2 and a JDK within that build's declared range (25 or newer for the verified 12.2 build). For a DOS COM file accepted by ComLoader, read the reported `load_address` (now linear `0x100`). The BinaryLoader fallback still uses `1000:0100`. [#12081](https://github.com/morluto/rea/pull/12081) [#12086](https://github.com/morluto/rea/pull/12086).
- IDA attached registrations must explicitly set `"protocol": "native"` and use the native plugin endpoint for an open GUI database. Migrate legacy 1.4 proxy registrations to that mode or to an ida-pro-mcp 2.x supervisor in headless mode. `procedure_callers` is removed from IDA profiles, and IDA assembly/instruction tools drop the `may_show_ui` annotation. [#10846](https://github.com/morluto/rea/pull/10846) [#11546](https://github.com/morluto/rea/pull/11546) [#10516](https://github.com/morluto/rea/issues/10516).
- Use `rea mcp` or `rea --mcp` in place of `rea <command> --mcp`. Regenerate shell hooks with `rea completions <shell>` and update Markdown argument-diagnostic snapshots for the new rendering. Flag-shaped unknown MCP subcommands honor the selected output format. [7d502dd](https://github.com/morluto/rea/commit/7d502ddb0d8d80d0e16a80b0edc813f704e3ac31) [#11724](https://github.com/morluto/rea/pull/11724) [62014b5](https://github.com/morluto/rea/commit/62014b566d79c563933e32182c4e7515fd9a54e2) [#11742](https://github.com/morluto/rea/pull/11742) [#10583](https://github.com/morluto/rea/issues/10583) [#11654](https://github.com/morluto/rea/issues/11654). Thanks @gensokyo-dev, @N0zoM1z0.
- MCP rejects `full` input and output schema profiles. Remove those settings or select `compact`. An unset `REA_MCP_OUTPUT_SCHEMA_PROFILE` now means `off`; set it to `compact` to receive `tools/list[].outputSchema`. MCP limit errors omit `details.limit.cli_flag`; the CLI still supplies its own flag when applicable. [#10693](https://github.com/morluto/rea/pull/10693) [#11413](https://github.com/morluto/rea/pull/11413).
- Use absolute local paths in MCP calls to `inspect_pcap_capture`, `start_rizin_debug_session`, `start_gdb_session` (including `inferior_tty`), `load_frida_script`, and `instrument_with_frida`. CLI `--script-file` still accepts a relative path and records the resolved absolute `source_path`. [#11508](https://github.com/morluto/rea/pull/11508) [#11079](https://github.com/morluto/rea/issues/11079) [#11580](https://github.com/morluto/rea/pull/11580) [#11506](https://github.com/morluto/rea/issues/11506).
- Native `rea analyze` rejects JavaScript-only options such as `--integrity-policy` with `invalid_request` naming the flag. Pass those options only for JavaScript targets. For `inspect-managed-members --detail summary`, rename `--evidence-bundle <path>` to `--evidence_output <path>` and read `.summary` and `.evidence_bundle` in stdout. Publication failures use the shared error shape. Composite CLI failures such as those from `compare-managed-members` can carry completed inputs as `details.argument_observations[]` entries with `{argument, observation}`. [PR 10808](https://github.com/morluto/rea/pull/10808/files) [PR 10845](https://github.com/morluto/rea/pull/10845/files) [PR 10961](https://github.com/morluto/rea/pull/10961/files).
- For a missing, unreadable, or non-regular target-selected plist, decode `target_unavailable` with `details.path` and `reason` in place of `invalid_request` with input issues. Open a plist outside the current app bundle or resource root as a separate target. [#9754](https://github.com/morluto/rea/pull/9754) [#10798](https://github.com/morluto/rea/pull/10798). Thanks @Anandumv.
- In Cutter JSON command output, integers beyond JavaScript's safe range are decimal strings. Parse them with a lossless integer type. Cutter's `output_truncated` and `document_generation` may be null. Treat truncation as unknown and list sessions again before choosing `expected_generation`. GDB MI decodes `\e` to ESC instead of rejecting the record. [#12457](https://github.com/morluto/rea/pull/12457) [#10726](https://github.com/morluto/rea/pull/10726).
- ADB package output preserves whitespace in `version_name`. Decode `numeric_issues` and `coverage`; malformed `versionCode` and `user_id` declarations make coverage partial. For a malformed version token such as `45abc`, expect a `version_code` issue with reason `invalid_format`, an increased issue total, and a null version code unless a later valid declaration supplies it. [1adc3fa](https://github.com/morluto/rea/commit/1adc3fa5532c9ac96fe44620c051e943af45504c) [#10519](https://github.com/morluto/rea/pull/10519) [#7123](https://github.com/morluto/rea/issues/7123) [#7271](https://github.com/morluto/rea/issues/7271) [#7281](https://github.com/morluto/rea/issues/7281) [#7388](https://github.com/morluto/rea/issues/7388) [#7409](https://github.com/morluto/rea/issues/7409) [#7534](https://github.com/morluto/rea/issues/7534) [#7692](https://github.com/morluto/rea/issues/7692) [#8067](https://github.com/morluto/rea/issues/8067) [#8141](https://github.com/morluto/rea/issues/8141) [#8302](https://github.com/morluto/rea/issues/8302) [#9195](https://github.com/morluto/rea/issues/9195) [#10172](https://github.com/morluto/rea/issues/10172) [#10389](https://github.com/morluto/rea/issues/10389). Thanks @1052326311, @2SinceJuly, @carcraze, @coygeek, @deepakrakshit, @Eldergenix, @gensokyo-dev, @HeadmasterEggy, @Hiba-Malik, @kittimzhe, @mawahnnie, @N0zoM1z0, @Rinkia, @saariuslystoned, @ShuaixinHuang, @sx4im, @theo-73, @wunianze666-netizen.
- Update coverage decoders for native initializers and kernel build configs to accept `partial` for observed but incomplete coverage and `unknown` when completeness could not be established. ELF unwind ranges use `partial` in place of `incomplete`, and capped model metadata arrays use `partial` in place of `preview`. [#11483](https://github.com/morluto/rea/pull/11483) [#11486](https://github.com/morluto/rea/pull/11486) [#11463](https://github.com/morluto/rea/pull/11463) [#11469](https://github.com/morluto/rea/pull/11469).
- Managed member comparison uses tagged objects in `limitations[]`; read `code` and `side` in place of `limitation_reasons` or message prefixes. Recreate managed observations. Supply explicit nullable `assembly`, boolean `nesting_read`, and `signature_resolution` as `"type-names-v2"` or null. Null is only valid without examined members, references, call edges, or field accesses. The historical bare-name comparison mode is removed. Call edges and field accesses require `target_row_resolved`. [#11177](https://github.com/morluto/rea/pull/11177) [#10952](https://github.com/morluto/rea/pull/10952) [#11334](https://github.com/morluto/rea/pull/11334) [PR 10992](https://github.com/morluto/rea/pull/10992/files).
- Recreate JavaScript and Electron captures missing runtime `scripts.parse_failed_total` or active Electron `parameters.resolved_paths`. Application analysis requires `statistics.skipped_javascript_files` and `summary.protocol_registrations`. Original-source and module-edge links require `source_index` and `declaration_index`. [#10958](https://github.com/morluto/rea/pull/10958) [#10990](https://github.com/morluto/rea/pull/10990).
- Recreate browser captures using the current producers. Source-map items require `effective_url`, invalid maps require `response_identity`, and mapping rows require `source_index` and `declaration_index`. WebMCP declarations require `schema_property_names_coverage`. Storage results require `content_fingerprints`, `fingerprint_algorithm`, and `fingerprints_complete`; IndexedDB schema fingerprints require `projection_version: 2`. Link rows require `context_url` and `context_scope`. [PR 10991](https://github.com/morluto/rea/pull/10991/files) [PR 11002](https://github.com/morluto/rea/pull/11002/files).
- Browser page inspections require accessibility states, script `frame_id`, and worker `opener_target_id` and `parent_frame_id`. Web-bundle captures require `capture.target_origin`. Scenario network rows with a null redirect predecessor require `redirected_from_transaction_state`. In page network requests, include `redirects: []` when there are no redirects. DOM snapshots require `node_value_length_unit`, and redirect timeline rows require `redirect_response`. Recreate captures before comparing them, including inline inspections. Re-import reference sources so every `exclusions[]` row carries `entry_kind`, using the explicit unknown kind where applicable. [#11344](https://github.com/morluto/rea/pull/11344) [PR 11014](https://github.com/morluto/rea/pull/11014/files) [PR 10897](https://github.com/morluto/rea/pull/10897/files).
- Recreate PCAP Evidence with `dns_queries[].query_labels_hex` and explicit tshark/capinfos identity fields. Recreate desktop state Evidence with `effective_view_policy.sqlite_view_bytes`, SQLite Evidence with `worker_timeout_ms`, and Dart AOT Evidence with `string_pool.policy`. [PR 10879](https://github.com/morluto/rea/pull/10879/files) [PR 10886](https://github.com/morluto/rea/pull/10886/files).
- Recreate Android packages, component views, and reference observations with component declaration facets, `target_definition`, and `direct_invokes_coverage`. Declaration coverage and counts drop `unknown`; manifest views declare `facet: "manifest"`. JNI failures with kind `integrity` require `integrity_check`. [#11624](https://github.com/morluto/rea/pull/11624) [PR 10904](https://github.com/morluto/rea/pull/10904/files).
- Recreate native Evidence for Mach-O encryption, malformed slice causes, import facts and symbol `runtime_name`; ELF import/export encoding and export visibility; value-flow `limits`; load-image permissions and relocation symbols; Swift `type_reference_kind`; and GPU `amd_target_metadata`. Update strict readers for removed legacy values such as unknown ELF export visibility and `modinfo_field_exceeds_limit`. [PR 10946](https://github.com/morluto/rea/pull/10946/files).
- Recreate inventory Evidence missing ESP `format_metadata.flash_dump`, PE signer observations missing `unsigned_attribute_oids`, and firmware inspection or extraction results missing `analysis_timeout_ms`. [#11595](https://github.com/morluto/rea/pull/11595).

Full contribution record: [1589 commits and 1383 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.10.0/docs/releases/6.10.0.contributions.json).

## [6.9.0](https://github.com/morluto/rea/compare/rea-agents-6.8.0...rea-agents-6.9.0) (2026-11-11)

### Highlights

- Build and test desktop tasks from recorded application state, including downloaded Linux apps, reusable build computers and multiple tasks per capture.
- Inspect more shipped artifacts offline: standalone application bundles, embedded firmware, NTFS acquisitions, API contracts and V8 code-cache containers.
- Keep native and runtime investigations grounded in retained Evidence, with paged results, explicit coverage and recoverable resource limits.

### Changes

- Analyze targets and create private runtimes on fixed local ReFS volumes as well as NTFS, preserving persistent ACL, file identity, snapshot and cleanup checks. [#10086](https://github.com/morluto/rea/pull/10086). Thanks @QianNangong.
- Capture, export and witness desktop tasks inside a build computer; keep an agentenv computer available through MCP and prepare a build host from one command. [#8954](https://github.com/morluto/rea/pull/8954), [#9041](https://github.com/morluto/rea/pull/9041), [#9045](https://github.com/morluto/rea/pull/9045), [#9049](https://github.com/morluto/rea/pull/9049), [#9199](https://github.com/morluto/rea/pull/9199). Thanks @earakely-scale.
- Install desktop apps from SHA-256-pinned AppImages or upstream archives, retain selected package dependencies, and isolate explicitly declared build secrets. [#9215](https://github.com/morluto/rea/pull/9215), [#9112](https://github.com/morluto/rea/pull/9112), [#9225](https://github.com/morluto/rea/pull/9225). Thanks @earakely-scale.
- Choose seed/end checkpoints, open seed documents at launch, build several tasks from one capture, and evaluate unreadable app state through headless checks or a screen judge. [#9037](https://github.com/morluto/rea/pull/9037), [#9054](https://github.com/morluto/rea/pull/9054), [#9216](https://github.com/morluto/rea/pull/9216), [#9217](https://github.com/morluto/rea/pull/9217), [issue morluto/rea#9676](https://github.com/morluto/rea/issues/9676). Thanks @earakely-scale.
- Read gzip and XML desktop documents and draft assertions for nested fields, attribute text, child text and member counts. [#9050](https://github.com/morluto/rea/pull/9050), [#9111](https://github.com/morluto/rea/pull/9111), [#9114](https://github.com/morluto/rea/pull/9114), [#9132](https://github.com/morluto/rea/pull/9132), [#9185](https://github.com/morluto/rea/pull/9185). Thanks @earakely-scale.
- Inventory and extract .NET single-file, Bun standalone and Deno compile executables, with caller-selected entries and output destinations. [#3787](https://github.com/morluto/rea/pull/3787), [#4031](https://github.com/morluto/rea/pull/4031), [#6998](https://github.com/morluto/rea/pull/6998), [#8527](https://github.com/morluto/rea/pull/8527), [issue morluto/rea#2352](https://github.com/morluto/rea/issues/2352), [issue morluto/rea#3490](https://github.com/morluto/rea/issues/3490). Thanks @gensokyo-dev, @jsk1004ha, @matbrgz, @mvanhorn, @Rinkia, @Zhong-fan.
- Read UnityFS bundles, Godot 3 PCK archives, WeChat mini-program packages, Zstandard ZIP members and classic iNES regions. [#7699](https://github.com/morluto/rea/pull/7699), [#7781](https://github.com/morluto/rea/pull/7781), [#8148](https://github.com/morluto/rea/pull/8148), [#7780](https://github.com/morluto/rea/pull/7780), [#2816](https://github.com/morluto/rea/pull/2816). Thanks @blankym, @gensokyo-dev, @ShuaixinHuang, @XiaoBinGan, @Zhong-fan.
- Inspect and extract Intel HEX, Motorola S-record, U-Boot uImage/FIT, ESP flash, UF2 and DfuSe firmware regions while retaining their container declarations. [#7136](https://github.com/morluto/rea/pull/7136), [#7234](https://github.com/morluto/rea/pull/7234), [#7771](https://github.com/morluto/rea/pull/7771), [#7498](https://github.com/morluto/rea/pull/7498), [#8228](https://github.com/morluto/rea/pull/8228), [#8230](https://github.com/morluto/rea/pull/8230). Thanks @555aaditya, @Entrpi, @gensokyo-dev, @iamcipherdev.
- Inventory offline NTFS MFT records and paired USN journal acquisitions; retain source names, journal-version coverage and verified extension-attribute ownership. [#9911](https://github.com/morluto/rea/pull/9911), [#9914](https://github.com/morluto/rea/pull/9914), [#9957](https://github.com/morluto/rea/pull/9957), [#10006](https://github.com/morluto/rea/pull/10006), [issue morluto/rea#9867](https://github.com/morluto/rea/issues/9867). Thanks @2SinceJuly, @gensokyo-dev, @jayykernel, @N0zoM1z0.
- Inspect V8 code-cache headers and retained byte patterns without executing the cache; report Electron cachedData boundaries and custom URL protocol registrations. [#8993](https://github.com/morluto/rea/pull/8993), [#9501](https://github.com/morluto/rea/pull/9501), [#2978](https://github.com/morluto/rea/pull/2978). Thanks @2SinceJuly, @gensokyo-dev, @UnknownHacker1, @XiaoBinGan.
- Inventory local OpenAPI operations and GraphQL SDL fields/references; compare static JavaScript endpoints with HAR observations. [#9104](https://github.com/morluto/rea/pull/9104), [#9140](https://github.com/morluto/rea/pull/9140), [#9090](https://github.com/morluto/rea/pull/9090), [issue morluto/rea#3591](https://github.com/morluto/rea/issues/3591). Thanks @gensokyo-dev, @Y0UW1SH.
- Import saved Playwright v10 trace Evidence, page scenario summaries, reuse saved response values across steps, and validate browser scenarios offline. [#9127](https://github.com/morluto/rea/pull/9127), [#7120](https://github.com/morluto/rea/pull/7120), [#7267](https://github.com/morluto/rea/pull/7267), [#7343](https://github.com/morluto/rea/pull/7343), [issue morluto/rea#5488](https://github.com/morluto/rea/issues/5488), [issue morluto/rea#6167](https://github.com/morluto/rea/issues/6167). Thanks @debavelaerel, @earakely-scale, @gensokyo-dev, @jayykernel, @kaoru0822-kitauji, @z2Ace0107.
- Replay captured environment writes, including variable member sets, sorted creates, references, toggles and subsequent reads that explain the resulting state. [#7260](https://github.com/morluto/rea/pull/7260), [#7274](https://github.com/morluto/rea/pull/7274), [#7332](https://github.com/morluto/rea/pull/7332), [#7539](https://github.com/morluto/rea/pull/7539), [#7600](https://github.com/morluto/rea/pull/7600). Thanks @earakely-scale.
- Apply selected R8 mappings, inspect Android manifest component declarations, link static JNI candidates and trace callers of external DEX methods. [#7456](https://github.com/morluto/rea/pull/7456), [#7379](https://github.com/morluto/rea/pull/7379), [#7472](https://github.com/morluto/rea/pull/7472), [#8154](https://github.com/morluto/rea/pull/8154), [issue morluto/rea#4448](https://github.com/morluto/rea/issues/4448), [issue morluto/rea#6329](https://github.com/morluto/rea/issues/6329), [issue morluto/rea#6403](https://github.com/morluto/rea/issues/6403), [issue morluto/rea#7811](https://github.com/morluto/rea/issues/7811). Thanks @555aaditya, @coygeek, @gensokyo-dev, @harshjohiya, @jayykernel, @Rinkia, @xu91102.
- Expose managed field defaults, project retained member views, suggest Unity managed members and retain IL2CPP v108 header/string Evidence. [#8015](https://github.com/morluto/rea/pull/8015), [#7968](https://github.com/morluto/rea/pull/7968), [#5511](https://github.com/morluto/rea/pull/5511), [#9925](https://github.com/morluto/rea/pull/9925), [issue morluto/rea#7282](https://github.com/morluto/rea/issues/7282). Thanks @379061296, @8rulerstar, @dhruvac29, @Entrpi, @gensokyo-dev, @Henglie, @kaoru0822-kitauji, @ShuaixinHuang, @XiaoBinGan, @xu91102.
- Report ELF/PE/Mach-O hardening, per-slice Mach-O encryption, initializer/finalizer functions and ELF function ranges recovered from unwind tables. [#8524](https://github.com/morluto/rea/pull/8524), [#5359](https://github.com/morluto/rea/pull/5359), [#9574](https://github.com/morluto/rea/pull/9574), [#9585](https://github.com/morluto/rea/pull/9585), [issue morluto/rea#4306](https://github.com/morluto/rea/issues/4306). Thanks @chordpli, @coygeek, @gensokyo-dev, @mvanhorn.
- Read Linux core-dump process/mapping notes, kernel version/configuration data and Android ELF identity notes; join Apple IPS images to admitted Mach-O slices. [#8830](https://github.com/morluto/rea/pull/8830), [#9573](https://github.com/morluto/rea/pull/9573), [#9502](https://github.com/morluto/rea/pull/9502), [#9570](https://github.com/morluto/rea/pull/9570). Thanks @2SinceJuly, @mvanhorn, @rishikeshgowdakk, @saariuslystoned.
- Open native extension/framework/XPC/plugin bundles, retain LLDB source coordinates and recover bounded Go string literals from pointer/length headers. [#8117](https://github.com/morluto/rea/pull/8117), [#2800](https://github.com/morluto/rea/pull/2800), [#9206](https://github.com/morluto/rea/pull/9206). Thanks @kaoru0822-kitauji, @matbrgz, @saariuslystoned.
- Reuse Ghidra projects through verified copies and checkpoint owned Programs across sessions; add Windows P0 DOS MZ and RISC-V ilp32 admission. [#7236](https://github.com/morluto/rea/pull/7236), [#9236](https://github.com/morluto/rea/pull/9236), [#7144](https://github.com/morluto/rea/pull/7144), [#8229](https://github.com/morluto/rea/pull/8229), [issue morluto/rea#1048](https://github.com/morluto/rea/issues/1048). Thanks @akushonkamen, @corysutyak, @dark13b, @Entrpi, @gensokyo-dev.
- Retry failed Kuna or directory decompiles independently and preserve stored pointer references and decompile-export source facts. [#8793](https://github.com/morluto/rea/pull/8793), [#8811](https://github.com/morluto/rea/pull/8811), [#8851](https://github.com/morluto/rea/pull/8851), [#8805](https://github.com/morluto/rea/pull/8805).
- Read selected Evidence records and discover missing links without transferring whole bundles; aggregate retained comparison references and compare artifact inventories. [#8528](https://github.com/morluto/rea/pull/8528), [#8633](https://github.com/morluto/rea/pull/8633), [#8267](https://github.com/morluto/rea/pull/8267), [#7869](https://github.com/morluto/rea/pull/7869), [issue morluto/rea#7678](https://github.com/morluto/rea/issues/7678), [issue morluto/rea#8214](https://github.com/morluto/rea/issues/8214), [issue morluto/rea#8307](https://github.com/morluto/rea/issues/8307), [issue morluto/rea#8454](https://github.com/morluto/rea/issues/8454). Thanks @Entrpi, @gensokyo-dev, @kaoru0822-kitauji.
- Page retained native observations, procedure/instruction references, feature traces and batch decompile summaries instead of repeating complete results. [#7134](https://github.com/morluto/rea/pull/7134), [#7146](https://github.com/morluto/rea/pull/7146), [#8585](https://github.com/morluto/rea/pull/8585), [#8588](https://github.com/morluto/rea/pull/8588), [#8591](https://github.com/morluto/rea/pull/8591), [#8594](https://github.com/morluto/rea/pull/8594), [#8629](https://github.com/morluto/rea/pull/8629), [#8631](https://github.com/morluto/rea/pull/8631), [issue morluto/rea#8498](https://github.com/morluto/rea/issues/8498), [issue morluto/rea#8510](https://github.com/morluto/rea/issues/8510). Thanks @gensokyo-dev, @kaoru0822-kitauji.
- Expose guided workflows and installed guidance search through CLI/MCP, recover from common argument-name mistakes, and support CSV/TSV analysis views. [#6995](https://github.com/morluto/rea/pull/6995), [#6996](https://github.com/morluto/rea/pull/6996), [#8305](https://github.com/morluto/rea/pull/8305), [#8649](https://github.com/morluto/rea/pull/8649), [#7254](https://github.com/morluto/rea/pull/7254), [issue morluto/rea#2146](https://github.com/morluto/rea/issues/2146), [issue morluto/rea#5482](https://github.com/morluto/rea/issues/5482), [issue morluto/rea#6916](https://github.com/morluto/rea/issues/6916), [issue morluto/rea#6918](https://github.com/morluto/rea/issues/6918), [issue morluto/rea#8290](https://github.com/morluto/rea/issues/8290). Thanks @coygeek, @Deepak-Kambala, @gensokyo-dev, @HarsH-1877, @jayykernel, @kaoru0822-kitauji, @pablodiazjorge, @Tapraj-Pathak.
- Select MCP tool families and compact output schemas; refresh provider candidates without switching and inspect provider-selection/release-verification diagnostics. [#7228](https://github.com/morluto/rea/pull/7228), [#7218](https://github.com/morluto/rea/pull/7218), [#8487](https://github.com/morluto/rea/pull/8487), [#8485](https://github.com/morluto/rea/pull/8485), [#9171](https://github.com/morluto/rea/pull/9171), [#9603](https://github.com/morluto/rea/pull/9603), [issue morluto/rea#2512](https://github.com/morluto/rea/issues/2512), [issue morluto/rea#3246](https://github.com/morluto/rea/issues/3246), [issue morluto/rea#8403](https://github.com/morluto/rea/issues/8403), [issue morluto/rea#9134](https://github.com/morluto/rea/issues/9134), [issue morluto/rea#9136](https://github.com/morluto/rea/issues/9136). Thanks @0xLLVEL, @2SinceJuly, @akshad-exe, @codebuff-team, @gensokyo-dev, @Henglie, @phucicb-hub, @wu546526.
- Add non-executing process-scenario dry runs, opt-in command timings and caller-selected reference-source exclusions. [#8469](https://github.com/morluto/rea/pull/8469), [#7042](https://github.com/morluto/rea/pull/7042), [#2630](https://github.com/morluto/rea/pull/2630), [issue morluto/rea#2443](https://github.com/morluto/rea/issues/2443), [issue morluto/rea#5484](https://github.com/morluto/rea/issues/5484), [issue morluto/rea#8398](https://github.com/morluto/rea/issues/8398). Thanks @2SinceJuly, @dhruvac29, @gensokyo-dev, @jayykernel, @matbrgz, @trackoor, @YunzhouLi-hub.
- Make resource-budget failures actionable across CLI/MCP and read per-call limits from the selected operation snapshot. [#9706](https://github.com/morluto/rea/pull/9706), [#9889](https://github.com/morluto/rea/pull/9889), [issue morluto/rea#9881](https://github.com/morluto/rea/issues/9881).
- Ship self-contained Claude Code/Codex plugin installs and a Cursor Marketplace plugin; add CodeBuddy and LM Studio setup registration. [#7514](https://github.com/morluto/rea/pull/7514), [#9878](https://github.com/morluto/rea/pull/9878), [#2492](https://github.com/morluto/rea/pull/2492), [#8611](https://github.com/morluto/rea/pull/8611), [issue morluto/rea#2490](https://github.com/morluto/rea/issues/2490). Thanks @cainiao1992, @cpruijsen, @GamerDubz, @gensokyo-dev.
- Inspect Windows Shell Link files and qualify recognized Python 3.14/3.15 pyc headers; choose Rizin decoder and map address for one-shot commands. [#7859](https://github.com/morluto/rea/pull/7859), [#8927](https://github.com/morluto/rea/pull/8927), [#8991](https://github.com/morluto/rea/pull/8991), [issue morluto/rea#8206](https://github.com/morluto/rea/issues/8206). Thanks @Entrpi, @mvanhorn, @XiaoBinGan, @xuanhieu.
- Register REA with Cline through its native MCP client settings during setup. [#10128](https://github.com/morluto/rea/pull/10128), [issue morluto/rea#10127](https://github.com/morluto/rea/issues/10127). Thanks @bramrahmadi.

### Fixes

- Keep UnityFS directory and payload reads within the declared bundle, reject undersized declarations, and prevent appended bytes from replacing the inventory or increasing its work budget. [58a0511660](https://github.com/morluto/rea/commit/58a051166047442b947c604c3f7ccde6707ee9df).
- Validate runtime configuration before doctor reports readiness or registration writes files; preserve the source of malformed stored settings and proposed overrides. [#10102](https://github.com/morluto/rea/pull/10102).
- Retry owned inspection descriptors before fresh process queries, preserve physical failures alongside cancellation, and retain cleanup authority until release succeeds. [#10113](https://github.com/morluto/rea/pull/10113), [#10141](https://github.com/morluto/rea/pull/10141), [#10109](https://github.com/morluto/rea/pull/10109).
- Keep distinct linker-map occurrences when source-map declarations overlap, including path spellings that normalize to the same location. [aa017c61ff](https://github.com/morluto/rea/commit/aa017c61ff3803dea3b823664ae255c4059c19d4), [f668c86271](https://github.com/morluto/rea/commit/f668c862717fd1c63c649a04709191bbe86e4479).
- Preserve remote OpenCode registrations and Hermes YAML anchor consumers instead of treating REA-like text as proof of local ownership. [#5152](https://github.com/morluto/rea/pull/5152), [issue morluto/rea#3325](https://github.com/morluto/rea/issues/3325). Thanks @coygeek, @gensokyo-dev, @xu91102.
- Reject malformed UTF-8 CDP discovery replies, preserve partial Playwright-import Evidence, and retain initial child scope when replaying WebMCP scripts. [#4524](https://github.com/morluto/rea/pull/4524), [#9543](https://github.com/morluto/rea/pull/9543). Thanks @Afloat16, @Plastic-time.
- Report unsupported filesystem paths and host-capacity failures at the responsible adb input boundary; retain local filesystem error provenance. [#6188](https://github.com/morluto/rea/pull/6188). Thanks @chordpli.
- Preserve uncertainty when JavaScript alias walks exhaust their budget, keep unisolated program-var routes unknown, and analyze first-party code before dependencies. [#9387](https://github.com/morluto/rea/pull/9387), [#6778](https://github.com/morluto/rea/pull/6778), [#9341](https://github.com/morluto/rea/pull/9341), [issue morluto/rea#8201](https://github.com/morluto/rea/issues/8201), [issue morluto/rea#9321](https://github.com/morluto/rea/issues/9321). Thanks @gongfpp, @mvanhorn, @Rfxan, @xuanhieu, @yaneyba.
- Resolve relative ESM backslash paths and exported/computed initializers; reject TLS versions and child-process literals Node itself refuses. [#4323](https://github.com/morluto/rea/pull/4323), [#5387](https://github.com/morluto/rea/pull/5387), [#9557](https://github.com/morluto/rea/pull/9557), [#9594](https://github.com/morluto/rea/pull/9594), [issue morluto/rea#4269](https://github.com/morluto/rea/issues/4269). Thanks @6eanut, @ahmed-husssain, @coygeek, @XiaoBinGan.
- Validate PE certificate alignment, name structures and RDN grouping, and distinguish legacy Windows targets before PE header admission. [#9276](https://github.com/morluto/rea/pull/9276), [#9625](https://github.com/morluto/rea/pull/9625), [#10048](https://github.com/morluto/rea/pull/10048), [#10070](https://github.com/morluto/rea/pull/10070), [issue morluto/rea#10003](https://github.com/morluto/rea/issues/10003), [issue morluto/rea#9946](https://github.com/morluto/rea/issues/9946). Thanks @AixSxT, @coygeek, @gensokyo-dev, @N0zoM1z0, @ShuaixinHuang, @wunianze666-netizen.
- Retain UTF-8 ZIP names in desktop exports, resolve nested desktop-entry IDs, and preserve reader inspection failures. [#9431](https://github.com/morluto/rea/pull/9431), [#9563](https://github.com/morluto/rea/pull/9563), [#9773](https://github.com/morluto/rea/pull/9773), [issue morluto/rea#9449](https://github.com/morluto/rea/issues/9449), [issue morluto/rea#9558](https://github.com/morluto/rea/issues/9558), [issue morluto/rea#9766](https://github.com/morluto/rea/issues/9766). Thanks @2SinceJuly, @ShuaixinHuang, @xu91102.
- Report the actual link-time kernel banner, list ELF initializers in images with COPY relocations, and leave cross-code-page shortcut-icon comparisons unknown. [#9690](https://github.com/morluto/rea/pull/9690), [#10084](https://github.com/morluto/rea/pull/10084), [#9691](https://github.com/morluto/rea/pull/9691), [issue morluto/rea#9688](https://github.com/morluto/rea/issues/9688), [issue morluto/rea#9689](https://github.com/morluto/rea/issues/9689). Thanks @Plastic-time, @thunderq10.
- Retain actionable debugger/provider failures: reconnect stale JEB MCP sessions, preserve GDB inferior-TTY checks, and report invalid IDA regex syntax. [#3754](https://github.com/morluto/rea/pull/3754), [#5539](https://github.com/morluto/rea/pull/5539), [#9544](https://github.com/morluto/rea/pull/9544), [issue morluto/rea#5099](https://github.com/morluto/rea/issues/5099). Thanks @akushonkamen, @coygeek, @flitzrrr, @Plastic-time.
- Keep missing native call-input bindings and exhausted MCP discovery pages distinct from absence. [#10088](https://github.com/morluto/rea/pull/10088), [#10017](https://github.com/morluto/rea/pull/10017), [issue morluto/rea#8358](https://github.com/morluto/rea/issues/8358), [issue morluto/rea#9995](https://github.com/morluto/rea/issues/9995). Thanks @coygeek, @gensokyo-dev, @N0zoM1z0.
- Preserve admitted EVM and pwntools replies and completed SQLite member facts through acquisition/finalization failures. [d77cf61](https://github.com/morluto/rea/commit/d77cf6186631743025a1bafb8c5a27262da6128e), [e813c4c](https://github.com/morluto/rea/commit/e813c4c344d2414d1b8dfe42a421792d91b01dcc), [669e617](https://github.com/morluto/rea/commit/669e617eec5422ebce1ab271af0fc7b51e90dc11).
- Attribute keyed-archive errors to the archive argument, distinguish launcher failures from registry errors, and validate capture limiters before starting work. [#7731](https://github.com/morluto/rea/pull/7731), [#7843](https://github.com/morluto/rea/pull/7843), [#7947](https://github.com/morluto/rea/pull/7947), [issue morluto/rea#7292](https://github.com/morluto/rea/issues/7292), [issue morluto/rea#7597](https://github.com/morluto/rea/issues/7597), [issue morluto/rea#7630](https://github.com/morluto/rea/issues/7630), [issue morluto/rea#7638](https://github.com/morluto/rea/issues/7638). Thanks @coygeek, @gensokyo-dev.
- Preserve unknown CDP coordinates and prior-hop response facts, deduplicate scenario guidance and recognize AppKit cell ownership. [#7842](https://github.com/morluto/rea/pull/7842), [#7807](https://github.com/morluto/rea/pull/7807), [#7933](https://github.com/morluto/rea/pull/7933), [#7916](https://github.com/morluto/rea/pull/7916), [issue morluto/rea#7342](https://github.com/morluto/rea/issues/7342), [issue morluto/rea#7426](https://github.com/morluto/rea/issues/7426), [issue morluto/rea#7434](https://github.com/morluto/rea/issues/7434), [issue morluto/rea#7681](https://github.com/morluto/rea/issues/7681). Thanks @coygeek, @gensokyo-dev.
- Read legacy Erlang atom tables correctly, exclude Harmony symlinks from unavailable files, and preserve uncertain JavaScript with-scope member writes. [#7844](https://github.com/morluto/rea/pull/7844), [#7886](https://github.com/morluto/rea/pull/7886), [#7914](https://github.com/morluto/rea/pull/7914), [issue morluto/rea#7418](https://github.com/morluto/rea/issues/7418), [issue morluto/rea#7545](https://github.com/morluto/rea/issues/7545), [issue morluto/rea#7602](https://github.com/morluto/rea/issues/7602). Thanks @coygeek.
- Preserve known artifact metadata without hashes, report missing Ghidra project programs as configuration errors, and retain unbacked file-offset diagnostics. [#7932](https://github.com/morluto/rea/pull/7932), [#8222](https://github.com/morluto/rea/pull/8222), [#8308](https://github.com/morluto/rea/pull/8308), [issue morluto/rea#7341](https://github.com/morluto/rea/issues/7341), [issue morluto/rea#8216](https://github.com/morluto/rea/issues/8216), [issue morluto/rea#8244](https://github.com/morluto/rea/issues/8244). Thanks @coygeek, @kaoru0822-kitauji, @macjayz.
- Scope Hopper recovery to the caller lifetime and preserve Mach-O host-slice, Godot digest, browser-resource and selected-slice distinctions. [#9905](https://github.com/morluto/rea/pull/9905), [#10016](https://github.com/morluto/rea/pull/10016).
- Retain partial OpenAPI Evidence, reject unrepresentable adb activity arguments, and preserve worker, Frida and owned-command failure/cancellation facts through cleanup. [#9908](https://github.com/morluto/rea/pull/9908), [#9918](https://github.com/morluto/rea/pull/9918), [#10055](https://github.com/morluto/rea/pull/10055), [#9963](https://github.com/morluto/rea/pull/9963), [#9964](https://github.com/morluto/rea/pull/9964).
- Decode escaped HAR, qlog and Playwright JSON strings without retaining the fragmented strings that inflated decoder heap usage. [#10139](https://github.com/morluto/rea/pull/10139), [issue morluto/rea#10132](https://github.com/morluto/rea/issues/10132). Thanks @fcumaoglu, @mecrimino.
- Preserve physical web-worker launch failures as the primary error when cancellation overlaps; retain cancellation separately from the exact launcher observation. [#10145](https://github.com/morluto/rea/pull/10145).
- Classify adb wireless-debugging mDNS serials as TCP while preserving USB precedence and unknown device kind. [#10134](https://github.com/morluto/rea/pull/10134). Thanks @rudycelekli.
- Normalize lipo’s i386 CPU spelling before Mach-O slice selection and recognize the `__chk_fail` FORTIFY handler import. [#10136](https://github.com/morluto/rea/pull/10136), [#10036](https://github.com/morluto/rea/pull/10036), [issue morluto/rea#10025](https://github.com/morluto/rea/issues/10025). Thanks @2SinceJuly, @coygeek, @rudycelekli.
- Retain process CLI cleanup owners until delivery, preserve known local retry leases alongside unknown prior cleanup, and align lifecycle boundaries with tagged cancellation facts. [#10147](https://github.com/morluto/rea/pull/10147). Thanks @wunianze666-netizen.
- Count only syntactically valid CSP nonce/hash sources when reporting browser policy. [#10135](https://github.com/morluto/rea/pull/10135). Thanks @rudycelekli.
- Reject ELF tables inside the declared header and unmatched NT_FILE mapping pathnames; keep PE imports within their declared directory bounds. [#10133](https://github.com/morluto/rea/pull/10133), [#10138](https://github.com/morluto/rea/pull/10138), [#10044](https://github.com/morluto/rea/pull/10044). Thanks @rudycelekli, @ShuaixinHuang, @wunianze666-netizen.
- Classify private nested Swift types by their own kind rather than their enclosing declaration. [#10085](https://github.com/morluto/rea/pull/10085), [issue morluto/rea#7501](https://github.com/morluto/rea/issues/7501). Thanks @BeqaKs, @Rinkia.

### ⚠ BREAKING CHANGES

- Settings clients must replace `effect`, `rea_restart_required`, `restart_required` and `restartRequired` with `update_mode` (`runtime`, `restart`, `parameter`) and `pending_restart`. Parameter-supplied limits cannot be changed by the runtime setter; restart-mode values retain their startup value until restart. [#9885](https://github.com/morluto/rea/pull/9885), [be20bdfb26f7](https://github.com/morluto/rea/commit/be20bdfb26f75a573a9cad49d091f5a27f8fc745), [aee1178839dd](https://github.com/morluto/rea/commit/aee1178839dddcc54de42cce6d5d91b7a913034b). Thanks @gensokyo-dev, @N0zoM1z0.
- Process and desktop callers must inspect `details.secondary_failures`/`secondaryFailures`: mixed batches keep physical/provider failures primary and retain typed cancellation with its original cause. Retained descriptors can produce `cleanup_incomplete`; follow the returned recovery instead of treating it as ordinary cancellation. Custom adapters must consume owner-issued inspection/sampling facts and retain their cleanup scopes until release succeeds. [#10141](https://github.com/morluto/rea/pull/10141), [#10113](https://github.com/morluto/rea/pull/10113), [#10109](https://github.com/morluto/rea/pull/10109).
- `rea mcp add --command` now accepts a local stdio launcher only: HTTP(S) executable URLs are rejected before settings writes, and package acquisition is removed. Configure remote transports in each client’s native settings and install/select the local launcher before registration. [#10102](https://github.com/morluto/rea/pull/10102).
- Runtime-instance graph identities now require `identity.capture_evidence_id` in addition to the capture digest and runtime key. Node IDs digest that identity, so regenerate reconciliation Evidence and rebuild node-keyed lookups even when the digest and runtime key are unchanged. [#10063](https://github.com/morluto/rea/pull/10063).
- Retained process symlinks require their stored target bytes; recapture legacy observations that only described a link without retaining its target. [#10082](https://github.com/morluto/rea/pull/10082).
- Function dossiers must record Swift literal inventory and its omissions together. Regenerate one-sided observations through a canonical provider; both-absent unsupported observations remain valid. [#10068](https://github.com/morluto/rea/pull/10068).
- Conformance manifest schema v2 separates exact string markers from fragments and rejects the old ambiguous `strings` field. Regenerate unversioned fixtures with `npm run build:fixtures`. [#9977](https://github.com/morluto/rea/pull/9977).
- Unavailable native/BEAM/Go/Rust view collections return `items.rows: null`, `coverage.status: "unavailable"`, `coverage.total: null` and `coverage.exhausted: false`; recorded empty collections still return `rows: []`. Refresh schemas, stop paging unavailable data and inspect `unknowns`; older saved views retain their recorded facts. [#9893](https://github.com/morluto/rea/pull/9893), [#8291](https://github.com/morluto/rea/pull/8291), [issue morluto/rea#8276](https://github.com/morluto/rea/issues/8276). Thanks @Xinglan233.
- Desktop witnessing requires the current generated verifier: re-export old bundles using their original Evidence/task inputs. Pre-6.9 captures missing required `state.baseline_non_files` are rejected before state inspection, drafting or export; capture the application again to obtain contemporaneous SQLite member facts. [#9898](https://github.com/morluto/rea/pull/9898), [#9470](https://github.com/morluto/rea/pull/9470).
- New browser captures record `save: []` for request actions that save nothing, changing scenario/Evidence digests. Keep historical digests with historical captures and use freshly recorded digests for new ones. [#9896](https://github.com/morluto/rea/pull/9896).
- Selected SQLite rows require `row_offset` and `next_row_offset`; `rows.order` is `rowid`, `primary_key` or `unspecified`. A null next offset means either no continuation or no stated order: an unordered sample can still have `truncated: true`. Inspect both `order` and `truncated` before concluding the sample is complete. [#9331](https://github.com/morluto/rea/pull/9331), [issue morluto/rea#8234](https://github.com/morluto/rea/issues/8234). Thanks @2SinceJuly, @555aaditya.
- Windows entropy Evidence now uses the admitted filesystem path spelling, so fresh analysis of a differently cased caller path can change `evidence_id`. Invalidate or re-key cached associations against the fresh Evidence, retaining old IDs only for their original observations. [#9393](https://github.com/morluto/rea/pull/9393). Thanks @HusnainMaroof.
- `caller_input_paths` values may be ordered arrays of strings as well as strings. Update strict consumers to preserve repeated selections. [#9626](https://github.com/morluto/rea/pull/9626), [#9624](https://github.com/morluto/rea/pull/9624).
- `observe_javascript_runtime` adds required `execution_context_id` fields to scripts and contexts. `context_key` is an opaque capture-local lifetime identity, not a reusable protocol ID, and Evidence identities change. Refresh schemas and recapture when new lifetime associations are needed. [#9471](https://github.com/morluto/rea/pull/9471), [issue morluto/rea#3382](https://github.com/morluto/rea/issues/3382). Thanks @coygeek.
- Refresh cached `inspect_address_context` schemas: unavailable facets may carry typed input or resource-constraint errors while successful sibling facets remain available. [#8444](https://github.com/morluto/rea/pull/8444), [#8424](https://github.com/morluto/rea/pull/8424), [#8419](https://github.com/morluto/rea/pull/8419).
- `analyze_function`/`trace_native_values` require `native_value_flow.limitations` on available and unavailable variants. Ghidra memory effects cover explicit high-p-code `LOAD`/`STORE` operations only; empty effects do not prove no memory access. The `value_flow_effect_scope` profile commitment invalidates older snapshots: retain embedded historical Evidence, reopen without the snapshot and save a fresh one. [#8651](https://github.com/morluto/rea/pull/8651).
- Ghidra byte searches require `skipped_overlays`; loaded overlays no longer count as not loaded, and adjacent initialized blocks are searched with explicit coverage. Reopen targets and save fresh analysis snapshots after the profile/search-policy changes; historical Evidence stays importable. [#8608](https://github.com/morluto/rea/pull/8608), [#8376](https://github.com/morluto/rea/pull/8376), [#8840](https://github.com/morluto/rea/pull/8840), [issue morluto/rea#8374](https://github.com/morluto/rea/issues/8374), [issue morluto/rea#8563](https://github.com/morluto/rea/issues/8563), [issue morluto/rea#8607](https://github.com/morluto/rea/issues/8607).
- `compare_functions` adds `function_match.method: "same-evidence"` when both inputs authenticate to one Evidence ID and entry comparison is unavailable. Accept the new matched variant, retain unknown dimensions and do not infer complete equivalence; one observation cannot have contradictory changed dimensions or hashes. [#8442](https://github.com/morluto/rea/pull/8442), [issue morluto/rea#8367](https://github.com/morluto/rea/issues/8367).
- Kuna `analyze_function` can return `native_value_flow: {available: false, reason, limitations}` instead of null. Check `available` and preserve the provider reason; null means procedure-scoped unrecorded unknown, not confirmed absence. The workflow-profile digest changes: older trace Evidence remains history but must be rerun to satisfy current replay. [#8785](https://github.com/morluto/rea/pull/8785), [issue morluto/rea#8783](https://github.com/morluto/rea/issues/8783).
- The opt-in hot/cold MCP catalog no longer preloads `inspect_analysis_view`. Discover it before use or batch it with its producer; the default full catalog remains available. [#9151](https://github.com/morluto/rea/pull/9151). Thanks @gensokyo-dev.
- `batch_decompile` and retained batch views now use `items[].status: "unavailable"` with `reason: "no_pseudocode"` for null pseudocode, replacing the former `error`/`capability_unavailable` item. Empty or non-text values remain `status: "error"` with `unreadable_output`. Both count toward `failed`; preserve item limitations and accept historical error items. [#8737](https://github.com/morluto/rea/pull/8737), [issue morluto/rea#8736](https://github.com/morluto/rea/issues/8736).
- `import_evidence_bundle`/CLI `evidence-import` now reject snapshot-shaped JSON with `invalid_request` instead of `evidence_integrity_mismatch`. Restore it with `open_binary.snapshot_path` or a compatible CLI `--snapshot`; bundle imports require a canonical bundle from `export_evidence_bundle`. [#8867](https://github.com/morluto/rea/pull/8867).
- REA-launched Chromium keeps its sandbox. If launch fails on root/container hosts, first enable host sandbox support, such as a suitable non-root user or namespace/setuid facilities. The explicit `REA_BROWSER_NO_SANDBOX=true` fallback disables Chromium’s sandbox and does not establish an REA isolation boundary. [#8738](https://github.com/morluto/rea/pull/8738), [issue morluto/rea#8722](https://github.com/morluto/rea/issues/8722). Thanks @chordpli, @hkeysai.
- Fresh objdump Evidence changes provider identity from `gnu.objdump`/`GNU objdump` to `{id: "objdump.command", name: "objdump command", version: null}`; launch errors use the same ID and architecture-list subjects may be null. Update provider-keyed caches/readers and retain the selected executable parameters without assuming GNU semantics; historical Evidence stays readable. [#8824](https://github.com/morluto/rea/pull/8824), [issue morluto/rea#8823](https://github.com/morluto/rea/issues/8823).
- Kuna verification policy is separate from analysis identity. Earlier snapshots and resumable directory exports are incompatible even with the same executable. Preserve old files, reopen without the snapshot and save a fresh one or choose a new export directory; the [Kuna guide](https://github.com/morluto/rea/blob/main/docs/kuna-provider.md) explains extracting/importing embedded Evidence as history. [#8699](https://github.com/morluto/rea/pull/8699).
- `inspect_analysis_view` rejects mismatched native parent predicates with `invalid_request` at `source.predicate_type`: function/inventory/observation views require `rea.analysis`, and matching views require `rea.native-function-matching`. Select the original correctly typed Evidence or rerun its producer; patching an existing predicate invalidates its identity. [#8451](https://github.com/morluto/rea/pull/8451).
- `trace_feature` can succeed when xrefs exist but owner lookup is unavailable. Accept `references[].containing_procedure.status: "unavailable"` with provider/reason fields instead of requiring a `found` member, and inspect `residual_unknowns`; `truncated: false` does not establish resolved ownership. [#8368](https://github.com/morluto/rea/pull/8368).
- `close_binary` retains investigation records; use `reset_investigation` to clear them. Cross-process recovery requires an explicitly acknowledged Evidence-bundle checkpoint. [#8361](https://github.com/morluto/rea/pull/8361), [issue morluto/rea#8347](https://github.com/morluto/rea/issues/8347). Thanks @gensokyo-dev.
- `compare_functions` adds the matched `function_match.method: "same-entry"` variant with required `entry_address` when authenticated artifact, architecture, mapping, slice and entry commitments agree despite a rename. Refresh schemas and keep name/identity changes separate from entry correspondence. [#8263](https://github.com/morluto/rea/pull/8263), [issue morluto/rea#8213](https://github.com/morluto/rea/issues/8213). Thanks @gensokyo-dev.
- `inspect_native_load_image` NativeAOT `metadata_recovery` uses a status-discriminated union: complete reports require `reason: null`; partial/not-applicable reports carry `{code, ...}` instead of prose reasons. Branch on codes and their fields while preserving historical/optional-extension strings. Invalid budgets now produce typed input/resource errors. [#8053](https://github.com/morluto/rea/pull/8053).
- `trace_javascript_semantics` adds `influences` edges and moves direct literal-argument seeds from call-site to expression nodes. Relevant unknown dependencies can change `found` to `partial`: handle that status and inspect unknowns. Reanalyze retained application graphs to obtain the new edges; old graphs stay readable. [#7939](https://github.com/morluto/rea/pull/7939), [issue morluto/rea#7500](https://github.com/morluto/rea/issues/7500). Thanks @Rinkia.
- `inspect_managed_members` changes `signature_resolution` from `type-names-v1` to `type-names-v2` and appends readable names to signature operands, such as `class:4 (Fixture.Program)`. Branch on the resolution version, accept annotated v2 strings and preserve historical v1/null displays. Signature digests are unchanged; `InternalCall` methods remain runtime-provided boundaries. [#5309](https://github.com/morluto/rea/pull/5309), [#9547](https://github.com/morluto/rea/pull/9547), [issue morluto/rea#5149](https://github.com/morluto/rea/issues/5149). Thanks @elricfd, @gensokyo-dev, @ln-bodicherla, @Plastic-time.
- MCP calls default to 1,024 combined array elements/object members; excess input is rejected before dispatch with nonretryable `resource_constraint`, `resource: "transport"` and `reported_limits.max_input_elements`. For larger inline calls, set `REA_MCP_MAX_INPUT_ELEMENTS` to a digit-only positive decimal safe integer (1–9007199254740991) and restart, or select retained/file inputs. Fractional/exponent spellings are invalid; inputs are never truncated. [#7905](https://github.com/morluto/rea/pull/7905), [issue morluto/rea#7882](https://github.com/morluto/rea/issues/7882). Thanks @gensokyo-dev.
- `inspect_macho` text names/paths can be null for non-UTF-8 bytes, with `name_bytes_hex`, `segment_bytes_hex` and `path_bytes_hex` alternatives; unsafe numeric sizes/offsets/alignments can be null with exact companion fields, and delayed-init `options` are numeric. Refresh schemas and preserve these facts; absent byte fields in older Evidence remain unrecorded. [#7952](https://github.com/morluto/rea/pull/7952), [issue morluto/rea#7391](https://github.com/morluto/rea/issues/7391). Thanks @coygeek.
- Environment file-source errors move from the generic `evidence` issue path to `capture` for `environment-build` and `source.path` for environment bundle build/export. Missing/non-file/invalid UTF-8/JSON sources return `invalid_request` with `invalid_value`/`invalid_format` issues and `inspect_input_contract` recovery; repair the selected file. [#7900](https://github.com/morluto/rea/pull/7900), [issue morluto/rea#7523](https://github.com/morluto/rea/issues/7523). Thanks @coygeek.
- Selected unpaired UTF-16 surrogates now make TOON, Markdown, CSV and TSV output fail with `invalid_request` and a nonzero exit even after a successful operation; Markdown also refuses NUL. Use `--format json` or `--format yaml` to preserve these values rather than accepting substituted text. [#7852](https://github.com/morluto/rea/pull/7852), [issue morluto/rea#7592](https://github.com/morluto/rea/issues/7592), [issue morluto/rea#7593](https://github.com/morluto/rea/issues/7593). Thanks @coygeek.
- Reconstruction `evidence_bundle` inputs reject authenticated standalone records as `invalid_request` with field-level issues instead of accepting/misclassifying them as damaged bundles. Bundle-file import/export/comparison reports `invalid_request`/`invalid_input` with `details.reason: "wrong-kind"`. Supply a canonical bundle from `export_evidence_bundle`; tampered data remains an integrity failure. [#7895](https://github.com/morluto/rea/pull/7895), [issue morluto/rea#7562](https://github.com/morluto/rea/issues/7562). Thanks @coygeek.
- Environment coverage can use `method-replay` for non-GET safe reads. Clock-generating write plans without a global clock anchor now return `served: false`, `reason: "unknown-clock"` instead of being served. Extend reason handling and recapture usable start times/completed durations before replaying those writes. [#7834](https://github.com/morluto/rea/pull/7834), [63220edcc3b4](https://github.com/morluto/rea/commit/63220edcc3b47d44e72a7d77518172d81961e67a), [issue morluto/rea#7387](https://github.com/morluto/rea/issues/7387). Thanks @coygeek.
- Ghidra returns `not-in-listing` for in-memory addresses lacking listed instructions or defined data, replacing the former `undecodable` interpretation. Accept the new status and recreate snapshots after the raw-profile change; retain old embedded Evidence as history. [#7823](https://github.com/morluto/rea/pull/7823), [issue morluto/rea#7490](https://github.com/morluto/rea/issues/7490). Thanks @Entrpi.
- `capture_process_scenario`/CLI process capture rejects `columns: 1` before target launch; update both initial terminal widths and every resize to at least 2. Sensitive interaction `data` is empty with `sensitive`/`input_bytes`, and raw echoes are redacted. Recapture both sides before comparing older private-input Evidence. [#7848](https://github.com/morluto/rea/pull/7848), [#7804](https://github.com/morluto/rea/pull/7804), [issue morluto/rea#7582](https://github.com/morluto/rea/issues/7582), [issue morluto/rea#7782](https://github.com/morluto/rea/issues/7782). Thanks @coygeek, @gensokyo-dev.
- Managed setup registrations bind the selected absolute runtime and REA entry script, including package-runner cache paths. Keep that installation available; unknown registrations need confirmed manual repair. Setup no longer returns `prewarm` or emits its progress events. [c77735fa83a6](https://github.com/morluto/rea/commit/c77735fa83a66552ec45eef435ab3bb36026ecfe). Thanks @gensokyo-dev.
- macOS Hopper launch paths/arguments reject double quotes, backslashes and line breaks before handoff. Select literal-safe prepared paths/loader arguments or a compatible provider. [#7732](https://github.com/morluto/rea/pull/7732), [issue morluto/rea#7727](https://github.com/morluto/rea/issues/7727). Thanks @gensokyo-dev.
- New JavaScript application graphs omit the derived package `renderer` property. Use `renderer_declarations` for source fields and package-load edges for the selected candidate; historical Evidence remains readable. [5cf7133f823b](https://github.com/morluto/rea/commit/5cf7133f823bce2a3e42a6e1d0c8418e5ff9908d).
- Replace Cutter `--json=true/false` with `--json-output=true/false`; bare `--json` still selects CLI result formatting. Replace `rea compare-bundles` with `rea compare`; MCP `compare_bundles` is unchanged. [567ea4b1e8bb](https://github.com/morluto/rea/commit/567ea4b1e8bb7dda67563d06f1b4977c2d92995a), [3515b262218f](https://github.com/morluto/rea/commit/3515b262218f2d4ba94ce6a7bda9766747b3d84d).
- JEB engine refusals report `execution_failure` rather than `unsupported_target`; inspect retained upstream diagnostics for recovery. [c4cdb7658b0e](https://github.com/morluto/rea/commit/c4cdb7658b0eb5ef16b30bd8127479bce8c21233).
- ASAR file occurrences may contain `unpacked: false`. Accept an optional boolean; absent historical fields remain unknown. [60834e391c3f](https://github.com/morluto/rea/commit/60834e391c3f81eb2343eba288b735c3bf3bde61).
- Non-loopback MCP HTTP binds require `MCP_ALLOWED_HOSTS` or `rea mcp --http --allowed-hosts`. Bundle names must be unchanged HTTP hostnames within the 63-octet DNS-label limit. [#7172](https://github.com/morluto/rea/pull/7172). Thanks @DeryFerd, @gensokyo-dev.
- `binary_session {}` is compact by default and omits provider availability diagnostics/remediation, target-support diagnostics/capabilities and tool-group surface/effects/annotations. Request `{"detail":"complete"}` for these facts and recovery guidance. [#7127](https://github.com/morluto/rea/pull/7127), [issue morluto/rea#7109](https://github.com/morluto/rea/issues/7109). Thanks @kaoru0822-kitauji.
- Native input errors now include `details.operation` and field-level `details.issues`. Supply a nonempty `trace_native_values.procedure`; CLI `trace-native-values` rejects an empty procedure before opening the target as `VALIDATION_ERROR` with `fieldErrors`, while MCP reports `invalid_request` at `procedure`. [#7889](https://github.com/morluto/rea/pull/7889), [issue morluto/rea#7572](https://github.com/morluto/rea/issues/7572). Thanks @coygeek.
- Readable JavaScript members that normalize to one logical path now stop `analyze_javascript_application` with `artifact_operation_failed`, `details.reason: "path"` and a partial inventory instead of selecting one occurrence. Inspect the inventory and analyze a copy without collisions; all-unavailable colliding sources remain unknown. [#7864](https://github.com/morluto/rea/pull/7864), [issue morluto/rea#7626](https://github.com/morluto/rea/issues/7626). Thanks @coygeek.
- `trace_web_module_imports` with an empty/relative `REA_BROWSER_EXECUTABLE` now reports `capability_unavailable` with `invalid_browser_executable` instead of `missing_browser_executable`, retaining `details.diagnostics.executable`. Set an absolute Chromium path; an unset selection still means missing. [#7903](https://github.com/morluto/rea/pull/7903), [issue morluto/rea#7639](https://github.com/morluto/rea/issues/7639). Thanks @coygeek.
- Unresolvable `import-reference-source` roots, capture scenario files and web-network capture/Protobuf descriptor paths (`ELOOP`/`ENAMETOOLONG`) now report `invalid_request`/`invalid_input` with responsible field/host-code issues rather than generic execution/unreadable-output failures. Repair the symlink chain or choose a shorter path. [#7847](https://github.com/morluto/rea/pull/7847), [#7814](https://github.com/morluto/rea/pull/7814), [issue morluto/rea#7607](https://github.com/morluto/rea/issues/7607), [issue morluto/rea#7636](https://github.com/morluto/rea/issues/7636). Thanks @Abelo9996, @coygeek.
- `close_binary` with `snapshot_path` on a profileless/archive target now returns nonretryable `capability_unavailable` instead of `evidence_integrity_mismatch`, writes no snapshot and leaves the session open. Export needed Evidence, then close again without `snapshot_path`. [#7837](https://github.com/morluto/rea/pull/7837), [issue morluto/rea#7311](https://github.com/morluto/rea/issues/7311). Thanks @coygeek.
- adb local-file refusals occur before device commands: missing/non-file/uninspectable `local_path`/`apk_path` and file-blocked `output_directory` return `invalid_request` with field issues/host codes; output-producing calls formerly used `unreadable_output`. Supply regular source files and a directory path whose parents are directories. [#7885](https://github.com/morluto/rea/pull/7885), [issue morluto/rea#7549](https://github.com/morluto/rea/issues/7549), [issue morluto/rea#7550](https://github.com/morluto/rea/issues/7550). Thanks @coygeek.
- Evidence writes failing with `EFBIG`, `ENOSPC` or `EDQUOT` now report nonretryable `resource_constraint`, `details.reason: "storage-limit"`, path and optional `system_code` instead of `execution_failure`/`io`. Raise file-size allowance or free space/quota before retrying; a failed staged-file cleanup remains `cleanup_incomplete`. [#7887](https://github.com/morluto/rea/pull/7887), [issue morluto/rea#7573](https://github.com/morluto/rea/issues/7573). Thanks @coygeek.
- PE signers add optional nullable `unsigned_attribute_oids`: fresh null means absent, an OID array means present, and omission in old Evidence is unrecorded. Unsigned attributes produce `coverage.status: "partial"` because nested signatures/timestamp contents remain undecoded; accept the new field and limitations. [#7920](https://github.com/morluto/rea/pull/7920), [issue morluto/rea#7767](https://github.com/morluto/rea/issues/7767). Thanks @Rinkia.
- Valid ASN.1 exceeding certificate nesting/OID allowances now returns nonretryable `resource_constraint` rather than `invalid_request`/`invalid_input`, with `max_asn1_depth`/`max_oid_bytes`. These format/resource bounds have no runtime override; retain the diagnostics and use an independently suitable parser when necessary. [#9932](https://github.com/morluto/rea/pull/9932).
- `trace_call_path`/`build_call_path` require discovery and observed-result fields in `search_scope`. An exhausted observed graph can still yield `goal_status: "unknown"` when provider discovery is incomplete. Refresh result schemas and workflow-profile expectations instead of equating graph exhaustion with complete discovery. [#8443](https://github.com/morluto/rea/pull/8443).
- `inspect_native_instruction` adds `containing_instruction` for `not-instruction-boundary` and `containing_data` for `data`, with address/extent/identity/provenance. Accept these facts; omission in old Evidence is unrecorded. The Ghidra profile changes: reopen and save a fresh snapshot. [#8777](https://github.com/morluto/rea/pull/8777).
- `trace_native_values` adds required `page_truncated` and tagged `traversal` coverage. `truncated` combines page omission with traversal truncation; exactly filling a budget alone no longer proves truncation. Inspect page coverage before fetching another page and traversal reason before raising budgets. [#8309](https://github.com/morluto/rea/pull/8309), [issue morluto/rea#8283](https://github.com/morluto/rea/issues/8283). Thanks @kaoru0822-kitauji.
- `batch_decompile.addresses` has a separate hard ceiling of 20,000 entries. Split larger batches into calls of at most that size; increasing the configurable MCP transport allowance cannot remove this operation limit. [#5937](https://github.com/morluto/rea/pull/5937), [issue morluto/rea#5930](https://github.com/morluto/rea/issues/5930). Thanks @dakjdakd.
- `close_binary` can retire the target while retaining cleanup owners: `cleanup_incomplete` may have `recovery.kind: "retry_cleanup"` despite `retryable: false`. Keep the same connection open and call `close_binary` again without `snapshot_path` to retry owned cleanup. [#8329](https://github.com/morluto/rea/pull/8329), [issue morluto/rea#8211](https://github.com/morluto/rea/issues/8211). Thanks @kaoru0822-kitauji.
- Unconfirmed cleanup in `inspect_address_context`, `get_call_graph` or `trace_call_path` now produces tool-level `cleanup_incomplete` rather than a successful partial result or cancellation. Keep admitted partial Evidence and follow the returned same-session cleanup recovery. [#8417](https://github.com/morluto/rea/pull/8417), [#8516](https://github.com/morluto/rea/pull/8516), [issue morluto/rea#8369](https://github.com/morluto/rea/issues/8369), [issue morluto/rea#8416](https://github.com/morluto/rea/issues/8416). Thanks @kaoru0822-kitauji.
- `inspect_ntfs_journal` omits detailed `mftMetadata.record_headers` by default and leaves continuation at the first omitted record. Select `mft_record_limit` from 1 to 32 when those details are needed; inventory counts and explicit coverage remain inline. [1a8a9b749a](https://github.com/morluto/rea/commit/1a8a9b749a86e4b065a6b3ee6b8bad3b2761bac6). Thanks @gensokyo-dev, @N0zoM1z0.
- Desktop state directories now use `application.state_directories[].exists_at_start: null` plus `existence_error` when inspection fails (for example, access denial). Accept the tri-state field and preserve unknown instead of treating it as absence. [#9899](https://github.com/morluto/rea/pull/9899).

Full contribution record: [1848 commits and 1073 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.9.0/docs/releases/6.9.0.contributions.json).

## [6.8.0](https://github.com/morluto/rea/compare/rea-agents-6.7.0...rea-agents-6.8.0) (2026-10-25)

### Highlights

- Build local agent environments from network captures, browser scenarios, or a prompt, then serve derived reads and evidence-gated writes and compare them with fresh application captures.
- Inspect more shipped formats, including GPU code objects, BEAM, Python bytecode, Unity IL2CPP metadata, Godot PCK, PyInstaller, Node.js SEA, devicetree, and additional PE/ELF tables.
- Keep large investigations focused with retained summaries, selected fact queries, configurable recovery limits, and row-oriented CLI exports. Complete Evidence remains available.

### ⚠ BREAKING CHANGES

- **Function analysis:** `analyze_function` now defaults to a retained summary. Set `detail: "complete"` for the previous inline dossier; the CLI retains its complete default and requires `--evidence_output` when selecting a summary. [#5660](https://github.com/morluto/rea/pull/5660). Thanks @CryptoJones, @gensokyo-dev, @RishTheFish21.
- **Accessibility:** Accept JSON numbers and booleans in node `value`, alongside strings and null. Update consumers that previously assumed text-only values. [cc90771](https://github.com/morluto/rea/commit/cc90771af14f045538651615147d8bf86b576549), [#6759](https://github.com/morluto/rea/pull/6759), [#6467](https://github.com/morluto/rea/issues/6467). Thanks @coygeek, @gensokyo-dev, @mvanhorn.
- **JSON Lines:** `--format jsonl` now emits object-collection rows followed by a `$rea: "jsonl/v1"`, `type: "metadata"` record; scalar selections and unsupported reports are refused. Parse control records separately, select a single supported collection when necessary, and use `--format json` for the previous whole-document output. See [JSON Lines framing](https://github.com/morluto/rea/blob/rea-agents-6.8.0/docs/cli.md#json-lines-record-output). [#5629](https://github.com/morluto/rea/pull/5629), [#5487](https://github.com/morluto/rea/issues/5487). Thanks @gensokyo-dev, @jayykernel, @vijaykiran06.
- **Interface Builder:** Keyed-archive graph identities use decimal table UIDs instead of authored `objectID`/`object-id`. Treat authored IDs as attributes and update persisted graph lookups; ibtool and native NIBArchive identities keep their source semantics. [6fbe67d](https://github.com/morluto/rea/commit/6fbe67d66e3d716db69929503a3a232a7ada0860).
- **Frida:** `instrument-with-frida` JSON returns the canonical Evidence directly. Read `normalized_result.cleanup_error` instead of the former top-level wrapper field. [48f700e](https://github.com/morluto/rea/commit/48f700ee35e0988ed973e5486dc9db33f2a5d944).
- **Reconstruction proof:** ID-array proof records no longer establish verified or ready ledgers. Supply implementation/revision bindings and individual claim outcomes; handle inapplicable, unavailable, and failed proof diagnostics. [f8b65e7](https://github.com/morluto/rea/commit/f8b65e78723b1e2169f94dd1226198ea3139707e).
- **Mach-O imports:** Handle a null import `name` when identity is ambiguous; use `raw_name` and `name_status` to distinguish observed expressions from exact symbols. [5d0d243](https://github.com/morluto/rea/commit/5d0d243a45c9132e1aff75d454ab53d86a74cc31), [169512a](https://github.com/morluto/rea/commit/169512a35bb015ff209168fb8bc1c9b31a2c678b).
- **Node.js:** Use a runtime satisfying `^22.23.4 || ^24.22.1 || >=26.12.1`; Node 23 and 25 are unsupported. Upgrade Node before installing or updating REA; the installer does not upgrade it. [#6315](https://github.com/morluto/rea/pull/6315), [#6283](https://github.com/morluto/rea/issues/6283). Thanks @GamerDubz, @gensokyo-dev, @ShikamaruNaaraa.
- **Browser storage:** Historical hashed storage remains readable, but comparisons stay unknown until both captures are recaptured in the new representation. [#6341](https://github.com/morluto/rea/pull/6341), [#6289](https://github.com/morluto/rea/issues/6289). Thanks @coygeek, @gongfpp.
- **Environment serving:** `environment-serve` serves derived state by default, including write tools whose effects are confirmed by recorded evidence. Use `--replay-only` for stateless replay of manifest tools. Read stop-summary `state` instead of `state_evidence_id`. [#5351](https://github.com/morluto/rea/pull/5351), [#6158](https://github.com/morluto/rea/pull/6158). Thanks @earakely-scale, @gensokyo-dev, @kaoru0822-kitauji.
- **MCP schemas:** Input advertisements default to compact. Set `REA_MCP_INPUT_SCHEMA_PROFILE=full` for complete advertised guidance and nested constraints. [#5975](https://github.com/morluto/rea/pull/5975). Thanks @gensokyo-dev.
- **Browser console arguments:** Accept null `argument_types` and `text_capture.status: "unavailable"` when the protocol argument inventory is omitted or malformed; preserve that uncertainty. [#6016](https://github.com/morluto/rea/pull/6016), [#5934](https://github.com/morluto/rea/issues/5934). Thanks @coygeek, @kaoru0822-kitauji.
- **Reconstruction summaries:** `summary.by_evidence_authority` is keyed by Evidence authority; read the former source-state counts from required `summary.by_source_state`. Regenerate ledgers whose closure digests depended on the old projection. [#5875](https://github.com/morluto/rea/pull/5875), [#5838](https://github.com/morluto/rea/issues/5838). Thanks @coygeek, @kaoru0822-kitauji.
- **Swift bindings:** Conformance `type_name` and `protocol_name` may be null; consume typed `type_binding`/`protocol_binding` evidence. Replace the former Objective-C-specific import-binding type/schema with `MachoImportBinding`. [d0067ba](https://github.com/morluto/rea/commit/d0067ba34a39ea47dd7e11bb2e6169bc0938cc3f).
- **WebSocket frames:** Accept null opcodes and preserve unknown frame facts; numeric opcodes are restricted to the four-bit protocol range. [0bc2b42](https://github.com/morluto/rea/commit/0bc2b42001f684beffcf47b70e507443b1a5d320).
- **Resource-only inspection:** Evidence subjects and executable digests may be null. Use `resource_root` and each resource's reported provenance instead of requiring an executable target. [6a6adf7](https://github.com/morluto/rea/commit/6a6adf703fa44100643947d20fbc670f86260b1b).
- **Browser timestamps:** Console and session-timeline timestamps may be null when the protocol supplies no finite/comparable time. Keep unknown time explicit in sorting and comparisons. [690fc51](https://github.com/morluto/rea/commit/690fc518540bae982038a74f47ef7781201785aa), [2a0410f](https://github.com/morluto/rea/commit/2a0410f1717b3126e8a95063d77dea66a597010a).
- **Reference sources:** Read failed root enumeration from `rootFailure` rather than a synthetic failed child at `"."`; preserve the top-level source-graph limitation. [6296fdf](https://github.com/morluto/rea/commit/6296fdf560f1ac4aa55985558edaa98300aacdbc).
- **Filesystem capture:** Accept `entry_unavailable` and `identity_changed` enumeration omission reasons in addition to the previous reason literals. [c85b44e](https://github.com/morluto/rea/commit/c85b44e1b14851c54e65327a4807f79ad5cd5a61). Thanks @rudrakshagarwal4200-ai.
- **APK locales:** Replace numeric legacy selectors such as `es-r419` with `es-419` or `b+es+419`. Two-letter regions remain supported. [29910d1](https://github.com/morluto/rea/commit/29910d16b98fe4b607a7aa15928789a73614b0b9). Thanks @mertkayacs.
- **XML plist scalars:** Recognize `$plist_type: "unknown"` and read `element`, `literal`, and `reason`; unresolved XML scalars use this wrapper instead of the former real/null unknown marker or malformed scalar prefixes. Supported extended UTC years preserve their timestamp. [3537e58](https://github.com/morluto/rea/commit/3537e58c1ab29309f06eabf50bc52adba9817a0c).

### Changes

- **Binary layouts:** Inspect ELF32 i386, little-endian ARM, and little- or big-endian MIPS `EXEC`/`DYN`/`REL` layouts on Linux x64 using a caller-supplied pwntools environment. [#7052](https://github.com/morluto/rea/pull/7052), [#6934](https://github.com/morluto/rea/issues/6934). Thanks @roblennon, @salmanalmutairi1.
- **Agent environments:** Project network captures and Evidence files into manifests, preserve template path pairs and positions, export AgentEnv bundles, and serve manifests as replay environments. [#4954](https://github.com/morluto/rea/pull/4954), [#5293](https://github.com/morluto/rea/pull/5293), [#5664](https://github.com/morluto/rea/pull/5664), [#4999](https://github.com/morluto/rea/pull/4999), [#4975](https://github.com/morluto/rea/pull/4975). Thanks @earakely-scale, @gensokyo-dev, @kaoru0822-kitauji.
- **Capture to environment:** Build environments from browser scenarios or a prompt, extract the initial observed state, and compare the environment with application probe captures. [#5182](https://github.com/morluto/rea/pull/5182), [#6946](https://github.com/morluto/rea/pull/6946), [#5319](https://github.com/morluto/rea/pull/5319), [#5699](https://github.com/morluto/rea/pull/5699). Thanks @earakely-scale, @gensokyo-dev, @kaoru0822-kitauji.
- **State-backed tools:** Render read filters, search, sorting and paging from state; apply confirmed write effects with broader state targets and recording-based write admission. [#5352](https://github.com/morluto/rea/pull/5352), [293832b](https://github.com/morluto/rea/commit/293832bafc9a054914ec514fe906dd4936c7a372), [#5800](https://github.com/morluto/rea/pull/5800), [#5787](https://github.com/morluto/rea/pull/5787), [#5600](https://github.com/morluto/rea/pull/5600), [5375ff0](https://github.com/morluto/rea/commit/5375ff0f9aadb4fd0d46333815aa0431e3df1010), [#6169](https://github.com/morluto/rea/pull/6169), [#6385](https://github.com/morluto/rea/pull/6385), [#6897](https://github.com/morluto/rea/pull/6897). Thanks @earakely-scale, @gensokyo-dev, @kaoru0822-kitauji.
- **State learning:** Model application-assigned values, preserve view-specific clock spellings, learn write clocks from scenario timing, derive fields, and learn creates across sorted arrays and referenced entities. [7ec9b6e](https://github.com/morluto/rea/commit/7ec9b6e56e1b3762285dca881db6d900a389ab9c), [#6136](https://github.com/morluto/rea/pull/6136), [957bcfa](https://github.com/morluto/rea/commit/957bcfa149c1a0593bb0aa2466cc56d1d4f62e7d), [#6138](https://github.com/morluto/rea/pull/6138), [#6967](https://github.com/morluto/rea/pull/6967), [#7025](https://github.com/morluto/rea/pull/7025), [#7034](https://github.com/morluto/rea/pull/7034). Thanks @earakely-scale.
- **Recorded writes:** Serve creates whose compatible read-backs add omitted fields or express timestamps at a different precision, and whole-object updates that regenerate observed slugs or modification times. Conflicting observations still withhold writes. State views and bundles carrying the new read-back data need REA 6.8.0 or later to serve. [#7080](https://github.com/morluto/rea/pull/7080). Thanks @earakely-scale.
- **Native investigations:** Page native inventory summaries, match functions across builds, export pseudocode to resumable directories, and select objdump disassembly by symbol. [#5378](https://github.com/morluto/rea/pull/5378), [#5390](https://github.com/morluto/rea/pull/5390), [#6170](https://github.com/morluto/rea/pull/6170), [#5171](https://github.com/morluto/rea/pull/5171), [#4249](https://github.com/morluto/rea/issues/4249), [#5343](https://github.com/morluto/rea/issues/5343), [#5159](https://github.com/morluto/rea/issues/5159). Thanks @coygeek, @CryptoJones, @gensokyo-dev, @kaoru0822-kitauji.
- **Engine workflows:** Bound a single Ghidra decompilation without closing its session, analyze GameCube/Wii DOL executables, and inspect static CUDA/HIP code objects. [#5662](https://github.com/morluto/rea/pull/5662), [#6240](https://github.com/morluto/rea/pull/6240), [#5813](https://github.com/morluto/rea/pull/5813), [#5340](https://github.com/morluto/rea/issues/5340), [#5345](https://github.com/morluto/rea/issues/5345). Thanks @arielfikru, @coygeek, @gensokyo-dev, @RishTheFish21.
- **PE/ELF:** Inspect export tables without an engine, PE imports/delay-loads, Authenticode certificates, TLS callbacks/load configuration, ELF notes, Linux kernel module metadata, and Zstandard section-name tables. [#6278](https://github.com/morluto/rea/pull/6278), [#6509](https://github.com/morluto/rea/pull/6509), [#4830](https://github.com/morluto/rea/pull/4830), [#7008](https://github.com/morluto/rea/pull/7008), [#4837](https://github.com/morluto/rea/pull/4837), [#7010](https://github.com/morluto/rea/pull/7010), [#6987](https://github.com/morluto/rea/pull/6987), [#4057](https://github.com/morluto/rea/issues/4057). Thanks @gensokyo-dev, @kaoru0822-kitauji, @mvanhorn, @Rinkia, @ShuaixinHuang.
- **Apple/native metadata:** Inspect IPS crash reports, decode Swift nominal declarations, and select universal Mach-O slices in Go/Rust metadata readers. [#6511](https://github.com/morluto/rea/pull/6511), [#6257](https://github.com/morluto/rea/pull/6257), [#6219](https://github.com/morluto/rea/pull/6219), [#5341](https://github.com/morluto/rea/issues/5341), [#4102](https://github.com/morluto/rea/issues/4102). Thanks @coygeek, @gensokyo-dev, @kaoru0822-kitauji, @mvanhorn, @Rinkia.
- **Packaged applications:** Triage desktop installation directories and inspect/extract Godot PCK, PyInstaller archives, and Node.js single-executable application blobs. [#5207](https://github.com/morluto/rea/pull/5207), [#3634](https://github.com/morluto/rea/pull/3634), [afa5da7](https://github.com/morluto/rea/commit/afa5da745e0b139e68029a96b776ae30e48ea2b2), [#2433](https://github.com/morluto/rea/pull/2433), [#7000](https://github.com/morluto/rea/pull/7000), [#4399](https://github.com/morluto/rea/issues/4399). Thanks @0xthearchitect, @coygeek, @gensokyo-dev, @mvanhorn.
- **Unity and managed code:** Inventory IL2CPP images/types/methods and metadata versions 24/27; read member names and literals, link native methods and generic instances, and export Ghidra seeds. Project managed call/field-access edges and page managed member summaries. [#3807](https://github.com/morluto/rea/pull/3807), [#5326](https://github.com/morluto/rea/pull/5326), [52d1a72](https://github.com/morluto/rea/commit/52d1a72af047a73b787b8935b032786a34966036), [#5327](https://github.com/morluto/rea/pull/5327), [#5785](https://github.com/morluto/rea/pull/5785), [#6260](https://github.com/morluto/rea/pull/6260), [#5167](https://github.com/morluto/rea/pull/5167), [#3784](https://github.com/morluto/rea/issues/3784), [#5112](https://github.com/morluto/rea/issues/5112), [#4056](https://github.com/morluto/rea/issues/4056), [#5148](https://github.com/morluto/rea/issues/5148). Thanks @8rulerstar, @alexlanghart, @elricfd, @gensokyo-dev, @jaelliot, @kaoru0822-kitauji, @Rinkia.
- **Android:** Inspect APK signing declarations and structured manifest components; report static-final DEX field values. [e93e3b1](https://github.com/morluto/rea/commit/e93e3b1e7d6e7e4f49c2de24b92452ec29e853f8), [#4158](https://github.com/morluto/rea/pull/4158), [#5025](https://github.com/morluto/rea/pull/5025), [#6981](https://github.com/morluto/rea/pull/6981), [#4537](https://github.com/morluto/rea/issues/4537), [#6397](https://github.com/morluto/rea/issues/6397). Thanks @Abelo9996, @BaaRai, @FerroLx, @gensokyo-dev, @sserrgo12.
- **Bytecode and firmware:** Inspect and query CPython pyc and BEAM facts, inspect flattened devicetrees, and attribute MMIO peripheral regions in native disassembly. [#4826](https://github.com/morluto/rea/pull/4826), [#6928](https://github.com/morluto/rea/pull/6928), [#4833](https://github.com/morluto/rea/pull/4833), [#6943](https://github.com/morluto/rea/pull/6943), [#7009](https://github.com/morluto/rea/pull/7009), [#5348](https://github.com/morluto/rea/pull/5348), [#6922](https://github.com/morluto/rea/issues/6922), [#6938](https://github.com/morluto/rea/issues/6938). Thanks @gensokyo-dev, @liziye627-design, @mvanhorn.
- **JavaScript:** Retain queryable static route inventories, link assignment values to writes, and accept source selections as a JSON array or file. [#6019](https://github.com/morluto/rea/pull/6019), [#6206](https://github.com/morluto/rea/pull/6206), [#5029](https://github.com/morluto/rea/pull/5029), [#4772](https://github.com/morluto/rea/issues/4772), [#6193](https://github.com/morluto/rea/issues/6193). Thanks @gensokyo-dev, @IvenKooLab, @jacobmalibiran, @JoshOsullivan-au, @kaoru0822-kitauji, @KJLavender.
- **Data inspection:** Decode selected protobuf/gRPC bodies, inspect GGUF/safetensors declarations, and produce byte-entropy profiles. [#5031](https://github.com/morluto/rea/pull/5031), [#5603](https://github.com/morluto/rea/pull/5603), [#2331](https://github.com/morluto/rea/pull/2331), [#4986](https://github.com/morluto/rea/issues/4986), [#3323](https://github.com/morluto/rea/issues/3323). Thanks @AayushJB03, @gensokyo-dev, @kaoru0822-kitauji, @KJLavender, @michaelkillgta, @mvanhorn.
- **CLI input/output:** Accept structured request documents on stdin and expose version/runtime output formats. Row-oriented JSONL exports use the migration above. [#7040](https://github.com/morluto/rea/pull/7040), [#5486](https://github.com/morluto/rea/issues/5486), [#6530](https://github.com/morluto/rea/pull/6530), [169512a](https://github.com/morluto/rea/commit/169512a35bb015ff209168fb8bc1c9b31a2c678b), [#5483](https://github.com/morluto/rea/issues/5483). Thanks @Abelo9996, @ahmed-husssain, @CassieFox23, @DeryFerd, @eco-null, @ezrabrilliant, @GamerDubz, @gensokyo-dev, @gongfpp, @hifzabuildsai, @jayykernel, @mhamzasakhi, @pablodiazjorge, @Plastic-time, @raidnouredden-ux, @SandstromPL, @ShuaixinHuang, @Sriram-PR, @XiaoBinGan.
- **MCP and setup:** Add opt-in Streamable HTTP and FreeBuff setup registration. FreeBuff support first appears in 6.8.0; installed native FreeBuff loading and skill discovery remain unverified. [#4955](https://github.com/morluto/rea/pull/4955), [#2736](https://github.com/morluto/rea/pull/2736), [#3243](https://github.com/morluto/rea/issues/3243). Thanks @0xLLVEL, @codebuff-team, @earakely-scale, @gensokyo-dev, @kaoru0822-kitauji.
- **Recovery controls:** Adjust per-call WASM/SQLite/firmware deadlines, MCP startup budgets, regex matching deadlines/worker heap, capture decoder heap, ASAR header admission, Apple dispatch input, and the bridge request ceiling. MCP runtime limit recovery reports actionable settings. [#5798](https://github.com/morluto/rea/pull/5798), [#5818](https://github.com/morluto/rea/pull/5818), [aa53c06](https://github.com/morluto/rea/commit/aa53c065387c58b4189d82c47f1f3445fc505e30), [#5863](https://github.com/morluto/rea/pull/5863), [#6304](https://github.com/morluto/rea/pull/6304), [#6267](https://github.com/morluto/rea/pull/6267), [#6301](https://github.com/morluto/rea/pull/6301), [#6299](https://github.com/morluto/rea/pull/6299), [#6209](https://github.com/morluto/rea/pull/6209), [#6233](https://github.com/morluto/rea/pull/6233), [#6376](https://github.com/morluto/rea/pull/6376), [#7049](https://github.com/morluto/rea/pull/7049), [#5797](https://github.com/morluto/rea/issues/5797), [#5812](https://github.com/morluto/rea/issues/5812), [#5851](https://github.com/morluto/rea/issues/5851), [#6176](https://github.com/morluto/rea/issues/6176), [#3917](https://github.com/morluto/rea/issues/3917). Thanks @gensokyo-dev, @jaychou813, @kaoru0822-kitauji.
- **APK output:** Set `string_tables_only` or CLI `--string-tables-only` to omit duplicate primary strings and avoid their output-capacity charge. [7c458f0](https://github.com/morluto/rea/commit/7c458f04b9155707c8ba406f8b455b10016f1b99), [#4990](https://github.com/morluto/rea/pull/4990), [#4982](https://github.com/morluto/rea/issues/4982). Thanks @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0.
- **Retained analysis:** Reuse successful validation of authenticated immutable native/imported-JavaScript parents and captures. Query retained Go build identity, Rust dependencies, JavaScript source-to-bundle mappings, and native export facts without repeating full output. [8f7d12e](https://github.com/morluto/rea/commit/8f7d12e30d63f3d3b4cfe2a90336362841438f56), [#4962](https://github.com/morluto/rea/pull/4962), [#5349](https://github.com/morluto/rea/pull/5349), [#5524](https://github.com/morluto/rea/pull/5524), [#5815](https://github.com/morluto/rea/pull/5815), [#6128](https://github.com/morluto/rea/pull/6128), [#6907](https://github.com/morluto/rea/pull/6907), [#4810](https://github.com/morluto/rea/issues/4810), [#5499](https://github.com/morluto/rea/issues/5499), [#5802](https://github.com/morluto/rea/issues/5802), [#6112](https://github.com/morluto/rea/issues/6112), [#6900](https://github.com/morluto/rea/issues/6900). Thanks @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0.
- **Compact results:** Use retained Frida/GDB/objdump summaries, omit redundant Ghidra raw results, and defer the analysis runtime during MCP catalog discovery. [#5661](https://github.com/morluto/rea/pull/5661), [#5614](https://github.com/morluto/rea/pull/5614), [#5355](https://github.com/morluto/rea/pull/5355), [#4424](https://github.com/morluto/rea/pull/4424), [#5640](https://github.com/morluto/rea/issues/5640), [#5584](https://github.com/morluto/rea/issues/5584), [#5337](https://github.com/morluto/rea/issues/5337). Thanks @coygeek, @gensokyo-dev, @kaoru0822-kitauji, @leeguooooo.
- **Analysis work:** Reuse Hopper literal-string records, JavaScript workers and captured prefix selections, Interface Builder validation and plist scalar schemas; bound stable reads to one snapshot buffer and avoid decoding omitted GGUF strings. [#5017](https://github.com/morluto/rea/pull/5017), [#5819](https://github.com/morluto/rea/pull/5819), [31de177](https://github.com/morluto/rea/commit/31de177404461d122761d8243abe4fd24564f4da), [#5885](https://github.com/morluto/rea/pull/5885), [85e38ac](https://github.com/morluto/rea/commit/85e38ac199dff15e8c43343d9170db7e0e46d284), [#6966](https://github.com/morluto/rea/pull/6966), [#5781](https://github.com/morluto/rea/pull/5781), [#5010](https://github.com/morluto/rea/issues/5010), [#5855](https://github.com/morluto/rea/issues/5855), [#6954](https://github.com/morluto/rea/issues/6954), [#5774](https://github.com/morluto/rea/issues/5774). Thanks @gensokyo-dev, @kaoru0822-kitauji.
- **Native scheduling:** Batch modern IDA callee lookups, schedule decompilation reads on demand, index NativeAOT type closure, and retain call-path ancestry once per visited node. [0c6fed9](https://github.com/morluto/rea/commit/0c6fed90b74c75a9fd23d1ec1b510a7274f85887), [06fe7ee](https://github.com/morluto/rea/commit/06fe7eecbc8c387414b4c1aa0d88ad6314f54f0c), [ce61680](https://github.com/morluto/rea/commit/ce61680c04c95a9cdfad5335632a99542af26d37), [5e4ec0f](https://github.com/morluto/rea/commit/5e4ec0fa1b678aa3bf20704ec9110224ba8c1676).
- **Selected processing:** Prepare CLI positional schemas only for the selected command, separate entropy reads from report resolution, prune typed-array reference escapes, index state-write cutoffs, decode only selected replay query values, and skip payload text during WAT framing. [315b234](https://github.com/morluto/rea/commit/315b23403f0819967878cee418c3f9cb4b1a69d9), [#6950](https://github.com/morluto/rea/pull/6950), [#5139](https://github.com/morluto/rea/pull/5139), [#5350](https://github.com/morluto/rea/pull/5350), [96ea32b](https://github.com/morluto/rea/commit/96ea32b7e4e28d3c9cd79a1de4b8e1ba3b4244e9), [70835d3](https://github.com/morluto/rea/commit/70835d3d5f030deadf606e1c79c70a60883e50c9), [#5766](https://github.com/morluto/rea/pull/5766), [#6947](https://github.com/morluto/rea/issues/6947), [#5760](https://github.com/morluto/rea/issues/5760). Thanks @galleonli, @gensokyo-dev, @kaoru0822-kitauji.

### Fixes

- **IPS report fields:** Preserve the recorded terminating process and PID, termination flags, parent PID, and build/platform metadata. [#7079](https://github.com/morluto/rea/pull/7079), [#7078](https://github.com/morluto/rea/issues/7078). Thanks @rodricksz4h5.
- **Ghidra language selection:** Accept stock language IDs containing `LEBE` or slash-separated processor names, and report conflicting DOL language overrides as configuration errors naming `REA_GHIDRA_LANGUAGE_ID`. [#7070](https://github.com/morluto/rea/pull/7070), [#7072](https://github.com/morluto/rea/issues/7072), [#7081](https://github.com/morluto/rea/pull/7081), [#7082](https://github.com/morluto/rea/issues/7082). Thanks @Adolanium.
- **Setup and Hopper:** Preserve the Linux embedding runtime, supported x86_64 host restriction, readiness-based provider choices, orderly demo-helper shutdown, and installed apt dependency versions. Keep cleanup and skill publication ownership through retries. [#5041](https://github.com/morluto/rea/pull/5041), [#3422](https://github.com/morluto/rea/pull/3422), [f5d1012](https://github.com/morluto/rea/commit/f5d1012fabfe99af82523c3078ce9d93eb3780c1), [#4966](https://github.com/morluto/rea/pull/4966), [#6974](https://github.com/morluto/rea/pull/6974), [211e353](https://github.com/morluto/rea/commit/211e3533b34f81ae0910ad4f53f2a3d3c8587d3e), [#6920](https://github.com/morluto/rea/pull/6920), [#5015](https://github.com/morluto/rea/issues/5015), [#3419](https://github.com/morluto/rea/issues/3419), [#4921](https://github.com/morluto/rea/issues/4921), [#6975](https://github.com/morluto/rea/issues/6975). Thanks @Abel-I-Akhigbe, @Adolanium, @DavidFB-creator, @DeryFerd, @gensokyo-dev, @kaoru0822-kitauji, @sx4im.
- **Client setup:** Treat empty APPDATA as unset, distinguish MSIX Claude Desktop process views, preserve aliased Hermes server tables, reuse client dialect/alias bindings, and materialize the pinned package-runner cache before the first start. [#5126](https://github.com/morluto/rea/pull/5126), [#4903](https://github.com/morluto/rea/pull/4903), [#3785](https://github.com/morluto/rea/pull/3785), [b7eeded](https://github.com/morluto/rea/commit/b7eededf5af5061a834f93f57f2c888acf870344), [#7032](https://github.com/morluto/rea/pull/7032), [#5104](https://github.com/morluto/rea/issues/5104), [#4278](https://github.com/morluto/rea/issues/4278), [#3320](https://github.com/morluto/rea/issues/3320), [#7027](https://github.com/morluto/rea/issues/7027). Thanks @CmsChase, @coygeek, @myso-kr, @pablodiazjorge, @vaidehi-snk, @wxj006007.
- **Target admission:** Preserve thin arm64_32 Mach-O support, distinguish JVM identity before FAT admission, validate FAT format/CPU identity, preserve original DOS header padding, and reject NULs in local objdump/rizin paths. [#5788](https://github.com/morluto/rea/pull/5788), [6843dbe](https://github.com/morluto/rea/commit/6843dbea9bce4709ee2e8bf46c38f0bbf640716b), [497037e](https://github.com/morluto/rea/commit/497037e6e3975cbb37cfd89ea0ad300faa2a4769), [#7013](https://github.com/morluto/rea/pull/7013), [#3600](https://github.com/morluto/rea/pull/3600), [#5713](https://github.com/morluto/rea/issues/5713), [#6510](https://github.com/morluto/rea/issues/6510). Thanks @coygeek, @dhruvac29, @kaoru0822-kitauji, @Lew1sWong, @qorvr.
- **Mach-O and dylibs:** Preserve container framing, facts when dyld rejects a missing UUID, verified-signature snapshot identity, unsigned diagnostics, absolute paths inside the selected root, legacy platform rules, lazy-load payloads, and reasons for rejecting present dylibs. [cf3288d](https://github.com/morluto/rea/commit/cf3288d8cf7a09685acf89103b36c32359be56fa), [2b263a7](https://github.com/morluto/rea/commit/2b263a7fe9e9d4c185c7d6af6b4e67b21a73af30), [eb7acc7](https://github.com/morluto/rea/commit/eb7acc70bf06f119e8639e30a78081d5ba82b0bf), [1502cfb](https://github.com/morluto/rea/commit/1502cfbc8ca0d1d1d86eebf334018dfb418bbac0), [90062c0](https://github.com/morluto/rea/commit/90062c092228dea9d33fadc0d7e1b968105b8b2c), [#5650](https://github.com/morluto/rea/pull/5650), [3b67b36](https://github.com/morluto/rea/commit/3b67b362aa2cd79eac5af57d0965e81a7d0b8c2b), [#5551](https://github.com/morluto/rea/issues/5551). Thanks @coygeek.
- **Native facts:** Admit direct dispatch-metadata providers; preserve record-local Objective-C omissions, snapshot profiles, class-import binding identity, stripped class labels, version-like names, and qualified Swift protocol identities. [50b6975](https://github.com/morluto/rea/commit/50b6975d861069e2c6cfa202780621449f863802), [9eec57b](https://github.com/morluto/rea/commit/9eec57b469087fe9bff3d29dcc02f47074159e91), [0ba4d6f](https://github.com/morluto/rea/commit/0ba4d6f43ad610dacc861a1548be1a5c4712cd61), [4d7de00](https://github.com/morluto/rea/commit/4d7de00d4cc9a95ec2b7a3123b04e01db2daafa0), [22c84ce](https://github.com/morluto/rea/commit/22c84ce64aa6c7601aa81af86d4117b5a4c2feac), [4852c83](https://github.com/morluto/rea/commit/4852c830af1e3b9df437235b7a8fa8970a6d1c59), [aa9043f](https://github.com/morluto/rea/commit/aa9043f6b61c453e4735795cfe6a559bf6b6cc16).
- **Apple resources:** Preserve independent plist scalars, processing instructions, nonstandard table widths, unsupported NIB connector coverage, and strict IPS JSON surrogate validation; classify Interface Builder objects by their declared superclass chains. [fd728f2](https://github.com/morluto/rea/commit/fd728f271e7de7bcfa63890b573715720d5f948c), [#5806](https://github.com/morluto/rea/pull/5806), [4526862](https://github.com/morluto/rea/commit/4526862728af01f1135714079c0d8a8c754eb364), [14cd78c](https://github.com/morluto/rea/commit/14cd78c3224edcf79fca152915077112f547b9ed), [#6990](https://github.com/morluto/rea/pull/6990), [#5805](https://github.com/morluto/rea/issues/5805), [#5228](https://github.com/morluto/rea/pull/5228), [#5218](https://github.com/morluto/rea/issues/5218). Thanks @coygeek, @DeryFerd, @kaoru0822-kitauji, @Mangolycheematcha, @mhamzasakhi, @Shreyash021104.
- **Archives and files:** Complete positional ZIP reads, preserve bounded ASAR signatures, report stable symlink loops as resolution failures, retain target applicability, and report unknown traversal coverage. Retain reported integrity contradictions for members present in only one compared artifact. [#4414](https://github.com/morluto/rea/pull/4414), [e8da7e1](https://github.com/morluto/rea/commit/e8da7e1edd075feec0e6beedec93d5645fed8125), [#5571](https://github.com/morluto/rea/pull/5571), [#5763](https://github.com/morluto/rea/pull/5763), [#5867](https://github.com/morluto/rea/pull/5867), [#5521](https://github.com/morluto/rea/issues/5521), [#5731](https://github.com/morluto/rea/issues/5731), [#5837](https://github.com/morluto/rea/issues/5837), [#7076](https://github.com/morluto/rea/pull/7076). Thanks @Afloat16, @coygeek, @jdotc1, @kaoru0822-kitauji, @WenyuChiou.
- **Extraction and file ownership:** Restrict destination-case recovery to owned collisions, retain physical-read failures through late cancellation/cleanup, preserve cleanup capabilities for retry, and retain independent firmware extraction failures. [932fbb7](https://github.com/morluto/rea/commit/932fbb7d84a9a995b9aee3c1be7da05a8c4d7bbb), [9499667](https://github.com/morluto/rea/commit/949966712e68d8857a50a165ecddf04c2d7e6d3b), [56679dd](https://github.com/morluto/rea/commit/56679dd2ae31dda58e181f8bf99775014f7bb82b), [b3c912a](https://github.com/morluto/rea/commit/b3c912ab79ad147a37b6cfbe1552a1a5eecec629), [7298bd0](https://github.com/morluto/rea/commit/7298bd08d134860b84b4073f6703021916a5a4c5).
- **Processes and cancellation:** Retain partial samples and shutdown gaps, unresolved descendants and caller abort reasons; bind cleanup errors to their owners, propagate comparison contradictions, and report no normal exit code for signalled targets. [ba866a2](https://github.com/morluto/rea/commit/ba866a26ecbe179a717e746cbc0d1605ae616ad5), [#5270](https://github.com/morluto/rea/pull/5270), [#6144](https://github.com/morluto/rea/pull/6144), [a721c42](https://github.com/morluto/rea/commit/a721c42c07dc674c32ab939627355b8a1bee97a5), [#6298](https://github.com/morluto/rea/pull/6298), [#6486](https://github.com/morluto/rea/pull/6486), [#5935](https://github.com/morluto/rea/issues/5935), [#5944](https://github.com/morluto/rea/issues/5944), [#6100](https://github.com/morluto/rea/issues/6100), [#6101](https://github.com/morluto/rea/issues/6101), [#6110](https://github.com/morluto/rea/issues/6110), [#6113](https://github.com/morluto/rea/issues/6113), [#6121](https://github.com/morluto/rea/issues/6121), [#6131](https://github.com/morluto/rea/issues/6131), [#6132](https://github.com/morluto/rea/issues/6132), [#6218](https://github.com/morluto/rea/issues/6218), [#6445](https://github.com/morluto/rea/issues/6445). Thanks @agorevski, @coygeek, @gongfpp, @kwakhyun, @mhamzasakhi.
- **Provider cleanup:** Preserve Windows native handles until close is confirmed, native/Inspector/Electron cleanup ownership, Kuna probe identity and cleanup, IDA registration configuration, and Hopper preparation ownership. [#5772](https://github.com/morluto/rea/pull/5772), [87ab054](https://github.com/morluto/rea/commit/87ab054ea384b3fcbae2998b1f94685edcd5f624), [ff78165](https://github.com/morluto/rea/commit/ff78165978de9dbcf9fa16c2acf74bf85a69dc44), [04ae07a](https://github.com/morluto/rea/commit/04ae07ab8c9ae1a6697b6ad15489bbde515da8b5), [dd0015a](https://github.com/morluto/rea/commit/dd0015aaf156c5701ef9598bcc6c885e6b8da803), [b231c28](https://github.com/morluto/rea/commit/b231c28cf64c2f799ada99343f8f21e0e6acb15e), [#4505](https://github.com/morluto/rea/issues/4505), [#5616](https://github.com/morluto/rea/issues/5616).
- **Provider diagnostics:** Give Ghidra restart recovery, stable Homebrew aliases, unsupported-host results for Linux-only integrations, correct IDA regex/readiness handling, and clear diagnostics when Windows refuses a verified native addon. [#5356](https://github.com/morluto/rea/pull/5356), [7c6142e](https://github.com/morluto/rea/commit/7c6142efdc19a42c148d0e8c96b69d18e63c7f87), [#5793](https://github.com/morluto/rea/pull/5793), [#4862](https://github.com/morluto/rea/pull/4862), [99ccfb6](https://github.com/morluto/rea/commit/99ccfb6e709ac4bc0afe176315280abde9ebcb9f), [#6832](https://github.com/morluto/rea/pull/6832), [#5730](https://github.com/morluto/rea/issues/5730), [#4860](https://github.com/morluto/rea/issues/4860), [#5723](https://github.com/morluto/rea/issues/5723). Thanks @coygeek, @dark13b, @gensokyo-dev, @jgt87, @jpmorris41488, @Lew1sWong.
- **MCP results:** Preserve protocol envelopes on oversized errors, enforce and advertise absolute Evidence paths, retain typed output-filter errors and selected JSON paths, and give client/provider timeout recovery. Compact advertisements now normalize reported enum and union shapes for strict gateway translation. [562dab0](https://github.com/morluto/rea/commit/562dab00c5cbf76a9b2695bad93792eccdc9a49d), [3cf6206](https://github.com/morluto/rea/commit/3cf6206614e65b5ebb6284a5709090dfb8f9aaee), [0e83d92](https://github.com/morluto/rea/commit/0e83d92c583ae36afe00b2c23dd2a0f1d025cbca), [4714c7e](https://github.com/morluto/rea/commit/4714c7eaa3d1d8b6a5df0aff586e844b9d9ab06d), [1bfa60a](https://github.com/morluto/rea/commit/1bfa60ac20e1a344bcf3132c08d15b6860b05c61), [#5608](https://github.com/morluto/rea/pull/5608), [#3806](https://github.com/morluto/rea/pull/3806), [#5598](https://github.com/morluto/rea/issues/5598), [#3800](https://github.com/morluto/rea/issues/3800). Thanks @gensokyo-dev, @Hahaa909, @wang1xiang.
- **Browser lifecycles:** Retain historical outcomes through cleanup, stop late navigation before session release, stop expired work, observe aborted fetch settlement, and mark later scenario actions skipped after failure or cancellation. [2e5171e](https://github.com/morluto/rea/commit/2e5171e391b83f8a467d0861fd452c1f78621fd8), [599fdac](https://github.com/morluto/rea/commit/599fdac029912f96c511f859660483405d2de26f), [b2fad36](https://github.com/morluto/rea/commit/b2fad362f2b37f81dc9a6f784f4521e4ca24d41e), [13a8640](https://github.com/morluto/rea/commit/13a864020414577006dce58d7fdaa877ddd0cb52), [#6023](https://github.com/morluto/rea/pull/6023), [#5943](https://github.com/morluto/rea/issues/5943). Thanks @coygeek, @kaoru0822-kitauji.
- **Browser comparisons:** Preserve frame identity, default origin scope, unknown body/shape coverage, correspondence and uncertainty, and independent retained-observation budgets. [#4040](https://github.com/morluto/rea/pull/4040), [#4413](https://github.com/morluto/rea/pull/4413), [#4476](https://github.com/morluto/rea/pull/4476), [a0c22ff](https://github.com/morluto/rea/commit/a0c22ff0125b8af7612db54d3708413e2bfecb25), [a0fcc60](https://github.com/morluto/rea/commit/a0fcc60d89eb0cc09b08181eb9f961acfd07d8e9), [#3878](https://github.com/morluto/rea/issues/3878), [#3910](https://github.com/morluto/rea/issues/3910), [#3941](https://github.com/morluto/rea/issues/3941), [#4385](https://github.com/morluto/rea/issues/4385), [#4477](https://github.com/morluto/rea/issues/4477). Thanks @Adolanium, @coygeek, @eco-null, @gensokyo-dev, @kaoru0822-kitauji, @XY-code1.
- **Electron observations:** Preserve listener callback ownership and count registrations by source callsite; block trash calls in the active hook, retain window handles through cancelled selection, and preserve cancellation during finalization. [dfe8378](https://github.com/morluto/rea/commit/dfe8378cf5a727e3d93d47a5986233175c6ef898), [5064007](https://github.com/morluto/rea/commit/506400748eb1d6c674f0cf51330073929c45f939), [816a9dc](https://github.com/morluto/rea/commit/816a9dc98886e6d824cd8ae88b68731b161d5dda), [1707d17](https://github.com/morluto/rea/commit/1707d171d750955bf6387e028e378183b360ffe3), [4e2a566](https://github.com/morluto/rea/commit/4e2a566d6c7e053ecbbee1b684311ed31ea163bf).
- **JavaScript source maps:** Keep unmapped and missing mappings unknown, preserve partial indexed-map facts and section paths, propagate preparation capability errors, and retain observed worker failures through cancellation. [a4dbb36](https://github.com/morluto/rea/commit/a4dbb36d8ea83e9f94dd289ac1a2d220d2c72c9b), [2b2e362](https://github.com/morluto/rea/commit/2b2e362a00fc5ba2f93fa6c62e2d8780072d1b4b), [498a667](https://github.com/morluto/rea/commit/498a667234b0140c1cfa43c819b35454ab11d14e), [#6149](https://github.com/morluto/rea/pull/6149), [#6214](https://github.com/morluto/rea/pull/6214), [f01dcca](https://github.com/morluto/rea/commit/f01dccab77f712fb4ac936d0a6e92a70d12f0789), [#6082](https://github.com/morluto/rea/issues/6082), [#6061](https://github.com/morluto/rea/issues/6061). Thanks @coygeek, @diyasharma05, @kaoru0822-kitauji.
- **JavaScript semantics:** Preserve overflowing timer uncertainty, unavailable-scope comparisons, directory-form URL/ESM path intent, and artifact confinement. Replaced globals lose built-in effects; erased imports no longer become runtime bindings. Treat a known truthy `fork()` `silent` option as piped stdio unless a string/array `stdio` override takes precedence; unresolved options stay dynamic. [#3456](https://github.com/morluto/rea/pull/3456), [8d198d6](https://github.com/morluto/rea/commit/8d198d6ec707402d75276f516e0090d71767b7e4), [#4646](https://github.com/morluto/rea/pull/4646), [#2700](https://github.com/morluto/rea/pull/2700), [#4565](https://github.com/morluto/rea/pull/4565), [#6994](https://github.com/morluto/rea/pull/6994), [#3400](https://github.com/morluto/rea/issues/3400), [#3882](https://github.com/morluto/rea/issues/3882), [#3367](https://github.com/morluto/rea/issues/3367), [#7083](https://github.com/morluto/rea/pull/7083), [#7084](https://github.com/morluto/rea/issues/7084). Thanks @Adolanium, @amyanger, @coygeek, @gensokyo-dev, @HawkForge, @rohitg00, @viniciusdsandrade.
- **JavaScript routes and imports:** Treat path data as route candidates, preserve route flag and lexical RPC identities, package-main trailing-slash selection, catch aliases, and factory parameter ownership. [#6360](https://github.com/morluto/rea/pull/6360), [38ecc02](https://github.com/morluto/rea/commit/38ecc0248e1993d25a2f7dd350024484cce797bb), [#4219](https://github.com/morluto/rea/pull/4219), [21097b1](https://github.com/morluto/rea/commit/21097b192b1ab94647e3446b1a2a4dd00e924d5e), [f774dc4](https://github.com/morluto/rea/commit/f774dc420b3befe2b8e68971b4116da2d62fc800), [#6349](https://github.com/morluto/rea/issues/6349), [#4189](https://github.com/morluto/rea/issues/4189). Thanks @coygeek, @hemv-857, @kaoru0822-kitauji, @Nikhi00718.
- **Managed/IL2CPP:** Preserve extension-only scope uncertainty and type discovery after member limits, nested names, ReadyToRun/declaration facts, selected type scope, valid shared-suffix strings, and truncated IL2CPP metadata prefixes. [#5674](https://github.com/morluto/rea/pull/5674), [#5312](https://github.com/morluto/rea/pull/5312), [87fa1b6](https://github.com/morluto/rea/commit/87fa1b613d2b6bda1722855a00f1390f27731b64), [bc2d494](https://github.com/morluto/rea/commit/bc2d494030efd1ccabaeaa0bd49226aa87c378a2), [1f0eb22](https://github.com/morluto/rea/commit/1f0eb228e50908ee2a2aaa72d329178ae1a2cdbd), [4c5fae5](https://github.com/morluto/rea/commit/4c5fae5179dd54c4a0d427cd2a115b9c887e3841), [b3aadaf](https://github.com/morluto/rea/commit/b3aadaf474e59b33e5ff465236008a67eccefb87), [#5467](https://github.com/morluto/rea/issues/5467), [#5146](https://github.com/morluto/rea/issues/5146). Thanks @coygeek, @eco-null, @elricfd, @umi008.
- **Format boundaries:** Preserve independent facts across malformed inputs in model, GPU, WASM, Rust, Android, and SQLite inspection; report optional metadata warnings without discarding core results. [eb41f35](https://github.com/morluto/rea/commit/eb41f358cf83d5626f09de68332f9718f9aa6482), [#5789](https://github.com/morluto/rea/pull/5789), [00a9e95](https://github.com/morluto/rea/commit/00a9e95de91a4bd4d2a41f8aee704a53fa575750), [fc63fe8](https://github.com/morluto/rea/commit/fc63fe8682654086261540dcf3c59afc36c7d58f), [39a91d4](https://github.com/morluto/rea/commit/39a91d4db96ca13224c25936330ea84fe78970e5), [6c6e2ad](https://github.com/morluto/rea/commit/6c6e2ad62b20f810b54f5a567e66fc55241514b2), [929a0a7](https://github.com/morluto/rea/commit/929a0a76c870d9991e015dde58308fd9df0280b8), [d137a4c](https://github.com/morluto/rea/commit/d137a4cdde0049de967f1d5cd429ed9e1f7d0a10), [ef475fc](https://github.com/morluto/rea/commit/ef475fcf8b0601c61052b7091568ba574546417d), [#5749](https://github.com/morluto/rea/issues/5749). Thanks @coygeek, @gensokyo-dev.
- **Capture decoding:** Preserve malformed protobuf trailer facts and wire/schema identity, HTTP/2 URI and UTF-8 failure facts, WebMCP property coverage, and offline capture availability without a browser provider. Report invalid record ordinals as selection errors with actual bounds where available, and trim surrounding SP/HTAB from gRPC-web trailer values while preserving internal whitespace. [9cf7a7c](https://github.com/morluto/rea/commit/9cf7a7cb0d3c72a1121fde280cb11bf911af8055), [b3c3b21](https://github.com/morluto/rea/commit/b3c3b21e43cab4e71b460d08829d8c6e4e9b9c21), [4cb1f1d](https://github.com/morluto/rea/commit/4cb1f1d820df4498ee464bcf72a5f47d40cf8dab), [51e5938](https://github.com/morluto/rea/commit/51e593877642ab42fb5bf25812f4a4110ee7ac26), [d23be5c](https://github.com/morluto/rea/commit/d23be5c0898c39c9f0c54e2e0b43ee746d92d316), [#6725](https://github.com/morluto/rea/pull/6725), [#3947](https://github.com/morluto/rea/issues/3947), [#7067](https://github.com/morluto/rea/pull/7067), [#7068](https://github.com/morluto/rea/issues/7068), [#7069](https://github.com/morluto/rea/pull/7069), [#7071](https://github.com/morluto/rea/issues/7071). Thanks @Adolanium, @coygeek, @Sriram-PR.
- **Evidence and errors:** Authenticate ledger Evidence before committing; preserve parent-schema diagnostics, canonical correction details and owned cleanup outcomes; identify the rejected function-Evidence side/kind. Fixed allowances now name their actual limits. [0407bbf](https://github.com/morluto/rea/commit/0407bbfbe65e8fa475e8bb0c78c30170e2c2f55e), [#6361](https://github.com/morluto/rea/pull/6361), [1629266](https://github.com/morluto/rea/commit/1629266e3c08c90fed6bba5383528af7986a12b7), [#6969](https://github.com/morluto/rea/pull/6969), [#5860](https://github.com/morluto/rea/pull/5860), [#6034](https://github.com/morluto/rea/issues/6034), [#5932](https://github.com/morluto/rea/issues/5932), [#5847](https://github.com/morluto/rea/issues/5847). Thanks @AyoubElleuch, @coygeek, @dhruvac29, @kaoru0822-kitauji.
- **ADB and firmware recovery:** Report an unparsed push checksum as unverified, normalize absent installer-package sentinels, describe extraction-relative Unblob links, and avoid recommending a budget increase at its fixed ceiling. [#6010](https://github.com/morluto/rea/pull/6010), [#4073](https://github.com/morluto/rea/pull/4073), [#4573](https://github.com/morluto/rea/pull/4573), [#6971](https://github.com/morluto/rea/pull/6971), [#5924](https://github.com/morluto/rea/issues/5924), [#4175](https://github.com/morluto/rea/issues/4175). Thanks @coygeek, @Ganesh2325, @kaoru0822-kitauji, @Rinkia, @XiaoBinGan, @yankikucuk.
- **CLI formatting:** Share Markdown report formatting, exclude inherited row values, and preserve arrays of empty objects as JSON. Render Markdown table headers and cells literally while keeping intraword underscores readable. [b784912](https://github.com/morluto/rea/commit/b784912811fd10ac9dc425696dc0e9af632afa34), [#6984](https://github.com/morluto/rea/pull/6984), [#7058](https://github.com/morluto/rea/pull/7058), [#7057](https://github.com/morluto/rea/issues/7057), [#7073](https://github.com/morluto/rea/pull/7073). Thanks @Plastic-time, @ShuaixinHuang, @viniciusdsandrade.
- **Format identity:** Preserve Python marshal scalar/decode limits, empty optional BEAM chunks, PE resource branch identities and certificate alignment, unsupported compressed ELF notes, and codec-framed GPU bundle extents. [0603223](https://github.com/morluto/rea/commit/06032237c6755e3dd5f9a8db732c89958b238cc7), [c46064c](https://github.com/morluto/rea/commit/c46064c3f6eaba121c5de7b17390bfdecdd132ef), [66671e8](https://github.com/morluto/rea/commit/66671e874888e98f7e2b27e68a7c6fb320bbb827), [03077d5](https://github.com/morluto/rea/commit/03077d54afc49613db4e38f70c506bc60f5223aa), [#6721](https://github.com/morluto/rea/pull/6721), [9fb8c11](https://github.com/morluto/rea/commit/9fb8c114a03ad60e57c11586967c6df845a3f97e), [f6a1e2c](https://github.com/morluto/rea/commit/f6a1e2c892dc23c7583c3d03af9edb01632ff5a5), [#6694](https://github.com/morluto/rea/issues/6694). Thanks @coygeek, @Deepak-Kambala.
- **WASM and APK metadata:** Preserve ambiguous WASM identity and partial facts, glue URL query/fragment text across line terminators, APK signer identity, and raw issuer identity when comparison rules are unknown. [af8f0ba](https://github.com/morluto/rea/commit/af8f0badf64fd3546392b6aa4625777904b2f051), [#6802](https://github.com/morluto/rea/pull/6802), [f783f0f](https://github.com/morluto/rea/commit/f783f0f1e82472cdddd4de2156d974f729e332a6), [115a78f](https://github.com/morluto/rea/commit/115a78fe241276c34917b496621954c5f29bfc15), [#6639](https://github.com/morluto/rea/issues/6639). Thanks @coygeek, @gensokyo-dev, @gongfpp.
- **Source identity:** Preserve Next route spelling, module grammar and loader request identity, directory package-main behavior, accessor effects, exact source targets, and resolver-discovery versus module-loading distinctions. [ddd7ac7](https://github.com/morluto/rea/commit/ddd7ac7b846b48191ead1f7dcd0e3bd735468fa8), [9974512](https://github.com/morluto/rea/commit/99745126009b15060d71c38809418858a07d5afa), [f2e5fd1](https://github.com/morluto/rea/commit/f2e5fd148a85fa737302dd194a33172c4561093e), [baf1678](https://github.com/morluto/rea/commit/baf16784af3592534687052431c145daef55cfd1), [6e324b2](https://github.com/morluto/rea/commit/6e324b224405f2befd953234f6dc210cf72ad50a), [75daf0c](https://github.com/morluto/rea/commit/75daf0c7df108f04ab41f34aec1a31d4a7ceb322), [f91b7f8](https://github.com/morluto/rea/commit/f91b7f8009c9af27a5e0148e3b07d20bfe3b7a2a).
- **Graphs and selected facts:** Preserve JavaScript graph omissions/version facts, Electron native-loader facts, web JSON identity/coverage, module-path selection, feature-trace qualifications, selected native paths, endpoint context, and mixed Swift demangler outcomes. [30db499](https://github.com/morluto/rea/commit/30db499db310f073d9bf3d3acfd77985e1cb7e2e), [5a7bddb](https://github.com/morluto/rea/commit/5a7bddb3aeb0345854e76b79d529aed1c40e2054), [79805f2](https://github.com/morluto/rea/commit/79805f244a1ec0850f3109929168a9c8ebb1b908), [f719dc4](https://github.com/morluto/rea/commit/f719dc46c51a55b3926eec9659d06e7dfb95132b), [7784fdb](https://github.com/morluto/rea/commit/7784fdbad78f8b384d513f0e7dae8e983cd48ef8), [76500f1](https://github.com/morluto/rea/commit/76500f12b54e07b1ea700a403b2593890d63b42a), [676d29f](https://github.com/morluto/rea/commit/676d29f9eef794cea668f5f09f0ff510c848a513), [edf7b3d](https://github.com/morluto/rea/commit/edf7b3d32c3248f221e27f7ce5a3d34e8590285b), [93de7bc](https://github.com/morluto/rea/commit/93de7bc7e324a761162a31625b838ba0d4e3824d).
- **Managed boundaries:** Honor native platform symbol lookup, consume resolved IL2CPP ELF declarations, and attribute malformed comparison inputs to the supplied argument. [64fa1db](https://github.com/morluto/rea/commit/64fa1db1309218283df19f3ee4dba61f5fbd2a67), [87745af](https://github.com/morluto/rea/commit/87745af52ab0ccd3a172c2534c516d41b0095035), [96ad94f](https://github.com/morluto/rea/commit/96ad94f69eda5d68c7335ff775b6927b1376fd2b).
- **Provider and worker recovery:** Preserve output loss after successful command exit, physical refusal diagnostics, bounded worker control framing, JavaScript worker-phase/budget attribution, admitted ambiguity choices, and selected EVM limiter availability. Scope objdump debug-link limitations to DWARF requests and keep process-capture preparation nonexecuting. [e639edf](https://github.com/morluto/rea/commit/e639edf6204c05285d96840478926592daf95876), [171b33b](https://github.com/morluto/rea/commit/171b33b2c4defc6cbea49545bedf4272b72d1ea2), [34563fc](https://github.com/morluto/rea/commit/34563fcc9bd92af30668820dcac5635e27181094), [3f9357b](https://github.com/morluto/rea/commit/3f9357b5990d166a38440f56f439452266650093), [cec8f1e](https://github.com/morluto/rea/commit/cec8f1e8f305d6332272457a6ee419d3c5fb6359), [a74d859](https://github.com/morluto/rea/commit/a74d859a19122fb8f1282b3632d320997b1caae0), [c284168](https://github.com/morluto/rea/commit/c284168c4b1cd214ce7f504d43da28528d82d603), [4fb936f](https://github.com/morluto/rea/commit/4fb936fe86bb7a07f94f819ae8510301f2ef69c9).
- **Setup and limits:** Retain unknown environment-budget facts, selected-skill/maintenance uncertainty, Hopper URL admission and bookmark verification, and listener failure recovery that matches the system cause. [a718037](https://github.com/morluto/rea/commit/a7180370332350bc0f998fbd643888221759570e), [d1fbebb](https://github.com/morluto/rea/commit/d1fbebb578538dc94fd5e376e6e1959218efa835), [60accad](https://github.com/morluto/rea/commit/60accad2de8f2862fe91901502fe26cc5390fb36), [fd7da77](https://github.com/morluto/rea/commit/fd7da77fc02dcfaf7d1bc9f2fb240d71cdd27c59), [0c440bf](https://github.com/morluto/rea/commit/0c440bfc07f3cb343e2e836d27cccaed539cfe9c).
- **State and Evidence:** Retain export tarball ownership and SQLite primary outcomes through cleanup retry, count emitted SQLite schema names across encodings, scope display refresh to matching snapshot bindings, and report retained-result validation failures consistently. Reconstruction uses one effective completion scope and kind-based labels when names are blank. [ab58edc](https://github.com/morluto/rea/commit/ab58edcdf50b4bd687900ee2dc362ecc5c3dce15), [1006714](https://github.com/morluto/rea/commit/100671427105791a5c5913a918b63a394f6bc83e), [a47788a](https://github.com/morluto/rea/commit/a47788a6a4abb067273f954275a9d0a269adf1e7), [8aa40e9](https://github.com/morluto/rea/commit/8aa40e9a61155cff8b6f3c138c601bf805b20653), [b8c1b45](https://github.com/morluto/rea/commit/b8c1b45316882beeab4a9de49381d94e131fab0f), [a35b933](https://github.com/morluto/rea/commit/a35b9335a0124674ee5e3abe8c075f1fff6b4fa6), [#6137](https://github.com/morluto/rea/pull/6137), [#6126](https://github.com/morluto/rea/issues/6126). Thanks @carlogiovannineri-rgb, @mohithhhh.
- **Capture coverage:** Name browser bundle budgets and deadline recovery, separate domain readiness from worker attribution, attribute rendered-frame omissions to their producing stage, share offline-capture host admission with discovery, preserve selected signal-file semantics, and retain short Flutter GNU build IDs. [#6036](https://github.com/morluto/rea/pull/6036), [ba78133](https://github.com/morluto/rea/commit/ba781330d6d28b22d15498e63c144fb40e086156), [5934387](https://github.com/morluto/rea/commit/5934387f4185129efe9dc8b7338d8bc3fa5b25bd), [ad629b2](https://github.com/morluto/rea/commit/ad629b2e31c3a9495b27179360b508fa021fe86a), [928ba76](https://github.com/morluto/rea/commit/928ba76882bfd216dde8ed79118789b2c3aad4f9), [678c4cf](https://github.com/morluto/rea/commit/678c4cfa68e2fee12f620075e12dc87d9b1195b0).
- **Additional boundary facts:** Retain parser format/query occurrence identity and independent malformed-input facts, unresolved nested Swift identifiers, and completed signing-capture coverage; describe crash documents without assuming a provider. [5f702dd](https://github.com/morluto/rea/commit/5f702dd6ccd9e8e505e224854b91678439c3b41f), [99d2d7a](https://github.com/morluto/rea/commit/99d2d7ad22bcbd780919760008aba6a88e7d1077), [90e433d](https://github.com/morluto/rea/commit/90e433df06b3f83417176b8db1b0a905f9df1d3a), [#5548](https://github.com/morluto/rea/pull/5548), [ee12d51](https://github.com/morluto/rea/commit/ee12d517a25d34853d40e31fc039c7d1576c60e1), [#5538](https://github.com/morluto/rea/issues/5538). Thanks @coygeek, @ShuaixinHuang.
- **Documentation:** Add the Romanian README. [#7026](https://github.com/morluto/rea/pull/7026). Thanks @An3treiu.

Full contribution record: [1740 commits and 497 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.8.0/docs/releases/6.8.0.contributions.json).

## [6.7.0](https://github.com/morluto/rea/compare/rea-agents-6.6.0...rea-agents-6.7.0) (2026-10-18)

### Highlights

- Client configuration edits follow the duplicate-member semantics used by MCP clients.

### Changes

- Includes the [6.6.0 changes and migration notes](https://github.com/morluto/rea/releases/tag/rea-agents-6.6.0). That version was tagged but was not published to npm.

### Fixes

- **Client configuration:** Setup edits the last repeated JSON/JSONC member, matching the value clients actually read. Setup and uninstall refuse a removal that would reactivate a shadowed duplicate, preserving the original configuration. ([#4957](https://github.com/morluto/rea/pull/4957), [morluto/rea#4952](https://github.com/morluto/rea/issues/4952)). Thanks @kaoru0822-kitauji, @xu91102.

Full contribution record: [4 commits and 1 merged PR](https://github.com/morluto/rea/blob/rea-agents-6.7.0/docs/releases/6.7.0.contributions.json).

## [6.6.0](https://github.com/morluto/rea/compare/rea-agents-6.5.0...rea-agents-6.6.0) (2026-10-18)

### Highlights

- Add Kuna as a caller-supplied static-analysis provider.
- Query selected JavaScript facts and multiple APK locale tables without repeating the underlying analysis.
- Extend Ghidra analysis to Windows ARM PE targets and explicit raw m68k images.
- Preserve completed Evidence, cancellation reasons and retryable cleanup across provider and CLI finalization.

### Changes

- **Kuna analysis:** Use a caller-installed Kuna for procedure listings, pseudocode, assembly, call relationships, exact-address xrefs and cached string searches. Project exports retain source spans and digests; repeated requests reuse completed work. Recorded real-provider coverage uses Kuna 1.833 on Linux; Windows, PE and universal Mach-O are unsupported. See [the provider guide](docs/kuna-provider.md). ([#3832](https://github.com/morluto/rea/pull/3832), [#3854](https://github.com/morluto/rea/pull/3854), [#4071](https://github.com/morluto/rea/pull/4071), [#4095](https://github.com/morluto/rea/pull/4095)). Thanks @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0.
- **Retained JavaScript facts:** Query exact application paths, selected properties and filtered module references through `inspect_analysis_view`, with paging and complete row Evidence. These views reuse completed analysis and preserve source selection and unknown coverage. ([#4265](https://github.com/morluto/rea/pull/4265), [morluto/rea#4190](https://github.com/morluto/rea/issues/4190), [#4097](https://github.com/morluto/rea/pull/4097), [morluto/rea#4092](https://github.com/morluto/rea/issues/4092)). Thanks @kaoru0822-kitauji, @N0zoM1z0.
- **APK locale tables:** Request several resource locales in one decode with repeatable CLI `--locales` or MCP `locales`. Each table reports its status and coverage; existing single-locale fields remain available. ([#4804](https://github.com/morluto/rea/pull/4804), [morluto/rea#4777](https://github.com/morluto/rea/issues/4777)). Thanks @abhay-2108, @N0zoM1z0.
- **Windows ARM binaries:** Ghidra admits ARMNT/Thumb-2 and ARM64 PE applications and DLLs on the Windows x64 host lane. Recorded Ghidra 12.1.4 verification uses `WindowsResourceReference` disabled and raised startup budgets; default-analyzer completion, ARM64EC/ARM64X and Windows-on-Arm hosts remain unverified or unsupported. See [the exact scope](docs/providers/windows-ghidra-p0.md#native-authority-and-target-identity). ([#3965](https://github.com/morluto/rea/pull/3965), [morluto/rea#2186](https://github.com/morluto/rea/issues/2186)). Thanks @N0zoM1z0, @WestLabsAI.
- **Raw m68k images:** Analyze explicitly selected big-endian m68k raw binaries using Ghidra’s fixed 68000 profile and a caller-supplied aligned entry. Real CLI/MCP verification used Ghidra 12.1.4 on macOS arm64; Linux is unverified and Windows P0 does not admit m68k. See [mapping requirements](docs/providers/raw-binary.md). ([#4018](https://github.com/morluto/rea/pull/4018)). Thanks @icedac.
- **JADX deadlines:** Set `REA_JADX_OPERATION_TIMEOUT_MS` to extend APK loading and upstream operation deadlines together. Doctor reports the effective value and setup forwards an explicit selection. ([#4466](https://github.com/morluto/rea/pull/4466), [morluto/rea#3918](https://github.com/morluto/rea/issues/3918)). Thanks @jaychou813, @SandstromPL.
- **Electron window options:** Resolve stable local constant `BrowserWindow` options while retaining source provenance. Relevant writes and escapes keep the result unknown. ([#4400](https://github.com/morluto/rea/pull/4400), [morluto/rea#4366](https://github.com/morluto/rea/issues/4366)). Thanks @kaoru0822-kitauji, @N0zoM1z0.
- **Language editions:** Add the Greek website edition and Malayalam documentation, with Korean typography and translation corrections across the site. ([#3520](https://github.com/morluto/rea/pull/3520), [#4792](https://github.com/morluto/rea/pull/4792), [#3821](https://github.com/morluto/rea/pull/3821), [morluto/rea#3820](https://github.com/morluto/rea/issues/3820), [#3799](https://github.com/morluto/rea/pull/3799), [morluto/rea#3798](https://github.com/morluto/rea/issues/3798), [#4344](https://github.com/morluto/rea/pull/4344), [#3856](https://github.com/morluto/rea/pull/3856), [#4166](https://github.com/morluto/rea/pull/4166)). Thanks @gensokyo-dev, @hi2242, @kalayciburak, @kaoru0822-kitauji, @kraken-503, @kukinghan, @N0zoM1z0, @yeseong0412.

### Fixes

- **Cancellation and cleanup:** Keep completed observations, exact cancellation reasons and the original physical failure through finalization. Failed cleanup retains its process or file owner for retry; recovered resources disappear from pending-cleanup reports without replacing the original error. ([#4238](https://github.com/morluto/rea/pull/4238), [morluto/rea#4232](https://github.com/morluto/rea/issues/4232), [#4274](https://github.com/morluto/rea/pull/4274), [morluto/rea#3923](https://github.com/morluto/rea/issues/3923), [3e82366](https://github.com/morluto/rea/commit/3e8236639abffa39deb5d5e939ec8baf6aaf3ca3), [16924e2](https://github.com/morluto/rea/commit/16924e275e939d0543ba01493324959a9e1d731c), [bbfe6ed](https://github.com/morluto/rea/commit/bbfe6edd60290f9bfbec68c8a0bcf605d8bbf5b3), [1f23e97](https://github.com/morluto/rea/commit/1f23e977b50301e91f02a4a17c9f8d48bb7b60f3), [08fbeb8](https://github.com/morluto/rea/commit/08fbeb8bdab27118b6c57039aef7c0fa8b6463bc)). Thanks @coygeek.
- **Provider startup:** Join prerequisite probes and in-flight readiness work before shutdown, preserve typed timeout and JVM-memory failures, and retain startup diagnostics through cleanup. Ghidra recognizes keg-only Homebrew JDKs and names the setting responsible for a startup timeout. ([376eeca](https://github.com/morluto/rea/commit/376eeca770820b31f7f8d4c5fcc397315621643e), [ceeff5a](https://github.com/morluto/rea/commit/ceeff5a41788e47e5aee96a4baf191a6ce7fde4b), [3ad1032](https://github.com/morluto/rea/commit/3ad1032b11edea2dcb054e78f951cc43159ae83d), [964decd](https://github.com/morluto/rea/commit/964decd989acfa84c4bfc3295362c4c46877fc20), [3fa972a](https://github.com/morluto/rea/commit/3fa972af7c7cb6cf014ffc426bdf7130dc6f2fd2), [#4557](https://github.com/morluto/rea/pull/4557), [morluto/rea#4556](https://github.com/morluto/rea/issues/4556), [#4590](https://github.com/morluto/rea/pull/4590), [morluto/rea#4241](https://github.com/morluto/rea/issues/4241)). Thanks @DanielCvz1, @J0UH, @Rinkia, @RishTheFish21, @vadlachary2002.
- **Client configuration:** Preserve the selected launcher, destination file, caller timeout choices and unresolved configuration evidence. Setup/uninstall recovery stays bound to the exact published file, keeps current verified backups, and transfers failed cleanup ownership for retry. ([d0253c9](https://github.com/morluto/rea/commit/d0253c99d65afbbd12732a2fdaf711640574e17f), [7e4eed9](https://github.com/morluto/rea/commit/7e4eed9dd48485b6a7100300aa98401811c2deb9), [2fb5e20](https://github.com/morluto/rea/commit/2fb5e204a35723f6f843d56ca47b0db94d8fcc44), [8235210](https://github.com/morluto/rea/commit/823521085a28f825e7fee1929d852d420042d1f7), [d818c3d](https://github.com/morluto/rea/commit/d818c3d2639d3115edb8a5269a754101aea6c3bd), [19329e4](https://github.com/morluto/rea/commit/19329e43bb38ca9d64512d801b25abcb188d2512), [dadf909](https://github.com/morluto/rea/commit/dadf909dce2e8b3d055541de69b4118d21276316), [333e0ab](https://github.com/morluto/rea/commit/333e0ab0dfc126a9915907d5079ed6195190e38e), [c15c206](https://github.com/morluto/rea/commit/c15c2062ad815cc9a3222ccfaeb7ef53cacd8b72)). Thanks @Adolanium.
- **Configuration formats:** Read signed 64-bit TOML integers without rounding, handle large TOML documents without argument-spread failures, preserve JSONC trivia and Hermes YAML scalar text, and reject NUL bytes in registration environment values. ([#4937](https://github.com/morluto/rea/pull/4937), [morluto/rea#4917](https://github.com/morluto/rea/issues/4917), [c43bc0b](https://github.com/morluto/rea/commit/c43bc0bf66a4e245a0cafa40def0d0207bcbd73c), [4fd28fc](https://github.com/morluto/rea/commit/4fd28fc9e0c4f8358147af38c72ab9e814f52d61), [#3568](https://github.com/morluto/rea/pull/3568), [#4335](https://github.com/morluto/rea/pull/4335)). Thanks @alfredo1491, @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0, @ShuaixinHuang, @xu91102.
- **Claude Code configuration:** Setup, doctor and uninstall now accept only the strict JSON format Claude Code reads, including a leading UTF-8 BOM. Comments and trailing commas are refused before backup or writing; clients that support JSONC retain their existing behavior. ([#4944](https://github.com/morluto/rea/pull/4944), [morluto/rea#4940](https://github.com/morluto/rea/issues/4940)). Thanks @kaoru0822-kitauji, @xu91102.
- **CLI output and dispatch:** Accept `--flag=value` and spaced global output values, keep array positions in filtered JSON, validate integer tokens before coercion, and exit quietly when the output reader closes. Cancellation remains effective through command finalization; app bundles and static native inspections select the intended workflow. ([#3811](https://github.com/morluto/rea/pull/3811), [#4823](https://github.com/morluto/rea/pull/4823), [2ae4e16](https://github.com/morluto/rea/commit/2ae4e1608f290c95ff7cff28c4d16a79b301d03d), [8d82579](https://github.com/morluto/rea/commit/8d8257928bbe8d43fedffc4db5fca26c8108820f), [#3781](https://github.com/morluto/rea/pull/3781), [279c590](https://github.com/morluto/rea/commit/279c590ef6bb737d4a48ea696a0ae5eb30010b3d), [#3511](https://github.com/morluto/rea/pull/3511), [morluto/rea#3321](https://github.com/morluto/rea/issues/3321), [f31b231](https://github.com/morluto/rea/commit/f31b231a92a61be6bd1800b16be0b3210ae82944)). Thanks @arjunprabhulal, @coygeek, @kaoru0822-kitauji, @ShuaixinHuang, @Sriram-PR, @Tapraj-Pathak.
- **Updates:** Route `--update` through the verified updater and bound retained package-manager diagnostics. ([4f7b5fb](https://github.com/morluto/rea/commit/4f7b5fb6023ce2ec449561782d09e3c7e5ac7c7b), [01cdbbd](https://github.com/morluto/rea/commit/01cdbbdc556262c47d04a5b3391dd9c17946d3fc)).
- **MCP contracts:** Advertise self-contained tool inputs while preserving tuple, array, Boolean and nested-JSON constraints across schema profiles. Schema-reference handling no longer rewrites literal metadata; catalog identity includes the output-schema profile. ([5e30969](https://github.com/morluto/rea/commit/5e30969cc5f1255d44ec7a1f1ca8dbac0af5e7c4), [10aa74d](https://github.com/morluto/rea/commit/10aa74dfedc3ae776f50d1fa1eb83b64ae82d3d6), [204b9f3](https://github.com/morluto/rea/commit/204b9f3ac140a993c3e458bb0e117de31818ab29), [b3389a5](https://github.com/morluto/rea/commit/b3389a5b0834265fe7a40391be315d810a53a97e), [a2e3016](https://github.com/morluto/rea/commit/a2e30168a046f3b79319eb7fbaf807b802104199), [ba98130](https://github.com/morluto/rea/commit/ba98130049fa40ade66b03611ff70c7ddc011a1d), [c5fb86d](https://github.com/morluto/rea/commit/c5fb86d1948af0a287a581b29b2b1d554743c607)). Thanks @akushonkamen, @HarsH-1877, @kaoru0822-kitauji, @xingzihai.
- **Session ordering:** Keep snapshot admission ahead of later calls on the same connection, retain shutdown signals until cleanup succeeds, and preserve inspection authority through investigation publication. ([#3661](https://github.com/morluto/rea/pull/3661), [morluto/rea#3334](https://github.com/morluto/rea/issues/3334), [8873b39](https://github.com/morluto/rea/commit/8873b39770e89eae22b7693bc492d7e423b22bea), [663d07f](https://github.com/morluto/rea/commit/663d07f02cd62c99d81c59391d2c6d745c875335)). Thanks @coygeek, @rudycelekli, @Swatantra-66.
- **JavaScript exports and resolution:** Retain CommonJS exports created with `Object.defineProperty` and track export receiver lifetimes. Resolve scoped packages, package `main`, JSON requires and `.mts`/`.cts` imports using the owning loader; overwritten `require` bindings and erased type-only imports no longer create false runtime links. ([#4725](https://github.com/morluto/rea/pull/4725), [morluto/rea#4724](https://github.com/morluto/rea/issues/4724), [#3567](https://github.com/morluto/rea/pull/3567), [morluto/rea#3541](https://github.com/morluto/rea/issues/3541), [#4838](https://github.com/morluto/rea/pull/4838), [morluto/rea#4632](https://github.com/morluto/rea/issues/4632), [#3844](https://github.com/morluto/rea/pull/3844), [morluto/rea#3383](https://github.com/morluto/rea/issues/3383), [#4164](https://github.com/morluto/rea/pull/4164), [morluto/rea#3915](https://github.com/morluto/rea/issues/3915), [#4223](https://github.com/morluto/rea/pull/4223), [#3801](https://github.com/morluto/rea/pull/3801), [morluto/rea#3393](https://github.com/morluto/rea/issues/3393), [#4165](https://github.com/morluto/rea/pull/4165), [morluto/rea#3932](https://github.com/morluto/rea/issues/3932)). Thanks @Abishek0070, @coygeek, @JNTMTMTM, @kaoru0822-kitauji, @prasad2512, @rodricksz4h5, @xu91102.
- **JavaScript value flow:** Preserve values captured before later assignments, guarded factory fallthrough and nested destructuring. Track exact property keys and setter writes; direct `eval`, compound assignments and incoming callbacks preserve unresolved effects instead of inventing certainty. ([#4196](https://github.com/morluto/rea/pull/4196), [morluto/rea#3881](https://github.com/morluto/rea/issues/3881), [#4341](https://github.com/morluto/rea/pull/4341), [morluto/rea#3963](https://github.com/morluto/rea/issues/3963), [bfb7ed0](https://github.com/morluto/rea/commit/bfb7ed0bd43edc605e00fc52c6e21e735b285904), [#3480](https://github.com/morluto/rea/pull/3480), [#3831](https://github.com/morluto/rea/pull/3831), [morluto/rea#3312](https://github.com/morluto/rea/issues/3312), [9ac76d3](https://github.com/morluto/rea/commit/9ac76d3d9486856d25395b413d7ac5ffa744cad0), [#4342](https://github.com/morluto/rea/pull/4342), [morluto/rea#4206](https://github.com/morluto/rea/issues/4206), [#4243](https://github.com/morluto/rea/pull/4243), [morluto/rea#3880](https://github.com/morluto/rea/issues/3880)). Thanks @coygeek, @kaoru0822-kitauji, @maxazure, @N0zoM1z0, @ShuaixinHuang.
- **JavaScript relationships:** Distinguish `Map` reads from network endpoints, associate response endpoints only with writes that reach the read, and preserve child-process receiver ownership and effective stdio choices. Version comparisons keep relocation and unknown relationships distinct from application changes. ([fbfdb6a](https://github.com/morluto/rea/commit/fbfdb6abe9d663be0be146a15a489e33ccba0f68), [#4759](https://github.com/morluto/rea/pull/4759), [morluto/rea#4606](https://github.com/morluto/rea/issues/4606), [#3819](https://github.com/morluto/rea/pull/3819), [morluto/rea#3362](https://github.com/morluto/rea/issues/3362), [#4336](https://github.com/morluto/rea/pull/4336), [morluto/rea#3355](https://github.com/morluto/rea/issues/3355), [556504e](https://github.com/morluto/rea/commit/556504edcbb0f8cd9eaf81a91b18ff891b8f5457), [4d980d0](https://github.com/morluto/rea/commit/4d980d017622d3175d86aaf3b0dcfbdf4ca3d091)). Thanks @Abdooo2235, @coygeek, @kaoru0822-kitauji, @Xinglan233.
- **JavaScript source admission:** Parse JavaScript with its own grammar, refuse FIFO recovery inputs without blocking, and report oversized or resource-skipped files with their actual capacity and coverage state. Malformed runtime events stay excluded rather than becoming policy-filtered facts. ([#3782](https://github.com/morluto/rea/pull/3782), [morluto/rea#3780](https://github.com/morluto/rea/issues/3780), [#3788](https://github.com/morluto/rea/pull/3788), [morluto/rea#3332](https://github.com/morluto/rea/issues/3332), [#4757](https://github.com/morluto/rea/pull/4757), [morluto/rea#4629](https://github.com/morluto/rea/issues/4629), [#3852](https://github.com/morluto/rea/pull/3852), [morluto/rea#3670](https://github.com/morluto/rea/issues/3670), [#4755](https://github.com/morluto/rea/pull/4755), [morluto/rea#4685](https://github.com/morluto/rea/issues/4685)). Thanks @andresaragon, @coygeek, @kaoru0822-kitauji, @sx4im.
- **Browser capture:** Bound CDP handshakes and command responses, preserve malformed inventory uncertainty and partial cleanup diagnostics, and report cancellation after content reads and final cleanup. Accessibility comparisons require observed coverage; attached emulation teardown limits remain explicit. ([#3555](https://github.com/morluto/rea/pull/3555), [morluto/rea#3553](https://github.com/morluto/rea/issues/3553), [#3901](https://github.com/morluto/rea/pull/3901), [morluto/rea#3379](https://github.com/morluto/rea/issues/3379), [4cc044b](https://github.com/morluto/rea/commit/4cc044be68f813e96907e6cedcf422d0a3170de3), [#4406](https://github.com/morluto/rea/pull/4406), [morluto/rea#4403](https://github.com/morluto/rea/issues/4403), [#2893](https://github.com/morluto/rea/pull/2893), [0123d59](https://github.com/morluto/rea/commit/0123d5976828bfe621bd51daa4cf39fee48a1349), [2ff0867](https://github.com/morluto/rea/commit/2ff086796ad7b8f60397956750584e170dbe2910)). Thanks @coygeek, @dakjdakd, @kaoru0822-kitauji, @maxazure, @N0zoM1z0, @YunzhouLi-hub.
- **Browser page facts:** Preserve URL path bytes when removing credentials, repeated document `Link` headers and complete COOP/COEP structured items. WebMCP discovery reads the actual schema properties and exact receiver path. ([#4731](https://github.com/morluto/rea/pull/4731), [df2fc25](https://github.com/morluto/rea/commit/df2fc251e318a1255309dba232f9f73c700777b6), [c360cfc](https://github.com/morluto/rea/commit/c360cfcd6d7901514b16dd6113eba2e0b0fdf422), [ebd5a82](https://github.com/morluto/rea/commit/ebd5a82c439f6deb3a06062225ce009eb03257cf), [38f92d1](https://github.com/morluto/rea/commit/38f92d108e3148cdf47e4ffbfe3de8a76e795d51)). Thanks @Abdooo2235, @geekwolf, @ShuaixinHuang.
- **Electron runtime capture:** Keep native IPC listener and one-shot dispatch behavior, block synchronous shell effects during capture, refuse active scenarios when the inspect fuse is disabled, and preserve fuse/transport cleanup ownership. ([#4389](https://github.com/morluto/rea/pull/4389), [morluto/rea#4390](https://github.com/morluto/rea/issues/4390), [#4605](https://github.com/morluto/rea/pull/4605), [morluto/rea#4593](https://github.com/morluto/rea/issues/4593), [#4562](https://github.com/morluto/rea/pull/4562), [morluto/rea#4393](https://github.com/morluto/rea/issues/4393), [#3605](https://github.com/morluto/rea/pull/3605), [morluto/rea#3453](https://github.com/morluto/rea/issues/3453), [f9de413](https://github.com/morluto/rea/commit/f9de41371f7536e2e22ce6e43c9314fa2f238a30), [e7df00e](https://github.com/morluto/rea/commit/e7df00e80777757b329bbe8aba6d421d8892b9d5)). Thanks @Adolanium, @gensokyo-dev, @gkobayashi0, @HarsH-1877, @kaoru0822-kitauji, @keeponlight, @N0zoM1z0, @Nitin13-git, @xu91102.
- **APK resource accuracy:** Retain completed tables and decode facts after interrupted or failed reads. Derive locale limits from resource configuration fields, disclose unselectable qualified tables, distinguish document failures from omitted entries, and bind Evidence to the decoded snapshot. ([34a88d6](https://github.com/morluto/rea/commit/34a88d6c1674710953e2c94bd0a17332cd69ca6f), [f5fcf52](https://github.com/morluto/rea/commit/f5fcf5216ffb3a266b8c00f6d9a0943051084ab5), [6385ef4](https://github.com/morluto/rea/commit/6385ef4355d7a794b3154ee38529cbddee583336), [98886ad](https://github.com/morluto/rea/commit/98886adddfcbd7b4f4236b3a9825f91878c3cb11), [dc2e811](https://github.com/morluto/rea/commit/dc2e8117b60c4481372ed89b077e6c1cf81ee653), [#4771](https://github.com/morluto/rea/pull/4771), [morluto/rea#4768](https://github.com/morluto/rea/issues/4768)). Thanks @abhay-2108, @gensokyo-dev, @Iyanuoluwa007, @kaoru0822-kitauji, @N0zoM1z0.
- **Apktool guidance:** Retain the observed version and disclose the matching platform/release advisory windows without treating a version string as proof of decoder safety. Missing prerequisites and decode refusals identify the selected APK or launcher. ([d38f099](https://github.com/morluto/rea/commit/d38f099692394ec90c582f9f0a14b036b421b160), [63696d2](https://github.com/morluto/rea/commit/63696d277328f556c971d1fc9f81ae83128d468b), [cc038da](https://github.com/morluto/rea/commit/cc038da218cada68c87700477aba3db4739791ff)). Thanks @GovinduSasanka, @peter-research.
- **Android method bodies:** Recover original bytecode bodies when Java source is omitted while preserving genuine native/abstract body absence and primary failures during retryable cleanup. ([63c65a2](https://github.com/morluto/rea/commit/63c65a22430a4bbc0c1807a0298edb867775001f), [742b6f5](https://github.com/morluto/rea/commit/742b6f587f3c4ef1b8212e7376d6f3a305b194dc), [9fa6d2b](https://github.com/morluto/rea/commit/9fa6d2b254cc390665974efb52463386a029e9fc)). Thanks @balkan16, @Chessing234.
- **ADB observations and transfers:** Preserve display-scoped focus, distinguish missing declarations from absent focus, retain numeric physical density and mark unknown permission coverage partial. Transfers use consumed snapshot identity and refuse unknown destination existence; uninstall requests explicitly select user zero. ([7086768](https://github.com/morluto/rea/commit/7086768a27242a15daa93486aefbaacc3c891e78), [3d028db](https://github.com/morluto/rea/commit/3d028dbc74a465f6f8df1813a931fbb5362e7dc3), [#4074](https://github.com/morluto/rea/pull/4074), [morluto/rea#3942](https://github.com/morluto/rea/issues/3942), [#4663](https://github.com/morluto/rea/pull/4663), [#4665](https://github.com/morluto/rea/pull/4665), [1342127](https://github.com/morluto/rea/commit/1342127e91d4db8b4113a7a4e85be909bc96e1db), [61e6880](https://github.com/morluto/rea/commit/61e688070f48016b6d178cd04c02fcc2f33e19ad), [be0b2d1](https://github.com/morluto/rea/commit/be0b2d138c46bb951fc3c8ee57ef7b0d57fed312)). Thanks @coygeek, @gongfpp, @Tapraj-Pathak, @yankikucuk.
- **Apple metadata:** Preserve exact plist/keyed-archive integers, negative zero, non-finite real identity and dictionary keys. Reject malformed XML before value decoding, retain undecodable dates as unknown and report unsupported OpenStep entries explicitly. ([#4324](https://github.com/morluto/rea/pull/4324), [morluto/rea#4292](https://github.com/morluto/rea/issues/4292), [2cf9c28](https://github.com/morluto/rea/commit/2cf9c28f27261b7e64af2ba7ecb4e23ea7714aee), [#4839](https://github.com/morluto/rea/pull/4839), [morluto/rea#4834](https://github.com/morluto/rea/issues/4834), [f2b7bbb](https://github.com/morluto/rea/commit/f2b7bbb31279a820f4cf32d439570f8e5381d010), [6c98708](https://github.com/morluto/rea/commit/6c98708793c23615de8053b2cd14d9f164b960c5), [78cf610](https://github.com/morluto/rea/commit/78cf6100f33ad2412c0a3d60b83f8a44a43fbbb5), [c7e9e09](https://github.com/morluto/rea/commit/c7e9e096d3e2444e4c251123b8e914e9c0941f4e), [#3793](https://github.com/morluto/rea/pull/3793), [#4105](https://github.com/morluto/rea/pull/4105), [morluto/rea#3892](https://github.com/morluto/rea/issues/3892)). Thanks @coygeek, @kaoru0822-kitauji, @mertkayacs, @pablodiazjorge, @pollychen-lab, @xu91102.
- **Apple application structure:** Derive bundle components and launchd domains from their owning directories, retain unavailable components, and select only exact `Assets.car` names as asset catalogs. Interface Builder keeps unresolved classes and counts hierarchy records beyond the returned object page. ([149a0fc](https://github.com/morluto/rea/commit/149a0fc06c3c67ee45624e6da14dfb0754473758), [5d6029e](https://github.com/morluto/rea/commit/5d6029ea62a65ec34fd739ee40223c77c6fdb63b), [c192c58](https://github.com/morluto/rea/commit/c192c58815ddeaf5cf30159e7082c742c0bc36b7), [#4094](https://github.com/morluto/rea/pull/4094), [morluto/rea#3914](https://github.com/morluto/rea/issues/3914), [#4118](https://github.com/morluto/rea/pull/4118), [morluto/rea#3958](https://github.com/morluto/rea/issues/3958), [#4162](https://github.com/morluto/rea/pull/4162), [morluto/rea#3950](https://github.com/morluto/rea/issues/3950)). Thanks @coygeek, @kaoru0822-kitauji.
- **Native names and layout:** Keep valid Objective-C records beside malformed neighbors, preserve leading U+FEFF and repeated load-command fields, and select exact arm64e.x1 slices. PE resource ownership and NativeAOT reads stay within declared image/header ranges. ([#3833](https://github.com/morluto/rea/pull/3833), [morluto/rea#3336](https://github.com/morluto/rea/issues/3336), [#4549](https://github.com/morluto/rea/pull/4549), [morluto/rea#4540](https://github.com/morluto/rea/issues/4540), [morluto/rea#4541](https://github.com/morluto/rea/issues/4541), [#4730](https://github.com/morluto/rea/pull/4730), [#4048](https://github.com/morluto/rea/pull/4048), [morluto/rea#4008](https://github.com/morluto/rea/issues/4008), [#3500](https://github.com/morluto/rea/pull/3500), [morluto/rea#3389](https://github.com/morluto/rea/issues/3389), [#4463](https://github.com/morluto/rea/pull/4463), [morluto/rea#4373](https://github.com/morluto/rea/issues/4373), [morluto/rea#4455](https://github.com/morluto/rea/issues/4455), [3fc0075](https://github.com/morluto/rea/commit/3fc007534bb2104d662b43cc712281f9d1d6a7d3), [4a076f3](https://github.com/morluto/rea/commit/4a076f368c62bdfb19415accad342e03a38d1005)). Thanks @coygeek, @Iyanuoluwa007, @jayinvers, @kaoru0822-kitauji, @kevinjosh10, @maxazure, @ShuaixinHuang.
- **Native analysis providers:** Keep Ghidra byte matches within examined coverage, retain PE PDB/function-boundary limitations and preserve configured MIPS choices. Attached IDA refuses universal Mach-O rather than silently choosing a slice; request timeout identity and captured output survive adapter handling. ([#4531](https://github.com/morluto/rea/pull/4531), [#2933](https://github.com/morluto/rea/pull/2933), [morluto/rea#2259](https://github.com/morluto/rea/issues/2259), [01a1b3f](https://github.com/morluto/rea/commit/01a1b3fda6a7dacd24a0b10619d41d12153080d4), [50dd9fc](https://github.com/morluto/rea/commit/50dd9fcad1efb47cb404192c30bdf190dcdaca58), [#4765](https://github.com/morluto/rea/pull/4765), [morluto/rea#3871](https://github.com/morluto/rea/issues/3871), [c0cfccb](https://github.com/morluto/rea/commit/c0cfccb45fe43e7eeff18e56c64caa5b121988f9)). Thanks @BeLit-Development-2, @coygeek, @kaoru0822-kitauji, @N0zoM1z0, @ShuaixinHuang.
- **Recorded crashes:** Prevent GDB from discovering an executable named by an untrusted core, reject core mapping paths that escape the isolated sysroot, and preserve pwntools worker ownership across launcher exec. Completed decode facts and cancellation reasons remain available through failed final cleanup. ([5bf4fff](https://github.com/morluto/rea/commit/5bf4fffc1b835130ddb16f96db9ce13b639591db), [b33c0df](https://github.com/morluto/rea/commit/b33c0df02e93fabca00a44f2de625b1a63637ee9), [#4435](https://github.com/morluto/rea/pull/4435), [morluto/rea#4011](https://github.com/morluto/rea/issues/4011)). Thanks @coygeek, @N0zoM1z0.
- **Cutter and Rizin:** Read Cutter’s active document from core configuration and attribute its host version correctly. Keep interrupted Rizin frames and output whitespace before completion markers, with exact command and cleanup failure attribution. ([#4507](https://github.com/morluto/rea/pull/4507), [morluto/rea#4497](https://github.com/morluto/rea/issues/4497), [#4514](https://github.com/morluto/rea/pull/4514), [morluto/rea#4498](https://github.com/morluto/rea/issues/4498), [#4459](https://github.com/morluto/rea/pull/4459), [morluto/rea#4015](https://github.com/morluto/rea/issues/4015), [d5fc7e6](https://github.com/morluto/rea/commit/d5fc7e6ebf9af050081fc4c6e18b9079cfaa5cdc), [199396f](https://github.com/morluto/rea/commit/199396f61c8f61da326d059606a992304a760147)). Thanks @coygeek, @N0zoM1z0, @Xander-AJ.
- **Windows cleanup:** Retain unpublished runtimes after failed removal, handle read-only attributes and sharing conflicts, preserve primary snapshot failures and honor caller environment overrides. ([f78d137](https://github.com/morluto/rea/commit/f78d137b42741a0ed5fb8ac161286f9a50220c4d), [d69acc3](https://github.com/morluto/rea/commit/d69acc3455c33f90a2fc4381db43d38b6af50622), [0679a79](https://github.com/morluto/rea/commit/0679a7972b4f2b02eee6a86a44f50f4c2967d3cb), [5f9ac2c](https://github.com/morluto/rea/commit/5f9ac2c98a6fe11988c41afb737df9b6d5c3a1b3), [1bbf4bd](https://github.com/morluto/rea/commit/1bbf4bd16ca134cdb2187eaf29291cae90d14a57)). Thanks @DeryFerd.
- **Managed metadata:** Compare nominal signatures and declaring identities across builds, preserve empty names without display substitutions, verify ABI-prefixed Mach-O exports exactly, and charge cached metadata once. Metadata errors report artifact file offsets; mixed-mode assemblies retain their actual boundary classification. ([#3059](https://github.com/morluto/rea/pull/3059), [#3079](https://github.com/morluto/rea/pull/3079), [#3853](https://github.com/morluto/rea/pull/3853), [morluto/rea#3352](https://github.com/morluto/rea/issues/3352), [#3974](https://github.com/morluto/rea/pull/3974), [morluto/rea#3961](https://github.com/morluto/rea/issues/3961), [#3491](https://github.com/morluto/rea/pull/3491), [morluto/rea#3449](https://github.com/morluto/rea/issues/3449), [#4418](https://github.com/morluto/rea/pull/4418), [morluto/rea#4372](https://github.com/morluto/rea/issues/4372), [#3516](https://github.com/morluto/rea/pull/3516), [morluto/rea#3366](https://github.com/morluto/rea/issues/3366)). Thanks @8rulerstar, @coygeek, @duckhunt113, @Hahaa909, @JayOfTheKeyboard, @kaoru0822-kitauji, @keeponlight, @N0zoM1z0, @tomyrms.
- **Archive and filesystem identity:** Reject colliding extraction paths before writing, classify ZIP offsets beyond EOF as malformed, normalize ZIP current-directory prefixes once, and preserve symlink and unreadable-path provenance. A directory named `*.map` is no longer mistaken for a source-map file. ([862a0b2](https://github.com/morluto/rea/commit/862a0b2631785492f8dc20c8acd396646c545fd1), [c209dcb](https://github.com/morluto/rea/commit/c209dcb209118069f123e789949eeba1ef78853e), [6b1c36e](https://github.com/morluto/rea/commit/6b1c36e336eeacbb7159b211e687b4b84f99b9f5), [25c2222](https://github.com/morluto/rea/commit/25c22222abe7a681491bdb4d7316250fdcf32973), [d6e4fe4](https://github.com/morluto/rea/commit/d6e4fe4a4dd8914ec3db50d2a7fc3d0802649262), [#4131](https://github.com/morluto/rea/pull/4131), [morluto/rea#3909](https://github.com/morluto/rea/issues/3909)). Thanks @Adkid-Zephyr, @coygeek, @jackie-cqz, @kaoru0822-kitauji, @maxazure, @XY-code1.
- **Evidence and reconstruction:** Authenticate all retained inventory substeps, preserve source-attributed caveats in composed workflows, and require comparable cited Evidence before declaring reconstruction coverage or readiness. Missing Evidence and residual replay uncertainty stay explicit. ([9ac91e0](https://github.com/morluto/rea/commit/9ac91e0c1e13e91cd21341635ad5be89b0e8642d), [c4608a2](https://github.com/morluto/rea/commit/c4608a29620ea3e7bb8259b47357b942fe4e4709), [#4075](https://github.com/morluto/rea/pull/4075), [morluto/rea#3357](https://github.com/morluto/rea/issues/3357), [#3526](https://github.com/morluto/rea/pull/3526), [morluto/rea#3363](https://github.com/morluto/rea/issues/3363), [153017d](https://github.com/morluto/rea/commit/153017d750322188c1a112b2284c1b8065c67320)). Thanks @coygeek, @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0, @rudycelekli.
- **Offline data:** Preserve exact UTC packet-capture instants, SQLite column identity and snapshot admission failures, and cooked WASM directive literals. Cleanup cancellation retains completed EVM/WASM observations rather than losing them. ([796faa0](https://github.com/morluto/rea/commit/796faa0e4e6bf745bcdc33acef65af8ccfc3622d), [748ac7f](https://github.com/morluto/rea/commit/748ac7f0df340f0d0569eca2e803a59cd51ffdbd), [bc51d0e](https://github.com/morluto/rea/commit/bc51d0ea5df7dcee1fcc42dfae3ab0c62c9cca5e), [4f87f02](https://github.com/morluto/rea/commit/4f87f02bb19bf77349a683a5bcb2da2d1da427d0), [d694aef](https://github.com/morluto/rea/commit/d694aef227e90164e6654ea9e5ce6a854d099404), [321cacb](https://github.com/morluto/rea/commit/321cacb84a020f447e1110df5c58fa71d99b7bf1)). Thanks @himamaheswarreddy, @mertkayacs, @rollroyces, @viniciusdsandrade.
- **Kuna recovery:** Share concurrent single-function requests and cache repeats, validate warm exports once, stream string inventories beyond the former fixed buffer ceiling, and keep unproven processes in their run slots until close confirms release. Failure messages distinguish final buffer refusals from configurable deadlines. ([#4045](https://github.com/morluto/rea/pull/4045), [#4169](https://github.com/morluto/rea/pull/4169), [#4049](https://github.com/morluto/rea/pull/4049), [#4318](https://github.com/morluto/rea/pull/4318), [#4052](https://github.com/morluto/rea/pull/4052), [#4098](https://github.com/morluto/rea/pull/4098), [#4343](https://github.com/morluto/rea/pull/4343)). Thanks @kaoru0822-kitauji.
- **Flutter snapshots:** Check symbol-table ranges against loadable segments and retain completed inspection facts when cancellation occurs during snapshot cleanup. ([#3859](https://github.com/morluto/rea/pull/3859), [morluto/rea#3346](https://github.com/morluto/rea/issues/3346), [#4766](https://github.com/morluto/rea/pull/4766), [morluto/rea#4717](https://github.com/morluto/rea/issues/4717), [#4762](https://github.com/morluto/rea/pull/4762), [morluto/rea#4640](https://github.com/morluto/rea/issues/4640)). Thanks @coygeek, @kaoru0822-kitauji.
- **Native metadata recovery:** Keep unknown Objective-C category classes, empty protocol names, undecoded Swift aliases and unfinished property types explicit instead of discarding neighboring valid records. Preserve unnamed segment identity and exclude a dylib’s own install name from dependencies. ([#4093](https://github.com/morluto/rea/pull/4093), [morluto/rea#4012](https://github.com/morluto/rea/issues/4012), [#4078](https://github.com/morluto/rea/pull/4078), [morluto/rea#3873](https://github.com/morluto/rea/issues/3873), [#4085](https://github.com/morluto/rea/pull/4085), [morluto/rea#3934](https://github.com/morluto/rea/issues/3934), [#3825](https://github.com/morluto/rea/pull/3825), [morluto/rea#3345](https://github.com/morluto/rea/issues/3345), [#4051](https://github.com/morluto/rea/pull/4051), [morluto/rea#3875](https://github.com/morluto/rea/issues/3875), [#4050](https://github.com/morluto/rea/pull/4050), [morluto/rea#3872](https://github.com/morluto/rea/issues/3872)). Thanks @coygeek, @kaoru0822-kitauji.
- **Document selection:** Preserve explicitly selected plist paths and bundle defaults, and only use document fallback after confirming its applicability. Finalization keeps completed selection facts and cancellation outcomes. ([e6c4877](https://github.com/morluto/rea/commit/e6c487799bb64f559e66b69be1863e6ec5187548), [#3774](https://github.com/morluto/rea/pull/3774), [9df559b](https://github.com/morluto/rea/commit/9df559b7e712298a761ff26e9caae8d659b7e54b)). Thanks @kaoru0822-kitauji.
- **Capture and comparison accuracy:** Admit schema-valid HAR numeric values while retaining exact-publication limits, preserve empty URL path segments, and keep unrelated process traces and unnamed reference endpoints distinct or unknown. ([#3159](https://github.com/morluto/rea/pull/3159), [morluto/rea#3145](https://github.com/morluto/rea/issues/3145), [#3792](https://github.com/morluto/rea/pull/3792), [morluto/rea#3307](https://github.com/morluto/rea/issues/3307), [#4178](https://github.com/morluto/rea/pull/4178), [morluto/rea#3931](https://github.com/morluto/rea/issues/3931), [#3809](https://github.com/morluto/rea/pull/3809), [morluto/rea#3388](https://github.com/morluto/rea/issues/3388)). Thanks @coygeek, @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0, @pablodiazjorge, @xu91102.
- **Evidence publication:** Recheck staged output identity after its final write, classify missing review Evidence and duplicate ledger entries as caller input, and preserve the selected freshness requirement in comparison parameters. ([#4764](https://github.com/morluto/rea/pull/4764), [morluto/rea#4613](https://github.com/morluto/rea/issues/4613), [#4452](https://github.com/morluto/rea/pull/4452), [morluto/rea#4444](https://github.com/morluto/rea/issues/4444), [#4065](https://github.com/morluto/rea/pull/4065), [morluto/rea#4000](https://github.com/morluto/rea/issues/4000)). Thanks @amyanger, @coygeek, @kaoru0822-kitauji, @Rinkia, @Swatantra-66.

### ⚠ BREAKING CHANGES

- **Saved Evidence:** Evidence and analysis snapshots now require explicit nullable `relationship_coverage` in their identity commitments. Earlier records whose digest omitted null coverage are incompatible even when the serialized field is explicitly null. Artifact inventories require scoped coverage and explicit `integrity_contradictions`; obsolete `coverage_status` and prose-based coverage inference are removed. Regenerate old Evidence/snapshots and inventory observations with this release: saved files are not migrated and omitted facts are not filled with guessed defaults. ([db8128d](https://github.com/morluto/rea/commit/db8128dc0d1c4f731f3d19877fa00d25cf17f657), [0405c9d](https://github.com/morluto/rea/commit/0405c9d361de6d904dfa16cc0b6d8350407f2c9b), [a9588be](https://github.com/morluto/rea/commit/a9588be4ebdd20eeda975cb63ffcdb1cd868b340)).
- **Browser capture results:** Consumers must retain resolved capture limits, event families and omission facts. Set desired budgets through the supported capture options; omitted caller inputs still select defaults, but stored observations must report the resolved values. Admitted content reads queue behind bounded concurrency. ([57a23f0](https://github.com/morluto/rea/commit/57a23f0a2da0fdc3835e203718ded8acea5a34e6)).
- **Android version codes:** `inspect_adb_package.version_code` is a decimal string rather than a JSON number. Read it as a string, or use `BigInt` for numeric comparison. ([#3485](https://github.com/morluto/rea/pull/3485), [morluto/rea#3368](https://github.com/morluto/rea/issues/3368), [7666a48](https://github.com/morluto/rea/commit/7666a482b69dc7cabdbac3bbaf89a43e32300192)). Thanks @coygeek, @kaoru0822-kitauji.
- **Native UI failures:** Failed or cancelled native UI scenarios now return typed errors with the collected report in `partial_observation`. Handle the error path and read that report instead of expecting a successful result containing failed steps. ([d909919](https://github.com/morluto/rea/commit/d9099190ab3a819bd3a9fd62a8714cef398016d5)).
- **Provider status:** `binary_session` candidate availability can be unknown during owner finalization. Preserve that state rather than treating it as unavailable; internal consumers must await the asynchronous session status API. ([150e996](https://github.com/morluto/rea/commit/150e996a86f2bec4982ba87f37bf502a8d5e8214)).
- **Swift symbol locations:** `swift_symbols` entries may have a null `address` when the provider supplies no location. Handle unknown addresses; optional `evidence.reported_address` retains the original provider value. ([8116dc0](https://github.com/morluto/rea/commit/8116dc06512b4609d8db63cebc9f2ff8cb964151)).
- **Linux Hopper admission:** Older builds previously admitted by a fixed allowlist need retained publisher-signed package evidence or an approved update to the current public demo. Update explicit `HOPPER_LAUNCHER_PATH` selections when migrating; the live feed offers only its current release. The official RPM metadata mismatch remains unresolved and is refused. ([#3590](https://github.com/morluto/rea/pull/3590), [morluto/rea#3577](https://github.com/morluto/rea/issues/3577), [70cd4cb](https://github.com/morluto/rea/commit/70cd4cbfb849b61f05d97d2690372a9782831426)). Thanks @gensokyo-dev, @kaoru0822-kitauji, @N0zoM1z0.

Full contribution record: [571 commits and 236 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.6.0/docs/releases/6.6.0.contributions.json).

## [6.5.0](https://github.com/morluto/rea/compare/rea-agents-6.4.0...rea-agents-6.5.0) (2026-10-13)

Provider prerequisites and recorded verification scope are listed in [the testing guide](docs/development/testing.md).

### Highlights

- Analyze selected JavaScript files and recover cross-bundle relationships without expanding the selected source scope.
- Read compact summaries and page retained Evidence across binary, managed, Android, Dart, WASM and network workflows.
- Inspect SQLite snapshots, packet and signal recordings, WebAssembly, Rust dependency metadata and Electron fuses offline.
- Keep completed Evidence and partial observations available when analysis or cleanup fails.

### Changes

- **JavaScript source selection:** analyze exact application paths without expanding imports into the selected scope. Unselected files retain identity and explicit unknown coverage; summary delivery remains separate from source selection. ([#1944](https://github.com/morluto/rea/pull/1944), [issue morluto/rea#1848](https://github.com/morluto/rea/issues/1848)). Thanks @kaoru0822-kitauji, @N0zoM1z0.
- **Code-split recovery:** recover related bundles from multiple selected inputs, retaining per-file provenance and downstream cross-chunk imports. Recorded CLI/MCP coverage is Linux x64 with Wakaru 1.14.0 and source-owned esbuild/webpack fixtures; other hosts, releases and arbitrary application equivalence remain unverified. ([#1686](https://github.com/morluto/rea/pull/1686), [issue morluto/rea#1605](https://github.com/morluto/rea/issues/1605)). Thanks @JingHao-Leon, @pionxzh.
- **Package imports:** resolve exact package import aliases using the selected loader and package ancestry, rather than guessing sibling files. ([#1862](https://github.com/morluto/rea/pull/1862), [issue morluto/rea#1838](https://github.com/morluto/rea/issues/1838)). Thanks @AWUQAQ, @mvanhorn.
- **Retained analysis views:** opt into compact inventory/WASM, managed metadata, Android manifest, Dart AOT, Mach-O and EVM summaries, then page retained Evidence without rerunning analysis. Summary delivery preserves the complete recorded result and its original coverage. ([#2122](https://github.com/morluto/rea/pull/2122), [#2193](https://github.com/morluto/rea/pull/2193), [#2413](https://github.com/morluto/rea/pull/2413), [#2438](https://github.com/morluto/rea/pull/2438), [#2455](https://github.com/morluto/rea/pull/2455), [#2634](https://github.com/morluto/rea/pull/2634), [#2308](https://github.com/morluto/rea/pull/2308), [9a18251](https://github.com/morluto/rea/commit/9a18251426f891e6a24856b715ef8002ab8b9610)). Thanks @kaoru0822-kitauji, @N0zoM1z0.
- **Managed assemblies:** Select declaring types when inspecting members, decode inspected `ldstr` literals with independent coverage, and page retained member summaries. Call and field targets expose `target_declaring_type` and `field_declaring_type`, including supported generic method targets; unresolved metadata remains unknown. ([#1706](https://github.com/morluto/rea/pull/1706), [#2125](https://github.com/morluto/rea/pull/2125), [issue morluto/rea#2121](https://github.com/morluto/rea/issues/2121), [#2162](https://github.com/morluto/rea/pull/2162), [issue morluto/rea#2158](https://github.com/morluto/rea/issues/2158), [#3061](https://github.com/morluto/rea/pull/3061), [issue morluto/rea#3010](https://github.com/morluto/rea/issues/3010), [#2163](https://github.com/morluto/rea/pull/2163), [issue morluto/rea#2160](https://github.com/morluto/rea/issues/2160)). Thanks @kaoru0822-kitauji, @N0zoM1z0, @Nelglor, @skoodster.
- **Packet captures:** inspect saved packets with bounded TShark output, compact capture summaries and retained pages; discover installed protocol/field definitions. Recorded real-engine coverage uses Linux and Wireshark 4.6.6; native Windows/macOS and Bun behavior remain unverified. ([#2318](https://github.com/morluto/rea/pull/2318), [#2340](https://github.com/morluto/rea/pull/2340), [#2496](https://github.com/morluto/rea/pull/2496)). Thanks @3QL, @N0zoM1z0, @Olorinm.
- **Recorded signals:** decode existing recordings and discover installed decoders/options through caller-supplied sigrok-cli 0.7.2. This is Linux-only and requires util-linux `prlimit`; it acquires no hardware samples. ([#2339](https://github.com/morluto/rea/pull/2339), [#2487](https://github.com/morluto/rea/pull/2487)). Thanks @N0zoM1z0, @Olorinm.
- **Web captures:** derive an inferred method/origin/path-template API surface from retained HAR data including observed query-parameter names while retaining unknowns; query values, headers and bodies remain excluded. ([#1891](https://github.com/morluto/rea/pull/1891), [#2982](https://github.com/morluto/rea/pull/2982), [issue morluto/rea#2913](https://github.com/morluto/rea/issues/2913)). Thanks @mvanhorn, @wunianze666-netizen, @zhangguiping-xydt.
- **QUIC captures:** inspect retained aioquic 1.5.0 JSON qlog 0.3 objects and page traces/streams/observations. Other qlog layouts remain unsupported; overlap and loss declarations do not prove retransmission or network loss. ([#2277](https://github.com/morluto/rea/pull/2277)). Thanks @LuisTaffelli, @N0zoM1z0.
- **Fiddler captures:** inspect native SAZ archives with retained HTTP provenance and bounded decoding. Recorded producer coverage is the pinned public encoding corpus; current Fiddler Everywhere variants and Bun-native execution remain unverified. ([#2409](https://github.com/morluto/rea/pull/2409)). Thanks @N0zoM1z0, @zahhak.
- **SQLite snapshots:** inspect an explicitly selected offline database with table/column selection and bounded Evidence. This operation requires Node 24.x >=24.15 or 26+ with `DatabaseSync.limits`; supported Node 22 and earlier 24 runtimes cannot use it. A live database/WAL copy does not establish an atomic snapshot. ([#2271](https://github.com/morluto/rea/pull/2271)). Thanks @N0zoM1z0, @Y0UW1SH.
- **WASM artifacts:** Inspect local modules with bring-your-own WABT 1.0.42 without executing them. Compare imports/exports from two complete core-module inspection Evidence records without requiring an active WABT installation; unsupported signatures and duplicate identities remain unknown, and comparisons do not establish runtime compatibility. Recorded real-tool inspection coverage is macOS arm64. ([#1533](https://github.com/morluto/rea/pull/1533), [issue morluto/rea#884](https://github.com/morluto/rea/issues/884), [#2464](https://github.com/morluto/rea/pull/2464), [issue morluto/rea#2356](https://github.com/morluto/rea/issues/2356)). Thanks @matbrgz, @N0zoM1z0, @thangldw.
- **Go binaries:** inspect embedded build metadata, including file-backed unmapped Mach-O debug segments. ([#1363](https://github.com/morluto/rea/pull/1363), [7fb097d](https://github.com/morluto/rea/commit/7fb097d72c9931dd5dfae481ad2b9d3bb6029f15)). Thanks @Y0UW1SH.
- **Flutter APKs:** identify snapshot/engine builds and inspect AOT structure without an external engine. Recorded real APK coverage uses the documented Flutter Gallery fixture; macOS/Windows and complete pool semantics remain unverified, and pool coverage stays partial. ([#1582](https://github.com/morluto/rea/pull/1582)). Thanks @3QL.
- **HarmonyOS packages:** inventory HAP/HSP/App Pack structures without executing code. The recorded real workflow covers one pinned HAP through repository-built CLI/MCP; installed-package and real HSP/App Pack coverage remain unverified. ([#1447](https://github.com/morluto/rea/pull/1447)). Thanks @BaaRai.
- **Ghidra raw inputs and references:** compatible Linux/macOS Ghidra profiles accept caller-selected raw architecture/entry information and expose typed incoming references at exact addresses. Windows Ghidra P0 admits the raw NMOS 6502 profile described below; other raw targets and the incoming-reference facet remain outside Windows P0. ([#1868](https://github.com/morluto/rea/pull/1868), [issue morluto/rea#1836](https://github.com/morluto/rea/issues/1836), [#1715](https://github.com/morluto/rea/pull/1715), [issue morluto/rea#1245](https://github.com/morluto/rea/issues/1245)). Thanks @bugstan, @casesolved-co-uk, @mvanhorn, @N0zoM1z0.
- **Ghidra MIPS:** Add bounded MIPS32r2/o32 relocatable objects, soft-float integer-register storage, admitted MIPS16 shared ELF, and a narrowly admitted recordless legacy MIPS32 executable profile. The latter pins an endian-matched 32-bit language and records inferred o32 as an analysis assumption. Admission follows each documented ABI/flag/relocation boundary. ([#1949](https://github.com/morluto/rea/pull/1949), [issue morluto/rea#1937](https://github.com/morluto/rea/issues/1937), [#1950](https://github.com/morluto/rea/pull/1950), [issue morluto/rea#1938](https://github.com/morluto/rea/issues/1938), [#1991](https://github.com/morluto/rea/pull/1991), [issue morluto/rea#1851](https://github.com/morluto/rea/issues/1851), [#1898](https://github.com/morluto/rea/pull/1898), [issue morluto/rea#1620](https://github.com/morluto/rea/issues/1620)). Thanks @AurelioB, @BaaRai, @bqw371, @kaoru0822-kitauji, @N0zoM1z0.
- **Ghidra RISC-V:** admit little-endian RV32/RV64 `ET_EXEC` ELF declaring the supported double-float ABI. Relocatable/shared, big-endian and other ABI profiles remain refused; see [the profile and recorded lane](docs/providers/ghidra-riscv.md). ([#2151](https://github.com/morluto/rea/pull/2151)). Thanks @NIU-123370.
- **PSP static ELF profile:** the Ghidra profile is Linux x64, bounded little-endian ELF32 `ET_EXEC` with the documented PSP/ABI declarations and a compatible caller-installed Allegrex extension. PRX, shared/relocatable images, PBP/ISO/CSO and runtime emulation are outside scope. Historical extension experiments are separate from public-provider verification; real public Ghidra PSP coverage remains unverified. ([#1599](https://github.com/morluto/rea/pull/1599)). Thanks @jaelliot.
- **Ghidra analysis settings:** apply validated analyzer overrides before analysis while retaining the selected analysis profile. ([#1913](https://github.com/morluto/rea/pull/1913)). Thanks @akushonkamen, @kaoru0822-kitauji, @N0zoM1z0.
- **Attached native IDA MCP:** add an optional native bridge alongside existing legacy/headless profiles. Recorded native runs use Linux IDA Free 9.4 with a navigation correction and Windows IDA Pro 9.3 with a loopback-listener change; stock native switching, native macOS and Windows IDA Free remain unverified. Attached databases remain read-only and are never saved or closed. ([#1544](https://github.com/morluto/rea/pull/1544)). Thanks @imissapixel, @N0zoM1z0.
- **Frida instrumentation:** add explicit local/remote target selection, caller-supplied scripts and retained messages, with script-read/input diagnostics and bounded message eviction. Recorded real coverage is the Linux local Node marker workflow; macOS, Windows and remote devices/servers remain unverified. Instrumentation executes foreign code and is destructive, not read-only. ([#1359](https://github.com/morluto/rea/pull/1359), [#2211](https://github.com/morluto/rea/pull/2211), [issue morluto/rea#2209](https://github.com/morluto/rea/issues/2209), [#2217](https://github.com/morluto/rea/pull/2217), [issue morluto/rea#2213](https://github.com/morluto/rea/issues/2213), [#2628](https://github.com/morluto/rea/pull/2628)). Thanks @dandgabr, @kaoru0822-kitauji, @N0zoM1z0.
- **Client setup:** register Qoder, Trae, ZCode, DeepSeek Harness, Kimi Code, Factory Droid and WorkBuddy through the existing scoped setup flow. DeepSeek is included from 6.5.0; the historical npm 6.4 check did not cover it. Live Trae and DeepSeek API integration remain unverified. ([#1564](https://github.com/morluto/rea/pull/1564), [#1572](https://github.com/morluto/rea/pull/1572), [#1573](https://github.com/morluto/rea/pull/1573), [#1929](https://github.com/morluto/rea/pull/1929), [issue morluto/rea#1839](https://github.com/morluto/rea/issues/1839), [#2744](https://github.com/morluto/rea/pull/2744), [#2309](https://github.com/morluto/rea/pull/2309), [#3041](https://github.com/morluto/rea/pull/3041), [issue morluto/rea#3040](https://github.com/morluto/rea/issues/3040)). Thanks @0xRafie, @BaaRai, @cainiao1992, @IvenKooLab, @whoishaha, @ysntony.
- **Website:** Add maintained language editions, persistent/system-aware themes, keyboard styling and nested Evidence indentation, plus the reverse-engineering models essay. A simpler home page and beginner journey connect platform prerequisites, client/provider setup and a supplied first investigation. ([#1779](https://github.com/morluto/rea/pull/1779), [issue morluto/rea#1022](https://github.com/morluto/rea/issues/1022), [#1699](https://github.com/morluto/rea/pull/1699), [#1714](https://github.com/morluto/rea/pull/1714), [#1894](https://github.com/morluto/rea/pull/1894), [#2250](https://github.com/morluto/rea/pull/2250), [#2432](https://github.com/morluto/rea/pull/2432), [#2732](https://github.com/morluto/rea/pull/2732), [#3274](https://github.com/morluto/rea/pull/3274)). Thanks @CassieFox23, @kaoru0822-kitauji, @N0zoM1z0.

- **Rust dependency metadata:** Inspect embedded cargo-auditable package/dependency records in ELF, PE and thin Mach-O without executing the file. Missing metadata and inferred compiler hashes retain explicit limitations; universal Mach-O requires a selected thin slice. ([#2456](https://github.com/morluto/rea/pull/2456)). Thanks @mvanhorn.
- **Electron fuses:** Read packaged fuse bytes and per-slice runtime implications without launching or modifying the app. Missing, truncated and unknown wires remain explicit; fuse observations do not prove other Inspector-enablement paths. ([#2399](https://github.com/morluto/rea/pull/2399)). Thanks @kaoru0822-kitauji, @mvanhorn, @N0zoM1z0.
- **Ghidra PowerPC:** Admit bounded ELF32 big-endian `ET_EXEC` PowerPC with an explicit language profile on supported Linux/macOS hosts. PPC64, DOL and other variants remain outside this lane; see [the profile and verification prerequisites](docs/ghidra-ppc.md). ([#1747](https://github.com/morluto/rea/pull/1747)). Thanks @arielfikru.

- **Reference-source summaries:** Use CLI `import-reference-source --detail summary` for compact manifest, count, state and path-outline output. The complete graph remains available and is still the default; hidden outline entries retain separate coverage counts. ([#2768](https://github.com/morluto/rea/pull/2768), [issue morluto/rea#2442](https://github.com/morluto/rea/issues/2442)). Thanks @matbrgz, @To3akaRin.

- **Recorded AArch64 crashes:** Decode 34 ABI register values per thread from supported Linux ELF64 little-endian core notes using the documented caller-provided Python dependencies. These are recorded facts, not proof of current process or library identity. ([#2505](https://github.com/morluto/rea/pull/2505), [issue morluto/rea#2353](https://github.com/morluto/rea/issues/2353)). Thanks @matbrgz, @NIU-123370.

- **Ghidra byte search:** Search initialized analyzed memory using wildcards, bit masks, address bounds and paged results. Unloaded, overlay and uninitialized blocks retain skipped coverage; this is not a raw-file search. ([#2341](https://github.com/morluto/rea/pull/2341)). Thanks @mvanhorn.

- **Raw NMOS 6502 images:** Analyze explicitly selected headerless images with Ghidra, including Windows P0, using a caller-selected entry and source mapping within the 16-bit address space. Cartridge parsing, reset-vector inference and 65C02/65816 are outside this profile. ([#2079](https://github.com/morluto/rea/pull/2079)). Thanks @Zhong-fan.

- **Swift String observations:** Ghidra function dossiers derive supported AArch64 Swift String literals from constant-register pairs at recognized use sites, retaining instruction/register provenance and explicit omissions. This is a bounded derivation, not a complete string inventory. ([#2049](https://github.com/morluto/rea/pull/2049), [issue morluto/rea#2030](https://github.com/morluto/rea/issues/2030)). Thanks @thefolahan.

- **Headless IDA procedure lookup:** Resolve addresses to canonical containing-procedure entries and identify the session’s admitted program document in the modern headless profile. Incomplete surveys remain errors; attached profiles do not advertise this containment capability. ([#2374](https://github.com/morluto/rea/pull/2374), [issue morluto/rea#2335](https://github.com/morluto/rea/issues/2335)). Thanks @nikolay-dementiev.

- **Passive browser attachment:** Six existing passive browser tools accept an explicit-port loopback browser WebSocket endpoint when HTTP target discovery is unavailable. Existing consent and target/origin checks remain required; this does not launch a browser or enable runtime instrumentation. ([#2346](https://github.com/morluto/rea/pull/2346)). Thanks @all-black-493.

- **Android DEX references:** Retain exact method descriptors and individual direct-invoke observations with source method, DEX entry, opcode and code-unit offset. These are static references; unavailable instruction facts remain separate from method-level usage totals. ([#2439](https://github.com/morluto/rea/pull/2439)). Thanks @LcokHcak.

- **Offline EVM metadata:** Retain bounded, lossless facts from plausible terminal Solidity CBOR root-map candidates. Candidates do not prove Solidity origin or source/compiler identity, and linked metadata is not fetched. ([#2790](https://github.com/morluto/rea/pull/2790)). Thanks @matbrgz.

### Fixes

- **JavaScript loader and export identity:** Respect import/require conditions and unavailable package metadata, keep export links separate from writes, and resolve default identifier exports to the value captured at the export statement. ([7e5cffa](https://github.com/morluto/rea/commit/7e5cffa2ae9dfc9afaeca0715110d4dd41c0dcdd), [322506d](https://github.com/morluto/rea/commit/322506d0c0d39d3cd1e2e1c285c2cc23cfa73ee7), [81f7638](https://github.com/morluto/rea/commit/81f763820319a762f003cf95651ed14ce9326a4c), [dae1e55](https://github.com/morluto/rea/commit/dae1e55381f0d6cfee7f2082d5d27b938e55704c)). Thanks @paoValle, @VarunGore36, @xu91102.
- **JavaScript traces:** Retain nested bridge calls and surviving early-return predicates. Honor node-ID match options, match route seeds against source values, and keep ambiguous runtime candidates unknown. ([0351328](https://github.com/morluto/rea/commit/0351328e54ce70ea3f2814482e76b132774aff48), [5031099](https://github.com/morluto/rea/commit/503109995f9dcf8a955585d39a344fc846d2f59e), [44c9d29](https://github.com/morluto/rea/commit/44c9d2924d5b95d7a86595e8d7b7cf4fd4f0f6ac), [5e79d46](https://github.com/morluto/rea/commit/5e79d468e5864204cbe79a7ca2898541cee5e012)). Thanks @jpdefo.
- **Browser comparison coverage:** Compare only known redirect response fields and retain network-selection recovery guidance alongside independent event changes. Missing response facts do not prove equality or a change. ([2b60e09](https://github.com/morluto/rea/commit/2b60e097f281f7708c69f1f7ba9263694547bcc0)).
- **Evidence comparison and ledger input:** Report display-only bundle differences as unchanged while retaining digests, and classify noncanonical bundle records as invalid caller input. ([030c477](https://github.com/morluto/rea/commit/030c47732833c9cedcc31db1309eb3a1ca2c62e8), [3a34ad3](https://github.com/morluto/rea/commit/3a34ad37bdb7b8debba0f6515ba85b80141f2716)).
- **Capture and admission cleanup:** Keep deleted-file observations and original bytes when a parent becomes a file, preserve unrelated I/O failures during cancellation, and require explicit pre-launch proof before releasing an unknown LLDB target owner. LLDB failure controls used simulated boundaries. ([e67c364](https://github.com/morluto/rea/commit/e67c3642c8920a2a9c0e231ee2f16f50b245df31), [2daeff4](https://github.com/morluto/rea/commit/2daeff4b243e1cd137c591ca394e18a1c05c8bbc), [45b6a7f](https://github.com/morluto/rea/commit/45b6a7fe8f51a89951aaa823ffa627f6f5453a33)). Thanks @SII-YDD, @xu91102.
- **Client configuration:** Validate MCP output-schema profiles before setup writes, ignore untrusted Gemini workspace settings before parsing them, and identify installed skills independently of marker-only client roots. ([0930e94](https://github.com/morluto/rea/commit/0930e94e077ab7fb4d695f62785919a8a25c2e21), [aade9bb](https://github.com/morluto/rea/commit/aade9bbcb79aa8504ab6921b25f8ab082aba78e7), [ba33c70](https://github.com/morluto/rea/commit/ba33c706d26b63e43308be50c0249c72cff62cc6)). Thanks @CmsChase, @paoValle, @sx4im.
- **Host tool discovery:** Share macOS Hopper launcher discovery across setup and runtime, preserve explicit paths, and report validated ADB and Apktool availability. ([7582f0d](https://github.com/morluto/rea/commit/7582f0dff29ae0e80c97b885ddd386ac61a92570), [e5deb83](https://github.com/morluto/rea/commit/e5deb832cb09bb524877d0df40f49d5b5bb7dea4)). Thanks @Chessing234, @kaoru0822-kitauji, @viniciusdsandrade.
- **SAZ encoding validation:** Reject invalid XML bytes, unsupported encodings and declarations that contradict the archive bytes, including records outside the selected request. ([1250aae](https://github.com/morluto/rea/commit/1250aaedd8b4d1e471d8a382f76418bde65c05d2)).
- **Managed member matching:** Keep malformed TypeDef list ownership unknown, distinguish constants during structural method matching, and accept legacy small exception-section sizes. ([3f6b575](https://github.com/morluto/rea/commit/3f6b5755b3e699bd9373641acffe0f2c5d2ab094), [ee5cfbe](https://github.com/morluto/rea/commit/ee5cfbe05cd309a88003c711721e67a3bee36554)).
- **Bounded diagnostics:** Bound SDK validation messages and terminal normalization before allocation while retaining diagnostics and explicit unknown final output sizes. ([7fb0a0c](https://github.com/morluto/rea/commit/7fb0a0cc577f7c9033a2674d877d8242b5864556), [1d826f3](https://github.com/morluto/rea/commit/1d826f304f032acfe69dad3ff824b300aacaeb43)). Thanks @CRYPTONIKAV.

- **Windows artifact classification:** identify `.exe`, `.com`, `.bat` and `.cmd` artifacts as launchable host executables. ([#1823](https://github.com/morluto/rea/pull/1823), [#1824](https://github.com/morluto/rea/pull/1824), [issue morluto/rea#1819](https://github.com/morluto/rea/issues/1819)). Thanks @dollarsmoney, @JasonBuildAI, @kaoru0822-kitauji.

- **CLI/MCP delivery:** defer command-specific startup work, bundle runtime entries, retain field/input correction details across output formats and preserve shared optional-provider lifetime. MCP selectors, paging continuation and retained partial-error references remain explicit; session liveness/provider-attribution corrections retain their controlled-provider verification limits. ([#1691](https://github.com/morluto/rea/pull/1691), [issue morluto/rea#1685](https://github.com/morluto/rea/issues/1685), [#1705](https://github.com/morluto/rea/pull/1705), [issue morluto/rea#1695](https://github.com/morluto/rea/issues/1695), [#1755](https://github.com/morluto/rea/pull/1755), [issue morluto/rea#1746](https://github.com/morluto/rea/issues/1746), [#1773](https://github.com/morluto/rea/pull/1773), [issue morluto/rea#1771](https://github.com/morluto/rea/issues/1771), [#1780](https://github.com/morluto/rea/pull/1780), [#1814](https://github.com/morluto/rea/pull/1814), [#1910](https://github.com/morluto/rea/pull/1910), [issue morluto/rea#1849](https://github.com/morluto/rea/issues/1849), [#1996](https://github.com/morluto/rea/pull/1996), [#2140](https://github.com/morluto/rea/pull/2140), [issue morluto/rea#2135](https://github.com/morluto/rea/issues/2135), [#2205](https://github.com/morluto/rea/pull/2205), [issue morluto/rea#2195](https://github.com/morluto/rea/issues/2195), [#2230](https://github.com/morluto/rea/pull/2230), [issue morluto/rea#2180](https://github.com/morluto/rea/issues/2180), [#2294](https://github.com/morluto/rea/pull/2294), [#2482](https://github.com/morluto/rea/pull/2482), [a82d14e](https://github.com/morluto/rea/commit/a82d14e4db4dca989ffa2e7dbe78fd43551da256), [a4dd4e8](https://github.com/morluto/rea/commit/a4dd4e8e8700ce350e1a0c612ebd61b91ca5e585), [48c352b](https://github.com/morluto/rea/commit/48c352b6bfa34c820a530272cd36600158c37b1e), [07b36c1](https://github.com/morluto/rea/commit/07b36c148946f46b99a4ce04e55726e97d0ee03a), [570c40c](https://github.com/morluto/rea/commit/570c40cde55d31e455ef9bc484b7b908658ded58), [8fc2043](https://github.com/morluto/rea/commit/8fc2043eb8bcedbf34dce064f977e455438635d6), [7fc0b5e](https://github.com/morluto/rea/commit/7fc0b5ec9c2532bbf789d7783b7a0cab6fc054d8)). Thanks @369Apps, @chqcjq, @cold-atom, @coygeek, @JackOdegard, @kaoru0822-kitauji, @N0zoM1z0, @sx4im.
- **Evidence import/replay:** import bundles across session transitions while authenticating selected target and file identities, preserve literal keys, metadata/mutation intent and relationship coverage, and honor cancellation before session mutation. Reuse authenticated snapshots and comparisons within their owned lifetime; reject malformed/non-object snapshots and unsupported metadata without disguising uncertainty. ([#1694](https://github.com/morluto/rea/pull/1694), [#1716](https://github.com/morluto/rea/pull/1716), [issue morluto/rea#1680](https://github.com/morluto/rea/issues/1680), [#1721](https://github.com/morluto/rea/pull/1721), [issue morluto/rea#1718](https://github.com/morluto/rea/issues/1718), [#1733](https://github.com/morluto/rea/pull/1733), [issue morluto/rea#1723](https://github.com/morluto/rea/issues/1723), [issue morluto/rea#1724](https://github.com/morluto/rea/issues/1724), [#1776](https://github.com/morluto/rea/pull/1776), [#1873](https://github.com/morluto/rea/pull/1873), [#2001](https://github.com/morluto/rea/pull/2001), [#2013](https://github.com/morluto/rea/pull/2013), [issue morluto/rea#2009](https://github.com/morluto/rea/issues/2009), [#2083](https://github.com/morluto/rea/pull/2083), [#2303](https://github.com/morluto/rea/pull/2303), [#2685](https://github.com/morluto/rea/pull/2685), [issue morluto/rea#2675](https://github.com/morluto/rea/issues/2675), [c002b89](https://github.com/morluto/rea/commit/c002b89e2d8130a3c07e25e5fd604876be18c703), [9c85114](https://github.com/morluto/rea/commit/9c8511409c0706f9979c2b68dd56aaaf9f21e191), [aada0ca](https://github.com/morluto/rea/commit/aada0ca8126bf14c60750a4ccd4a79667770a1e4), [4a4d36f](https://github.com/morluto/rea/commit/4a4d36f881861bbab3c734b0dd459f805766caec), [1c64fe3](https://github.com/morluto/rea/commit/1c64fe3eff48679c6880f42d2f0a4af46686ade7), [6fb3a34](https://github.com/morluto/rea/commit/6fb3a345fe952b8e8f59221aec993acc37ccbf31), [3bcc68c](https://github.com/morluto/rea/commit/3bcc68c037e9415c78093cb286069c1fcca6a2f8), [6bae774](https://github.com/morluto/rea/commit/6bae774328724403255590aa2ddad4d7a2aa727f), [e997085](https://github.com/morluto/rea/commit/e9970855ba16ba711816ac30212c5ca17ae085cd), [d1dcebc](https://github.com/morluto/rea/commit/d1dcebce2c0820469ed63e33497a14258971b710), [b123b2e](https://github.com/morluto/rea/commit/b123b2e51cc7d6d2157525664be2df88fb1ba3bd), [049132a](https://github.com/morluto/rea/commit/049132ab43fa962d31774f2b258c15a71217148b), [042dcaa](https://github.com/morluto/rea/commit/042dcaa1ee66f1b8668f08b193f38ab01bceaacb), [acf75e6](https://github.com/morluto/rea/commit/acf75e6700ace28bb1db25e54e56673ac15e0ed3), [1f7f808](https://github.com/morluto/rea/commit/1f7f808c4f3bb5eca6b13bcc71d5cceb2ace6614), [26bffb9](https://github.com/morluto/rea/commit/26bffb94bf80355c35e22a98a8fc629c6210307e)). Thanks @coygeek, @DeryFerd, @jiangjiang248, @kaoru0822-kitauji, @khanukov, @N0zoM1z0, @NIU-123370, @rohitg00, @sx4im.
- **Ghidra setup and analysis:** preserve launcher/JVM diagnostics, Java-property and extension identity, stale-client recovery, UTF-8 bridge output and pending-startup progress. File-offset decompilation is Ghidra-specific; recorded coverage is Linux x64 with Ghidra 12.1.4. Startup/progress/compiler failure paths that use simulations remain unverified with a real engine. ([#1698](https://github.com/morluto/rea/pull/1698), [#1877](https://github.com/morluto/rea/pull/1877), [#1931](https://github.com/morluto/rea/pull/1931), [#2011](https://github.com/morluto/rea/pull/2011), [issue morluto/rea#1992](https://github.com/morluto/rea/issues/1992), [#2014](https://github.com/morluto/rea/pull/2014), [#2101](https://github.com/morluto/rea/pull/2101), [issue morluto/rea#2078](https://github.com/morluto/rea/issues/2078), [#2206](https://github.com/morluto/rea/pull/2206), [issue morluto/rea#2204](https://github.com/morluto/rea/issues/2204), [2187e16](https://github.com/morluto/rea/commit/2187e16f149a7a7b512a4cb45d5f468cc04091fe), [b953f96](https://github.com/morluto/rea/commit/b953f96c0aae27e1876c317a8f7db1d6f292b8ff)). Thanks @EDMND-SRC, @Ha1baraA11, @kaoru0822-kitauji, @lovecontroing, @lyly-bonbon, @N0zoM1z0, @nosmile99, @Petru101, @sx4im, @Zhong-fan.
- **Process and cleanup ownership:** retain private runtime/file owners and detailed incomplete-cleanup observations, bound trace cycles/order state, preserve caller paths, and use monotonic time for budgets while retaining wall dates. Windows affinity/admission ([#2202](https://github.com/morluto/rea/pull/2202), [issue morluto/rea#2181](https://github.com/morluto/rea/issues/2181)) and Bun memory-enforcement paths retain their recorded native-versus-controlled-fixture limits; these fixes are not a general process-ownership guarantee. ([#1700](https://github.com/morluto/rea/pull/1700), [issue morluto/rea#1697](https://github.com/morluto/rea/issues/1697), [#1730](https://github.com/morluto/rea/pull/1730), [#1756](https://github.com/morluto/rea/pull/1756), [issue morluto/rea#1753](https://github.com/morluto/rea/issues/1753), [#1760](https://github.com/morluto/rea/pull/1760), [issue morluto/rea#1757](https://github.com/morluto/rea/issues/1757), [#1826](https://github.com/morluto/rea/pull/1826), [#1907](https://github.com/morluto/rea/pull/1907), [issue morluto/rea#1856](https://github.com/morluto/rea/issues/1856), [#1999](https://github.com/morluto/rea/pull/1999), [issue morluto/rea#1993](https://github.com/morluto/rea/issues/1993), [#2232](https://github.com/morluto/rea/pull/2232), [issue morluto/rea#2170](https://github.com/morluto/rea/issues/2170), [#2252](https://github.com/morluto/rea/pull/2252), [issue morluto/rea#2218](https://github.com/morluto/rea/issues/2218), [#2467](https://github.com/morluto/rea/pull/2467), [issue morluto/rea#2257](https://github.com/morluto/rea/issues/2257), [#2468](https://github.com/morluto/rea/pull/2468), [#2488](https://github.com/morluto/rea/pull/2488), [09b6828](https://github.com/morluto/rea/commit/09b68285166bef2b7633402c8adf7eb25823b47e), [7285e15](https://github.com/morluto/rea/commit/7285e15839a4fecf9940683699b781a60ccc4775), [b5ededd](https://github.com/morluto/rea/commit/b5ededd0f9c28d0f696a205103066928117368ee), [d8c76b6](https://github.com/morluto/rea/commit/d8c76b629639bda4405afa9ae2f7676b694f2f10), [98d8470](https://github.com/morluto/rea/commit/98d8470d36cfbf7cd25820a4ed430aebae20c0c5), [c22111e](https://github.com/morluto/rea/commit/c22111eca2c4bc84a084f12711f405b3e7422a40), [cecc6ec](https://github.com/morluto/rea/commit/cecc6ecbffe84689a173d1634f342e046b0c8ceb), [10935b7](https://github.com/morluto/rea/commit/10935b7b1136accab2a43b308ab380749da0f7ae), [63e796d](https://github.com/morluto/rea/commit/63e796d50ea323ae8dcfef80f86c8154bb106790), [d9e9fb2](https://github.com/morluto/rea/commit/d9e9fb2273543caab4eb21d896c33d462ada6971), [9049dba](https://github.com/morluto/rea/commit/9049dbaf0c3df32357419f9899965df2b611f493), [ed881c6](https://github.com/morluto/rea/commit/ed881c6d2ef6a8adba0c2a241ebc9ab4603b7868)). Thanks @Ashen00001, @charan-rathore, @coygeek, @EDMND-SRC, @JasonBuildAI, @jimpablo, @kaoru0822-kitauji, @N0zoM1z0, @NIU-123370, @Rinkia, @rudycelekli, @sx4im, @xeropresence, @XiaoBinGan, @xthunder0, @hzh666kevin-hue.
- **Native image identity:** preserve universal Mach-O containers and selected slice/subtype identity, chained fixup locations and library ordinals, exact signing text, PE resource capacity and ELF/header framing. Mach-O summary selection and independent slice commands avoid unnecessary delivery/work. Controlled routing/parser fixtures do not establish every installed-provider path. ([#1703](https://github.com/morluto/rea/pull/1703), [issue morluto/rea#1702](https://github.com/morluto/rea/issues/1702), [#1708](https://github.com/morluto/rea/pull/1708), [#1709](https://github.com/morluto/rea/pull/1709), [#1713](https://github.com/morluto/rea/pull/1713), [#1772](https://github.com/morluto/rea/pull/1772), [issue morluto/rea#1765](https://github.com/morluto/rea/issues/1765), [#1784](https://github.com/morluto/rea/pull/1784), [issue morluto/rea#1775](https://github.com/morluto/rea/issues/1775), [#1982](https://github.com/morluto/rea/pull/1982), [#1995](https://github.com/morluto/rea/pull/1995), [issue morluto/rea#1990](https://github.com/morluto/rea/issues/1990), [#2040](https://github.com/morluto/rea/pull/2040), [#2107](https://github.com/morluto/rea/pull/2107), [#2161](https://github.com/morluto/rea/pull/2161), [issue morluto/rea#2105](https://github.com/morluto/rea/issues/2105), [#2248](https://github.com/morluto/rea/pull/2248), [issue morluto/rea#2176](https://github.com/morluto/rea/issues/2176), [#2281](https://github.com/morluto/rea/pull/2281), [issue morluto/rea#2274](https://github.com/morluto/rea/issues/2274), [#2292](https://github.com/morluto/rea/pull/2292), [#2466](https://github.com/morluto/rea/pull/2466), [#2506](https://github.com/morluto/rea/pull/2506), [#2733](https://github.com/morluto/rea/pull/2733), [issue morluto/rea#2661](https://github.com/morluto/rea/issues/2661), [f598bab](https://github.com/morluto/rea/commit/f598bab488e38c378d69346fa3c106f9e18529ed), [108b5f9](https://github.com/morluto/rea/commit/108b5f94254281639badd25b1f448cca35dc89a2), [f1924cf](https://github.com/morluto/rea/commit/f1924cf9c1910d5d29d11e7bf634b51af8d738cf), [8bd5ba2](https://github.com/morluto/rea/commit/8bd5ba2d234cbd9a5bb9dd5daeaa191c3a1cad24), [b38429c](https://github.com/morluto/rea/commit/b38429cb6a0de8f4bb5ae01633e24abe2d7cde46), [8d4d631](https://github.com/morluto/rea/commit/8d4d631606c701aac150cf009d3b80ae4a7ae7d5), [ac57c88](https://github.com/morluto/rea/commit/ac57c88efe64c3125850b54d3d833227e6b8ec51), [dc038d1](https://github.com/morluto/rea/commit/dc038d16bba9046afd28970de9c47f6259a43524), [34a4bb6](https://github.com/morluto/rea/commit/34a4bb6508006fa113463ef20ed799a2994e9ee8), [ebc22d9](https://github.com/morluto/rea/commit/ebc22d99d62225505c0a84f6e39823ba4ef2f829), [c02fb0e](https://github.com/morluto/rea/commit/c02fb0ea8055f98def2b12ad557aed0faefd3639)). Thanks @1NormalGuy, @Aliciawque, @baron, @coygeek, @dhl84, @hemanthrayuduu, @JasonBuildAI, @kaoru0822-kitauji, @N0zoM1z0, @thangldw, @viniciusdsandrade, @XiaoBinGan, @Zburgers.
- **Archive and artifact provenance:** keep physical ZIP occurrence identity, exact signatures/names and partial inventory coverage; bound decompression and reject malformed keys/integers. Directory/ASAR/DMG reads retain ownership through cleanup and publication cancellation. Duplicate ZIP names remain explicitly ambiguous where the public projection cannot represent them; synthetic archive/cleanup cases do not prove every real Unblob or DMG failure path. ([#1726](https://github.com/morluto/rea/pull/1726), [issue morluto/rea#1725](https://github.com/morluto/rea/issues/1725), [#1854](https://github.com/morluto/rea/pull/1854), [issue morluto/rea#1844](https://github.com/morluto/rea/issues/1844), [#1865](https://github.com/morluto/rea/pull/1865), [issue morluto/rea#1860](https://github.com/morluto/rea/issues/1860), [#2069](https://github.com/morluto/rea/pull/2069), [#2106](https://github.com/morluto/rea/pull/2106), [#2144](https://github.com/morluto/rea/pull/2144), [#2365](https://github.com/morluto/rea/pull/2365), [#2493](https://github.com/morluto/rea/pull/2493), [918713a](https://github.com/morluto/rea/commit/918713af376e307ecf24d75e6a0dd9d1b544545b), [eb97da3](https://github.com/morluto/rea/commit/eb97da33881e3d1472d97a7d788ee35944fb6b07), [2260887](https://github.com/morluto/rea/commit/2260887f2092be6a3d9c79509e4ae4a3e52fce7f), [74d7da6](https://github.com/morluto/rea/commit/74d7da6ced0f869936ee0316b00616931b088066), [ed485a3](https://github.com/morluto/rea/commit/ed485a3dc8cc3a4baf8cabe01acb7aa0490b73b3), [921bb95](https://github.com/morluto/rea/commit/921bb9575505065f6cfd57b14d97d80d0f238546), [d8ceb3f](https://github.com/morluto/rea/commit/d8ceb3f276a65c181b146f68c0729ff4b6f9fa61), [9435c7a](https://github.com/morluto/rea/commit/9435c7aae279ba184937c0dfeb713fd574ba3f29), [bb54082](https://github.com/morluto/rea/commit/bb540826d65316c164d2de8ba4ef10f81a8ad073), [a73a55f](https://github.com/morluto/rea/commit/a73a55f53cc2b2e5b7618effe6ecb5cee6e0cee2), [3c57e1a](https://github.com/morluto/rea/commit/3c57e1a8b21b379fca55032d177078e1d8426e64), [ec0b081](https://github.com/morluto/rea/commit/ec0b081371f118e6e5e042fbef3479359c672ddb), [e7882b3](https://github.com/morluto/rea/commit/e7882b34f4ac4a26f903c5f49264acc2c19bb562), [b955b82](https://github.com/morluto/rea/commit/b955b825fc002a4bb408f2910b78768c566c2cd1)). Thanks @1052326311, @1NormalGuy, @baron, @Bortlesboat, @Chaoqi31, @DeryFerd, @kaoru0822-kitauji, @N0zoM1z0, @XiaoBinGan.
- **Setup/uninstall recovery:** preserve unrelated YAML text, caller-selected roots, symlinked data and existing recovery snapshots; explain malformed configuration shapes and retain failed rollback/cleanup owners. Show terminal dry-run plans and each selected skill location. Bunx registration and fault-injected recovery cases remain simulated rather than live-client verification. ([#1731](https://github.com/morluto/rea/pull/1731), [#1754](https://github.com/morluto/rea/pull/1754), [#1821](https://github.com/morluto/rea/pull/1821), [issue morluto/rea#1816](https://github.com/morluto/rea/issues/1816), [#1983](https://github.com/morluto/rea/pull/1983), [#2118](https://github.com/morluto/rea/pull/2118), [issue morluto/rea#2111](https://github.com/morluto/rea/issues/2111), [#2154](https://github.com/morluto/rea/pull/2154), [issue morluto/rea#2152](https://github.com/morluto/rea/issues/2152), [#2157](https://github.com/morluto/rea/pull/2157), [#2182](https://github.com/morluto/rea/pull/2182), [issue morluto/rea#2159](https://github.com/morluto/rea/issues/2159), [#2481](https://github.com/morluto/rea/pull/2481), [bb50813](https://github.com/morluto/rea/commit/bb508134efbba392a404b651d6ec05be8b7eac1e), [c240768](https://github.com/morluto/rea/commit/c2407689cb04df082e8db0b6afa8f8d022f6bcd1), [dcfc5d4](https://github.com/morluto/rea/commit/dcfc5d403ac997c2b08bee4753e57a1a4a8a8538), [21eff3b](https://github.com/morluto/rea/commit/21eff3bae10f58711a35ad44f86e9f96f9bb4790), [94153f1](https://github.com/morluto/rea/commit/94153f1c757e07a6d092e00903aa8b125d4a0afa), [2397137](https://github.com/morluto/rea/commit/23971376158e7815edcbe6c04a8df7c9504650dc), [c339f9e](https://github.com/morluto/rea/commit/c339f9ebe7bd1f30608d6ccb7175da523dd3c485), [f6775a3](https://github.com/morluto/rea/commit/f6775a36694a6a9c620f4248638e8056a6cbcb66)). Thanks @BeqaKs, @Jax367, @kaoru0822-kitauji, @NIU-123370, @shoyann, @viniciusdsandrade, @xeropresence, @zaydiscold.
- **Bun updates:** locate global installations before changing directories and reuse parsed client activation during maintenance. The update flow is covered with package-manager/filesystem simulations; a real Bun global installation update remains unverified. ([#1735](https://github.com/morluto/rea/pull/1735), [e90acae](https://github.com/morluto/rea/commit/e90acaea674f5f7f9f17ea472104afdc1422ada6), [b045df1](https://github.com/morluto/rea/commit/b045df100e1489e08a36d6ff04cea7feecf1332c)). Thanks @xeropresence.
- **JavaScript relationships:** preserve loader-specific package/TypeScript/CommonJS boundaries, exact file-URL and source-map identity, Electron intrinsic receivers/IPC guards and chunk metadata. Index repeated lookups and retain completed facts through resource limits and cancellation. Real Electron integration, Bun worker integration and failure-path cleanup remain unverified where the recorded lanes use fixtures. ([#1740](https://github.com/morluto/rea/pull/1740), [#1759](https://github.com/morluto/rea/pull/1759), [issue morluto/rea#1748](https://github.com/morluto/rea/issues/1748), [#1762](https://github.com/morluto/rea/pull/1762), [issue morluto/rea#1761](https://github.com/morluto/rea/issues/1761), [#1767](https://github.com/morluto/rea/pull/1767), [#1788](https://github.com/morluto/rea/pull/1788), [issue morluto/rea#1781](https://github.com/morluto/rea/issues/1781), [issue morluto/rea#1782](https://github.com/morluto/rea/issues/1782), [#1789](https://github.com/morluto/rea/pull/1789), [#1799](https://github.com/morluto/rea/pull/1799), [issue morluto/rea#1793](https://github.com/morluto/rea/issues/1793), [#1827](https://github.com/morluto/rea/pull/1827), [issue morluto/rea#1802](https://github.com/morluto/rea/issues/1802), [#1833](https://github.com/morluto/rea/pull/1833), [issue morluto/rea#1831](https://github.com/morluto/rea/issues/1831), [#1857](https://github.com/morluto/rea/pull/1857), [issue morluto/rea#1842](https://github.com/morluto/rea/issues/1842), [#1871](https://github.com/morluto/rea/pull/1871), [#1874](https://github.com/morluto/rea/pull/1874), [#1905](https://github.com/morluto/rea/pull/1905), [#1912](https://github.com/morluto/rea/pull/1912), [issue morluto/rea#1909](https://github.com/morluto/rea/issues/1909), [#1915](https://github.com/morluto/rea/pull/1915), [issue morluto/rea#1911](https://github.com/morluto/rea/issues/1911), [#1916](https://github.com/morluto/rea/pull/1916), [#1921](https://github.com/morluto/rea/pull/1921), [#1934](https://github.com/morluto/rea/pull/1934), [#1939](https://github.com/morluto/rea/pull/1939), [issue morluto/rea#1881](https://github.com/morluto/rea/issues/1881), [issue morluto/rea#1882](https://github.com/morluto/rea/issues/1882), [issue morluto/rea#1883](https://github.com/morluto/rea/issues/1883), [#1941](https://github.com/morluto/rea/pull/1941), [#2062](https://github.com/morluto/rea/pull/2062), [issue morluto/rea#2058](https://github.com/morluto/rea/issues/2058), [#2104](https://github.com/morluto/rea/pull/2104), [#2422](https://github.com/morluto/rea/pull/2422), [#2475](https://github.com/morluto/rea/pull/2475), [#2737](https://github.com/morluto/rea/pull/2737), [issue morluto/rea#2663](https://github.com/morluto/rea/issues/2663), [d3088c3](https://github.com/morluto/rea/commit/d3088c3795f6c37cb3b6aec0bb0c371dd0640ee8), [1dfb933](https://github.com/morluto/rea/commit/1dfb933e47db0156cf1cb61f28715b81e740c57b), [f8513a4](https://github.com/morluto/rea/commit/f8513a42dc44451a621127f06edde5d38bc93f69), [b8fab74](https://github.com/morluto/rea/commit/b8fab7429771bb17a7ca0297661de3c9935212af), [42b0ed1](https://github.com/morluto/rea/commit/42b0ed126df7d5b908ac369715378d5e519051b7), [c0904b4](https://github.com/morluto/rea/commit/c0904b4c1aabfccf2f0ab12f44960a0a1fbbbfae), [9f67e44](https://github.com/morluto/rea/commit/9f67e44e5d451d705bae9a579ad9802d5c9f097c), [e4532b5](https://github.com/morluto/rea/commit/e4532b537663026c3e5b784380eecd009c959a36), [1c37914](https://github.com/morluto/rea/commit/1c37914306b3ff257d7a0360f11c9bf2a3f2cac7), [5ab0cbb](https://github.com/morluto/rea/commit/5ab0cbb48ea5a4f11542eac44479b9af48f1dabd), [b7169c8](https://github.com/morluto/rea/commit/b7169c8b747cbc032913b31f008a3b81c77b6219), [f43fc02](https://github.com/morluto/rea/commit/f43fc0247527aebb8efc7d9db04276fe2d489323), [3ae826c](https://github.com/morluto/rea/commit/3ae826ceba6f25b08bce50bcb51001209bc16b57), [1b95302](https://github.com/morluto/rea/commit/1b953021eadf4cac09e20be388d79536903633b3), [eaa9616](https://github.com/morluto/rea/commit/eaa961658578522cecfbba7c7be1acf1c64da65a), [c923fb0](https://github.com/morluto/rea/commit/c923fb0dc9462e302b84a15770131ff899f89455), [c7a890d](https://github.com/morluto/rea/commit/c7a890d12987d9b2d496119c1fbf1a88c0fc298e)). Thanks @Aurantium-47, @baron, @chqcjq, @coygeek, @cyanseek, @fengdwx, @flitzrrr, @immanuwell, @kaoru0822-kitauji, @N0zoM1z0, @Nelglor, @ranmori, @rudycelekli, @shoyann, @xu91102.
- **Browser observations:** preserve effective source-map URLs, empty query/fragment identity, response-body provenance, service-worker policies and explicit uncertainty for malformed events. Bound discovery lifetimes and retain cleanup ownership. Interrupt/retry/failure cases validated with controlled CDP/session fixtures do not establish those paths in real Chromium. ([#1742](https://github.com/morluto/rea/pull/1742), [issue morluto/rea#1729](https://github.com/morluto/rea/issues/1729), [#1829](https://github.com/morluto/rea/pull/1829), [#2074](https://github.com/morluto/rea/pull/2074), [#2099](https://github.com/morluto/rea/pull/2099), [#2239](https://github.com/morluto/rea/pull/2239), [issue morluto/rea#2169](https://github.com/morluto/rea/issues/2169), [#2477](https://github.com/morluto/rea/pull/2477), [486b567](https://github.com/morluto/rea/commit/486b56724c4eaba50719177bcb9eae84d6907297), [a82e37c](https://github.com/morluto/rea/commit/a82e37c8065cc200a0ca3e14e7c4f85e4e468580), [a8d4984](https://github.com/morluto/rea/commit/a8d4984404b611e60b88bc42289c0ba07eee4578), [966f7cc](https://github.com/morluto/rea/commit/966f7cc84b4a8bb0043641cb64d7a7aaf8715e05), [221c856](https://github.com/morluto/rea/commit/221c85648108e9846d9920b0964dafa7f108d581), [951b095](https://github.com/morluto/rea/commit/951b095e11adf9faa9c4a27e212260060aa6b095), [f09bb8a](https://github.com/morluto/rea/commit/f09bb8a99773f79c7306b8799c86f856fe2c0d4b), [6bd2b28](https://github.com/morluto/rea/commit/6bd2b28161411f70ed5dc72e42c2736a1aab758b)). Thanks @1052326311, @chAng-L19, @chqcjq, @coygeek, @evenafterallisaid, @fisforfaheem, @itsF4LCON, @N0zoM1z0, @shayanxcyber.
- **Managed metadata/CIL:** preserve ExportedType and pointer-table ownership, generic/array/function-pointer/modifier signatures, ReadyToRun host identity, metadata ExtraData and signed zero. Charge retained facts and decoded instruction counts instead of broad decoding bounds; malformed layouts remain caller input errors. ([#1743](https://github.com/morluto/rea/pull/1743), [issue morluto/rea#1736](https://github.com/morluto/rea/issues/1736), [#1768](https://github.com/morluto/rea/pull/1768), [#1822](https://github.com/morluto/rea/pull/1822), [issue morluto/rea#1801](https://github.com/morluto/rea/issues/1801), [#1828](https://github.com/morluto/rea/pull/1828), [issue morluto/rea#1812](https://github.com/morluto/rea/issues/1812), [#1835](https://github.com/morluto/rea/pull/1835), [issue morluto/rea#1832](https://github.com/morluto/rea/issues/1832), [#1886](https://github.com/morluto/rea/pull/1886), [#1893](https://github.com/morluto/rea/pull/1893), [#1897](https://github.com/morluto/rea/pull/1897), [issue morluto/rea#1878](https://github.com/morluto/rea/issues/1878), [#1943](https://github.com/morluto/rea/pull/1943), [issue morluto/rea#1940](https://github.com/morluto/rea/issues/1940), [#1985](https://github.com/morluto/rea/pull/1985), [#2194](https://github.com/morluto/rea/pull/2194), [issue morluto/rea#2191](https://github.com/morluto/rea/issues/2191), [#2437](https://github.com/morluto/rea/pull/2437), [52e76c5](https://github.com/morluto/rea/commit/52e76c5d39b58d1685bb5e22bd40d19524dfa2cb)). Thanks @ac1982, @chqcjq, @fisHarly0, @flitzrrr, @JasonBuildAI, @JayOfTheKeyboard, @jhuang-tw, @kaoru0822-kitauji, @N0zoM1z0, @Nelglor.
- **Hopper failure ownership:** preserve startup/process outcomes, retain cleanup leases across one-shot failures, wait for late bridges, and stop owned Linux demo children when their REA owner exits. Denied/crashed/late-bridge/queued-request failure paths use simulated process or bridge fixtures; they are not fresh installed-Hopper verification. ([#1763](https://github.com/morluto/rea/pull/1763), [issue morluto/rea#1751](https://github.com/morluto/rea/issues/1751), [#1817](https://github.com/morluto/rea/pull/1817), [#1866](https://github.com/morluto/rea/pull/1866), [#1927](https://github.com/morluto/rea/pull/1927), [#2474](https://github.com/morluto/rea/pull/2474), [#2499](https://github.com/morluto/rea/pull/2499), [issue morluto/rea#2459](https://github.com/morluto/rea/issues/2459)). Thanks @coygeek, @Joshwong1908, @kaoru0822-kitauji, @N0zoM1z0, @rudycelekli.
- **IDA session boundaries:** retain non-x86 call coverage and unresolved-procedure uncertainty, and bound private universal-Mach-O inputs to the exact selected slice. Transient headless busy recovery was exercised on macOS arm64 IDA Pro 9.1; Linux headless, attached GUI navigation and worker-reaped cleanup paths retain their documented verification gaps. ([#1764](https://github.com/morluto/rea/pull/1764), [issue morluto/rea#1712](https://github.com/morluto/rea/issues/1712), [#1778](https://github.com/morluto/rea/pull/1778), [issue morluto/rea#1766](https://github.com/morluto/rea/issues/1766), [#1785](https://github.com/morluto/rea/pull/1785), [issue morluto/rea#1769](https://github.com/morluto/rea/issues/1769), [#1906](https://github.com/morluto/rea/pull/1906), [issue morluto/rea#1794](https://github.com/morluto/rea/issues/1794), [#2201](https://github.com/morluto/rea/pull/2201), [issue morluto/rea#2139](https://github.com/morluto/rea/issues/2139), [#2291](https://github.com/morluto/rea/pull/2291), [issue morluto/rea#2285](https://github.com/morluto/rea/issues/2285), [#2324](https://github.com/morluto/rea/pull/2324), [12fa8fd](https://github.com/morluto/rea/commit/12fa8fd9f986dbd4ff58165c3ec71a46dc8a8a3b)). Thanks @akushonkamen, @coygeek, @kaoru0822-kitauji, @N0zoM1z0, @nikolay-dementiev, @zecaro.
- **Input and capability diagnostics:** identify invalid paths, format refusals, missing host tools and non-retryable errors without losing caller selections or retryable capability facts. Foreign execution/device mutation annotations remain destructive, analysis-target text is untrusted, and output ordering follows code points rather than host locale. ([#1770](https://github.com/morluto/rea/pull/1770), [#1867](https://github.com/morluto/rea/pull/1867), [#1869](https://github.com/morluto/rea/pull/1869), [issue morluto/rea#1855](https://github.com/morluto/rea/issues/1855), [#1872](https://github.com/morluto/rea/pull/1872), [#1879](https://github.com/morluto/rea/pull/1879), [issue morluto/rea#1853](https://github.com/morluto/rea/issues/1853), [#1899](https://github.com/morluto/rea/pull/1899), [#1902](https://github.com/morluto/rea/pull/1902), [#1904](https://github.com/morluto/rea/pull/1904), [#1908](https://github.com/morluto/rea/pull/1908), [#1925](https://github.com/morluto/rea/pull/1925), [#1987](https://github.com/morluto/rea/pull/1987), [issue morluto/rea#1979](https://github.com/morluto/rea/issues/1979), [#2004](https://github.com/morluto/rea/pull/2004), [issue morluto/rea#2002](https://github.com/morluto/rea/issues/2002), [#2026](https://github.com/morluto/rea/pull/2026), [#2091](https://github.com/morluto/rea/pull/2091), [#2133](https://github.com/morluto/rea/pull/2133), [issue morluto/rea#2129](https://github.com/morluto/rea/issues/2129), [#2145](https://github.com/morluto/rea/pull/2145), [issue morluto/rea#2143](https://github.com/morluto/rea/issues/2143), [#2472](https://github.com/morluto/rea/pull/2472), [#2478](https://github.com/morluto/rea/pull/2478), [issue morluto/rea#2454](https://github.com/morluto/rea/issues/2454), [#2494](https://github.com/morluto/rea/pull/2494), [#2507](https://github.com/morluto/rea/pull/2507), [#2509](https://github.com/morluto/rea/pull/2509), [#2708](https://github.com/morluto/rea/pull/2708), [3d83135](https://github.com/morluto/rea/commit/3d8313598785359c424d7305f503cb69fc8639a6), [c9fed50](https://github.com/morluto/rea/commit/c9fed50691ae014890e91a72534773d2fb58ce44), [8b18171](https://github.com/morluto/rea/commit/8b181716aca2cb467be499cba226abfb5ae19141), [7a2cd1e](https://github.com/morluto/rea/commit/7a2cd1ea0a63e8c44166860b7ee9c7a1aa43492b)). Thanks @astralyx0129, @CassieFox23, @DeryFerd, @dollarsmoney, @fisforfaheem, @flitzrrr, @Ha1baraA11, @jimpablo, @kaoru0822-kitauji, @larinyo, @N0zoM1z0, @rudycelekli, @SII-YDD, @viniciusdsandrade, @XiaoBinGan.
- **Android analysis:** retain decoded values, duplicate-class inventories and executable static initializers, reject malformed JADX UTF-8, and keep inline search provenance. Apktool accepts `--no-strings` and explains host requirements. Windows batch-launcher selection also resolves PATH/PATHEXT before choosing its launch mode. Recorded Apktool coverage is Linux/OpenJDK, and changed JADX/batch failure paths do not establish native Windows behavior. ([#1777](https://github.com/morluto/rea/pull/1777), [issue morluto/rea#1774](https://github.com/morluto/rea/issues/1774), [#1876](https://github.com/morluto/rea/pull/1876), [issue morluto/rea#1846](https://github.com/morluto/rea/issues/1846), [#1890](https://github.com/morluto/rea/pull/1890), [issue morluto/rea#1850](https://github.com/morluto/rea/issues/1850), [#1946](https://github.com/morluto/rea/pull/1946), [issue morluto/rea#1945](https://github.com/morluto/rea/issues/1945), [#2707](https://github.com/morluto/rea/pull/2707), [issue morluto/rea#2672](https://github.com/morluto/rea/issues/2672), [0677468](https://github.com/morluto/rea/commit/0677468877465c8dfbe25c72f142a7b5bc8a3212), [fe8d0bd](https://github.com/morluto/rea/commit/fe8d0bdd36fe12bc0836468d1a702a34fbdc219b), [#2802](https://github.com/morluto/rea/pull/2802)). Thanks @akushonkamen, @coygeek, @HeadmasterEggy, @kaoru0822-kitauji, @N0zoM1z0, @psipher.
- **ADB acquisition:** preserve device paths and directory identity, prevent host destination collisions/overwrites, count UTF-8 logcat bytes and restricted permissions, and evaluate the complete Activity Manager start report. Launch attempts, status, activity and raw failure output remain observations; real-device timeout/mixed-report and Android 8 directory-read paths remain unverified beyond the documented fixtures. ([#1962](https://github.com/morluto/rea/pull/1962), [#2212](https://github.com/morluto/rea/pull/2212), [issue morluto/rea#2175](https://github.com/morluto/rea/issues/2175), [#2221](https://github.com/morluto/rea/pull/2221), [issue morluto/rea#2220](https://github.com/morluto/rea/issues/2220), [#2359](https://github.com/morluto/rea/pull/2359), [c42232f](https://github.com/morluto/rea/commit/c42232f566d55fe7191763649755148c768eef9f), [55b6148](https://github.com/morluto/rea/commit/55b61485e9f7568b69597eef8696ff6abfe53cfd), [3bdc873](https://github.com/morluto/rea/commit/3bdc8730bd98e073522bcb8ba86527be402c0cbe), [c89972c](https://github.com/morluto/rea/commit/c89972c8777d0114566fe76a060849a18bdd2659), [e1cd292](https://github.com/morluto/rea/commit/e1cd292aa6e8f5f13441d408c66126782c8dbb0d)). Thanks @coygeek, @dakjdakd, @DeryFerd, @huiq777, @sx4im.
- **WASM names and diagnostics:** preserve debug/custom-section names including NUL and leading BOM, accept unpadded WABT section rows, and avoid irrelevant tool-remediation advice on unrelated runtime-root failures. ([#1963](https://github.com/morluto/rea/pull/1963), [issue morluto/rea#1956](https://github.com/morluto/rea/issues/1956), [#1967](https://github.com/morluto/rea/pull/1967), [#1981](https://github.com/morluto/rea/pull/1981), [#2084](https://github.com/morluto/rea/pull/2084), [#2102](https://github.com/morluto/rea/pull/2102)). Thanks @1052326311, @bugstan, @N0zoM1z0, @sathariels, @STiFLeR7, @viniciusdsandrade.

- **Source-map and path handling:** retain source-map entries when embedded-content counts differ or an optional `sourceMappingURL` is used, and keep `file:` URLs out of operator-relative path resolution. ([#2873](https://github.com/morluto/rea/pull/2873), [#2886](https://github.com/morluto/rea/pull/2886), [#2882](https://github.com/morluto/rea/pull/2882), [issue morluto/rea#2821](https://github.com/morluto/rea/issues/2821), [issue morluto/rea#2883](https://github.com/morluto/rea/issues/2883), [issue morluto/rea#2577](https://github.com/morluto/rea/issues/2577)). Thanks @JFSAS, @rileygramlich, @shoyann, @shubhamahuja9999, @coygeek.
- **Native metadata:** accept declared facts in native dispatch inventories and share native verification input diagnostics. ([#2906](https://github.com/morluto/rea/pull/2906), [#2901](https://github.com/morluto/rea/pull/2901), [issue morluto/rea#2564](https://github.com/morluto/rea/issues/2564), [issue morluto/rea#2621](https://github.com/morluto/rea/issues/2621)). Thanks @ShitK, @coygeek.

### ⚠ BREAKING CHANGES

- **Runtime attachment state:** `attached` may be `null` in JavaScript, browser and Electron discovery/inspection results. Treat null as unknown; do not coerce it to false. ([e55ef72](https://github.com/morluto/rea/commit/e55ef7213515ba204c3d88a4487b4ee6a2773b06)).
- **Source maps:** original-source and mapping rows preserve a null source name when unavailable. Handle null explicitly instead of expecting an invented unknown-source string; new index fields remain optional when reading older Evidence. ([ee50ed1](https://github.com/morluto/rea/commit/ee50ed121e38cc6e1a2ff0dc8b789f15f71c5402)).
- **Streamed filtered JSON:** `--filter-output` now emits JSON `null` instead of `{}` when the selected value is null; consumers must distinguish a present null from a missing selection. Use `--full-output` when an object envelope is required. ([#2333](https://github.com/morluto/rea/pull/2333)). Thanks @Jackmeson1.
- **Call graphs:** `get_call_graph.normalized_result` is now `{ graph, limitations }`; read traversal-depth groups under `graph` and retain relationship-specific caveats. Contract/fixture validation does not establish new Ghidra or IDA engine coverage. ([5dfb9d0](https://github.com/morluto/rea/commit/5dfb9d050c2cc44a61b183dae765bef4d22a53b7)).
- **MCP discovery:** `binary_session` no longer repeats `server_identity.catalog.tools`. Use the connected server tool list, grouped `tool_availability` and provider capabilities; see [MCP contracts](docs/reference/mcp-contracts.md). Origin: [6395e8d](https://github.com/morluto/rea/commit/6395e8d3007d5ee453477460e7ee1c51cff76be0). ([#1988](https://github.com/morluto/rea/pull/1988)). Thanks @kaoru0822-kitauji, @N0zoM1z0.

- **Provider admission:** MIPS targets with unresolved GNU ABI attributes are refused. Supply supported ABI declarations. Saved Hopper databases on macOS are unavailable because the launcher cannot run the analysis bridge when opening a database; select an executable target instead. Database support requires a script-capable database launch route. ([d4bd65c](https://github.com/morluto/rea/commit/d4bd65c53c0254d0195cc7ab8da163dcadfd3b9b)).
- **Segment extents:** `binary_overview` segment length may be null when Hopper coordinates cannot establish a finite extent in one address space. Preserve unknown rather than converting it to zero or a saturated value. ([36db19c](https://github.com/morluto/rea/commit/36db19c59)).
- **Invocation identity:** `server.command_path` may be null, and registration/setup statuses or doctor classifications may be unknown. Preserve these states and establish the actual invocation before treating a registration as aligned. ([187f113](https://github.com/morluto/rea/commit/187f113f7)). Thanks @hemv-857, @qorvr.
- **ADB installation:** the optional `replace` input is unchanged. Results now require `replace_requested` to record the requested `adb install -r` mode; `replaced` is nullable because prior device package state was not observed. Update result readers to accept null instead of treating reinstall intent as proof of replacement. ([864314a](https://github.com/morluto/rea/commit/864314ac857924a7e6e65bfb37e8dc720fcc21e7)).
- **Managed/native verification:** unresolved P/Invoke results may retain `matched_native` and candidate facts when module identity is unknown. Interpret `status`, `basis` and `limitations`; `module-identity-unknown` does not verify correspondence, and unresolved no longer implies empty observations. ([3f6b575](https://github.com/morluto/rea/commit/3f6b5755b3e699bd9373641acffe0f2c5d2ab094)).

Full contribution record: [893 commits and 529 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.5.0/docs/releases/6.5.0.contributions.json).


## [6.4.0](https://github.com/morluto/rea/compare/rea-agents-6.3.0...rea-agents-6.4.0) (2026-10-11)

### Highlights

- Android: added device inspection, split-APK acquisition, logs, screenshots, file transfers and explicit app lifecycle actions through ADB, plus manifest and localized-string decoding with Apktool. ([#1552](https://github.com/morluto/rea/pull/1552), [#1556](https://github.com/morluto/rea/pull/1556)) Thanks @3QL.
- JEB: browse project units and decompile selected items through a caller-started local JEB MCP server. ([#1536](https://github.com/morluto/rea/pull/1536)) Thanks @3QL.
- Large analyses: discover retained Evidence without loading every payload, and inspect JavaScript graphs, binary layouts and function dossiers through summaries and selected views. ([#1682](https://github.com/morluto/rea/pull/1682), [#1568](https://github.com/morluto/rea/pull/1568), [#1570](https://github.com/morluto/rea/pull/1570), [#1345](https://github.com/morluto/rea/pull/1345), [#1507](https://github.com/morluto/rea/pull/1507), [#1247](https://github.com/morluto/rea/issues/1247)) Thanks @jhuang-tw, @kaoru0822-kitauji, @N0zoM1z0.
- JavaScript: isolate source analysis in an owned process with configurable heap and timeout limits; retain completed facts and explicit unknowns when analysis runs out of resources. ([#1651](https://github.com/morluto/rea/pull/1651), [#1563](https://github.com/morluto/rea/issues/1563), [#1565](https://github.com/morluto/rea/issues/1565)) Thanks @N0zoM1z0, @peter-research.
- Ghidra: configure import language/compiler specifications and seed functions, code and labels before auto-analysis. ([#1667](https://github.com/morluto/rea/pull/1667)) Thanks @sqmagellan.
- RPC discovery: recognize supported tRPC calls, HTTP-link URLs and named GraphQL operations in JavaScript applications and web bundles. ([#1670](https://github.com/morluto/rea/pull/1670)) Thanks @pompiliodonatoapp.

### Changes

- Added Ghidra support for Windows PE DLLs and bounded MIPS ELF analysis, including carved MIPS inputs with incomplete section tables. Windows P0 remains read-only. ([#1303](https://github.com/morluto/rea/pull/1303), [#1362](https://github.com/morluto/rea/pull/1362), [#1629](https://github.com/morluto/rea/pull/1629), [#1290](https://github.com/morluto/rea/issues/1290), [#718](https://github.com/morluto/rea/issues/718), [#1619](https://github.com/morluto/rea/issues/1619)) Thanks @bqw371, @jaelliot, @kvalls, @N0zoM1z0.
- Enabled `set_address_name` and `set_addresses_names` for Ghidra sessions with mutation authority, including namespace-aware data labels and per-address batch results. ([#1635](https://github.com/morluto/rea/pull/1635), [#1634](https://github.com/morluto/rea/issues/1634)) Thanks @giri256.
- Recovered additional signed AArch64 relative jump-table patterns. ([#1592](https://github.com/morluto/rea/pull/1592)) Thanks @RishTheFish21.
- Added PE resource inspection and read-only NativeAOT metadata parsing for supported x64 PE32+/.NET 8 RTR 9.1 inputs. The NativeAOT parser’s Windows-host Ghidra workflow remains unverified on a real Windows host. ([#1482](https://github.com/morluto/rea/pull/1482), [76d8f68](https://github.com/morluto/rea/commit/76d8f68cb918dfb43869f2b649a0b6c0c1cf266d), [#1254](https://github.com/morluto/rea/issues/1254)) Thanks @N0zoM1z0, @thangldw.
- Added Pi, Hermes and Qwen Code setup, including Hermes active-profile support. ([#1376](https://github.com/morluto/rea/pull/1376), [#1403](https://github.com/morluto/rea/pull/1403), [#1415](https://github.com/morluto/rea/pull/1415), [#1409](https://github.com/morluto/rea/issues/1409)) Thanks @rasatpetabit, @yiliang114, @zaydiscold.
- Added `REA_MCP_INPUT_SCHEMA_PROFILE=compact` for size-capped MCP clients such as Kimi/Moonshot, while retaining canonical runtime validation. ([#1514](https://github.com/morluto/rea/pull/1514), [#1580](https://github.com/morluto/rea/pull/1580), [#1484](https://github.com/morluto/rea/issues/1484), [#1581](https://github.com/morluto/rea/issues/1581)) Thanks @haythemsellami, @N0zoM1z0.
- Added live process-capture progress and optional `finalization_ms` to capture shutdown output before timeout escalation; cancellation remains immediate. ([#1483](https://github.com/morluto/rea/pull/1483), [#1583](https://github.com/morluto/rea/pull/1583), [#1252](https://github.com/morluto/rea/issues/1252), [#1253](https://github.com/morluto/rea/issues/1253), [modelcontextprotocol/typescript-sdk#2997](https://github.com/modelcontextprotocol/typescript-sdk/issues/2997)) Thanks @N0zoM1z0, @nikolay-dementiev, @sathariels.
- Improved Codex onboarding and recovery from observed client, PATH and provider blockers. ([#1613](https://github.com/morluto/rea/pull/1613)) Thanks @N0zoM1z0.
- Reduced redirected JSON and terminal output size, and deferred heavy imports until their commands need them. ([#1413](https://github.com/morluto/rea/pull/1413), [#1450](https://github.com/morluto/rea/pull/1450), [#1439](https://github.com/morluto/rea/pull/1439), [21dbcf7](https://github.com/morluto/rea/commit/21dbcf7a1458219989ad291e44ce7d017378b727)) Thanks @kaoru0822-kitauji.

### Fixes

- Electron analysis: follow renamed and default-imported APIs and optional calls, ignore overwritten identities and media preload attributes, and resolve packaged `app.asar` pages and unpacked companions. ([#1391](https://github.com/morluto/rea/pull/1391), [#1393](https://github.com/morluto/rea/pull/1393), [#1400](https://github.com/morluto/rea/pull/1400), [#1664](https://github.com/morluto/rea/pull/1664), [#1673](https://github.com/morluto/rea/pull/1673)) Thanks @kaoru0822-kitauji, @marnixpluim, @N0zoM1z0, @suninrain086.
- JavaScript data flow: preserve returned/yielded reference uncertainty, invalidate property-stored aliases correctly, and retain bundled-module runtime scope. ([#1437](https://github.com/morluto/rea/pull/1437), [#1445](https://github.com/morluto/rea/pull/1445), [#1471](https://github.com/morluto/rea/pull/1471), [#1577](https://github.com/morluto/rea/pull/1577), [#1428](https://github.com/morluto/rea/issues/1428), [#1442](https://github.com/morluto/rea/issues/1442), [#1449](https://github.com/morluto/rea/issues/1449), [#1576](https://github.com/morluto/rea/issues/1576)) Thanks @CassieFox23, @dakjdakd, @N0zoM1z0.
- JavaScript packages: resolve exact exports subpaths, preserve trailing-slash directory requests and exact CommonJS keys, and respect shadowed `require` bindings. ([#1424](https://github.com/morluto/rea/pull/1424), [#1615](https://github.com/morluto/rea/pull/1615), [5485483](https://github.com/morluto/rea/commit/5485483f7da2f6cb66441bb784aaf2a1a5f8731a), [8b2f851](https://github.com/morluto/rea/commit/8b2f8514c50e469c3add8ce9ba7ebebef888b14f), [f998fcb](https://github.com/morluto/rea/commit/f998fcb1cca9994c3589fb70d6e0127fc215f76f), [1e51c73](https://github.com/morluto/rea/commit/1e51c732bbf08191688d6526bf58ab2650b601e3), [#1365](https://github.com/morluto/rea/issues/1365)) Thanks @akshitkhokhani, @AWUQAQ, @immanuwell, @rudycelekli.
- Large JavaScript inputs: handle oversized inline source maps, deep returns and reassignment loops; avoid argument expansion limits and yield during large analysis passes. ([#1386](https://github.com/morluto/rea/pull/1386), [#1368](https://github.com/morluto/rea/pull/1368), [#1390](https://github.com/morluto/rea/pull/1390), [#1539](https://github.com/morluto/rea/pull/1539), [#1525](https://github.com/morluto/rea/pull/1525), [#1542](https://github.com/morluto/rea/pull/1542), [#1545](https://github.com/morluto/rea/pull/1545), [#1557](https://github.com/morluto/rea/pull/1557), [#1380](https://github.com/morluto/rea/issues/1380), [#1401](https://github.com/morluto/rea/issues/1401), [#1538](https://github.com/morluto/rea/issues/1538), [#1462](https://github.com/morluto/rea/issues/1462)) Thanks @cold-atom, @KadirJeager, @kaoru0822-kitauji, @marnixpluim, @N0zoM1z0, @rudycelekli.
- JavaScript receivers: expand escaped methods once, index returned-object targets, and avoid replaying earlier writes or duplicating retained graph allocations. ([#1517](https://github.com/morluto/rea/pull/1517), [#1537](https://github.com/morluto/rea/pull/1537), [#1444](https://github.com/morluto/rea/pull/1444), [#1601](https://github.com/morluto/rea/pull/1601), [#1495](https://github.com/morluto/rea/issues/1495)) Thanks @CassieFox23, @geekwolf, @kaoru0822-kitauji, @N0zoM1z0, @zeynelacikgoez.
- Browser captures: retain WebSocket URLs, empty connections and frame order; compare only common known payload coverage and preserve incomplete WebMCP replay coverage. ([db4e360](https://github.com/morluto/rea/commit/db4e3608465486466591b594cf77037ac150c988), [aa257ea](https://github.com/morluto/rea/commit/aa257ea4b16f2d2a35c12df63359d650b48b1154), [e52c0a7](https://github.com/morluto/rea/commit/e52c0a72c59c740315e89149881a27ce4d89a11c))
- Browser scenarios: seed storage in the correct partition, normalize loopback attach identities, retain declared-secret redaction and require verified lineage before Windows Electron signals. ([#1604](https://github.com/morluto/rea/pull/1604), [#1590](https://github.com/morluto/rea/pull/1590), [#1588](https://github.com/morluto/rea/pull/1588), [8b4c3de](https://github.com/morluto/rea/commit/8b4c3de3b3a3b580adec266f94f29ccedf1da228), [#1497](https://github.com/morluto/rea/issues/1497), [#1591](https://github.com/morluto/rea/issues/1591), [#1589](https://github.com/morluto/rea/issues/1589)) Thanks @Adolanium, @akushonkamen, @dakjdakd.
- Added Termux Android browser-scenario support. ([#1655](https://github.com/morluto/rea/pull/1655)) Thanks @tyloryang.
- Web inputs: accept BOM-prefixed HAR, preserve the first duplicate DOM attribute and resolve SVG/XLink URLs in HTML and XHTML. ([#1509](https://github.com/morluto/rea/pull/1509), [#1516](https://github.com/morluto/rea/pull/1516), [#1602](https://github.com/morluto/rea/pull/1602), [#1683](https://github.com/morluto/rea/pull/1683), [#1496](https://github.com/morluto/rea/issues/1496), [#1586](https://github.com/morluto/rea/issues/1586)) Thanks @CassieFox23, @kaoru0822-kitauji, @sathariels, @taljeri.
- Screenshot comparisons: validate PNG chunks, distinguish corruption from unsupported encodings and bound comparison memory. ([4e4b15b](https://github.com/morluto/rea/commit/4e4b15b8250b29e176d4191c9610a3931b693474), [b3e977e](https://github.com/morluto/rea/commit/b3e977e6d073ab1783cece8581279f87fc360411)) Thanks @rudycelekli.
- Archives: preserve case-distinct names, report collisions at their diverging segment, detect nested formats from bytes and reject Windows alternate-stream extraction paths. ([#1480](https://github.com/morluto/rea/pull/1480), [#1505](https://github.com/morluto/rea/pull/1505), [#1553](https://github.com/morluto/rea/pull/1553), [573598c](https://github.com/morluto/rea/commit/573598c6324698cc48ceafd24ed3864670e08d00), [#1470](https://github.com/morluto/rea/issues/1470), [#1491](https://github.com/morluto/rea/issues/1491)) Thanks @CassieFox23, @kaoru0822-kitauji.
- Cleanup: retain failed readers, ASAR handles, output trees and provider workers for retry without discarding completed output or partial observations. ([ffe0574](https://github.com/morluto/rea/commit/ffe0574e17b9d973860371083cb1a351be912131), [de0d341](https://github.com/morluto/rea/commit/de0d341524dc68250a45b41eb7e49fcecc1e32a9), [3f8c51e](https://github.com/morluto/rea/commit/3f8c51e9b506d88fc41aded7b1a22b9a09037c26), [d1235fa](https://github.com/morluto/rea/commit/d1235fadc901e1fb9ab3149d53063306c8545414), [026126e](https://github.com/morluto/rea/commit/026126eafe741e5a8b857433587fd615cdd44c19))
- Providers: canonicalize IDA workspace roots before identity checks, respect IDA cancellation, serialize JEB acquisition and correct Ghidra no-return/imported-symbol recovery. ([#1481](https://github.com/morluto/rea/pull/1481), [#1419](https://github.com/morluto/rea/pull/1419), [5f30ea6](https://github.com/morluto/rea/commit/5f30ea6ff2dd89aab7af6da6e8dfa5e508ed459b), [f88c990](https://github.com/morluto/rea/commit/f88c99021b88ce67e513025901f57478d8107d0c), [49e6f00](https://github.com/morluto/rea/commit/49e6f00ed08b225abf9ddb7c762553607fdab115)) Thanks @AS9929, @JonahSimon, @Y0UW1SH.
- Binary metadata: respect PE/.NET section extents, bound binary-plist expansion, scope keyed-archive traversal and decode app `Info.plist` files without `plutil`. ([#1678](https://github.com/morluto/rea/pull/1678), [#1515](https://github.com/morluto/rea/pull/1515), [#1378](https://github.com/morluto/rea/pull/1378), [#1476](https://github.com/morluto/rea/pull/1476), [975dff2](https://github.com/morluto/rea/commit/975dff2e25b14b634e14dd5e0db1537d0ca9815b), [76296c5](https://github.com/morluto/rea/commit/76296c5a3868ba3b54be6ed3896719283d6de5f8)) Thanks @jayhemnani9910, @kaoru0822-kitauji, @rudycelekli.
- Windows runtimes: preserve drive-root paths when creating private provider directories. ([ee46323](https://github.com/morluto/rea/commit/ee46323b493994902b04824a7dc8aae2a8117903))
- Compatibility: load Windows native controls under Node-API hosts with renamed executables, preserve dylib directory requirements, support Wakaru 1.x and reject directory-valued Hopper launchers. ([#1531](https://github.com/morluto/rea/pull/1531), [#1623](https://github.com/morluto/rea/pull/1623), [#1540](https://github.com/morluto/rea/pull/1540), [#1426](https://github.com/morluto/rea/pull/1426)) Thanks @evenafterallisaid, @Fazmin, @pionxzh, @xeropresence.
- Reference imports: normalize internal symlink lookup consistently, preserve exact paths and exclusion provenance, report root access failures and reject FIFO replacements without blocking. ([#1535](https://github.com/morluto/rea/pull/1535), [2ca3ad2](https://github.com/morluto/rea/commit/2ca3ad238608adfca80a7ff1aaadea6e59a58225), [6636045](https://github.com/morluto/rea/commit/6636045c9c5b472bba51afee9d434394861e93a4), [3967cfa](https://github.com/morluto/rea/commit/3967cfa43e786c65a57e89c265343983d19ef9d0), [f1c58cc](https://github.com/morluto/rea/commit/f1c58cc53fbd83b968e11b3e2eccebca51299c54)) Thanks @anujsingh-cse.
- Setup: honor active configuration and skill roots, preserve configured MCP environments, validate Hermes/OMP profiles before writing, recognize Omarchy and retain recovery backups. ([#1504](https://github.com/morluto/rea/pull/1504), [#1607](https://github.com/morluto/rea/pull/1607), [#1528](https://github.com/morluto/rea/pull/1528), [#1562](https://github.com/morluto/rea/pull/1562), [#1662](https://github.com/morluto/rea/pull/1662), [a011485](https://github.com/morluto/rea/commit/a01148553e2a37c72ae78405418ab648876a96a6), [#1606](https://github.com/morluto/rea/issues/1606), [#1521](https://github.com/morluto/rea/issues/1521), [#1561](https://github.com/morluto/rea/issues/1561)) Thanks @Adkid-Zephyr, @CassieFox23, @LuisTaffelli, @N0zoM1z0, @peter-research.
- Process capture: retain descendant lineage after launcher exit, preserve identity uncertainty before signaling and release terminals after observation failures. ([80896a1](https://github.com/morluto/rea/commit/80896a1d64b216ef893907249cd4252f86215d49), [c916850](https://github.com/morluto/rea/commit/c9168508527302ac57bc86385ccf0d824697b5dc)) Thanks @Y0UW1SH.
- CLI/MCP errors: accept JSON files for web comparisons, preserve native option help and union correction details, remove invalid aliases and validate doctor against its discovered output contract. ([#1397](https://github.com/morluto/rea/pull/1397), [#1395](https://github.com/morluto/rea/pull/1395), [#1425](https://github.com/morluto/rea/pull/1425), [#1461](https://github.com/morluto/rea/pull/1461), [8b4c96e](https://github.com/morluto/rea/commit/8b4c96e6c6b3ed6806e4cd72b556b5db6114304a), [#1421](https://github.com/morluto/rea/issues/1421), [#1454](https://github.com/morluto/rea/issues/1454)) Thanks @Fazmin, @kaoru0822-kitauji, @N0zoM1z0.

### ⚠ BREAKING CHANGES

- WebSocket results: use `network.websocket_connections` instead of `network.websocket_events`. Connections contain `request_id`, `url` and `events`; allow `payload_bytes: null` when size is unknown. No legacy alias remains. ([db4e360](https://github.com/morluto/rea/commit/db4e3608465486466591b594cf77037ac150c988))
- Direct resource APIs: pass a caller-owned `ArtifactResourceScope` to inventory/extraction, JavaScript analysis, reference imports and web exports; retain it through cleanup/shutdown. For `readJavaScriptArtifactFiles`, scope is argument three and abort signal is argument four. Keep each root inventory source’s single cleanup owner. Use `OwnedFileHandle` owners, injected ASAR `fd`/`read` handles instead of `createReadStream`, VCS `Result` values, and `WebScriptExportError`’s options object. CLI/MCP inputs for the scoped operations are unchanged. ([ffe0574](https://github.com/morluto/rea/commit/ffe0574e17b9d973860371083cb1a351be912131), [53e7fad](https://github.com/morluto/rea/commit/53e7fadbd078422ba3d55b5499a70d237c5f4908), [684199b](https://github.com/morluto/rea/commit/684199ba0be7822266d57ddb8a40e95f087fdc42), [be75ed5](https://github.com/morluto/rea/commit/be75ed5e4b4bfb146af497f8fa5d172a1ea19462), [be6272f](https://github.com/morluto/rea/commit/be6272f26115bd8e94f2ab0df4cf092004587a18), [e0e49e9](https://github.com/morluto/rea/commit/e0e49e9dd53d9d1f1d2330b23f7f880dc1c81774), [95a77b6](https://github.com/morluto/rea/commit/95a77b6e25420b3879bd0e32bdbb14d452b38776))
- Saved reference graphs: exclusions require their matching `pattern` and distinguish `project-ignored` from `default-ignored`. Re-import graphs missing that provenance. ([6585293](https://github.com/morluto/rea/commit/6585293c562853b95c3a70df02c12ad8cc17afc4))
- Terminal captures: keep initial and resized buffers within 1,000,000 cells using `columns × (rows + scrollback)`; oversized scenarios are rejected before launch. ([f9ea9a9](https://github.com/morluto/rea/commit/f9ea9a9268c854d31048da9f8a50cfa37703fe5a))
- Optional agent-verification reports: accept schema version 4, nullable `expectedFirstTool` and `targetClarificationPassed`. Production CLI/MCP contracts are unchanged. ([#1613](https://github.com/morluto/rea/pull/1613))
- Capture comparisons: recapture both sides with matching `literal-replacements-v1` semantics when custom normalization patterns are used. Legacy unversioned pattern captures remain readable but cannot be compared with new pattern captures; captures without patterns are unaffected. ([#1456](https://github.com/morluto/rea/pull/1456), [2b6f14f](https://github.com/morluto/rea/commit/2b6f14f528297cf12c776c960af0859f5cfbefbf)) Thanks @Madhavan006, @N0zoM1z0.
- Artifact graph edges: read child artifact IDs and paths from the occurrence selected by `occurrence_id`, not edge fields `child_artifact_id`/`logical_path`. Earlier inventory Evidence no longer validates against the new commitment. ([#1493](https://github.com/morluto/rea/pull/1493)) Thanks @kaoru0822-kitauji.
- Semantic graph schema: nodes and relations no longer include `identifier_strategy`, and relation IDs no longer hash it. Earlier Evidence no longer validates against this schema. ([#1474](https://github.com/morluto/rea/pull/1474)) Thanks @kaoru0822-kitauji.
- Semantic identities: select IDs from the parent graph; read exact event names from `event_name`, endpoints from `endpoint` and literal values from `properties.value`. New analyses use digest-based IDs for long/reserved event and endpoint names and `value-sha256` literal role keys, with shorter labels; string literal labels now read `string literal`. Previously stored graphs retain their original IDs and remain valid workflow inputs. ([#1427](https://github.com/morluto/rea/pull/1427), [#1423](https://github.com/morluto/rea/pull/1423), [#1407](https://github.com/morluto/rea/pull/1407)) Thanks @N0zoM1z0.

### Contributors

- Thanks also to @BaaRai, @commit-regrets, @coygeek, @Franky100-pig, @inii-sayaa, @jopemachine, @JosephDemarest, @keemsisi, @Totopo27 for contributions included in this release.

Full contribution record: [336 commits and 163 merged PRs](https://github.com/morluto/rea/blob/rea-agents-6.4.0/docs/releases/6.4.0.contributions.json).

## [6.3.0](https://github.com/morluto/rea/compare/rea-agents-6.2.0...rea-agents-6.3.0) (2026-10-09)


### ⚠ BREAKING CHANGES

* **captures:** Historical captures without current producer accounting or transaction identity, and web diffs missing accessibility or storage dimensions, are rejected. Preserve original captures and recapture with the current producer; update comparison consumers to include every dimension rather than synthesizing missing observations. See the [process capture guide](docs/guides/runtime/process-capture.md) and [browser scenario contract](docs/guides/web/browser-scenario-contract.md). ([3283a45](https://github.com/morluto/rea/commit/3283a45d09457c79e3adadb50a48620926d4bc5b))
* **browser:** JSON shape paths now contain typed property and array-element segments. WebMCP input_schema_shape is replaced by input_schema and input_schema_sha256, retaining declared examples and defaults.
* **process:** Filesystem digest omission entries now require system_code; budget and changed-file omissions use null, and unavailable-file omissions preserve the operating-system error code.
* **contracts:** Provider analysis outputs must explicitly supply metadata previously repaired with defaults; unsupported nullable facets must be reported as null.
* **javascript:** Semantic graph facts now store evidence context IDs and locations. Graph and semantic trace results require an inline evidence_contexts table.
* **contracts:** source-map URLs now live in target observations selected by declared_url_sha256, and doctor skill identity no longer emits installed_catalog_digest. Use the documented observation join and identity.skill.state instead.
* **javascript:** remove the never-incremented truncated_scopes statistic from JavaScript application analysis results and schemas.
* **native:** Objective-C attribute tokens now contain only name and value. Properties report nullable atomicity and readonly facts; class flags, ivar counts, and method requirement flags are nullable when unobserved.

### Features

* **setup:** register OMP during setup ([#1301](https://github.com/morluto/rea/pull/1301)) ([8b4c359](https://github.com/morluto/rea/commit/8b4c3591358ee59297d8298ede1b63d08459d817))
* **javascript:** record Electron integrity mismatches ([7915ee5](https://github.com/morluto/rea/commit/7915ee51781878ed67e094259924b6e6f3093b3f))


### Bug Fixes

* **inspector:** retain observations after capture failures ([dea3498](https://github.com/morluto/rea/commit/dea3498b2b8d919606eefc4fd62f6ebcbbe5ed30))
* **artifacts:** bind ASAR interpretation to owned snapshots ([d79317c](https://github.com/morluto/rea/commit/d79317cda0bbe8240eb7e25b0a5de90dcffca5fa))
* **artifacts:** infer legacy Mach-O simulator platforms ([5aa2002](https://github.com/morluto/rea/commit/5aa200285ab066e48b37b716495936e6e2a963fd))
* **artifacts:** preserve archive facts and Unicode path identity ([5751f5c](https://github.com/morluto/rea/commit/5751f5caac86c770123ae739a4e4101a72b0989c))
* **artifacts:** reject incomplete inventoried extraction ([5e8fb53](https://github.com/morluto/rea/commit/5e8fb531e255a4a04fc053c54096f66d5c84cde3))
* **artifacts:** retain DMG ownership through uncertain attachment ([a27794c](https://github.com/morluto/rea/commit/a27794c246b3f11d7f92ae7f6d276718190ab731))
* **artifacts:** validate only active extraction entries ([cfb12e4](https://github.com/morluto/rea/commit/cfb12e47dc241f057be93a00892f7d7361d6119d))
* **browser:** follow only HTTP redirect statuses for source maps ([82bbe74](https://github.com/morluto/rea/commit/82bbe743336244d398e67512659ea6943d43a4a4))
* **browser:** preserve payload shapes and WebMCP declarations ([4951a89](https://github.com/morluto/rea/commit/4951a897c53bb6882300c5d7a9660a3f43e374f5))
* **browser:** release attached viewport overrides without resizing the external page ([f6cfbfc](https://github.com/morluto/rea/commit/f6cfbfcc554ff24173dd7ad5333e8e26ab9c962d))
* **browser:** retain attached scenario emulation until cleanup ([a0523b3](https://github.com/morluto/rea/commit/a0523b375eb3147f1d2d1e7eb10a2f4546f5d0fc))
* **browser:** retain malformed redirect diagnostics ([617cd84](https://github.com/morluto/rea/commit/617cd84d27d100e7cc3cd4b5721dea4a996c9775))
* **browser:** serialize attached scenarios through cleanup settlement ([cfce91d](https://github.com/morluto/rea/commit/cfce91d418fbcde4a9ef283a61549279751854e7))
* **ci:** scope verification and reuse native runners ([#1344](https://github.com/morluto/rea/issues/1344)) ([d5cb8ae](https://github.com/morluto/rea/commit/d5cb8aee063065a48233458e04771635167825c8))
* **cli:** avoid duplicate primary cleanup diagnostics ([37fcea7](https://github.com/morluto/rea/commit/37fcea78cecbeeadd869e9a3d77dd133ed264a0a))
* **cli:** classify JSON input permission denials ([08daf05](https://github.com/morluto/rea/commit/08daf056cc8e4d092f9592574d09d5182457b7bc))
* **cli:** classify oversized JSON inputs ([f7cf4c8](https://github.com/morluto/rea/commit/f7cf4c890d4b9c70b1f56e6c627b44a59e58fd73))
* **cli:** stream JSON inputs beyond the whole-document string limit ([#1360](https://github.com/morluto/rea/issues/1360)) ([6ce3288](https://github.com/morluto/rea/commit/6ce3288f3bd65a886e47905455ed5c9b661015e6)), closes [#1331](https://github.com/morluto/rea/issues/1331)
* **cli:** stream JSON results at the shared command boundary ([810107a](https://github.com/morluto/rea/commit/810107a2ad15cc52afd6662aec24d231d8c77225))
* **contracts:** advertise NUL with a portable hex escape ([3f59a84](https://github.com/morluto/rea/commit/3f59a84bd1039763bb349894542601ed78be2033)), closes [#1329](https://github.com/morluto/rea/issues/1329)
* **contracts:** require observed provider output metadata ([a4ba8ae](https://github.com/morluto/rea/commit/a4ba8aecd507637b6261026afc17f79516840d50))
* **electron:** preserve unrepresentable numeric option evidence ([41a228c](https://github.com/morluto/rea/commit/41a228c1b01a89127858b1706879ede08a81deaf))
* **evidence:** order canonical projections independently of locale ([614fb76](https://github.com/morluto/rea/commit/614fb7681ee9e4eba7219c1ee9e90d6a85d78095))
* **files:** reject nonregular capture and JSON inputs ([5f16124](https://github.com/morluto/rea/commit/5f16124a31fa4a82bd03037506809d6be959d768))
* **filesystem:** reject unstable artifact targets ([7829b1a](https://github.com/morluto/rea/commit/7829b1aeef8f43f186be2d2adbd6c67541306a7a))
* **ghidra:** reject a native decompiler built for another host ([#1280](https://github.com/morluto/rea/issues/1280)) ([3728c82](https://github.com/morluto/rea/commit/3728c8267b4fb6da78cbae42a2a6cbddff80ea84)), closes [#1192](https://github.com/morluto/rea/issues/1192)
* **ghidra:** retain process ownership after failed launch rollback ([07675f7](https://github.com/morluto/rea/commit/07675f78c66ce9e8706e808d417265e18ba9f3a5))
* **ghidra:** verify dense jump tables on an optimized fixture ([#1374](https://github.com/morluto/rea/issues/1374)) ([73a664b](https://github.com/morluto/rea/commit/73a664bc78ee618045a2733b8714821281f77403))
* **hopper:** allow restart after verified owned-provider shutdown ([1c12349](https://github.com/morluto/rea/commit/1c123493a21cc579ba7532c40e7ef30df45db3e8))
* **hopper:** probe interior navigation from multi-byte instructions ([#1285](https://github.com/morluto/rea/issues/1285)) ([bf934d5](https://github.com/morluto/rea/commit/bf934d5592e707ba5e7769043de3a430ed8d4923))
* **ida:** compare admitted document paths consistently ([890bb66](https://github.com/morluto/rea/commit/890bb66b35d5f9f8ee54ff0049bf7dc7b82b2480))
* **javascript:** avoid positive-zero evidence for signed zero ([9055bd6](https://github.com/morluto/rea/commit/9055bd695b75f72fb1b8a538d1485d30c0b0ee0b))
* **javascript:** decline source-map UNC references with an unusable host ([#1372](https://github.com/morluto/rea/issues/1372)) ([f504c2a](https://github.com/morluto/rea/commit/f504c2a351027f17ac353fba2d7cfc3505ee17d6))
* **javascript:** distinguish prefix-only builtins from packages ([2b4abbf](https://github.com/morluto/rea/commit/2b4abbf1ccb6dd6ad1248cf48e381df0842542c1))
* **javascript:** honor module-sync package exports ([#1361](https://github.com/morluto/rea/issues/1361)) ([d0e6069](https://github.com/morluto/rea/commit/d0e606930acb701790c286340226b1e3e7060b4f))
* **javascript:** parse declaration artifacts in ambient mode ([4896adc](https://github.com/morluto/rea/commit/4896adcd0f9316034e83129685ed3807ade6f3ea))
* **javascript:** preserve agreeing module provenance ([db171be](https://github.com/morluto/rea/commit/db171be6e570fd1261a30d711e4da2d17de85a93))
* **javascript:** preserve capture-time guards and ordering ([001851f](https://github.com/morluto/rea/commit/001851fde6f972e6ebd01fddccdff4c645a85f63))
* **javascript:** preserve semantic evidence through satisfies ([e995b19](https://github.com/morluto/rea/commit/e995b19f834ba78faa294f5959fd3ad8a97290ca))
* **javascript:** preserve uncertainty after references escape to calls ([#1292](https://github.com/morluto/rea/issues/1292)) ([355a292](https://github.com/morluto/rea/commit/355a292198bf58245c67ae315fdb4f77e62769cc))
* **javascript:** reject invalid package exports configurations ([7a4f268](https://github.com/morluto/rea/commit/7a4f2685d41b134507331c322f0f5da8e1f6c3f4))
* **javascript:** resolve exported callables through lexical bindings ([#1351](https://github.com/morluto/rea/issues/1351)) ([a9f5dad](https://github.com/morluto/rea/commit/a9f5dad5a8f196c88f6305d8d958b355cc0b52c2))
* **javascript:** resolve query-only HTML references to their document ([55a46f7](https://github.com/morluto/rea/commit/55a46f7c7176075c9edda4fe61ed995f2ceadf6a))
* **javascript:** retain array identity after length mutations ([4bcea1a](https://github.com/morluto/rea/commit/4bcea1aa76e3e7ca665197181739c5e27a62c40a))
* **javascript:** retain conditional mutation ordering uncertainty ([b8a8190](https://github.com/morluto/rea/commit/b8a8190b2f30e377eee2d69d1ba31ea454fa70b9))
* **javascript:** retain distinct module provenance path components ([2bd7de6](https://github.com/morluto/rea/commit/2bd7de6f8ca62fc1d48334cfa7fdced461b7b153))
* **javascript:** retain unresolved value frontiers in provenance queries ([3e19875](https://github.com/morluto/rea/commit/3e19875c7fa9c61cff655bbe6046ddc4ab558533))
* **javascript:** store source map URLs once ([ed8fcae](https://github.com/morluto/rea/commit/ed8fcae94b699b62b44162f880faa077a36c455d))
* **json:** preserve runtime limits across JSON file readers ([#1350](https://github.com/morluto/rea/issues/1350)) ([9c4a68b](https://github.com/morluto/rea/commit/9c4a68bc19a0f7d39557e3cc039f5877f6550f63))
* **managed:** bind graph facts to their source Evidence ([cc7b5af](https://github.com/morluto/rea/commit/cc7b5af0777fc68ebba10ec061244729ebf2357d))
* **mcp:** admit composed analysis through result bookkeeping ([e11f4d3](https://github.com/morluto/rea/commit/e11f4d371abaa8cb65ebf7b94fa216329fd78d88))
* **mcp:** advertise object roots for union input schemas ([#1373](https://github.com/morluto/rea/issues/1373)) ([39dabd0](https://github.com/morluto/rea/commit/39dabd0608ed9617d60f16ece05993089f24ff38))
* **mcp:** advertise primitive semantic literal seeds ([f62b449](https://github.com/morluto/rea/commit/f62b44971deee0e99df6fcf32758c8e5592400ed))
* **mcp:** preserve JavaScript workflow identity validation ([#1366](https://github.com/morluto/rea/issues/1366)) ([53ed942](https://github.com/morluto/rea/commit/53ed942a85f51ff9f0e4f01cbb53359df476071d)), closes [#1364](https://github.com/morluto/rea/issues/1364) [#1065](https://github.com/morluto/rea/issues/1065)
* **mcp:** retry failed shutdown resources and retain failure reasons ([e64678e](https://github.com/morluto/rea/commit/e64678e8f9768dd819d8f5f12cc844a6660ff2c5))
* **native:** distinguish symbol definitions from metadata ([70bad53](https://github.com/morluto/rea/commit/70bad53847b0e14489acee73d204ff645e1adfcd))
* **native:** preserve unknown Objective-C metadata ([b112d44](https://github.com/morluto/rea/commit/b112d44a3961939881779c81a57e7a3f9d1372f7))
* **native:** refuse to list architectures of non-Mach-O targets ([#1325](https://github.com/morluto/rea/issues/1325)) ([1b73b5a](https://github.com/morluto/rea/commit/1b73b5ab4bc75bd424e643de8e49f142ffa2b336))
* **native:** retain LLDB cleanup ownership through client close ([7ad353f](https://github.com/morluto/rea/commit/7ad353fa8b3f07e14face80336678d23cc7c6507))
* **process:** keep unobserved file contents unknown ([#1358](https://github.com/morluto/rea/issues/1358)) ([f91f279](https://github.com/morluto/rea/commit/f91f2798b4dc6adb61b3ffe28a24a5d55adbd6ff))
* **process:** retain per-file digest open failures ([415145d](https://github.com/morluto/rea/commit/415145d04f09a15cbfb7dda8ea9dc363a77f9bf0))
* **reference:** report malformed UTF-8 before import parsing ([f166a2a](https://github.com/morluto/rea/commit/f166a2ae15b072216173a51a8f5cad930a858366))
* report malformed application evidence as input errors ([218c131](https://github.com/morluto/rea/commit/218c13160ec0ed7116d6633fc76559ec39dae4d7))
* retain completed observations when later analysis steps fail ([35f121f](https://github.com/morluto/rea/commit/35f121f4acac821e848c485fb82a2c42f51f6ea1))
* **setup:** install the skill for Claude Code ([b4a1919](https://github.com/morluto/rea/commit/b4a19193fe3baf9075f8ac419517021ea0c71ea3))
* **setup:** recognize supported Nobara hosts ([f0dc233](https://github.com/morluto/rea/commit/f0dc233d64de4c215c453c346e516b7622713e95))
* **skill:** pin packaged commands to the shipping package version ([2793672](https://github.com/morluto/rea/commit/2793672ee2a575f97a8011c7fec5288098cdd5d1))
* **skill:** pin packaged commands to the shipping package version ([#1346](https://github.com/morluto/rea/issues/1346)) ([f39e71c](https://github.com/morluto/rea/commit/f39e71ce1897bb5c704b33a8b0049567f11e3a13))
* **snapshot:** preserve complete investigation revision histories ([#1354](https://github.com/morluto/rea/issues/1354)) ([1c0cc8a](https://github.com/morluto/rea/commit/1c0cc8a6753b5ac781b28ebb1832f3a6a1771a68))
* **targets:** cancel resolution before provider admission ([f3c4a33](https://github.com/morluto/rea/commit/f3c4a332f7bd198bd67f0187bc2a85c7b31bb960))
* **update:** preserve disabled client registrations ([abf5e24](https://github.com/morluto/rea/commit/abf5e243c4d2cae03404b6e1fb1ccc77be917b53))


### Performance Improvements

* **javascript:** index version relationships once per comparison ([#1347](https://github.com/morluto/rea/issues/1347)) ([b1e85ad](https://github.com/morluto/rea/commit/b1e85ad711743a594c572dbd5b0d5cb664e2a502))
* **javascript:** validate the version change graph once ([#1370](https://github.com/morluto/rea/issues/1370)) ([037709a](https://github.com/morluto/rea/commit/037709a52c0824f4d2bbee90d8e2642b2d88d364))
* **json:** encode streamed JSON iteratively ([#1322](https://github.com/morluto/rea/issues/1322)) ([56598be](https://github.com/morluto/rea/commit/56598beb4e82968a313deb9efdf4b98db5bd1f4f))


### Code Refactoring

* use canonical implementations and types directly ([765e809](https://github.com/morluto/rea/commit/765e809e366eff21b4b9c224f1a813ad64245ea3))
* **artifacts:** remove unused root classifier ([5291bca](https://github.com/morluto/rea/commit/5291bca108af781214572fac709f9808bb8aa4db))
* **artifacts:** test inventory changes at materialization boundary ([750fb65](https://github.com/morluto/rea/commit/750fb6565052e9eaad40b946b6a284d0730d14f8))
* **browser:** open scenario sessions without a factory wrapper ([d1983a4](https://github.com/morluto/rea/commit/d1983a45767bfcdc020652f48109a78a3f9fa590))
* **catalog:** import CLI metadata from its owner ([8c96baa](https://github.com/morluto/rea/commit/8c96baab80dc258d31ca1632d761fffb11dbaaae))
* consolidate boundary semantics and prune redundant tests ([392f1f3](https://github.com/morluto/rea/commit/392f1f310733f2c365da7bc57a1154cf10ec4ba0))
* **javascript:** normalize erased expression syntax once ([b628bba](https://github.com/morluto/rea/commit/b628bba1fa65fd3b51363bf4b745f0afc57e1dba))
* **javascript:** parse runtime evidence into one verified owner ([006b295](https://github.com/morluto/rea/commit/006b295f1de19fd5351832cf52d98a202a5cd5cd))
* **javascript:** remove obsolete scope truncation statistic ([449d570](https://github.com/morluto/rea/commit/449d57075eec71b2f064af8877c50cbbde30a283))
* **javascript:** share Babel child traversal ([0f10499](https://github.com/morluto/rea/commit/0f10499245ec2fab8823f116caf34450b3a7385b))
* **javascript:** share semantic evidence at fact construction ([e3bbb9a](https://github.com/morluto/rea/commit/e3bbb9ac453da8d15f3b32511180451613710616))
* **process:** remove duplicate observation and trace entry points ([070339a](https://github.com/morluto/rea/commit/070339af50a50a0f23e82db859e761c53277ee79))
* **providers:** use canonical artifact and managed identities ([87f0051](https://github.com/morluto/rea/commit/87f0051496aff1b05ab24d6b63f79884f4ca9b8f))
* **reference:** simplify malformed UTF-8 handling ([377df71](https://github.com/morluto/rea/commit/377df715ea5b2523cd6c1084fdc286eb8a056182))
* remove obsolete source exclusions and identity wrapper ([44c92f8](https://github.com/morluto/rea/commit/44c92f88c51841735741811a68cc89fde14efa80))
* remove single-use forwarding helpers ([4144e45](https://github.com/morluto/rea/commit/4144e454f385c372d29e301e6bb959092c606a6e))


### Documentation

* keep license sections text-only ([e10f1f0](https://github.com/morluto/rea/commit/e10f1f0901fa56fb4443837cf9528b31a12e140e))
* align translated README artwork and layout ([ccfbe87](https://github.com/morluto/rea/commit/ccfbe87e984e456e12c66d0d2fe6d5a559d09518))
* add README artwork and refine closing sections ([4b8e744](https://github.com/morluto/rea/commit/4b8e744d90579e353371649047215c4e4be7a5f6))
* add repository-local REA tool design skill ([7738c1f](https://github.com/morluto/rea/commit/7738c1f6a9ccf1ec9868ef832f154abe9ba5eebd))
* celebrate 40,000 GitHub stars 🎉 ([3edb217](https://github.com/morluto/rea/commit/3edb2172def0e0bd9076f23148f0c41cd2f341a3))
* celebrate 40,000 GitHub stars 🎉 ([5ecc98a](https://github.com/morluto/rea/commit/5ecc98a5eac4c10d33e9c418b9ffae61c68e3ef2))
* consolidate agent guidance around ownership and boundaries ([ba44222](https://github.com/morluto/rea/commit/ba4422296dc409d49836f25642555e00463bfe3b))
* **contracts:** explain canonical URL and skill metadata ownership ([e36afa1](https://github.com/morluto/rea/commit/e36afa112fd7b7ab5a925ca452de93b68f12a6ab))
* correct MCP error and capture import guidance ([077d6c4](https://github.com/morluto/rea/commit/077d6c407b3ea7443a7277ae0e5531b3927dd742))
* correct README setup and runtime guidance ([5b3715e](https://github.com/morluto/rea/commit/5b3715ef825a30150b02d3f1bb7d40dd89453018))
* explain CI scope and native runner reuse ([#1348](https://github.com/morluto/rea/issues/1348)) ([6c9161d](https://github.com/morluto/rea/commit/6c9161d61745e242643f224ce49e7468143a15f3))
* prune repeated contributor and tool design instructions ([5d79387](https://github.com/morluto/rea/commit/5d79387505ebae1ec8d800ee3ffd901920a9d8be))
* remove retired architecture and migration artifacts ([7a0c800](https://github.com/morluto/rea/commit/7a0c80085128e6329ca2e4f54f3539f3245c57d1))


### Tests

* share the client registration command to restore the jscpd gate ([#1317](https://github.com/morluto/rea/pull/1317)) ([5d16be2](https://github.com/morluto/rea/commit/5d16be2a7185db8b70a5fcbc5f5e1be63297f2c8))
* **mcp:** remove arbitrary schema inventory thresholds ([24673aa](https://github.com/morluto/rea/commit/24673aaae497ca4ef0902544c0cd69817f5424ed))
* **android:** allow provider readiness under load ([961c3c3](https://github.com/morluto/rea/commit/961c3c3de79ec44d608d011eb3fa3d6bd645cf6a))
* **artifacts:** verify extraction races with real filesystem changes ([1ac8389](https://github.com/morluto/rea/commit/1ac8389c5c1f75faf8d7f2f3faf2f24febad5fea))
* **browser:** avoid duplicating source-map listener setup ([9367dc1](https://github.com/morluto/rea/commit/9367dc13bd8d2732d36d5376b5de170c9f4af424))
* **browser:** report redirect status cases independently ([5a61562](https://github.com/morluto/rea/commit/5a61562dc200120c7b8020854085c17b8203e95d))
* **cli:** remove duplicate malformed JSON assertion ([5d32e42](https://github.com/morluto/rea/commit/5d32e4252941e93065cadd83b9f02aa6427544d8))
* exercise source test selection through Git and Vitest ([25711ad](https://github.com/morluto/rea/commit/25711ad2590af136dfb301839dddd6d30971ba76))
* **filesystem:** bound FIFO regressions at consumers ([0bfb6e0](https://github.com/morluto/rea/commit/0bfb6e00abae1e67a96e548d64954bb21861f621))
* **ghidra:** allow rollback tests to reach spawned process ([d761d73](https://github.com/morluto/rea/commit/d761d7358b45fe0724b182a206241fd605f338b0))
* **javascript:** share primitive expansion producer fixtures ([c867bcd](https://github.com/morluto/rea/commit/c867bcd0aadd63473865f9a328459e0db3c89565))
* **javascript:** share semantic graph test facts ([ac356c4](https://github.com/morluto/rea/commit/ac356c46ad6a17c8864bc5d350984786db62d2f5))
* **javascript:** verify distinct module origins through reconstruction ([96b2b24](https://github.com/morluto/rea/commit/96b2b245fdefc9c78f5dcf6ce054232b51f7c117))
* **json:** remove assertions covered by CLI output consumers ([a959a83](https://github.com/morluto/rea/commit/a959a8309db79fbee6477efd7ee541615e625627))
* **managed:** include shared dossier fixture in artifact inputs ([66a20a2](https://github.com/morluto/rea/commit/66a20a2597b5daebc0a292361aa62a78b7df6e7d))
* **native:** retain trace diagnostics when observed hits differ ([048b798](https://github.com/morluto/rea/commit/048b79878c70c594789909082499dc675472b63a))
* **package:** share validated native dossier fixtures ([ca90109](https://github.com/morluto/rea/commit/ca9010936a934a49fbc6cf69eb1d7fc2242b6da9))
* **process:** publish capture readiness atomically ([74be526](https://github.com/morluto/rea/commit/74be52611e66f680ef1919d521fc3c304bc2326e))
* **process:** report cleanup details on cancellation failures ([79d5b9a](https://github.com/morluto/rea/commit/79d5b9a826b9204c1ef59b0a5c5ec83e7a2f2bec))
* **process:** use owned CLI and workspace fixtures ([4940a86](https://github.com/morluto/rea/commit/4940a867e2e56cbb974bfa321008a8f35db47d52))
* share snapshot replay and managed graph fixtures ([d83cbd2](https://github.com/morluto/rea/commit/d83cbd2abf1bbf15beef990f5353457fdbaaeb8e))


### Continuous Integration

* enforce architecture guards with portable checkout paths ([ecc67ca](https://github.com/morluto/rea/commit/ecc67cab2d85cacda245890ffe84b80ac395d79e))

## [6.2.0](https://github.com/morluto/rea/compare/rea-agents-6.1.0...rea-agents-6.2.0) (2026-10-09)


### ⚠ BREAKING CHANGES

Read the [6.1 to 6.2 migration guide](docs/migrations/migration-6.2.md) before upgrading. REA's `always-bump-minor` policy includes breaking changes; 6.2 is not a backward-compatibility promise. Preserve original saved files and regenerate missing observations rather than fabricating identities or facts.

* **MCP / Evidence / snapshots / artifacts:** Success results are direct canonical Evidence; read `normalized_result` rather than the old `result`/`evidence` wrapper. Evidence requires nullable `analysis_profile`, session provider aliases are removed, snapshots require complete profile-bound query records, and artifact roles/permissions belong to occurrences. Recreate incompatible saved data; adding fields without recomputing their semantic identity is invalid. ([63bf914](https://github.com/morluto/rea/commit/63bf91405cf97b114a84f337fb1272d98a267999))
* **Process captures:** Legacy v3 conversion is removed. Explicit executable identity and `event_journal` are required; retain old captures and recapture when current comparisons are needed instead of inventing launch identity or event order. ([2a77469](https://github.com/morluto/rea/commit/2a7746998d47446c4db6d4f524e0f183d6803f3f))
* **Cleanup and evaluation:** A one-shot analysis reports cleanup failure while preserving the completed observation or primary diagnostic. Handle `cleanup_incomplete` and retained observations/resources. Configured agent-evaluation fixtures require Evidence-backed correctness, not routing or answer wording alone. ([#1211](https://github.com/morluto/rea/pull/1211), [27a9cea](https://github.com/morluto/rea/commit/27a9ceade7232c1c9a24dc7d454ae060948183a1))
* **JavaScript:** Return-field projections require explicit presence; export-shape changes carry both sides' presence and property inventory coverage. Semantic object operations retain complete `property_path` segments. Regenerate old analysis and distinguish unknown values from unknown presence. ([475a0f8](https://github.com/morluto/rea/commit/475a0f84dac63d710e032bc7f731c1a3bda624ec))
* **Function comparisons:** Remove the unreachable `truncated` dimension state and `summary.truncated` counter; update enum and display consumers while retaining explicit `unknown` facts. ([5510b27](https://github.com/morluto/rea/commit/5510b27d7f863a3df26212fba4a59f8df0da3712))
* **Historical sources:** Unreadable/unknown symlink targets require `target: null`; external targets retain the observed absolute target. Reimport graphs containing display placeholders such as `<outside-root>` and handle nullable targets. ([b7b4333](https://github.com/morluto/rea/commit/b7b433370310c3ffe33d5027d8393151d5e862da))

### Features

* **javascript:** report observed export property presence ([#1160](https://github.com/morluto/rea/issues/1160)) ([45e3edc](https://github.com/morluto/rea/commit/45e3edc17f48954c89d8db86f7313c479bd39344))
* **mcp:** select views of retained analysis results ([#1180](https://github.com/morluto/rea/issues/1180)) ([db675f1](https://github.com/morluto/rea/commit/db675f1d52acda62b6f57b5a8773532f49b259e7))
* **website:** add an Aegis APK code-generation showcase ([0270dd5](https://github.com/morluto/rea/commit/0270dd5739480acced62e045b5890ec0ebde2631))
* **website:** add an Android showcase and clearer project prompts ([6cc817e](https://github.com/morluto/rea/commit/6cc817e8bd377b064b3568ef1eacb27eaefcb4c1))
* **website:** add beginner examples and synchronized publishing ([0fec65d](https://github.com/morluto/rea/commit/0fec65d06b2f5431e704c472e53015d4b3cc967c))
* **website:** add beginner examples and synchronized publishing ([#1203](https://github.com/morluto/rea/issues/1203)) ([0fec65d](https://github.com/morluto/rea/commit/0fec65d06b2f5431e704c472e53015d4b3cc967c))
* **website:** add Discord link beside GitHub badge ([cc39fc5](https://github.com/morluto/rea/commit/cc39fc53b829a349ae199823472990a53014c507))
* **website:** add homepage navigation and faster reading paths ([863674b](https://github.com/morluto/rea/commit/863674b2e92dd7c699768db82d521ccc88b7ebe4))
* **website:** add homepage navigation and faster reading paths ([c94f06d](https://github.com/morluto/rea/commit/c94f06d98f895eb8b6c5ffa5e999ef1d4bb5eea2))
* **website:** add homepage navigation and faster reading paths ([#1213](https://github.com/morluto/rea/issues/1213)) ([863674b](https://github.com/morluto/rea/commit/863674b2e92dd7c699768db82d521ccc88b7ebe4))
* **website:** add search metadata and automatic sitemap ([99f257b](https://github.com/morluto/rea/commit/99f257bbf03c27327e5e0a232fefd3c792acd5bc))
* **website:** add search metadata and automatic sitemap ([b8851cb](https://github.com/morluto/rea/commit/b8851cb977cfdd608798d32bf5877f645b960831)), closes [#1283](https://github.com/morluto/rea/issues/1283)
* **website:** clarify reverse engineering and showcase goals ([e750c26](https://github.com/morluto/rea/commit/e750c262fbf37100369ab25bf8659daa1a2c4cc7))
* **website:** explain REA through a first investigation ([5160d9b](https://github.com/morluto/rea/commit/5160d9b717d0207a357c754bdf72e215e59d19d1))
* **website:** explain REA with Calculator and a playable dinosaur lab ([11b9f03](https://github.com/morluto/rea/commit/11b9f0346cf5413045b41ff552a024e11ba46ccc))
* **website:** lead with the playable dinosaur example ([19c52f5](https://github.com/morluto/rea/commit/19c52f5e3f42fb754fc154bbd16552c5111df0c5))
* **website:** show manual analysis beside a one-prompt workflow ([291bc6f](https://github.com/morluto/rea/commit/291bc6fb70f47d28d23440f03a8a7fa49eb9a391))


### Bug Fixes

* **dev:** accept formatter-ignored staged documentation without failing the commit hook; malformed JSON remains rejected. ([bd2db2f](https://github.com/morluto/rea/commit/bd2db2f0fa495fb08dea443cd16d7683d4b86e6a))

* **release:** publish reviewed release-PR merges from their exact reviewed source. ([c12bad7](https://github.com/morluto/rea/commit/c12bad7f139431fc0db7a8b7c9db1eab95f96dc2))

* **android:** support owned JADX stdio on Windows ([#1276](https://github.com/morluto/rea/issues/1276)) ([636b245](https://github.com/morluto/rea/commit/636b245f1badf2a7ecfa63c6e2378ac2f7673cc3)), closes [#1262](https://github.com/morluto/rea/issues/1262)
* **android:** validate engine archive prerequisites ([#1145](https://github.com/morluto/rea/issues/1145)) ([e9ebfb9](https://github.com/morluto/rea/commit/e9ebfb94eff0699b1ea84bba000c4467fa1cb998))
* **apple:** report unusable dylib-resolution roots as invalid input ([6a1e558](https://github.com/morluto/rea/commit/6a1e558db3ec2b69561e91ea817f1c2065dfc676))
* **apple:** report unusable dylib-resolution roots as invalid input ([24a30fd](https://github.com/morluto/rea/commit/24a30fd91c144b7f2533e5f5de8c91268773519c))
* **artifacts:** keep cancellation and the caller path in extraction refusals ([37025cc](https://github.com/morluto/rea/commit/37025cc09f12d49f46e61eedc3564c710089146b))
* **artifacts:** keep cancellation and the caller path in extraction refusals ([eacf846](https://github.com/morluto/rea/commit/eacf8461dad6bab11a3d5438e6db001a10f33a9b))
* **artifacts:** match lipo arm64e variant names to their FAT slices ([de5bfec](https://github.com/morluto/rea/commit/de5bfec79fe862816350b2deeb42a12c0734d855))
* **artifacts:** match lipo arm64e variant names to their FAT slices ([0b32577](https://github.com/morluto/rea/commit/0b32577a90aef97e36adf2a7af4f3eccd5d82357)), closes [#1168](https://github.com/morluto/rea/issues/1168)
* **artifacts:** name only host-available workflows for non-archive plists ([f4c99ab](https://github.com/morluto/rea/commit/f4c99ab8a53806dd57dc24b3d5a600905bcb4686))
* **artifacts:** name only host-available workflows for non-archive plists ([2295855](https://github.com/morluto/rea/commit/22958558eafdfccf71a7d5bbbcf360574a6b2e3c))
* **artifacts:** recheck failed DMG detaches before reporting cleanup failure ([#1155](https://github.com/morluto/rea/issues/1155)) ([58a91f0](https://github.com/morluto/rea/commit/58a91f03d72162849991caf537ab058ccc918594))
* **artifacts:** refuse unsupported extraction formats before scanning ([8e74c9c](https://github.com/morluto/rea/commit/8e74c9c62fb44556b90f20bb6c12771ac05a18f2))
* **artifacts:** report encrypted archive entries as unsupported extraction ([de43da7](https://github.com/morluto/rea/commit/de43da71ae982dd0f3d7b5ae49c914729db3a6ec))
* **artifacts:** report non-archive keyed-archive selections as unsupported targets ([fef38e4](https://github.com/morluto/rea/commit/fef38e4d22ee859ec43fb591d53e8b9973c69958))
* **artifacts:** report non-archive keyed-archive selections as unsupported targets ([8c5088c](https://github.com/morluto/rea/commit/8c5088c8cdf32a9f96f6c479c6e70a71fa360168))
* **artifacts:** report wrong target kinds as unsupported targets ([b34bdcd](https://github.com/morluto/rea/commit/b34bdcdb2877be394c59c9cbf70269dc1841ff78))
* **artifacts:** report wrong target kinds as unsupported targets ([637bcb5](https://github.com/morluto/rea/commit/637bcb5e4182b6c60e922b18688642d8e1008e90))
* **browser:** classify export-web-scripts capture selection failures by cause ([ddaa183](https://github.com/morluto/rea/commit/ddaa18301ab9c67e7a6f7ce66076075e8a4d5017))
* **browser:** classify export-web-scripts capture selection failures by cause ([8c5e34c](https://github.com/morluto/rea/commit/8c5e34cd379392ca40f651ca5eeb6a947b44aa33))
* **browser:** report Windows HAR heap exhaustion ([#1147](https://github.com/morluto/rea/issues/1147)) ([1393507](https://github.com/morluto/rea/commit/13935077ba039f6e342f9c11ab5eea935a335ae6))
* **browser:** retain scenario observations across failures ([614e0c2](https://github.com/morluto/rea/commit/614e0c2e74819bb5e3ef3d2e16ff31ee6cab76ae))
* **browser:** retain scenario resources until cleanup succeeds ([88640f6](https://github.com/morluto/rea/commit/88640f60fe566edbe2320688df62c7ef46c4c61c))
* **ci:** pass selected environment to Windows Ghidra fixture ([#1281](https://github.com/morluto/rea/issues/1281)) ([f085589](https://github.com/morluto/rea/commit/f085589957922eaf421db814399e88e415712050))
* **cli:** advertise defaulted inputs as optional in --schema and help ([#1175](https://github.com/morluto/rea/issues/1175)) ([b4927a0](https://github.com/morluto/rea/commit/b4927a0a4fa7e8935b101d214b396bfa78208281)), closes [#1169](https://github.com/morluto/rea/issues/1169)
* **cli:** cancel routed JavaScript analysis in rea analyze ([#1156](https://github.com/morluto/rea/issues/1156)) ([089bbf5](https://github.com/morluto/rea/commit/089bbf58f3561e3f465c544bbcf8c307287b1256))
* **cli:** complete cleanup after relayed interrupts ([#1202](https://github.com/morluto/rea/issues/1202)) ([911152a](https://github.com/morluto/rea/commit/911152a04d3aeb0d361141a8d54959009b269e49))
* **cli:** list the read failure cause for an unreadable JSON input file ([db0afce](https://github.com/morluto/rea/commit/db0afce5f344268271c59acee04e96f986c5619a))
* **cli:** list the read failure cause for an unreadable JSON input file ([6020df5](https://github.com/morluto/rea/commit/6020df53d9cd44845cf3b6b416db2d7802925578))
* **cli:** resolve xrefs symbol selectors after address validation ([#1209](https://github.com/morluto/rea/issues/1209)) ([7e9c911](https://github.com/morluto/rea/commit/7e9c91199ecd133d26a51cb33b6e63e1f942df7e))
* **config:** name the rejected setting and its constraint in configuration errors ([c3acc34](https://github.com/morluto/rea/commit/c3acc34475ca22387ea674839acfa1891b0b9f66))
* **config:** name the rejected setting and its constraint in configuration errors ([0a0244d](https://github.com/morluto/rea/commit/0a0244db4212bc1f59dec4b925fa90b3b473136a)), closes [#1184](https://github.com/morluto/rea/issues/1184)
* **doctor:** find the Homebrew Hopper cask without writing Homebrew caches ([98b07d0](https://github.com/morluto/rea/commit/98b07d07ddd20bea2c3bdf8d55ac2776a263bcf4))
* **doctor:** find the Homebrew Hopper cask without writing Homebrew caches ([a503376](https://github.com/morluto/rea/commit/a503376b2f9d9ba14d1602e58e0e93059e9d9181)), closes [#1165](https://github.com/morluto/rea/issues/1165)
* **domain:** report target read-permission denials as access_denied ([f36c10f](https://github.com/morluto/rea/commit/f36c10f9e8dc45a298d668e608f8e945bde487cf))
* **domain:** report target read-permission denials as access_denied ([d0ff57a](https://github.com/morluto/rea/commit/d0ff57a45c8da8938e7ae16d00bfd5ec63310af3)), closes [#1188](https://github.com/morluto/rea/issues/1188)
* **electron:** resolve effective preload after option overrides ([#1286](https://github.com/morluto/rea/issues/1286)) ([411498d](https://github.com/morluto/rea/commit/411498d45f860eba2fbc9d7051af20237b7a4cb1))
* emit v-mode-compatible patterns for tool schemas ([#1220](https://github.com/morluto/rea/issues/1220)) ([f0da05f](https://github.com/morluto/rea/commit/f0da05f67fff1411cf2f7a48a752ee7b348c71ff))
* **errors:** report caller-selected evidence path failures as invalid input ([d4a598e](https://github.com/morluto/rea/commit/d4a598e93649607dd293a9c81bbf79c211bc8dd4))
* **errors:** report caller-selected evidence path failures as invalid input ([db177c9](https://github.com/morluto/rea/commit/db177c91b83adb0c3edc4f9f6f06e31ac7523d53))
* **evidence:** cancel exports before atomic publication ([16624f1](https://github.com/morluto/rea/commit/16624f1324e156d14025b2c346596c9781c07488))
* **ghidra:** classify modern Swift manglings in swift type analysis ([#1208](https://github.com/morluto/rea/issues/1208)) ([6935dc7](https://github.com/morluto/rea/commit/6935dc7fe1258b340bb9cdfb8cecae66ef7bc0d4))
* **ghidra:** do not run Java from a relative JAVA_HOME in doctor and setup ([04a516b](https://github.com/morluto/rea/commit/04a516b1e369f7e57e08d0653cc08292ac497e07))
* **ghidra:** do not run Java from a relative JAVA_HOME in doctor and setup ([c3f1698](https://github.com/morluto/rea/commit/c3f169823f690371ecfdd2d1b3b07a5749438cf1))
* **ghidra:** keep and name a runtime directory that close could not remove ([5b769d3](https://github.com/morluto/rea/commit/5b769d3a781c645ed8885e4fabf01a00f0bbc89b))
* **ghidra:** keep and name a runtime directory that close could not remove ([b79d379](https://github.com/morluto/rea/commit/b79d379c25bcc8ed61571c41a94b912b5704a067)), closes [#1190](https://github.com/morluto/rea/issues/1190)
* **ghidra:** keep the NativeAOT target refusal's own recovery advice ([f198993](https://github.com/morluto/rea/commit/f198993f418e6aaa9755e7e6413abcb27c6cd684))
* **ghidra:** preserve decoded return flow evidence ([b189c3c](https://github.com/morluto/rea/commit/b189c3ceb175dd9fa089eada9e9ca54e76307cb3))
* **ghidra:** preserve decoded return flow evidence ([bcc8a77](https://github.com/morluto/rea/commit/bcc8a773e2a714e4899755b786a4fef1539bbace))
* **ghidra:** reject relative installation and Java paths in doctor and setup ([8998438](https://github.com/morluto/rea/commit/8998438c23aa19e68f4ffa7574c5d341aa419165))
* **ghidra:** reject relative installation and Java paths in doctor and setup ([5356856](https://github.com/morluto/rea/commit/53568568bf32b36274ba3a532f1e2cfb2daed271)), closes [#1183](https://github.com/morluto/rea/issues/1183)
* **ghidra:** report NativeAOT host and target refusals as unsupported, not failures ([cfb49eb](https://github.com/morluto/rea/commit/cfb49eb8a88fc51f460907024c51e05a2f272502))
* **ghidra:** report NativeAOT host and target refusals as unsupported, not failures ([42c276a](https://github.com/morluto/rea/commit/42c276af1ec02473a7b6700a31292aae9e53d53e)), closes [#1185](https://github.com/morluto/rea/issues/1185)
* **ghidra:** resolve secondary symbols at function entries ([#1195](https://github.com/morluto/rea/issues/1195)) ([6fbdbd6](https://github.com/morluto/rea/commit/6fbdbd682038d012b04f0fe92c470cf1789fb101))
* **ghidra:** stop dereferencing the removed error payload in address verification ([b80bd2d](https://github.com/morluto/rea/commit/b80bd2db966731fd3cfddfff7e92704053dbe955))
* **ghidra:** stop dereferencing the removed error payload in address verification ([59fbaa2](https://github.com/morluto/rea/commit/59fbaa2d33359216534407f99f49705ac04a3426))
* **ghidra:** use dot-free private session paths ([c3fc6c3](https://github.com/morluto/rea/commit/c3fc6c3aedc202e8ade015c4039a63e9f91cac6d))
* **hopper:** keep the OS error when the FAT64 source cannot be reopened ([9f5dc52](https://github.com/morluto/rea/commit/9f5dc52be8420fb5e874595d63312bf80d07a3a2))
* **hopper:** reserve Linux demo application before launch ([#1158](https://github.com/morluto/rea/issues/1158)) ([33d5ae0](https://github.com/morluto/rea/commit/33d5ae0b52b8684634ecf14d4e9469968c69d462))
* **javascript:** allow cancellation during semantic graph commitment ([#1218](https://github.com/morluto/rea/issues/1218)) ([9405bd6](https://github.com/morluto/rea/commit/9405bd660def9946afaa5fcc1d99921a816911bf))
* **javascript:** classify application input selection failures by cause ([fe5291e](https://github.com/morluto/rea/commit/fe5291e9166977a6ebbfa6ffcf7850af57192b34))
* **javascript:** classify application input selection failures by cause ([0a14bbb](https://github.com/morluto/rea/commit/0a14bbbf05e0e61c98e06326fe7136e52fa4fb3c))
* **javascript:** keep Wakaru version stderr out of the refusal message ([6489d58](https://github.com/morluto/rea/commit/6489d58851d055fd7ce621000d960bb42a0e4ce0))
* **javascript:** match source-map originals that name parent directories ([#1215](https://github.com/morluto/rea/issues/1215)) ([889fb37](https://github.com/morluto/rea/commit/889fb374df0f8986f49e9d61b0fefd536327f781))
* **javascript:** omit self-referential static references with disclosure ([#1157](https://github.com/morluto/rea/issues/1157)) ([b620e2a](https://github.com/morluto/rea/commit/b620e2a2bdcf3683b494d137bc409813735d5572))
* **javascript:** preserve alias and container uncertainty ([73e98b2](https://github.com/morluto/rea/commit/73e98b2516dd792ea7b510aeed6b71f384bea21d))
* **javascript:** preserve graphs with async chunk self-references ([#1152](https://github.com/morluto/rea/issues/1152)) ([7220166](https://github.com/morluto/rea/commit/72201668ed88c2cc822a07c08cf35a1e5ba88f35))
* **javascript:** preserve property paths and uncertain slot presence ([475a0f8](https://github.com/morluto/rea/commit/475a0f84dac63d710e032bc7f731c1a3bda624ec))
* **javascript:** reject encoded separators joined by HTML URL whitespace ([2ddd945](https://github.com/morluto/rea/commit/2ddd9456cd405f081784a4b3cb02cb77cd90fbd6))
* **javascript:** reject encoded separators joined by HTML URL whitespace ([fb57c86](https://github.com/morluto/rea/commit/fb57c8643fb8b4733cbac9090ef58fd13a3b5347))
* **javascript:** report located sources with differing digests as modified ([#1216](https://github.com/morluto/rea/issues/1216)) ([01174c4](https://github.com/morluto/rea/commit/01174c4a81fea109ae712ea1a746a83996f928ac))
* **javascript:** resolve HTML script URLs after URL whitespace and percent decoding ([d601b80](https://github.com/morluto/rea/commit/d601b8016eaeb2955cea4e4c0aca10d17e7d12a7))
* **javascript:** resolve HTML script URLs after URL whitespace and percent decoding ([502528c](https://github.com/morluto/rea/commit/502528c58df54c7b34eefdb5837f36e58f473405)), closes [#1236](https://github.com/morluto/rea/issues/1236)
* **javascript:** resolve package exports targets only to the exact file ([#1181](https://github.com/morluto/rea/issues/1181)) ([2a620c0](https://github.com/morluto/rea/commit/2a620c06cdcaa32844c4a80aeb3df1793f1ce09e)), closes [#1174](https://github.com/morluto/rea/issues/1174)
* keep the Ghidra session root free of dot-prefixed path elements ([a8b8288](https://github.com/morluto/rea/commit/a8b8288396cf2e053db768ef03f4db756aa8f71e))
* **managed:** preserve literal library names during native matching ([81b70bc](https://github.com/morluto/rea/commit/81b70bc358031686c9d7afd049f21719c67a9525))
* **managed:** separate metadata and signature completeness ([2f02eff](https://github.com/morluto/rea/commit/2f02eff9887fc715c33f5d8770a6e6191ba70ca9))
* **mcp:** advertise input patterns without look-around ([1f099a6](https://github.com/morluto/rea/commit/1f099a6fc00b08fb0283dcabc5a238025d4c4c8b))
* **mcp:** advertise input patterns without look-around ([a8701ea](https://github.com/morluto/rea/commit/a8701eaf489692449739d5b2490502b1a14951c5)), closes [#1282](https://github.com/morluto/rea/issues/1282)
* **mcp:** deliver tool errors within advertised schema contracts ([da606ff](https://github.com/morluto/rea/commit/da606ff77718d9a3b10426fcf68c098138e6dcfa)), closes [#1261](https://github.com/morluto/rea/issues/1261)
* **mcp:** deliver typed errors without invalid structured output ([#1277](https://github.com/morluto/rea/issues/1277)) ([7e96f25](https://github.com/morluto/rea/commit/7e96f25f8b1380a13a086a68f8d5a70380468151))
* **mcp:** emit portable Unicode NUL patterns ([#1230](https://github.com/morluto/rea/issues/1230)) ([aa5750c](https://github.com/morluto/rea/commit/aa5750c263632d98d626c5ca3b985bb1519d2395))
* **mcp:** measure tool errors against their text-only delivery ([fe34ec2](https://github.com/morluto/rea/commit/fe34ec2ef3e2968eeb06f64a1a0fdb8b825f56c4))
* **mcp:** measure tool errors against their text-only delivery ([7b51121](https://github.com/morluto/rea/commit/7b51121f7cee21a5938f10ac3b5762e0bb41a58d))
* **mcp:** only recommend exporting retained evidence ([5f749c2](https://github.com/morluto/rea/commit/5f749c2096af2617d4b6b387ff19c13001af8e54))
* name host and tool requirements in optional adapter refusals ([68cb02f](https://github.com/morluto/rea/commit/68cb02fe8b123b9a0778c0065c13a15bcf0e577d))
* name host and tool requirements in optional adapter refusals ([170d0bf](https://github.com/morluto/rea/commit/170d0bf9e2d45b2512ad556c02f31bdc81ea03ca))
* **native:** distinguish batch selectors from resolved entries ([13c3b68](https://github.com/morluto/rea/commit/13c3b68730df80330fd867d921dea38770d5f880))
* **native:** distinguish batch selectors from resolved entries ([bfaa5a6](https://github.com/morluto/rea/commit/bfaa5a6c2c0ddc9e6fcf16cd11ad06f24db174a2))
* **native:** name the CLI flag that selects another plist ([9b69503](https://github.com/morluto/rea/commit/9b6950373cfaa1a2c0d28287bfadd4a421afb9e9))
* **native:** name the plist selection that works when Info.plist is missing ([5612496](https://github.com/morluto/rea/commit/5612496f6d34a462dcd0fb69fa38337592e2f72d))
* **native:** name the plist selection that works when Info.plist is missing ([a6fdf42](https://github.com/morluto/rea/commit/a6fdf426bd98c8cf7b7a7f589208d3193784062f))
* **native:** refuse truncated executable headers at target admission ([d39a450](https://github.com/morluto/rea/commit/d39a450bdfac425962c3a6a6f47b45600057a230))
* **native:** refuse truncated executable headers at target admission ([0b04d38](https://github.com/morluto/rea/commit/0b04d384cca4f22f271d60bcfe67f79cab89c8de)), closes [#1189](https://github.com/morluto/rea/issues/1189)
* **process:** apply one timeout rule to both execFileOutput modes ([3d32819](https://github.com/morluto/rea/commit/3d328193d69a63a355644c51bfb70f524d99bca9))
* **process:** await cleanup on CLI and MCP cancellation ([f6fe575](https://github.com/morluto/rea/commit/f6fe575094658e99ced78d45f385633fbfaaae32))
* **process:** keep ports before a chunk-final period ([184ed97](https://github.com/morluto/rea/commit/184ed970b9021552a5454ced20d202d10cabcbb8))
* **process:** localize capture truncation diagnostics ([#1284](https://github.com/morluto/rea/issues/1284)) ([33bf585](https://github.com/morluto/rea/commit/33bf585185ffcaea63d658e2d3145c900a680485))
* **process:** normalize ports that end a sentence ([098d769](https://github.com/morluto/rea/commit/098d76900effdbc682b0f97bcde7f8711380ecea))
* **process:** normalize ports that end a sentence ([db98a51](https://github.com/morluto/rea/commit/db98a51dd1750b09b3905e18efac526f7ebf90f7))
* **process:** preserve numeric output and original PTY evidence ([c5c75c3](https://github.com/morluto/rea/commit/c5c75c38c3a4ff0153513b8f8ad600d8a5bacc09))
* **process:** preserve numeric output and original PTY evidence ([00d8e44](https://github.com/morluto/rea/commit/00d8e44cbf82caa51709c2e0857fbaa69ea329b7))
* **process:** preserve unknown filesystem absence in partial captures ([c8544b1](https://github.com/morluto/rea/commit/c8544b1574a32838da6d4ed40f2b72582edb60dd))
* **process:** refuse malformed timeouts for stoppable commands ([136d4aa](https://github.com/morluto/rea/commit/136d4aab18d822f0f908096b8acfac556ef1873b))
* **process:** refuse malformed timeouts for stoppable commands ([59c91c8](https://github.com/morluto/rea/commit/59c91c88fe88210b4b22b9f1365a16567513da4a))
* **process:** require current captures and preserve cleanup failures ([2a77469](https://github.com/morluto/rea/commit/2a7746998d47446c4db6d4f524e0f183d6803f3f))
* **process:** retain known events from incomplete captures ([5eb0049](https://github.com/morluto/rea/commit/5eb0049a9f502b404f30e48c3fe3430a942bb0b5))
* **process:** stop cancelled Swift helper builds before removing their files ([cf41561](https://github.com/morluto/rea/commit/cf415619cadcfcb18cda59a54b26c9d164f750a4))
* **process:** stop cancelled Swift helper builds before removing their files ([c717204](https://github.com/morluto/rea/commit/c7172047951e7dbb9df58b57ff1b43ac9bd47909)), closes [#1173](https://github.com/morluto/rea/issues/1173)
* **process:** stop timed-out commands with the caller's stop signal ([4b38d18](https://github.com/morluto/rea/commit/4b38d1899566089d19b9fd137202f7d86b62fc6f))
* **process:** stop timed-out commands with the caller's stop signal ([063de50](https://github.com/morluto/rea/commit/063de5014f19e85c38b6bec5984de4f38e71adaa))
* **process:** treat non-ASCII letters as port continuations ([ad813e4](https://github.com/morluto/rea/commit/ad813e473b094ab0d3ab30798b7d252e2f4beb94))
* **process:** validate terminal byte totals against retained frames ([69833fb](https://github.com/morluto/rea/commit/69833fb0d0fe9b320b5745a992822342f2c54a92))
* **process:** validate terminal byte totals against retained frames ([39eb058](https://github.com/morluto/rea/commit/39eb0587c95ad028bb961c539ad1f326a1e8d81c))
* **providers:** preserve observations and primary cleanup failures ([0696bde](https://github.com/morluto/rea/commit/0696bde2660bb5d6538d8c01da15aa023312aa9f))
* **reference:** represent unreadable symlink targets explicitly ([b7b4333](https://github.com/morluto/rea/commit/b7b433370310c3ffe33d5027d8393151d5e862da))
* restore caching, preserve failures, and verify fixture claims ([#1211](https://github.com/morluto/rea/issues/1211)) ([27a9cea](https://github.com/morluto/rea/commit/27a9ceade7232c1c9a24dc7d454ae060948183a1))
* **server:** report 2025-era client identity and features in binary_session ([e6abaef](https://github.com/morluto/rea/commit/e6abaefbbc2bd81a6be34cbe71b87be801158c16))
* **server:** report 2025-era client identity and features in binary_session ([b8312fa](https://github.com/morluto/rea/commit/b8312fa8d184ba9f422d1f5592fb41e49811544a)), closes [#1167](https://github.com/morluto/rea/issues/1167)
* **session:** require an open target for session-bound native and artifact tools ([d8e314c](https://github.com/morluto/rea/commit/d8e314cb24e7a4a494347e45474234e0aad74ad1))
* **session:** require an open target for session-bound native and artifact tools ([cf77d07](https://github.com/morluto/rea/commit/cf77d073fc06ab95ce4181c30d68b1346e990b64)), closes [#1166](https://github.com/morluto/rea/issues/1166)
* **session:** retain failed provider cleanup for lifecycle retries ([#1260](https://github.com/morluto/rea/issues/1260)) ([24a3aa0](https://github.com/morluto/rea/commit/24a3aa08d1f69e25b441f086300ba3082d860a35))
* **setup:** keep Codex TOML comments when adding or removing REA ([f5539cf](https://github.com/morluto/rea/commit/f5539cfc2f6c0daf6c275fc97f3351e2cf89b2c3))
* **setup:** keep Codex TOML comments when adding or removing REA ([e9c48a6](https://github.com/morluto/rea/commit/e9c48a61e4c2c05c5b77ef4a815c5b2a65a9337e)), closes [#1163](https://github.com/morluto/rea/issues/1163)
* **setup:** preserve initial backups and Codex comments ([#1204](https://github.com/morluto/rea/issues/1204)) ([6051cb2](https://github.com/morluto/rea/commit/6051cb2c0c723d88dc43ee5ef8a96971bf84d49e))
* **setup:** stop remaining uninstall removals after a client fails ([fd975c7](https://github.com/morluto/rea/commit/fd975c75fa353840e6e887232ca68496cf8705ea))
* **setup:** stop uninstall before removals when a client config is unsafe ([4fb2f3e](https://github.com/morluto/rea/commit/4fb2f3e6ed0233505eada3cddeeff0ea0bfc6fe5))
* **setup:** stop uninstall before removals when a client config is unsafe ([5cc841d](https://github.com/morluto/rea/commit/5cc841d5c154f692bdc257e106cc4b212dc19dc0)), closes [#1164](https://github.com/morluto/rea/issues/1164)
* **snapshot:** report query workflow and Evidence counts separately ([04aef6d](https://github.com/morluto/rea/commit/04aef6df331634238cfc61f320ba4a4e720750a4))
* **snapshot:** report query workflow and Evidence counts separately ([0e77953](https://github.com/morluto/rea/commit/0e779533a9108a550b4d10dcb3920f91c7d48989))
* **website:** clarify Android host and JDK requirements ([5691606](https://github.com/morluto/rea/commit/5691606aa948bddc641e3ecbccf5375a12b65924))
* **website:** identify publication verifier requests ([e6905c1](https://github.com/morluto/rea/commit/e6905c18e09c41e04525fb1a84575483df789204))
* **windows:** retain runtime authority after cleanup failure ([af7a439](https://github.com/morluto/rea/commit/af7a43963351c655eb86197bf52ae798a04e9c22))
* **windows:** retain unsettled jobs for cleanup retry ([76b214e](https://github.com/morluto/rea/commit/76b214e45fa05fe723e216894327185b9b4e6f53))


### Performance Improvements

* **mcp:** share repeated output schema definitions. ([441813c](https://github.com/morluto/rea/commit/441813c0708dbee82ef554c91e973ae02964bf2e))

* **hopper:** resolve string search records once per query ([#1229](https://github.com/morluto/rea/issues/1229)) ([9426c3f](https://github.com/morluto/rea/commit/9426c3f1bbb94711d8b33097e604b9b8ed853b5e))
* **mcp:** reuse input schemas without losing caller guidance ([#1162](https://github.com/morluto/rea/issues/1162)) ([e1afbc1](https://github.com/morluto/rea/commit/e1afbc1914cc7ff90265313e942f34ea4a58a4fc))
* **snapshot:** avoid redundant result copies and serialization ([552634d](https://github.com/morluto/rea/commit/552634d634655a722b2204cfbc4b29f6d442c294))
* **snapshot:** avoid redundant result copies and serialization ([569d2bc](https://github.com/morluto/rea/commit/569d2bc6b9f600114267a4c69f8400393ea1bc2f))


### Code Refactoring

* **domain:** remove obsolete comparison representations ([5510b27](https://github.com/morluto/rea/commit/5510b27d7f863a3df26212fba4a59f8df0da3712))
* enforce canonical evidence and provider boundaries ([63bf914](https://github.com/morluto/rea/commit/63bf91405cf97b114a84f337fb1272d98a267999))
* remove forwarding exports and redundant aliases ([ad59531](https://github.com/morluto/rea/commit/ad59531a960a0c51ef6857fa1391270dda0fa7a4))
* **schemas:** share portable identifier and base64 patterns ([#1227](https://github.com/morluto/rea/issues/1227)) ([954badb](https://github.com/morluto/rea/commit/954badbaaadd24a210190ce3015e40c23d327567))


### Documentation

* add French README translation ([84094af](https://github.com/morluto/rea/commit/84094af54a4e0a6247445e59abff27bc4eca361b))
* add French README translation ([9664b2b](https://github.com/morluto/rea/commit/9664b2b101fe4ac334b2911f9210b50d58d90a89))
* celebrate 30,000 GitHub stars 🎉 ([6987cb0](https://github.com/morluto/rea/commit/6987cb066a5aa5e51480bb06a93a758e6f67cd1e))
* celebrate 30,000 GitHub stars 🎉 ([beca997](https://github.com/morluto/rea/commit/beca9977eb2b18fc7b9844cff0ca70004b6ff21a))
* clarify REA has no affiliated cryptocurrency or token ([#1214](https://github.com/morluto/rea/issues/1214)) ([c2d8146](https://github.com/morluto/rea/commit/c2d8146f94c7533eb87681c2405e93bdfef21b59))
* explain 6.2 contract and saved-data migration ([#1304](https://github.com/morluto/rea/issues/1304)) ([c267e99](https://github.com/morluto/rea/commit/c267e9922751c03df312655ebd623de1b480215c))
* **ghidra:** explain supported heap and CPU controls ([#1278](https://github.com/morluto/rea/issues/1278)) ([0c6852b](https://github.com/morluto/rea/commit/0c6852b392b34319a6fd2c6dffcac10cee51ab94)), closes [#1255](https://github.com/morluto/rea/issues/1255)
* keep the 30k milestone in Star History ([#1217](https://github.com/morluto/rea/issues/1217)) ([c399670](https://github.com/morluto/rea/commit/c399670653884673158f314ed38260aef74da593))
* require focused brittleness cleanup and executable examples ([d6832c3](https://github.com/morluto/rea/commit/d6832c3632847cf3e62d4082b4b8b8d9af554633))
* thank feature request contributors ([9db1fd0](https://github.com/morluto/rea/commit/9db1fd0bd7b17ed1dd21b9c72dabfa4ec6c23a3f))
* **website:** continue the Calculator example with reconstruction ([4578647](https://github.com/morluto/rea/commit/4578647c59a7487bce597a65be6eab8be0412e84))
* **website:** continue the Calculator example with reconstruction ([18a1e8c](https://github.com/morluto/rea/commit/18a1e8cd0efe14c06fd14aabe0c318d2ae390f78))
* **website:** explain SEO maintenance and indexing follow-up ([bb8ff2c](https://github.com/morluto/rea/commit/bb8ff2cfba638ee3a77f951c01e98340c757f525))
* **website:** introduce the worked homepage examples ([f6f5c16](https://github.com/morluto/rea/commit/f6f5c160979624cdcb33928f1a77cf000de403d4))
* **website:** invite deeper projects and reader feedback ([3fb9ffa](https://github.com/morluto/rea/commit/3fb9ffaa4d67685412873cbd3101c64fabbeaff3))


### Tests

* **apple:** verify compiled Mach-O root occurrence facts ([#1300](https://github.com/morluto/rea/issues/1300)) ([4bb4c6f](https://github.com/morluto/rea/commit/4bb4c6fe6d34525c7665a9d38b584b026dd5cdd9))
* **artifacts:** assert asset-catalog target refusal only on macOS ([44d5b4b](https://github.com/morluto/rea/commit/44d5b4b25e0831769c1bd4e5426ef498d0bd3c74))
* **artifacts:** pin per-occurrence roles for direct Mach-O roots and shared bytes ([701d90a](https://github.com/morluto/rea/commit/701d90aba48aaf4f23e1a73e46ebf9968fb85293))
* **artifacts:** pin per-occurrence roles for direct Mach-O roots and shared bytes ([b9e29c5](https://github.com/morluto/rea/commit/b9e29c52d483704c64cd88f87eaa117066288602)), closes [#1234](https://github.com/morluto/rea/issues/1234) [#1235](https://github.com/morluto/rea/issues/1235)
* **artifacts:** read /bin/ls slice layout from its FAT table ([#1223](https://github.com/morluto/rea/issues/1223)) ([c89b3a0](https://github.com/morluto/rea/commit/c89b3a00dce8df36ddb696b59c80e1adc6aceac1))
* **artifacts:** verify compiled Mach-O roles and permissions ([4bb4c6f](https://github.com/morluto/rea/commit/4bb4c6fe6d34525c7665a9d38b584b026dd5cdd9))
* consolidate redundant assertions into boundary workflows ([b71a591](https://github.com/morluto/rea/commit/b71a591a60e3fa5333889e3cf97e05f4ae03c686))
* **ghidra:** preserve selected verification resource limits ([1c3766a](https://github.com/morluto/rea/commit/1c3766a8bcc8a2b6af679cdaa92a73fec42b3372))
* **ghidra:** size oversized annotations for canonical delivery ([1e34197](https://github.com/morluto/rea/commit/1e341973cfad1dbf06755f3a086ffc23d42a723c))
* **ghidra:** use host-native absolute session root fixtures ([1e83d27](https://github.com/morluto/rea/commit/1e83d270c2098b1bcb59591698a257a05d2296fc))
* **javascript:** expect the invalid input_path code in the streamed CLI failure test ([d186ca7](https://github.com/morluto/rea/commit/d186ca7e41928fc2748de2631f5cb43115776571))
* **mcp:** read bundle failures from public error content ([69c3b32](https://github.com/morluto/rea/commit/69c3b32a21c90ea96194fb695f7b58992e8b3714))
* **mcp:** read typed errors in canonical Evidence regressions ([fd46cff](https://github.com/morluto/rea/commit/fd46cff017f0110aaab1216764cf01a71b341766))
* **mcp:** validate public error diagnostics in acceptance workflows ([09058eb](https://github.com/morluto/rea/commit/09058ebc4a68c76d865a92dbddb65811ba8344f7))
* **native:** assert batch identity in production registration ([933fcb3](https://github.com/morluto/rea/commit/933fcb33c1fa1eae109228b89c1200abb7745eb8))
* **native:** build the .app fixture executable with a complete Mach-O header ([facaae8](https://github.com/morluto/rea/commit/facaae865af243656ab8f557aeb42f5909748f2b))
* **process:** check malformed capture choices concurrently ([6020a0b](https://github.com/morluto/rea/commit/6020a0b3683ce16e1441963473605f870c247e29))
* **process:** check malformed capture choices concurrently ([48de11c](https://github.com/morluto/rea/commit/48de11ce2e5af9810fc97d1c2f89df56bf3a3d4d))
* remove duplicate workflow examples and self assertions ([d6d1cd2](https://github.com/morluto/rea/commit/d6d1cd248506015b59a2abdbbb84e3dbd02388fc))


### Continuous Integration

* **website:** allow explicitly requested Pages-only publication ([796b65e](https://github.com/morluto/rea/commit/796b65e1cd15f3cf819396716320db007655ee3f))
* **website:** allow explicitly requested Pages-only publication ([864160d](https://github.com/morluto/rea/commit/864160d8858fad3c0afebff81c31b090a1ebf823))
* **website:** allow explicitly requested Pages-only publication ([#1205](https://github.com/morluto/rea/issues/1205)) ([796b65e](https://github.com/morluto/rea/commit/796b65e1cd15f3cf819396716320db007655ee3f))
* **website:** publish Cloudflare and Pages from one artifact ([761881c](https://github.com/morluto/rea/commit/761881cec33b18d7228bae5e2093e5d44b96ceb1))

## [6.1.0](https://github.com/morluto/rea/compare/rea-agents-6.0.0...rea-agents-6.1.0) (2026-10-09)


### ⚠ BREAKING CHANGES

* **hopper:** Hopper regex mode uses ECMAScript Unicode syntax instead of Python re. Matching runs in a cancellable worker with a five-second deadline; literal mode keeps Unicode casefold matching.
* **hopper:** remove set_current_document. Use open_binary to switch targets; document arguments are scoped to the active target.

### Features

* **clients:** register Grok Build and Grok Bot during setup ([#1134](https://github.com/morluto/rea/issues/1134)) ([08561e0](https://github.com/morluto/rea/commit/08561e0eb7a4a01a256f3693a97061fbea7fb8fa))
* **ghidra:** make the startup deadline configurable ([#974](https://github.com/morluto/rea/issues/974)) ([d84bc8f](https://github.com/morluto/rea/commit/d84bc8f11abd6cbf5612daf5c8f7e1805d23c16e))
* **website:** add GitHub link with live star count ([2f59287](https://github.com/morluto/rea/commit/2f59287f1a1794a68102a45c61cc657659fa5de6))


### Bug Fixes

* **analysis:** bind overview document identity to the active target ([#1094](https://github.com/morluto/rea/issues/1094)) ([81b5104](https://github.com/morluto/rea/commit/81b51042767ad75310bad1a7a9faf954339841c0))
* **analysis:** resolve procedure identities and preserve literal queries ([d830cb7](https://github.com/morluto/rea/commit/d830cb79b305e6d4d255f8080de69ca668cbe0af))
* **android:** report actual provider readiness ([c715af8](https://github.com/morluto/rea/commit/c715af80587f808de816d3add6a6f989437ab66a))
* **android:** report startup and selector failure causes ([6c13fc8](https://github.com/morluto/rea/commit/6c13fc8e0a318ebe7be6b038089b350d99f8e286))
* **apple:** account for repeated archive projections ([e1df5e8](https://github.com/morluto/rea/commit/e1df5e85551125b27ef0debb7573de5507b149e1))
* **apple:** budget Interface Builder decoding and projection ([dbcf8c3](https://github.com/morluto/rea/commit/dbcf8c33915d924fdbc881bf2cf9676587f3b96f))
* **apple:** classify empty dyld settings by consumer semantics ([#1110](https://github.com/morluto/rea/issues/1110)) ([fe297e5](https://github.com/morluto/rea/commit/fe297e56e804130dd49cc0a95fcf2d115c183ae3))
* **apple:** decode bundle plist bytes before executable lookup ([d575a73](https://github.com/morluto/rea/commit/d575a7340bb19b84733c79b14de9f4df7181c6b3))
* **apple:** decode Interface Builder XML byte encodings ([#1095](https://github.com/morluto/rea/issues/1095)) ([f8e143a](https://github.com/morluto/rea/commit/f8e143a3bcd20ddcc0d76d90e73e238d456fe5a3))
* **apple:** derive dispatch coverage from located decode facts ([488f448](https://github.com/morluto/rea/commit/488f448ae27fd62904967ec1e0ab072e834a9822))
* **apple:** keep skipped catalog entries from reading as absence ([a079af2](https://github.com/morluto/rea/commit/a079af297bb454417dfd3d89b0037397554ad83e))
* **apple:** report apps without asset catalogs as empty inventories ([e2f0378](https://github.com/morluto/rea/commit/e2f03786f496ed742572acd87f47270c958171ec))
* **apple:** report apps without asset catalogs as empty inventories ([79e5a39](https://github.com/morluto/rea/commit/79e5a3923db896323c0491e31004214856529b74))
* **apple:** report missing keyed archive hierarchy references ([#1104](https://github.com/morluto/rea/issues/1104)) ([3b2ec69](https://github.com/morluto/rea/commit/3b2ec69c54fc9cf65bf8441edbb96e9619c3a37e))
* **apple:** validate dylib candidates and preserve search uncertainty ([#1100](https://github.com/morluto/rea/issues/1100)) ([7914e36](https://github.com/morluto/rea/commit/7914e36ab9adbbf591a6e1f3fafcb2e17f55d667))
* **apple:** validate physical slices and dylib platform compatibility ([15f92f2](https://github.com/morluto/rea/commit/15f92f298891c8b16d7d13c78cb6ca66cb90cd85))
* **application:** budget bridge candidate projection by bytes ([3d450a2](https://github.com/morluto/rea/commit/3d450a29fc91cef3e06ffce9a925ac70dcb24272))
* **artifacts:** preserve keyed archive integer precision ([4034883](https://github.com/morluto/rea/commit/4034883e9860a97edee03260fab59f9229debfa6))
* **artifacts:** report keyed-archive selection mistakes as invalid input ([5a55d5b](https://github.com/morluto/rea/commit/5a55d5b1c6aefb4a4e5df63ec43b7e2fc0a7d385))
* **artifacts:** report keyed-archive selection mistakes as invalid input ([25fb6d3](https://github.com/morluto/rea/commit/25fb6d32a325d88bb0f4e05e16f5f82e4f91c5ca))
* **artifacts:** retain failed DMG cleanup state and diagnostics ([#1103](https://github.com/morluto/rea/issues/1103)) ([4bb056b](https://github.com/morluto/rea/commit/4bb056bbb5b735e214ed8d725aa3de1c06fb0dc9))
* **browser:** advertise zero-based units for runtime source coordinates ([#1085](https://github.com/morluto/rea/issues/1085)) ([6218d28](https://github.com/morluto/rea/commit/6218d289e241715d0868004caafe15b5c4758450))
* **browser:** bind correlated replies to their selected session ([96d3caf](https://github.com/morluto/rea/commit/96d3cafb0725881b6cdab0e2185104957dc69f71))
* **browser:** bound aggregate source-map decoding before expansion ([f983c71](https://github.com/morluto/rea/commit/f983c718c33789ee40aec43f84315f6b53e95bde))
* **browser:** bound script metadata and preserve omissions ([faf209e](https://github.com/morluto/rea/commit/faf209e50d9faab03a185c1f044de3582552d11e))
* **browser:** bound source-map fetches and retain predecessor requests ([eaf5734](https://github.com/morluto/rea/commit/eaf57340831a753faec58246290f9502d159b6b1))
* **browser:** compose nested source-map column offsets ([#1109](https://github.com/morluto/rea/issues/1109)) ([8b08ec0](https://github.com/morluto/rea/commit/8b08ec0af936405fd20db25f941e2ae6318c5145))
* **browser:** keep initiator callsites out of script coordinate guidance ([#1096](https://github.com/morluto/rea/issues/1096)) ([3c157b4](https://github.com/morluto/rea/commit/3c157b4ec6297e6737bd3c2ec3dc520c7403402f))
* **browser:** normalize selected script manifest roots on Windows ([#1078](https://github.com/morluto/rea/issues/1078)) ([b49beb4](https://github.com/morluto/rea/commit/b49beb42d7a97f73d052a27fb99673b1bd0d3d39))
* **browser:** preserve captures when response bodies are unavailable ([96af2fa](https://github.com/morluto/rea/commit/96af2fa7444a3777d51ff46202ef563146929dbd))
* **browser:** preserve command failures and reject malformed replies ([6b92002](https://github.com/morluto/rea/commit/6b92002597d34555c32ebf24b9db6e4c17c0a08d))
* **browser:** treat module-import initiator positions as script positions ([ae0630a](https://github.com/morluto/rea/commit/ae0630a619ee2c98a68e65ca44bf0b93424e2f8e))
* **browser:** treat module-import initiator positions as script positions ([99d31ee](https://github.com/morluto/rea/commit/99d31ee24ad060babace9eca3325858418e0f55a))
* **browser:** validate and bound source-map evidence ([0a0174b](https://github.com/morluto/rea/commit/0a0174b9ac8a73b61094e857a2950f4e5a06f544))
* **build:** exclude the test-only generated catalog from packages ([#1116](https://github.com/morluto/rea/issues/1116)) ([d1c904b](https://github.com/morluto/rea/commit/d1c904bac7977d44b06bf2f823587baedcc88b9e))
* **build:** make catalogs and packaged skills generated outputs ([#1086](https://github.com/morluto/rea/issues/1086)) ([e613405](https://github.com/morluto/rea/commit/e6134056cf519410160a196363f8a04f0729324e))
* **capture:** retain Electron observations and HAR resource failures ([44fd183](https://github.com/morluto/rea/commit/44fd18305fa5a8893ebb5b952099fdf45dbd6e55))
* **ci:** align diagnostic regressions and format merged changes ([67756da](https://github.com/morluto/rea/commit/67756dacc0d435a61d2d0c403412151769da028f))
* **ci:** restore generated shard inputs and cleanup assertions ([5f93b4b](https://github.com/morluto/rea/commit/5f93b4b125e78f088a2349a178e60f8c0af3e1a2))
* **cli:** accept exact native names through explicit selectors ([c313606](https://github.com/morluto/rea/commit/c3136064c7f8f72b2f6c6799ec41ea6424111bb7))
* **cli:** drive mcp doctor help from a single option schema ([b7d803d](https://github.com/morluto/rea/commit/b7d803dd10c7ef8bb73f81f5e893168af8ea86e6))
* **cli:** preserve blank JSON paths for input validation ([#1068](https://github.com/morluto/rea/issues/1068)) ([3dcb732](https://github.com/morluto/rea/commit/3dcb732da33f6ceef597506b14a4536f1c9aff96))
* **cli:** preserve web cancellation exit status ([1d9b96a](https://github.com/morluto/rea/commit/1d9b96a9c497694592137cf95bea2af0a190abe7))
* **cli:** support MCP doctor help ([a69b833](https://github.com/morluto/rea/commit/a69b8337ab38707aaad2ac2fedb652f05afeb71c))
* **contracts:** preserve local inputs and comparison uncertainty ([70e8a8f](https://github.com/morluto/rea/commit/70e8a8f86060496452ccbc1a49b39822efef4113))
* **docs:** validate translated links to canonical product facts ([34f7c4f](https://github.com/morluto/rea/commit/34f7c4fd661e07db66c560a4d54272b0163a52b6))
* **domain:** order canonical paths by code point, not UTF-16 unit ([#1034](https://github.com/morluto/rea/issues/1034)) ([b5c2954](https://github.com/morluto/rea/commit/b5c2954ad67f0280732df043d5d9702f3d202819))
* **domain:** preserve prototype-named JSON members through Evidence boundaries ([#1049](https://github.com/morluto/rea/issues/1049)) ([40e18b2](https://github.com/morluto/rea/commit/40e18b2e37f2be11f452606c2d875981b03ad03e))
* **domain:** reject excessive JSON depth with actionable diagnostics ([#1029](https://github.com/morluto/rea/issues/1029)) ([bfbfc73](https://github.com/morluto/rea/commit/bfbfc7330aa7175018de04f1d099b8d4aeec3bd1))
* **electron:** bound hook retention and report dropped coverage ([02d0702](https://github.com/morluto/rea/commit/02d07027617a5df014f92a351aa9418aade6f06f))
* **evidence:** name the failed constraint when a bundle is rejected ([82a1a52](https://github.com/morluto/rea/commit/82a1a525d7aa725d939926ba953434fbf5db0ab0))
* **evidence:** name the failed constraint when a bundle is rejected ([cf96ceb](https://github.com/morluto/rea/commit/cf96ceb2119f52f61a621d2a790b7c8804c65595))
* **evidence:** report missing evidence files instead of permission advice ([e8b92a4](https://github.com/morluto/rea/commit/e8b92a40c003a5e6ce3cefe4ad18392d39759653))
* **evidence:** report missing evidence files instead of permission advice ([89252f1](https://github.com/morluto/rea/commit/89252f1f35de91494bd49460b1645d8c09cc6d33))
* **evidence:** require a complete record before the single-record hint ([38bbb65](https://github.com/morluto/rea/commit/38bbb656da2659088e30a1ca3e4434b2f65bab32))
* **firmware:** reject malformed UTF-8 producer reports ([4a45c14](https://github.com/morluto/rea/commit/4a45c14742e6868f687cead2ddf736c3f7c49acd))
* **ghidra:** admit Linux arm64 with matching native tools ([3e598b2](https://github.com/morluto/rea/commit/3e598b2d38a728cd9fd4a359741500a021ba9d3a))
* **ghidra:** harden location resolution and provider lifecycle ([1f5be75](https://github.com/morluto/rea/commit/1f5be750bced759339183945488cea352b18f28b))
* **ghidra:** make qualified function renames idempotent ([4458128](https://github.com/morluto/rea/commit/4458128a845c1448140b44d6e62d6ccfe611d37c))
* **ghidra:** parse long procedure selectors without recursion ([480b16b](https://github.com/morluto/rea/commit/480b16b9c151e1d4bfbca8b49a0668d74ceaa400))
* **ghidra:** preserve function references and snapshot boundaries ([84a17d5](https://github.com/morluto/rea/commit/84a17d55199b1b46493aea6bf4e41029a3b200fc))
* **ghidra:** preserve POSIX runtime paths with spaces ([80c3d36](https://github.com/morluto/rea/commit/80c3d36dfa2597f34fdeb69e0ba75277ee50c85c))
* **ghidra:** preserve source failures and snapshot ownership ([704fa76](https://github.com/morluto/rea/commit/704fa7699ca183d5d5e0518a6fcdbb953ec35a10))
* **ghidra:** preserve Unicode boundaries without breaking sessions ([bef234d](https://github.com/morluto/rea/commit/bef234d6ce63cd296a654400443fcdbbcd44d7de))
* **ghidra:** recover regex stack exhaustion without losing annotations ([bc4aa46](https://github.com/morluto/rea/commit/bc4aa46d7c3960a1f325523e48aed2089b176e84))
* **ghidra:** reject address truncation before reads and edits ([dcae3c6](https://github.com/morluto/rea/commit/dcae3c6c148582d235f5650aace6f9744eeb153c))
* **ghidra:** resolve exact external function entries ([549effa](https://github.com/morluto/rea/commit/549effa056729e5f9239d9ed7864537a9c49e421))
* **hopper:** bind analysis to the active target and correct boundary contracts ([2f71375](https://github.com/morluto/rea/commit/2f71375efc517bb9e6f9800f8e8a6849766bc893))
* **hopper:** bind file mappings to verified source bytes ([82626c4](https://github.com/morluto/rea/commit/82626c4499a53c227187575d40a845fadd5318e2))
* **hopper:** diagnose MCP provider failures with stage, state, and request context ([#1044](https://github.com/morluto/rea/issues/1044)) ([5a67c7f](https://github.com/morluto/rea/commit/5a67c7fc540c494371de76dcdf353923656993d3))
* **hopper:** enforce caller-supplied request deadlines ([#1119](https://github.com/morluto/rea/issues/1119)) ([e8939ca](https://github.com/morluto/rea/commit/e8939ca2208bc41454b73b90a32418714e6a2969))
* **hopper:** isolate regex matching from the native API thread ([f201b04](https://github.com/morluto/rea/commit/f201b04fbbb29591b0d2bb3f3b24636526e4ec4e))
* **hopper:** load verified FAT64 slices with native Mach-O semantics ([0a49d5b](https://github.com/morluto/rea/commit/0a49d5bfb931124d3d398dfbd64e9f6ae8a01405))
* **hopper:** normalize native block endpoints and retain terminal evidence ([2847311](https://github.com/morluto/rea/commit/2847311a579ce2da4c8ded4d89fcdd01545e6da5))
* **hopper:** preserve launcher evidence on readiness timeout ([458771c](https://github.com/morluto/rea/commit/458771cb583e38b848b3d8c58595d163143ff50a))
* **hopper:** preserve native navigation and annotation semantics ([f2e22e1](https://github.com/morluto/rea/commit/f2e22e13a6956985bd65a2d75e4db7e3128cce81))
* **hopper:** preserve owned basic-block endpoint instructions ([#1118](https://github.com/morluto/rea/issues/1118)) ([329cf20](https://github.com/morluto/rea/commit/329cf206d1111c051733c7115cabff4b46722deb))
* **hopper:** preserve partial native call and string evidence ([2461702](https://github.com/morluto/rea/commit/246170238ebb8669a20b57b559b03cfc26ee1b8c))
* **hopper:** preserve typed string values and verify real searches ([7d7b3f9](https://github.com/morluto/rea/commit/7d7b3f961af2dc9b7572e91aaec29e6c4eccf9d5))
* **hopper:** report launcher failures before bridge timeout ([#1105](https://github.com/morluto/rea/issues/1105)) ([cd756b0](https://github.com/morluto/rea/commit/cd756b07d5b9c06e085d778e9f1c4fc9bd403219))
* **hopper:** resolve FAT loaders and original file coordinates ([35f1ddd](https://github.com/morluto/rea/commit/35f1ddd6bc77588b9971961cd70968a815aae266))
* **hopper:** validate annotation destinations and symbol extents ([b2d5bc1](https://github.com/morluto/rea/commit/b2d5bc110914f2ad42d17bc739d5f37c1b0f0a4d))
* **hopper:** verify lease cleanup and repair the macOS test lane ([#1111](https://github.com/morluto/rea/issues/1111)) ([b743bd2](https://github.com/morluto/rea/commit/b743bd20a0cbc39728e2e822fa75c013d87e1730))
* **inspector:** bound retained metadata and preserve cancellation ([e714fb0](https://github.com/morluto/rea/commit/e714fb027afdf11bfbb0838722523d3fa9ebf244))
* **install:** guard empty prefix_args expansion on macOS Bash 3.2 under set -u ([#1061](https://github.com/morluto/rea/issues/1061)) ([68b9fa4](https://github.com/morluto/rea/commit/68b9fa489b0c07f580633785ec61c17fa20b5083))
* **javascript:** bound primitive string growth and repeated evaluation ([4a1837d](https://github.com/morluto/rea/commit/4a1837d9d52b1a6454469e2dc63eeb8d716fb296))
* **javascript:** bound semantic expansion and resolve lexical receivers ([16f4609](https://github.com/morluto/rea/commit/16f4609d689445c05a0befc744fce7e72f7047ec))
* **javascript:** classify direct defaults and argv elements ([6495171](https://github.com/morluto/rea/commit/649517181268a0b729970b7cbbda15e04b199e32))
* **javascript:** honor cancellation before evidence publication ([#1098](https://github.com/morluto/rea/issues/1098)) ([cc0ee2e](https://github.com/morluto/rea/commit/cc0ee2edc60dda42d7b7cfb2c08e39b0b736b5e9))
* **javascript:** omit self-referential import edges with disclosure ([#1130](https://github.com/morluto/rea/issues/1130)) ([1d7115b](https://github.com/morluto/rea/commit/1d7115b7b470719a32e477ca3cbb681f0ad408b8))
* **javascript:** parse plain TypeScript artifact dialects ([#1102](https://github.com/morluto/rea/issues/1102)) ([3db4681](https://github.com/morluto/rea/commit/3db46813f80f84504c5b87c73a4bece82a8fdc5e))
* **javascript:** preserve HTML carriage return source ranges ([#1092](https://github.com/morluto/rea/issues/1092)) ([23862af](https://github.com/morluto/rea/commit/23862af1b57413e09abf394f6e4f8369f6355d5a))
* **javascript:** preserve lexical open and exact template semantics ([d6cc9ca](https://github.com/morluto/rea/commit/d6cc9ca3a6e92604c837f61c193baf5abedaabc8))
* **javascript:** preserve original BOM source coordinates ([#1093](https://github.com/morluto/rea/issues/1093)) ([83defc0](https://github.com/morluto/rea/commit/83defc054b69e94da888d70bb3b05d835e1bf74d))
* **javascript:** retain NodeNext artifact source facts ([#1087](https://github.com/morluto/rea/issues/1087)) ([c1b370c](https://github.com/morluto/rea/commit/c1b370ce0dfcbd5725cf6aebe23b022dfc75ac84))
* **javascript:** use Node legacy package entry fields ([1706005](https://github.com/morluto/rea/commit/170600541bf44f2a63731e8b3d42aae3cbb8d6b3))
* **managed:** bind inspection evidence to artifact identity ([73b09f4](https://github.com/morluto/rea/commit/73b09f4c5c511ce80baa0c89717181bbe0ecba8f))
* **managed:** match exact method bytes without decoded signatures ([17809ca](https://github.com/morluto/rea/commit/17809caacd0f44fcc7c1af42932ea655489d64ae))
* **mcp:** flatten root union input schemas ([#1062](https://github.com/morluto/rea/issues/1062)) ([6a7650e](https://github.com/morluto/rea/commit/6a7650e93cba9169baad95d2c52b11351ae39d0e))
* **mcp:** preserve retained evidence on oversized delivery ([0639a54](https://github.com/morluto/rea/commit/0639a541a3b712940119f59e8189bc962b267726))
* **mcp:** retain complete application results across response limits ([a1ed423](https://github.com/morluto/rea/commit/a1ed4232de635d4acc0dd9eb293e309a29d03e80))
* **mcp:** retain oversized errors before transport delivery ([b3f1b4e](https://github.com/morluto/rea/commit/b3f1b4e822aec5626d1952a88f50c7520dc265d3))
* **metadata:** stop schema changes churning generated skill evidence ([#1075](https://github.com/morluto/rea/issues/1075)) ([d52f66d](https://github.com/morluto/rea/commit/d52f66d62a93ec09cccdf53e64e3ccd24d16e520))
* **native:** bind signature observations to registered target versions ([#1099](https://github.com/morluto/rea/issues/1099)) ([c789af0](https://github.com/morluto/rea/commit/c789af04b76c0e76a522a5dece34f461288f5ecd))
* **native:** bound retained observations and preserve failure evidence ([7c32387](https://github.com/morluto/rea/commit/7c323870c2dcab78654ee7a80128b06affdf2bbe))
* **native:** preserve bridge failure types during cleanup ([1d0baa3](https://github.com/morluto/rea/commit/1d0baa352fc76d1760abbe29a3cc80fa17296916))
* **native:** resample tool identity for each invocation ([14b19a0](https://github.com/morluto/rea/commit/14b19a0b8a5af401212c552173e761eac53bfe46))
* **native:** share command supervision and retain failure output ([f2e9c49](https://github.com/morluto/rea/commit/f2e9c491ea00bf79d5665102d95a3339b63cfe4f))
* **native:** supervise LLDB and preserve bounded capture uncertainty ([915855e](https://github.com/morluto/rea/commit/915855e75ca3fe3b1b54978ace6bbe10d1973f64))
* **process:** avoid cold ownership helper deadline exhaustion ([#1139](https://github.com/morluto/rea/issues/1139)) ([65a809a](https://github.com/morluto/rea/commit/65a809a0da0555aa8eeafbc2ec2559517471be02))
* **process:** derive executable names from the capture host ([#1108](https://github.com/morluto/rea/issues/1108)) ([34cc925](https://github.com/morluto/rea/commit/34cc9259c1076a0d9575a87679befca692ec86c2))
* **process:** identify unknown live processes in cleanup diagnostics ([eb89a16](https://github.com/morluto/rea/commit/eb89a16d9bc51b65dcc75e05f8492de894320753))
* **process:** name the reason two captures cannot be compared ([#1080](https://github.com/morluto/rea/issues/1080)) ([eb69763](https://github.com/morluto/rea/commit/eb69763d27e29fe3247c008925016e4c73cb6abe))
* **process:** preserve observations after successful cleanup ([2af12a1](https://github.com/morluto/rea/commit/2af12a18a36bb80fb7d91ef4c8009212750daa0a))
* **process:** retain ownership after incomplete cleanup ([e2fc249](https://github.com/morluto/rea/commit/e2fc2493b6a59f0663495d277c0cfec1aeb25a7a))
* **process:** stabilize native capture and ownership prerequisites ([2b27515](https://github.com/morluto/rea/commit/2b2751547662f8cb142f96d91eff50388a1ecb31))
* **process:** stop failing captures on tokens macOS cannot expose ([#1057](https://github.com/morluto/rea/issues/1057)) ([5547c1e](https://github.com/morluto/rea/commit/5547c1e697af8c2e1c771abe5344d10b7c1cd340))
* **providers:** validate ELF versions and preserve probe cancellation ([8b01e0c](https://github.com/morluto/rea/commit/8b01e0cc8904b512b517b4471ef2150f40c98f0d))
* **release:** always bump minor for releases ([be783ef](https://github.com/morluto/rea/commit/be783efaba62dc76c5d8d42229869a32afdb302a))
* **release:** publish prereleases under the next npm tag ([bfb7776](https://github.com/morluto/rea/commit/bfb7776006303c6164dba2f22b8e81fdb7c20beb))
* **release:** publish reviewed release PR merges ([cdddfdd](https://github.com/morluto/rea/commit/cdddfddf495ffd172f62a6a801f7697fe502847e))
* **release:** recognize conventional titles in GitHub merge commits ([f5009ed](https://github.com/morluto/rea/commit/f5009ed55f081939409808870458162991f836ca))
* **release:** restore automatic release proposals on main ([acb3e0f](https://github.com/morluto/rea/commit/acb3e0f2e5b38a9c97df7ed78c8e6e5f38bfa08f))
* **release:** validate frozen checkpoint versions and breaking notes ([8a31508](https://github.com/morluto/rea/commit/8a31508c8958800364e255540ded1586298d7008))
* **release:** validate frozen checkpoint versions and breaking notes ([60825fb](https://github.com/morluto/rea/commit/60825fb44751c9482bdf4cafdac3599da7c82d45)), closes [#1063](https://github.com/morluto/rea/issues/1063)
* select Node legacy package entry fields for import and require ([#1035](https://github.com/morluto/rea/issues/1035)) ([1706005](https://github.com/morluto/rea/commit/170600541bf44f2a63731e8b3d42aae3cbb8d6b3))
* **session:** serialize snapshot lifecycle with admitted requests ([e44cb45](https://github.com/morluto/rea/commit/e44cb45908af8d3902e0db044e0cf7b86cdd7ed0))
* **setup:** launch Windows npx registrations through cmd.exe ([#1072](https://github.com/morluto/rea/issues/1072)) ([ef30343](https://github.com/morluto/rea/commit/ef30343154d64d78b620d41c37457eee5d99fc71))
* **setup:** treat empty client config files as new documents ([#1117](https://github.com/morluto/rea/issues/1117)) ([9fd65ce](https://github.com/morluto/rea/commit/9fd65ce0711ce9257aee15e62a5ecf9832960035))
* **snapshot:** retain MCP workflow replay bindings ([5e1afe4](https://github.com/morluto/rea/commit/5e1afe454f2f283eeeea4532d07a9bdbea8bd51e))
* **target:** preserve app bundle filesystem failure reasons ([d4c2c3c](https://github.com/morluto/rea/commit/d4c2c3c18f691d04526fe38867347faa2530861d))
* **update:** accept npm 12 release metadata ([#1138](https://github.com/morluto/rea/issues/1138)) ([567a82f](https://github.com/morluto/rea/commit/567a82f8d4feb629a7c10d2cc9180377eb1f6f66))
* **verify:** close both sides of the browser proxy ([f7366a5](https://github.com/morluto/rea/commit/f7366a517ff0545f01df6202b1ed3231d9dd3b4a))
* **verify:** isolate package archives and published canary caches ([3eb7dbd](https://github.com/morluto/rea/commit/3eb7dbdc1689737b44cc4ff044bcb1a311511969))
* **verify:** remove stale mocked bridge package probe ([826583d](https://github.com/morluto/rea/commit/826583dd43fc918c70a87dfe148c2fdbc8612f3b))
* **verify:** report final success only after resource cleanup ([ee043e2](https://github.com/morluto/rea/commit/ee043e2cbf30152c60b403fff050a0fc848a3286))
* **workflows:** keep caller-input details in workflow input errors ([#1089](https://github.com/morluto/rea/issues/1089)) ([289aef6](https://github.com/morluto/rea/commit/289aef6838e424c14f331a9905020079e6b7539b))
* **workflows:** retain residual unknowns through CLI and MCP ([0136ee8](https://github.com/morluto/rea/commit/0136ee8c22300ed351af5eab6329ab4d271b5bb6))


### Performance Improvements

* **mcp:** advertise each tool JSON Schema once per target ([#1059](https://github.com/morluto/rea/issues/1059)) ([5ccb924](https://github.com/morluto/rea/commit/5ccb9241be15bb6a19b99fbbfb27ff3356ba157b))
* **build:** avoid duplicate documentation generation ([c701376](https://github.com/morluto/rea/commit/c701376777212ec9acfd10c97f45b1eaf0c885c6))
* **javascript:** index configuration and module lookups ([67252b2](https://github.com/morluto/rea/commit/67252b23b9e35e9526fed7842dab47a2c7c9fe5f))
* **javascript:** reuse validated immutable graphs ([#1112](https://github.com/morluto/rea/issues/1112)) ([ec6db0f](https://github.com/morluto/rea/commit/ec6db0f0630c4b0b35f0db84c0030784c1aa58a6))


### Code Refactoring

* **artifacts:** centralize stable inventory identities ([135d102](https://github.com/morluto/rea/commit/135d102f9df844d70d352870afce80f67c0ae96f))
* **browser:** charge source-map records before retention ([e762e32](https://github.com/morluto/rea/commit/e762e32afbba3fd32532fd42a3f4fdcd05252ad3))
* **config:** prune unused format wrappers and launcher export ([81ae838](https://github.com/morluto/rea/commit/81ae8385679ef10b95d34d0f0b5ba11732ac86b5))
* **input:** share schema issue error construction ([65a6288](https://github.com/morluto/rea/commit/65a6288257e4c3cab9adb53b0f9123ef567b61bd))
* **setup:** validate formats through canonical configuration ([4b10665](https://github.com/morluto/rea/commit/4b1066501b379107b2375e270f386fc9855a85c1))


### Documentation

* add Persian README translation with full language navigation ([7a7460f](https://github.com/morluto/rea/commit/7a7460f04f3cfd7e365d70ff891bdd0c474901b6))
* add ten README translations and expand language navigation ([a61491a](https://github.com/morluto/rea/commit/a61491ad00b21e912e16f68bff829927aed6e16f))
* align translated READMEs and website links with English ([d83f098](https://github.com/morluto/rea/commit/d83f0983d5aa18d29d95d24c4ccb3928be6f29f5))
* celebrate 20,000 GitHub stars 🎉 ([#1079](https://github.com/morluto/rea/issues/1079)) ([9455e7c](https://github.com/morluto/rea/commit/9455e7c8bc9d5c4a9a1fc9077aa15007ad80997e))
* check surrounding cases when changing boundaries ([46d195e](https://github.com/morluto/rea/commit/46d195e8a48b710fc355e84cb6b79461b9c39005))
* clarify contribution scope and cosmetic suggestions ([1f79002](https://github.com/morluto/rea/commit/1f7900249783956070af49c10f86002a0dfdc42b))
* clarify evidence ownership and verification guidance ([a9e00b8](https://github.com/morluto/rea/commit/a9e00b83f37651a8dd241375615b248062e04227))
* move Portuguese toward the end of language navigation ([2a4979b](https://github.com/morluto/rea/commit/2a4979b7cdc1a517865573d6c36654c022347d0a))
* move star milestone into history sections across readmes ([6e6ff7b](https://github.com/morluto/rea/commit/6e6ff7bd2eabb668602258ad5e31eb758b31f823))
* require partial native facts at provider boundaries ([2b86ea9](https://github.com/morluto/rea/commit/2b86ea9c7cd3cfc2141a021f8b531dbc84395c81))
* require surrounding boundary checks for review fixes ([9833c94](https://github.com/morluto/rea/commit/9833c94656e1d54e7711dc483bf8091ced14234f))
* **testing:** prioritize real workflows and distinct regressions ([9588482](https://github.com/morluto/rea/commit/9588482bfeeea869d7274d27fb96bac70278dd42))
* **website:** add a CTF showcase and FAQ ([#1077](https://github.com/morluto/rea/issues/1077)) ([a4d77f0](https://github.com/morluto/rea/commit/a4d77f0ff0242b7ab891030d2ffa09a4b4bc1c3c))


### Tests

* **acceptance:** add application workflow MCP parity harness and scenarios ([5ac3dc9](https://github.com/morluto/rea/commit/5ac3dc96f064e691b357aeddc11fa76b7b4d66d1))
* **artifacts:** retire simulated mounts after detach failures ([f591e37](https://github.com/morluto/rea/commit/f591e37a1e45d9b7179ed788c4e7ee77a708c6b0))
* **artifacts:** verify native directory identity on supported Windows runtimes ([#1069](https://github.com/morluto/rea/issues/1069)) ([e94be95](https://github.com/morluto/rea/commit/e94be95c66515fa6fba2a46e4b29850d34141fef))
* **browser:** pin DOM and source-map URL policy classifications ([#1120](https://github.com/morluto/rea/issues/1120)) ([c1d0002](https://github.com/morluto/rea/commit/c1d0002470dc2b6bde73e4ffe438e734dbb24d8d))
* **browser:** reject unmodeled CDP commands in protocol fixtures ([017297c](https://github.com/morluto/rea/commit/017297c40c0c38b9d9c17f5194f0f4c51748f0c3))
* classify application scenarios by their actual boundaries ([0e0b386](https://github.com/morluto/rea/commit/0e0b386dc35bdee1174df9a2d718e0f3e5793666))
* **cli:** verify self-import parity and cleanup ([55c9ce2](https://github.com/morluto/rea/commit/55c9ce26d1b52f359a21512103088048f9aa7492))
* consolidate failure guards and trim unused fixture APIs ([ffd9611](https://github.com/morluto/rea/commit/ffd9611308c91b894a7b0d27f331238f5117dacf))
* **hopper:** cover real boundary failures and CLI parity ([64717ad](https://github.com/morluto/rea/commit/64717ad7daa3152eeb718b4eb5fdcc77f1d76542))
* **hopper:** verify real boundaries and prune redundant happy paths ([7005166](https://github.com/morluto/rea/commit/7005166f5878737fb7b3c7ec4e3d2ee5f4dcce30))
* **mcp:** serialize real process capture and report unavailable authority ([8f9da25](https://github.com/morluto/rea/commit/8f9da251647beb530f6851c9dad5040b19a50a35))
* **process:** cover argv rewrites in native ownership inspection ([09d7b9b](https://github.com/morluto/rea/commit/09d7b9bab53ae968502fd6e19df694cca8cab817))
* **process:** distinguish native startup from producer verification ([9a70fb4](https://github.com/morluto/rea/commit/9a70fb482c974658088167c9d279bd70159e5dc8))
* **process:** expose unavailable capture and unexpected teardown failures ([90b06db](https://github.com/morluto/rea/commit/90b06db6c0b2c5863f292f63a226a5c5678a86ac))
* **process:** report the cause of terminal capture failures ([8a4c4b6](https://github.com/morluto/rea/commit/8a4c4b657fe3b0c249dd2e2147f6960361684c59))
* **process:** retain cancellation checks under unverified host cleanup ([9a5b077](https://github.com/morluto/rea/commit/9a5b0778993102460e333de6cad3ba85383c10be))
* **process:** retire native caches at worker teardown ([a0784c0](https://github.com/morluto/rea/commit/a0784c0d2cb70c48ecfeb0be23c6d68de5ee5be1))
* **process:** serialize real CLI capture boundaries ([82560eb](https://github.com/morluto/rea/commit/82560ebf593a7dfc704698ee312e4d8f1629be8f))
* prune redundant cases and promote configuration lifecycle coverage ([5945915](https://github.com/morluto/rea/commit/5945915f91adf85de91e16b69534bc3ed1d1b69a))
* prune resource-recovery wording assertions ([ae06dcf](https://github.com/morluto/rea/commit/ae06dcf83f65b06abb390d2e0b0ea33543278d6e))
* remove duplicate result assertions before throwing guards ([a1b7d40](https://github.com/morluto/rea/commit/a1b7d40bb0212cdfdddd770a1bccbed097601e0a))
* **session:** preserve live binding after cancelled switches ([1136ea8](https://github.com/morluto/rea/commit/1136ea881029eab59ffb0834149e86a6aff69e3b))
* **setup:** scope removal regression to its fixture client ([fe48e77](https://github.com/morluto/rea/commit/fe48e779c264745d28b5a819e51c06e6b5bd2776))
* **workflows:** verify residual questions in CLI snapshots ([770d2f6](https://github.com/morluto/rea/commit/770d2f60aa948cfdb61c71304be2f3e35f673840))


### Continuous Integration

* run signature target binding regressions on native macOS ([#1107](https://github.com/morluto/rea/issues/1107)) ([1e63144](https://github.com/morluto/rea/commit/1e63144390070f569998271fafd1459788ef3265))

## [6.0.0](https://github.com/morluto/rea/compare/rea-agents-5.0.0...rea-agents-6.0.0) (2026-10-08)


### ⚠ BREAKING CHANGES

* **contracts:** MCP filesystem inputs now require absolute host paths, including target/snapshot paths, evidence bundle paths, managed and firmware inputs, browser/Electron launch paths and expected server paths. Calls such as `open_binary({"path":"./app"})` must send an absolute path such as `/home/analyst/app` or `C:\analysis\app`. Optional paths remain optional. CLI operator-relative paths continue to work. See [#948](https://github.com/morluto/rea/pull/948) and [#1004](https://github.com/morluto/rea/pull/1004).

### Features

* **artifacts:** trace Mach-O dylib resolution in bundles ([78d594c](https://github.com/morluto/rea/commit/78d594cacd376725f833a99402069c103aae9aac))
* **browser:** inspect historical web network captures ([#992](https://github.com/morluto/rea/issues/992)) ([2bf3663](https://github.com/morluto/rea/commit/2bf3663f654386c9fd8c1437c49659df97bd4697))
* **evm:** inspect offline bytecode interfaces through EVMole ([#1051](https://github.com/morluto/rea/issues/1051)) ([7af7bc8](https://github.com/morluto/rea/commit/7af7bc88ce0e8f084eaa0db1e8f834d495440fd9))
* **ghidra:** support native x86 PE applications on Windows ([#1030](https://github.com/morluto/rea/issues/1030)) ([c6dad93](https://github.com/morluto/rea/commit/c6dad932084032bcb32acc61e8066a7784497710))
* **native:** inspect offline ELF layout through pwntools ([#1037](https://github.com/morluto/rea/issues/1037)) ([4fc6565](https://github.com/morluto/rea/commit/4fc6565b0ffb36d7105b3524e08d0c5d603ae07d))
* **native:** inspect recorded crashes through pwntools and pwndbg ([#1054](https://github.com/morluto/rea/issues/1054)) ([163ee09](https://github.com/morluto/rea/commit/163ee09a7425479385e0ed0b5d74043e2587eab2))
* **native:** observe function and Objective-C method calls under LLDB ([1d13cef](https://github.com/morluto/rea/commit/1d13cef5f46f5e07f594bde7b1a4725f189b9a5e))


### Bug Fixes

* **dotnet:** validate managed metadata and CIL boundaries ([#938](https://github.com/morluto/rea/pull/938)) ([bda4ada](https://github.com/morluto/rea/commit/bda4ada7fb6bd7dd70a444bb3c57e34f7f5cc00b))

* **build:** clarify generated-file check hint and drop redundant catalog step ([#998](https://github.com/morluto/rea/pull/998)) ([6f0ef16](https://github.com/morluto/rea/commit/6f0ef160501ea3b24dfa2939dfcd3eea0dc13ee7))

* **release:** extend npm propagation window and improve diagnostics ([#943](https://github.com/morluto/rea/pull/943)) ([06b047a](https://github.com/morluto/rea/commit/06b047a0929369d5b8635b3651da115c8fcd53a7))

* **contracts:** require absolute local paths for session filesystem inputs ([#948](https://github.com/morluto/rea/pull/948)) ([5b172b1](https://github.com/morluto/rea/commit/5b172b1042fc09a4e12d956018f15d86cf397ffe))

* **ci:** generate source catalog before shard tests ([#1002](https://github.com/morluto/rea/pull/1002)) ([eb8f649](https://github.com/morluto/rea/commit/eb8f6491a88bfa79d13f7923e4ef94d791f6ba4d))

* **contracts:** require absolute local paths for remaining caller-supplied file inputs ([#1004](https://github.com/morluto/rea/pull/1004)) ([cbc0dd1](https://github.com/morluto/rea/commit/cbc0dd1e7ca36fa3504a9ea8eae303a0876b176b))

* **cli:** classify ENOTDIR JSON input failures ([#1000](https://github.com/morluto/rea/pull/1000)) ([a6132be](https://github.com/morluto/rea/commit/a6132be0546d6a9e3fa83426c8b59b1280b3e5bd))

* **browser:** preserve authorized redirect hops ([#986](https://github.com/morluto/rea/pull/986)) ([ae0f725](https://github.com/morluto/rea/commit/ae0f725fad368730c6198d49716ccc410bca0536))

* **mcp:** reject unknown MCP tool inputs ([#975](https://github.com/morluto/rea/pull/975)) ([fe64fd6](https://github.com/morluto/rea/commit/fe64fd65d93eff202ad90145544dc9ff84651974))

* **release:** publish from explicit source checkpoints ([#1003](https://github.com/morluto/rea/pull/1003)) ([64c7188](https://github.com/morluto/rea/commit/64c71880ae4f7bc658ffce46eb729c4141dbdf19))

* **release:** publish from explicit source checkpoints ([#1006](https://github.com/morluto/rea/pull/1006)) ([b4fc0ec](https://github.com/morluto/rea/commit/b4fc0ecaa1f6b912dc27880e6b6127ace47abc2e))

* **javascript:** bound semantic node projection for resource safety ([#966](https://github.com/morluto/rea/pull/966)) ([96a46ad](https://github.com/morluto/rea/commit/96a46ada0a36f0349f2b0fc20b4c932401b4ad84))

* **ci:** avoid slow Azure archive for the native cross compiler ([#1016](https://github.com/morluto/rea/issues/1016)) ([51956c1](https://github.com/morluto/rea/commit/51956c1a49a7dc9ed70a6fba480a670a7e7b2b9b))
* **ci:** decouple stdio smoke tests from Linux display probes ([#1014](https://github.com/morluto/rea/issues/1014)) ([93731e1](https://github.com/morluto/rea/commit/93731e17ddea76db86dfa84bb54536dcf8ebfa0b))
* **cli:** stream large JavaScript JSON results ([#1024](https://github.com/morluto/rea/issues/1024)) ([0e25bef](https://github.com/morluto/rea/commit/0e25befe78f220691abe5d0291cc04a75c9cc877))
* **javascript:** complete large-ASAR analysis with file-local projection ([#1055](https://github.com/morluto/rea/issues/1055)) ([b9fb438](https://github.com/morluto/rea/commit/b9fb43883570bef7cb29fd16f27c25d5a7e5bb54))
* **javascript:** recognize digits in artifact URI schemes ([#1045](https://github.com/morluto/rea/issues/1045)) ([03424ae](https://github.com/morluto/rea/commit/03424ae91ef22efd57db1bdde9379a3ac450b8f7))
* **javascript:** reconstruct HTML script loads accurately ([#1042](https://github.com/morluto/rea/issues/1042)) ([1154f2f](https://github.com/morluto/rea/commit/1154f2f03c0b0bb6cb6c5da09b8d8e1c837febc4))
* **javascript:** report application analysis progress on the CLI ([#1008](https://github.com/morluto/rea/issues/1008)) ([7b18c58](https://github.com/morluto/rea/commit/7b18c581409848077de7a9cb6d7d1a0b91a02e12))
* **javascript:** resolve module URLs and reject invalid exports targets ([#1031](https://github.com/morluto/rea/issues/1031)) ([8d5c88f](https://github.com/morluto/rea/commit/8d5c88f17cde4ab4fa54c5142f0a45e612619a53))
* **javascript:** resolve root package exports arrays ([#1046](https://github.com/morluto/rea/issues/1046)) ([53409ab](https://github.com/morluto/rea/commit/53409ab1968d60c77f98feedefe237a08859a95c))
* **mcp:** advertise JSON values without recursive schemas ([#995](https://github.com/morluto/rea/issues/995)) ([7425f70](https://github.com/morluto/rea/commit/7425f70fd0247a7ea7192deb959fd6f48ba83a21)), closes [#919](https://github.com/morluto/rea/issues/919)
* **mcp:** bound capture comparison input schema depth ([#1005](https://github.com/morluto/rea/issues/1005)) ([6b55de0](https://github.com/morluto/rea/commit/6b55de017badc9066642e1ff2561eb1da0ff93f8))
* **process:** preserve partial evidence and verify detached cleanup ([#1011](https://github.com/morluto/rea/issues/1011)) ([63cf28f](https://github.com/morluto/rea/commit/63cf28fd8f8acaf656e993300a2a24280b2fd692))
* **release:** support built-in credentials and refresh release boundary ([6a278a6](https://github.com/morluto/rea/commit/6a278a68dd4fa69b9153697ecb7bba7de4c55c32))
* **release:** support default credentials and record 5.0.0 boundary ([#1012](https://github.com/morluto/rea/issues/1012)) ([6a278a6](https://github.com/morluto/rea/commit/6a278a68dd4fa69b9153697ecb7bba7de4c55c32))
* **release:** sync 5.0.0 checkpoint back to main ([966cca8](https://github.com/morluto/rea/commit/966cca8efe5ed08b3285cd06409688d871eb5e6b))
* **snapshot:** replay validated workflow evidence ([#984](https://github.com/morluto/rea/issues/984)) ([1d62e54](https://github.com/morluto/rea/commit/1d62e54e1f976e64130e4e9b651c3180aa4fa727))
* **windows:** allow Java to read retained target snapshots ([#1027](https://github.com/morluto/rea/issues/1027)) ([28d5c39](https://github.com/morluto/rea/commit/28d5c397c83f901e4086083868041711371ad32a))


### Performance Improvements

* **artifacts:** replace quadratic ZIP overlap checks ([#1013](https://github.com/morluto/rea/issues/1013)) ([76e7e51](https://github.com/morluto/rea/commit/76e7e510bb2d7d37728ca50749d524beb5890cf8))
* **javascript:** cache canonical export comparison sort keys ([#1028](https://github.com/morluto/rea/issues/1028)) ([63ba742](https://github.com/morluto/rea/commit/63ba7424c0ab69b94397e8913f8e231de111583f))


### Code Refactoring

* **build:** generate MCP tool catalog at build time instead of committing it ([#997](https://github.com/morluto/rea/pull/997)) ([35a4e18](https://github.com/morluto/rea/commit/35a4e18d3028014e24d2e209ec99a590fde63152))

* **process:** separate capture implementation from analyst workflows ([#988](https://github.com/morluto/rea/pull/988)) ([6aa9afb](https://github.com/morluto/rea/commit/6aa9afb5493a97801eb1126a0dcf11f9705165db))

* **artifacts:** move inventory and extraction into provider owners ([#1032](https://github.com/morluto/rea/issues/1032)) ([6e4535c](https://github.com/morluto/rea/commit/6e4535c1011f1982e9ab07b7ebcd600c19cd494d))
* remove abandoned test-only analysis scaffolding ([c93422a](https://github.com/morluto/rea/commit/c93422a898fdbedb7d28709144b4337a2669440b))


### Documentation

* improve Korean wording and particles ([#1047](https://github.com/morluto/rea/issues/1047)) ([c5d165b](https://github.com/morluto/rea/commit/c5d165bd03fed95a0b0105661d3ba7e0efbfa449))
* simplify the English README and organize guides ([#1043](https://github.com/morluto/rea/issues/1043)) ([28f10cf](https://github.com/morluto/rea/commit/28f10cf2bc7b7c590700b50d47072015f3e3c66e))


### Tests

* **process:** wait for observable snapshot ctime changes ([#999](https://github.com/morluto/rea/pull/999)) ([161ed91](https://github.com/morluto/rea/commit/161ed9157134d5c3b0fbae19ceb756ac58a26c04))

* **browser:** consolidate CDP workflows and colocate parser coverage ([2682904](https://github.com/morluto/rea/commit/26829045d0f0e744bb60d6babc2dc3312f4bfa53))
* **ci:** stabilize browser source identity fixture delivery ([#1023](https://github.com/morluto/rea/issues/1023)) ([ed725da](https://github.com/morluto/rea/commit/ed725dace4a689e4e5c804dc6bf06c7fc663c7c9))
* **cli:** reduce repeated startup and filesystem setup ([d88d6c1](https://github.com/morluto/rea/commit/d88d6c1897740ccbd6c57f4ba01861fc751fb3a8))
* consolidate service and process fixtures ([f8a53a8](https://github.com/morluto/rea/commit/f8a53a8c065f1ccbdaa051a4e1ef267a2047d759))
* **javascript:** consolidate source analysis and export regressions ([f517a5a](https://github.com/morluto/rea/commit/f517a5a1d7c0766ed50f8dfd5ee69e65525ac744))
* **javascript:** cover plain long-line loader identities ([#1025](https://github.com/morluto/rea/issues/1025)) ([984fc27](https://github.com/morluto/rea/commit/984fc27ce19d57f708bdae688a258cf8663cdea6))
* **mcp:** consolidate SDK schema checks and scenario ports ([9c3479e](https://github.com/morluto/rea/commit/9c3479ed95100d8ee5ed4d9158a4550e4ac2a752))
* **providers:** verify framing through client socket boundaries ([1fd1989](https://github.com/morluto/rea/commit/1fd1989d342375a01b6d14b282ad58001b7d1800))
* prune redundant conformance checks and document test priorities ([aafdf8a](https://github.com/morluto/rea/commit/aafdf8a01b42fb6fd927c0f2a66e758e1a510abc))

## [5.0.0](https://github.com/morluto/rea/compare/rea-agents-4.1.0...rea-agents-5.0.0) (2026-10-07)


### ⚠ BREAKING CHANGES

* **native:** preserve incomplete native UI captures ([#991](https://github.com/morluto/rea/issues/991))
* **android:** Android analysis now requires a full JDK 17 or newer with its compiler module for the packaged Java source bridge.

### Features

* **apple:** project macOS bundle anatomy in application graphs ([88c940b](https://github.com/morluto/rea/commit/88c940b165d788a491e212ea93e00462c4dde6a2))
* **apple:** project macOS bundle anatomy in application graphs ([dd3e7ae](https://github.com/morluto/rea/commit/dd3e7aef0d52c478f6cdf475501c42ebe7f5c97e))
* **application:** wire Android and Apple inventory graph tools ([#852](https://github.com/morluto/rea/issues/852)) ([e0fd820](https://github.com/morluto/rea/commit/e0fd8207a1fb738bcc34f204b55c4fa154f5f02d))
* **browser:** attribute native execution and listener sources ([#917](https://github.com/morluto/rea/issues/917)) ([b5afa5f](https://github.com/morluto/rea/commit/b5afa5f91eed9ae31d670aeab9bbf5112d790ec2))
* **browser:** capture correlated network content and lifecycle evidence ([#797](https://github.com/morluto/rea/issues/797)) ([f9eaf05](https://github.com/morluto/rea/commit/f9eaf056ef58215094513176a70fabae0740081f))
* **browser:** trace captured website module imports ([#879](https://github.com/morluto/rea/issues/879)) ([01be082](https://github.com/morluto/rea/commit/01be082e9e11c78b91828c06a9c543c754783c07))
* **browser:** trace captured website source-map locations ([#897](https://github.com/morluto/rea/issues/897)) ([f430c41](https://github.com/morluto/rea/commit/f430c416c72d444fbe521e0263f8935da4cdb040))
* **javascript:** recover readable modules with Wakaru ([#848](https://github.com/morluto/rea/issues/848)) ([166dcd2](https://github.com/morluto/rea/commit/166dcd21d06f687a9c480a6a6d36beb3b4954dd0))
* **native:** decode chained fixups, binds, ObjC categories and properties ([a657557](https://github.com/morluto/rea/commit/a65755728f7a10d984514c75fa863b84ddcdaee9))
* **native:** decode chained fixups, binds, ObjC categories and properties ([3e24a72](https://github.com/morluto/rea/commit/3e24a72465fe6c628db1f836e93d74d7f4a92b80))
* **native:** open iOS-style and iOS-on-Mac wrapper app bundles ([2ed89e6](https://github.com/morluto/rea/commit/2ed89e6529924248d2e21084f8730bedbb16bc3f))
* **native:** open iOS-style and iOS-on-Mac wrapper app bundles ([aeebba3](https://github.com/morluto/rea/commit/aeebba391ee5c288b75cd828e7d18d32b40aa698))
* **web:** export captured scripts for JavaScript application analysis ([#801](https://github.com/morluto/rea/issues/801)) ([472b72a](https://github.com/morluto/rea/commit/472b72a53068a8e2ec78fe239d687023482daaa7))
* **website:** add a shared back-to-top link ([5047373](https://github.com/morluto/rea/commit/504737300632d8644fbd6c658d2c97e38bb54c3b))
* **website:** introduce REA and the DX-Ball reconstruction ([#906](https://github.com/morluto/rea/issues/906)) ([4e3953c](https://github.com/morluto/rea/commit/4e3953cc45ce9c21786a7a6fc495d2350aa85d24))


### Bug Fixes

* address review nits from batch integration follow-ups ([#818](https://github.com/morluto/rea/issues/818)) ([5a0e0ba](https://github.com/morluto/rea/commit/5a0e0ba3b81ea0ec336addb07da98ec7bc0a35d3))
* **android:** align runtime suffix inference ([#977](https://github.com/morluto/rea/issues/977)) ([fb3749a](https://github.com/morluto/rea/commit/fb3749aff692a7a8225dff00a4516b48a76866b6))
* **android:** bound fragmented JADX MCP frame memory ([#937](https://github.com/morluto/rea/issues/937)) ([9e39795](https://github.com/morluto/rea/commit/9e397958951edb543134e3ad57e7ab253d6df21a))
* **android:** preserve JVM settings and reuse metadata sessions ([#908](https://github.com/morluto/rea/issues/908)) ([eab34a9](https://github.com/morluto/rea/commit/eab34a9d8c5eebad6b04b85750be0276d679c3f9))
* **apple:** attribute only application-root components in macOS inventories ([5524970](https://github.com/morluto/rea/commit/55249704c5c83cbf8d20ac7869863cc196da00a6))
* **apple:** count only real framework version directories ([2e81e86](https://github.com/morluto/rea/commit/2e81e867b24da8314f666f62d154de5803040cdf))
* **apple:** pair bridge hypotheses within one application root ([7acf4e7](https://github.com/morluto/rea/commit/7acf4e741a6a314ea7aabb18fc757e196158ff76))
* **apple:** pair bridge hypotheses within one application root ([9226ade](https://github.com/morluto/rea/commit/9226ade5114f287eb8e1b00b08dd91da1cc66003))
* **apple:** traverse keyed archive hierarchy collections ([#976](https://github.com/morluto/rea/issues/976)) ([71ac83f](https://github.com/morluto/rea/commit/71ac83f3dd376135098f460c86e7897183456ec5))
* **artifacts:** accept APFS image disks ejected with their container ([d93ebec](https://github.com/morluto/rea/commit/d93ebec9df951d40e66ced667f07fadd2dd5d25a))
* **artifacts:** accept APFS image disks ejected with their container ([b72c079](https://github.com/morluto/rea/commit/b72c079a9a90c374bd6dd30ff8c4387306b8f59b))
* **artifacts:** accept the bundle subject when extracting an app bundle ([#891](https://github.com/morluto/rea/issues/891)) ([37d2eba](https://github.com/morluto/rea/commit/37d2ebac4c2a524eec6e32c4c57cbbb632491ad8))
* **artifacts:** decode flat keyed-archive NIBs with data and shared references ([b3f013f](https://github.com/morluto/rea/commit/b3f013fa183e8351319a053575aeee5df337c276))
* **artifacts:** decode flat keyed-archive NIBs with data and shared references ([2a4667b](https://github.com/morluto/rea/commit/2a4667bb79117b202abb009c0bb9ebfdfde57158))
* **artifacts:** harden reader lifecycle boundaries ([#951](https://github.com/morluto/rea/issues/951)) ([2366bda](https://github.com/morluto/rea/commit/2366bda37b1084016d42a0d06920dc57e7c7723f))
* **artifacts:** keep the post-snapshot detach check out of provenance ([62634e4](https://github.com/morluto/rea/commit/62634e4c0177bde8a08decc356da98fbe25d2000))
* **artifacts:** preserve reader failure diagnostics ([#987](https://github.com/morluto/rea/issues/987)) ([fc4a9a0](https://github.com/morluto/rea/commit/fc4a9a05922ce8474fd0717bc800343b0a95bd41))
* **artifacts:** project compiled AppKit actions from the control to its target ([b08228d](https://github.com/morluto/rea/commit/b08228d19f8a0f6dbc940e8d322ef2bb42d2ce1a))
* **artifacts:** project compiled AppKit actions from the control to its target ([#905](https://github.com/morluto/rea/issues/905)) ([900d7c8](https://github.com/morluto/rea/commit/900d7c8606cbc1ccbca818827a55bf2eab28bca4))
* **artifacts:** project UIKit runtime outlet and event connections ([aa8082e](https://github.com/morluto/rea/commit/aa8082ea6c0898feb4d842135aea6b9539f769f8))
* **artifacts:** project UIKit runtime outlet and event connections ([8b24387](https://github.com/morluto/rea/commit/8b243877c22a5550d005e7b8abf93791ce8566b9))
* **artifacts:** read AppKit connectors from flat keyed-archive NIBs ([#900](https://github.com/morluto/rea/issues/900)) ([27c272b](https://github.com/morluto/rea/commit/27c272bd9a42e7235c7991881196c60dbc126714))
* **artifacts:** read keyed archive dictionaries keyed UID as dictionaries ([cfd2b0c](https://github.com/morluto/rea/commit/cfd2b0c75dfb9d51b936788a46d0338145803ece))
* **artifacts:** read keyed archive dictionaries keyed UID as dictionaries ([35c82b9](https://github.com/morluto/rea/commit/35c82b93eb2579687bb446c3a8a2a9f1a7563d28))
* **artifacts:** report which path constraint failed ([#847](https://github.com/morluto/rea/issues/847)) ([3f1a77f](https://github.com/morluto/rea/commit/3f1a77f68ec4355d8b792ccb2970bc03485889c9))
* **browser:** distinguish computed call keys from identifiers ([#808](https://github.com/morluto/rea/issues/808)) ([02beb74](https://github.com/morluto/rea/commit/02beb745358f02bdaabed4bb523c5e3527a9841e))
* **browser:** distinguish WebMCP registration frame owners ([#813](https://github.com/morluto/rea/issues/813)) ([b3b44d8](https://github.com/morluto/rea/commit/b3b44d8a2d8b2aa70a8ed8b9cddf365865fcc53f))
* **browser:** fingerprint cookies at the selected page URL ([#763](https://github.com/morluto/rea/issues/763)) ([78014e3](https://github.com/morluto/rea/commit/78014e3d149f762c848581a0aac7e44f75d51225))
* **browser:** identify NodeNext TypeScript original source artifacts ([#811](https://github.com/morluto/rea/issues/811)) ([e84ad86](https://github.com/morluto/rea/commit/e84ad86a7578fb46568663aca6fe6a6f3986cc8d))
* **browser:** preserve evidence through deep AST analysis ([#924](https://github.com/morluto/rea/issues/924)) ([f826aa8](https://github.com/morluto/rea/commit/f826aa893fa7d55e87d907f0c94c39421a166dd8))
* **browser:** preserve form destinations and satisfies mutation uncertainty ([#825](https://github.com/morluto/rea/issues/825)) ([6dd719e](https://github.com/morluto/rea/commit/6dd719eaf605b37cd5dad6d01d33527ca9d59f06)), closes [#820](https://github.com/morluto/rea/issues/820)
* **browser:** preserve Link header value delimiters ([#805](https://github.com/morluto/rea/issues/805)) ([dd36405](https://github.com/morluto/rea/commit/dd3640548fe3d1e8b92784a63fac55d757dcc1f0))
* **build:** validate installed dependencies before cache hits ([#982](https://github.com/morluto/rea/issues/982)) ([a45fe86](https://github.com/morluto/rea/commit/a45fe86a39b9e7a7c21e3665b6de4763cb72d782))
* capture IndexedDB object-store record fingerprints ([#809](https://github.com/morluto/rea/issues/809)) ([21a8bd0](https://github.com/morluto/rea/commit/21a8bd0ccde2326c8bc022714a88a438d8b89dde))
* **cli:** align structured output guard with native flags ([#777](https://github.com/morluto/rea/issues/777)) ([e9fac56](https://github.com/morluto/rea/commit/e9fac56232e74c8287863ca5c4cc7d8e39fb4a40))
* **cli:** emit empty structured filter projections ([#914](https://github.com/morluto/rea/issues/914)) ([2db668f](https://github.com/morluto/rea/commit/2db668f6ca91d2514a354fd459239b84031812e7))
* **cli:** honor the selected native plist path ([#773](https://github.com/morluto/rea/issues/773)) ([0374865](https://github.com/morluto/rea/commit/0374865836aa4960657fb92f588c71e35dd3bed8))
* **cli:** preserve output and comparison input validation ([#981](https://github.com/morluto/rea/issues/981)) ([d5c43d6](https://github.com/morluto/rea/commit/d5c43d65f0f6a1de8fb2eb5f2c1940a6ea2af20c))
* **cli:** preserve unsupported historical-source imports ([#795](https://github.com/morluto/rea/issues/795)) ([911d580](https://github.com/morluto/rea/commit/911d58063477912042da5e9e573a9e8008956622))
* **contracts:** align CLI/MCP boundary contracts ([#946](https://github.com/morluto/rea/issues/946)) ([4a60738](https://github.com/morluto/rea/commit/4a6073810a955d058c10f209157cbd68832a92c5))
* **deps:** remediate smol-toml advisories ([93091ab](https://github.com/morluto/rea/commit/93091abb4dbd3cceee217d179db816895df24d70))
* **deps:** remediate smol-toml advisories ([c55ae3b](https://github.com/morluto/rea/commit/c55ae3b9eccc17e6e8f4369e13044995d0650704))
* **dotnet:** compare members with undecoded signatures by exact identity ([28fd49f](https://github.com/morluto/rea/commit/28fd49f0f6cf54e373411f5999e6b5722dd826f5))
* **dotnet:** compare members with undecoded signatures by exact identity ([d52af3b](https://github.com/morluto/rea/commit/d52af3b321a321964598fb302edeb26552c9dffd))
* **dotnet:** inspect native boundaries of non-managed and malformed PEs ([d5f28fb](https://github.com/morluto/rea/commit/d5f28fb29c5c3e8acef940fcae042e660e3a4d72))
* **dotnet:** inspect native boundaries of non-managed and malformed PEs ([d98dcfa](https://github.com/morluto/rea/commit/d98dcfa8c2e46a7cc918aeb01058c26c4a84060c))
* **dotnet:** keep a decoded member unknown beside an undecoded counterpart ([76b7020](https://github.com/morluto/rea/commit/76b70203d941ab85c1772f330407fd832d438c9c))
* **dotnet:** keep admitted CLI header facts when metadata is unreadable ([e5ba693](https://github.com/morluto/rea/commit/e5ba6934e4ff819c09077ca70bd2417d37f85bc0))
* **dotnet:** name the shared key in exact-signature ambiguities ([7714e76](https://github.com/morluto/rea/commit/7714e763d9ac2e87994068b3dee37ca6c5ffc6f4))
* **dotnet:** treat ambiguous undecoded members as possible counterparts ([73370e1](https://github.com/morluto/rea/commit/73370e1c064899753988581c9a821e0e7f579561))
* **errors:** report union input issues at the union's path ([bddeb63](https://github.com/morluto/rea/commit/bddeb634b583cf4f7d5fa6cf3a1ee821e05d2923))
* **evaluation:** canonicalize Unicode argument keys ([#980](https://github.com/morluto/rea/issues/980)) ([0a4caf4](https://github.com/morluto/rea/commit/0a4caf4a0a1355b6a121fc88886b22e55843ac76))
* **firmware:** accept the verified Binwalk and Unblob release lines ([#844](https://github.com/morluto/rea/issues/844)) ([bef4321](https://github.com/morluto/rea/commit/bef4321afb3d0d480e8a04ad7e256663542caa3d))
* **firmware:** retain multi-file extraction failures ([#978](https://github.com/morluto/rea/issues/978)) ([8aaf9a1](https://github.com/morluto/rea/commit/8aaf9a19788beb6612332505850ad3407cb00027))
* **ghidra:** admit the 12.1 line and the install's JDK range ([#840](https://github.com/morluto/rea/issues/840)) ([5cbf06c](https://github.com/morluto/rea/commit/5cbf06c7ad0ace599721bffd7da566b8a790b622))
* **ghidra:** select exact packaged bridge scripts ([#800](https://github.com/morluto/rea/issues/800)) ([894c30e](https://github.com/morluto/rea/commit/894c30ef02d946f0c8de3ae6c9168d9525d95033))
* **ida:** share concurrent session cleanup ([#950](https://github.com/morluto/rea/issues/950)) ([f14b6a8](https://github.com/morluto/rea/commit/f14b6a84306116716e78c5ffc84353ac07939593))
* **installer:** validate exact semantic versions ([#954](https://github.com/morluto/rea/issues/954)) ([248972f](https://github.com/morluto/rea/commit/248972f327776687037dc07099117584c0674e77))
* integrate 24 reviewed browser/native/semantics corrections ([#815](https://github.com/morluto/rea/issues/815)) ([3af3811](https://github.com/morluto/rea/commit/3af3811ab0a212b6aab6185628d47ecad37958fc))
* **javascript:** advertise the exact empty seed rule and match empty API keys ([35e5508](https://github.com/morluto/rea/commit/35e5508fd095a062d7477bd6bb7d2d8e28201cd8))
* **javascript:** analyze source maps with empty source names ([58ef8ac](https://github.com/morluto/rea/commit/58ef8ac3aa803d7b64dd12a5b2a2e8ec24261060))
* **javascript:** analyze sources containing empty string literals ([e7cbfe0](https://github.com/morluto/rea/commit/e7cbfe04fdfd7affe50dba9e2c7a9a0a72291041))
* **javascript:** analyze sources containing empty string literals ([11fc3b9](https://github.com/morluto/rea/commit/11fc3b981509e8107b10b2e75363f5bb489879db))
* **javascript:** filter keyed-collection receivers only for get/delete ([00f707b](https://github.com/morluto/rea/commit/00f707b250451246d69a1205c39c6843fab6bb5b))
* **javascript:** handle deep AST traversal and addition without stack overflow ([#915](https://github.com/morluto/rea/issues/915)) ([62b3711](https://github.com/morluto/rea/commit/62b37111e7f09887eb712c6e8e721e0334cf10b9))
* **javascript:** handle deep static member paths ([#939](https://github.com/morluto/rea/issues/939)) ([348c65c](https://github.com/morluto/rea/commit/348c65c7ece1aee280f9431d995996b444e7549d))
* **javascript:** keep bare relative URLs for computed-method XHR ([e32028d](https://github.com/morluto/rea/commit/e32028d1b566872ba8cd08fc6800c198d6aef30b))
* **javascript:** keep computed-method XHR request URLs ([602d002](https://github.com/morluto/rea/commit/602d0021d45a6cdab9f806554f3ee12ea670ec97))
* **javascript:** keep exact empty env keys and method names ([522c2d0](https://github.com/morluto/rea/commit/522c2d0ecb1eb7be262eaef2926cceac9a68badc))
* **javascript:** keep exact empty env keys and method names ([f7954a8](https://github.com/morluto/rea/commit/f7954a8fd692f262ef3ce1507b957681150ce9c4)), closes [#783](https://github.com/morluto/rea/issues/783)
* **javascript:** keep exact empty require paths and request fields ([ad1f6b5](https://github.com/morluto/rea/commit/ad1f6b508fbdd44d8bf1884ed96ae69082808e7d)), closes [#783](https://github.com/morluto/rea/issues/783)
* **javascript:** keep exact empty values in graph identities ([f608127](https://github.com/morluto/rea/commit/f608127635ed8e0d105ad95252e5ea0dff899f5b))
* **javascript:** keep exact empty values in graph identities ([63012ee](https://github.com/morluto/rea/commit/63012eeb601fc74ca82f3a027d852a5da1b099d2))
* **javascript:** keep keyed-collection reads out of endpoints ([9075ce7](https://github.com/morluto/rea/commit/9075ce71ada4334407aa2d194dc82e3031e30260))
* **javascript:** keep keyed-collection reads out of endpoints ([eb68761](https://github.com/morluto/rea/commit/eb68761eb0a35b876e33dd6115d0d07f97e99dd5))
* **javascript:** keep literal HTTP methods on storage-named receivers ([9f48a76](https://github.com/morluto/rea/commit/9f48a76e1186cc43c6928eff1c82e93280caee1a))
* **javascript:** keep literal-method and URL-literal requests on aliased receivers ([e3e7664](https://github.com/morluto/rea/commit/e3e76646657e950e24241ba715eb97ea385933e9))
* **javascript:** keep mutated object initializer values unknown ([#752](https://github.com/morluto/rea/issues/752)) ([6caa38a](https://github.com/morluto/rea/commit/6caa38a0cad369ddff52b08f8d7d44c1b92ecac0))
* **javascript:** keep storage open versions out of XHR endpoints ([4f51103](https://github.com/morluto/rea/commit/4f5110306d9edab94bf63bf81cf259324d96af57))
* **javascript:** keep storage open versions out of XHR endpoints ([898b0f6](https://github.com/morluto/rea/commit/898b0f62d76ea1cf793140cb255cad16ab85b44d))
* **javascript:** keep XHR and client endpoints that receiver spellings hid ([05f43ed](https://github.com/morluto/rea/commit/05f43ed388ae4e9316d320b592b6eba5b119ce89))
* **javascript:** leave empty application values unlabeled ([527b76e](https://github.com/morluto/rea/commit/527b76ef78e84d29bb41bd45f1f83fae05ca66ca))
* **javascript:** match exact empty literal channels and seeds ([e20da1f](https://github.com/morluto/rea/commit/e20da1f205b105b1b6a5decd3c2d0fe36fd12410))
* **javascript:** never read window or document open as XHR ([ae849a7](https://github.com/morluto/rea/commit/ae849a72811857ba9755962ec48a1d76c9d1181a))
* **javascript:** preserve computed Electron member uncertainty ([3a4a63f](https://github.com/morluto/rea/commit/3a4a63f70a2e42fb1fa48881e08b08d612289f2e))
* **javascript:** preserve computed Electron member uncertainty ([1260cac](https://github.com/morluto/rea/commit/1260cacc67b8e0c93fb9434452053feca956e7e7))
* **javascript:** project decoded file URL paths ([#810](https://github.com/morluto/rea/issues/810)) ([2572e1e](https://github.com/morluto/rea/commit/2572e1eb2f853a4cebfc8303d9e293e1d106d608))
* **javascript:** read open() endpoints only from XHR method/URL pairs ([63e0822](https://github.com/morluto/rea/commit/63e0822cc794bd6ec1688340b3230ffb6b5c4a8c))
* **javascript:** read open() endpoints only from XHR method/URL pairs ([1be3705](https://github.com/morluto/rea/commit/1be370543f7ea39016f86ebdec80a8ceaf7f8a28))
* **javascript:** read substitution-free templates as exact strings ([c371d6e](https://github.com/morluto/rea/commit/c371d6e1e9cceb28e6cfc874e14c4e740bb87751))
* **javascript:** read substitution-free templates as exact strings ([77cf757](https://github.com/morluto/rea/commit/77cf75710369acc6c304ec352ab25aa7274e04b1))
* **javascript:** resolve bare source-map and worker URLs next to the script ([#890](https://github.com/morluto/rea/issues/890)) ([45fcd28](https://github.com/morluto/rea/commit/45fcd28b4018723bdb508a9229b74ab9eb749f75))
* **javascript:** retain recovered call argument positions ([#929](https://github.com/morluto/rea/issues/929)) ([e6ba9c3](https://github.com/morluto/rea/commit/e6ba9c3af3053485f154825eea6a156127328be9))
* **linux:** improve Hopper reliability and CachyOS support ([#963](https://github.com/morluto/rea/issues/963)) ([98b2b02](https://github.com/morluto/rea/commit/98b2b027afd8c80b68e9daaf97bdaa4d942105cc))
* **mcp:** advertise reserved process environment key ([#949](https://github.com/morluto/rea/issues/949)) ([e0d76ae](https://github.com/morluto/rea/commit/e0d76ae80ddc70ae4d5afcbd1427afb81eee3669))
* **mcp:** isolate optional observation adapter failures ([#838](https://github.com/morluto/rea/issues/838)) ([be3cfbf](https://github.com/morluto/rea/commit/be3cfbffdfbbb65da75dcec0518e2ebf387e66bc))
* **mcp:** preserve exact guided prompt context ([#761](https://github.com/morluto/rea/issues/761)) ([66c26f2](https://github.com/morluto/rea/commit/66c26f280b1d494806ee182b52564166760f0ae2))
* **native-ui:** handle incomplete accessibility child collections ([#944](https://github.com/morluto/rea/issues/944)) ([ac3bae3](https://github.com/morluto/rea/commit/ac3bae3cb97c4fb622eb1b6ac1f3b84e6a70ba03))
* **native:** inspect plists containing data, dates, and non-finite reals ([bc2cd8b](https://github.com/morluto/rea/commit/bc2cd8b874e115eee446860043758a80bd583ad0))
* **native:** inspect plists containing data, dates, and non-finite reals ([5ead2cf](https://github.com/morluto/rea/commit/5ead2cfbc47896b43502363d3568330f5d94762e))
* **native:** keep echoed codesign paths out of signature fields ([#865](https://github.com/morluto/rea/issues/865)) ([4aa2b60](https://github.com/morluto/rea/commit/4aa2b60c1d84607a138395ae93260b2e50c2a721))
* **native:** keep echoed Mach-O paths out of load commands and symbols ([ab985c6](https://github.com/morluto/rea/commit/ab985c6a10e9da856ed151100cee8459793c3573))
* **native:** keep echoed Mach-O paths out of load commands and symbols ([37fe105](https://github.com/morluto/rea/commit/37fe105ba168488d05226f2912bed802e2d48d75))
* **native:** keep integral plist reals beyond the JSON range as reals ([#860](https://github.com/morluto/rea/issues/860)) ([3b92a2b](https://github.com/morluto/rea/commit/3b92a2bceddaa1659654da08160813a3affbc6b7))
* **native:** keep plist XML element types for large numbers ([f85056d](https://github.com/morluto/rea/commit/f85056d83e42a461c8c947792774580294d0ceb9))
* **native:** keep the resolved bundle plist and permission failures ([418a556](https://github.com/morluto/rea/commit/418a5562f6f640503c751924a4787586c2c5c98a))
* **native:** pass Swift symbols to swift-demangle as operands ([dd90965](https://github.com/morluto/rea/commit/dd90965058a9e6f7dd7f30eb7e462572e777db7f))
* **native:** pass Swift symbols to swift-demangle as operands ([6c88094](https://github.com/morluto/rea/commit/6c88094da45258b346fe594764e561f999622a58))
* **native:** preserve incomplete native UI captures ([#991](https://github.com/morluto/rea/issues/991)) ([9f496ef](https://github.com/morluto/rea/commit/9f496ef2d4a3aa68816287bf5d2ba1620d72c97a))
* **native:** report exact plist integers beyond the JSON number range ([c9f49db](https://github.com/morluto/rea/commit/c9f49db907db0513ad8b22c9b2bbdcee400aff11))
* **native:** report exact plist integers beyond the JSON number range ([430c297](https://github.com/morluto/rea/commit/430c297ca4ddb3491c2b835b889486e6a2ffdc17))
* **native:** report plist permission denials as access failures ([5738a0c](https://github.com/morluto/rea/commit/5738a0cf8c111833847fecb2f7d0c2ee35eabbd6))
* **native:** report why a selected plist cannot be inspected ([14f9b3d](https://github.com/morluto/rea/commit/14f9b3d93119a60a3cf5f3d9c138ca829a5462e8))
* **native:** report why a selected plist cannot be inspected ([0674fac](https://github.com/morluto/rea/commit/0674facd468c3321584ece908031feee7220b9c6))
* **plist:** keep character references beyond Unicode literal ([5afd8a8](https://github.com/morluto/rea/commit/5afd8a850b2ebd62e3400a5e2ece1a1cfa98bab6))
* **plist:** read XML plists containing a __proto__ key ([faaee69](https://github.com/morluto/rea/commit/faaee693d5bb4bb957387ebd0f4338513c4c914a))
* **plist:** read XML plists containing a __proto__ key ([a08be51](https://github.com/morluto/rea/commit/a08be51e9f0d23bd46b66bbdb88dbda44bc54c88))
* **plist:** report omitted __proto__ entries in signatures and Interface Builder ([15ab5db](https://github.com/morluto/rea/commit/15ab5dbcaf3fac09756e98926373965247dad622))
* **plist:** report omitted __proto__ entries in signatures and Interface Builder ([6729ee7](https://github.com/morluto/rea/commit/6729ee7636889a0a2ebc9fca8e35860476f8ca34))
* preserve native UI failure reasons and dedupe version literals ([#854](https://github.com/morluto/rea/issues/854)) ([2d4a910](https://github.com/morluto/rea/commit/2d4a910fcd30e8d5b96fcb957b931e9aa3e4ab0c))
* **process:** clarify Windows capture support and recovery ([#798](https://github.com/morluto/rea/issues/798)) ([50787b2](https://github.com/morluto/rea/commit/50787b2faf1a4bea799d041960ca2b91199ef403))
* **process:** harden filesystem snapshot identity and cancellation ([#956](https://github.com/morluto/rea/issues/956)) ([93aa9eb](https://github.com/morluto/rea/commit/93aa9eb5c2551984182a4025d836e4223e8ecc8a))
* **process:** retain provider output until streams close ([#928](https://github.com/morluto/rea/issues/928)) ([b929251](https://github.com/morluto/rea/commit/b9292516f4eedc2dedba713abf57f665ef1fb596))
* **reference:** retain partial imports for unreadable directories ([#766](https://github.com/morluto/rea/issues/766)) ([cffc548](https://github.com/morluto/rea/commit/cffc548cd3127c5db811f20db4816039846b3170))
* **release:** drive checkpoint releases from frozen branches ([fc58fa1](https://github.com/morluto/rea/commit/fc58fa1eb01fe5a8200a78e9551799c9c1a3d256))
* **release:** publish from explicit source checkpoints ([49887f0](https://github.com/morluto/rea/commit/49887f0239da4483153a5e1610058619855525db))
* **semantics:** isolate named function expression bindings ([#776](https://github.com/morluto/rea/issues/776)) ([ae81f64](https://github.com/morluto/rea/commit/ae81f64d2ad10e5cdbf8356819351c02480aee7a))
* **semantics:** preserve direct promise ownership boundaries ([#758](https://github.com/morluto/rea/issues/758)) ([e1ca412](https://github.com/morluto/rea/commit/e1ca412757bb01be855a66bf72006e3becd497b6))
* **semantics:** preserve empty string property keys ([#764](https://github.com/morluto/rea/issues/764)) ([630bdaf](https://github.com/morluto/rea/commit/630bdafcacc621105f6a43ed68a6e51651aca629))
* **semantics:** recognize Node builtin default namespaces ([#769](https://github.com/morluto/rea/issues/769)) ([24a0bf9](https://github.com/morluto/rea/commit/24a0bf9a618604e2fa30817d673ce911c7842819))
* **semantics:** retain trailing rest argument flows ([#756](https://github.com/morluto/rea/issues/756)) ([4bfd803](https://github.com/morluto/rea/commit/4bfd8038be0a60c43a452bec15e23799a0b040c0))
* **setup:** accept the pinned Hopper RPM launcher ([#933](https://github.com/morluto/rea/issues/933)) ([dda8e6a](https://github.com/morluto/rea/commit/dda8e6a72890f87bdf8bbd3250b68b6648aae553))
* **setup:** read an OpenCode V2 server named type as a table entry ([#866](https://github.com/morluto/rea/issues/866)) ([4e17be5](https://github.com/morluto/rea/commit/4e17be57053fb0ce2561d92e05b6e38ef789b2d4))
* **setup:** register OpenCode V2 configurations in mcp.servers ([957069d](https://github.com/morluto/rea/commit/957069d14d832ddeac3f90dd141d379b81e2832a))
* **setup:** register OpenCode V2 configurations in mcp.servers ([69d8afe](https://github.com/morluto/rea/commit/69d8afefc19e014a4bba7a182983a9e77e100a75))
* **target:** decode app Info.plist executables with an XML parser ([c57f1b7](https://github.com/morluto/rea/commit/c57f1b74e0af5cf5fbb459cb247e1448cbf8df1b))
* **target:** decode app Info.plist executables with an XML parser ([c182f72](https://github.com/morluto/rea/commit/c182f72ad3d9eea10b084a43527acb7c8ca2d6bf))
* **test:** disconnect Hopper fixture IPC on SIGTERM ([b912b11](https://github.com/morluto/rea/commit/b912b117f019d5d3e4b4e3ef683e9b25f3a709bc))
* **windows:** accept ordinary drive path separators ([#791](https://github.com/morluto/rea/issues/791)) ([b62931f](https://github.com/morluto/rea/commit/b62931f8335f58bfe344883a4f149e9eef73d835))
* **windows:** remove cancelled snapshot outputs ([#957](https://github.com/morluto/rea/issues/957)) ([d76f7d1](https://github.com/morluto/rea/commit/d76f7d150895289aa1fb85a057b81ca7ff102df4))


### Performance Improvements

* **artifacts:** stream ASAR members without full buffering ([#962](https://github.com/morluto/rea/issues/962)) ([abd7a5e](https://github.com/morluto/rea/commit/abd7a5ed091061e4b1e83e5933e9009fb5b8d577))
* **call-path:** prune dead ends and enumerate without recursion ([#909](https://github.com/morluto/rea/issues/909)) ([e52fe97](https://github.com/morluto/rea/commit/e52fe9719fec03f2aa79b1a1b9e11b38c229903c))
* **cli:** defer catalog digests and use canonical cache scope ([9a15525](https://github.com/morluto/rea/commit/9a1552529889e9f5b52a88739eb767b92e57e24e))
* **cli:** defer unused catalog work during command startup ([#920](https://github.com/morluto/rea/issues/920)) ([9a15525](https://github.com/morluto/rea/commit/9a1552529889e9f5b52a88739eb767b92e57e24e))
* **comparison:** reuse canonical sort keys ([#990](https://github.com/morluto/rea/issues/990)) ([ebb065e](https://github.com/morluto/rea/commit/ebb065e2dc15f5763276f401521896f66bae6339))
* **dotnet:** index declaring-type ranges once per metadata table ([#918](https://github.com/morluto/rea/issues/918)) ([7a9f587](https://github.com/morluto/rea/commit/7a9f587c3a9998d828b83388438976527ca7074f))
* **dotnet:** index ordered declaring-type ranges once per table ([7a9f587](https://github.com/morluto/rea/commit/7a9f587c3a9998d828b83388438976527ca7074f))
* **evidence:** scale imports and dependency graphs ([#941](https://github.com/morluto/rea/issues/941)) ([7dc40d3](https://github.com/morluto/rea/commit/7dc40d3d9e00caf013109942a5d9a1d7fdf9ec62))
* **inspector:** bound runtime script location authorization ([#945](https://github.com/morluto/rea/issues/945)) ([58381ee](https://github.com/morluto/rea/commit/58381eefa24f73580e31eaa09dc14b9c04d78d6c))
* **javascript:** analyze member chains without recursive copying ([#932](https://github.com/morluto/rea/issues/932)) ([dcde958](https://github.com/morluto/rea/commit/dcde9584508830a5d99ac5e2032f539563c69002))
* **javascript:** index Promise return-site ownership ([#971](https://github.com/morluto/rea/issues/971)) ([2cedde9](https://github.com/morluto/rea/commit/2cedde9f1cf72b04bef37f9f004bb68d5ff6502a))
* **javascript:** index semantic fingerprint relations ([#942](https://github.com/morluto/rea/issues/942)) ([c92a344](https://github.com/morluto/rea/commit/c92a344d4770125d85a11f3fc7a23d800bd30003))
* **javascript:** reduce analysis and source-map work ([#955](https://github.com/morluto/rea/issues/955)) ([c7530f9](https://github.com/morluto/rea/commit/c7530f9a816d84354516d3ea137f4a0d91d3b8b3))
* **providers:** assemble fragmented responses once per line ([#911](https://github.com/morluto/rea/issues/911)) ([df7151b](https://github.com/morluto/rea/commit/df7151ba305eab3a33a9261a023705b29862b308))
* **reconstruction:** index coverage evaluation ([#983](https://github.com/morluto/rea/issues/983)) ([f26c8b5](https://github.com/morluto/rea/commit/f26c8b5b8cff10b93173359b5453874d659f2440))
* **setup:** reuse initial diagnostics during planning ([#940](https://github.com/morluto/rea/issues/940)) ([118d43e](https://github.com/morluto/rea/commit/118d43e787e38857714852cc846b1b604a61950d))


### Code Refactoring

* add incremental capability migration safeguards ([#819](https://github.com/morluto/rea/issues/819)) ([75f50d8](https://github.com/morluto/rea/commit/75f50d86f6d504f4dd97a707871d39ec022b3047))
* **android:** group layered source and verification ([#873](https://github.com/morluto/rea/issues/873)) ([8e8921d](https://github.com/morluto/rea/commit/8e8921d40c63b40ab7e1598f672063dd304d93f0))
* **apple:** group artifact producers and verification ([#952](https://github.com/morluto/rea/issues/952)) ([ef1a0cc](https://github.com/morluto/rea/commit/ef1a0cc65af7918ef7204a39f42a4299b486c453))
* **artifacts:** isolate JavaScript file acquisition ([#916](https://github.com/morluto/rea/issues/916)) ([f0a68dc](https://github.com/morluto/rea/commit/f0a68dce60e81b4d2f420bf774b61957a37326ac))
* **binary:** group session selection and snapshot ownership ([#886](https://github.com/morluto/rea/issues/886)) ([dd114d3](https://github.com/morluto/rea/commit/dd114d39801973e958a582c8fcba7ccce0e50299))
* **binary:** move production composition outside application workflows ([#965](https://github.com/morluto/rea/issues/965)) ([33d4761](https://github.com/morluto/rea/commit/33d4761cc7a96630b7c2fed890df83d433c45914))
* **browser:** align inspector exclusions with canonical vocabulary ([#834](https://github.com/morluto/rea/issues/834)) ([de9593a](https://github.com/morluto/rea/commit/de9593ad48c0b97507f18949b7ad86ad9c743ebc))
* **cli:** split core analysis command registrar ([#858](https://github.com/morluto/rea/issues/858)) ([8b9940a](https://github.com/morluto/rea/commit/8b9940a7b5d3fcd5a8eda6d397f0ab7c3aaf2ac9))
* colocate investigation record implementation ([#867](https://github.com/morluto/rea/issues/867)) ([bb19c94](https://github.com/morluto/rea/commit/bb19c9477ef3eefd9c5b2e6cabe78cc94e6779ae))
* compose investigation record ownership ([#845](https://github.com/morluto/rea/issues/845)) ([ce73c3f](https://github.com/morluto/rea/commit/ce73c3fed2e5fd20ae0113579345a69763eb7655))
* declare auxiliary capabilities from source ([#853](https://github.com/morluto/rea/issues/853)) ([4a6c17c](https://github.com/morluto/rea/commit/4a6c17ce83dfd20412f0e168525314a20c61169e))
* **domain:** consolidate property-key extraction behind semanticStaticPropertyKey ([#823](https://github.com/morluto/rea/issues/823)) ([764ff05](https://github.com/morluto/rea/commit/764ff05231f1a666dfa655492da42b4b6ba742c3))
* **domain:** converge comparison mechanics on shared vocabulary ([#824](https://github.com/morluto/rea/issues/824)) ([c13c9d4](https://github.com/morluto/rea/commit/c13c9d41f8441a711266adee21429fb7433a6aa1))
* **domain:** extract artifact path syntax helpers ([#830](https://github.com/morluto/rea/issues/830)) ([ef535b8](https://github.com/morluto/rea/commit/ef535b81fefc358b0bdb655e5aa057fc3949ce5f))
* **domain:** extract source-map envelope walk and disambiguate stringValue ([#828](https://github.com/morluto/rea/issues/828)) ([64ebdf4](https://github.com/morluto/rea/commit/64ebdf45016bda679674cbd2287576eadf66a1fc))
* **domain:** map validation taxonomies and add inventory Result seam ([#833](https://github.com/morluto/rea/issues/833)) ([78f4848](https://github.com/morluto/rea/commit/78f4848d70ce462426e9f221d6e7b3e34219bf46))
* **domain:** split Interface Builder keyed-archive parse from graph builder ([#859](https://github.com/morluto/rea/issues/859)) ([da09706](https://github.com/morluto/rea/commit/da0970672da725dbb095ffcaefad07303ae85aab))
* **firmware:** group layered source and verification ([#878](https://github.com/morluto/rea/issues/878)) ([507e8b3](https://github.com/morluto/rea/commit/507e8b3c7be75f8de69be214618394aca3585404))
* **ghidra:** extract createClient and load-image attestation ([#856](https://github.com/morluto/rea/issues/856)) ([b7df5b7](https://github.com/morluto/rea/commit/b7df5b78052539e57967db8e6562befd70c6ebdc))
* give Inspector its own capability directory ([#869](https://github.com/morluto/rea/issues/869)) ([021ba69](https://github.com/morluto/rea/commit/021ba690b07eab4b990be47f90946db9f70e0fc0))
* **javascript:** group application workflows and verification ([#896](https://github.com/morluto/rea/issues/896)) ([0804722](https://github.com/morluto/rea/commit/0804722cdf721a8d767d02f9342ebdf8d186f7e1))
* **javascript:** group domain semantics and contracts ([#907](https://github.com/morluto/rea/issues/907)) ([f6a58f1](https://github.com/morluto/rea/commit/f6a58f10629614fb7a6970421218b73d41bce6a5))
* **managed:** group capability workflows and verification ([#926](https://github.com/morluto/rea/issues/926)) ([28713f9](https://github.com/morluto/rea/commit/28713f9b4dcb882f0e811653890fde70cb5fdadb))
* **native:** group analyst semantics workflows and contracts ([#973](https://github.com/morluto/rea/issues/973)) ([ea4db4c](https://github.com/morluto/rea/commit/ea4db4c9f7cbc10dc701c4d5770109c08952a5b8))
* **native:** split Apple dispatch metadata decode facets ([#855](https://github.com/morluto/rea/issues/855)) ([676959e](https://github.com/morluto/rea/commit/676959ecb55b606a567af3d2eb3d3edc96f0aa2f))
* **provider:** declare deep capabilities from source ([#892](https://github.com/morluto/rea/issues/892)) ([b808e2d](https://github.com/morluto/rea/commit/b808e2d6bbbae38c1ff2e293e1cf77464d889bdd))
* share Android and firmware provider factories ([#826](https://github.com/morluto/rea/issues/826)) ([3ed59b2](https://github.com/morluto/rea/commit/3ed59b281247f2180b3c79e658078507e4cc1be2))


### Documentation

* add concise lawful-use disclaimer ([#888](https://github.com/morluto/rea/issues/888)) ([4037c65](https://github.com/morluto/rea/commit/4037c6545dc8cc47f4602d8f06e5329ed641cdbb))
* add DX-Ball reconstruction showcase ([#876](https://github.com/morluto/rea/issues/876)) ([895079d](https://github.com/morluto/rea/commit/895079dd093f02487789d9aa967f0cccbfe379d8))
* add prominent website and showcase links to READMEs ([2ccc86c](https://github.com/morluto/rea/commit/2ccc86cd13d71f08b553d3b9962175144b882539))
* add README star history chart ([#850](https://github.com/morluto/rea/issues/850)) ([11f27de](https://github.com/morluto/rea/commit/11f27deddf88703368942d3ddfc239a7ebe72e3e))
* add website and showcase links to READMEs ([#930](https://github.com/morluto/rea/issues/930)) ([2ccc86c](https://github.com/morluto/rea/commit/2ccc86cd13d71f08b553d3b9962175144b882539))
* **apple:** describe directory-based framework plist ambiguity ([6d74992](https://github.com/morluto/rea/commit/6d74992efed3271e8370c505afdde347609f8353))
* audit and improve localized readmes translations and wording ([00a6ac3](https://github.com/morluto/rea/commit/00a6ac3de99f432bd6dbb88148a2aab5f8d3d338))
* clarify NativeAOT scope and regenerate conformance ledger ([c945931](https://github.com/morluto/rea/commit/c945931961cbd488163c6d92ef91336ed506942e))
* fix stale IDA roadmap item, mermaid paths, toolchain wording ([d2aed17](https://github.com/morluto/rea/commit/d2aed172ab79d98ff4e62c14d8f34cc49c1d17b4))
* move quick start up and mark skill install optional ([554e9b1](https://github.com/morluto/rea/commit/554e9b1612f7799c2bc7177eb1a9b04a0f27d2e9))
* note Cloud Agent Node.js toolchain ([#837](https://github.com/morluto/rea/issues/837)) ([6aa6350](https://github.com/morluto/rea/commit/6aa6350c800796d0953937e894ff176ae248e930))
* publish VitePress documentation on GitHub Pages ([c78fe69](https://github.com/morluto/rea/commit/c78fe6990bcface6853ac5c11c90df6bc0df562d))
* separate ambiguous and unavailable provider recovery ([c3f2b8e](https://github.com/morluto/rea/commit/c3f2b8e7742915dc27ab7c801a8a1a9127169896))
* show task-scoped readiness and provider preference in the quick start ([880cca1](https://github.com/morluto/rea/commit/880cca1bca497bb53c97a821b470df0f2235e043))
* show task-scoped readiness and provider preference in the quick start ([5fd0db3](https://github.com/morluto/rea/commit/5fd0db37d94f1c1a0495920c79e121d799da0d30)), closes [#726](https://github.com/morluto/rea/issues/726)
* update release boundary to npm 4.1.0 with Windows native bundle ([69be514](https://github.com/morluto/rea/commit/69be514c67c8b2eb8b450355a9782d9237748fda))
* **website:** add Notion case study and improve onboarding ([a6ba772](https://github.com/morluto/rea/commit/a6ba772c08e2648e6602787a0ea537d75d72802d))
* **website:** add TH04 bullet-ring case study ([f8d84da](https://github.com/morluto/rea/commit/f8d84da127fad871050c098b004a503b36795ad0))
* **website:** add worked guides and keep Pages publishing manual ([#925](https://github.com/morluto/rea/issues/925)) ([4f25ee3](https://github.com/morluto/rea/commit/4f25ee33dcd4195f8d877f8835f81c4e08c95235))
* **website:** clarify guides and case studies ([5065fcd](https://github.com/morluto/rea/commit/5065fcd5205ec7c0d259131431c2cf54d9f69cf6))


### Tests

* **artifacts:** report compiled connector records when a storyboard route is missing ([d421d3f](https://github.com/morluto/rea/commit/d421d3f286ce515b5126859a0f9cac60667a168e))
* **artifacts:** report observed action routes when a compiled route is missing ([c60b737](https://github.com/morluto/rea/commit/c60b737f7db8e2c9a1982cdb4357fcda1f47ff08))
* **artifacts:** write the storyboard fixture's action in Cocoa syntax ([53bfa7e](https://github.com/morluto/rea/commit/53bfa7e3f792cdb9f2e95fc954f3616426414bcc))
* eliminate fixture races and prune redundant scaffolding ([#849](https://github.com/morluto/rea/issues/849)) ([f72931d](https://github.com/morluto/rea/commit/f72931d9dd54609bfca422750fc2667f80af691c))


### Continuous Integration

* consolidate macOS native baseline checks ([#935](https://github.com/morluto/rea/issues/935)) ([810fe53](https://github.com/morluto/rea/commit/810fe53e799b89dc215c52c9245d36fb2a44d9c4))
* verify native arm64 and Intel macOS workflows ([#898](https://github.com/morluto/rea/issues/898)) ([4801a24](https://github.com/morluto/rea/commit/4801a24089964860db7f4855be21d2d4313c7eab))

## [4.1.0](https://github.com/morluto/rea/compare/rea-agents-4.0.1...rea-agents-4.1.0) (2026-10-06)


### Features

* **android:** integrate static APK analysis with headless JADX ([#738](https://github.com/morluto/rea/issues/738)) ([904d03e](https://github.com/morluto/rea/commit/904d03e987a6c498561b314a266202dee84b13ab))
* **evidence:** accept exact retained application references ([#734](https://github.com/morluto/rea/issues/734)) ([d0f3480](https://github.com/morluto/rea/commit/d0f3480a3cb9887499c2b188c783dd1c4db09787))
* **firmware:** integrate Binwalk and Unblob analysis ([5a7c769](https://github.com/morluto/rea/commit/5a7c769692c21efc4cc0e5ebf06a9f2534dc75ed))
* **ghidra:** add atomic function annotation edits ([#709](https://github.com/morluto/rea/issues/709)) ([9bab553](https://github.com/morluto/rea/commit/9bab55337ab10616be6929afddb08fb19fbb8ab7))
* **ghidra:** admit explicit DOS COM analysis ([#702](https://github.com/morluto/rea/issues/702)) ([5bcb664](https://github.com/morluto/rea/commit/5bcb6645b561e666b7e07dd8f38d2296fa7cbba8))
* **ghidra:** enable Windows x64 read-only analysis ([#699](https://github.com/morluto/rea/issues/699)) ([26881da](https://github.com/morluto/rea/commit/26881da76aa320c8529fcc741df0fc9898d97bdc))
* **ghidra:** integrate optional NativeAOT metadata recovery ([#748](https://github.com/morluto/rea/issues/748)) ([fb679b6](https://github.com/morluto/rea/commit/fb679b63c27e6c5f137532953cfa24a2ffb1aaf2))
* **ghidra:** verify DOS load images and expose memory evidence ([#697](https://github.com/morluto/rea/issues/697)) ([a6a8f67](https://github.com/morluto/rea/commit/a6a8f67649cab558b0de11601e65425f280c7170))
* **ida:** add read-only GUI and headless MCP providers ([#754](https://github.com/morluto/rea/issues/754)) ([8238232](https://github.com/morluto/rea/commit/82382324855a3a4ed51d2cdc3b2b455c9e8419e2))
* **setup:** support Command Code MCP registration ([#645](https://github.com/morluto/rea/issues/645)) ([7f1ae42](https://github.com/morluto/rea/commit/7f1ae42f71ce85547d317eed5e62fa330d9876bb))


### Bug Fixes

* **android:** validate explicit Java runtime ([#742](https://github.com/morluto/rea/issues/742)) ([7390390](https://github.com/morluto/rea/commit/739039092f98c67e8e6ccfb1f8445e8f13ac8f15))
* **artifacts:** make extraction output tree work on Windows ([#753](https://github.com/morluto/rea/issues/753)) ([c8e66c7](https://github.com/morluto/rea/commit/c8e66c704a70f5133922aa1bd1a3ba42959093ba))
* **browser:** classify CSP host sources by their own origin ([#707](https://github.com/morluto/rea/issues/707)) ([1d15bcb](https://github.com/morluto/rea/commit/1d15bcb9ecd7efa487a8fd3f0d9755bd60051722))
* **browser:** keep bare module locations unresolved ([#676](https://github.com/morluto/rea/issues/676)) ([8189081](https://github.com/morluto/rea/commit/8189081511441f0e3909b21b80c21c658ec9a453))
* **ci:** upload Vitest blob reports from current path ([77799e6](https://github.com/morluto/rea/commit/77799e6c90ce36cd52e45b62c9cba2d46641c4cf))
* **cli:** disable unmanaged skill synchronization ([433ebda](https://github.com/morluto/rea/commit/433ebda8b492f388faf6e6cac63ccc6f9c2d8d7e))
* **cli:** disable unmanaged skill synchronization ([2c1bf92](https://github.com/morluto/rea/commit/2c1bf9201040ed3d60f475af9129b7bf85a508fa))
* **cli:** fail when JSON input files cannot be parsed ([18c1829](https://github.com/morluto/rea/commit/18c18290d048b78a435f6864dfc778a9fea0af2e))
* **cli:** fail when JSON input files cannot be parsed ([3201f05](https://github.com/morluto/rea/commit/3201f0538dc88e54bce00decf689bf9b5603bfd3))
* **cli:** include build step in missing-runtime recovery ([6a37346](https://github.com/morluto/rea/commit/6a37346acb9829acaab0e2042624e6ea0d03e2a9))
* **cli:** include build step in missing-runtime recovery ([ae72abd](https://github.com/morluto/rea/commit/ae72abd019b25347bfc7593b5dcadc5a2cbc3786))
* **cli:** report reference-source import failures ([00eb03d](https://github.com/morluto/rea/commit/00eb03d0f2247da95dfa7bda0f41a0f366a25dd9))
* **cli:** report reference-source import failures ([431e8eb](https://github.com/morluto/rea/commit/431e8ebfcfba2925904c0deb4888bbd3755b17bf))
* **comparison:** break function collection collation ties ([c3d013b](https://github.com/morluto/rea/commit/c3d013b2fd5c3a32dfa73ef40dafdaeaf935f37e))
* **comparison:** break function collection collation ties ([3aaf7e2](https://github.com/morluto/rea/commit/3aaf7e2c54029a456145d6e3287fd9122f3abbe3))
* **comparison:** break JSON shape collation ties ([217e8cf](https://github.com/morluto/rea/commit/217e8cf59f49e2f68b394fbcbc87f914dbee97ee))
* **comparison:** break JSON shape collation ties ([805c338](https://github.com/morluto/rea/commit/805c338f360184d73ae335a723fca656830d6328))
* **comparison:** retain container-only export shape paths ([a55b5bb](https://github.com/morluto/rea/commit/a55b5bb8ee400ef5565954d57916e8aae7dac760))
* **comparison:** retain container-only export shape paths ([7864d66](https://github.com/morluto/rea/commit/7864d665e15edec29ade0f3fb7ac374b8579c2c0))
* **dotnet:** preserve leading Unicode content in metadata strings ([#667](https://github.com/morluto/rea/issues/667)) ([ddea063](https://github.com/morluto/rea/commit/ddea06360a09508a0ff695ab6e141eff19534619))
* **electron:** respect computed option keys and overrides ([af48fe8](https://github.com/morluto/rea/commit/af48fe879161ee749692751b3e29ba06b63b7409))
* **electron:** respect computed option keys and overrides ([98de338](https://github.com/morluto/rea/commit/98de3380e3062cb25778263bfea07b215a09b39c))
* **evidence:** admit current process provider identity ([ab5a1c6](https://github.com/morluto/rea/commit/ab5a1c61b12475c554a5e4d60b48b642b2464bbb))
* **evidence:** admit current process provider identity ([d311940](https://github.com/morluto/rea/commit/d311940f2414fe5cceb750de4464b681bb44ae1e))
* **firmware:** validate configured executables ([#751](https://github.com/morluto/rea/issues/751)) ([9a4e6da](https://github.com/morluto/rea/commit/9a4e6da5a96ed2708a0f628b436dcd7415999327))
* **ghidra:** preserve request and shutdown failure diagnostics ([#647](https://github.com/morluto/rea/issues/647)) ([19f8cdd](https://github.com/morluto/rea/commit/19f8cddfd6f283188567b8ff1e49b810d79952ee))
* **ghidra:** refuse ambiguous universal Mach-O imports ([b1b687f](https://github.com/morluto/rea/commit/b1b687fb75325c0275a0cf161843fc5969ba1d47))
* **ghidra:** refuse ambiguous universal Mach-O imports ([6582b24](https://github.com/morluto/rea/commit/6582b2433a955167e33246ad07de1a40bcb20144))
* **hopper:** retain shutdown request diagnostics ([8d7071d](https://github.com/morluto/rea/commit/8d7071da4c61c5cfb4894be6536405affd90f276))
* **hopper:** retain shutdown request diagnostics ([7254871](https://github.com/morluto/rea/commit/72548712fea972b920834663a5e2ceea4738ce1e))
* integrate 14 approved fix PRs (668,671,673,675,678-681,685-690) ([#705](https://github.com/morluto/rea/issues/705)) ([cf06115](https://github.com/morluto/rea/commit/cf061159ab69a746675e48896fa953d6990c05f9))
* **javascript:** count all source line terminators ([e60aa11](https://github.com/morluto/rea/commit/e60aa1110800e1309b482e7a44ecd1762bade992))
* **javascript:** count all source line terminators ([03bc6d3](https://github.com/morluto/rea/commit/03bc6d36db94e70c709557cb7302d40af9e99e6b))
* **javascript:** expose result schema failures ([6d1f39b](https://github.com/morluto/rea/commit/6d1f39b250f8a1c6f924b1a6b9d26d56dff4beee))
* **javascript:** expose result schema failures ([99263a7](https://github.com/morluto/rea/commit/99263a720d7106aff059ad7fa43849151a94c963))
* **javascript:** hash graph and evidence JSON incrementally ([#646](https://github.com/morluto/rea/issues/646)) ([9f42495](https://github.com/morluto/rea/commit/9f42495d11100adc8646de5c8b62762ab9715ae6))
* **javascript:** preserve path.resolve reset semantics ([863ed47](https://github.com/morluto/rea/commit/863ed47de2e35ef9b734e45e3bb44ea9e9dc8ff6))
* **javascript:** preserve path.resolve reset semantics ([4177377](https://github.com/morluto/rea/commit/417737748aa96ba38ced7b0b22dbb972187f2ee0))
* **javascript:** preserve primitive addition coercion ([#666](https://github.com/morluto/rea/issues/666)) ([94cc847](https://github.com/morluto/rea/commit/94cc8475e0e9e24cd2e8345bd36a743a979e3620))
* **javascript:** preserve unknown branches in primitive unions ([75a75cb](https://github.com/morluto/rea/commit/75a75cbb20aa9b2148f9fd0547f613eadda68edd))
* **javascript:** preserve unknown branches in primitive unions ([9a2f395](https://github.com/morluto/rea/commit/9a2f3950286a01922be0b07b29c4aefee466ec1e))
* **javascript:** read source-map directives only from comments ([#672](https://github.com/morluto/rea/issues/672)) ([7f1fa64](https://github.com/morluto/rea/commit/7f1fa64019e01a654ad0eb80b47d268a58f04e57))
* **javascript:** scope candidate ambiguity to query traversal ([6ad62ce](https://github.com/morluto/rea/commit/6ad62cec6abf182a52cf9844145e147fb6399c8e))
* **javascript:** scope candidate ambiguity to query traversal ([f94fc79](https://github.com/morluto/rea/commit/f94fc7967b2e5604c144d3638515caad6273a0c6))
* **mcp:** retain shutdown failure diagnostics ([09c249d](https://github.com/morluto/rea/commit/09c249deb86068503611fc474e76018d5c2a4d0b))
* **mcp:** retain shutdown failure diagnostics ([fd008cd](https://github.com/morluto/rea/commit/fd008cd8e0b8277e691efd8e69dc96ac8e188d9e))
* **native:** inspect mixed-signature Mach-O slices ([1dccd0d](https://github.com/morluto/rea/commit/1dccd0dee04abfdc80e8b48e3f05fa39cccf0feb))
* **native:** inspect mixed-signature Mach-O slices ([66f3cfa](https://github.com/morluto/rea/commit/66f3cfa594a86cbf1f21fc6d2eca1a82e236c896))
* **native:** retain spaced symbols in dyld inventory ([#669](https://github.com/morluto/rea/issues/669)) ([fa02df9](https://github.com/morluto/rea/commit/fa02df9ad3bc3139ef10422dedffac88c4d51d36))
* **native:** select concrete arm64e Mach-O slices ([f04445c](https://github.com/morluto/rea/commit/f04445c57c597a8312211139b75da706cb0c2a96))
* **native:** select concrete arm64e Mach-O slices ([fd3282a](https://github.com/morluto/rea/commit/fd3282a87e40417cf3d7d6211743809f9bad2dc8))
* **process:** honor disabled PID normalization in samples ([44b3627](https://github.com/morluto/rea/commit/44b3627ab0b32c42e545dd2fd095006d249a77f6))
* **process:** honor disabled PID normalization in samples ([a4e5736](https://github.com/morluto/rea/commit/a4e57366dd75077bde07f25c7966204cedad929e))
* **process:** scope comparison unknowns to their evidence ([#732](https://github.com/morluto/rea/issues/732)) ([9dd6cef](https://github.com/morluto/rea/commit/9dd6cef90abf89f9191bce942e31900870231968))
* **reconstruction:** accept function comparison source parameters ([c3bc38b](https://github.com/morluto/rea/commit/c3bc38bf6c74d2175a4680530dcadd6cab0e7791))
* **reconstruction:** accept function comparison source parameters ([7a96391](https://github.com/morluto/rea/commit/7a96391001780012f704f4ef5cb6597baa590b7d))
* **reference:** bound Dockerfile language detection ([132a3a4](https://github.com/morluto/rea/commit/132a3a46be648b036ed36372a50d6e32a9e7f2e5))
* **reference:** bound Dockerfile language detection ([53fa559](https://github.com/morluto/rea/commit/53fa55937f241fc9ef3091eb22314cc370c749b9))
* **reference:** classify test suffixes before extensions ([e828acc](https://github.com/morluto/rea/commit/e828acce0e0bf3808773590cf2dbb0bc8227df7b))
* **reference:** classify test suffixes before extensions ([8b228ae](https://github.com/morluto/rea/commit/8b228ae7010144b69a243c9682aeb0a1dc4249a3))
* **reference:** distinguish computed require member names ([ba35b55](https://github.com/morluto/rea/commit/ba35b5509db60c18dd43e350e0dd4a0b5f229c69))
* **reference:** distinguish computed require member names ([df6e476](https://github.com/morluto/rea/commit/df6e476d67b2719c4b998daa3e9ad8a4b157ace2))
* **reference:** preserve unresolved absolute module specifiers ([#670](https://github.com/morluto/rea/issues/670)) ([c8aed47](https://github.com/morluto/rea/commit/c8aed4740d52b1eecaa93b3a527e8b3814dc88a4))
* **reference:** read linked worktree commit provenance ([#677](https://github.com/morluto/rea/issues/677)) ([d565ecd](https://github.com/morluto/rea/commit/d565ecdc257514f5d0c5a412081e322fc66d4215))
* **reference:** recognize CMake build manifests ([#665](https://github.com/morluto/rea/issues/665)) ([1a24be5](https://github.com/morluto/rea/commit/1a24be574d1860931ff8d4c8ec07f3968fff9fd5))
* **reference:** retain dynamic import relationships ([a5d2986](https://github.com/morluto/rea/commit/a5d2986b1e517b71a1ed51be433c95e975eafe32))
* **reference:** retain dynamic import relationships ([b89de8f](https://github.com/morluto/rea/commit/b89de8feab389477a468f0b89b8dfa35d7ddc102))
* **reference:** retain recovered parser diagnostics ([11d0ef2](https://github.com/morluto/rea/commit/11d0ef2e09308ac06889865b3fcf356b8ffa647f))
* **reference:** retain recovered parser diagnostics ([ed3a7f0](https://github.com/morluto/rea/commit/ed3a7f070cf0793e22b9a0bbfd1f2ebe9dabcfd0))
* **setup:** accept leading BOM in JSON client configs ([a5b970c](https://github.com/morluto/rea/commit/a5b970c6bf6848145a82de51c001410aa4d50f6f))
* **setup:** accept leading BOM in JSON client configs ([fe843ec](https://github.com/morluto/rea/commit/fe843ec0b101544e22d7599d93b36377d3e3bc34))
* **setup:** align Node runtime checks with package engines ([5802ef8](https://github.com/morluto/rea/commit/5802ef8746412649bb641332f2fa7e69bb1a86a3))
* **setup:** align Node runtime checks with package engines ([ea0b733](https://github.com/morluto/rea/commit/ea0b733687582d6cc28b42beaf2fc7a48be07b6a))
* **target:** explain the JavaScript directory analysis route ([#733](https://github.com/morluto/rea/issues/733)) ([8d44b3e](https://github.com/morluto/rea/commit/8d44b3edd36b528c308e32328552ca386dc43e91))
* **trace:** match typed seeds against member arrays ([65c8797](https://github.com/morluto/rea/commit/65c879757ea09fabc5fc036d6e3395fd2939995c))
* **trace:** match typed seeds against member arrays ([38ebd54](https://github.com/morluto/rea/commit/38ebd54776d661ced2e6cc2c5e4b260653a086d9))


### Code Refactoring

* **app:** split Setup and ProcessOwnership modules ([#628](https://github.com/morluto/rea/issues/628)) ([3c84080](https://github.com/morluto/rea/commit/3c84080aab5e5aa6c9fc14bafa07c635b537b64d))
* **cli:** collapse duplicate CLI layer into src/cli ([#630](https://github.com/morluto/rea/issues/630)) ([494d4db](https://github.com/morluto/rea/commit/494d4db6d9d519f9258a25504cf29b07d61fbb9f))
* **contracts:** split tool contracts by family ([#634](https://github.com/morluto/rea/issues/634)) ([5295d56](https://github.com/morluto/rea/commit/5295d56b105074b290e0d881df43cd13e34a2f8b))
* **domain:** consolidate canonical ordering and digest helpers ([#624](https://github.com/morluto/rea/issues/624)) ([ba3869c](https://github.com/morluto/rea/commit/ba3869c597133b63fdcc0077c558923ae2e17a3f))
* **domain:** split error taxonomy into thematic modules ([#636](https://github.com/morluto/rea/issues/636)) ([735c100](https://github.com/morluto/rea/commit/735c10059ca161967d71ccf8fa3f62011d2a22ca))
* **native:** extract FAT header format switch in Mach-O slice selection ([#632](https://github.com/morluto/rea/issues/632)) ([38b2933](https://github.com/morluto/rea/commit/38b293329ca06c424a58bb59a28728f19015ce22))
* **runtime:** centralize safe JSON parsing and preserve error causes ([#629](https://github.com/morluto/rea/issues/629)) ([e7f54b3](https://github.com/morluto/rea/commit/e7f54b3310b7f45af11c1754e468d4d3804191db))
* **runtime:** name all silent catch causes without changing diagnostics ([#637](https://github.com/morluto/rea/issues/637)) ([5f27e02](https://github.com/morluto/rea/commit/5f27e02fae670774667de3618c88ba2ab0e7b661))


### Documentation

* add the official Trendshift badge to README headers ([b6c21b1](https://github.com/morluto/rea/commit/b6c21b1db5d4ff4be0968aa26693916537622a06))
* add the official Trendshift badge to README headers ([7d4ed59](https://github.com/morluto/rea/commit/7d4ed59816388409885310f40c12dfdcdd2d9246))
* align MCP discovery and skill guidance with the stable catalog ([#664](https://github.com/morluto/rea/issues/664)) ([39db9fe](https://github.com/morluto/rea/commit/39db9fe4245cc8142f57f4feeadaff64cb894e31))
* **browser:** add an interaction example that captures the visible result ([#750](https://github.com/morluto/rea/issues/750)) ([91daaa6](https://github.com/morluto/rea/commit/91daaa68aea3bbee02b837ac64d3ad13127d601e))
* clarify onboarding and align provider guidance ([#745](https://github.com/morluto/rea/issues/745)) ([5af1699](https://github.com/morluto/rea/commit/5af169910391f6b95492865247fabf3c4735a9d6))
* correct CLI examples and documentation checks ([#655](https://github.com/morluto/rea/issues/655)) ([fc80ea8](https://github.com/morluto/rea/commit/fc80ea88dfb7bde43e89db0f341c99d7b53c1a7c))
* fix architecture diagram and pretty-print tool catalog ([#626](https://github.com/morluto/rea/issues/626)) ([5e7f35c](https://github.com/morluto/rea/commit/5e7f35c7c3ea8d504421a2623eafd1d73fea08a0))
* **ghidra:** explain first-query deadlines and recovery ([#736](https://github.com/morluto/rea/issues/736)) ([e2c23f3](https://github.com/morluto/rea/commit/e2c23f3640f83c13587603c763dbd7b5ef1bbbb0))
* **hopper:** document HopperTargetLease realpath fallback ([#711](https://github.com/morluto/rea/issues/711)) ([d3f498c](https://github.com/morluto/rea/commit/d3f498ceec65e4f61f39036ab943ace7ef1b9de5))
* **installation:** pin manual MCP registration to the release version ([#658](https://github.com/morluto/rea/issues/658)) ([8dd1d84](https://github.com/morluto/rea/commit/8dd1d8447146b9962ec7ab2f245b0fe47d3ddf44))
* update Trendshift repository badge ([3f6d6dc](https://github.com/morluto/rea/commit/3f6d6dc756d99ca6e7cdc1737522842fcbaee839))


### Tests

* extract shared fixtures, drop knip carve-outs ([#627](https://github.com/morluto/rea/issues/627)) ([55e5eb0](https://github.com/morluto/rea/commit/55e5eb090bb3d6cf347d7cc2f8f028b35b7461ba))
* **hopper:** synchronize startup cancellation with launcher readiness ([#662](https://github.com/morluto/rea/issues/662)) ([88a3c3f](https://github.com/morluto/rea/commit/88a3c3f8a4bf5cb31f60bca4696431c4e4512b30))

## [4.0.1](https://github.com/morluto/rea/compare/rea-agents-4.0.0...rea-agents-4.0.1) (2026-10-05)


### Bug Fixes

* **release:** allow npm propagation time ([2ef02ce](https://github.com/morluto/rea/commit/2ef02ced1603809f0fc6984612de31dce1801dd8))

## [4.0.0](https://github.com/morluto/rea/compare/rea-agents-3.2.1...rea-agents-4.0.0) (2026-10-05)


### ⚠ BREAKING CHANGES

* Managed comparison metadata adds exact-signature matching and its count, and name_matching now reports exact-signature-fallback.
* **setup:** unscoped setup refreshes only existing REA-owned registrations. Use --all-detected to configure every detected client. Setup JSON contains a compact doctor summary; use rea doctor for full diagnostics. Cancellation and successful dry runs now exit successfully.
* Remove controlled replay, Node characterization, finite replay-machine, managed runtime planning, and redundant string-tracing tools. Retire process replay, shims, reactive scenarios, custom checkpoints, and active browser replay and origin-scope inputs.
* **tools:** Removed permission configuration and policy commands, approval fields, filesystem scope inputs, and fixed confirmation options. Process capture inherits the host environment and accepts command names; callers must refresh tool schemas and migrate removed fields.

### Features

* **ghidra:** add DOS MZ analysis and complete function extents ([#556](https://github.com/morluto/rea/issues/556)) ([4f099a1](https://github.com/morluto/rea/commit/4f099a10f819125d52bd8baed9a9018496212eab))
* **native:** add inspection primitives, dispatch traces and approved UI observation ([#500](https://github.com/morluto/rea/issues/500)) ([4fbc501](https://github.com/morluto/rea/commit/4fbc501121e96b33665a76cad2e5c3e8ac2e2c6d))
* **setup:** expand agent integrations and verify updates ([#577](https://github.com/morluto/rea/issues/577)) ([6256b68](https://github.com/morluto/rea/commit/6256b6866616fa0c3137a77ebd31cf34155a642f))


### Bug Fixes

* **artifacts:** break directory child collation ties ([#587](https://github.com/morluto/rea/issues/587)) ([b37e47c](https://github.com/morluto/rea/commit/b37e47c9f729a66008b1dc8b0a1bb266e79c2776))
* **artifacts:** exclude removed paths from unchanged counts ([#569](https://github.com/morluto/rea/issues/569)) ([52bf709](https://github.com/morluto/rea/commit/52bf709bcefb17ab07e1f9c47c5fadf5eca9bd4e))
* **artifacts:** expand nested ASARs on Windows ([#582](https://github.com/morluto/rea/issues/582)) ([ebb4c45](https://github.com/morluto/rea/commit/ebb4c45b6892ab60f2c81e05fbb4cb528ffbffc4))
* **artifacts:** interrupt ZIP extraction under backpressure ([#594](https://github.com/morluto/rea/issues/594)) ([50f7e81](https://github.com/morluto/rea/commit/50f7e81432001239ca8b5de3a9cfe8f5980d2711))
* **artifacts:** preserve archive entry types and host paths ([#581](https://github.com/morluto/rea/issues/581)) ([28e0f4e](https://github.com/morluto/rea/commit/28e0f4e9ec09ae35b26920e4c6925f48770bf5ed))
* **artifacts:** refresh cached ASAR headers for each inventory ([#574](https://github.com/morluto/rea/issues/574)) ([f5013c5](https://github.com/morluto/rea/commit/f5013c50ca81795f91fd945fae2fb76f9dbe0f97))
* **artifacts:** resolve parents after archive enumeration ([#578](https://github.com/morluto/rea/issues/578)) ([8eac290](https://github.com/morluto/rea/commit/8eac290e8d716817526ab7f628e83c75fb33d06b))
* **artifacts:** respect XML plist byte-order marks ([#514](https://github.com/morluto/rea/issues/514)) ([23c4eba](https://github.com/morluto/rea/commit/23c4eba5b38b8de4f9547d879f2c3e54f741b1e1))
* **artifacts:** retain expanded ASAR container parents ([#583](https://github.com/morluto/rea/issues/583)) ([00fa974](https://github.com/morluto/rea/commit/00fa97422f585db878ffe5d1613c56608916f972))
* **artifacts:** retain relative paths in directory identities ([#580](https://github.com/morluto/rea/issues/580)) ([348323d](https://github.com/morluto/rea/commit/348323dd23360bbac3841a9632ffcd08290566d2))
* **browser:** capture popup network and report early event gaps ([#614](https://github.com/morluto/rea/issues/614)) ([f557207](https://github.com/morluto/rea/commit/f557207887ca9336f3d3c5fc02c76c354c1b2945))
* **browser:** capture selected events in popup pages ([#600](https://github.com/morluto/rea/issues/600)) ([a3bf4a0](https://github.com/morluto/rea/commit/a3bf4a0944ce5a52e100470273b91fdd48ebce49))
* **browser:** derive source-map imports from syntax nodes ([#588](https://github.com/morluto/rea/issues/588)) ([bae87b4](https://github.com/morluto/rea/commit/bae87b4ded343b34c4226b5e5d491145db7f85ff))
* **browser:** distinguish duplicate screenshot frame events ([#612](https://github.com/morluto/rea/issues/612)) ([1bd641d](https://github.com/morluto/rea/commit/1bd641d39f58461566e4a3f07fa00f84f34e87ad))
* **browser:** ignore duplicate frame navigations and read block-form source map directives ([#546](https://github.com/morluto/rea/issues/546)) ([828395d](https://github.com/morluto/rea/commit/828395d510bd4f29525e5a0807a550a2daad885c))
* **browser:** keep subresource redirects out of page navigation scope ([#524](https://github.com/morluto/rea/issues/524)) ([9c28f3c](https://github.com/morluto/rea/commit/9c28f3c4c0840fd7424dc669db1fb9baa1dde5d7))
* **browser:** preserve RGB PNG transparent samples ([#595](https://github.com/morluto/rea/issues/595)) ([9997152](https://github.com/morluto/rea/commit/9997152c2d3127162161a2b945f506f0e834be38))
* **browser:** release cancelled CDP cleanup without waiting for responses ([#517](https://github.com/morluto/rea/issues/517)) ([488fd5f](https://github.com/morluto/rea/commit/488fd5f60be3b2900c27a915c73322b9cb5eabb5))
* **browser:** release discarded source-map response bodies ([#611](https://github.com/morluto/rea/issues/611)) ([8642055](https://github.com/morluto/rea/commit/864205570a0a9452f96c11feacd00338d026f17b))
* **browser:** resolve redirected source map paths from final URL ([#518](https://github.com/morluto/rea/issues/518)) ([056c123](https://github.com/morluto/rea/commit/056c1237591de3710cb96a51ddd71fa94317b906))
* **cli:** fail commands returning projected analysis errors ([#506](https://github.com/morluto/rea/issues/506)) ([2fd1196](https://github.com/morluto/rea/commit/2fd11961cfba0c2d211a1aa643cbf05fa4e8c20d))
* **cli:** reject invalid UTF-8 JSON file bytes ([#613](https://github.com/morluto/rea/issues/613)) ([22acb0d](https://github.com/morluto/rea/commit/22acb0d5d730379fbe49e9e491f446e11425190e))
* **comparison:** account for unpaired records after explicit bundle pairing ([#603](https://github.com/morluto/rea/issues/603)) ([12a2e37](https://github.com/morluto/rea/commit/12a2e3793af63542448124311e17eacbd5235fc0))
* **comparison:** match generated names without swallowing symbol prefixes ([#596](https://github.com/morluto/rea/issues/596)) ([5f3ba3e](https://github.com/morluto/rea/commit/5f3ba3e6886b6b3186711e025da14875dc3c9684))
* **comparison:** normalize CFG identity by numeric addresses ([#593](https://github.com/morluto/rea/issues/593)) ([d1e5c0e](https://github.com/morluto/rea/commit/d1e5c0e1fd04d2d5a0d663cbe43787a010e3d783))
* **comparison:** require decoded signatures for structural method matches ([#604](https://github.com/morluto/rea/issues/604)) ([4a98c3e](https://github.com/morluto/rea/commit/4a98c3ea035480561d138d79288974a860c2aa22))
* **conformance:** preserve own JSON keys during comparison ([#573](https://github.com/morluto/rea/issues/573)) ([3460eda](https://github.com/morluto/rea/commit/3460eda9ca01ccf41e3b9895f3cbe975c0eaed51))
* correct native inventories and bridge error classification ([#503](https://github.com/morluto/rea/issues/503)) ([405732a](https://github.com/morluto/rea/commit/405732a7f55e3033c29533b18f7d8313dbd28570))
* **docs:** allow README installation wording to vary ([92617f9](https://github.com/morluto/rea/commit/92617f965720aaa74ec20ad67291adc5e83677a1))
* **ghidra:** avoid nested quotes in Windows Java options ([a574b74](https://github.com/morluto/rea/commit/a574b744b8fe95e906524684f6a3b28cdc656499))
* **ghidra:** recover evidenced switch cases and default targets ([#579](https://github.com/morluto/rea/issues/579)) ([b225b0f](https://github.com/morluto/rea/commit/b225b0f64bfa86586c17f193d30e278d8124b14e))
* **inspector:** preserve lossy Node discovery locations ([#542](https://github.com/morluto/rea/issues/542)) ([84e4361](https://github.com/morluto/rea/commit/84e4361c0936a4bb30951699fb68970d4d7a2327)), closes [#530](https://github.com/morluto/rea/issues/530)
* **javascript:** avoid invented computed destructuring properties ([#507](https://github.com/morluto/rea/issues/507)) ([80777d9](https://github.com/morluto/rea/commit/80777d96daf64d0266e5cf3f9aad9338b97be4ff))
* **javascript:** bind named class expressions in their class scope ([#510](https://github.com/morluto/rea/issues/510)) ([55f0267](https://github.com/morluto/rea/commit/55f0267c409cbf096bcdbd07d7604c44bcde3fbe))
* **javascript:** classify assignment targets and retain compound-assignment reads ([#537](https://github.com/morluto/rea/issues/537)) ([333d118](https://github.com/morluto/rea/commit/333d118c0fa65c8c418baaa337270c0ad25cd7cc))
* **javascript:** correct lexical and dynamic scope analysis ([#538](https://github.com/morluto/rea/issues/538)) ([6fa6f1f](https://github.com/morluto/rea/commit/6fa6f1f9b17318220abb2683c327146785dcc5d3))
* **javascript:** honor computed keys when naming callables, exports, requests and options ([#536](https://github.com/morluto/rea/issues/536)) ([4c8dc39](https://github.com/morluto/rea/commit/4c8dc39f439b5283b077c6aa47f262714d7c4bbd))
* **javascript:** honor package exports condition order ([#591](https://github.com/morluto/rea/issues/591)) ([8289595](https://github.com/morluto/rea/commit/82895959d1494f16bc59909a2575facf3ab19d79))
* **javascript:** isolate lexical loop bindings ([#511](https://github.com/morluto/rea/issues/511)) ([c30878f](https://github.com/morluto/rea/commit/c30878f616c4496c6cd1993d677aa019b2412b7e))
* **javascript:** prefer package entrypoints over directory indexes ([#575](https://github.com/morluto/rea/issues/575)) ([bb91abd](https://github.com/morluto/rea/commit/bb91abd3df52802ec8f9d3d1fb215dce5eb6ea49))
* **javascript:** preserve literal CommonJS path punctuation ([#576](https://github.com/morluto/rea/issues/576)) ([063cd25](https://github.com/morluto/rea/commit/063cd25a93ee9f16b45635fea196dde0d9309ab9))
* **javascript:** preserve Node exports fallback stop reasons ([#606](https://github.com/morluto/rea/issues/606)) ([adc07f5](https://github.com/morluto/rea/commit/adc07f5eaab005f013c88617aa09b6f2b4af4111))
* **javascript:** respect HTML base URL components ([#589](https://github.com/morluto/rea/issues/589)) ([ffbde92](https://github.com/morluto/rea/commit/ffbde92f9ab65a868b660abf17ce9d3c4577d125))
* **javascript:** respect lexical shadowing of require ([#509](https://github.com/morluto/rea/issues/509)) ([6a431d8](https://github.com/morluto/rea/commit/6a431d806a1574a660b96ba49412b24df9e93b50))
* **javascript:** retain property reads during updates ([#508](https://github.com/morluto/rea/issues/508)) ([6b7923c](https://github.com/morluto/rea/commit/6b7923cdd2a099d1481783f34970a3d1a71a8206))
* **managed:** classify truncated signatures as malformed ([#598](https://github.com/morluto/rea/issues/598)) ([1b6f054](https://github.com/morluto/rea/commit/1b6f05470d6fb1903346ef7a25fb5f9d23079cb7))
* **managed:** distinguish metadata handles from member accesses ([#607](https://github.com/morluto/rea/issues/607)) ([c73742f](https://github.com/morluto/rea/commit/c73742f3003ec6c1469f77ecc9ccb093df636b4a))
* **managed:** recognize PE Thumb and ARMNT machines ([#605](https://github.com/morluto/rea/issues/605)) ([0ce529a](https://github.com/morluto/rea/commit/0ce529af4e0280fcbd4e647d0fcb0a9ca9f3496e))
* **mcp:** emit valid schemas for empty arrays ([#535](https://github.com/morluto/rea/issues/535)) ([4007b20](https://github.com/morluto/rea/commit/4007b20fc277b4d20b52cae328dea58ae033be63)), closes [#528](https://github.com/morluto/rea/issues/528)
* **mcp:** return complete inline Evidence records ([#585](https://github.com/morluto/rea/issues/585)) ([ea9c3da](https://github.com/morluto/rea/commit/ea9c3dab6b2ff4fa943c8ca4fec7ae8b304dbd93)), closes [#551](https://github.com/morluto/rea/issues/551)
* **native:** capture Mach-O header metadata alongside load commands ([#525](https://github.com/morluto/rea/issues/525)) ([a8195ba](https://github.com/morluto/rea/commit/a8195ba2cc34a37f68d7bb8a8087d73ace40984b))
* **native:** decode little-endian fat headers ([bede3e3](https://github.com/morluto/rea/commit/bede3e3c60e53d445209096b360a81eaa0c446cc)), closes [#592](https://github.com/morluto/rea/issues/592)
* **native:** decode Mach protection bits in their proper positions ([#586](https://github.com/morluto/rea/issues/586)) ([6aba6ae](https://github.com/morluto/rea/commit/6aba6ae2316fe6299c855a3db52b221fff63c00c))
* **native:** inspect Apple dispatch metadata in FAT64 binaries ([#590](https://github.com/morluto/rea/issues/590)) ([f3e6582](https://github.com/morluto/rea/commit/f3e6582e9ed327c5accb8f9068ea0eb9bac49b1f))
* **native:** inspect the selected universal Mach-O architecture ([#601](https://github.com/morluto/rea/issues/601)) ([2b7bb3b](https://github.com/morluto/rea/commit/2b7bb3bb6a87704c18469768bc82d87e97b5c99c))
* **native:** match compound otool keys exactly and badge unknown thread entrypoints ([#534](https://github.com/morluto/rea/issues/534)) ([d40502a](https://github.com/morluto/rea/commit/d40502aa3b9a8c87fde49e5887547066128f19ba))
* **native:** normalize otool line endings and strip plist JSON BOM ([#533](https://github.com/morluto/rea/issues/533)) ([3e4d4d9](https://github.com/morluto/rea/commit/3e4d4d93fdc3eb5fdffda3a8dc8bec43201cdd98))
* **native:** preserve text-valued load command metadata ([#520](https://github.com/morluto/rea/issues/520)) ([bcfb407](https://github.com/morluto/rea/commit/bcfb4072f2ff665e93477206e14ce4b0581f97b9))
* **native:** reject signal-terminated command captures ([#608](https://github.com/morluto/rea/issues/608)) ([b81d18e](https://github.com/morluto/rea/commit/b81d18eeee9d93dafcb15e3d723de951509c2612))
* **native:** reject trailing text in lipo integers and keep multi-word otool keys ([#531](https://github.com/morluto/rea/issues/531)) ([9e30d93](https://github.com/morluto/rea/commit/9e30d93af3d2c0cc1a7536a10e3141f9f2fb499c))
* **native:** retain lazy dylibs, normalize version-min builds, limit thread entrypoints ([#532](https://github.com/morluto/rea/issues/532)) ([0f77ada](https://github.com/morluto/rea/commit/0f77ada55e6d1d01cb925993d871bf4a94f94bb2))
* **native:** retain re-exported Mach-O library dependencies ([#516](https://github.com/morluto/rea/issues/516)) ([4a5673e](https://github.com/morluto/rea/commit/4a5673e1dc6f2213cf94121384cff405e390677a))
* **package:** separate agent and Hopper setup support ([#584](https://github.com/morluto/rea/issues/584)) ([205a977](https://github.com/morluto/rea/commit/205a9777776476b4f361e38f25d1c75baaccd420))
* **platform:** accept absolute paths for any host and stop blaming the ceiling for a missing grant ([#552](https://github.com/morluto/rea/issues/552)) ([e793e12](https://github.com/morluto/rea/commit/e793e124a27b8087057f58f39028144ea6f6e173))
* **process:** align provider detach with configured platform ([3fff74f](https://github.com/morluto/rea/commit/3fff74fb5bb9725be2456e8c39bc0b98181d0687))
* repair boundary contracts across CLI and MCP ([#597](https://github.com/morluto/rea/issues/597)) ([9c25dc4](https://github.com/morluto/rea/commit/9c25dc4ed2915a81fc83a1d4dc22e7ba814b8dff))
* **replay:** keep __proto__ own properties and reject symbol-keyed results ([#540](https://github.com/morluto/rea/issues/540)) ([05bb630](https://github.com/morluto/rea/commit/05bb630a00aa521229cde53ded9a5345b8bd1a2b))
* **replay:** link the complete ESM graph before evaluating ([#515](https://github.com/morluto/rea/issues/515)) ([4200a42](https://github.com/morluto/rea/commit/4200a425d50eab80847edf3baa9ea4c5244e8be8))
* **replay:** preserve CommonJS object as ESM default export ([#519](https://github.com/morluto/rea/issues/519)) ([2df6b51](https://github.com/morluto/rea/commit/2df6b51ebb87e8d406d6201d8f3158aefefa7cc5))
* **replay:** preserve Date call and explicit constructor semantics ([#512](https://github.com/morluto/rea/issues/512)) ([9975bd2](https://github.com/morluto/rea/commit/9975bd23cdba7e196ca97c3fcec41a6eee925e57))
* **replay:** preserve sparse array positions in result projection ([#522](https://github.com/morluto/rea/issues/522)) ([9d1c363](https://github.com/morluto/rea/commit/9d1c3631b8deccb5fb91906130f38e3f24aa254e))
* **replay:** share one seeded generator and present builtins with real identity ([#539](https://github.com/morluto/rea/issues/539)) ([5b51fa0](https://github.com/morluto/rea/commit/5b51fa01e2391cd4b6d5e9ba7b6aa7615de891b1))
* **repo:** keep dependency links out of version control ([#617](https://github.com/morluto/rea/issues/617)) ([b3223e3](https://github.com/morluto/rea/commit/b3223e3f61a23b79152939ef755aca95e7640f09))
* **skill:** remove obsolete grants and audit tool effects ([2919def](https://github.com/morluto/rea/commit/2919def828b3c8fc7947989f1de3f4f4ac4cdd36))
* **test:** improve capture reliability and runner cleanup ([#609](https://github.com/morluto/rea/issues/609)) ([d19686a](https://github.com/morluto/rea/commit/d19686a2a5122c691f7885997906ecb31dd9827d))
* **tools:** simplify direct invocation and harden boundary contracts ([#555](https://github.com/morluto/rea/issues/555)) ([b5e9891](https://github.com/morluto/rea/commit/b5e98915c60968213141f33839e0c5c4b34df4db))
* **web:** retain uncertainty for incomplete capture inventories ([#513](https://github.com/morluto/rea/issues/513)) ([d8c18f6](https://github.com/morluto/rea/commit/d8c18f604f292c95b6b0b185d23517cb6881c5fb))
* **win32:** probe .cmd/.bat runtime shims via cmd.exe to avoid spawn EINVAL ([#505](https://github.com/morluto/rea/issues/505)) ([31ed005](https://github.com/morluto/rea/commit/31ed005183c315f1bc72f6e10730a47be73d7f1c))
* **workflows:** preserve punctuation in filesystem source paths ([#521](https://github.com/morluto/rea/issues/521)) ([5b28a8b](https://github.com/morluto/rea/commit/5b28a8b331259e026678e681210e9c3c4f48f2fa))
* **workflows:** retain container presence in export shape comparisons ([#523](https://github.com/morluto/rea/issues/523)) ([3854458](https://github.com/morluto/rea/commit/385445804ab45605a47edcb996ebbc026e2f0a43))


### Code Refactoring

* **config:** take the environment as an input at every configuration read ([#554](https://github.com/morluto/rea/issues/554)) ([53fe7d6](https://github.com/morluto/rea/commit/53fe7d6d3b3630472124563ccafdad3f4964b4bc))
* **domain:** consolidate duplicated semantic member and literal helpers ([#550](https://github.com/morluto/rea/issues/550)) ([09830da](https://github.com/morluto/rea/commit/09830dad053f2b1440e0b1cde63747606684be4b))
* **domain:** own digest and prefixed identifier shapes in one module ([#547](https://github.com/morluto/rea/issues/547)) ([ea58834](https://github.com/morluto/rea/commit/ea5883494036ddb30d138fdb381d54b2d9808b49))
* **host:** inject platform and environment instead of reading them ambiently ([#549](https://github.com/morluto/rea/issues/549)) ([5b59b87](https://github.com/morluto/rea/commit/5b59b87726b459cf9887dd4edc176981ef4e6afc))
* simplify runtime tools and remove replay engines ([#572](https://github.com/morluto/rea/issues/572)) ([e07b816](https://github.com/morluto/rea/commit/e07b81649e96668e5ce166cfc6db3b59a7777697))


### Documentation

* add boundary contract guidance ([42e6a8a](https://github.com/morluto/rea/commit/42e6a8a6f6da4c3aebb10235a27d471dc2590954))
* add Discord community links to README ([79bf26f](https://github.com/morluto/rea/commit/79bf26f33f980c20367986080a16d4a9f7952048))
* align roadmap with direct tool use ([eba709e](https://github.com/morluto/rea/commit/eba709e5c096796b0afe3ce9203659df9eaf0a7d))
* align translated READMEs and clarify support guides ([5b383b2](https://github.com/morluto/rea/commit/5b383b2ddd4195cb15e412b81853955b38419721))
* clarify README wording and analysis tool support ([97822f2](https://github.com/morluto/rea/commit/97822f233be49a8b582b4c2aa982af3854ca0bb2))
* move README image above Discord community ([ad86d39](https://github.com/morluto/rea/commit/ad86d39d2cb4f2d1ce0da08a17d5f7948c0797ec))
* place community invitation below README navigation ([69a45e0](https://github.com/morluto/rea/commit/69a45e0bbc03d87624de866a821b976e4aaca069))
* place Discord community below setup command ([778e464](https://github.com/morluto/rea/commit/778e464c206ba75a2f94edaad3c05e8bf63bed10))
* place setup command above README image ([c6d3bdf](https://github.com/morluto/rea/commit/c6d3bdf597d9cd75a6f7396236e1a47f5ee4288d))


### Tests

* **setup:** isolate client fixtures across host platforms ([f73bb0f](https://github.com/morluto/rea/commit/f73bb0fe116678543a73d13f58eaa3b48133afc5))

## [3.2.1](https://github.com/morluto/rea/compare/rea-agents-3.2.0...rea-agents-3.2.1) (2026-10-03)


### Bug Fixes

* **release:** tolerate npm registry propagation delay ([726b730](https://github.com/morluto/rea/commit/726b730b84830b208725df50fa0251ece1fa199f))


### Tests

* **release:** accept guarded npm publishing ([b7bc855](https://github.com/morluto/rea/commit/b7bc8554928c8eca9c29842c77e4021c1e42e054))

## [3.2.0](https://github.com/morluto/rea/compare/rea-agents-3.1.0...rea-agents-3.2.0) (2026-10-03)


### Features

* **native:** add investigation features ([#486](https://github.com/morluto/rea/issues/486)) ([ed933d1](https://github.com/morluto/rea/commit/ed933d18933814e3957a920972ccf91117d4ed87))


### Bug Fixes

* **artifacts:** stabilize extraction approval ([7eb1a95](https://github.com/morluto/rea/commit/7eb1a9500c62b66716878c18ee442c324a715a88))
* **browser:** reject unknown Electron input fields ([1860d4f](https://github.com/morluto/rea/commit/1860d4f0e531919ee9b10bec7ad8db43e18a291b))
* **ci:** retain artifacts for delayed reruns ([07888ec](https://github.com/morluto/rea/commit/07888ec096f69753a1535703fb7b3c3070e786b7))
* **cli:** remove ignored result limits ([f3645aa](https://github.com/morluto/rea/commit/f3645aa51e55c5207f7b9b1f0156ffaef7aaed42))
* consolidate boundary ownership and cleanup failure paths ([#477](https://github.com/morluto/rea/issues/477)) ([2160d4f](https://github.com/morluto/rea/commit/2160d4fae581243990e539a9c401d1b8824e1763))
* **contracts:** align byte read schema with provider ([f580d9d](https://github.com/morluto/rea/commit/f580d9d07382bc9642bce896d431c827955339e4))
* **ghidra:** return complete native analysis results ([a66e43a](https://github.com/morluto/rea/commit/a66e43a99dda1604c8250c9eb73aa8ef000371c9))
* **managed:** retain every source location ([33b2099](https://github.com/morluto/rea/commit/33b20991c455306d66f8687a9f80ea22073d4207))
* **process:** capture complete host probe output ([6c68ff5](https://github.com/morluto/rea/commit/6c68ff565fe1196fd8c7a63598e8bd94098abc3c))
* **runtime:** make observed target role optional ([593a8e1](https://github.com/morluto/rea/commit/593a8e12ceac1cfe350493cfe6b0d1360eb85f7c))
* **runtime:** retain complete reconciled graph content ([bedd55a](https://github.com/morluto/rea/commit/bedd55a4b4ccc9a0c1441d3836138b323de6d126))


### Code Refactoring

* **analysis:** remove caller-selected result caps ([a8c58c6](https://github.com/morluto/rea/commit/a8c58c6605ac37a8b504167732affc5ce4fc772f))
* **analysis:** remove fixed result quotas ([20152a9](https://github.com/morluto/rea/commit/20152a9872dd035714beb5ef5b8898a9b4d1d6c4))
* **artifacts:** consolidate inventory into inspection ([0fe96d9](https://github.com/morluto/rea/commit/0fe96d92dfefbaf28d2abfd5e237f6d0e82eee7b))
* **artifact:** simplify extraction and inventory results ([07ff8b3](https://github.com/morluto/rea/commit/07ff8b30ee497d9f4477a0a9ae97f3f5addbb45a))
* **artifacts:** remove duplicate inventory wrapper ([aa6eee1](https://github.com/morluto/rea/commit/aa6eee1a712d1a319bbaed5387aa5f4429755a1f))
* **artifacts:** remove selectors and traversal quotas ([8c24272](https://github.com/morluto/rea/commit/8c24272ee7e6d30b1493ee7ccd63e45734fe2f95))
* **artifacts:** select extraction by logical path ([7ba3580](https://github.com/morluto/rea/commit/7ba3580c860463adcd5edc73b7a80f34b92480cf))
* **browser:** remove arbitrary capture ceilings ([5dd3b46](https://github.com/morluto/rea/commit/5dd3b4655e21222a6598bf8cbc0be90f3cbf5e0f))
* **browser:** return complete observation evidence ([0e2738f](https://github.com/morluto/rea/commit/0e2738ffb6aa35bb06fe01d0af864aec968570cf))
* **browser:** return complete scenario observations ([e80fe41](https://github.com/morluto/rea/commit/e80fe414b13294446f959b382cb240c806cfe000))
* **browser:** share authorized main-frame polling ([eec75ce](https://github.com/morluto/rea/commit/eec75ce918cbac576fd217847911793331aa32a0))
* **browser:** share canonical identity digest ([a6d9e49](https://github.com/morluto/rea/commit/a6d9e49ab46150c8b757f5bdd5f80d3a8ff52f26))
* **contracts:** remove duplicate schema aliases ([4593c29](https://github.com/morluto/rea/commit/4593c29b64d3f6c43ddb19228da6231f1055eba4))
* **contracts:** simplify workflows and drop readiness tool ([7acac61](https://github.com/morluto/rea/commit/7acac615ca2b8e3f4edd65fd8a08b237f85b5ac7))
* **coverage:** evaluate inline without workspaces ([9e76054](https://github.com/morluto/rea/commit/9e7605482acf2de77ad04c5c5e03ac4280a11d7f))
* **domain:** encode comparison and lifecycle states exactly ([#473](https://github.com/morluto/rea/issues/473)) ([d65730c](https://github.com/morluto/rea/commit/d65730c4c24ab6183426516d4564e6c25294b35d))
* **domain:** share AST property name reader ([4f4cc59](https://github.com/morluto/rea/commit/4f4cc59873ec704811649aeca8a49e3bcdbdf324))
* **electron:** retain complete active observations ([e8c56e0](https://github.com/morluto/rea/commit/e8c56e0c0aeb114e09636ad1841d8fd73720b5cc))
* **errors:** remove stale workspace failures ([f570d40](https://github.com/morluto/rea/commit/f570d40f50bc8621b32ba4e255660ed1b1398356))
* **evidence:** remove obsolete ID resolvers ([a3920e2](https://github.com/morluto/rea/commit/a3920e2abd915eba31b59413710315a85caf1afa))
* **evidence:** remove session ledger quotas ([dca293a](https://github.com/morluto/rea/commit/dca293a446fa86767fb4bed6fe734f09b6cfafde))
* **files:** use caller paths for local evidence files ([c34efca](https://github.com/morluto/rea/commit/c34efca4cd322d4816ab4cd526a7475489edc814))
* **ghidra:** remove redundant schema markers ([c2a6f4b](https://github.com/morluto/rea/commit/c2a6f4bc437671c25ba318d21b82818c8e6bf2ce))
* **javascript:** remove analysis ceilings ([9aec690](https://github.com/morluto/rea/commit/9aec6908b5c7ad50da6882415700cbe53c3f62ed))
* **managed:** derive inspection from PE CLI extents ([dfad09e](https://github.com/morluto/rea/commit/dfad09e3b5769b079bf2d07382aee310d682724f))
* **mcp:** simplify evidence and workflows ([6740ed5](https://github.com/morluto/rea/commit/6740ed5215578eaaf33c785d6245649d76a0411c))
* **mcp:** simplify tool inputs and inline results ([f55c2b9](https://github.com/morluto/rea/commit/f55c2b92676e4a7eb06efbc8d9a908a7de62541a))
* **mcp:** simplify workflow and observation scope ([34d00fd](https://github.com/morluto/rea/commit/34d00fd323c793278c6ed126308c58e2fc7efd54))
* **observation:** internalize capture budgets ([7b3c797](https://github.com/morluto/rea/commit/7b3c7972377c7f77b1328e7d1de3f54835bc1397))
* **observation:** retain complete tool results ([fa2b6c5](https://github.com/morluto/rea/commit/fa2b6c5a61adcb75c4c2773ed1c9f7dba83fc1d3))
* **observation:** return complete inventories ([c523c38](https://github.com/morluto/rea/commit/c523c38027f536e8319eb2acc1840274c5bc5986))
* **permission:** remove unused authorization helpers ([1b0ab75](https://github.com/morluto/rea/commit/1b0ab75a84ccdcf036ccfc019d1890b2d626699a))
* **process:** remove fixed scenario ceilings ([abf7c11](https://github.com/morluto/rea/commit/abf7c1142e759a291d2267fedf15b0dd444a5684))
* **process:** remove redundant schema version markers ([b3aca52](https://github.com/morluto/rea/commit/b3aca5289bf973ffb4072253eebe86e0acced347))
* **process:** remove request count ceilings ([f2dc749](https://github.com/morluto/rea/commit/f2dc749c862a16d056de53e95914a9a411592583))
* **process:** remove unused paired experiment ([e1d755f](https://github.com/morluto/rea/commit/e1d755f7cd574860f59965a6244dbd43f5032f2c))
* **prompts:** make tool workflows optional ([3fd9650](https://github.com/morluto/rea/commit/3fd96506f223889a2d327cc7c97a95bf48ccb594))
* **reference:** share graph index projections ([6ee87fb](https://github.com/morluto/rea/commit/6ee87fbf2defcb10a17352b36ebeed67c6ce6dc5))
* remove cross-version investigation workflow ([81996df](https://github.com/morluto/rea/commit/81996df7a59ae6efb0f7be6687af89e66c64cdcb))
* **replay:** share sandbox probe arguments ([9fca6c0](https://github.com/morluto/rea/commit/9fca6c0296ac360f9d2c838440b24d2ea79234b5))
* **replay:** simplify runtime value checks ([60cb68a](https://github.com/morluto/rea/commit/60cb68a276b012964b08c18e9d60af22e64c468f))
* return complete analysis results inline ([a2a3243](https://github.com/morluto/rea/commit/a2a3243ea874ee1662c62a83ced63be218e0218e))
* return complete tool results inline ([0d96275](https://github.com/morluto/rea/commit/0d96275b6887b72519d2bc54f72012db6a8e482c))
* **runtime:** retain complete reconciliation outputs ([79ea571](https://github.com/morluto/rea/commit/79ea571512a1f55200eb5520d6c56104dba54e5b))
* **schema:** remove data-only version markers ([5457f4a](https://github.com/morluto/rea/commit/5457f4a2bceccb9c40e19a9986964025f279fc91))
* **server:** remove registration alias ([8097ec4](https://github.com/morluto/rea/commit/8097ec456a14992b578057438be8a6e89a076cdf))
* **server:** use canonical elicitation type ([bb6a58c](https://github.com/morluto/rea/commit/bb6a58c2a7eec15fb5f224376230398b51d1b952))
* **test:** colocate pure-domain tests and reduce test debt ([#471](https://github.com/morluto/rea/issues/471)) ([e91c8c3](https://github.com/morluto/rea/commit/e91c8c39c2acddc4389ed0d01950d1954c472e47))
* **test:** keep coverage at behavioral boundaries ([#474](https://github.com/morluto/rea/issues/474)) ([d4dc940](https://github.com/morluto/rea/commit/d4dc940bd871089ffa1b42d3475798b2f4f9c992))
* **tools:** remove arbitrary workflow ceilings ([5f73cb0](https://github.com/morluto/rea/commit/5f73cb061b6fec532d1cccf5a8bce59855823fa4))
* **tools:** remove artificial analysis ceilings ([2f08c7c](https://github.com/morluto/rea/commit/2f08c7c932d3619a481709935f07da59de3d3b27))
* **tools:** remove redundant limits and acknowledgements ([bd0e341](https://github.com/morluto/rea/commit/bd0e34157239613aed7aa9315df0e97d03d8636c))
* **tools:** remove remaining arbitrary workflow caps ([ecf3ed8](https://github.com/morluto/rea/commit/ecf3ed8bdb9ef7a83e7a2fb23443eced6c3824b0))
* **tools:** return complete analysis results inline ([2a6eb41](https://github.com/morluto/rea/commit/2a6eb41147e496b9e044011fa3b755ef74388c51))
* **workflows:** simplify evidence reference inputs ([24e1fa9](https://github.com/morluto/rea/commit/24e1fa9a76e447cff318da9f48c7adb659a1f8ab))


### Documentation

* add REA tool design guidance ([#485](https://github.com/morluto/rea/issues/485)) ([36aeec9](https://github.com/morluto/rea/commit/36aeec95863ca28d3e3aa5bec75a45d3824e17f5))
* clarify aggregate context tools ([c7e207c](https://github.com/morluto/rea/commit/c7e207c290e376db5c2f210f9ac08fe170ef3ec4))
* clarify MCP tool design guidance ([36aeec9](https://github.com/morluto/rea/commit/36aeec95863ca28d3e3aa5bec75a45d3824e17f5))
* correct inline evidence and Hopper behavior ([bf9cce1](https://github.com/morluto/rea/commit/bf9cce1aef89a769320d217e82b895b086880e69))
* describe complete application analysis outputs ([271b162](https://github.com/morluto/rea/commit/271b1620e68f3a6bbc69f28aa4c4d18d5c453baf))
* generalize reverse-engineering workflow ([#488](https://github.com/morluto/rea/issues/488)) ([4ecc7a7](https://github.com/morluto/rea/commit/4ecc7a72f2d6d78b8d9c59a146e532fe552c40bb))
* improve GitHub issue and pull request templates ([c490d85](https://github.com/morluto/rea/commit/c490d85045de07488e01747db9c9f77d264b2e36))
* prioritize reusable analysis primitives ([#493](https://github.com/morluto/rea/issues/493)) ([9dd72c4](https://github.com/morluto/rea/commit/9dd72c4911841671594570677f5ba6e3992d076d))
* refresh managed conformance manifest ([23e56c5](https://github.com/morluto/rea/commit/23e56c517c08abcafe3a81919215433458aef27e))
* refresh tool catalog and cleanup audit fixtures ([53db3a4](https://github.com/morluto/rea/commit/53db3a476b2881f498a5d6c87195e783268c1988))
* regenerate tool and evidence catalogs ([2f604a3](https://github.com/morluto/rea/commit/2f604a3c3ad037a68da4c33a30cb5316983b070f))
* regenerate tool and evidence catalogs ([f2bbd59](https://github.com/morluto/rea/commit/f2bbd5957eccac6164b3f12db87921ffb09bdcf2))
* **tools:** clarify complete inline results ([3b64c81](https://github.com/morluto/rea/commit/3b64c813cf8bcd0cdd262d0a3d5950819f320a12))
* **tools:** clarify complete inline workflows ([4168174](https://github.com/morluto/rea/commit/41681742ccea83a7956e7bc303da4aa223ed4877))
* **tools:** describe uncapped tool behavior accurately ([4cea84d](https://github.com/morluto/rea/commit/4cea84d7cbb0508e6c0dde36a2a0542855681f95))
* **tools:** update inline workflow guidance ([4ad937c](https://github.com/morluto/rea/commit/4ad937c6caeec89ded592ea82dec4fa13ea17d8c))


### Tests

* **artifacts:** exercise argument-free extraction preflight ([a6d5b3e](https://github.com/morluto/rea/commit/a6d5b3ea9d1f53afeda33ef53fe50f42feac2343))
* **browser:** assert strict inputs without legacy fields ([9ddf22e](https://github.com/morluto/rea/commit/9ddf22e1962803bf06d54b2e577a0c03a3f3ad48))
* **browser:** cover complete screenshot output ([3f547ea](https://github.com/morluto/rea/commit/3f547eafa4c6f27b8264025c754392161687908e))
* **browser:** remove stale input field assertion ([60c110d](https://github.com/morluto/rea/commit/60c110d97b1b22c010b8597965b3ad09f4f51480))
* **cli:** consolidate duplicate setup journey ([9bd7e2c](https://github.com/morluto/rea/commit/9bd7e2cb459d0354ee2c406555de9e427c549086))
* **cli:** remove duplicate browser discovery case ([dcb0362](https://github.com/morluto/rea/commit/dcb036292e975c81780dbf7a711fd1a565a13a10))
* **conformance:** remove fixture generator test option ([ea853ce](https://github.com/morluto/rea/commit/ea853cebde5641dc9c12ef59005de84197463467))
* **contracts:** remove duplicate tool inventories ([0ae3c08](https://github.com/morluto/rea/commit/0ae3c0837b387e53686bcd6e8aa03cb29f80458a))
* **hopper:** name regex search assertion accurately ([9240bd8](https://github.com/morluto/rea/commit/9240bd8d166ffee93a90fd55c5de4b58d8ff6ad4))
* **hopper:** remove dossier identity assertion ([b5c0b5b](https://github.com/morluto/rea/commit/b5c0b5b53e2d15dd6da9d4e8b1d3c3c21a16c409))
* **mcp:** align workflow assertions with current guidance ([f8bb113](https://github.com/morluto/rea/commit/f8bb113c22cf23916a8cd8a5d77734ccaf63fd08))
* **mcp:** consolidate catalog inventory checks ([3afcd64](https://github.com/morluto/rea/commit/3afcd641462bbd99ebdc3bf2fc8264e2c3344c09))
* **mcp:** validate defaults at tool boundary ([21241d2](https://github.com/morluto/rea/commit/21241d2323d323f405b3cff4692e01364b6ddbde))
* remove duplicate export schema acceptance ([b783e7f](https://github.com/morluto/rea/commit/b783e7febef8c22b41817a61a7f8293393ac6425))
* remove obsolete schema version assertions ([fe342fa](https://github.com/morluto/rea/commit/fe342faa832ec9b17a6fb1dd85b1cf269b33cf1b))
* remove stale limits and handoff expectations ([acf33d6](https://github.com/morluto/rea/commit/acf33d6df272873728aaa7527c5d43fa2a13132b))
* remove vacuous and duplicate assertions ([56e2bf7](https://github.com/morluto/rea/commit/56e2bf7696e6ccbc3e4b5baf9249c6d4152f4a43))
* remove Vitest config test exports ([d6e545c](https://github.com/morluto/rea/commit/d6e545cc4832ed47cc98d974aa8e4aa9453afb98))
* replace brittle workflow and readme checks ([b3529aa](https://github.com/morluto/rea/commit/b3529aa327026472798a5f0971dcb325d221ddc6))
* replace implementation lock-in with behavioural assertions ([#498](https://github.com/morluto/rea/issues/498)) ([7ee3f23](https://github.com/morluto/rea/commit/7ee3f236a9f753dfc90d84f95f20598e4e45fd0d))
* **replay:** remove duplicate schema coverage ([4ec2343](https://github.com/morluto/rea/commit/4ec2343d91925e583b15d5404af2eabaf6ffed0f))

## [3.1.0](https://github.com/morluto/rea/compare/rea-agents-3.0.0...rea-agents-3.1.0) (2026-08-09)


### Features

* **electron:** add autonomous Electron runtime analysis ([#464](https://github.com/morluto/rea/issues/464)) ([8f229ed](https://github.com/morluto/rea/commit/8f229ede70c0a4e224c1cf71d61487e17b779d6a))


### Bug Fixes

* **ci:** guard Release Please PR branch parsing ([84cc819](https://github.com/morluto/rea/commit/84cc819284b9ce7ee648850c85d5daf3a33e5a24))
* **ci:** guard release PR branch parsing ([6838b6b](https://github.com/morluto/rea/commit/6838b6bff9ab5c400432caefd8c8737b86c41f07))
* harden evidence lifecycle and MCP contracts ([5155924](https://github.com/morluto/rea/commit/51559245d2e1c2d7550cfe489716950fe6154bd0))
* harden structured configuration comparisons ([#467](https://github.com/morluto/rea/issues/467)) ([6901edc](https://github.com/morluto/rea/commit/6901edc05d56063bdbe8be96511b1b21863630b5))
* **npm:** preserve explicit setup versions ([#465](https://github.com/morluto/rea/issues/465)) ([1783bf6](https://github.com/morluto/rea/commit/1783bf6dfdd4ec11e824870ce5b1a2f5a321450e))


### Code Refactoring

* **mcp:** make analysis states unrepresentable ([#468](https://github.com/morluto/rea/issues/468)) ([b8a9da0](https://github.com/morluto/rea/commit/b8a9da0c0f9f0b2b022a350d2c7c671d1fa3f886))


### Documentation

* clarify agent reverse-engineering promise ([ed4a628](https://github.com/morluto/rea/commit/ed4a62871f7924948e3774ae6cf880514a560ff4))
* clarify the agent reverse-engineering promise ([#466](https://github.com/morluto/rea/issues/466)) ([ed4a628](https://github.com/morluto/rea/commit/ed4a62871f7924948e3774ae6cf880514a560ff4))
* **npm:** simplify current setup command ([#469](https://github.com/morluto/rea/issues/469)) ([8b62b1a](https://github.com/morluto/rea/commit/8b62b1a71586e9409e4dd645f3d4947ef61e59b1))

## [3.0.0](https://github.com/morluto/rea/compare/rea-agents-2.7.0...rea-agents-3.0.0) (2026-08-01)


### ⚠ BREAKING CHANGES

* export_evidence_bundle now requires a filesystem path and no longer returns an inline bundle.

### Features

* make evidence bundles canonical MCP resources ([1712e6d](https://github.com/morluto/rea/commit/1712e6d821965ce5edc3880fe4ebab2e3cc02fd4))


### Bug Fixes

* address MCP resource review feedback ([f3b3fb0](https://github.com/morluto/rea/commit/f3b3fb07ded3d1ad72c0a4f24ca3147ef9722c5d))
* align aggregate tools with session capabilities ([ede91ff](https://github.com/morluto/rea/commit/ede91ff1f04563001f695ec3869daeb3c826154a))
* **ci:** align Vitest project worker budgets ([f47ee1a](https://github.com/morluto/rea/commit/f47ee1abb4fc8dbd5da3fa13c5870d6580b28bfa))
* **ci:** allow documented public type aliases ([97f6a0f](https://github.com/morluto/rea/commit/97f6a0f3fd2ebf8fa884d7f7ba6e1c66ecfe80e0))
* **ci:** make coverage report merging composable ([788f405](https://github.com/morluto/rea/commit/788f4057aee65dfae441249d2c9789bb996912a7))
* **ci:** stabilize Vitest project routing and shards ([f07acde](https://github.com/morluto/rea/commit/f07acde513d4c74d027b66e143cf5072246b412b))
* **errors:** preserve actionable analysis diagnostics ([0f96bf3](https://github.com/morluto/rea/commit/0f96bf365c330a7eb121a173bfa140cc2b652764))
* **mcp:** clarify routing and advertise input examples ([969519c](https://github.com/morluto/rea/commit/969519c00f31b5bc0f23dcffe8867e091461fda6))
* **mcp:** clarify target routing and caller diagnostics ([3e1e8cd](https://github.com/morluto/rea/commit/3e1e8cd3f829e6d3ac8b3c63d979f9db84dec826))
* **test:** bound boundary worker pressure ([935721d](https://github.com/morluto/rea/commit/935721df10d25d23621dbc2be90d334644e0858c))
* **test:** honor boundary ownership and public aliases ([92a1c33](https://github.com/morluto/rea/commit/92a1c33625ff88d81581554687e7708dd3c91e2d))
* **test:** retain subprocess coverage and cleanup ([7f46bb1](https://github.com/morluto/rea/commit/7f46bb18241bf3815e5e01816277d0cafe8f923b))
* **test:** retain subprocess coverage and cleanup ([dae2b9c](https://github.com/morluto/rea/commit/dae2b9cc4e8753827702ada6e51f2ee01811cfed))
* **test:** stabilize boundary timing ([f0d8cda](https://github.com/morluto/rea/commit/f0d8cdafa86bafdc6ad5d8c2d23a97ef583b53d5))
* **verify:** follow dynamic Hopper tool availability ([281e41f](https://github.com/morluto/rea/commit/281e41f7660066addcc7a204128fb1f49bf7a674))


### Code Refactoring

* preserve provider-neutral runtime seams ([a8161f0](https://github.com/morluto/rea/commit/a8161f0e5540f3261a08015dfe56a4254980c064))


### Documentation

* document resource snapshot workflow ([2a45d8d](https://github.com/morluto/rea/commit/2a45d8de7d52d0a234672d03c7dae794859f8ced))
* refresh generated SDK metadata ([c824db1](https://github.com/morluto/rea/commit/c824db1ab7aed2886e9050c1b7fe2136b77e3698))
* refresh managed completion manifest ([59d4659](https://github.com/morluto/rea/commit/59d465971ea86f933e9037fa32ac2787d935d076))


### Tests

* **contracts:** cover validation branches ([8ccdb33](https://github.com/morluto/rea/commit/8ccdb33dd25922e039140bcd1e3cbf3d5acee837))
* derive MCP SDK identity expectations ([ab4193c](https://github.com/morluto/rea/commit/ab4193c1f48020ff6baa42cb75e033110ee72b36))
* **eval:** cover navigation and address tool routing ([ba098f2](https://github.com/morluto/rea/commit/ba098f24e59efbd567ae8438f65e31af0f0b8050))
* overhaul deterministic suite architecture ([48053d1](https://github.com/morluto/rea/commit/48053d1032324cce6e2fe782ecba43d1b91a1bba))
* overhaul deterministic suite architecture ([513d9b1](https://github.com/morluto/rea/commit/513d9b15558f9174a8e2c0ab00e31cbc05dbaba7))
* **package:** verify npx upgrade on published releases ([7b6f7be](https://github.com/morluto/rea/commit/7b6f7becd257170cebf80f4f9f9c385b0000f074))
* **package:** verify npx upgrade on published releases ([1f8ad7b](https://github.com/morluto/rea/commit/1f8ad7bc68f50d396715116467f19524da7e05e6))


### Continuous Integration

* document deterministic suite ownership ([3c42403](https://github.com/morluto/rea/commit/3c42403b78b53e7b5358c2bca9bc156ef2c32efd))

## [2.7.0](https://github.com/morluto/rea/compare/rea-agents-2.6.0...rea-agents-2.7.0) (2026-07-28)


### Features

* **bytecode:** add JVM and Python bytecode providers ([1a75f8d](https://github.com/morluto/rea/commit/1a75f8dc236d8269a5fa07e042471ac79e79d728))
* **bytecode:** add JVM and Python bytecode providers ([4e0127d](https://github.com/morluto/rea/commit/4e0127d620377e5dc7e09444f9db0977e3d47ed1)), closes [#367](https://github.com/morluto/rea/issues/367)
* **conformance:** add portable conformance export package format ([91fb87d](https://github.com/morluto/rea/commit/91fb87d17e7885439762667c96167af79a2e044e))
* **conformance:** add portable conformance export package format ([4ee30e4](https://github.com/morluto/rea/commit/4ee30e4145db9b496158cd980af05e22010856a7))
* **metadata:** add deeper ObjC/Swift metadata and database save/licensing ([4602efd](https://github.com/morluto/rea/commit/4602efd27cbf8701c2dc15542042bc9d9ef76e7f))
* **metadata:** add deeper ObjC/Swift metadata and database save/licensing ([d7a0753](https://github.com/morluto/rea/commit/d7a07535b0fb61ee8f9ae648bb673dda23290653)), closes [#353](https://github.com/morluto/rea/issues/353)
* **mobile:** add Android APK/AAB/DEX and iOS IPA static investigation providers ([18624df](https://github.com/morluto/rea/commit/18624df5724a2c4d14a4e8e178660456424b2344))
* **mobile:** add Android APK/AAB/DEX and iOS IPA static investigation providers ([fdeeb27](https://github.com/morluto/rea/commit/fdeeb27f23041c19b5857fe7873106f0cd9c6244)), closes [#366](https://github.com/morluto/rea/issues/366)
* **package:** add MSIX/MSI/AppX package, resource, and signature analysis ([0ef1b91](https://github.com/morluto/rea/commit/0ef1b91cf31f6ca53991ee5ca60b4a22f430c01e))
* **package:** add MSIX/MSI/AppX package, resource, and signature analysis ([6c03f83](https://github.com/morluto/rea/commit/6c03f83b1bd55095d136aeb3700733383365ecc4)), closes [#363](https://github.com/morluto/rea/issues/363)
* **pe:** add broader PE/COFF/PDB static inspection ([f942558](https://github.com/morluto/rea/commit/f9425585736a89165390178f245b0f0f5d6cdacf))
* **pe:** add broader PE/COFF/PDB static inspection ([94e6600](https://github.com/morluto/rea/commit/94e6600faf89436e4e2689fda8050792307b268d)), closes [#362](https://github.com/morluto/rea/issues/362)
* **process:** replace procfs sampling with event-backed process-tree capture ([a5e355a](https://github.com/morluto/rea/commit/a5e355a3d52b19e89535449cd923c35e56ccc60d))
* **process:** replace procfs sampling with event-backed process-tree capture ([d5d2e56](https://github.com/morluto/rea/commit/d5d2e56d0461cb0debba540bc658a9938ac30599)), closes [#332](https://github.com/morluto/rea/issues/332)
* **protocol:** add custom TCP/UDP/IPC/XPC and auth-flow capture ([1fb22b4](https://github.com/morluto/rea/commit/1fb22b4c21e3a5581f3928003cc32ddc1cc9530b))
* **protocol:** add custom TCP/UDP/IPC/XPC and auth-flow capture ([6fa6f9b](https://github.com/morluto/rea/commit/6fa6f9b6d9595a480a590766dadcfebb8e7111b5)), closes [#365](https://github.com/morluto/rea/issues/365)
* **protocol:** add gRPC/Protobuf and JSON-RPC/MessagePack capture ([54153ed](https://github.com/morluto/rea/commit/54153ed62cb4f55d1efd4794490c2481ab34e212))
* **protocol:** add gRPC/Protobuf and JSON-RPC/MessagePack capture ([3f336fe](https://github.com/morluto/rea/commit/3f336fefb132971bc6bb37b2b59aa01a5e3be5ca)), closes [#364](https://github.com/morluto/rea/issues/364)


### Bug Fixes

* **catalog:** digest provider projections ([645668b](https://github.com/morluto/rea/commit/645668b70dfdff74582d4ac26cda417947231764))
* **catalog:** digest provider projections ([c4cd033](https://github.com/morluto/rea/commit/c4cd0330e00eeb8e272abbf6ecc6ce961e72f317))

## [2.6.0](https://github.com/morluto/rea/compare/rea-agents-2.5.1...rea-agents-2.6.0) (2026-07-26)


### Features

* complete evidence-backed roadmap workflows ([1a0931b](https://github.com/morluto/rea/commit/1a0931b630587701d495d1634fbafe3638ad5516))
* **hopper:** report bridge progress diagnostics ([7a43420](https://github.com/morluto/rea/commit/7a434200297df85c62c02bb103cf870d14f202f7))
* **native:** inspect API boundaries with evidence ([521139d](https://github.com/morluto/rea/commit/521139d4a57a8ab2e25bb262d2a1fd09fd06be92))


### Bug Fixes

* **setup:** refresh stale local npx bootstrap ([6d37efe](https://github.com/morluto/rea/commit/6d37efe8fa1fb9b09c8eaa3a1ed6b6f63188ae22))
* **setup:** refresh stale local npx bootstrap ([90bb161](https://github.com/morluto/rea/commit/90bb1610f56448846adf85b31d9ae96be12dfb4a))


### Performance Improvements

* **mcp:** reduce cold-start work ([8ec9bb1](https://github.com/morluto/rea/commit/8ec9bb1bfea8bc57441bec72f3fcfbe93cf5d4f4))
* **mcp:** reduce cold-start work ([fecddc0](https://github.com/morluto/rea/commit/fecddc0549a31e99a5ea72cbda84e448b1a961d5))


### Tests

* add critical provider workflow coverage ([4716fa2](https://github.com/morluto/rea/commit/4716fa2ece954f5e53bdda9d1f33afad57d2e151))
* **hopper:** remove brittle diagnostic source assertion ([40bf55b](https://github.com/morluto/rea/commit/40bf55b74ca6b2c90b3243a29018cb75879ba081))
* **investigation:** prove multi-version fixture closure ([5184816](https://github.com/morluto/rea/commit/5184816199895ceff6a489810e12fba0c2c41eb7))
* **mcp:** stabilize lazy-loading verification ([7157ab0](https://github.com/morluto/rea/commit/7157ab0b70833cc8237271e8625ccb7965c318c3))
* **package:** prove artifact cleanup and identity ([9522adf](https://github.com/morluto/rea/commit/9522adf19ac915247e2c74b18d3ef5cab95befc5))

## [2.5.1](https://github.com/morluto/rea/compare/rea-agents-2.5.0...rea-agents-2.5.1) (2026-07-25)


### Bug Fixes

* **ci:** normalize generated release metadata ([d43a461](https://github.com/morluto/rea/commit/d43a461958c7bef56a61f75d7f7da73b43e7c387))
* **ci:** normalize release pull request metadata ([119954c](https://github.com/morluto/rea/commit/119954c701533491ccbc4de649592e059f3f5d39))


### Performance Improvements

* **browser:** lazy-load Playwright sessions ([305e729](https://github.com/morluto/rea/commit/305e72995bd52caee7ad8b42aae531b8924e7d0d))
* **dotnet:** reuse authenticated artifact snapshots ([c5e8871](https://github.com/morluto/rea/commit/c5e8871bda737c52d6b09303f9c95e225bf845f2))
* eliminate repeated work in analysis hot paths ([fbe442b](https://github.com/morluto/rea/commit/fbe442b1e2395b93d1bffa2c192ea5ac9a0fab34))
* **evidence:** validate ledger mutations incrementally ([809dfbf](https://github.com/morluto/rea/commit/809dfbfe4868478bf62be40e5f9db35d1b52f6be))
* **javascript:** reuse parsed source across analyses ([adc4852](https://github.com/morluto/rea/commit/adc4852f3aea5bd2847ce9efb53fe43ad030dde6))
* **server:** cache advertised JSON schemas ([6743644](https://github.com/morluto/rea/commit/674364443dc12b89fe6444fdfb364f1b53086f90))

## [2.5.0](https://github.com/morluto/rea/compare/rea-agents-2.4.0...rea-agents-2.5.0) (2026-07-24)


### Features

* add runtime reconstruction roadmap workflows ([1dbb157](https://github.com/morluto/rea/commit/1dbb15734f484db5f4945bd1d1805d8763bfef0e))
* **analysis:** add bounded memory and call tracing ([8e7709d](https://github.com/morluto/rea/commit/8e7709d35ae0ab49392418106b67c2eaa9ea82dc))
* **artifacts:** add provider-neutral inspection ([d997728](https://github.com/morluto/rea/commit/d9977286f95090b5db3afab78573fa29841f7e90))
* **browser:** capture controlled Playwright scenarios ([1ac3118](https://github.com/morluto/rea/commit/1ac3118aa29d846c266edd1e8cd504c4707cf4df))
* **browser:** compare scenario and storage evidence ([f27dd74](https://github.com/morluto/rea/commit/f27dd745b8e398bba544a97374eed9a45aa4b688))
* **javascript:** compare source with shipped bundles ([697be94](https://github.com/morluto/rea/commit/697be942e8780f3b94aaa6e9fd37432c0bb31b47))
* **javascript:** recover runtime semantic effects ([38c883b](https://github.com/morluto/rea/commit/38c883bbc8a8d059ef21cdd85272e6f31a9ee45c))
* **process:** support explicit stdin closure ([205bf15](https://github.com/morluto/rea/commit/205bf1529bf0679095f817ef2bc82c9e8166a669))
* **reconstruction:** add obligation ledgers ([9d48ca7](https://github.com/morluto/rea/commit/9d48ca788cacabb5bc329e9cc0467784359c5d6d))
* **reconstruction:** evaluate end-to-end readiness ([38ff741](https://github.com/morluto/rea/commit/38ff7418efc3299150f3a8a1eab65e8314ef7aa3))
* **runtime:** add passive V8 Inspector observation ([8271650](https://github.com/morluto/rea/commit/82716509451fff1d0b1f91d8e9479b9c7d94ec20))
* **server:** advertise available tools dynamically ([035e114](https://github.com/morluto/rea/commit/035e1144b0295434c6f3c7295d4b576ef72de396))


### Bug Fixes

* **analysis:** report call-edge truncation ([6039b92](https://github.com/morluto/rea/commit/6039b92be7af50e9f94095b4c6b375293ae38df4))
* **browser:** close scenario containment gaps ([1bd65f6](https://github.com/morluto/rea/commit/1bd65f68bc632345b74a62bffe4394c84415a7f2))
* **browser:** contain scenario pages and preserve inputs ([24b3dc4](https://github.com/morluto/rea/commit/24b3dc41dff1862405d6926aa618a60d06c737b1))
* **browser:** require storage fingerprint approval ([f0069cb](https://github.com/morluto/rea/commit/f0069cbee4551e7988cfc4865ccf03dda48dc0dd))
* **ci:** allow slower real browser startup ([095c75d](https://github.com/morluto/rea/commit/095c75df2349b9da5b8a2222eecd8fec67149f0c))
* **ci:** propagate readiness verifier failures ([9f9f9c3](https://github.com/morluto/rea/commit/9f9f9c39688f9201fbb5dfa2826e576873c2e3d8))
* **ci:** repair cross-platform package verification ([1c9e508](https://github.com/morluto/rea/commit/1c9e50814e3e3a7797c463e00e06afeb6afd0e20))
* **comparison:** preserve uncertainty and v1 inputs ([b9217dc](https://github.com/morluto/rea/commit/b9217dcd746a842f92c0ae0012b35fb8ab9fa310))
* **hopper:** add bounded analysis recovery ([e0bc7fd](https://github.com/morluto/rea/commit/e0bc7fd973b26448fb2192a2059ab1229bec0817))
* **javascript:** keep digestless bundle matches unknown ([5a76aaf](https://github.com/morluto/rea/commit/5a76aaffde3c728f8984e917ff53aa2a628f5941))
* **process:** expose launcher identity mismatch ([62ac73c](https://github.com/morluto/rea/commit/62ac73cdd79bee708d50b17a2dde8c23e0b66f1e))
* **process:** normalize macOS launcher identity ([9c3aec8](https://github.com/morluto/rea/commit/9c3aec81317cd6caf627f13ebb0c6dc0f6735516))
* **process:** tolerate exit during ownership revalidation ([a0f8b72](https://github.com/morluto/rea/commit/a0f8b72b7a4c90184390d5412690d3df20da047d))
* **reconstruction:** authenticate obligation proof boundaries ([7b1e3bd](https://github.com/morluto/rea/commit/7b1e3bda00e4f9737a8882983b8750345eb7e1e2))
* **reconstruction:** bind proof evidence to claims ([83b3368](https://github.com/morluto/rea/commit/83b3368d8debf95df29095ef53a4112ca666bcb2))
* **runtime:** preserve deterministic context identity ([9bd2ac5](https://github.com/morluto/rea/commit/9bd2ac590c00703826283ef11b35a0ba2149bfa1))
* **test:** use direct Node launcher on macOS ([13f3372](https://github.com/morluto/rea/commit/13f3372a8beaa165473bd7ecaccaa2997dcbf2ab))


### Performance Improvements

* **test:** speed up local and CI validation ([1546a8d](https://github.com/morluto/rea/commit/1546a8db029a56ed705e5246a6bf7020227234ce))
* **test:** speed up local and CI validation ([42fbbb2](https://github.com/morluto/rea/commit/42fbbb297b8f40bcfbbfa219a1de098f3d0780ad))


### Code Refactoring

* **application:** reuse graph evidence resolution ([4e8aa98](https://github.com/morluto/rea/commit/4e8aa98267bb837033bf0ced58afc52d24f42492))
* **browser:** centralize scenario metadata budgeting ([e79e367](https://github.com/morluto/rea/commit/e79e36785b51cf8c27a27516280a8f83a9ebd2cc))
* **browser:** clarify inspector capture identifiers ([ca035a7](https://github.com/morluto/rea/commit/ca035a75eb6b7d1a79a928cdde572b9cb1df0d54))
* **browser:** reuse CDP endpoint parsing ([00abf45](https://github.com/morluto/rea/commit/00abf45d2085464fd6090a44f786a53669111177))
* **javascript:** centralize source range comparison ([c9500d3](https://github.com/morluto/rea/commit/c9500d32f69e8076255d4206203a41e39bab8dcb))
* **javascript:** share semantic call-site lookup ([94a2c60](https://github.com/morluto/rea/commit/94a2c6013da122899f3d9aefbe5a0bf608033076))
* **reconstruction:** isolate ledger coverage ([4f62695](https://github.com/morluto/rea/commit/4f62695a5cfc9e627387b0a04c1cebe253debbc8))
* **server:** reuse availability policy type ([eeb4349](https://github.com/morluto/rea/commit/eeb4349f1f130b2bde9b0f89382d36a66553cbf1))


### Documentation

* document roadmap analysis workflows ([f29f683](https://github.com/morluto/rea/commit/f29f6834230fd0d3850c558c28af8a43746533c5))
* refresh generated roadmap metadata ([f904668](https://github.com/morluto/rea/commit/f904668fbcba9a7866c6cde21e9628cfa2afe7aa))


### Tests

* **browser:** use neutral scenario fixture identifiers ([fd25a7e](https://github.com/morluto/rea/commit/fd25a7e15aa2eba0bef01269e5061254b607bfdd))
* **package:** stabilize fake Hopper ownership ([0b70131](https://github.com/morluto/rea/commit/0b7013134c58085b72177f2954e55534be053ebe))


### Continuous Integration

* verify runtime observation and readiness ([9349ff5](https://github.com/morluto/rea/commit/9349ff5921fbd1bc7ac8b8d1d27bef0f36b76d92))

## [2.4.0](https://github.com/morluto/rea/compare/rea-agents-2.3.0...rea-agents-2.4.0) (2026-07-23)


### Features

* **artifacts:** support MSIX and AppX packages ([6e6cce1](https://github.com/morluto/rea/commit/6e6cce1bf3cbd9c48799bee9969c53d66c42162e))
* expand reactive capture and package analysis ([9da1794](https://github.com/morluto/rea/commit/9da179425e83df9f255597437320c1ab6ff5c5c2))
* **process:** add reactive capture scenarios ([69761e9](https://github.com/morluto/rea/commit/69761e95b63ec7617aa161f7a1b4e3c8847a6175))


### Bug Fixes

* **capabilities:** expose typed availability codes ([b906def](https://github.com/morluto/rea/commit/b906defbff28885a1d39f78da7c2b7170a7108c6))

## [2.3.0](https://github.com/morluto/rea/compare/rea-agents-2.2.0...rea-agents-2.3.0) (2026-07-23)


### Features

* complete REA remediation program ([d25e98c](https://github.com/morluto/rea/commit/d25e98c3f9f16e1758ee2a7b5ea44ed6d9534351))
* **evidence:** generate verifier completion ledgers ([c02d33f](https://github.com/morluto/rea/commit/c02d33f381b42028186dcf76e3fb1976a42488bf))
* **evidence:** generate verifier completion ledgers ([f5b3e22](https://github.com/morluto/rea/commit/f5b3e22e720011fa346ee17acaaa927e3379499f))
* **javascript:** add bounded semantic relation graph ([b3939ea](https://github.com/morluto/rea/commit/b3939ea9ffc79a6f0998af76b0f6c9f166d2963b))
* **javascript:** add bounded semantic tracing ([56c1a66](https://github.com/morluto/rea/commit/56c1a669d7edb295ecfce1d348ef7c043ee48390))
* **javascript:** add local semantic call flow ([a26a1c7](https://github.com/morluto/rea/commit/a26a1c73df019e060a5ca50208e71dad1eb55f1e))
* **javascript:** expose bounded semantic tracing ([508a9cc](https://github.com/morluto/rea/commit/508a9ccde9c4beef2fa4dbd39093a1030287e967))
* **process:** add bounded reactive scenario domain ([42f3b9c](https://github.com/morluto/rea/commit/42f3b9c2ec46f48fa680489259fce4841d3ddc0b))
* **process:** add bounded reactive scenario domain ([d34463c](https://github.com/morluto/rea/commit/d34463c27c9b5d71c9e2e3b33cdaef2eab5b99de))
* **process:** add direct replay machine runner ([3df9a07](https://github.com/morluto/rea/commit/3df9a074136faf9c279c9ea936de33f25b6dd447))
* **process:** compare declared concurrent traces ([d81745c](https://github.com/morluto/rea/commit/d81745cb95b1564b94bf260d4f737d03b4625849))
* **process:** coordinate reactive capture effects ([b874efd](https://github.com/morluto/rea/commit/b874efd96824e98ac2120b93368e30a921dcf872))
* **process:** coordinate reactive capture effects ([db9a831](https://github.com/morluto/rea/commit/db9a83190b841c8195da0b3036644831770ba369))
* **process:** record global capture event order ([8bcdb98](https://github.com/morluto/rea/commit/8bcdb986893becd151c4dbb825f69bb6ced8b52e))
* **process:** record provider and verifier run lineage ([02b01d4](https://github.com/morluto/rea/commit/02b01d4193a78a1180e5dd467a4e85838546fcde))
* **process:** record provider and verifier run lineage ([513fa29](https://github.com/morluto/rea/commit/513fa294a49cd5059d4039e1d267e003b0234fad))
* **process:** run finite-state replay during capture ([820af60](https://github.com/morluto/rea/commit/820af60c25cb342d74a06d733b8eac8be814ef6b))
* **process:** run finite-state replay during capture ([34c583a](https://github.com/morluto/rea/commit/34c583a170782b4b28d16a2ec33223922608008d))


### Bug Fixes

* **browser:** redact transitional target titles ([f6095cb](https://github.com/morluto/rea/commit/f6095cb6ba9db4e69e7bcd64643c59c8ac129a4c))
* **cli:** retain bundled skill and bias setup wizard toward apply ([5692b3f](https://github.com/morluto/rea/commit/5692b3f809a6868c7c1e4b6f17ca03ad84557427))
* **cli:** retain bundled skill and bias setup wizard toward apply ([fec5c3c](https://github.com/morluto/rea/commit/fec5c3ce7fc8899bf312a67da2c39e8615781748))
* **cli:** route JavaScript applications from analyze ([737940c](https://github.com/morluto/rea/commit/737940c90c7507a1b0ede3e839598c922ca7a81e))
* **cli:** route JavaScript applications from analyze ([74965d9](https://github.com/morluto/rea/commit/74965d9088cca6e048a62352567b95c63c6621d2))
* **javascript:** preserve candidate trace ambiguity ([8678b57](https://github.com/morluto/rea/commit/8678b57b5e03b0fb103803eb0a9e9ebda3124647))
* **knip:** ignore ps binary and in-file schema exports ([9960982](https://github.com/morluto/rea/commit/99609823ef496245c18c9630dc9ef82fc748ef1a))
* **mcp:** preserve investigation input policy ([5a908a0](https://github.com/morluto/rea/commit/5a908a03a673fe499421283a9309c52164d14a9d))
* **mcp:** preserve investigation input policy ([f4156d9](https://github.com/morluto/rea/commit/f4156d9663a1847d5b3bbe29f98036b9c76606b4))
* **process:** bound trace comparison semantics ([b4df565](https://github.com/morluto/rea/commit/b4df565b779c4f38ebf1c784dad73bf7f3de68eb))
* **process:** normalize resize frame timestamps ([74d1c7b](https://github.com/morluto/rea/commit/74d1c7b2748a88341b98bd463be3ad227501c4f4))
* **process:** normalize resize frame timestamps ([77696df](https://github.com/morluto/rea/commit/77696dff9144fd6c110247711bbff144ec63b19b))
* **process:** preserve nonconforming differences ([f1cc485](https://github.com/morluto/rea/commit/f1cc48558122a922365a1b71dbf4fb196b037825))
* **process:** preserve replay event causality ([d895e49](https://github.com/morluto/rea/commit/d895e49145222eb02eb34cd7de93c5212884f5cc))
* **process:** protect unrelated Hopper during cleanup ([81539c4](https://github.com/morluto/rea/commit/81539c47fb5dbebec83e83526685b0f6b85095aa))
* **process:** protect unrelated Hopper during cleanup ([e4ee4c9](https://github.com/morluto/rea/commit/e4ee4c963547f026defe3f5e5e2978c1ab2e6f21))


### Code Refactoring

* **process:** extract capture journal recorder ([a32b988](https://github.com/morluto/rea/commit/a32b988a35a31d0fbabaa861eddb6e3bbb363943))
* **process:** split trace comparison domain logic ([75d5a87](https://github.com/morluto/rea/commit/75d5a8705498bf567a9860eef9eecdf4521c9cc6))
* **process:** split trace comparison helpers ([6d8ecd2](https://github.com/morluto/rea/commit/6d8ecd2b88ddd4868ee55bef84bf88a542d4616b))


### Documentation

* **cli:** clarify setup consent comment ([e869137](https://github.com/morluto/rea/commit/e8691378a07b083277e3b963c5f6d179e12d7626))
* refresh Node 24 TypeDoc output ([846193c](https://github.com/morluto/rea/commit/846193c60305242b27f39c69715f332627ba1725))


### Tests

* **browser:** stabilize real shape capture ([bb2e243](https://github.com/morluto/rea/commit/bb2e2432a5ff4634b4f54eff7834b6da826f725f))


### Continuous Integration

* remove redundant typecheck, lint, and format compatibility jobs ([eb27f01](https://github.com/morluto/rea/commit/eb27f01aeef0f531eebeb0342eba6cc507dfa6f4))
* remove redundant typecheck, lint, and format compatibility jobs ([aeb5cb3](https://github.com/morluto/rea/commit/aeb5cb3adb0e43c45017cf61d2a95bac200024ae))
* shard coverage tests and skip docs-only suites ([c736317](https://github.com/morluto/rea/commit/c7363178e7c8c1f8db1e69085bcd0826293e3814))
* shard coverage tests and skip docs-only suites ([fa58082](https://github.com/morluto/rea/commit/fa58082bf0268b9f9f6c7aac2d6871576e7d5fae))

## [2.2.0](https://github.com/morluto/rea/compare/rea-agents-2.1.0...rea-agents-2.2.0) (2026-07-20)


### Features

* **artifacts:** project mobile application inventories ([c6a1a93](https://github.com/morluto/rea/commit/c6a1a93a9aff1efa06a39aae9911f6c704c350f5))
* **artifacts:** project mobile application inventories ([d36b385](https://github.com/morluto/rea/commit/d36b38537821dd2d74d99a9e49eccd569cfaf341))
* **process:** add bounded replay state machines ([fea965b](https://github.com/morluto/rea/commit/fea965b1b82a858fe423df2ef8fb004524f1934e))
* **process:** add bounded replay state machines ([dc0c2e5](https://github.com/morluto/rea/commit/dc0c2e5ac31387138ec47b027bac6a4cbf007ba0))
* **process:** compare repeatable paired experiments ([e9899c0](https://github.com/morluto/rea/commit/e9899c003b72c2799c67d74bd9553c9a03d083dd))
* **process:** compare repeatable paired experiments ([9ab7aa3](https://github.com/morluto/rea/commit/9ab7aa320c2f234e86d16ff8535b11768a0e080e))
* streamline agent integration and MCP routing ([02cb20b](https://github.com/morluto/rea/commit/02cb20b54682bc334077d8e247841e179a26abd7))
* streamline agent integration and MCP routing ([3e3d458](https://github.com/morluto/rea/commit/3e3d45856ede849371027b62ad1a7b0687798951))


### Bug Fixes

* align session filters and Hopper verification ([d7d6bdf](https://github.com/morluto/rea/commit/d7d6bdf474a1672a9b33888044a38672d28ab0ee))
* **artifacts:** align projection provider targets ([560dbda](https://github.com/morluto/rea/commit/560dbda76d9a07ea9291c00bec8a383456ad0e03))
* **artifacts:** bound mobile projection candidates ([0cc9d46](https://github.com/morluto/rea/commit/0cc9d468c4d6f3036b5888d12173157b487371c3))
* **ci:** keep tool kind type internal ([b9bead2](https://github.com/morluto/rea/commit/b9bead2809eca4448ac28f3e2465f8021a109983))
* **ci:** retry published package verification ([0810486](https://github.com/morluto/rea/commit/0810486f636a99b492f26758f6cd0fa65935f5aa))
* **ci:** retry published package verification ([c379455](https://github.com/morluto/rea/commit/c379455da7b32069c861addfbf8d19bb432ddb84))


### Documentation

* refresh generated API links ([a2089a4](https://github.com/morluto/rea/commit/a2089a40671b3edae7db98ce37587da87f093d1b))
* update application projection API ([b0cb28a](https://github.com/morluto/rea/commit/b0cb28a9bf04f849e792346306bb42ed4fac6b29))
* update paired process experiment API ([a222327](https://github.com/morluto/rea/commit/a222327f304555104b51370d0955dc6c8ca4d0ce))
* update replay machine API ([d74f897](https://github.com/morluto/rea/commit/d74f89754fe4e5c19a757893a3fe388f2c64372f))


### Tests

* budget CLI output variant subprocesses ([8d3587b](https://github.com/morluto/rea/commit/8d3587bbcac18e90652cc95e5853158a4f9aef18))
* cap workers across all hosts ([bc80359](https://github.com/morluto/rea/commit/bc8035918b1d6a3eac7fc2307867d4dc2787d3b5))
* inherit root options in Vitest projects ([168100e](https://github.com/morluto/rea/commit/168100e5326958fc89431a26a1f3cca762516133))
* isolate slow filesystem and CLI suites ([c2e134b](https://github.com/morluto/rea/commit/c2e134b8e46d780b61faab1021772704380e6a37))
* stabilize subprocess-heavy integration suites ([a556e94](https://github.com/morluto/rea/commit/a556e945096fd9430fc48217a2f4b6dc3d06518c))

## [2.1.0](https://github.com/morluto/rea/compare/rea-agents-2.0.0...rea-agents-2.1.0) (2026-07-18)


### Features

* add managed characterization and coverage closure ([1943496](https://github.com/morluto/rea/commit/194349683a19ee8b35c1bd9b124d032e83e6867a))
* add managed characterization and reconstruction coverage ([02c913b](https://github.com/morluto/rea/commit/02c913bcdab5904e1b6ce8a24940b75ddc20c826))
* **cli:** add explicit package-runner setup wizard ([891a11f](https://github.com/morluto/rea/commit/891a11f315d02628bbf04f290d211e48d1916a1d))
* **cli:** improve setup onboarding ([4851449](https://github.com/morluto/rea/commit/4851449f715af122d02e5517b4f6b925962f2a01))
* **cli:** improve setup onboarding ([16002ff](https://github.com/morluto/rea/commit/16002ff3c216ecd91e9c28bab8de288f3b553e57))
* **cli:** support package-name setup wizard ([1b90e7f](https://github.com/morluto/rea/commit/1b90e7f992276e4e05644823583f77c27ccac702))
* **doctor:** admit the Windows x64 Ghidra boundary ([32dda0c](https://github.com/morluto/rea/commit/32dda0c19eee5ddf91a35d9e21374f9cb111b07d))
* **dotnet:** add BYO ILSpy oracle diagnostics ([aa200ce](https://github.com/morluto/rea/commit/aa200ce8ca5690113a39259e91ab1ae9edc0b436))
* **ghidra:** add authenticated Windows loopback transport ([629ffc3](https://github.com/morluto/rea/commit/629ffc3872cdf2f3dabbe053890ac6a4103fdd1c))
* **ghidra:** bind imports to admitted target bytes ([be19c3f](https://github.com/morluto/rea/commit/be19c3fd12da55df84d92c5ec2641fe739df0438))
* **ghidra:** define the Windows P0 admission boundary ([6b1fd16](https://github.com/morluto/rea/commit/6b1fd166b0a6d37af9d42c38c5fd587fe3989659))
* **ghidra:** inspect Windows headless installations ([86e44be](https://github.com/morluto/rea/commit/86e44bef08d36cc1b56e44b7b544d5d6d21d141d))
* **ghidra:** launch bounded Windows headless sessions ([bc0fb45](https://github.com/morluto/rea/commit/bc0fb45f16db97d3f79860d850c9f2fe0f6b7b22))
* harden authority and runtime conformance boundaries ([b537ebf](https://github.com/morluto/rea/commit/b537ebfa3460f782c2aee4996ced2e726f7d6328))
* **javascript:** add binding and constant-value semantic IR ([3ea8523](https://github.com/morluto/rea/commit/3ea852323aa9a0509691105d47f5e5622c24050b))
* **javascript:** add binding and constant-value semantic IR ([3d71bb5](https://github.com/morluto/rea/commit/3d71bb551e3353df23afa5832883e5074fe0f2d0))
* **javascript:** add webpack and rspack runtime adapters ([7bccb7c](https://github.com/morluto/rea/commit/7bccb7c6ae2f48a37e053cfd871309971e81bbc4))
* **javascript:** add webpack and rspack runtime adapters ([44c7017](https://github.com/morluto/rea/commit/44c70176b845e2900244151aaadb7a4dc3f8b302))
* **javascript:** recover commonjs and esm module relationships ([9766fc0](https://github.com/morluto/rea/commit/9766fc04c13a366fa449f60cccabb1c97d68e84d))
* **javascript:** recover commonjs and esm module relationships ([6c41791](https://github.com/morluto/rea/commit/6c41791519069811d0be0115c450801432f96660))
* **permissions:** add scoped process capture elicitation ([e6cfce3](https://github.com/morluto/rea/commit/e6cfce3902a8f0c403caa07e2c597e8156aa5498))
* **skill:** rename skill to reverse-engineer-anything ([9356634](https://github.com/morluto/rea/commit/9356634ccba8d913a376798dae47bb3c4a86c07a))
* **target:** classify Windows PE admission metadata ([24274fe](https://github.com/morluto/rea/commit/24274fe6b694c5bf08ae21fd7f4afa1846f67ef2))
* **windows:** define native authority boundary ([a1a6b42](https://github.com/morluto/rea/commit/a1a6b4200ed638b1ea4d186ae1253805032d002a))


### Bug Fixes

* **build:** preserve native generated-file line endings ([00a3078](https://github.com/morluto/rea/commit/00a3078148e90a2d45648891f96158378c2561ce))
* **ci:** remove retired native rebuild steps ([2d22731](https://github.com/morluto/rea/commit/2d22731ebb3f81483ec8a561ed8b1cb313b4eac1))
* **ci:** validate packaged Windows CLI commands exactly ([43418ee](https://github.com/morluto/rea/commit/43418ee9112358d81d56d78b5cbe1ca37f6099be))
* **cli:** require explicit setup selections ([992ec50](https://github.com/morluto/rea/commit/992ec505b279114dcb13230fcd008db8668578af))
* **contracts:** make agent-facing schemas self-describing ([0df11dd](https://github.com/morluto/rea/commit/0df11dd4d1de4cb1c4fab6562d874e3be285aeec))
* **dotnet:** admit real CLI GUID and fat CIL bodies ([735973b](https://github.com/morluto/rea/commit/735973b08b364d45a8e2a551e17ad96c31b039c9))
* **dotnet:** correct CLI pointer and byref signatures ([1387be0](https://github.com/morluto/rea/commit/1387be08dd398ca8ef92410307fe35faa8936ed5))
* **dotnet:** correct CLI pointer and byref signatures ([fb9ff56](https://github.com/morluto/rea/commit/fb9ff5659dffb6af5185c9465ddac6e86eca7dd2))
* **dotnet:** downgrade truncated CIL identity and coverage ([736a4e1](https://github.com/morluto/rea/commit/736a4e1480fb34df12b00372c697acc327b0046c))
* **dotnet:** downgrade truncated CIL identity and coverage ([dae6807](https://github.com/morluto/rea/commit/dae6807c4a4aad7a20c4b9da085e39dcfb58430a))
* **electron:** keep missing unpacked ASAR entries unavailable ([fb6964a](https://github.com/morluto/rea/commit/fb6964a74ea60751560a6d10366bfdad3dab4535))
* **electron:** resolve package and dirname entrypoints by context ([4847fc4](https://github.com/morluto/rea/commit/4847fc4fc14114cbb15350a23f6db4a2ad7962fe))
* **electron:** resolve package and dirname entrypoints by context ([1ac9a09](https://github.com/morluto/rea/commit/1ac9a09ce1574b202d98177392628ba468a568df))
* **ghidra:** preserve native endpoint diagnostics ([5970a71](https://github.com/morluto/rea/commit/5970a7182481656e30a8ad51e4855d4c8e50eed7))
* **ghidra:** preserve Windows batch invocation semantics ([0ac418d](https://github.com/morluto/rea/commit/0ac418dd8be62357f852767a64f0d5b5c78495cc))
* **ghidra:** validate Windows control characters explicitly ([4dccbec](https://github.com/morluto/rea/commit/4dccbecf064b56b0d33c7d8c926772353667c739))
* **managed:** emit valid x64 conformance PE ([dcd94f1](https://github.com/morluto/rea/commit/dcd94f1472cbdfd5fff90eb26bbac68f5fb2b06b))
* **managed:** emit valid x64 conformance PE ([c52a822](https://github.com/morluto/rea/commit/c52a8223c62ab85373eb86a68dbdc626648aa40f))
* **managed:** preserve page incompleteness in graph and comparison ([a6f02a0](https://github.com/morluto/rea/commit/a6f02a05a48254e46a6485cedfadda426ab60e21))
* **managed:** preserve page incompleteness in graph and comparison ([8ee0f04](https://github.com/morluto/rea/commit/8ee0f04562814e44f77fd8a0f19184c127bcf92e))
* **mcp:** clarify advertised schema fields ([1581e40](https://github.com/morluto/rea/commit/1581e40fce733c19e11b460b47722e4121e9fd0e))
* **npm:** use latest entry points without install scripts ([34252f5](https://github.com/morluto/rea/commit/34252f55e963fcd63c0fd127dc249ba2c8398082))
* **npm:** use latest entry points, remove install scripts, and rename skill ([bf85ee6](https://github.com/morluto/rea/commit/bf85ee62c976dd06fdc47429a9b3c7f3d99b7f3b))
* preserve optional unknown filters ([db1efef](https://github.com/morluto/rea/commit/db1efef9d285d1726f56c288593161434b9f322f))
* remove unused boundary exports ([49f1ec1](https://github.com/morluto/rea/commit/49f1ec14fe4f5b67345ff9dde8af8ef1066fb3c8))
* satisfy dead-code and generated-doc checks ([b15a9ec](https://github.com/morluto/rea/commit/b15a9ecfef55dec00b92babf92883f6dedaa2209))
* **setup:** preserve onboarding after refactor ([da48033](https://github.com/morluto/rea/commit/da48033c191f491f47b9933f65806f0f0a223643))
* **skill:** disclose retired skill cleanup ([4c69e61](https://github.com/morluto/rea/commit/4c69e6120a2c0a630272e845cda2112724c4be7b))


### Code Refactoring

* **adapters:** split oversized provider workflows ([1a99a60](https://github.com/morluto/rea/commit/1a99a60a29c231c7a104c5900c2c20a7d10268d5))
* **app:** split session and CLI workflows ([c6ee004](https://github.com/morluto/rea/commit/c6ee0049c4bffe2880ddb8cf5a2a6c4195ae18f6))
* **domain:** split analysis boundaries ([e2c868c](https://github.com/morluto/rea/commit/e2c868c4bdd4f83f1e33a50bca0e3d91d4605387))
* finish lint cleanup ([2bea405](https://github.com/morluto/rea/commit/2bea40571d47f8b3454cdb9b467839521d3174b4))
* **managed:** split metadata analysis ([20c88dd](https://github.com/morluto/rea/commit/20c88dd5676a3081e13bef26cfa38d8a69856842))
* **setup:** keep planner helpers private ([2d1f961](https://github.com/morluto/rea/commit/2d1f9616b76b9e383d0196b820a377573def836d))
* simplify authorization boundaries ([2e5b443](https://github.com/morluto/rea/commit/2e5b44365fd1ea3c515efd03b56fee0083a20a31))
* simplify doctor and error projections ([37f4ac6](https://github.com/morluto/rea/commit/37f4ac6d7073693fb4d2290b5aff6bcb6b36cd19))
* **skill:** keep only the canonical skill identity ([a7c1e87](https://github.com/morluto/rea/commit/a7c1e87365cec0333bc9431ec5d7418cb7a54be1))
* **skill:** remove legacy skill compatibility ([8cf0dd2](https://github.com/morluto/rea/commit/8cf0dd2bf645d18afe6a9c8493178bdd905c0647))
* split oversized analysis workflows ([af2399e](https://github.com/morluto/rea/commit/af2399eeacbca5f1af344c7d7ef747f3d976bcf7))
* split oversized analysis workflows ([3e61a63](https://github.com/morluto/rea/commit/3e61a63a104859e1c8ca3bcdc6bad0511d1f1735))
* **windows:** keep capability outcomes module-private ([585f523](https://github.com/morluto/rea/commit/585f52389107c79cea99ecd26ea87cbcda08d245))


### Documentation

* **cli:** describe every command input ([d4be3e7](https://github.com/morluto/rea/commit/d4be3e7f9a609050303c82aa83d4884bb6daae77))
* **ghidra:** define the experimental Windows P0 ([8b5ae41](https://github.com/morluto/rea/commit/8b5ae417f3a69e679ad69574f13d1d179ebb22c3))
* **managed:** align normalized CIL claims with shipped v1 semantics ([9a92a79](https://github.com/morluto/rea/commit/9a92a7958cceedafe184b48ca93ab094386401a7))
* **managed:** align normalized CIL claims with shipped v1 semantics ([3f788e9](https://github.com/morluto/rea/commit/3f788e9065d5ce457ba174c13bc8e4e0b74d5156))
* normalize inherited source paths ([d33213a](https://github.com/morluto/rea/commit/d33213a99c824b5834323c924dac6b7852df5831))
* preserve generated source links ([2ea375f](https://github.com/morluto/rea/commit/2ea375f8ea413aba05baab0d9af3e3401d8b2956))
* prioritize agent usability in tool design ([ad17fe7](https://github.com/morluto/rea/commit/ad17fe7aa71f5cbffcdff3e27b08bc4538e73c7d))
* refresh Electron path resolution API ([734a4ef](https://github.com/morluto/rea/commit/734a4ef04fce7bbff76b3fbf9c3f1250d7ab8963))
* refresh generated API reference ([f5f653b](https://github.com/morluto/rea/commit/f5f653bd8dba8d441efe13f2404b8677dc6dd8f3))
* regenerate managed coverage API with Node 24 ([e47c00e](https://github.com/morluto/rea/commit/e47c00ef04b537bd67caff69d27f48a81bdf04e3))


### Tests

* add limit monotonicity and partial-evidence regressions ([2cce98c](https://github.com/morluto/rea/commit/2cce98cca29ab8752c34281c4b439a0150308b2c))
* add limit monotonicity and partial-evidence regressions ([4afd970](https://github.com/morluto/rea/commit/4afd97029c3eebc0c755b0c9dee2fd74217a1305))
* **ci:** guard Windows Ghidra workflow isolation ([81ed68f](https://github.com/morluto/rea/commit/81ed68f67d8332b3013131dc6d86a001d1dc55a3))
* **ci:** guard Windows Ghidra workflow isolation ([98540c8](https://github.com/morluto/rea/commit/98540c8a12722aaa005102518746916018107ccb))
* **cli:** cover package-name binary alias ([40e2f94](https://github.com/morluto/rea/commit/40e2f943a52cbf957db2ae898c3624e5ac5faec6))
* **hopper:** add semantic runtime conformance ([da1da3b](https://github.com/morluto/rea/commit/da1da3bfb83e2fdd2a7a0a84a6a70aa73a4a68d6))
* **package:** align setup preflight contract ([b33ebb1](https://github.com/morluto/rea/commit/b33ebb1627423a09fa56b628284362118e68ca40))


### Continuous Integration

* **ghidra:** add Windows P0 acceptance and real-engine lanes ([0b35510](https://github.com/morluto/rea/commit/0b3551076d591be04efbb829d3eb1d17bcc828a9))

## [2.0.0](https://github.com/morluto/rea/compare/rea-agents-1.7.0...rea-agents-2.0.0) (2026-07-16)


### ⚠ BREAKING CHANGES

* **mcp:** require Evidence for managed reconstruction
* **mcp:** comparison tools now require session-owned Evidence IDs or approved bundle paths, and structured Evidence results use compact references.

### Features

* **application:** add cross-layer graph workflows ([778b995](https://github.com/morluto/rea/commit/778b995bbfd4b4bb28ace9bf0f7428e50cd1be50))
* **application:** add isolated JavaScript replay ([d86231a](https://github.com/morluto/rea/commit/d86231ad33e750c2a6ef60a33d833ac8db9219be))
* **dotnet:** add managed artifact triage ([c251c38](https://github.com/morluto/rea/commit/c251c38aa2ead24e4aaeb95678a10dddaa212dc4))
* **dotnet:** add managed member comparison ([55794d6](https://github.com/morluto/rea/commit/55794d6083d6746fa2c7ad08a5f548c05272b1ae))
* **dotnet:** add managed member inspection ([98cad37](https://github.com/morluto/rea/commit/98cad3788d05ae31d86bb448d6fa8e5ebb1c742c))
* **dotnet:** add managed native boundary inspection ([466b1bb](https://github.com/morluto/rea/commit/466b1bbebee8c9266708de885b5e5405d23d0b7c))
* **dotnet:** add managed runtime correlation planning ([5f66cfd](https://github.com/morluto/rea/commit/5f66cfd57aeec39bb3337cbbbc2b7c3c8460df54))
* **dotnet:** import managed reconstructions ([c506664](https://github.com/morluto/rea/commit/c5066647445f3a8be0a9df4ff0f41b7e478f79b5))
* **dotnet:** verify managed native boundaries ([8cbc125](https://github.com/morluto/rea/commit/8cbc125b9393f3cc84a8a1b4e1cb160714c833ad))
* **electron:** map static process and IPC boundaries ([3fa2304](https://github.com/morluto/rea/commit/3fa2304bc70beb96cf30feb51bb6d7ac4fb7a2b0))
* **electron:** reconcile static artifacts with passive runtime ([8c67dbd](https://github.com/morluto/rea/commit/8c67dbd49e74b2f304a03845a8a55e6a433cc915))
* **managed:** project static evidence into application graph ([6194c1a](https://github.com/morluto/rea/commit/6194c1a781a97043dbd02f0f6717c17598459abe))
* **managed:** project static evidence into application graph ([77178bb](https://github.com/morluto/rea/commit/77178bba543ed40b5cb29d301ad930e698a1968c))
* **mcp:** harden contracts and evidence references ([ee1cd40](https://github.com/morluto/rea/commit/ee1cd40405405097b9d5f9686cbcc765ab03d96a))
* **mcp:** require Evidence for managed reconstruction ([d36af5d](https://github.com/morluto/rea/commit/d36af5d0f708637f514f356521242b2b1066c8ed))
* **setup:** verify installed skill catalog identity ([b2d1f2a](https://github.com/morluto/rea/commit/b2d1f2affdc7faa0e1c56feefe596eb39dea0612))


### Bug Fixes

* **deps:** run freshness check from escaped paths ([8a1c128](https://github.com/morluto/rea/commit/8a1c128b67ee41ce054fe984946a5d7bfcc1a3b4))
* **mcp:** align runtime unknown argument validation ([d1e7220](https://github.com/morluto/rea/commit/d1e72207f48609e3214a66c2a248c70a2a1abd6c))
* **mcp:** hide managed workflows without a session ([412bbaf](https://github.com/morluto/rea/commit/412bbaf05e0d6fa5add68303c83325628cc2e7da))
* **mcp:** integrate managed contracts after rebase ([9c4a93d](https://github.com/morluto/rea/commit/9c4a93d9b1be36155bd9c0a39d8b541ec3986c64))
* **mcp:** normalize inferred field descriptions ([a807471](https://github.com/morluto/rea/commit/a807471e4e612e215ef82ebd2d16a1c454d5ad31))
* **mcp:** parse adapter inputs exactly once ([37c0f39](https://github.com/morluto/rea/commit/37c0f399544c9424c55e468d6784da61426a458e))
* **mcp:** remove arbitrary schema byte gate ([fd08025](https://github.com/morluto/rea/commit/fd08025dcd21cc31fa1e7356c90e76b4863b1af2))
* **mcp:** remove schema byte compaction ([f728295](https://github.com/morluto/rea/commit/f728295bd00585623b9597cf5702051aefa8ddc9))
* **package:** accept expected doctor diagnostics ([0f2d013](https://github.com/morluto/rea/commit/0f2d01300a4bc9fc534114a6913ec8dfcd5fa457))
* **test:** make host fixtures portable ([f23f529](https://github.com/morluto/rea/commit/f23f52903cb6df4eed6fec0e09f79c82ad9825dc))


### Code Refactoring

* **mcp:** remove obsolete managed evidence parser ([f7aa191](https://github.com/morluto/rea/commit/f7aa19154d9bc24b3ccdb8bde40ee926f06049a1))


### Documentation

* **analysis:** define managed-code evidence boundary ([80faff3](https://github.com/morluto/rea/commit/80faff3e5bf8baa65b0b18e03594e86753a76ac6))
* **api:** refresh managed reconstruction contracts ([2b06433](https://github.com/morluto/rea/commit/2b064335ea63db4484d16b35544dd5e8024ecf6d))
* **dotnet:** refresh managed reconstruction api ([cc1e47c](https://github.com/morluto/rea/commit/cc1e47c615bbbb6d2f7dc24ec1710c39e4b96bf4))
* refresh application workflow API links ([4a30820](https://github.com/morluto/rea/commit/4a30820a93a33f4ebb7b69202890c5c6a114ba0f))
* refresh managed native verification api ([849c052](https://github.com/morluto/rea/commit/849c05290aced212505c2621f208e89266c3ea96))
* refresh managed runtime api docs ([798631a](https://github.com/morluto/rea/commit/798631ade628464b6b233d240e53b7eea44721a0))
* refresh runtime reconciliation API ([87b2348](https://github.com/morluto/rea/commit/87b23482e28ed4e43674c4b9a775da4b16cb4636))
* **security:** define controlled replay authority ([461990d](https://github.com/morluto/rea/commit/461990da3f8e4ec573217432943f04311d577524))
* stabilize replay API source links ([a8c1057](https://github.com/morluto/rea/commit/a8c1057279d529d9f16ab9b093b0f6518915b6fa))


### Tests

* **dotnet:** add managed conformance verifier ([2b75fcf](https://github.com/morluto/rea/commit/2b75fcfaac8432b08b2d88cd95492333df2674d4))
* **dotnet:** verify managed app graph manifests ([5be4051](https://github.com/morluto/rea/commit/5be405169ef752e34199022e97c5fa4896693472))
* **dotnet:** verify managed app graph manifests ([a5e5c68](https://github.com/morluto/rea/commit/a5e5c68d117cdef33a47291ed4f641c9a89045f3))
* **dotnet:** verify managed app manifests ([793a948](https://github.com/morluto/rea/commit/793a948c1b6a61ce3ba2860fe977b19180c6fa9b))
* **hopper:** avoid scheduler-sensitive exit timing ([6e6827c](https://github.com/morluto/rea/commit/6e6827cd76fc080a959695ab19bfcc34b80c270c))
* **mcp:** cover strict compact wire contracts ([8de25d0](https://github.com/morluto/rea/commit/8de25d02302e7a03c1a0c6ab19ccb459758973ca))
* **mcp:** derive sessionless managed inventory ([cab7c4a](https://github.com/morluto/rea/commit/cab7c4a5212eb5bf2b233c835ac57b5764a4e0f3))
* **replay:** use portable seam executables ([3183f47](https://github.com/morluto/rea/commit/3183f47c0f785bdda52f9db6613932440094c522))

## [1.7.0](https://github.com/morluto/rea/compare/rea-agents-1.6.0...rea-agents-1.7.0) (2026-07-15)


### Features

* **artifact:** reconstruct JavaScript application structure ([aa46abf](https://github.com/morluto/rea/commit/aa46abfe1b59ecab160029c88b0c925ff68d6033))
* **domain:** add versioned JavaScript Application Graph ([2ca5672](https://github.com/morluto/rea/commit/2ca56724e4be7429372904ad26fe97fa5943bcf4))
* **ghidra:** add function analysis and conformance ([d8321de](https://github.com/morluto/rea/commit/d8321defd77c57df424b2635a4a70d38fe9a1fae))
* **ghidra:** add private headless provider session ([f0e625d](https://github.com/morluto/rea/commit/f0e625d7ee5a3f79158514aa93f89fca81a2da6a))
* **ghidra:** implement read-only inventory operations ([b1c07dd](https://github.com/morluto/rea/commit/b1c07dd9c6fe8c4dd109fefe67f4b16fdd1115d1))
* **session:** add explicit provider registry and target binding ([941d710](https://github.com/morluto/rea/commit/941d7101dd3c8b7cdd790724c55ff00a90f42270))


### Bug Fixes

* address setup, upgrade, and process test regressions ([960d759](https://github.com/morluto/rea/commit/960d759cc1979a32ae416c50e6095abfd629fbe7))
* address setup, upgrade, and process test regressions ([02f12b9](https://github.com/morluto/rea/commit/02f12b927a17615150d6e1126d1b841c5dca648b))
* **cli:** make clean source checkouts start reliably ([ed17e76](https://github.com/morluto/rea/commit/ed17e764733c819a1123372ad64d4122ba0c06e3))
* **cli:** make clean source checkouts start reliably ([6ba9765](https://github.com/morluto/rea/commit/6ba97656ca73e97ae1dbecc15a86a193978298b6))
* **setup:** replace managed Hopper on reinstall ([0ca93f9](https://github.com/morluto/rea/commit/0ca93f9779bc6c576479561c488982963fbb9167))


### Code Refactoring

* **domain:** remove provider-specific target and snapshot state ([21da71e](https://github.com/morluto/rea/commit/21da71ec6d30a63e497b871d16a69ab02f5b210b))
* **process:** extract reusable provider lifecycle primitives ([70e1a0f](https://github.com/morluto/rea/commit/70e1a0f5326fa1598e4f4e673a4ba1545cef5b65))


### Documentation

* **api:** refresh profile source anchors ([bd3cf96](https://github.com/morluto/rea/commit/bd3cf964d62bea2571559cfde6bdfe686922255f))
* **api:** refresh provider source anchors ([a7621c2](https://github.com/morluto/rea/commit/a7621c263392a92c63162febf511824c9c788548))
* **architecture:** define provider selection and analysis profiles ([75f8696](https://github.com/morluto/rea/commit/75f8696a57cf25a2a72a2a337d8076214f04ece4))
* **architecture:** define provider selection and analysis profiles ([f9f2fbe](https://github.com/morluto/rea/commit/f9f2fbe2fc04bd202d9fd580fc54c30529809fc0))
* reconcile product documentation with shipped behavior ([addc208](https://github.com/morluto/rea/commit/addc208f12790e3b0e48697c75e978e08814d303))
* reconcile product documentation with shipped behavior ([54056a9](https://github.com/morluto/rea/commit/54056a9782f3f51f8f1b510d8b9c1bf4c3c9f067))
* refresh Ghidra inventory API links ([a45de27](https://github.com/morluto/rea/commit/a45de27d9e97b8c7a76b3e6da12b0b4efdfa5dcb))
* regenerate JavaScript graph API with Node 24 ([da4817a](https://github.com/morluto/rea/commit/da4817abd10fe2d6b68bf4d393d067ce42ece910))


### Tests

* keep package setup verification read-only ([acaf030](https://github.com/morluto/rea/commit/acaf03056d6b457d85c6b7744565d6c7d56c424c))

## [1.6.0](https://github.com/morluto/rea/compare/rea-agents-1.5.0...rea-agents-1.6.0) (2026-07-14)


### Features

* add web and Electron reverse-engineering workflows ([be76f80](https://github.com/morluto/rea/commit/be76f8090b5195680cdf73a8c21f65e6516efc92))


### Bug Fixes

* **application:** add explicit investigation replay ([7112e1e](https://github.com/morluto/rea/commit/7112e1e6bf33bccd605bf3ee5541b83a522831e5))
* **application:** add explicit investigation replay ([a6b5ca4](https://github.com/morluto/rea/commit/a6b5ca4135ac2cf168470b47e97a05d8b67f3147))
* **browser:** keep page endpoint type internal ([3743962](https://github.com/morluto/rea/commit/37439620710d4c47bf48f1df0b099eab0c115446))
* **browser:** observe direct target disconnects ([9be24f8](https://github.com/morluto/rea/commit/9be24f8de14edc04cdd3649e0ea66d53edb72328))
* **browser:** preserve operation-aware cancellation errors ([0aac8aa](https://github.com/morluto/rea/commit/0aac8aaba5a5097d99277d7501dae6fdd017f2d0))
* **browser:** support page-scoped CDP transports ([c4930f4](https://github.com/morluto/rea/commit/c4930f4820dbf114da6fa850500f1415d0d6b7a9))
* **browser:** support page-scoped CDP transports ([bf96192](https://github.com/morluto/rea/commit/bf9619267b45f2383ebdd648dea05a7d2e3945a6))
* **browser:** support relative source map URLs ([5231e95](https://github.com/morluto/rea/commit/5231e95c19d309113a4335fe44a5793e3924219a))
* **cli:** confirm project grant revocation ([6397e54](https://github.com/morluto/rea/commit/6397e54169a55b4fcab7ad92f42bbd8f8c616810))
* **cli:** confirm project grant revocation ([7a4cfb4](https://github.com/morluto/rea/commit/7a4cfb4fbd96df34f5502adbf70f5bfb12bbc56c))
* **cli:** restrict production MCP dispatch ([8bd0e5f](https://github.com/morluto/rea/commit/8bd0e5f1ea7f36b23f83113ef285c31a36ff315c))
* **cli:** restrict production MCP dispatch ([190e5d3](https://github.com/morluto/rea/commit/190e5d3282f0f1bc980ad488a7774a500ae3e87d))
* **doctor:** honor explicit Hopper launcher ([c69fe2c](https://github.com/morluto/rea/commit/c69fe2c897b8f567e1607424690e9d59aaefadf1))
* **doctor:** honor explicit Hopper launcher ([9208592](https://github.com/morluto/rea/commit/9208592f41ed920c32206c78fcf43c8d7db77f22))
* **evidence:** enforce the combined record limit ([c791802](https://github.com/morluto/rea/commit/c7918024bc89995f4054bd499fef88a34a3e24d7))
* **evidence:** enforce the combined record limit ([834c70c](https://github.com/morluto/rea/commit/834c70cf4b9c8dca000c7a20491215d1acc0db89))
* **hopper:** cancel startup before closing ([f471a63](https://github.com/morluto/rea/commit/f471a63c87679eff9564553741d9967724c57f0a))
* **hopper:** cancel startup before closing ([6cc2fdf](https://github.com/morluto/rea/commit/6cc2fdf80ce2d0220fe996ddbed2f0378f5397cd))
* **hopper:** select verified Linux demo mode explicitly ([46e4052](https://github.com/morluto/rea/commit/46e40520285c2338bd1ffedd16599977c333befb))
* **hopper:** select verified Linux demo mode explicitly ([04c5fd6](https://github.com/morluto/rea/commit/04c5fd63b72e6e497363ecbde5e24088eef639cd))
* **native:** harden command capture edge cases ([c2e64a4](https://github.com/morluto/rea/commit/c2e64a42c84bd245f3df4eb8b61039c8594704f8))
* **native:** harden command capture edge cases ([d39f98d](https://github.com/morluto/rea/commit/d39f98d06dd53cdfd427e75e2f45f2c8b8792f50))
* preserve setup diagnostics and clean Knip config ([2d1e021](https://github.com/morluto/rea/commit/2d1e021782dc903faaa401207dad47278bfb57b2))
* preserve setup diagnostics and clean Knip config ([5a7ccef](https://github.com/morluto/rea/commit/5a7ccefc68e3d7359bfd9a6262701641da380d37))
* **process:** gate sampling on initialized PTY root ([57938a8](https://github.com/morluto/rea/commit/57938a8465add2d6e89dae13e66059bad7f72a45))
* **process:** gate sampling on initialized PTY roots ([e831a41](https://github.com/morluto/rea/commit/e831a41375148336d72beadd5d13405047c82e67))
* **process:** keep validation detail internal ([614a119](https://github.com/morluto/rea/commit/614a1197f5b699b61c46d82a24e0564bf0d87829))
* **process:** restrict cleanup to captured group leaders ([40c6f60](https://github.com/morluto/rea/commit/40c6f60ac9a4b86f4cbe28a72e7692e1acf761b1))
* **process:** settle exited zombie groups ([072ce5a](https://github.com/morluto/rea/commit/072ce5aede03a2dab59ce8776a04063218448925))
* **process:** settle exited zombie groups ([4828326](https://github.com/morluto/rea/commit/482832607910a6e872bccc27c956eeaf55dd6056))
* **process:** stabilize and speed up the test suite ([a3b7de9](https://github.com/morluto/rea/commit/a3b7de9fa5e89808a3c01a5623779709edb7c691))
* **reference:** preserve distinct parse failures ([e02cb2f](https://github.com/morluto/rea/commit/e02cb2f877e8fd9874245ee6e15f68666afaeb46))
* **reference:** preserve distinct parse failures ([543510f](https://github.com/morluto/rea/commit/543510f62fd257b42e6a7dfc876112dda0e0ea01))
* rollup batch of fixes ([b348b2c](https://github.com/morluto/rea/commit/b348b2c98772b3d38b33e6aa4d14ae7dce78a4b9))
* **runtime:** apply permission reloads atomically ([49e843e](https://github.com/morluto/rea/commit/49e843e8ff2eb87bf1c6174823191cc97ad1ced8))
* **runtime:** apply permission reloads atomically ([3ae7109](https://github.com/morluto/rea/commit/3ae7109faa29175e84ef695b296ad4db14097a37))
* **runtime:** serialize permission reloads ([7e53dd6](https://github.com/morluto/rea/commit/7e53dd6ad321f9b75dbe458f9e116da7637d740c))
* **runtime:** unregister shutdown handlers ([71072d8](https://github.com/morluto/rea/commit/71072d86b161530d523a10e920e5d67ca220a7e9))
* **runtime:** unregister shutdown handlers ([f9e3c23](https://github.com/morluto/rea/commit/f9e3c23987bdf37be07d6c4602666c6ac90ae0ed))
* **session:** isolate availability observers ([43766fd](https://github.com/morluto/rea/commit/43766fda699f5498909af21e386ae4817159e4cf))
* **session:** isolate availability observers ([e5a80d4](https://github.com/morluto/rea/commit/e5a80d4f06cd0d4bf64e6b94b50f7430829c336a))
* **session:** reopen replaced targets ([e98413c](https://github.com/morluto/rea/commit/e98413c3d5b0adae72ac9f3814f401ad9eec2bb6))
* **session:** reopen replaced targets ([5c55999](https://github.com/morluto/rea/commit/5c559998e14bcb9be1e589a1266e31296a8f2af8))
* **setup:** configure every detected client ([69744a4](https://github.com/morluto/rea/commit/69744a421a28bad525fe95697938b99d7ffcf5b6))
* **setup:** configure every detected client ([24f9a1f](https://github.com/morluto/rea/commit/24f9a1ff11e4d1a6361071739fa937d88159fb33))
* **setup:** omit aligned client configurations from plan ([a86da4f](https://github.com/morluto/rea/commit/a86da4ff3f9279e4ca3fc792e6f18542fee9e0ce))
* **setup:** omit aligned skill from plan ([d81687f](https://github.com/morluto/rea/commit/d81687f38393128b0a91ca83deb9b250190fb509))
* **setup:** omit aligned skill from plan ([2984fa7](https://github.com/morluto/rea/commit/2984fa74acfb6f7cbb504677a348e20bff85b806))
* **setup:** preserve client config symlinks ([85285f1](https://github.com/morluto/rea/commit/85285f1563d8d24bb934e1fe227cb91fe36c6dd4))
* **setup:** preserve client config symlinks ([df87544](https://github.com/morluto/rea/commit/df87544a5dcee13f15aa6e435c2b61fb3b220397))
* **test:** adapt mainReload shutdown seam to registerShutdown signature ([0a430c1](https://github.com/morluto/rea/commit/0a430c12c158cf7f1ef04cdf537d5277c08c6106))
* **tooling:** isolate concurrent repository checks ([fb17156](https://github.com/morluto/rea/commit/fb17156499c592b5e18ffae996c55c372e3727d0))
* **tooling:** isolate concurrent repository checks ([ab8c5c1](https://github.com/morluto/rea/commit/ab8c5c1e13041690e07896f2f2f0dfa2134ad97e))
* **upgrade:** prevent version downgrades ([a204840](https://github.com/morluto/rea/commit/a2048406302b808e4f897eabd6c00ce64c529c16))
* **upgrade:** prevent version downgrades ([1d1d234](https://github.com/morluto/rea/commit/1d1d234eedd3b73108cd2fb41878680ca107bb7c))
* **verify:** reconcile PR-212/215/228 package E2E expectations ([cfa110c](https://github.com/morluto/rea/commit/cfa110ccb4021d383cc8be1caa17fef923edc183))


### Performance Improvements

* **application:** scan version artifacts in parallel ([528c05e](https://github.com/morluto/rea/commit/528c05e2faa557e17b6b83ccd7e1b0e779ba892a))
* **application:** scan version artifacts in parallel ([c00739b](https://github.com/morluto/rea/commit/c00739bb1f1ae3cb6f00464e8fd9f5b5f7dc6b6e))


### Tests

* **application:** verify packaged MCP replay ([6601e0c](https://github.com/morluto/rea/commit/6601e0cb7e57fe94cf0ae65bf0d04de25a3a7b49))
* **browser:** harden Chrome startup on CI ([74c5121](https://github.com/morluto/rea/commit/74c512130c5bc25d6c119eda72a86e73fcc9f1ff))
* **browser:** route discovery sockets through proxy ([e363f0e](https://github.com/morluto/rea/commit/e363f0eab8325a9f83568295d4669d70e7d47a2d))
* **browser:** verify page-scoped Chrome transport ([c252536](https://github.com/morluto/rea/commit/c252536494c15f36e69978eaf068eae176e71688))
* **cli:** verify packaged policy revocation ([3d71737](https://github.com/morluto/rea/commit/3d71737dc9ba8b449c0d174da90c3f1df54789d2))
* **hopper:** cover verified Linux rejection ([db202c2](https://github.com/morluto/rea/commit/db202c2b6ac9ce771c401cc558c56ecf6d2e51ee))
* **hopper:** retry after cancelled startup ([6de726f](https://github.com/morluto/rea/commit/6de726ffddc54ea354e6970f022eaab2f0863586))
* **hopper:** verify alternate Linux launcher path ([d93257b](https://github.com/morluto/rea/commit/d93257b50fae81272cbd2da28ba24d03647c2c99))
* **package:** cover aligned setup plan ([a597639](https://github.com/morluto/rea/commit/a5976396eb424933232844e161cdab84b452b361))
* **package:** cover config symlink lifecycle ([d1ef7a5](https://github.com/morluto/rea/commit/d1ef7a54394ff2ed4316ba01cfe0aa4aac313aed))
* **package:** preserve unrelated symlink config ([c50e51e](https://github.com/morluto/rea/commit/c50e51eb6fe5686ad9d680abe0d96b3e4b58dc78))
* reduce test suite runtime ([2223da1](https://github.com/morluto/rea/commit/2223da19166a3ec485d98a0d005113a9d0358f37))
* **reference:** cover failure normalization ([3d5041f](https://github.com/morluto/rea/commit/3d5041fb2f8964c30f0273615b4f039620eef0bf))
* **runtime:** cover idempotent handler cleanup ([1bdb59e](https://github.com/morluto/rea/commit/1bdb59e201a26b53f5ed8b2eb870941ca4b788f7))
* serialize subprocess-heavy integrations ([f46fc7f](https://github.com/morluto/rea/commit/f46fc7f1f3a265123c69d007c64c928a8974d98f))
* **session:** reopen replaced target through MCP ([1c32880](https://github.com/morluto/rea/commit/1c32880e56450b610d766c5a6c1bee6873ee6323))
* **setup:** cover later clients after failure ([8f73112](https://github.com/morluto/rea/commit/8f7311285b2ba7a1ed427d61e437dd2665e20d12))

## [1.5.0](https://github.com/morluto/rea/compare/rea-agents-1.4.0...rea-agents-1.5.0) (2026-07-14)


### Features

* add passive website reverse engineering ([9986971](https://github.com/morluto/rea/commit/998697155dcc733be73e75bc77c069638942f111))
* add passive website reverse engineering ([2c1ceab](https://github.com/morluto/rea/commit/2c1ceabbf1f117daafe166e1134b47737b38e1f6))


### Bug Fixes

* **browser:** drop disallowed redirect evidence ([8481be9](https://github.com/morluto/rea/commit/8481be9c9709b13f572fefefcf8508d9e2605386))
* **browser:** scope CDP events and fail closed ([5279d77](https://github.com/morluto/rea/commit/5279d7755c74df579028ce51b4bc53b089bb2749))
* **browser:** scope workers and binary frame sizes ([dfc06cf](https://github.com/morluto/rea/commit/dfc06cf0ad4a39719ef74846cb83f05e7b6f6289))
* harden PTY events and configured roots ([ae8b1c5](https://github.com/morluto/rea/commit/ae8b1c5ca9c2d122d7fc30ebfa25e08d57ca7a51))
* harden PTY events and configured roots ([31b40f3](https://github.com/morluto/rea/commit/31b40f39e4c29a077deebefbe29e90c30e50cd0c))
* **permission:** defer cache write grants ([6a3fd5b](https://github.com/morluto/rea/commit/6a3fd5b4cec7569eebfe8a7ca6a7c0c1e3a7340d))
* **permission:** defer cache write grants ([f840e70](https://github.com/morluto/rea/commit/f840e70749ffadfe34cf8b7e464b54e8ffebd816))
* resolve triaged correctness issues ([2575b30](https://github.com/morluto/rea/commit/2575b30dfcb79c2e26ed16311f780a8723578c6a))
* resolve triaged correctness issues ([e8ed307](https://github.com/morluto/rea/commit/e8ed3073ac915e32b5ea630446ed6e14bc788119))
* resolve validation and artifact edge cases ([2468682](https://github.com/morluto/rea/commit/246868232e4196394fbc6e67cfae4d3ca214fe60))
* resolve validation and artifact edge cases ([ef7f2f9](https://github.com/morluto/rea/commit/ef7f2f93747f0a4d9f70c9fc2e252456d20843f3))


### Documentation

* add Hopper screenshot to README ([a699fdd](https://github.com/morluto/rea/commit/a699fdd6a5cc9c9812c7d78fd98b51469488866f))
* add Hopper screenshot to README ([08981a3](https://github.com/morluto/rea/commit/08981a31b5e9b76e15914c0570244158d491e047))


### Tests

* **cli:** allow cold-start integration timing ([7d5621d](https://github.com/morluto/rea/commit/7d5621dfbc4333f99846cbe52227d3b4f53ee0cd))

## [1.4.0](https://github.com/morluto/rea/compare/rea-agents-1.3.0...rea-agents-1.4.0) (2026-07-14)


### Features

* **core:** add typed policy and integrity contracts ([190efca](https://github.com/morluto/rea/commit/190efcaf1728743a02fb65a35319abdc14ea2227))
* **identity:** derive MCP surface metadata ([2722722](https://github.com/morluto/rea/commit/2722722425cb7e7f5954de95ea4641ba2f1ae03b))
* **mcp:** expose progress resources and availability ([da59299](https://github.com/morluto/rea/commit/da59299a8a83241e6912a062cf8d5744993cad9e))
* **mcp:** land policy, resources, and typed contracts ([8f79ee7](https://github.com/morluto/rea/commit/8f79ee771e362f69001a483dcbdb59f4c7b89af0))


### Bug Fixes

* **ci:** keep generated error docs with their owner ([3e60e38](https://github.com/morluto/rea/commit/3e60e38a147eafa0445e4f9935ede279b4aab688))
* **ci:** preserve stacked integration changes ([cf8e5cf](https://github.com/morluto/rea/commit/cf8e5cf5e61fe00731768107790e715958a96fc8))
* **cli:** return nonzero status for operation failures ([#121](https://github.com/morluto/rea/issues/121)) ([00c187e](https://github.com/morluto/rea/commit/00c187e32b3d2add37245a48f21185c2bd4fc22a))
* **cli:** return nonzero status for operation failures ([#122](https://github.com/morluto/rea/issues/122)) ([964620a](https://github.com/morluto/rea/commit/964620a0a108c3c671d982da37b5d4c05c4ef035))
* **hopper:** complete owned Linux shutdown ([#116](https://github.com/morluto/rea/issues/116)) ([fb51874](https://github.com/morluto/rea/commit/fb51874bb9ee1d5144c897e0de4c7e083ba4d390))
* **mcp:** preserve migrated revisions and valid links ([4149472](https://github.com/morluto/rea/commit/414947243963fed5f769a124758424dda371dcd7))
* preserve actionable artifact diagnostics ([#119](https://github.com/morluto/rea/issues/119)) ([7385220](https://github.com/morluto/rea/commit/73852202d42743fe5589fd9477f0d0991d87c060))
* **workspace:** migrate legacy integrity identities ([d092d4c](https://github.com/morluto/rea/commit/d092d4c97a51882f7cdbc0e3dd167cea309b8adf))


### Tests

* **identity:** defer live MCP integration proof ([74db3fc](https://github.com/morluto/rea/commit/74db3fcd4259f3c09fb29cc7762952320b99ae71))

## [1.3.0](https://github.com/morluto/rea/compare/rea-agents-1.2.0...rea-agents-1.3.0) (2026-07-13)


### Features

* add guided MCP workflow prompts ([08d5b91](https://github.com/morluto/rea/commit/08d5b913b00a382af6e9e8c847459608e2f2384e))
* add guided MCP workflow prompts ([24c3adb](https://github.com/morluto/rea/commit/24c3adb553407fb9ac696e8e7c8d6eea643d14d6))
* add persistent cross-version investigation workspaces ([c52eb46](https://github.com/morluto/rea/commit/c52eb4600a275fe080d8ba1f27fd6cef95f85850))
* add persistent cross-version investigation workspaces ([41366ed](https://github.com/morluto/rea/commit/41366edd566ba17cce81cd0cc3b503065775febc))
* **analysis:** add provider-neutral persistent snapshots ([c439b9e](https://github.com/morluto/rea/commit/c439b9e7787f3947eced0126a9c7b4d091584363))
* **analysis:** persist snapshots and close Hopper reliably ([c6407ef](https://github.com/morluto/rea/commit/c6407ef3d66d78e7635ec1b082144cd38068f93a))
* **errors:** add caller-safe typed error projections ([3be439c](https://github.com/morluto/rea/commit/3be439cbf3db2c53c766bf93a4e247fdfb8242ae))
* **mcp:** return structured typed tool results ([eb38e4c](https://github.com/morluto/rea/commit/eb38e4c4024a7d66001b3e69f8309c85492f05c0))


### Bug Fixes

* **bridge:** bound regex search work ([733a382](https://github.com/morluto/rea/commit/733a382b3020c4953747d7c6e2caf73883a6274c))
* **bridge:** bound regex search work ([65682ee](https://github.com/morluto/rea/commit/65682ee65c9f899875be5a785c0ec688bc4eda14))
* **ci:** remove unused setup type export ([c5728af](https://github.com/morluto/rea/commit/c5728af0b4574631d056f7ed1eb7785e80d80111))
* **cli:** render actionable analysis errors ([af8c4ef](https://github.com/morluto/rea/commit/af8c4efb4a415e4bdeae0151a8d29cd71af61916))
* **copy:** use agent terminology ([12060f6](https://github.com/morluto/rea/commit/12060f6d8dd3ed61fbd1d07fa604652c6b0a93e2))
* **errors:** improve recovery guidance ([77454dc](https://github.com/morluto/rea/commit/77454dc8f412e8431bbceff1a4c90ee8f636c9c7))
* **errors:** return actionable caller-safe failures ([fb0da03](https://github.com/morluto/rea/commit/fb0da031cf6305f5aaec5e9ec8178f08fd664479))
* **hopper:** cancel analysis and close documents reliably ([179870e](https://github.com/morluto/rea/commit/179870e8256419402464f02c918146865c6fbb93))
* **hopper:** return addresses for procedure relationships ([2c707ab](https://github.com/morluto/rea/commit/2c707abb66433f9065733398a0e5ea9af04cfb96))
* **linux:** start Hopper demo sessions headlessly ([32c5080](https://github.com/morluto/rea/commit/32c5080a26cae603f02dce9dc5777e98d1e5fc75))
* **linux:** start Hopper demo sessions headlessly ([75818d1](https://github.com/morluto/rea/commit/75818d119e3eb3b8df5acdbd554a2b86b82af23a))
* **security:** restrict investigation artifact inputs ([a2076b4](https://github.com/morluto/rea/commit/a2076b47a6b43d9c80396ee4a5954af590d65088))


### Tests

* **linux:** verify setup through CLI and MCP ([67504d2](https://github.com/morluto/rea/commit/67504d2d51151fd9eed76b12c9bae67c70817432))
* **package:** preserve unsupported host verification ([977119f](https://github.com/morluto/rea/commit/977119f91b4af39ea208a5e63d9445bf366b2eeb))
* strengthen MCP prompt acceptance coverage ([05fb9b1](https://github.com/morluto/rea/commit/05fb9b17c91b2ed7bfb58c3399499e0fb9e3f73e))

## [1.2.0](https://github.com/morluto/rea/compare/rea-agents-1.1.0...rea-agents-1.2.0) (2026-07-13)


### Features

* **artifacts:** add approved native DMG traversal ([24d000a](https://github.com/morluto/rea/commit/24d000a76e3fb98c69d47ab26ac1322a4c87f901))
* **process:** add deterministic capture v3 ([d0e21f9](https://github.com/morluto/rea/commit/d0e21f923158b7a3de73d06edf57462869022556))
* **process:** add deterministic capture v3 ([5a361a6](https://github.com/morluto/rea/commit/5a361a67258e1f89507497eafd5fc487e54d5820))
* **process:** introduce evidence-safe capture v4 ([ee4d284](https://github.com/morluto/rea/commit/ee4d284597a32b4acc4279b74083d9bf4e32d08b))


### Bug Fixes

* **artifacts:** diagnose unpacked ASAR integrity failures ([a504342](https://github.com/morluto/rea/commit/a504342d2b7e5ed87620d449f78102282054e063))
* **ci:** remove redundant process exports ([19bb231](https://github.com/morluto/rea/commit/19bb2317d1bd6773e5fa3f61e32cbf3d6d257830))
* **process:** harden capture validation and cleanup ([ac78de0](https://github.com/morluto/rea/commit/ac78de0a74b09a01efd91d9f88a16fde4f0ed9d9))


### Code Refactoring

* **artifacts:** simplify inventory traversal ([c8d762e](https://github.com/morluto/rea/commit/c8d762e6ffe0a2e23fb539590d7b1850ef1ce2a7))
* **setup:** split setup and CLI registration ([07e1b5a](https://github.com/morluto/rea/commit/07e1b5ac5f6a1724b1064c47ea05f04ccffcb4f3))


### Documentation

* document capture v4 and native mounts ([aca518b](https://github.com/morluto/rea/commit/aca518bb885825b912567eba95eb64a776a5624c))
* document process capture v3 ([50f4a29](https://github.com/morluto/rea/commit/50f4a298f44bf56dc78d5717cb23d69db5df4265))
* **process:** preserve capture invariants ([841990b](https://github.com/morluto/rea/commit/841990bde158a996be65feabcef4aa5e18fc3a4b))
* **skill:** document capture v4 and DMG mounts ([f0a9a3c](https://github.com/morluto/rea/commit/f0a9a3cd258d60046dcd74feea243956489c60dc))


### Tests

* **process:** use deterministic hang fixture ([ba15d16](https://github.com/morluto/rea/commit/ba15d16c5869ef29e85a0e9bacff3ac07edda3a2))

## [1.1.0](https://github.com/morluto/rea/compare/rea-agents-1.0.0...rea-agents-1.1.0) (2026-07-13)


### Features

* **setup:** make installation explicit and safe ([29d92ca](https://github.com/morluto/rea/commit/29d92cac5ab23a4e6a5286b0871224abbe705642))
* **setup:** make installation explicit and safe ([3793889](https://github.com/morluto/rea/commit/3793889ce8662ca8e1e92af1bb5c6ee854848467))


### Bug Fixes

* preserve requested evidence paths on macOS ([0c0e2b8](https://github.com/morluto/rea/commit/0c0e2b8a1efb3f56672b9c95fda5c5ab5746284b))
* preserve requested evidence paths on macOS ([3d0ad79](https://github.com/morluto/rea/commit/3d0ad799c4deb1d3627d8721c31bc76be3f3abd2))


### Documentation

* **api:** regenerate TypeDoc reference ([0a66cae](https://github.com/morluto/rea/commit/0a66cae16ef8e2a243bbed502bbb7cdbd12a965f))
* define REA contributor priorities ([5df4ef6](https://github.com/morluto/rea/commit/5df4ef67a4676f46900aa6022c1af2224efa8761))
* explain the installation workflow ([1c83263](https://github.com/morluto/rea/commit/1c83263bbb79aa050d1e560d17da66557afdbad2))

## [1.0.0](https://github.com/morluto/rea/compare/rea-agents-0.5.0...rea-agents-1.0.0) (2026-07-13)


### ⚠ BREAKING CHANGES

* **contracts:** batch_decompile, get_call_graph, and find_xrefs_to_name now return structured discriminated output shapes.

### Features

* **cli:** add self-upgrade command ([c004220](https://github.com/morluto/rea/commit/c004220a2699ac60a67a9c7edf1f96cad8a31d3e))
* **cli:** add self-upgrade command ([0d77a9f](https://github.com/morluto/rea/commit/0d77a9f1350056a7d2c43771d579e0461029f5b5))


### Bug Fixes

* **contracts:** keep error schema internal ([ac8cc66](https://github.com/morluto/rea/commit/ac8cc668fb6b9305d2dc9014f7a6006d96b18ba6))
* **contracts:** return structured workflow failures ([4c54ff6](https://github.com/morluto/rea/commit/4c54ff6bcaac02f39c6620a54ac29690a121f33d))
* **native:** classify pre-aborted analysis first ([dfd598f](https://github.com/morluto/rea/commit/dfd598f76505af978f2d11afffb5e1f362d3a769))


### Documentation

* list upgrade in CLI reference ([8a24088](https://github.com/morluto/rea/commit/8a24088c2bffd34050ea6f6f0e103f64a3f67a64))

## [0.5.0](https://github.com/morluto/rea/compare/rea-agents-0.4.0...rea-agents-0.5.0) (2026-07-13)


### Features

* **analysis:** harden agent workflows and evidence boundaries ([883db91](https://github.com/morluto/rea/commit/883db912da6e38e1078286997cc9048471e03896))
* **cli:** align terminal workflows with MCP ([b1912b1](https://github.com/morluto/rea/commit/b1912b18e1723c594a030b16acf01341f083455b))


### Bug Fixes

* **analysis:** accept valid final dossier pages ([7c36f36](https://github.com/morluto/rea/commit/7c36f3631862e67a0751967c84abc4f423f5475c))
* **bridge:** harden bounded Hopper boundaries ([f8e8ea3](https://github.com/morluto/rea/commit/f8e8ea35ff08ce5071acbccab188df808708b71c))
* **cli:** preserve function provider provenance ([c630f41](https://github.com/morluto/rea/commit/c630f410b6a81864bf90211a088c715bfe234722))
* **lifecycle:** validate owned Hopper process identity ([898d6b0](https://github.com/morluto/rea/commit/898d6b0192126030cedd7e5c2cb76f40568cda05))
* **process:** default capture networking to loopback ([bce3398](https://github.com/morluto/rea/commit/bce3398dbe3a3b20952f37573a656aa77b168977))
* **process:** keep network approval fail-closed ([9526389](https://github.com/morluto/rea/commit/9526389f815f0937fc01198ff3a8a850c6c1c81a))


### Code Refactoring

* **cli:** share direct analysis tool types ([329fdf6](https://github.com/morluto/rea/commit/329fdf6fe8f3a2bf9679b13a8ce5cb16cf946129))


### Documentation

* correct pull request tool inventory ([d806480](https://github.com/morluto/rea/commit/d806480e41bcb623448a258ddffeb75082fe1e1f))
* document CLI safety and provider evaluation ([efc9bd2](https://github.com/morluto/rea/commit/efc9bd270f58a5aaba15edb07cee135d2c54db83))


### Tests

* **docs:** keep localized claims and tool counts aligned ([a7b84a9](https://github.com/morluto/rea/commit/a7b84a9b4b7ea4336c0f327e13b2948a8d94fba9))
* **verification:** strengthen conformance and real-Hopper checks ([0d36976](https://github.com/morluto/rea/commit/0d369762770d2d92dd72c7dcb2f2f90a64b206ff))

## [0.4.0](https://github.com/morluto/rea/compare/rea-agents-0.3.0...rea-agents-0.4.0) (2026-07-12)


### Features

* add cross-platform installation lifecycle ([cc6a955](https://github.com/morluto/rea/commit/cc6a9557e1fdd8c057902e9c0fcfbba2561cbcd7))
* add cross-platform installation lifecycle ([e651cb6](https://github.com/morluto/rea/commit/e651cb65db87b6d9df9fb13b66a6e5e76f0965e0))


### Documentation

* document installation and Linux support ([034563a](https://github.com/morluto/rea/commit/034563a4c015c69e878054d4fd06e0e9fa630e24))
* simplify REA onboarding ([e1dfe86](https://github.com/morluto/rea/commit/e1dfe8613e5a986d5ee64764851f0abcc901398b))
* simplify REA onboarding ([d85b661](https://github.com/morluto/rea/commit/d85b661be80bd19d477c46ebe0501839c7b63ee7))


### Tests

* add package installation end-to-end coverage ([993356b](https://github.com/morluto/rea/commit/993356b85adc72036ba44cd87b9335e2ec172a32))
* stabilize artifact pagination coverage ([f56bdde](https://github.com/morluto/rea/commit/f56bdde27679e1f05b34d2cf5efbc6e49bd4c2ca))


### Continuous Integration

* enforce conventional pull request titles ([07a0b98](https://github.com/morluto/rea/commit/07a0b984f2bdbc4fe1ce18d5db13500aa8f3992f))
* enforce conventional pull request titles ([3a21f16](https://github.com/morluto/rea/commit/3a21f16c1832430765083636511a8c12dbccf2dd))
* verify installed package with Linux Hopper ([4f97f69](https://github.com/morluto/rea/commit/4f97f699e4d5471557d1ce0ff91e144065d06a61))

## [0.3.0](https://github.com/morluto/rea/compare/rea-0.2.1...rea-agents-0.3.0) (2026-07-12)


### Features

* add evidence-backed process investigations ([cc8681a](https://github.com/morluto/rea/commit/cc8681a856dacb296f835112d0a27133d4c05ad1))
* **cli:** add guided local onboarding ([8ca3db8](https://github.com/morluto/rea/commit/8ca3db829f90f99dcaa57bbfc44fb3fe6a6b60c0))
* evolve REA analysis platform ([4f18e26](https://github.com/morluto/rea/commit/4f18e26ee58f616de788e07639f5b2f91d37ef11))
* **identity:** rename package and CLI to REA ([3d70812](https://github.com/morluto/rea/commit/3d70812c373ca7ef9a41146555605455515998dd))
* **mcp:** add typed bounded analysis tools ([893d2e2](https://github.com/morluto/rea/commit/893d2e2d0550271297c452b418f80bdf8ae21514))
* **session:** add dynamic binary lifecycle ([f32e718](https://github.com/morluto/rea/commit/f32e718cc741bba4deb0162c1a9b93f127e7741a))


### Bug Fixes

* **boundaries:** reject unsafe local inputs ([15e8cf3](https://github.com/morluto/rea/commit/15e8cf3234bd3b5ee929db84c5c71e9a18441eb6))
* **doctor:** require an executable Hopper launcher ([aee9cb8](https://github.com/morluto/rea/commit/aee9cb8e4e919d28ae851987f6555cfceee46977))
* **hopper:** launch analysis without stealing focus ([ff321dc](https://github.com/morluto/rea/commit/ff321dc574cd510e036fe5910fba79058e5c015b))
* **hopper:** make loader selection non-interactive ([2b7ef86](https://github.com/morluto/rea/commit/2b7ef8610df3cbee5fe0a4600dce5381cce77793))
* keep execution options internal ([167a824](https://github.com/morluto/rea/commit/167a824f9131a60d07fca3e99301eecc98d5d5e9))
* **setup:** persist detected Hopper launcher ([b2866e4](https://github.com/morluto/rea/commit/b2866e4706f939ffebf65645f5e3feaf4b4095fd))
* **setup:** preserve consent and startup target kind ([a67054f](https://github.com/morluto/rea/commit/a67054f81500033c0a5b8d87f7f009ed2adda6e3))
* **setup:** preserve invalid MCP configuration ([88f5edc](https://github.com/morluto/rea/commit/88f5edc2365da92673c184ad0d2a9b218ba22f91))
* **targets:** cancel startup and probe PE offsets ([66b8d6e](https://github.com/morluto/rea/commit/66b8d6ea90dabc01162c7d42e37056ea3501939e))
* **verify:** tolerate exited Hopper helpers ([b167bd7](https://github.com/morluto/rea/commit/b167bd7e13ad2e4889f721235fd6b6e3d8e3b08c))


### Code Refactoring

* **cli:** share runtime between CLI and MCP ([97541d8](https://github.com/morluto/rea/commit/97541d8dad96e640ffd9ce5f0587dee0b5fbf6c1))


### Documentation

* document frictionless binary workflow ([ee6d539](https://github.com/morluto/rea/commit/ee6d539a407493617c1a58816e0329d600495217))
* document the 43-tool workflow ([1f235cb](https://github.com/morluto/rea/commit/1f235cb52f61c08b65ecb674cac649c34005bc66))
* record runtime and release constraints ([62ede51](https://github.com/morluto/rea/commit/62ede515b7c7e092714fa936575fd54d282deb93))
* redesign and localize README ([051b6db](https://github.com/morluto/rea/commit/051b6db65687fd14826b6462cd623feb2504f123))
* redesign and localize README ([910eda6](https://github.com/morluto/rea/commit/910eda6f323ba1151b0771fe5de6c60a91e3d46d))


### Tests

* add source-built Hopper conformance fixtures ([d648bcd](https://github.com/morluto/rea/commit/d648bcd2e41ec0b45bc02a69dee0d7206fc64f8f))

## [0.2.1](https://github.com/morluto/rea/compare/rea-0.2.0...rea-0.2.1) (2026-07-12)


### Documentation

* redesign and localize README ([051b6db](https://github.com/morluto/rea/commit/051b6db65687fd14826b6462cd623feb2504f123))
* redesign and localize README ([910eda6](https://github.com/morluto/rea/commit/910eda6f323ba1151b0771fe5de6c60a91e3d46d))

## [0.2.0](https://github.com/morluto/rea/releases/tag/rea-0.2.0) (2026-07-12)


### Features

* **cli:** add guided local onboarding ([8ca3db8](https://github.com/morluto/rea/commit/8ca3db829f90f99dcaa57bbfc44fb3fe6a6b60c0))
* **identity:** rename package and CLI to REA ([3d70812](https://github.com/morluto/rea/commit/3d70812c373ca7ef9a41146555605455515998dd))
* **session:** add dynamic binary lifecycle ([f32e718](https://github.com/morluto/rea/commit/f32e718cc741bba4deb0162c1a9b93f127e7741a))


### Bug Fixes

* **boundaries:** reject unsafe local inputs ([15e8cf3](https://github.com/morluto/rea/commit/15e8cf3234bd3b5ee929db84c5c71e9a18441eb6))
* **doctor:** require an executable Hopper launcher ([aee9cb8](https://github.com/morluto/rea/commit/aee9cb8e4e919d28ae851987f6555cfceee46977))
* **hopper:** launch analysis without stealing focus ([ff321dc](https://github.com/morluto/rea/commit/ff321dc574cd510e036fe5910fba79058e5c015b))
* **hopper:** make loader selection non-interactive ([2b7ef86](https://github.com/morluto/rea/commit/2b7ef8610df3cbee5fe0a4600dce5381cce77793))
* **setup:** persist detected Hopper launcher ([b2866e4](https://github.com/morluto/rea/commit/b2866e4706f939ffebf65645f5e3feaf4b4095fd))
* **setup:** preserve consent and startup target kind ([a67054f](https://github.com/morluto/rea/commit/a67054f81500033c0a5b8d87f7f009ed2adda6e3))
* **setup:** preserve invalid MCP configuration ([88f5edc](https://github.com/morluto/rea/commit/88f5edc2365da92673c184ad0d2a9b218ba22f91))
* **targets:** cancel startup and probe PE offsets ([66b8d6e](https://github.com/morluto/rea/commit/66b8d6ea90dabc01162c7d42e37056ea3501939e))
* **verify:** tolerate exited Hopper helpers ([b167bd7](https://github.com/morluto/rea/commit/b167bd7e13ad2e4889f721235fd6b6e3d8e3b08c))


### Code Refactoring

* **cli:** share runtime between CLI and MCP ([97541d8](https://github.com/morluto/rea/commit/97541d8dad96e640ffd9ce5f0587dee0b5fbf6c1))


### Documentation

* document frictionless binary workflow ([ee6d539](https://github.com/morluto/rea/commit/ee6d539a407493617c1a58816e0329d600495217))
* record runtime and release constraints ([62ede51](https://github.com/morluto/rea/commit/62ede515b7c7e092714fa936575fd54d282deb93))
