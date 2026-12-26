<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Alles reverse-engineeren – Logo" width="200">

# REA: Alles reverse-engineeren

**Eine Funktion gefällt dir? Verstehe, wie sie funktioniert – bis hinunter auf die Binärebene.**

Frag deinen Coding-Agenten nach einer App, einem Spiel oder einer Website. Mit REA kann er hineinschauen,<br />
erklären, wie eine Funktion arbeitet, die Belege zeigen und eine eigene Version für dein Projekt bauen.

[![GitHub-Sterne](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Monatliche npm-Downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT-Lizenz](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · **Deutsch** · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/de/get-started/"><img alt="Jetzt loslegen" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Komm zu uns auf Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="REA auf X folgen" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Dein Coding-Agent fragt REA, was /usr/bin/true macht. REA öffnet das Programm in Hopper, findet den Einstiegspunkt bei 0x100000368 und zeigt die zwei Anweisungen: mov w0, #0x0 und ret. Das Programm meldet Erfolg und beendet sich." width="1000" />

<sub>REA öffnet für einen Agenten ein echtes Programm in Hopper. Die Antwort kommt zusammen mit den Anweisungen, auf denen sie beruht.</sub>

</div>

## Was REA macht

Du hast in einer App eine Funktion entdeckt, die du in deinem eigenen Produkt
haben möchtest? Bitte deinen Agenten, sie mit REA zu untersuchen. Er kann die
App ohne ihren Quellcode untersuchen, erklären, wie die Funktion arbeitet, die
Belege zeigen und eine eigene Version für dein Projekt bauen.

REA verbindet deinen Agenten mit Werkzeugen zum Untersuchen nativer
Binärdateien, von JavaScript- und Electron-Apps, .NET-Assemblies und Websites.
Dieselben Werkzeuge kannst du auch im Terminal nutzen. Die Analyse läuft auf
deinem Computer, und zu jeder Schlussfolgerung bekommst du die Belege und
Einschränkungen dazu.

## Loslegen

**[Folge der Einrichtungsanleitung auf rea.tools](https://rea.tools/de/get-started/)**.
Sie führt dich Schritt für Schritt durch die Einrichtung für deinen Computer und
deinen Agenten und gibt dir einen Text zum Einfügen, mit dem dein Agent REA für
dich einrichtet.

Noch nie einen KI-Agenten benutzt? Beginne mit der [Einsteigeranleitung](https://rea.tools/de/guides/new-to-ai-agents/). Neu bei dem Begriff? Lies, [was Reverse Engineering ist](https://rea.tools/de/guides/what-is-reverse-engineering/).

Wenn [Node.js](https://rea.tools/de/get-started/#install-node) installiert ist,
führe diesen Befehl in einem vertrauenswürdigen Ordner außerhalb des Projekts
aus, das du untersuchen möchtest:

```bash
npx rea-agents setup
```

Wähle deinen Agenten, bestätige den Einrichtungsplan und starte deinen Agenten
danach neu. Die Einrichtung sichert zuerst deine bestehende Konfiguration. Für
native Analysen kann REA Hopper, Ghidra, IDA oder Kuna nutzen, falls du eines
davon hast; nach Rückfrage kann die Einrichtung Hopper für dich installieren.
Probiere dann [deine erste Untersuchung](https://rea.tools/de/first-investigation/) aus.

Zum Aktualisieren führst du später einfach wieder `npx rea-agents@latest setup`
aus oder bittest deinen Agenten, REA zu aktualisieren. Lade REA nur aus diesem
Repository, von [rea.tools](https://rea.tools/de/) oder aus dem
[npm-Paket rea-agents](https://www.npmjs.com/package/rea-agents).

Die Einrichtung funktioniert mit den [unterstützten Agenten](../getting-started/installation.md#supported-agents);
andere Agenten, die lokale MCP-Server unterstützen, können die
[manuelle Registrierung](../getting-started/installation.md#mcp-registry) nutzen.
Die [Installationsanleitung](../getting-started/installation.md) behandelt auch
Updates und Fehlerbehebung.

## Fallstudien

Jedes Beispiel beginnt mit einer einzigen Frage an einen Agenten. In der
Fallstudie siehst du, welche Belege REA geliefert hat und wie das Ergebnis
überprüft wurde.

### Dinosaurier-Spiel: die Geschwindigkeit ändern

<a href="https://rea.tools/de/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Das nachgebaute Dinosaurier-Spiel mitten im Sprung mit einem Geschwindigkeitsregler, daneben die Antwort des Agenten: Die Geschwindigkeit beginnt bei 6 und steigt bei jeder Aktualisierung um 0,001, solange sie unter 13 liegt." width="800" /></a>

Finde die Regel, durch die das Spiel schneller wird, und baue es dann mit einem
Geschwindigkeitsregler nach.
[Das nachgebaute Spiel spielen](https://rea.tools/de/examples/dino-lab/)

### Notion: einen Kopiervorgang von der Seite bis zur Zwischenablage verfolgen

<a href="https://rea.tools/de/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Der Weg von Notions Kopieraktion von der Seite über Preload und Hauptprozess bis zur Zwischenablage von Electron, verbunden über den Kanal notion:clipboard:write." width="800" /></a>

Verfolge Schritt für Schritt, wie die Desktop-App von Notion Text und HTML
kopiert, mit dem Code zu jedem Schritt.
[Fallstudie lesen](https://rea.tools/de/showcase/notion/)

### Aegis: die Anmeldecodes einer Android-App nachbauen

<a href="https://rea.tools/de/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Eine Demo, die eine Uhrzeit in einen 30-Sekunden-Block und einen sechsstelligen Code umrechnet, daneben die Antwort des Agenten: Die App verknüpft die Blocknummer mit dem Kontoschlüssel." width="800" /></a>

Finde heraus, wie der Authenticator Aegis seine sechsstelligen Anmeldecodes
erzeugt, und baue die Berechnung dann mit einer verstellbaren Uhr nach.
[Fallstudie lesen](https://rea.tools/de/showcase/aegis/)

### DX-Ball: die Stereo-Verteilung der Spielgeräusche wiederherstellen

<a href="https://rea.tools/de/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Die Panning-Berechnung von DX-Ball, von der Funktion bei 0x00406400 bis zu gepflegtem C-Code, geprüft an 3.205 Fällen aus dem Original." width="800" /></a>

Finde heraus, wie die Position eines Steins bestimmt, von wo du den Treffer
hörst, und prüfe das nachgebaute C in 3.205 Fällen gegen das Original.
[Fallstudie lesen](https://rea.tools/de/showcase/dx-ball/) ·
[Rekonstruktionsrepository](https://github.com/N0zoM1z0/dx-ball)

### CTF: einen Flag-Prüfer lösen

<a href="https://rea.tools/de/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Eine der Masken des Flag-Prüfers, die eine einzelne Position auswählt, daneben die Antwort des Agenten: 26 Masken ergeben 26 Gleichungen, und deren Lösung ergibt die Flag." width="800" /></a>

Finde die Prüfungen in der Masked-Squares-Aufgabe von DownUnderCTF, mach daraus
Gleichungen und bestätige die Flag mit dem Originalprogramm.
[Fallstudie lesen](https://rea.tools/de/showcase/ctf/)

### TH04: die Geschossringe eines DOS-Spiels wiederherstellen

<a href="https://rea.tools/de/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Zwei Ringe aus je 16 Geschossen, einer fest und einer auf den Spieler gerichtet, im Abstand von 16 Winkeleinheiten." width="800" /></a>

Finde heraus, wie das PC-98-Spiel einen Ring aus Geschossen verteilt und auf den
Spieler richtet.
[Fallstudie lesen](https://rea.tools/de/showcase/th04/) ·
[Rekonstruktionsrepository](https://github.com/N0zoM1z0/th04)

### ReaCut — Verweise auf CapCut-Projektentwürfe finden

Finde heraus, wo CapCut Desktop 9.8.0 auf lokale Entwurfsdateien verweist. Die
Untersuchung fand `draft_info.json` und `draft_content.json` in der Bibliothek des
Editors. ReaCut hält die Ergebnisse von REA in der Agentenbibliothek der App fest. Die
Demo von ReaCut zeigt den Ablauf für Untertitel.
[Untersuchung lesen](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Untertitel-Demo ansehen](https://reacut.app/#agent) ·
[ReaCut-Repository](https://github.com/Xiangyu-CAS/ReaCut)

[Alle Fallstudien ansehen](https://rea.tools/de/showcase/)

Hast du mit REA etwas Spannendes untersucht? Teile es in einem
[Issue](https://github.com/morluto/rea/issues) oder einem
[Pull Request](https://github.com/morluto/rea/pulls) mit dem Ziel, deiner Frage
und dem, was du herausgefunden hast.

## So funktioniert REA

1. **Du fragst** deinen Agenten nach einer App, einem Spiel oder einer Website
   auf deinem Computer.
2. **REA schaut für deinen Agenten hinein**, mit Werkzeugen wie Hopper, Ghidra
   oder IDA, und findet den Code hinter der Funktion.
3. **Dein Agent liest die Belege**: den Code, wo er verwendet wird und was noch
   unbekannt ist. Er kann REA weitere Fragen stellen.
4. **Dein Agent nutzt, was er gelernt hat**, um die Funktion zu erklären oder
   eine eigene Version für dein Projekt zu bauen und zu testen.

Agenten verbinden sich über MCP mit REA, und das Kommandozeilenwerkzeug führt
dieselben Schritte aus.

<a id="current-status"></a>

## Was du analysieren kannst

REA deckt native Binärdateien, JavaScript- und Electron-Apps, Websites,
.NET-Assemblies, Android-Apps, Firmware sowie aufgezeichnete Laufzeit- und
Netzwerkaktivität ab. Siehe
[unterstützte Ziele und Voraussetzungen](../reference/supported-targets.md) und
die [Anleitungen](https://rea.tools/de/guides/).

Dein Agent kann außerdem in ein laufendes Programm hineinsehen, etwa um seinen
Speicher zu lesen: mit Frida oder unter Linux mit GDB oder Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Wähle für die native Dekompilierung einen Provider, der dein Zielformat und dein
Betriebssystem unterstützt. Siehe
[Analyseanbieter auswählen](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Du nutzt schon Ghidra oder IDA? Siehe [Ghidra oder IDA mit einem KI-Agenten nutzen](https://rea.tools/de/guides/ghidra-ida-ai-agent/).

## Außerdem dabei

- **Ein Kommandozeilenwerkzeug.** Führe dieselbe Analyse in deinem Terminal aus,
  zum Beispiel `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Siehe den [CLI- und Evidence-Leitfaden](../getting-started/cli.md).
- **Übungsumgebungen für Agenten.** Erstelle eine lokale Kopie einer
  aufgezeichneten Websitzung oder einer Linux-Desktop-App, damit ein Agent eine
  Aufgabe üben und sein Ergebnis prüfen kann. Siehe
  [RL-Umgebung erstellen](https://rea.tools/de/guides/rl-environments/).

## Fragen

Du fragst dich, ob du Hopper brauchst, ob deine App hochgeladen wird oder was du
tun kannst, wenn etwas nicht klappt? Die [FAQ](https://rea.tools/de/faq/) hat
Antworten, und du kannst jederzeit auf
[Discord](https://discord.gg/GkcryMnJDM) fragen.

## Dokumentation

Beginne mit den [praxisnahen Anleitungen](https://rea.tools/de/guides/) auf der
Website. Genaue Optionen, Voraussetzungen und Ergebniskontrakte findest du hier:

- [Installation und Einrichtung](../getting-started/installation.md): Agentenregistrierung, Provider-Konfiguration, Updates und Deinstallation.
- [Bereitschaft und Fehlerbehebung](../getting-started/installation.md#check-readiness-for-your-task): Diagnose eines bestimmten Agenten oder einer Analyse-Engine.
- [CLI und Evidence](../getting-started/cli.md): Befehle, Provider-Auswahl, Snapshots, Import/Export und Exit-Status.
- [MCP-Kontrakte](../reference/mcp-contracts.md) und [Agenten-Prompts](../getting-started/mcp-prompts.md): Werkzeugergebnisse, Sitzungen und geführte Untersuchungen.
- [Werkzeugkatalog](../reference/mcp-contracts.md#generated-catalog): automatisch erzeugtes Verzeichnis von Werkzeugen, Providern und CLI-Befehlen.

Melde Sicherheitslücken gemäß [SECURITY.md](../../SECURITY.md).

## Community

- **[Discord](https://discord.gg/GkcryMnJDM)**: Stell Fragen und teile, was du gerade untersuchst.
- **[X (@reatools)](https://x.com/reatools)**: neue Versionen und neue Fallstudien.
- **[GitHub-Issues](https://github.com/morluto/rea/issues)**: Melde einen Fehler oder wünsch dir eine Funktion oder ein Dateiformat.

## Mitwirken

Wir freuen uns über deine Hilfe bei REA! [Öffne ein Issue](https://github.com/morluto/rea/issues),
um einen Fehler zu melden oder eine Funktion vorzuschlagen, oder
[sende einen Pull Request](https://github.com/morluto/rea/pulls), um Code oder
Dokumentation zu verbessern. Die Entwicklungsumgebung und Prüfungen beschreibt
[CONTRIBUTING.md](../../CONTRIBUTING.md), die Verifikationspfade der
[Testleitfaden](../development/testing.md).

Danke an alle, die REA nutzen, Fehler melden, Builds testen und
Fehlerbehebungen beitragen.

<a href="https://rea.tools/de/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Mitwirkende an REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="GitHub-Sternverlauf von REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Haftungsausschluss

Hinweise zur verantwortungsvollen Nutzung findest du in [DISCLAIMER.md](../../DISCLAIMER.md).

Die Haltung des Projekts zu illegaler oder unbefugter Nutzung gilt für alle
REA-Versionen, Vertriebswege und Plattformen; jede Kopie behält ihre jeweils
geltenden Lizenzen.

REA dient der rechtmäßigen Forschung, Bildung, Interoperabilität,
Softwareerhaltung und Analyse von Software, die dir gehört oder die du mit
entsprechender Genehmigung untersuchen darfst.

## Lizenz

[MIT](../../LICENSE)

Von REA verfasster Code steht unter der MIT-Lizenz. Material von Dritten behält
seine eigenen Lizenzen und Urheberrechtsvermerke; siehe
[Hinweise zu Drittanbietern](../../THIRD_PARTY_NOTICES.md) für die Liste der
Abhängigkeiten, die beibehaltenen Lizenztexte und die Bedingungen externer
Werkzeuge.

**Kommerzielle Werkzeuge musst du rechtmäßig erwerben und zu ihrer Nutzung
berechtigt sein**, darunter IDA Pro / Hex-Rays-Decompiler, Hopper und JEB, gemäß
ihren jeweiligen Lizenzen. REA gewährt keine Werkzeuglizenz, keinen Schlüssel
und keinen Anspruch auf Aktivierung. Test- und Demoversionen unterliegen
weiterhin den Bedingungen der Hersteller, einschließlich Einschränkungen bei
Nutzern, Funktionen, Automatisierung und der Weitergabe von Ausgaben. Gecrackte
Kopien, gestohlene Schlüssel, die unbefugte Weitergabe von Schlüsseln und das
Umgehen von Lizenzbeschränkungen sind nicht erlaubt. Dieser Hinweis ändert weder
die MIT-Lizenz noch Lizenzen Dritter.
