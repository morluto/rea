<div align="center">

[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md)
· [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · **বাংলা**

# REA: Reverse Engineer Anything

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything লোগো" width="240">

### বাইনারি, অ্যাপ্লিকেশন ও রানটাইম আচরণ জুড়ে রিভার্স ইঞ্জিনিয়ারিংয়ের জন্য একটি MCP।

**পছন্দের কোনো ফিচার দেখেছেন? সেটি কীভাবে কাজ করে বুঝে নিন, একেবারে বাইনারি স্তর পর্যন্ত।**

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Monthly npm downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT লাইসেন্স](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

[দ্রুত শুরু](#quick-start) · [কেস স্টাডি](https://rea.tools/bn/showcase/)

<a href="https://rea.tools/bn/"><img alt="REA-র ওয়েবসাইট দেখুন" src="https://img.shields.io/badge/Visit%20our%20website-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.com/invite/GkcryMnJDM"><img alt="Discord-এ REA কমিউনিটিতে যোগ দিন" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X-এ REA-কে ফলো করুন" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

[REA কীভাবে কাজ করে](#how-rea-works) · [কী কী বিশ্লেষণ করা যায়](#what-you-can-analyze) · [RL এনভায়রনমেন্ট তৈরি](#build-rl-environments) · [প্রায়ই জিজ্ঞাসিত প্রশ্ন](#faq) · [ডকুমেন্টেশন](#documentation)

<code>npx rea-agents setup</code>

</div>

> [!IMPORTANT]
> REA নিন [morluto/rea](https://github.com/morluto/rea),
> [rea.tools](https://rea.tools/) অথবা [npm প্যাকেজ rea-agents](https://www.npmjs.com/package/rea-agents) থেকে।
> ইনস্টলেশন ও রিলিজের লিঙ্কগুলো এই অফিশিয়াল উৎস থেকেই অনুসরণ করুন।
> একই রকম নামের রিপোজিটরি বা কপি করা README প্রমাণ করে না যে কোনো ডাউনলোড অফিশিয়াল।

<div align="center">

<br />

<img src="../assets/rea-hopper-analysis.png" alt="একটি নেটিভ বাইনারি পরীক্ষা করার সময় REA Hopper-এ তার বিশ্লেষণ-ব্রিজ চালু করছে" width="1200" />

<br /><br />

<table aria-label="REA কমিউনিটি">
<tr>
<td align="center" width="360">
  <a href="https://discord.gg/GkcryMnJDM">
    <img src="../assets/discord.svg" height="42" alt="Discord" /><br />
    <strong>রিভার্স ইঞ্জিনিয়ারিং কমিউনিটিতে যোগ দিন</strong>
  </a><br />
  <sub>Discord · প্রশ্নোত্তর · আপনার কাজ দেখান</sub>
</td>
<td align="center" width="360">
  <a href="https://x.com/intent/follow?screen_name=reatools">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="../assets/x-dark.svg" />
      <img src="../assets/x.svg" height="42" alt="X" />
    </picture><br />
    <strong>X-এ REA-কে ফলো করুন</strong>
  </a><br />
  <sub>@reatools · রিলিজ · কেস স্টাডি</sub>
</td>
</tr>
</table>

<br />

</div>

---

কোনো অ্যাপে এমন একটি ফিচার দেখেছেন, যা নিজের প্রোডাক্টে চান? আপনার এজেন্টকে REA দিয়ে সেটি খুঁটিয়ে দেখতে বলুন। সোর্স কোড ছাড়াই সে অ্যাপটি পরীক্ষা করতে, ফিচারটি কীভাবে কাজ করে ব্যাখ্যা করতে, প্রমাণ দেখাতে এবং আপনার প্রজেক্টের জন্য একটি সংস্করণ বানাতে পারে।

REA আপনার এজেন্টকে নেটিভ বাইনারি, JavaScript ও Electron অ্যাপ, .NET অ্যাসেম্বলি এবং ওয়েবসাইট পরীক্ষার টুলের সঙ্গে যুক্ত করে। একই টুল আপনি টার্মিনাল থেকেও ব্যবহার করতে পারেন। বিশ্লেষণ লোকালি চলে, আর ফলাফলে প্রতিটি সিদ্ধান্তের পেছনের প্রমাণ ও সীমাবদ্ধতা থাকে।

সেটআপ আপনার এজেন্টে REA নিবন্ধন করে এবং মানানসই ওয়ার্কফ্লো-নির্দেশনা ইনস্টল করে। নেটিভ বিশ্লেষণে আগে থেকে থাকা Hopper, Ghidra, IDA বা Kuna ইনস্টলেশন ব্যবহার করা যায়; আপনার অনুমোদন পেলে সেটআপ ঐচ্ছিকভাবে Hopper ইনস্টল করতে পারে। স্ট্যাটিক JavaScript বিশ্লেষণে কোনো নেটিভ বিশ্লেষণ ইঞ্জিন লাগে না।

<a id="quick-start"></a>

## দ্রুত শুরু

**[rea.tools-এ শুরু করুন](https://rea.tools/bn/get-started/)**

### আপনার এজেন্ট যুক্ত করুন (MCP)

[Node.js ও npm](../reference/supported-targets.md) ইনস্টল করা থাকলে, যে প্রজেক্ট বিশ্লেষণ করতে চান তার বাইরের একটি বিশ্বস্ত ফোল্ডার থেকে এটি চালান।

```bash
npx rea-agents setup
```

আপনার এজেন্ট বেছে নিন, সেটআপ পরিকল্পনা দেখে অনুমোদন দিন। সেটআপ আপনার
আগের কনফিগারেশনের ব্যাকআপ রাখে এবং REA-র MCP সংযোগ ও অনুসন্ধান স্কিল
যোগ করে। তারপর আপনার এজেন্ট রিস্টার্ট করুন।

[ইনস্টলেশন গাইড](../getting-started/installation.md)

আপনার এজেন্টকে এভাবে বলে দেখুন:

```text
Notes অ্যাপে সার্চ কীভাবে কাজ করে তা বুঝে নিন, আমাকে প্রমাণ দেখান, এবং আমার
প্রজেক্টের জন্য একই রকম একটি ফিচার বানিয়ে দিন।
```

Notes-এর জায়গায় আপনার টার্গেট অ্যাপ এবং যে ফিচারটি বুঝতে চান সেটি দিন।

### টার্মিনাল থেকে REA ব্যবহার করুন (CLI)

এক্সট্র্যাক্ট করা একটি JavaScript/Electron অ্যাপ ফোল্ডার বা ASAR আর্কাইভ পরীক্ষা করুন:

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --json
```

ফলাফলে থাকে মডিউল, ইমপোর্ট, Electron-এর সীমানা ও সেগুলোর প্রমাণ।
পাথের জায়গায় আপনার টার্গেট দিন, যেমন Windows-এ `"D:/apps/example"`।

নিয়মিত ব্যবহারের জন্য `rea` কমান্ড ইনস্টল করতে:

```bash
npm install --global rea-agents
rea --help
```

নেটিভ বিশ্লেষণের জন্য আগে একটি বিশ্লেষণ টুল কনফিগার করুন।
[CLI ও Evidence গাইডে](../getting-started/cli.md) বিশ্লেষণ টুল বাছাই,
নেটিভ কমান্ড, স্ন্যাপশট ও স্ক্রিপ্টিং আলোচনা করা হয়েছে।

[Linux-এর পূর্বশর্ত](../getting-started/installation.md#linux-owned-process-prerequisite)

<a id="update-rea"></a>

### REA আপডেট করুন

`npm install --global` বা `bun add --global` দিয়ে ইনস্টল করা CLI-এর জন্য:

```bash
rea update
```

`npx` ব্যবহার করলে আপনার এজেন্টের সেটআপ নতুন করুন এভাবে:

```bash
npx rea-agents@latest setup
```

[আপডেট ও আনইনস্টল](../getting-started/installation.md#diagnose-update-and-remove)

<a id="showcases"></a>

## কেস স্টাডি

<a href="https://rea.tools/showcase/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/rea-showcases-dark.svg" />
    <img alt="DX-Ball-এর স্টেরিও প্যানিং, Notion-এর ক্লিপবোর্ড ব্রিজ এবং TH04-এর বুলেট বলয় নিয়ে কেস স্টাডির চিত্র" src="../assets/rea-showcases.svg" />
  </picture>
</a>

<table>
<tbody>
<tr><td>
<h3>DX-Ball: একটি স্টেরিও-প্যানিং হিসাব পুনর্গঠন করুন</h3>
<p>x86 ইনস্ট্রাকশন থেকে সেই হেল্পার ফাংশনটি উদ্ধার করুন, যা একটি অবস্থানকে
স্টেরিও প্যানিংয়ে পরিণত করে, এবং C পুনর্গঠনটি মূল x86-এর 3,205টি কেস ও
ফাংশনের কম্পাইল করা 63টি বাইটের বিপরীতে যাচাই করুন।</p>
<p><a href="https://rea.tools/showcase/dx-ball/">কেস স্টাডি পড়ুন</a> ·
<a href="https://github.com/N0zoM1z0/dx-ball">পুনর্গঠনের রিপোজিটরি</a></p>
</td></tr>
<tr><td>
<h3>Notion: Electron-এর ক্লিপবোর্ড ব্রিজ অনুসরণ করুন</h3>
<p>রেন্ডারারের ক্লিপবোর্ড API-কে প্রিলোড ও IPC হয়ে মূল প্রসেস পর্যন্ত অনুসরণ করুন
এবং দেখুন Notion কীভাবে সমৃদ্ধ ক্লিপবোর্ড ডেটা সামলায়।</p>
<p><a href="https://rea.tools/showcase/notion/">কেস স্টাডি পড়ুন</a></p>
</td></tr>
<tr><td>
<h3>TH04: DOS-এ বুলেট বলয়ের হিসাব উদ্ধার করুন</h3>
<p>PC-98 গেমটির 16-bit ইনস্ট্রাকশন থেকে নির্দিষ্ট ও তাক করা কোণের হিসাব
উদ্ধার করুন এবং পুনর্গঠিত C++ পুরোনো কম্পাইলারের আউটপুটের সঙ্গে
তুলনা করুন।</p>
<p><a href="https://rea.tools/showcase/th04/">কেস স্টাডি পড়ুন</a> ·
<a href="https://github.com/N0zoM1z0/th04">পুনর্গঠনের রিপোজিটরি</a></p>
</td></tr>
</tbody>
</table>

REA দিয়ে আকর্ষণীয় কিছু করেছেন? আমরা দেখতে খুবই আগ্রহী। একটি
[issue](https://github.com/morluto/rea/issues) বা
[pull request](https://github.com/morluto/rea/pulls)-এ আপনার কেসটি শেয়ার করুন:
টার্গেট, আপনার প্রশ্ন, REA কীভাবে সাহায্য করেছে এবং আপনি কী পেয়েছেন।

<a id="how-rea-works"></a>

## REA কীভাবে কাজ করে

আপনার এজেন্ট MCP-এর মাধ্যমে REA ব্যবহার করে একটি টার্গেট খুঁটিয়ে দেখে এবং প্রাসঙ্গিক কোড অনুসরণ করে।
REA যে প্রমাণ ফেরত দেয় তা দিয়ে সে পরের প্রশ্ন করতে, আচরণ ব্যাখ্যা করতে
অথবা একটি ইমপ্লিমেন্টেশন বানিয়ে টেস্ট করতে পারে। CLI একই ওয়ার্কফ্লো ব্যবহার করে।

![REA দিয়ে অনুসন্ধানের ধারা: আপনার এজেন্ট একটি লোকাল টার্গেট নিয়ে প্রশ্ন করে, REA বিশ্লেষণ টুল দিয়ে সেটি খুঁটিয়ে দেখে ও ট্রেস করে, আর এজেন্ট ফেরত আসা কোড, রেফারেন্স ও অজানা বিষয়গুলো দিয়ে ব্যাখ্যা, ইমপ্লিমেন্ট ও টেস্ট করে।](../../website/public/assets/figures/rea-investigation-flow.svg)

[চিত্রটি পূর্ণ আকারে খুলুন](../../website/public/assets/figures/rea-investigation-flow.svg)।

<a id="current-status"></a>

<a id="what-you-can-analyze"></a>

## কী কী বিশ্লেষণ করা যায়

নেটিভ বাইনারি · JavaScript / Electron · ওয়েবসাইট · .NET অ্যাসেম্বলি · Android অ্যাপ · ফার্মওয়্যার · রানটাইম ও নেটওয়ার্ক কার্যকলাপ

[সমর্থিত টার্গেট ও প্রয়োজনীয়তা](../reference/supported-targets.md)

<a id="choosing-a-deep-analysis-provider"></a>

[গভীর বিশ্লেষণের জন্য একটি বিশ্লেষণ টুল বেছে নেওয়া](../reference/supported-targets.md#choosing-a-deep-analysis-provider)

<a id="build-rl-environments"></a>

## RL এনভায়রনমেন্ট তৈরি করুন

একটি রেকর্ড করা ওয়েব সেশন বা একটি Linux ডেস্কটপ অ্যাপ থেকে একটি লোকাল এনভায়রনমেন্ট তৈরি করুন, যাতে একটি এজেন্ট কোনো কাজ অনুশীলন করতে এবং ফলাফল যাচাই করতে পারে।

[REA দিয়ে একটি RL এনভায়রনমেন্ট তৈরি করুন](https://rea.tools/guides/rl-environments/)

<a id="faq"></a>

## প্রায়ই জিজ্ঞাসিত প্রশ্ন

<details>
<summary><strong>কোন এজেন্টগুলো REA ব্যবহার করতে পারে?</strong></summary>

লোকাল MCP সার্ভার সমর্থন করে এমন যেকোনো এজেন্ট। সেটআপ
[সমর্থিত এজেন্টগুলো](../getting-started/installation.md#supported-agents) কনফিগার করে; অন্য ক্লায়েন্টরা
[ম্যানুয়াল MCP নিবন্ধন](../getting-started/installation.md#mcp-registry) ব্যবহার করতে পারে।

</details>

<details>
<summary><strong>আমার কি Hopper, Ghidra, IDA বা Kuna লাগবে?</strong></summary>

টার্গেট ও অপারেশনের ওপর নির্ভর করে গভীর নেটিভ বিশ্লেষণে এগুলোর একটি
ব্যবহার হয়। স্ট্যাটিক JavaScript ও .NET পরীক্ষা নেটিভ বিশ্লেষণ ইঞ্জিন
ছাড়াই কাজ করে। অনুমোদন পেলে সেটআপ Hopper ইনস্টল করতে পারে; Ghidra, IDA ও Kuna-র জন্য
আপনার আগে থেকে থাকা ইনস্টলেশন ব্যবহার করুন। দেখুন [বিশ্লেষণ টুল সেট আপ](../getting-started/installation.md#hopper)।

</details>

<details>
<summary><strong>আমাকে কি আগে Hopper চালু করতে হবে?</strong></summary>

কোনো অপারেশনে দরকার হলেই REA Hopper চালু করে। macOS-এ প্রথমবার চালুর সময়
একটি উইন্ডো ডেমো মোড বেছে নিতে বা আপনার লাইসেন্স সক্রিয় করতে বলতে পারে। প্রথম
CLI/MCP অপারেশন বা স্বয়ংক্রিয় কাজের আগে একই ইউজার সেশনে সেই ধাপটি শেষ
করুন। দরকার হলে Hopper নিজে খুলুন।
দেখুন [Hopper চালু করা ও সমস্যা সমাধান](../getting-started/installation.md#launcher-paths-and-troubleshooting)।

</details>

<details>
<summary><strong>skills.sh থেকে স্কিল ইনস্টল করলে কী হয়?</strong></summary>

স্কিলটি আপনার এজেন্টকে অনুসন্ধানের নির্দেশনা দেয়। REA-র MCP সার্ভার নিবন্ধন করতে
এবং মানানসই নির্দেশনা ইনস্টল করতে `npx rea-agents setup` ব্যবহার করুন,
তারপর আপনার এজেন্ট রিস্টার্ট করুন। দেখুন [শুধু স্কিল ইনস্টল করা](../getting-started/installation.md#skill-only-installation)।

</details>

<details>
<summary><strong>REA কী ধরনের কোড ফেরত দেয়?</strong></summary>

নেটিভ বিশ্লেষণ সিউডোকোড ও অ্যাসেম্বলি ফেরত দেয়। JavaScript/Electron বিশ্লেষণ
মডিউল ও তাদের পারস্পরিক সম্পর্ক উদ্ধার করে। আপনার এজেন্ট এই তথ্য
দিয়ে একটি ইমপ্লিমেন্টেশন লেখে ও টেস্ট করে;
[কেস স্টাডিগুলোতে](#showcases) সম্পূর্ণ উদাহরণ আছে।

</details>

<details>
<summary><strong>REA কি আমার অ্যাপ আপলোড করে?</strong></summary>

REA লোকালি টার্গেট বিশ্লেষণ করে। টুলের ফলাফল পায় আপনার এজেন্ট, আর এর
মডেল প্রোভাইডারের নিজস্ব ডেটা নীতি আছে।

</details>

<details>
<summary><strong>বাগ পেলে কী করব?</strong></summary>

আগে আপডেট করুন; সাম্প্রতিক রিলিজে হয়তো সমস্যাটি ইতিমধ্যে ঠিক হয়ে গেছে।

`npm install --global` বা `bun add --global` দিয়ে ইনস্টল করা CLI-এর জন্য:

```bash
rea update
```

`npx` দিয়ে করা এজেন্ট সেটআপের জন্য:

```bash
npx rea-agents@latest setup
```

এজেন্ট ব্যবহার করলে [আবার সেটআপ চালান](#update-rea)
এবং এজেন্টটি রিস্টার্ট করুন। একই কাজ আবার চেষ্টা করুন। সমস্যা থেকে গেলে
আপনার REA সংস্করণ, টার্গেটের ধরন, সমস্যাটি আবার ঘটানোর ধাপ ও এরর আউটপুটসহ
[একটি issue খুলুন](https://github.com/morluto/rea/issues)।

</details>

<a id="documentation"></a>

## ডকুমেন্টেশন

ওয়েবসাইটের [ধাপে ধাপে গাইডগুলো](https://rea.tools/guides/) দিয়ে শুরু করুন।
সুনির্দিষ্ট অপশন, প্রয়োজনীয়তা ও ফলাফলের কন্ট্র্যাক্টের জন্য:

- [ইনস্টলেশন ও সেটআপ](../getting-started/installation.md): এজেন্ট নিবন্ধন, বিশ্লেষণ টুল কনফিগার, আপডেট ও আনইনস্টল।
- [প্রস্তুতি ও সমস্যা সমাধান](../getting-started/installation.md#check-readiness-for-your-task): একটি এজেন্ট বা বিশ্লেষণ ইঞ্জিনের সমস্যা নির্ণয়।
- [CLI ও Evidence](../getting-started/cli.md): কমান্ড, বিশ্লেষণ টুল বাছাই, স্ন্যাপশট, ইমপোর্ট/এক্সপোর্ট ও এক্সিট স্ট্যাটাস।
- [MCP কন্ট্র্যাক্ট](../reference/mcp-contracts.md) ও [এজেন্টের জন্য প্রম্পট](../getting-started/mcp-prompts.md): টুলের ফলাফল, সেশন ও নির্দেশিত অনুসন্ধান।
- [টুল ক্যাটালগ](../reference/mcp-contracts.md#generated-catalog): টুল, বিশ্লেষণ টুল ও CLI কমান্ডের স্বয়ংক্রিয়ভাবে তৈরি তালিকা।

নিরাপত্তা-দুর্বলতা জানান [SECURITY.md](../../SECURITY.md)-এর মাধ্যমে।

## কমিউনিটি ও সহায়তা

- **Discord** — 50,000-এরও বেশি রিভার্স ইঞ্জিনিয়ার ও নির্মাতার আমাদের উৎসাহী কমিউনিটিতে প্রশ্ন করুন এবং আপনার অনুসন্ধান শেয়ার করুন! [![Discord](https://img.shields.io/badge/Join%20Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/GkcryMnJDM)
- **Twitter / X** — আপডেট ও ঘোষণার জন্য [@reatools](https://x.com/reatools)-কে ফলো করুন।
- **মতামত ও আইডিয়া** — নতুন কোনো ফিচার বা ফাইল ফরম্যাটের সমর্থন চান? [GitHub](https://github.com/morluto/rea/issues) বা [Discord](https://discord.gg/GkcryMnJDM)-এ আমাদের জানান।

## স্টারের ইতিহাস

🎉 **GitHub-এ 400,000 স্টার — ধন্যবাদ!**

যাঁরা REA ব্যবহার করেন, বাগ রিপোর্ট করেন, ফিচারের প্রস্তাব দেন, বিল্ড টেস্ট করেন
এবং ফিক্স দিয়ে অবদান রাখেন, তাঁদের সবাইকে ধন্যবাদ।

<a href="https://rea.tools/bn/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA-র অবদানকারীরা" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="GitHub-এ REA-র স্টারের ইতিহাস" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## অবদান রাখুন

REA-তে আপনার সাহায্যকে আমরা খুবই মূল্য দিই! বাগ রিপোর্ট বা ফিচারের প্রস্তাব দিতে
[একটি issue খুলুন](https://github.com/morluto/rea/issues), অথবা কোড বা
ডকুমেন্টেশন উন্নত করতে
[একটি pull request পাঠান](https://github.com/morluto/rea/pulls)।

ডেভেলপমেন্ট এনভায়রনমেন্ট সেটআপ ও যাচাইয়ের জন্য [CONTRIBUTING.md](../../CONTRIBUTING.md)
এবং যাচাইয়ের ধরনগুলোর জন্য [টেস্টিং গাইড](../development/testing.md) দেখুন।

## দায়মুক্তি

দায়িত্বশীল ব্যবহারের নির্দেশনার জন্য [DISCLAIMER.md](../../DISCLAIMER.md) দেখুন।

অবৈধ বা অননুমোদিত ব্যবহার নিয়ে প্রজেক্টের অবস্থান REA-র সব
সংস্করণ, বিতরণ চ্যানেল ও প্ল্যাটফর্মের ক্ষেত্রে প্রযোজ্য; প্রতিটি কপিতে
প্রযোজ্য লাইসেন্সগুলো বহাল থাকে।

REA বৈধ গবেষণা, শিক্ষা, আন্তঃকার্যক্ষমতা, সফটওয়্যার সংরক্ষণ
এবং আপনার মালিকানাধীন বা পরীক্ষার অনুমতি আছে এমন সফটওয়্যার
বিশ্লেষণের জন্য।

## লাইসেন্স

[MIT](../../LICENSE)

REA-র জন্য লেখা কোড MIT লাইসেন্সের অধীনে। তৃতীয় পক্ষের উপকরণ তাদের
নিজস্ব লাইসেন্স ও কপিরাইট নোটিশ বজায় রাখে; নির্ভরতার তালিকা, সংরক্ষিত
লাইসেন্স-টেক্সট ও বাইরের টুলের শর্তাবলির জন্য
[তৃতীয় পক্ষের নোটিশ](../../THIRD_PARTY_NOTICES.md) দেখুন।

**বাণিজ্যিক টুলগুলো আপনাকে বৈধভাবে সংগ্রহ করতে হবে এবং ব্যবহারের অনুমতি থাকতে হবে**,
যার মধ্যে আছে IDA Pro / Hex-Rays ডিকম্পাইলার, Hopper ও JEB, তাদের
প্রযোজ্য লাইসেন্স অনুযায়ী। REA এই টুলগুলোর কোনো লাইসেন্স, কী বা
অ্যাক্টিভেশনের অধিকার দেয় না। ট্রায়াল ও ডেমো সংস্করণ নির্মাতার শর্তের অধীনেই
থাকে, যার মধ্যে আছে ব্যবহারকারী, ফিচার, অটোমেশন ও আউটপুট শেয়ারের
সীমাবদ্ধতা। ক্র্যাক করা কপি, চুরি করা কী, কী-এর অননুমোদিত শেয়ার এবং
লাইসেন্সের সীমাবদ্ধতা এড়ানো অনুমোদিত নয়। এই নির্দেশনাগুলো
MIT লাইসেন্স বা তৃতীয় পক্ষের লাইসেন্সে কোনো পরিবর্তন আনে না।
