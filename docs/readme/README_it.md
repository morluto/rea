<div align="center">

<img src="../assets/rea-logo.png" alt="Logo di REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**Vedi una funzionalità che ti piace? Capisci come funziona, fino al livello binario.**

Chiedi al tuo agente di programmazione di un'app, un gioco o un sito web. REA gli permette di guardarci dentro,<br />
spiegare come funziona una funzionalità, mostrare le prove e realizzarne una versione per il tuo progetto.

[![Stelle su GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Download mensili da npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Licenza MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · **Italiano** · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/it/get-started/"><img alt="Inizia" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Unisciti a noi su Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Segui REA su X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Il tuo agente di programmazione chiede a REA cosa fa /usr/bin/true. REA lo apre in Hopper, trova il punto di ingresso a 0x100000368 e mostra le due istruzioni: mov w0, #0x0 e ret. Il programma segnala che è andato tutto bene ed esce." width="1000" />

<sub>REA apre un programma reale in Hopper per un agente. La risposta arriva insieme alle istruzioni che la sostengono.</sub>

</div>

## Cosa fa REA

Hai visto una funzionalità in un'app che vorresti nel tuo prodotto? Chiedi al
tuo agente di indagarla con REA. Può ispezionare l'app senza il suo codice
sorgente, spiegare come funziona la funzionalità, mostrare le prove e
realizzarne una versione per il tuo progetto.

REA collega il tuo agente a strumenti per ispezionare binari nativi, app
JavaScript ed Electron, assembly .NET e siti web. Puoi usare gli stessi
strumenti anche dal terminale. L'analisi avviene sul tuo computer e i risultati
includono le prove e i limiti dietro ogni conclusione.

## Inizia

**[Segui la guida di configurazione su rea.tools](https://rea.tools/it/get-started/)**.
Ti accompagna passo per passo per il tuo computer e il tuo agente, e ti dà un
testo da incollare così il tuo agente configura REA al posto tuo.

Non hai mai usato un agente IA? Inizia dalla [guida per principianti](https://rea.tools/it/guides/new-to-ai-agents/). Il termine ti è nuovo? Leggi [cos'è il reverse engineering](https://rea.tools/it/guides/what-is-reverse-engineering/).

Con [Node.js](https://rea.tools/it/get-started/#install-node) installato, esegui
questo comando da una cartella attendibile, esterna al progetto che vuoi
analizzare:

```bash
npx rea-agents setup
```

Scegli il tuo agente, approva il piano di configurazione, poi riavvia l'agente.
La configurazione salva prima una copia di backup delle tue impostazioni
attuali. L'analisi nativa può usare Hopper, Ghidra, IDA o Kuna, se ne hai uno;
la configurazione può installare Hopper per te dopo avertelo chiesto. Poi prova
la tua [prima indagine](https://rea.tools/it/first-investigation/).

Per aggiornare in seguito, esegui di nuovo `npx rea-agents@latest setup`, oppure
chiedi al tuo agente di aggiornare REA. Scarica REA solo da questo repository,
da [rea.tools](https://rea.tools/it/) o dal
[pacchetto npm rea-agents](https://www.npmjs.com/package/rea-agents).

La configurazione funziona con gli [agenti supportati](../getting-started/installation.md#supported-agents);
gli altri agenti che supportano server MCP locali possono usare la
[registrazione manuale](../getting-started/installation.md#mcp-registry). La
[guida all'installazione](../getting-started/installation.md) spiega anche gli
aggiornamenti e la risoluzione dei problemi.

## Showcase

Ogni esempio parte da una sola domanda a un agente. Leggi il caso di studio per
vedere le prove restituite da REA e come è stato verificato il risultato.

### Gioco del dinosauro: cambia la sua velocità

<a href="https://rea.tools/it/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Il gioco del dinosauro ricostruito a metà salto con un cursore della velocità, accanto alla risposta dell'agente: la velocità parte da 6 e cresce di 0,001 a ogni aggiornamento, finché resta sotto 13." width="800" /></a>

Trova la regola che fa accelerare il gioco, poi ricostruiscilo con un cursore
della velocità.
[Gioca alla versione ricostruita](https://rea.tools/it/examples/dino-lab/)

### Notion: segui una copia dalla pagina agli appunti

<a href="https://rea.tools/it/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Il percorso dell'azione di copia di Notion, dalla pagina attraverso il preload e il processo principale fino agli appunti di Electron, collegati dal canale notion:clipboard:write." width="800" /></a>

Segui passo dopo passo come l'app desktop di Notion copia testo e HTML, con il
codice di ogni passaggio. [Leggi il caso di studio](https://rea.tools/it/showcase/notion/)

### Aegis: ricostruisci i codici di accesso di un'app Android

<a href="https://rea.tools/it/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Una demo che trasforma un orario in un blocco di 30 secondi e in un codice a sei cifre, accanto alla risposta dell'agente: l'app combina il numero del blocco con la chiave dell'account." width="800" /></a>

Scopri come l'autenticatore Aegis genera i suoi codici di accesso a sei cifre,
poi ricostruisci il calcolo con un orologio che puoi spostare.
[Leggi il caso di studio](https://rea.tools/it/showcase/aegis/)

### DX-Ball: recupera la direzione del suono di un gioco

<a href="https://rea.tools/it/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Il calcolo della direzione del suono di DX-Ball, dalla funzione a 0x00406400 al codice C mantenuto e verificato su 3.205 casi originali." width="800" /></a>

Scopri come la posizione di un mattoncino decide da che lato senti il colpo, e
confronta il codice C ricostruito con l'originale in 3.205 casi.
[Leggi il caso di studio](https://rea.tools/it/showcase/dx-ball/) ·
[Repository della ricostruzione](https://github.com/N0zoM1z0/dx-ball)

### CTF: risolvi un controllo della flag

<a href="https://rea.tools/it/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Una delle maschere del controllo della flag che seleziona una sola posizione, accanto alla risposta dell'agente: 26 maschere danno 26 equazioni, e risolverle dà la flag." width="800" /></a>

Trova i controlli della sfida masked squares di DownUnderCTF, trasformali in
equazioni e conferma la flag con il programma originale.
[Leggi il caso di studio](https://rea.tools/it/showcase/ctf/)

### TH04: recupera gli anelli di proiettili di un gioco DOS

<a href="https://rea.tools/it/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Due anelli da 16 proiettili, uno fisso e uno mirato al giocatore, distanziati di 16 unità d'angolo." width="800" /></a>

Scopri come il gioco per PC-98 distanzia i proiettili di un anello e lo punta
verso il giocatore.
[Leggi il caso di studio](https://rea.tools/it/showcase/th04/) ·
[Repository della ricostruzione](https://github.com/N0zoM1z0/th04)

### ReaCut — Trovare i riferimenti alle bozze dei progetti CapCut

Individua dove CapCut Desktop 9.8.0 fa riferimento ai file di bozza locali. L’indagine
ha trovato `draft_info.json` e `draft_content.json` nella libreria dell’editor. ReaCut
registra i risultati di REA nella libreria degli agenti dell’applicazione. La demo di
ReaCut mostra come si creano i sottotitoli.
[Leggi l’indagine](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Guarda la demo dei sottotitoli](https://reacut.app/#agent) ·
[Repository di ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Vedi tutti i casi di studio](https://rea.tools/it/showcase/)

Hai usato REA su qualcosa di interessante? Condividilo in una
[issue](https://github.com/morluto/rea/issues) o in una
[pull request](https://github.com/morluto/rea/pulls) indicando il bersaglio, la
tua domanda e cosa hai scoperto.

## Come funziona REA

1. **Fai una domanda** al tuo agente su un'app, un gioco o un sito web sul tuo
   computer.
2. **REA ci guarda dentro** per il tuo agente, con strumenti come Hopper, Ghidra
   o IDA, e trova il codice dietro la funzionalità.
3. **Il tuo agente legge le prove**: il codice, dove viene usato e cosa è ancora
   sconosciuto. Può fare a REA altre domande di approfondimento.
4. **Il tuo agente usa ciò che ha imparato** per spiegare la funzionalità, oppure
   per realizzarne e testarne una versione per il tuo progetto.

Gli agenti si collegano a REA tramite MCP, e lo strumento da riga di comando
esegue gli stessi passaggi.

<a id="current-status"></a>

## Cosa puoi analizzare

REA copre binari nativi, app JavaScript ed Electron, siti web, assembly .NET,
app Android, firmware e attività di runtime e di rete registrate. Vedi
[bersagli supportati e requisiti](../reference/supported-targets.md) e le
[guide](https://rea.tools/it/guides/).

Il tuo agente può anche guardare dentro un programma mentre è in esecuzione, per
esempio per leggerne la memoria, con Frida oppure, su Linux, con GDB o Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Per la decompilazione nativa, scegli un provider che supporti il formato del tuo
bersaglio e il tuo sistema operativo. Vedi
[scegliere un provider di analisi approfondita](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Usi già Ghidra o IDA? Vedi [usare Ghidra o IDA con un agente IA](https://rea.tools/it/guides/ghidra-ida-ai-agent/).

## Incluso anche

- **Uno strumento da riga di comando.** Esegui la stessa analisi dal terminale,
  ad esempio `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Vedi la [guida CLI ed Evidence](../getting-started/cli.md).
- **Ambienti di esercitazione per agenti.** Crea una copia locale di una sessione
  web registrata o di un'app desktop Linux, così un agente può esercitarsi su un
  compito e verificarne il risultato. Vedi
  [Creare un ambiente RL](https://rea.tools/it/guides/rl-environments/).

## Domande

Ti chiedi se ti serve Hopper, se la tua app viene caricata online o cosa fare
quando qualcosa non funziona? Le [FAQ](https://rea.tools/it/faq/) hanno le
risposte, e puoi sempre chiedere su [Discord](https://discord.gg/GkcryMnJDM).

## Documentazione

Inizia dalle [guide pratiche del sito](https://rea.tools/it/guides/).
Per opzioni esatte, prerequisiti e contratti dei risultati:

- [Installazione e configurazione](../getting-started/installation.md): registrazione degli agenti, configurazione dei provider, aggiornamenti e disinstallazione.
- [Prontezza e risoluzione dei problemi](../getting-started/installation.md#check-readiness-for-your-task): diagnostica un agente o un motore di analisi.
- [CLI ed Evidence](../getting-started/cli.md): comandi, selezione del provider, snapshot, importazione/esportazione e codici di uscita.
- [Contratti MCP](../reference/mcp-contracts.md) e [prompt per agenti](../getting-started/mcp-prompts.md): risultati degli strumenti, sessioni e indagini guidate.
- [Catalogo degli strumenti](../reference/mcp-contracts.md#generated-catalog): inventario generato di strumenti, provider e comandi CLI.

Segnala le vulnerabilità tramite [SECURITY.md](../../SECURITY.md).

## Community

- **[Discord](https://discord.gg/GkcryMnJDM)**: fai domande e condividi ciò che stai indagando.
- **[X (@reatools)](https://x.com/reatools)**: nuove versioni e nuovi showcase.
- **[Issue su GitHub](https://github.com/morluto/rea/issues)**: segnala un bug o chiedi una funzionalità o un formato di file.

## Contribuire

Ci farebbe molto piacere il tuo aiuto con REA! [Apri una issue](https://github.com/morluto/rea/issues)
per segnalare un bug o suggerire una funzionalità, oppure
[invia una pull request](https://github.com/morluto/rea/pulls) per migliorare il
codice o la documentazione. Vedi [CONTRIBUTING.md](../../CONTRIBUTING.md) per la
configurazione di sviluppo e i controlli, e la
[guida ai test](../development/testing.md) per le lane di verifica.

Grazie a tutti coloro che usano REA, segnalano bug, provano le build e
contribuiscono con correzioni.

<a href="https://rea.tools/it/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Contributori di REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Cronologia stelle GitHub di REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Disclaimer

Consulta [DISCLAIMER.md](../../DISCLAIMER.md) per le indicazioni sull'uso responsabile.

La posizione del progetto sull'uso illegale o non autorizzato riguarda tutte le
versioni, i canali di distribuzione e le piattaforme di REA; ogni copia mantiene
le licenze applicabili.

REA è destinato alla ricerca, alla formazione, all’interoperabilità, alla
conservazione del software e all’analisi di software di tua proprietà o che sei
autorizzato a esaminare, nel rispetto della legge.

## Licenza

[MIT](../../LICENSE)

Il codice scritto per REA è distribuito con licenza MIT. I materiali di terze
parti mantengono le proprie licenze e note di copyright; vedi le
[Note di terze parti](../../THIRD_PARTY_NOTICES.md) per l'elenco delle
dipendenze, i testi di licenza conservati e i termini degli strumenti esterni.

**Devi ottenere legalmente gli strumenti commerciali ed essere autorizzato a
usarli**, compresi i decompilatori IDA Pro / Hex-Rays, Hopper e JEB, secondo le
rispettive licenze. REA non concede alcuna licenza, chiave o diritto di
attivazione per gli strumenti. Le versioni di prova e le demo restano soggette
ai termini del fornitore, comprese le limitazioni su utenti, funzionalità,
automazione e condivisione dei risultati. Copie craccate, chiavi rubate,
condivisione non autorizzata delle chiavi e aggiramento delle restrizioni di
licenza non sono consentiti. Queste indicazioni non modificano la licenza MIT né
le licenze di terze parti.
