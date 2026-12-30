<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything ka logo" width="200">

# REA: Reverse Engineer Anything

**Koi feature pasand aaya? Samjhein ke woh kaise kaam karta hai, binary level tak.**

Apne coding agent se kisi app, game ya website ke bare mein poochhein. REA use andar jhankne,<br />
feature kaise kaam karta hai samjhane, saboot dikhane aur aapke project ke liye uska ek version banane deta hai.

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Mahana npm downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · **Roman Urdu** · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ur-Latn/get-started/"><img alt="Shuru karein" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord par hamare saath shamil hon" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X par REA ko follow karein" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Aapka coding agent REA se poochhta hai ke /usr/bin/true kya karta hai. REA use Hopper mein kholta hai, 0x100000368 par entry point dhoondta hai aur do instructions dikhata hai: mov w0, #0x0 aur ret. Program kamyabi report karke band ho jata hai." width="1000" />

<sub>REA ek agent ke liye ek asli program Hopper mein khol raha hai. Jawab ke saath uske peechhe ki instructions bhi milti hain.</sub>

</div>

## REA kya karta hai

Kisi app mein aisa feature dekha jo aap apne product mein chahte hain? Apne agent
se kahein ke REA ke zariye uski jaanch kare. Woh app ka source code mile baghair
bhi use inspect kar sakta hai, feature kaise kaam karta hai samjha sakta hai,
saboot dikha sakta hai aur aapke project ke liye uska ek version bana sakta hai.

REA aapke agent ko native binaries, JavaScript aur Electron apps, .NET assemblies
aur websites inspect karne wale tools se jorta hai. Yehi tools aap apne terminal
se bhi use kar sakte hain. Analysis aapke computer par hota hai, aur har natije
ke saath uske saboot aur limitations bhi milti hain.

## Shuru karein

**[rea.tools par setup guide follow karein](https://rea.tools/ur-Latn/get-started/)**.
Yeh aapke computer aur agent ke hisaab se har qadam samjhata hai, aur ek prompt
deta hai jo aap paste kar sakte hain taa ke aapka agent khud REA set up kar de.

Kabhi AI agent istemal nahin kiya? [Naye logon ki guide](https://rea.tools/ur-Latn/guides/new-to-ai-agents/) se shuru karein. Yeh lafz naya hai? Parhein [reverse engineering kya hai](https://rea.tools/ur-Latn/guides/what-is-reverse-engineering/).

[Node.js](https://rea.tools/ur-Latn/get-started/#install-node) install hone ke
baad, yeh command us project se bahar kisi bharosemand folder se chalayein jise
aap analyze karna chahte hain:

```bash
npx rea-agents setup
```

Apna agent chunein, setup plan approve karein, phir apna agent restart karein.
Setup pehle aapki maujooda configuration ka backup banata hai. Agar aapke paas
Hopper, Ghidra, IDA ya Kuna hai to native analysis use istemal kar sakta hai;
setup aapse poochh kar Hopper bhi install kar sakta hai. Phir
[apni pehli investigation](https://rea.tools/ur-Latn/first-investigation/) try
karein.

Baad mein update karne ke liye `npx rea-agents@latest setup` dobara chalayein, ya
apne agent se REA update karne ko kahein. REA sirf isi repository,
[rea.tools](https://rea.tools/ur-Latn/) ya
[rea-agents npm package](https://www.npmjs.com/package/rea-agents) se hasil karein.

Setup [supported agents](../getting-started/installation.md#supported-agents) ke
saath kaam karta hai; local MCP servers support karne wale doosre agents
[manual registration](../getting-started/installation.md#mcp-registry) use kar
sakte hain. [Installation guide](../getting-started/installation.md) mein updates
aur masail ka hal bhi maujood hai.

## Misalein

Har misal agent se ek sawal se shuru hoti hai. REA ne kaun se saboot diye aur
natija kaise check hua, yeh dekhne ke liye case study parhein.

### Dinosaur game: iski raftar badlein

<a href="https://rea.tools/ur-Latn/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Dobara banaya gaya dinosaur game chhalang ke beech, speed slider ke saath, aur saath mein agent ka jawab: raftar 6 se shuru hoti hai aur jab tak 13 se kam ho, har update par 0.001 barhti hai." width="800" /></a>

Woh qaida dhoondein jo game ko tez karta hai, phir use speed slider ke saath
dobara banayein.
[Dobara banaya gaya game khelein](https://rea.tools/ur-Latn/examples/dino-lab/)

### Notion: page se clipboard tak ek copy ka peechha karein

<a href="https://rea.tools/ur-Latn/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion ke copy action ka raasta, page se preload aur main process ke zariye Electron ke clipboard tak, notion:clipboard:write channel se juda hua." width="800" /></a>

Dekhein ke Notion ki desktop app text aur HTML kaise copy karti hai, qadam ba
qadam, har qadam ke code ke saath.
[Case study parhein](https://rea.tools/ur-Latn/showcase/notion/)

### Aegis: ek Android app ke login codes dobara banayein

<a href="https://rea.tools/ur-Latn/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Ek demo jo ghari ke waqt ko 30 second ke block aur chhe hindson ke code mein badalta hai, aur saath mein agent ka jawab: app block number ko account key ke saath milati hai." width="800" /></a>

Maloom karein ke Aegis authenticator apne chhe hindson wale login codes kaise
banata hai, phir woh hisaab ek aisi ghari ke saath dobara banayein jise aap aage
peechhe kar sakein.
[Case study parhein](https://rea.tools/ur-Latn/showcase/aegis/)

### DX-Ball: game ki sound panning wapas hasil karein

<a href="https://rea.tools/ur-Latn/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball ka sound-pan hisaab, 0x00406400 wale function se le kar maintained C code tak, jo 3,205 asli cases ke muqable mein check kiya gaya." width="800" /></a>

Maloom karein ke eent ki jagah yeh kaise tay karti hai ke takkar ki awaaz kahan
se sunai de, aur dobara banaye gaye C ko 3,205 cases mein asal ke muqable mein
check karein.
[Case study parhein](https://rea.tools/ur-Latn/showcase/dx-ball/) ·
[Reconstruction repository](https://github.com/N0zoM1z0/dx-ball)

### CTF: flag checker hal karein

<a href="https://rea.tools/ur-Latn/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Flag checker ka ek mask jo sirf ek position chunta hai, aur saath mein agent ka jawab: 26 masks se 26 equations banti hain, aur unhe hal karne se flag milta hai." width="800" /></a>

DownUnderCTF ke masked squares challenge mein checks dhoondein, unhe equations
mein badlein, aur asli program ke saath flag ki tasdeeq karein.
[Case study parhein](https://rea.tools/ur-Latn/showcase/ctf/)

### TH04: DOS game ke bullet rings wapas hasil karein

<a href="https://rea.tools/ur-Latn/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16 bullets wale do rings, ek fixed aur ek player ki taraf nishana liye hue, 16 angle units ke faasle par." width="800" /></a>

Maloom karein ke PC-98 game bullets ke ring mein faasla kaise rakhta hai aur use
player ki taraf kaise nishana banata hai.
[Case study parhein](https://rea.tools/ur-Latn/showcase/th04/) ·
[Reconstruction repository](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut project drafts ke hawale dhoondhein

Dekhein ke CapCut Desktop 9.8.0 local draft files ka hawala kahan deta hai. Jaanch mein
editor ki library mein `draft_info.json` aur `draft_content.json` mile. ReaCut, REA ke
nataij app ki agent library mein darj karta hai. ReaCut ka demo subtitles banane ka
tareeqa dikhata hai.
[Jaanch parhein](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Subtitles ka demo dekhein](https://reacut.app/#agent) ·
[ReaCut repository](https://github.com/Xiangyu-CAS/ReaCut)

[Tamam case studies dekhein](https://rea.tools/ur-Latn/showcase/)

REA ko kisi dilchasp cheez par use kiya? Target, apna sawal aur jo aapne paya,
woh ek [issue](https://github.com/morluto/rea/issues) ya
[pull request](https://github.com/morluto/rea/pulls) mein share karein.

## REA kaise kaam karta hai

1. **Aap poochhte hain**: apne agent se apne computer par kisi app, game ya
   website ke bare mein.
2. **REA andar jhankta hai**: aapke agent ke liye, Hopper, Ghidra ya IDA jaise
   tools ke zariye, aur feature ke peechhe ka code dhoondta hai.
3. **Aapka agent saboot parhta hai**: code, woh kahan use hota hai, aur kya abhi
   tak maloom nahi. Woh REA se mazeed sawal bhi poochh sakta hai.
4. **Aapka agent seekhi hui baat use karta hai**: feature samjhane ke liye, ya
   aapke project ke liye uska version bana kar test karne ke liye.

Agents MCP ke zariye REA se jurte hain, aur command-line tool bhi yehi qadam
chalata hai.

<a id="current-status"></a>

## Aap kya analyze kar sakte hain

REA native binaries, JavaScript aur Electron apps, websites, .NET assemblies,
Android apps, firmware, aur record ki gayi runtime aur network activity cover
karta hai. [Supported targets aur requirements](../reference/supported-targets.md)
aur [guides](https://rea.tools/ur-Latn/guides/) dekhein.

Aapka agent kisi program ke chalte waqt bhi uske andar dekh sakta hai, maslan
uski memory parhne ke liye, Frida se, ya Linux par GDB ya Rizin se.

<a id="choosing-a-deep-analysis-provider"></a>

Native decompilation ke liye aisa provider chunein jo aapke target ka format aur
host OS support karta ho.
[Deep analysis provider chunna](../reference/supported-targets.md#choosing-a-deep-analysis-provider)
dekhein. Pehle se Ghidra ya IDA istemal karte hain? Dekhein [Ghidra ya IDA ko AI agent ke saath istemal karein](https://rea.tools/ur-Latn/guides/ghidra-ida-ai-agent/).

## Saath mein yeh bhi

- **Ek command-line tool.** Yehi analysis apne terminal se chalayein, maslan
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [CLI aur Evidence guide](../getting-started/cli.md) dekhein.
- **Agents ke liye practice environments.** Record kiye gaye web session ya
  Linux desktop app ki local copy banayein taa ke agent koi kaam practice kar
  sake aur apna natija check kar sake.
  [RL environment banayein](https://rea.tools/ur-Latn/guides/rl-environments/)
  dekhein.

## Sawalat

Soch rahe hain ke Hopper chahiye ya nahi, aapki app upload hoti hai ya nahi, ya
kuch kharab ho jaye to kya karein? [FAQ](https://rea.tools/ur-Latn/faq/) mein
jawab maujood hain, aur aap hamesha [Discord](https://discord.gg/GkcryMnJDM) par
bhi poochh sakte hain.

## Documentation

Website ki [amli guides](https://rea.tools/ur-Latn/guides/) se shuru karein.
Exact options, prerequisites aur result contracts ke liye:

- [Installation aur setup](../getting-started/installation.md): agent registration, provider configuration, updates aur uninstall.
- [Readiness aur troubleshooting](../getting-started/installation.md#check-readiness-for-your-task): ek agent ya analysis engine ka masla diagnose karein.
- [CLI aur Evidence](../getting-started/cli.md): commands, provider selection, snapshots, import/export aur exit statuses.
- [MCP contracts](../reference/mcp-contracts.md) aur [agent prompts](../getting-started/mcp-prompts.md): tool results, sessions aur guided investigations.
- [Tool catalog](../reference/mcp-contracts.md#generated-catalog): tools, providers aur CLI commands ki generated inventory.

Security vulnerabilities [SECURITY.md](../../SECURITY.md) ke zariye report karein.

## Community

- **[Discord](https://discord.gg/GkcryMnJDM)**: sawal poochhein aur jo aap investigate kar rahe hain woh share karein.
- **[X (@reatools)](https://x.com/reatools)**: naye releases aur nayi misalein.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: bug report karein, ya koi feature ya file format maangein.

## Hissa dalein

REA mein aapki madad ka khairmaqdam hai! Bug report karne ya feature suggest
karne ke liye [issue kholein](https://github.com/morluto/rea/issues), ya code aur
docs behtar karne ke liye [pull request bhejein](https://github.com/morluto/rea/pulls).
Development setup aur checks ke liye [CONTRIBUTING.md](../../CONTRIBUTING.md), aur
verification lanes ke liye [testing guide](../development/testing.md) dekhein.

REA use karne, bugs report karne, builds test karne aur fixes contribute karne
wale sab logon ka shukriya.

<a href="https://rea.tools/ur-Latn/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA mein hissa lene wale" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA ke GitHub stars ki history" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Zimmedarana istemal

Responsible-use guidance ke liye [DISCLAIMER.md](../../DISCLAIMER.md) dekhein.

Ghair qanooni ya ghair ijazati istemal ke bare mein project ki position REA ke
tamam versions, distribution channels aur platforms par lagu hoti hai; har copy
par uske applicable licenses barqarar rehte hain.

REA qanooni research, taleem, interoperability, software preservation aur aise
software ke analysis ke liye hai jo aapka apna ho ya jise examine karne ki aapko
ijazat ho.

## License

[MIT](../../LICENSE)

REA ka apna likha hua code MIT ke tehat licensed hai. Third-party material
ke apne licenses aur copyright notices barqarar rehte hain. Dependency
inventory, preserved license texts aur external tools ki terms ke liye
[Third-party notices](../../THIRD_PARTY_NOTICES.md) dekhein.

IDA Pro / Hex-Rays decompilers, Hopper aur JEB samet **commercial tools qanooni
tareeqe se hasil karna aur unke applicable licenses ke mutabiq use karne ki
ijazat rakhna zaroori hai**. REA koi tool license, key ya activation ka haq
nahi deta. Trials aur demos vendor ki terms ke tehat rehte hain, jin mein user,
feature, automation aur output sharing ki pabandiyan bhi shamil hain. Cracked
copies, chori ki hui keys, ghair ijazati key sharing aur license restrictions
bypass karne ki ijazat nahi. Yeh guidance MIT ya third-party licenses ko
tabdeel nahi karti.
