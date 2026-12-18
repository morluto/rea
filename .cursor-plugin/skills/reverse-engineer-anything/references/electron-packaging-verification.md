# Electron packaging, re-sign and runtime-verification lessons (from Natively 3.3.1)

Use this alongside [javascript-applications.md](javascript-applications.md) and
[electron-observation.md](electron-observation.md) when a shipped Electron app is
patched, repacked, re-signed or live-probed.

These are field lessons, each tied to an observed failure; verify them again on the
target instead of assuming the same numbers or offsets.

## 1. ASAR internals that bite

- Natively's asar layout (verified): 16-byte prefix, where u32 at 0 = 4, at 4 = P,
  at 8 = S1, at 12 = L; JSON header at offset 16 with length L; one pad byte; file
  data starts at `16 + L + 1`. `S1 = 4 + L + 1`, `P = S1 + 4`.
- **`ElectronAsarIntegrity` in `Info.plist` is SHA-256 of the raw JSON header only**,
  not of the whole asar, not JSON+pad, not the pickle prefix. Natively's value matched
  `sha256(header_json)` exactly (3,033,011-byte JSON header). The asar header in
  `CodeResources`/codesign is a separate thing.
- Every repack changes offsets/sizes in the JSON header -> the header hash changes ->
  refresh `Info.plist` -> re-sign. Do not leave either step manual.
- Packed entries carry whole-file `integrity.hash` plus 4 MiB block hashes
  (`integrity.blocks`). Recompute both for every changed file; compare hashes of
  unchanged files and keep the original entry only when they match.
- **Unpacked entries are not covered by asar integrity.** The vendor baseline itself
  can disagree with the unpacked bytes: in Natively, 54 unpacked entries had header
  `size` / `integrity.hash` that did not match the actual
  `app.asar.unpacked/**` file (e.g. header 280,256 B vs file 296,896 B). Verify
  unpacked files by content hash against the extracted tree, and skip asar integrity
  for them; do not "repair" the header or you change the baseline.
- Pack from an immutable baseline header (not by walking the tree): this preserves
  entry order, `unpacked` entries and block size. But a tree file added after the
  baseline is silently omitted - diff the tree path set against the header path set
  and fail on additions/deletions.
- Write to a temp file, verify the read-back (file count, per-file hashes, header
  hash), then rename. Never open the live `app.asar` and truncate it.

## 2. Do not replace app.asar under a running app

Observed twice, exactly correlated: app.asar mtime 09:41:02 -> run27 log
`FATAL:electron/shell/browser/net/asar/asar_file_validator.cc:129 Failed to validate
block while ending ASAR file stream: 0` at 09:41:07; app-new mtime 09:44:26 ->
run28 log same FATAL at 09:44:33. The browser process survived, all renderer
children died (render-process-gone, exitCode 9), and this looks exactly like a
corrupt repack (it was not: all 9,152 packed files + block hashes were valid).

Sequence for a safe install:

1. Stop the app; wait until the **main** PID is gone (helpers exit with it).
   Process name may be the bare `Natively` or the bundle path - match both.
2. Copy to `app.asar.next`, rename atomically over `app.asar`.
3. Refresh the plist header hash; re-sign; verify; relaunch.

## 3. macOS re-sign and the safeStorage keychain trap

- Ad-hoc signing (`codesign --force --deep --sign -`) changes the CDHash on every
  rebuild. Electron `safeStorage` (Chromium OSCrypt) uses a Keychain item
  (`natively Safe Storage`, account `natively Key`). After the signature changes,
  the app can block at `credentials_init_start` on a SecurityAgent prompt
  ("... wants to use your confidential information stored in ...").
  Symptom: run log stops ~11 lines, main PID at 0% CPU, CDP `/json` empty or hangs;
  `sample <pid>` shows `SecItemCopyMatching` -> `SecurityServer`.
- **Do not delete the Keychain item as a fix.** That rotates the safeStorage key and
  makes the existing `credentials.enc` undecryptable. Natively then lost its custom
  local-LLM provider (run24 had `Switched to Custom Provider: Splash`; from run25 the
  app only had `gemini-3.1-flash-lite`). Deleting the item also left the credentials
  manager in "saves are DISABLED" degraded mode.
- Natively's own degraded-credential flow: three failed decrypts over separate cold
  starts set `reentryRequired`, after which a user-initiated save is allowed and
  clears the state ("Re-entered credentials persisted — degraded state cleared").
  In practice: if a rebuild broke credentials, do another clean relaunch (do not
  rebuild again) until the log says 3/3, then re-save the provider through the app's
  own IPC; the provider is re-added and persisted for that session.
- Prefer a **stable signing identity** (self-signed certificate) so the designated
  requirement and Keychain ACL survive rebuilds; otherwise the prompt returns each
  time and startup can silently hang. An OS permission/SecurityAgent prompt belongs
  to the user: an agent must not answer it (stop and ask).
- **A self-signed cert alone did not stop the prompt in this case.** Without an Apple
  team id the keychain `partition_id` stays cdhash-based (`security dump-keychain` showed
  old `cdhash:` entries), so the first rebuild under a new self-signed identity still blocked
  on SecurityAgent even though the ACL requirement was certificate-based and matched
  (`codesign -d -r- APP` → `certificate leaf = H"…"`, no cdhash). What finally made
  rebuilds prompt-free: keep the stable cert, and force the app's own app-managed encrypted
  credential fallback (`safeStorage.isEncryptionAvailable() => false` →
  `credentials.fallback.enc` with a machine-bound salt). Log:
  `[CredentialsManager] Loaded credentials from app-managed fallback`.
- **Switching identity can leave `cstemp` in CodeResources.** `codesign --force --deep` then
  fails verify with "a sealed resource is missing or invalid … Electron Framework.cstemp".
  Repair: remove `…/Electron Framework.framework/Versions/Current/_CodeSignature`, re-sign the
  framework, re-sign the app, then `codesign --verify --deep --strict` again. Automate the repair
  in the build script instead of re-signing by hand.
- Capture the recovery recipe for any lost provider *before* you rebuild: here it was
  a custom curl-template provider `id=splash`, base `http://127.0.0.1:8001/v1`,
  model `huihui-qwen4-35b-a3b-abliterated`, `responsePath=choices.0.message.content`.

## 4. Multi-window IPC guards: the probe may be in the wrong window

- Electron `ipcMain.handle` is process-global, but handlers are often wrapped per
  sender. Natively: `guard((fallback, fn) => async (event, ...args) =>
  fromLauncher(event) ? fn(...) : fallback)` (main.js:208654).
- Probing the API from `?window=overlay` returned `NO_STATUS
  {available:false,connected:false,briefsEnabled:false}` and
  `{ok:false,kind:'forbidden'}` **by design** - it was not a Pro-gate failure and
  cost this RE effort many hours. The same call from `?window=launcher` returned
  `{available:true,connected:true,account:...}`.
- Before concluding a feature is blocked by entitlement logic, read the wrapper. Look
  for `event.sender`, `fromLauncher`, `webContents`, `getLauncherWindow`.
  List CDP targets and pick the window whose UI actually calls that API.
- Keep a launcher-specific probe (e.g. `probe-cdp-launcher.mjs`) next to the generic
  one; a comment in the generic probe should say the overlay result is expected.

## 5. Duplicated inlined bundles: patch the copy that runs

- electron-vite / bundler output may inline the same module (e.g. `registerGmailIpc`)
  into many files: Natively had **54** copies across `dist-electron/electron` and
  `dist-electron/premium` (the latter was easy to miss if you scan only
  `dist-electron/electron`).
- Only the entry in `package.json main` runs; main.js had **no relative requires**
  and contained its own inlined copy. Runtime proof: exactly one `[HyperboxBridge]
  active` line per run, not 53.
- So "last registration wins" is the wrong theory when only one registration runs.
  Confirm which copy is live (log lines, `lsof -p <mainpid>`, absence of requires)
  before patching helpers. Patching every copy is harmless but dead weight; if you
  do scan for copies, scan the whole `dist-electron` root.
- Keep one template. Editing a copy in the tree without updating the patch script
  creates drift: Natively's gmailIpc.js kept an older `better-sqlite3`-first variant
  with different mailto encoding after other copies were regenerated.

## 6. CDP probing recipe

- Launch with `--remote-debugging-port=9222` (must be an argument at launch).
  `curl http://127.0.0.1:9222/json` lists targets; URLs look like
  `file:///.../index.html?window=launcher`, `overlay`, `settings`, ...
- Attach a WebSocket to the exact target; `Runtime.enable`, capture
  `Runtime.executionContextCreated` where `auxData.isDefault`, then
  `Runtime.evaluate` with `awaitPromise:true, returnByValue:true` and `contextId`.
- If `/json` is empty, targets are `about:blank`, or a probe times out, suspect a
  blocked startup (keychain prompt, single-instance lock) before suspecting code.
  `page.reload` can recover about:blank only when the network service is alive.
- Read-only status probes first; side-effectful calls (send/draft/create) need
  explicit intent and then independent verification of the downstream effect.

## 7. "Done" evidence checklist for a patched Electron app

1. installed `app.asar` == packed `app-new.asar` (sha256).
2. `Info.plist` header hash == sha256(raw JSON header) of the installed asar.
3. `codesign --verify --deep --strict` passes; version right; not accidentally a
   second bundle/install.
4. tree <-> asar content check: file sets equal, every packed file sha256, every
   packed integrity hash/block matches; unpacked by content.
5. Exact marker counts (not >=): premium copies, ad/telemetry patches, updater,
   gate, bridge and drafter markers; no leftover debug/trace lines.
6. `node --check` every patched JS file (all copies).
7. Right-window runtime proof: status is connected, a write action creates the real
   effect (verify in the downstream store, e.g. Hyperbox `list_drafts`), and the UI
   does not claim "sent" when it only opened a compose window.
8. Rebuild tooling: one command that stops the app, patches in a fixed order (patch
   scripts that silently exit 0 on missing anchors are a trap), packs, refreshes
   plist, signs, relaunches, verifies. Record the manifest (hashes, counts).
