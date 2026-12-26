<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything ലോഗോ" width="200">

# REA: Reverse Engineer Anything

**നിങ്ങൾക്ക് ഇഷ്ടപ്പെട്ട ഒരു feature കണ്ടോ? അത് എങ്ങനെ പ്രവർത്തിക്കുന്നു എന്ന് binary തലം വരെ മനസ്സിലാക്കൂ.**

ഒരു app, game അല്ലെങ്കിൽ website-നെക്കുറിച്ച് നിങ്ങളുടെ coding agent-നോട് ചോദിക്കൂ. REA അതിന് ഉള്ളിലേക്ക് നോക്കാനും,<br />
ഒരു feature എങ്ങനെ പ്രവർത്തിക്കുന്നു എന്ന് വിശദീകരിക്കാനും, തെളിവുകൾ കാണിക്കാനും, നിങ്ങളുടെ project-നായി അതിന്റെ ഒരു പതിപ്പ് നിർമ്മിക്കാനും സഹായിക്കുന്നു.

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![പ്രതിമാസ npm ഡൗൺലോഡുകൾ](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT ലൈസൻസ്](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · **മലയാളം** · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ml/get-started/"><img alt="തുടങ്ങാം" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord-ൽ ഞങ്ങളോടൊപ്പം ചേരൂ" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X-ൽ REA-യെ ഫോളോ ചെയ്യുക" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="/usr/bin/true എന്താണ് ചെയ്യുന്നതെന്ന് നിങ്ങളുടെ coding agent REA-യോട് ചോദിക്കുന്നു. REA അത് Hopper-ൽ തുറന്ന് 0x100000368-ലെ entry point കണ്ടെത്തുകയും mov w0, #0x0, ret എന്നീ രണ്ട് instructions കാണിക്കുകയും ചെയ്യുന്നു. Program വിജയം അറിയിച്ച് അവസാനിക്കുന്നു." width="1000" />

<sub>ഒരു agent-നായി REA ഒരു യഥാർത്ഥ program Hopper-ൽ തുറക്കുന്നു. ഉത്തരത്തോടൊപ്പം അതിന് പിന്നിലെ instructions-ഉം ലഭിക്കുന്നു.</sub>

</div>

## REA എന്താണ് ചെയ്യുന്നത്

നിങ്ങളുടെ സ്വന്തം product-ൽ ഉൾപ്പെടുത്താൻ ആഗ്രഹിക്കുന്ന ഒരു feature ഏതെങ്കിലും
app-ൽ കണ്ടോ? REA ഉപയോഗിച്ച് അത് പരിശോധിക്കാൻ നിങ്ങളുടെ agent-നോട് ആവശ്യപ്പെടുക.
Source code ഇല്ലാതെ തന്നെ അതിന് app പരിശോധിക്കാനും, feature എങ്ങനെ
പ്രവർത്തിക്കുന്നുവെന്ന് വിശദീകരിക്കാനും, തെളിവുകൾ കാണിക്കാനും, നിങ്ങളുടെ
project-നായി അതിന്റെ ഒരു പതിപ്പ് നിർമ്മിക്കാനും കഴിയും.

Native binaries, JavaScript, Electron apps, .NET assemblies, websites എന്നിവ
പരിശോധിക്കുന്നതിനുള്ള tools-ലേക്ക് REA നിങ്ങളുടെ agent-നെ ബന്ധിപ്പിക്കുന്നു. ഇതേ
tools നിങ്ങളുടെ terminal-ൽ നിന്നും ഉപയോഗിക്കാം. വിശകലനം നിങ്ങളുടെ computer-ൽ
തന്നെയാണ് നടക്കുന്നത്; ഓരോ നിഗമനത്തിനും പിന്നിലെ തെളിവുകളും പരിമിതികളും
ഫലങ്ങളിൽ ഉൾപ്പെടുന്നു.

## തുടങ്ങാം

**[rea.tools-ലെ setup guide പിന്തുടരുക](https://rea.tools/ml/get-started/)**.
നിങ്ങളുടെ computer-നും agent-നും വേണ്ട ഓരോ ഘട്ടവും അത് വിശദീകരിക്കുന്നു; നിങ്ങളുടെ
agent തന്നെ REA സജ്ജമാക്കാൻ paste ചെയ്യാവുന്ന ഒരു prompt-ഉം അത് നൽകുന്നു.

മുമ്പ് AI ഏജന്റ് ഉപയോഗിച്ചിട്ടില്ലേ? [തുടക്കക്കാർക്കുള്ള ഗൈഡിൽ](https://rea.tools/ml/guides/new-to-ai-agents/) നിന്ന് തുടങ്ങൂ. ഈ വാക്ക് പുതിയതാണോ? [എന്താണ് റിവേഴ്സ് എഞ്ചിനീയറിംഗ്](https://rea.tools/ml/guides/what-is-reverse-engineering/) എന്ന് വായിക്കൂ.

[Node.js](https://rea.tools/ml/get-started/#install-node) ഇൻസ്റ്റാൾ ചെയ്ത ശേഷം,
നിങ്ങൾ പരിശോധിക്കാൻ ഉദ്ദേശിക്കുന്ന project-ന് പുറത്തുള്ള വിശ്വസനീയമായ ഒരു folder-ൽ
നിന്ന് ഇത് പ്രവർത്തിപ്പിക്കുക:

```bash
npx rea-agents setup
```

നിങ്ങളുടെ agent തിരഞ്ഞെടുക്കുക, setup plan അംഗീകരിക്കുക, തുടർന്ന് agent വീണ്ടും
ആരംഭിക്കുക. Setup ആദ്യം നിങ്ങളുടെ നിലവിലുള്ള configuration-ന്റെ backup എടുക്കും.
നിങ്ങളുടെ പക്കൽ Hopper, Ghidra, IDA അല്ലെങ്കിൽ Kuna ഉണ്ടെങ്കിൽ native analysis-ന്
അത് ഉപയോഗിക്കാം; നിങ്ങളോട് ചോദിച്ച ശേഷം setup-ന് Hopper ഇൻസ്റ്റാൾ ചെയ്തുതരാനും
കഴിയും. തുടർന്ന് [നിങ്ങളുടെ ആദ്യ അന്വേഷണം](https://rea.tools/ml/first-investigation/)
പരീക്ഷിക്കൂ.

പിന്നീട് അപ്‌ഡേറ്റ് ചെയ്യാൻ `npx rea-agents@latest setup` വീണ്ടും പ്രവർത്തിപ്പിക്കുക,
അല്ലെങ്കിൽ REA അപ്‌ഡേറ്റ് ചെയ്യാൻ നിങ്ങളുടെ agent-നോട് ആവശ്യപ്പെടുക. ഈ repository,
[rea.tools](https://rea.tools/ml/) അല്ലെങ്കിൽ
[rea-agents npm package](https://www.npmjs.com/package/rea-agents) എന്നിവയിൽ
നിന്ന് മാത്രം REA നേടുക.

[പിന്തുണയ്ക്കുന്ന agents](../getting-started/installation.md#supported-agents)-ൽ
setup പ്രവർത്തിക്കും; local MCP servers പിന്തുണയ്ക്കുന്ന മറ്റ് agents-ന്
[manual registration](../getting-started/installation.md#mcp-registry) ഉപയോഗിക്കാം.
അപ്‌ഡേറ്റുകളും പ്രശ്നപരിഹാരവും
[installation guide](../getting-started/installation.md)-ൽ ഉണ്ട്.

## ഉദാഹരണങ്ങൾ

ഓരോ ഉദാഹരണവും ഒരു agent-നോടുള്ള ഒരൊറ്റ ചോദ്യത്തിൽ നിന്നാണ് തുടങ്ങുന്നത്. REA
നൽകിയ തെളിവുകളും ഫലം എങ്ങനെ പരിശോധിച്ചു എന്നതും കാണാൻ case study വായിക്കുക.

### ദിനോസർ game: അത് ഓടുന്ന വേഗത മാറ്റുക

<a href="https://rea.tools/ml/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Speed slider ഉള്ള, പുനർനിർമ്മിച്ച ദിനോസർ game ചാട്ടത്തിനിടയിൽ; അരികിൽ agent-ന്റെ ഉത്തരം: വേഗത 6-ൽ തുടങ്ങി 13-ൽ താഴെയായിരിക്കുന്നിടത്തോളം ഓരോ update-ലും 0.001 വീതം കൂടുന്നു." width="800" /></a>

Game-ന്റെ വേഗത കൂട്ടുന്ന നിയമം കണ്ടെത്തി, ഒരു speed slider-ഓടെ അത് വീണ്ടും
നിർമ്മിക്കുക. [പുനർനിർമ്മിച്ച game കളിക്കൂ](https://rea.tools/ml/examples/dino-lab/)

### Notion: page-ൽ നിന്ന് clipboard വരെ ഒരു copy പിന്തുടരുക

<a href="https://rea.tools/ml/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion-ന്റെ copy action-ന്റെ പാത: page-ൽ നിന്ന് preload-ഉം main process-ഉം വഴി Electron-ന്റെ clipboard വരെ, notion:clipboard:write channel ഉപയോഗിച്ച് ബന്ധിപ്പിച്ചിരിക്കുന്നു." width="800" /></a>

Notion-ന്റെ desktop app text-ഉം HTML-ഉം എങ്ങനെ copy ചെയ്യുന്നു എന്ന് ഓരോ ഘട്ടത്തിലെയും
code സഹിതം പടിപടിയായി പിന്തുടരുക.
[Case study വായിക്കുക](https://rea.tools/ml/showcase/notion/)

### Aegis: ഒരു Android app-ന്റെ login codes വീണ്ടും നിർമ്മിക്കുക

<a href="https://rea.tools/ml/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="ഒരു സമയത്തെ 30 സെക്കൻഡ് block-ഉം ആറക്ക code-ഉം ആക്കി മാറ്റുന്ന demo; അരികിൽ agent-ന്റെ ഉത്തരം: app block number-നെ account key-യുമായി ചേർക്കുന്നു." width="800" /></a>

Aegis authenticator അതിന്റെ ആറക്ക login codes എങ്ങനെ ഉണ്ടാക്കുന്നു എന്ന് കണ്ടെത്തി,
നിങ്ങൾക്ക് നീക്കാവുന്ന ഒരു ഘടികാരത്തോടെ ആ കണക്കുകൂട്ടൽ വീണ്ടും നിർമ്മിക്കുക.
[Case study വായിക്കുക](https://rea.tools/ml/showcase/aegis/)

### DX-Ball: ഒരു game-ന്റെ sound panning വീണ്ടെടുക്കുക

<a href="https://rea.tools/ml/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball-ന്റെ sound-pan കണക്കുകൂട്ടൽ: 0x00406400-ലെ function മുതൽ, 3,205 യഥാർത്ഥ cases-മായി ഒത്തുനോക്കിയ, പരിപാലിക്കുന്ന C code വരെ." width="800" /></a>

ഒരു ഇഷ്ടികയുടെ സ്ഥാനം, ഇടിയുടെ ശബ്ദം എവിടെ നിന്ന് കേൾക്കുന്നു എന്ന് എങ്ങനെ
തീരുമാനിക്കുന്നു എന്ന് വീണ്ടെടുക്കുക; പുനർനിർമ്മിച്ച C-യെ 3,205 cases-ൽ
യഥാർത്ഥത്തോട് ഒത്തുനോക്കുക.
[Case study വായിക്കുക](https://rea.tools/ml/showcase/dx-ball/) ·
[പുനർനിർമ്മാണ repository](https://github.com/N0zoM1z0/dx-ball)

### CTF: ഒരു flag checker പരിഹരിക്കുക

<a href="https://rea.tools/ml/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Flag checker-ന്റെ masks-ൽ ഒന്ന് ഒരൊറ്റ സ്ഥാനം തിരഞ്ഞെടുക്കുന്നു; അരികിൽ agent-ന്റെ ഉത്തരം: 26 masks 26 സമവാക്യങ്ങൾ നൽകുന്നു, അവ പരിഹരിച്ചാൽ flag ലഭിക്കും." width="800" /></a>

DownUnderCTF-ന്റെ masked squares challenge-ലെ പരിശോധനകൾ കണ്ടെത്തി, അവയെ
സമവാക്യങ്ങളാക്കി, യഥാർത്ഥ program ഉപയോഗിച്ച് flag സ്ഥിരീകരിക്കുക.
[Case study വായിക്കുക](https://rea.tools/ml/showcase/ctf/)

### TH04: ഒരു DOS game-ന്റെ bullet rings വീണ്ടെടുക്കുക

<a href="https://rea.tools/ml/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16 bullets വീതമുള്ള രണ്ട് rings: ഒന്ന് സ്ഥിരം, മറ്റൊന്ന് player-നെ ലക്ഷ്യമാക്കിയത്; 16 angle units അകലത്തിൽ." width="800" /></a>

PC-98 game ഒരു bullet ring-ലെ bullets എങ്ങനെ അകലത്തിൽ നിരത്തുന്നു എന്നും അത്
player-നെ എങ്ങനെ ലക്ഷ്യമാക്കുന്നു എന്നും കണ്ടെത്തുക.
[Case study വായിക്കുക](https://rea.tools/ml/showcase/th04/) ·
[പുനർനിർമ്മാണ repository](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut പ്രോജക്റ്റ് ഡ്രാഫ്റ്റുകളിലേക്കുള്ള പരാമർശങ്ങൾ കണ്ടെത്തുക

CapCut Desktop 9.8.0 പ്രാദേശിക ഡ്രാഫ്റ്റ് ഫയലുകളെ എവിടെയാണ് പരാമർശിക്കുന്നതെന്ന്
കണ്ടെത്തുക. അന്വേഷണത്തിൽ എഡിറ്ററിന്റെ ലൈബ്രറിയിൽ `draft_info.json`, `draft_content.json`
എന്നിവ കണ്ടെത്തി. ReaCut, REA-യുടെ കണ്ടെത്തലുകൾ ആപ്പിലെ ഏജന്റ് ലൈബ്രറിയിൽ
രേഖപ്പെടുത്തുന്നു. സബ്‌ടൈറ്റിലുകൾ തയ്യാറാക്കുന്ന രീതി ReaCut-ന്റെ ഡെമോയിൽ കാണാം.
[അന്വേഷണം വായിക്കുക](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[സബ്‌ടൈറ്റിൽ ഡെമോ കാണുക](https://reacut.app/#agent) ·
[ReaCut ശേഖരം](https://github.com/Xiangyu-CAS/ReaCut)

[എല്ലാ കേസ് സ്റ്റഡികളും കാണുക](https://rea.tools/ml/showcase/)

രസകരമായ എന്തിലെങ്കിലും REA ഉപയോഗിച്ചോ? Target, നിങ്ങളുടെ ചോദ്യം, നിങ്ങൾ
കണ്ടെത്തിയത് എന്നിവ സഹിതം ഒരു [issue](https://github.com/morluto/rea/issues)
അല്ലെങ്കിൽ [pull request](https://github.com/morluto/rea/pulls) വഴി പങ്കിടൂ.

## REA എങ്ങനെ പ്രവർത്തിക്കുന്നു

1. **നിങ്ങൾ ചോദിക്കുന്നു**: നിങ്ങളുടെ computer-ലെ ഒരു app, game അല്ലെങ്കിൽ
   website-നെക്കുറിച്ച് agent-നോട്.
2. **REA ഉള്ളിലേക്ക് നോക്കുന്നു**: Hopper, Ghidra, IDA പോലുള്ള tools ഉപയോഗിച്ച്
   നിങ്ങളുടെ agent-നായി, feature-ന് പിന്നിലെ code കണ്ടെത്തുന്നു.
3. **നിങ്ങളുടെ agent തെളിവുകൾ വായിക്കുന്നു**: code, അത് എവിടെ ഉപയോഗിക്കുന്നു,
   ഇനിയും അറിയാത്തത് എന്ത് എന്നിവ. അതിന് REA-യോട് തുടർചോദ്യങ്ങൾ ചോദിക്കാം.
4. **നിങ്ങളുടെ agent പഠിച്ചത് ഉപയോഗിക്കുന്നു**: feature വിശദീകരിക്കാൻ, അല്ലെങ്കിൽ
   നിങ്ങളുടെ project-നായി ഒരു പതിപ്പ് നിർമ്മിച്ച് പരിശോധിക്കാൻ.

Agents MCP വഴി REA-യുമായി ബന്ധിപ്പിക്കുന്നു; command-line tool-ഉം ഇതേ ഘട്ടങ്ങൾ
തന്നെ പ്രവർത്തിപ്പിക്കുന്നു.

<a id="current-status"></a>

## എന്തൊക്കെ വിശകലനം ചെയ്യാം

Native binaries, JavaScript, Electron apps, websites, .NET assemblies, Android
apps, firmware, റെക്കോർഡ് ചെയ്ത runtime, network പ്രവർത്തനങ്ങൾ എന്നിവ REA
കൈകാര്യം ചെയ്യുന്നു.
[പിന്തുണയ്ക്കുന്ന targets-ഉം ആവശ്യകതകളും](../reference/supported-targets.md),
[guides](https://rea.tools/ml/guides/) എന്നിവ കാണുക.

Program run ചെയ്യുമ്പോഴും നിങ്ങളുടെ agent-ന് അതിനുള്ളിൽ നോക്കാം, ഉദാഹരണത്തിന്
അതിന്റെ memory വായിക്കാൻ: Frida, അല്ലെങ്കിൽ Linux-ൽ GDB അല്ലെങ്കിൽ Rizin
ഉപയോഗിച്ച്.

<a id="choosing-a-deep-analysis-provider"></a>

Native decompilation-നായി, നിങ്ങളുടെ target format-ഉം host OS-ഉം പിന്തുണയ്ക്കുന്ന
ഒരു provider തിരഞ്ഞെടുക്കുക.
[ആഴത്തിലുള്ള analysis provider തിരഞ്ഞെടുക്കൽ](../reference/supported-targets.md#choosing-a-deep-analysis-provider)
കാണുക. ഇതിനകം Ghidra അല്ലെങ്കിൽ IDA ഉപയോഗിക്കുന്നുണ്ടോ? [AI ഏജന്റിനൊപ്പം Ghidra അല്ലെങ്കിൽ IDA ഉപയോഗിക്കുക](https://rea.tools/ml/guides/ghidra-ida-ai-agent/) കാണുക.

## ഇതോടൊപ്പം ലഭിക്കുന്നവ

- **ഒരു command-line tool.** ഇതേ analysis നിങ്ങളുടെ terminal-ൽ നിന്ന്
  പ്രവർത്തിപ്പിക്കാം, ഉദാഹരണത്തിന്
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [CLI and Evidence guide](../getting-started/cli.md) കാണുക.
- **Agents-നുള്ള പരിശീലന environments.** റെക്കോർഡ് ചെയ്ത ഒരു web session-ന്റെയോ
  Linux desktop app-ന്റെയോ local പകർപ്പ് നിർമ്മിക്കുക; അതിൽ agent-ന് ഒരു ജോലി
  പരിശീലിക്കാനും ഫലം പരിശോധിക്കാനും കഴിയും.
  [RL environment നിർമ്മിക്കുക](https://rea.tools/ml/guides/rl-environments/) കാണുക.

## ചോദ്യങ്ങൾ

Hopper വേണോ, നിങ്ങളുടെ app upload ചെയ്യപ്പെടുമോ, എന്തെങ്കിലും തകരാറിലായാൽ
എന്ത് ചെയ്യണം എന്നൊക്കെ സംശയമുണ്ടോ? [പതിവുചോദ്യങ്ങൾ](https://rea.tools/ml/faq/)
പേജിൽ ഉത്തരങ്ങളുണ്ട്; [Discord](https://discord.gg/GkcryMnJDM)-ൽ എപ്പോൾ
വേണമെങ്കിലും ചോദിക്കാനും നിങ്ങൾക്ക് സ്വാഗതം.

## ഡോക്യുമെന്റേഷൻ

വെബ്സൈറ്റിലെ [പ്രായോഗിക ഗൈഡുകൾ](https://rea.tools/ml/guides/) ഉപയോഗിച്ച് തുടങ്ങുക.
കൃത്യമായ options, prerequisites, result contracts എന്നിവയ്ക്കായി:

- [Installation and setup](../getting-started/installation.md): agent registration, provider configuration, updates, uninstall.
- [Readiness and troubleshooting](../getting-started/installation.md#check-readiness-for-your-task): ഒരു agent-ന്റെയോ analysis engine-ന്റെയോ പ്രശ്നങ്ങൾ കണ്ടെത്തുക.
- [CLI and Evidence](../getting-started/cli.md): commands, provider തിരഞ്ഞെടുക്കൽ, snapshots, import/export, exit statuses.
- [MCP contracts](../reference/mcp-contracts.md), [agent prompts](../getting-started/mcp-prompts.md): tool results, sessions, guided investigations.
- [Tool catalog](../reference/mcp-contracts.md#generated-catalog): tools, providers, CLI commands എന്നിവയുടെ സ്വയമേവ സൃഷ്ടിച്ച പട്ടിക.

സുരക്ഷാ ദുർബലതകൾ [SECURITY.md](../../SECURITY.md) വഴി റിപ്പോർട്ട് ചെയ്യുക.

## കമ്മ്യൂണിറ്റി

- **[Discord](https://discord.gg/GkcryMnJDM)**: ചോദ്യങ്ങൾ ചോദിക്കൂ, നിങ്ങൾ അന്വേഷിക്കുന്നത് പങ്കിടൂ.
- **[X (@reatools)](https://x.com/reatools)**: പുതിയ releases-ഉം പുതിയ ഉദാഹരണങ്ങളും.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: ഒരു bug റിപ്പോർട്ട് ചെയ്യുക, അല്ലെങ്കിൽ ഒരു feature-ഓ file format പിന്തുണയോ ആവശ്യപ്പെടുക.

## സംഭാവനകൾ

REA-യ്ക്കായി നിങ്ങളുടെ സഹായം ഞങ്ങൾ സ്വാഗതം ചെയ്യുന്നു! Bug റിപ്പോർട്ട് ചെയ്യാനോ
feature നിർദ്ദേശിക്കാനോ [issue തുറക്കുക](https://github.com/morluto/rea/issues),
code അല്ലെങ്കിൽ docs മെച്ചപ്പെടുത്താൻ
[pull request അയയ്ക്കുക](https://github.com/morluto/rea/pulls). Development
setup-നും checks-നും [CONTRIBUTING.md](../../CONTRIBUTING.md), verification
lanes-നായി [testing guide](../development/testing.md) എന്നിവ കാണുക.

REA ഉപയോഗിക്കുന്നവർക്കും, bugs റിപ്പോർട്ട് ചെയ്യുന്നവർക്കും, builds
പരിശോധിക്കുന്നവർക്കും, fixes സംഭാവന ചെയ്യുന്നവർക്കും നന്ദി.

<a href="https://rea.tools/ml/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA പദ്ധതിയിൽ സംഭാവന നൽകിയവർ" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA GitHub star ചരിത്രം" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## നിരാകരണം

ഉത്തരവാദിത്തത്തോടെ ഉപയോഗിക്കുന്നതിനുള്ള മാർഗനിർദ്ദേശങ്ങൾക്ക് [DISCLAIMER.md](../../DISCLAIMER.md) കാണുക.

നിയമവിരുദ്ധമോ അനുമതിയില്ലാത്തതോ ആയ ഉപയോഗത്തെക്കുറിച്ചുള്ള project-ന്റെ നിലപാട്
എല്ലാ REA versions-നും distribution channels-നും platforms-നും ബാധകമാണ്; ഓരോ
copy-യും അതിന് ബാധകമായ licenses നിലനിർത്തുന്നു.

നിയമാനുസൃതമായ research, education, interoperability, software preservation,
കൂടാതെ നിങ്ങൾക്ക് സ്വന്തമായതോ പരിശോധിക്കാൻ അനുമതിയുള്ളതോ ആയ software-ന്റെ
analysis എന്നിവയ്ക്കാണ് REA ഉദ്ദേശിച്ചിരിക്കുന്നത്.

## ലൈസൻസ്

[MIT](../../LICENSE)

REA-യുടെ രചയിതാക്കൾ സൃഷ്ടിച്ച code MIT license പ്രകാരമാണ് ലൈസൻസ് ചെയ്തിരിക്കുന്നത്.
Third-party material അതിന്റെ സ്വന്തം licenses-ഉം copyright notices-ഉം
നിലനിർത്തുന്നു; dependencies-ന്റെ പട്ടിക, നിലനിർത്തിയ license text-ുകൾ, external
tool നിബന്ധനകൾ എന്നിവയ്ക്കായി [Third-party notices](../../THIRD_PARTY_NOTICES.md)
കാണുക.

**IDA Pro / Hex-Rays decompilers, Hopper, JEB എന്നിവ ഉൾപ്പെടെയുള്ള commercial
tools നിയമാനുസൃതമായി സ്വന്തമാക്കുകയും അവയുടെ ബാധകമായ licenses പ്രകാരം
ഉപയോഗിക്കാൻ അനുമതിയുണ്ടെന്ന് ഉറപ്പാക്കുകയും വേണം.** REA ഒരു tool license-ഓ
key-യോ activation entitlement-ഓ നൽകുന്നില്ല. Trials-ഉം demos-ഉം ഉൾപ്പെടെ vendor
നിബന്ധനകൾക്ക് വിധേയമാണ്; ഇതിൽ user, feature, automation, output sharing
നിയന്ത്രണങ്ങളും ഉൾപ്പെടാം. Cracked copies, മോഷ്ടിച്ച keys, അനുമതിയില്ലാത്ത key
sharing, license നിയന്ത്രണങ്ങൾ മറികടക്കൽ എന്നിവയ്ക്ക് അനുമതിയില്ല. ഈ
മാർഗനിർദ്ദേശം MIT അല്ലെങ്കിൽ third-party licenses-ൽ മാറ്റം വരുത്തുന്നില്ല.
