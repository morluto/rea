<div align="center">

<img src="../assets/rea-logo.png" alt="Logoul REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**Ai văzut o funcționalitate care îți place? Înțelege cum funcționează, până la nivel de cod binar.**

Întreabă-ți agentul de programare despre o aplicație, un joc sau un site web. REA îl lasă să privească în interior,<br />
să explice cum funcționează o funcționalitate, să arate dovezile și să construiască o variantă pentru proiectul tău.

[![Stele pe GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Descărcări lunare npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Licența MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · **Română** · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ro/get-started/"><img alt="Începe aici" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Alătură-te nouă pe Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Urmărește REA pe X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Agentul tău de programare îl întreabă pe REA ce face /usr/bin/true. REA îl deschide în Hopper, găsește punctul de intrare la 0x100000368 și arată cele două instrucțiuni: mov w0, #0x0 și ret. Programul raportează succes și se închide." width="1000" />

<sub>REA deschide un program real în Hopper pentru un agent. Răspunsul vine împreună cu instrucțiunile din spatele lui.</sub>

</div>

## Ce face REA

Ai văzut într-o aplicație o funcționalitate pe care ai vrea să o ai în propriul
produs? Cere-i agentului tău să o investigheze cu REA. Poate inspecta aplicația
fără codul ei sursă, poate explica cum funcționează acea funcționalitate, poate
arăta dovezile și poate construi o variantă pentru proiectul tău.

REA conectează agentul tău la unelte pentru inspectarea fișierelor binare native,
a aplicațiilor JavaScript și Electron, a ansamblurilor .NET și a site-urilor web.
Poți folosi aceleași unelte și din terminal. Analiza rulează pe calculatorul tău,
iar rezultatele includ dovezile și limitările din spatele fiecărei concluzii.

## Începe aici

**[Urmează ghidul de configurare de pe rea.tools](https://rea.tools/ro/get-started/)**.
Te poartă prin fiecare pas pentru calculatorul și agentul tău și îți oferă un
mesaj pe care îl poți lipi, ca agentul să configureze REA în locul tău.

N-ai folosit niciodată un agent AI? Începe cu [ghidul pentru începători](https://rea.tools/ro/guides/new-to-ai-agents/). Termenul e nou pentru tine? Citește [ce este ingineria inversă](https://rea.tools/ro/guides/what-is-reverse-engineering/).

Cu [Node.js](https://rea.tools/ro/get-started/#install-node) instalat, rulează
comanda de mai jos dintr-un director de încredere, aflat în afara proiectului pe
care vrei să-l analizezi:

```bash
npx rea-agents setup
```

Alege agentul, aprobă planul de configurare, apoi repornește agentul. Configurarea
face mai întâi o copie de siguranță a setărilor existente. Analiza nativă poate
folosi Hopper, Ghidra, IDA sau Kuna, dacă ai unul dintre ele; configurarea poate
instala Hopper pentru tine, după ce te întreabă. Apoi încearcă
[prima ta investigație](https://rea.tools/ro/first-investigation/).

Pentru a actualiza mai târziu, rulează din nou `npx rea-agents@latest setup` sau
cere-i agentului să actualizeze REA. Descarcă REA doar din acest repository, de pe
[rea.tools](https://rea.tools/ro/) sau din
[pachetul npm rea-agents](https://www.npmjs.com/package/rea-agents).

Configurarea funcționează cu [agenții acceptați](../getting-started/installation.md#supported-agents);
alți agenți care acceptă servere MCP locale pot folosi
[înregistrarea manuală](../getting-started/installation.md#mcp-registry).
[Ghidul de instalare](../getting-started/installation.md) explică și actualizările
și rezolvarea problemelor.

## Studii de caz

Fiecare exemplu pornește de la o singură întrebare adresată unui agent. Citește
studiul de caz ca să vezi dovezile returnate de REA și cum a fost verificat
rezultatul.

### Jocul cu dinozaurul: schimbă cât de repede merge

<a href="https://rea.tools/ro/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Jocul cu dinozaurul reconstruit, în mijlocul unei sărituri, cu un cursor pentru viteză, lângă răspunsul agentului: viteza pornește de la 6 și crește cu 0,001 la fiecare actualizare, cât timp este sub 13." width="800" /></a>

Găsește regula care face jocul să se accelereze, apoi reconstruiește-l cu un
cursor pentru viteză. [Joacă jocul reconstruit](https://rea.tools/ro/examples/dino-lab/)

### Notion: urmărește o copiere de pe pagină până în clipboard

<a href="https://rea.tools/ro/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Drumul acțiunii de copiere din Notion, de la pagină, prin preload și procesul principal, până la clipboardul Electron, legate prin canalul notion:clipboard:write." width="800" /></a>

Urmărește pas cu pas cum copiază aplicația desktop Notion text și HTML, cu codul
de la fiecare pas. [Citește studiul de caz](https://rea.tools/ro/showcase/notion/)

### Aegis: reconstruiește codurile de autentificare ale unei aplicații Android

<a href="https://rea.tools/ro/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="O demonstrație care transformă o oră într-un interval de 30 de secunde și un cod de șase cifre, lângă răspunsul agentului: aplicația combină numărul intervalului cu cheia contului." width="800" /></a>

Află cum creează aplicația de autentificare Aegis codurile de șase cifre, apoi
reconstruiește calculul cu un ceas pe care îl poți muta.
[Citește studiul de caz](https://rea.tools/ro/showcase/aegis/)

### DX-Ball: recuperează panoramarea sunetului dintr-un joc

<a href="https://rea.tools/ro/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Calculul panoramării sunetului din DX-Ball, de la funcția de la 0x00406400 până la codul C întreținut, verificat față de 3.205 cazuri originale." width="800" /></a>

Află cum poziția unei cărămizi decide din ce parte auzi lovitura și verifică
codul C reconstruit față de original în 3.205 cazuri.
[Citește studiul de caz](https://rea.tools/ro/showcase/dx-ball/) ·
[Repository-ul reconstrucției](https://github.com/N0zoM1z0/dx-ball)

### CTF: rezolvă un verificator de flag

<a href="https://rea.tools/ro/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Una dintre măștile verificatorului de flag, care selectează o singură poziție, lângă răspunsul agentului: 26 de măști dau 26 de ecuații, iar rezolvarea lor dă flagul." width="800" /></a>

Găsește verificările din provocarea cu pătrate mascate de la DownUnderCTF,
transformă-le în ecuații și confirmă flagul cu programul original.
[Citește studiul de caz](https://rea.tools/ro/showcase/ctf/)

### TH04: recuperează inelele de proiectile dintr-un joc DOS

<a href="https://rea.tools/ro/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Două inele de câte 16 proiectile, unul fix și unul îndreptat spre jucător, la distanță de 16 unități de unghi unul de altul." width="800" /></a>

Află cum distanțează jocul pentru PC-98 un inel de proiectile și cum îl îndreaptă
spre jucător. [Citește studiul de caz](https://rea.tools/ro/showcase/th04/) ·
[Repository-ul reconstrucției](https://github.com/N0zoM1z0/th04)

### ReaCut — Găsirea referințelor la schițele proiectelor CapCut

Află unde face referire CapCut Desktop 9.8.0 la fișierele locale ale schițelor.
Investigația a găsit `draft_info.json` și `draft_content.json` în biblioteca editorului.
ReaCut consemnează rezultatele REA în biblioteca agentului din aplicație. Demonstrația
ReaCut arată cum se creează subtitrările.
[Citește investigația](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Urmărește demonstrația cu subtitrări](https://reacut.app/#agent) ·
[Depozitul ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Vezi toate studiile de caz](https://rea.tools/ro/showcase/)

Ai folosit REA pentru ceva interesant? Povestește-ne într-un
[issue](https://github.com/morluto/rea/issues) sau într-un
[pull request](https://github.com/morluto/rea/pulls), cu ținta, întrebarea ta și
ce ai descoperit.

## Cum funcționează REA

1. **Tu întrebi** agentul despre o aplicație, un joc sau un site web de pe
   calculatorul tău.
2. **REA privește în interior** pentru agentul tău, cu unelte precum Hopper,
   Ghidra sau IDA, și găsește codul din spatele funcționalității.
3. **Agentul citește dovezile**: codul, locurile în care este folosit și ce nu se
   știe încă. Poate pune întrebări suplimentare lui REA.
4. **Agentul folosește ce a aflat** ca să explice funcționalitatea sau ca să
   construiască și să testeze o variantă pentru proiectul tău.

Agenții se conectează la REA prin MCP, iar unealta din linia de comandă parcurge
aceiași pași.

<a id="current-status"></a>

## Ce poți analiza

REA acoperă fișiere binare native, aplicații JavaScript și Electron, site-uri web,
ansambluri .NET, aplicații Android, firmware, precum și activitatea înregistrată în
timpul execuției și în rețea. Consultă
[țintele acceptate și cerințele](../reference/supported-targets.md) și
[ghidurile](https://rea.tools/ro/guides/).

Agentul poate privi și în interiorul unui program în timp ce rulează, de exemplu
pentru a-i citi memoria, cu Frida sau, pe Linux, cu GDB ori Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Pentru decompilarea nativă, alege un furnizor care acceptă formatul țintei și
sistemul de operare al calculatorului tău. Consultă
[alegerea unui furnizor de analiză aprofundată](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Folosești deja Ghidra sau IDA? Vezi [Ghidra sau IDA cu un agent AI](https://rea.tools/ro/guides/ghidra-ida-ai-agent/).

## Mai primești și

- **O unealtă pentru linia de comandă.** Rulează aceeași analiză din terminal, de
  exemplu `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Consultă [ghidul CLI și Evidence](../getting-started/cli.md).
- **Medii de exersare pentru agenți.** Construiește o copie locală a unei sesiuni
  web înregistrate sau a unei aplicații desktop Linux, în care un agent poate
  exersa o sarcină și își poate verifica rezultatul. Consultă
  [Construiește un mediu RL](https://rea.tools/ro/guides/rl-environments/).

## Întrebări

Te întrebi dacă ai nevoie de Hopper, dacă aplicația ta este încărcată undeva sau ce
să faci când ceva nu merge? [Întrebările frecvente](https://rea.tools/ro/faq/) au
răspunsurile, iar pe [Discord](https://discord.gg/GkcryMnJDM) ești oricând binevenit
să întrebi.

## Documentație

Începe cu [ghidurile practice](https://rea.tools/ro/guides/) de pe site.
Pentru opțiunile exacte, cerințele preliminare și contractele rezultatelor:

- [Instalare și configurare](../getting-started/installation.md): înregistrarea agenților, configurarea furnizorilor, actualizări și dezinstalare.
- [Verificarea pregătirii și depanare](../getting-started/installation.md#check-readiness-for-your-task): diagnosticarea unui agent sau a unui motor de analiză.
- [CLI și Evidence](../getting-started/cli.md): comenzi, selectarea furnizorului, instantanee, import/export și coduri de ieșire.
- [Contracte MCP](../reference/mcp-contracts.md) și [prompturi pentru agenți](../getting-started/mcp-prompts.md): rezultatele uneltelor, sesiuni și investigații ghidate.
- [Catalogul uneltelor](../reference/mcp-contracts.md#generated-catalog): inventarul generat al uneltelor, furnizorilor și comenzilor CLI.

Raportează vulnerabilitățile conform [SECURITY.md](../../SECURITY.md).

## Comunitate

- **[Discord](https://discord.gg/GkcryMnJDM)**: pune întrebări și arată ce investighezi.
- **[X (@reatools)](https://x.com/reatools)**: versiuni noi și studii de caz noi.
- **[Issues pe GitHub](https://github.com/morluto/rea/issues)**: raportează o eroare sau cere o funcționalitate ori un format de fișier.

## Contribuții

Ne-ar bucura ajutorul tău la REA! [Deschide un issue](https://github.com/morluto/rea/issues)
ca să raportezi o eroare sau să propui o funcționalitate, ori
[trimite un pull request](https://github.com/morluto/rea/pulls) ca să îmbunătățești
codul sau documentația. Consultă [CONTRIBUTING.md](../../CONTRIBUTING.md) pentru
pregătirea mediului de dezvoltare și verificări, și
[ghidul de testare](../development/testing.md) pentru categoriile de verificări.

Mulțumim tuturor celor care folosesc REA, raportează erori, testează versiuni și
contribuie cu remedieri.

<a href="https://rea.tools/ro/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Colaboratorii REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Istoricul stelelor REA pe GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Precizări privind utilizarea

Consultă [DISCLAIMER.md](../../DISCLAIMER.md) pentru îndrumări privind utilizarea responsabilă.

Poziția proiectului față de utilizarea ilegală sau neautorizată se aplică tuturor
versiunilor REA, canalelor de distribuție și platformelor; fiecare copie își
păstrează licențele aplicabile.

REA este destinat cercetării legale, educației, interoperabilității, conservării
software-ului și analizei programelor pe care le deții sau pe care ai autorizarea
să le examinezi.

## Licență

[MIT](../../LICENSE)

Codul scris în cadrul REA este licențiat sub MIT. Materialele terților își păstrează
propriile licențe și mențiuni privind drepturile de autor; consultă
[mențiunile privind terții](../../THIRD_PARTY_NOTICES.md) pentru inventarul
dependențelor, textele licențelor păstrate și condițiile aplicabile uneltelor externe.

**Trebuie să obții legal uneltele comerciale și să ai dreptul să le folosești**,
inclusiv decompilatoarele IDA Pro / Hex-Rays, Hopper și JEB, în condițiile
licențelor aplicabile. REA nu îți acordă nicio licență, cheie sau drept de activare
pentru aceste unelte. Versiunile de evaluare și demonstrative rămân supuse
condițiilor furnizorilor, inclusiv restricțiilor privind utilizatorii,
funcționalitățile, automatizarea și partajarea rezultatelor. Nu sunt autorizate
copiile piratate, cheile furate, partajarea neautorizată a cheilor sau ocolirea
restricțiilor de licențiere. Aceste îndrumări nu modifică licența MIT sau licențele terților.
