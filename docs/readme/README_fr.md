<div align="center">

<img src="../assets/rea-logo.png" alt="Logo de REA : rétro-ingénierie de tout" width="200">

# REA : rétro-ingénierie de tout

**Repérez une fonctionnalité qui vous plaît. Comprenez son fonctionnement, jusqu'au niveau du binaire.**

Interrogez votre agent de code sur une application, un jeu ou un site web. REA lui permet de regarder à l'intérieur,<br />
d'expliquer comment fonctionne une fonctionnalité, de montrer les preuves et d'en créer une version pour votre projet.

[![Étoiles GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Téléchargements npm mensuels](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Licence MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · **Français** · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/fr/get-started/"><img alt="Commencer" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Rejoignez-nous sur Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Suivez REA sur X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Votre agent de code demande à REA ce que fait /usr/bin/true. REA l'ouvre dans Hopper, trouve le point d'entrée à 0x100000368 et montre les deux instructions : mov w0, #0x0 et ret. Le programme signale une réussite et se termine." width="1000" />

<sub>REA ouvre un vrai programme dans Hopper pour un agent. La réponse s'accompagne des instructions qui la justifient.</sub>

</div>

## Ce que fait REA

Vous avez repéré dans une application une fonctionnalité que vous aimeriez dans
votre propre produit ? Demandez à votre agent de l'étudier avec REA. Il peut
inspecter l'application sans son code source, expliquer comment fonctionne la
fonctionnalité, montrer les preuves et en créer une version pour votre projet.

REA relie votre agent à des outils capables d'inspecter des binaires natifs, des
applications JavaScript et Electron, des assemblys .NET et des sites web. Vous
pouvez aussi utiliser ces mêmes outils depuis votre terminal. L'analyse se fait
sur votre ordinateur, et les résultats indiquent les preuves et les limites qui
fondent chaque conclusion.

## Commencer

**[Suivez le guide d'installation sur rea.tools](https://rea.tools/fr/get-started/)**.
Il vous accompagne étape par étape selon votre ordinateur et votre agent, et
vous donne un texte à coller pour que votre agent installe REA à votre place.

Vous n'avez jamais utilisé d'agent IA ? Commencez par le [guide pour débutants](https://rea.tools/fr/guides/new-to-ai-agents/). Le terme est nouveau pour vous ? Lisez [ce qu'est la rétro-ingénierie](https://rea.tools/fr/guides/what-is-reverse-engineering/).

Une fois [Node.js](https://rea.tools/fr/get-started/#install-node) installé,
lancez cette commande depuis un dossier de confiance, en dehors du projet que
vous voulez analyser :

```bash
npx rea-agents setup
```

Choisissez votre agent, approuvez le plan d'installation, puis redémarrez votre
agent. L'installation sauvegarde d'abord votre configuration existante.
L'analyse native peut utiliser Hopper, Ghidra, IDA ou Kuna si vous en avez un ;
l'installation peut installer Hopper pour vous après vous l'avoir demandé.
Essayez ensuite [votre première investigation](https://rea.tools/fr/first-investigation/).

Pour mettre à jour plus tard, relancez `npx rea-agents@latest setup`, ou
demandez à votre agent de mettre REA à jour. Procurez-vous REA uniquement depuis
ce dépôt, [rea.tools](https://rea.tools/fr/) ou le
[paquet npm rea-agents](https://www.npmjs.com/package/rea-agents).

L'installation fonctionne avec les [agents pris en charge](../getting-started/installation.md#supported-agents) ;
les autres agents compatibles avec les serveurs MCP locaux peuvent utiliser
l'[enregistrement manuel](../getting-started/installation.md#mcp-registry). Le
[guide d'installation](../getting-started/installation.md) explique aussi les
mises à jour et le dépannage.

## Études de cas

Chaque exemple part d'une seule question posée à un agent. Lisez l'étude de cas
pour voir les preuves renvoyées par REA et la façon dont le résultat a été
vérifié.

### Jeu du dinosaure : changer sa vitesse

<a href="https://rea.tools/fr/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Le jeu du dinosaure reconstruit, en plein saut, avec un curseur de vitesse, à côté de la réponse de l'agent : la vitesse commence à 6 et augmente de 0,001 à chaque mise à jour, tant qu'elle reste sous 13." width="800" /></a>

Trouvez la règle qui fait accélérer le jeu, puis reconstruisez-le avec un
curseur de vitesse. [Jouer au jeu reconstruit](https://rea.tools/fr/examples/dino-lab/)

### Notion : suivre une copie de la page jusqu'au presse-papiers

<a href="https://rea.tools/fr/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Le trajet de l'action de copie de Notion, de la page au presse-papiers d'Electron en passant par le preload et le processus principal, reliés par le canal notion:clipboard:write." width="800" /></a>

Suivez pas à pas la façon dont l'application de bureau Notion copie du texte et
du HTML, avec le code de chaque étape. [Lire l'étude de cas](https://rea.tools/fr/showcase/notion/)

### Aegis : reconstruire les codes de connexion d'une application Android

<a href="https://rea.tools/fr/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Une démo qui transforme une heure en un bloc de 30 secondes et un code à six chiffres, à côté de la réponse de l'agent : l'application combine le numéro du bloc avec la clé du compte." width="800" /></a>

Découvrez comment l'authentificateur Aegis fabrique ses codes de connexion à six
chiffres, puis reconstruisez le calcul avec une horloge que vous pouvez
déplacer. [Lire l'étude de cas](https://rea.tools/fr/showcase/aegis/)

### DX-Ball : retrouver la spatialisation du son d'un jeu

<a href="https://rea.tools/fr/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Le calcul de spatialisation du son de DX-Ball, de la fonction à 0x00406400 jusqu'à du code C maintenu et vérifié sur 3 205 cas d'origine." width="800" /></a>

Retrouvez comment la position d'une brique détermine l'endroit où vous entendez
l'impact, et comparez le C reconstruit à l'original sur 3 205 cas.
[Lire l'étude de cas](https://rea.tools/fr/showcase/dx-ball/) ·
[Dépôt de la reconstruction](https://github.com/N0zoM1z0/dx-ball)

### CTF : résoudre un vérificateur de flag

<a href="https://rea.tools/fr/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="L'un des masques du vérificateur de flag sélectionnant une seule position, à côté de la réponse de l'agent : 26 masques donnent 26 équations, et leur résolution donne le flag." width="800" /></a>

Trouvez les vérifications du défi masked squares de DownUnderCTF,
transformez-les en équations, puis confirmez le flag avec le programme
d'origine. [Lire l'étude de cas](https://rea.tools/fr/showcase/ctf/)

### TH04 : retrouver les anneaux de projectiles d'un jeu DOS

<a href="https://rea.tools/fr/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Deux anneaux de 16 projectiles, l'un fixe et l'autre visant le joueur, espacés de 16 unités d'angle." width="800" /></a>

Découvrez comment le jeu PC-98 espace un anneau de projectiles et le dirige vers
le joueur. [Lire l'étude de cas](https://rea.tools/fr/showcase/th04/) ·
[Dépôt de la reconstruction](https://github.com/N0zoM1z0/th04)

### ReaCut — Retrouver les références aux brouillons de projets CapCut

Repérez où CapCut Desktop 9.8.0 fait référence aux fichiers de brouillon locaux.
L’enquête a trouvé `draft_info.json` et `draft_content.json` dans la bibliothèque de
l’éditeur. ReaCut consigne les résultats de REA dans la bibliothèque d’agents de
l’application. Sa démonstration montre comment créer des sous-titres.
[Lire l’enquête](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Voir la démonstration des sous-titres](https://reacut.app/#agent) ·
[Dépôt de ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Voir toutes les études de cas](https://rea.tools/fr/showcase/)

Vous avez utilisé REA sur un sujet intéressant ? Partagez-le dans une
[issue](https://github.com/morluto/rea/issues) ou une
[pull request](https://github.com/morluto/rea/pulls) en indiquant la cible,
votre question et ce que vous avez trouvé.

## Comment fonctionne REA

1. **Vous posez une question** à votre agent sur une application, un jeu ou un
   site web présent sur votre ordinateur.
2. **REA regarde à l'intérieur** pour votre agent, avec des outils comme Hopper,
   Ghidra ou IDA, et trouve le code derrière la fonctionnalité.
3. **Votre agent lit les preuves** : le code, les endroits où il est utilisé et
   ce qui reste inconnu. Il peut poser d'autres questions à REA.
4. **Votre agent utilise ce qu'il a appris** pour expliquer la fonctionnalité,
   ou pour créer et tester une version pour votre projet.

Les agents se connectent à REA via MCP, et l'outil en ligne de commande suit les
mêmes étapes.

<a id="current-status"></a>

## Ce que vous pouvez analyser

REA couvre les binaires natifs, les applications JavaScript et Electron, les
sites web, les assemblys .NET, les applications Android, les firmwares, ainsi
que l'activité d'exécution et réseau enregistrée. Consultez les
[cibles prises en charge et prérequis](../reference/supported-targets.md) et les
[guides](https://rea.tools/fr/guides/).

Votre agent peut aussi examiner un programme pendant son exécution, par exemple
pour lire sa mémoire, avec Frida ou, sous Linux, avec GDB ou Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Pour la décompilation native, choisissez un moteur compatible avec le format de
votre cible et votre système d'exploitation. Consultez
[choisir un moteur d'analyse approfondie](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Vous utilisez déjà Ghidra ou IDA ? Consultez [utiliser Ghidra ou IDA avec un agent IA](https://rea.tools/fr/guides/ghidra-ida-ai-agent/).

## Également inclus

- **Un outil en ligne de commande.** Lancez la même analyse depuis votre
  terminal, par exemple
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Consultez le [guide CLI et Evidence](../getting-started/cli.md).
- **Des environnements d'entraînement pour agents.** Créez une copie locale
  d'une session web enregistrée ou d'une application de bureau Linux pour qu'un
  agent puisse s'exercer à une tâche et vérifier son résultat. Consultez
  [Créer un environnement RL](https://rea.tools/fr/guides/rl-environments/).

## Questions

Vous vous demandez si vous avez besoin de Hopper, si votre application est
envoyée quelque part, ou quoi faire en cas de problème ? La
[FAQ](https://rea.tools/fr/faq/) a les réponses, et vous êtes toujours les
bienvenus pour poser vos questions sur [Discord](https://discord.gg/GkcryMnJDM).

## Documentation

Commencez par les [guides pas à pas](https://rea.tools/fr/guides/) du site web.
Pour les options exactes, les prérequis et les contrats de résultats :

- [Installation et configuration](../getting-started/installation.md) : enregistrement des agents, configuration des fournisseurs, mises à jour et désinstallation.
- [Vérification et dépannage](../getting-started/installation.md#check-readiness-for-your-task) : diagnostiquer un agent ou un moteur d'analyse donné.
- [CLI et Evidence](../getting-started/cli.md) : commandes, choix du fournisseur, snapshots, import/export et codes de sortie.
- [Contrats MCP](../reference/mcp-contracts.md) et [prompts pour agents](../getting-started/mcp-prompts.md) : résultats des outils, sessions et investigations guidées.
- [Catalogue des outils](../reference/mcp-contracts.md#generated-catalog) : inventaire généré des outils, fournisseurs et commandes CLI.

Signalez les vulnérabilités via [SECURITY.md](../../SECURITY.md).

## Communauté

- **[Discord](https://discord.gg/GkcryMnJDM)** : posez vos questions et partagez ce que vous étudiez.
- **[X (@reatools)](https://x.com/reatools)** : nouvelles versions et nouvelles études de cas.
- **[Issues GitHub](https://github.com/morluto/rea/issues)** : signalez un bug ou demandez une fonctionnalité ou un format de fichier.

## Contribuer

Votre aide sur REA est la bienvenue ! [Ouvrez une issue](https://github.com/morluto/rea/issues)
pour signaler un bug ou proposer une fonctionnalité, ou
[envoyez une pull request](https://github.com/morluto/rea/pulls) pour améliorer
le code ou la documentation. Consultez [CONTRIBUTING.md](../../CONTRIBUTING.md)
pour l'environnement de développement et les vérifications, et le
[guide des tests](../development/testing.md) pour les procédures de
vérification.

Merci à toutes les personnes qui utilisent REA, signalent des bugs, testent les
builds et contribuent des correctifs.

<a href="https://rea.tools/fr/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Personnes ayant contribué à REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Historique des étoiles GitHub de REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Avertissement

Consultez [DISCLAIMER.md](../../DISCLAIMER.md) pour les consignes d'utilisation
responsable.

La position du projet sur l'utilisation illégale ou non autorisée couvre toutes
les versions, tous les canaux de distribution et toutes les plateformes de REA ;
chaque copie conserve les licences qui s'y appliquent.

REA est destiné à la recherche, à l'éducation, à l'interopérabilité, à la
préservation logicielle et à l'analyse de logiciels que vous possédez ou êtes
autorisé à examiner, dans le respect de la loi.

## Licence

[MIT](../../LICENSE)

Le code écrit pour REA est distribué sous licence MIT. Les éléments tiers
conservent leurs propres licences et mentions de droits d'auteur ; consultez les
[mentions relatives aux tiers](../../THIRD_PARTY_NOTICES.md) pour l'inventaire
des dépendances, les textes de licence conservés et les conditions des outils
externes.

**Vous devez obtenir légalement les outils commerciaux et être autorisé à les
utiliser**, notamment IDA Pro / les décompilateurs Hex-Rays, Hopper et JEB,
conformément à leurs licences. REA n'accorde aucune licence, clé ni droit
d'activation pour ces outils. Les versions d'essai et de démonstration restent
soumises aux conditions de leurs éditeurs, y compris les restrictions portant
sur les utilisateurs, les fonctionnalités, l'automatisation et le partage des
résultats. Les copies piratées, les clés volées, le partage non autorisé de clés
et le contournement des restrictions de licence ne sont pas autorisés. Ces
consignes ne modifient ni la licence MIT ni les licences tierces.
