<div align="center">

<img src="../assets/rea-logo.png" alt="Λογότυπο REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**Βρήκες μια λειτουργία που σου αρέσει; Μάθε πώς λειτουργεί, μέχρι το επίπεδο του δυαδικού κώδικα.**

Ρώτησε τον agent σου για μια εφαρμογή, ένα παιχνίδι ή έναν ιστότοπο. Το REA τού επιτρέπει να κοιτάξει μέσα,<br />
να εξηγήσει πώς λειτουργεί μια δυνατότητα, να δείξει τα τεκμήρια και να φτιάξει μια εκδοχή της για το έργο σου.

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Μηνιαίες λήψεις στο npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Άδεια MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · **Ελληνικά** · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/el/get-started/"><img alt="Ξεκίνα" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Έλα μαζί μας στο Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Ακολούθησε το REA στο X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Ο agent σου ρωτά το REA τι κάνει το /usr/bin/true. Το REA το ανοίγει στο Hopper, βρίσκει το σημείο εισόδου στο 0x100000368 και δείχνει τις δύο εντολές: mov w0, #0x0 και ret. Το πρόγραμμα αναφέρει επιτυχία και τερματίζει." width="1000" />

<sub>Το REA ανοίγει ένα πραγματικό πρόγραμμα στο Hopper για έναν agent. Η απάντηση συνοδεύεται από τις εντολές στις οποίες βασίζεται.</sub>

</div>

## Τι κάνει το REA

Είδες σε μια εφαρμογή μια λειτουργία που θα ήθελες στο δικό σου προϊόν; Ζήτησε
από τον agent σου να τη διερευνήσει με το REA. Μπορεί να εξετάσει την εφαρμογή
χωρίς τον πηγαίο κώδικά της, να εξηγήσει πώς λειτουργεί η δυνατότητα, να δείξει
τα τεκμήρια και να φτιάξει μια εκδοχή της για το έργο σου.

Το REA συνδέει τον agent σου με εργαλεία εξέτασης δυαδικών αρχείων με κώδικα
μηχανής, εφαρμογών JavaScript και Electron, assemblies .NET και ιστοτόπων.
Μπορείς να χρησιμοποιήσεις τα ίδια εργαλεία και από το τερματικό σου. Η ανάλυση
γίνεται στον υπολογιστή σου και τα αποτελέσματα περιλαμβάνουν τα τεκμήρια και
τους περιορισμούς πίσω από κάθε συμπέρασμα.

## Ξεκίνα

**[Ακολούθησε τον οδηγό εγκατάστασης στο rea.tools](https://rea.tools/el/get-started/)**.
Σε καθοδηγεί βήμα βήμα για τον υπολογιστή και τον agent σου, και σου δίνει ένα
μήνυμα που μπορείς να επικολλήσεις ώστε ο agent σου να εγκαταστήσει το REA για
σένα.

Δεν έχετε χρησιμοποιήσει ποτέ βοηθό ΤΝ; Ξεκινήστε με τον [οδηγό για αρχάριους](https://rea.tools/el/guides/new-to-ai-agents/). Ο όρος σάς είναι καινούργιος; Διαβάστε [τι είναι η αντίστροφη μηχανική](https://rea.tools/el/guides/what-is-reverse-engineering/).

Αφού εγκαταστήσεις το [Node.js](https://rea.tools/el/get-started/#install-node),
εκτέλεσε αυτή την εντολή από έναν έμπιστο φάκελο έξω από το έργο που θέλεις να
αναλύσεις:

```bash
npx rea-agents setup
```

Διάλεξε τον agent σου, ενέκρινε το σχέδιο εγκατάστασης και μετά επανεκκίνησε τον
agent σου. Η εγκατάσταση κρατά πρώτα αντίγραφο ασφαλείας των υπαρχουσών ρυθμίσεών
σου. Η ανάλυση κώδικα μηχανής μπορεί να χρησιμοποιήσει το Hopper, το Ghidra, το
IDA ή το Kuna αν έχεις κάποιο από αυτά· η εγκατάσταση μπορεί να εγκαταστήσει το
Hopper για σένα, αφού σε ρωτήσει. Μετά δοκίμασε
[την πρώτη σου διερεύνηση](https://rea.tools/el/first-investigation/).

Για να ενημερώσεις αργότερα, εκτέλεσε ξανά `npx rea-agents@latest setup` ή ζήτησε
από τον agent σου να ενημερώσει το REA. Κατέβασε το REA μόνο από αυτό το
αποθετήριο, το [rea.tools](https://rea.tools/el/) ή το
[πακέτο rea-agents στο npm](https://www.npmjs.com/package/rea-agents).

Η εγκατάσταση λειτουργεί με τους [υποστηριζόμενους agents](../getting-started/installation.md#supported-agents)·
άλλοι agents που υποστηρίζουν τοπικούς MCP servers μπορούν να χρησιμοποιήσουν τη
[μη αυτόματη καταχώριση](../getting-started/installation.md#mcp-registry). Ο
[οδηγός εγκατάστασης](../getting-started/installation.md) καλύπτει επίσης τις
ενημερώσεις και την αντιμετώπιση προβλημάτων.

## Παραδείγματα

Κάθε παράδειγμα ξεκινά με μία ερώτηση προς έναν agent. Διάβασε τη μελέτη
περίπτωσης για να δεις τα τεκμήρια που επέστρεψε το REA και πώς ελέγχθηκε το
αποτέλεσμα.

### Παιχνίδι με τον δεινόσαυρο: άλλαξε πόσο γρήγορα τρέχει

<a href="https://rea.tools/el/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Το ανακατασκευασμένο παιχνίδι με τον δεινόσαυρο στη μέση ενός άλματος, με ρυθμιστικό ταχύτητας, δίπλα στην απάντηση του agent: η ταχύτητα ξεκινά από 6 και αυξάνεται κατά 0,001 σε κάθε ενημέρωση, όσο είναι κάτω από 13." width="800" /></a>

Βρες τον κανόνα που κάνει το παιχνίδι να επιταχύνει και μετά φτιάξ' το ξανά με
ρυθμιστικό ταχύτητας.
[Παίξε το ανακατασκευασμένο παιχνίδι](https://rea.tools/el/examples/dino-lab/)

### Notion: ακολούθησε μια αντιγραφή από τη σελίδα μέχρι το πρόχειρο

<a href="https://rea.tools/el/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Η διαδρομή της ενέργειας αντιγραφής του Notion, από τη σελίδα μέσω του preload και της κύριας διεργασίας μέχρι το πρόχειρο του Electron, συνδεδεμένη μέσω του καναλιού notion:clipboard:write." width="800" /></a>

Δες βήμα βήμα πώς η εφαρμογή υπολογιστή του Notion αντιγράφει κείμενο και HTML,
με τον κώδικα σε κάθε βήμα.
[Διάβασε τη μελέτη περίπτωσης](https://rea.tools/el/showcase/notion/)

### Aegis: ξαναφτιάξε τους κωδικούς σύνδεσης μιας εφαρμογής Android

<a href="https://rea.tools/el/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Μια επίδειξη που μετατρέπει μια ώρα του ρολογιού σε διάστημα 30 δευτερολέπτων και σε εξαψήφιο κωδικό, δίπλα στην απάντηση του agent: η εφαρμογή συνδυάζει τον αριθμό του διαστήματος με το κλειδί του λογαριασμού." width="800" /></a>

Βρες πώς η εφαρμογή ταυτοποίησης Aegis δημιουργεί τους εξαψήφιους κωδικούς
σύνδεσης και μετά ξαναφτιάξε τον υπολογισμό με ένα ρολόι που μπορείς να
μετακινήσεις. [Διάβασε τη μελέτη περίπτωσης](https://rea.tools/el/showcase/aegis/)

### DX-Ball: ανάκτησε τη στερεοφωνική θέση του ήχου ενός παιχνιδιού

<a href="https://rea.tools/el/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Ο υπολογισμός της στερεοφωνικής θέσης ήχου του DX-Ball, από τη συνάρτηση στο 0x00406400 μέχρι συντηρούμενο κώδικα C, ελεγμένο σε 3.205 αρχικές περιπτώσεις." width="800" /></a>

Ανάκτησε πώς η θέση ενός τούβλου καθορίζει από πού ακούς το χτύπημα και έλεγξε
τον ανακατασκευασμένο κώδικα C απέναντι στο πρωτότυπο σε 3.205 περιπτώσεις.
[Διάβασε τη μελέτη περίπτωσης](https://rea.tools/el/showcase/dx-ball/) ·
[Αποθετήριο ανακατασκευής](https://github.com/N0zoM1z0/dx-ball)

### CTF: λύσε έναν έλεγχο flag

<a href="https://rea.tools/el/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Μία από τις μάσκες του ελέγχου flag που επιλέγει μία μόνο θέση, δίπλα στην απάντηση του agent: 26 μάσκες δίνουν 26 εξισώσεις και η λύση τους δίνει το flag." width="800" /></a>

Βρες τους ελέγχους στην πρόκληση masked squares του DownUnderCTF, μετάτρεψέ τους
σε εξισώσεις και επιβεβαίωσε το flag με το αρχικό πρόγραμμα.
[Διάβασε τη μελέτη περίπτωσης](https://rea.tools/el/showcase/ctf/)

### TH04: ανάκτησε τους δακτυλίους βλημάτων ενός παιχνιδιού DOS

<a href="https://rea.tools/el/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Δύο δακτύλιοι των 16 βλημάτων, ένας σταθερός και ένας που στοχεύει τον παίκτη, με απόσταση 16 μονάδων γωνίας μεταξύ τους." width="800" /></a>

Βρες πώς το παιχνίδι PC-98 τοποθετεί σε απόσταση έναν δακτύλιο βλημάτων και τον
στρέφει προς τον παίκτη.
[Διάβασε τη μελέτη περίπτωσης](https://rea.tools/el/showcase/th04/) ·
[Αποθετήριο ανακατασκευής](https://github.com/N0zoM1z0/th04)

### ReaCut — Εντοπισμός αναφορών στα πρόχειρα έργων του CapCut

Εντοπίστε πού το CapCut Desktop 9.8.0 αναφέρεται σε τοπικά αρχεία προχείρων. Η έρευνα
εντόπισε τα `draft_info.json` και `draft_content.json` στη βιβλιοθήκη του επεξεργαστή.
Το ReaCut καταγράφει τα ευρήματα του REA στη βιβλιοθήκη πρακτόρων της εφαρμογής. Η
επίδειξη του ReaCut δείχνει τη διαδικασία δημιουργίας υποτίτλων.
[Διαβάστε την έρευνα](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Δείτε την επίδειξη υποτίτλων](https://reacut.app/#agent) ·
[Αποθετήριο του ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Δείτε όλες τις μελέτες περίπτωσης](https://rea.tools/el/showcase/)

Χρησιμοποίησες το REA σε κάτι ενδιαφέρον; Μοιράσου το σε ένα
[issue](https://github.com/morluto/rea/issues) ή ένα
[pull request](https://github.com/morluto/rea/pulls) με τον στόχο, την ερώτησή
σου και τι ανακάλυψες.

## Πώς λειτουργεί το REA

1. **Ρωτάς** τον agent σου για μια εφαρμογή, ένα παιχνίδι ή έναν ιστότοπο στον
   υπολογιστή σου.
2. **Το REA κοιτάζει μέσα** για λογαριασμό του agent σου, με εργαλεία όπως το
   Hopper, το Ghidra ή το IDA, και βρίσκει τον κώδικα πίσω από τη λειτουργία.
3. **Ο agent σου διαβάζει τα τεκμήρια**: τον κώδικα, πού χρησιμοποιείται και τι
   παραμένει άγνωστο. Μπορεί να κάνει στο REA συμπληρωματικές ερωτήσεις.
4. **Ο agent σου αξιοποιεί όσα έμαθε** για να εξηγήσει τη λειτουργία ή για να
   φτιάξει και να δοκιμάσει μια εκδοχή της για το έργο σου.

Οι agents συνδέονται με το REA μέσω MCP, και το εργαλείο γραμμής εντολών εκτελεί
τα ίδια βήματα.

<a id="current-status"></a>

## Τι μπορείς να αναλύσεις

Το REA καλύπτει δυαδικά αρχεία με κώδικα μηχανής, εφαρμογές JavaScript και
Electron, ιστοτόπους, assemblies .NET, εφαρμογές Android, firmware, καθώς και
καταγεγραμμένη δραστηριότητα εκτέλεσης και δικτύου. Δες τους
[υποστηριζόμενους στόχους και τις απαιτήσεις](../reference/supported-targets.md)
και τους [οδηγούς](https://rea.tools/el/guides/).

Ο agent σου μπορεί επίσης να κοιτάξει μέσα σε ένα πρόγραμμα την ώρα που
εκτελείται, για παράδειγμα για να διαβάσει τη μνήμη του, με το Frida ή, σε
Linux, με το GDB ή το Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Για αποσυμπίληση κώδικα μηχανής, διάλεξε έναν πάροχο που υποστηρίζει τη μορφή
του στόχου σου και το λειτουργικό σύστημα του υπολογιστή σου. Δες την
[επιλογή παρόχου εις βάθος ανάλυσης](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Χρησιμοποιείτε ήδη Ghidra ή IDA; Δείτε [Ghidra ή IDA με βοηθό ΤΝ](https://rea.tools/el/guides/ghidra-ida-ai-agent/).

## Επίσης περιλαμβάνονται

- **Ένα εργαλείο γραμμής εντολών.** Εκτέλεσε την ίδια ανάλυση από το τερματικό
  σου, για παράδειγμα
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Δες τον [οδηγό CLI και Evidence](../getting-started/cli.md).
- **Περιβάλλοντα εξάσκησης για agents.** Φτιάξε ένα τοπικό αντίγραφο μιας
  καταγεγραμμένης συνεδρίας ιστού ή μιας εφαρμογής επιφάνειας εργασίας Linux,
  ώστε ένας agent να εξασκηθεί σε μια εργασία και να ελέγξει το αποτέλεσμά του.
  Δες το [Δημιουργία περιβάλλοντος RL](https://rea.tools/el/guides/rl-environments/).

## Ερωτήσεις

Αναρωτιέσαι αν χρειάζεσαι το Hopper, αν η εφαρμογή σου ανεβαίνει κάπου ή τι να
κάνεις όταν κάτι χαλάσει; Οι [Συχνές ερωτήσεις](https://rea.tools/el/faq/) έχουν
απαντήσεις, και είσαι πάντα ευπρόσδεκτος να ρωτήσεις στο
[Discord](https://discord.gg/GkcryMnJDM).

## Τεκμηρίωση

Ξεκίνα από τους [οδηγούς με ολοκληρωμένα παραδείγματα](https://rea.tools/el/guides/)
στον ιστότοπο. Για τις ακριβείς επιλογές, τις προϋποθέσεις και τις προδιαγραφές
των αποτελεσμάτων:

- [Εγκατάσταση και ρύθμιση](../getting-started/installation.md): καταχώριση agents, ρύθμιση παρόχων ανάλυσης, ενημερώσεις και απεγκατάσταση.
- [Έλεγχος ετοιμότητας και αντιμετώπιση προβλημάτων](../getting-started/installation.md#check-readiness-for-your-task): διάγνωση ενός agent ή μιας μηχανής ανάλυσης.
- [CLI και Evidence](../getting-started/cli.md): εντολές, επιλογή παρόχου, στιγμιότυπα, εισαγωγή/εξαγωγή και κωδικοί εξόδου.
- [Προδιαγραφές MCP](../reference/mcp-contracts.md) και [prompts για agents](../getting-started/mcp-prompts.md): αποτελέσματα εργαλείων, συνεδρίες και καθοδηγούμενες διερευνήσεις.
- [Κατάλογος εργαλείων](../reference/mcp-contracts.md#generated-catalog): αυτόματα παραγόμενος κατάλογος εργαλείων, παρόχων και εντολών CLI.

Ανάφερε ευπάθειες ακολουθώντας το [SECURITY.md](../../SECURITY.md).

## Κοινότητα

- **[Discord](https://discord.gg/GkcryMnJDM)**: κάνε ερωτήσεις και μοιράσου τι διερευνάς.
- **[X (@reatools)](https://x.com/reatools)**: νέες εκδόσεις και νέα παραδείγματα.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: ανάφερε ένα σφάλμα ή ζήτησε μια λειτουργία ή υποστήριξη για μια μορφή αρχείου.

## Συνεισφορά

Θα χαρούμε να βοηθήσεις στο REA! [Άνοιξε ένα issue](https://github.com/morluto/rea/issues)
για να αναφέρεις ένα σφάλμα ή να προτείνεις μια λειτουργία, ή
[στείλε ένα pull request](https://github.com/morluto/rea/pulls) για να
βελτιώσεις τον κώδικα ή την τεκμηρίωση. Δες το [CONTRIBUTING.md](../../CONTRIBUTING.md)
για τη ρύθμιση του περιβάλλοντος ανάπτυξης και τους ελέγχους, και τον
[οδηγό δοκιμών](../development/testing.md) για τις διαδικασίες επαλήθευσης.

Ευχαριστούμε όλους όσοι χρησιμοποιούν το REA, αναφέρουν σφάλματα, δοκιμάζουν
builds και συνεισφέρουν διορθώσεις.

<a href="https://rea.tools/el/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Όσοι συνεισφέρουν στο REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Ιστορικό αστεριών του REA στο GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Αποποίηση ευθύνης

Δες το [DISCLAIMER.md](../../DISCLAIMER.md) για οδηγίες υπεύθυνης χρήσης.

Η θέση του έργου σχετικά με την παράνομη ή μη εξουσιοδοτημένη χρήση ισχύει για
όλες τις εκδόσεις του REA, τα κανάλια διανομής και τις πλατφόρμες. Κάθε
αντίγραφο διατηρεί τις άδειες που το διέπουν.

Το REA προορίζεται για νόμιμη έρευνα, εκπαίδευση, διαλειτουργικότητα, διατήρηση
λογισμικού και ανάλυση λογισμικού που σου ανήκει ή για το οποίο έχεις άδεια
εξέτασης.

## Άδεια χρήσης

[MIT](../../LICENSE)

Ο κώδικας που έχει δημιουργηθεί για το REA διατίθεται με την άδεια MIT. Το υλικό
τρίτων διατηρεί τις δικές του άδειες και δηλώσεις πνευματικών δικαιωμάτων. Δες
τις [δηλώσεις για υλικό τρίτων](../../THIRD_PARTY_NOTICES.md) για τον κατάλογο
εξαρτήσεων, τα διατηρημένα κείμενα αδειών και τους όρους των εξωτερικών
εργαλείων.

**Πρέπει να αποκτήσεις νόμιμα τα εμπορικά εργαλεία και να έχεις δικαίωμα χρήσης
τους**, συμπεριλαμβανομένων των IDA Pro / Hex-Rays decompilers, Hopper και JEB,
σύμφωνα με τις αντίστοιχες άδειές τους. Το REA δεν παρέχει άδεια εργαλείου,
κλειδί ή δικαίωμα ενεργοποίησης. Οι δοκιμαστικές εκδόσεις και τα demos
εξακολουθούν να υπόκεινται στους όρους του προμηθευτή, συμπεριλαμβανομένων των
περιορισμών χρήστη, λειτουργιών, αυτοματοποίησης και κοινοποίησης αποτελεσμάτων.
Δεν επιτρέπονται σπασμένες εκδόσεις, κλεμμένα κλειδιά, μη εξουσιοδοτημένη
κοινοποίηση κλειδιών ή παράκαμψη περιορισμών αδειοδότησης. Αυτές οι οδηγίες δεν
τροποποιούν την άδεια MIT ή τις άδειες τρίτων.
