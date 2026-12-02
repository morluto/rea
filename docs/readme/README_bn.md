<div align="center">

[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md)
· [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · **বাংলা**

# REA: Reverse Engineer Anything

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything logo" width="240">

### বাইনারি, অ্যাপ্লিকেশন এবং রানটাইম আচরণ রিভার্স ইঞ্জিনিয়ারিংয়ের জন্য একটিই MCP।

**অ্যাপে কোনো ফিচার পছন্দ হয়েছে? বাইনারি স্তর পর্যন্ত বুঝে নিন এটি কীভাবে কাজ করে।**

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Monthly npm downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![Join the REA Discord](https://img.shields.io/badge/Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/GkcryMnJDM)
[![Follow REA on X](https://img.shields.io/badge/X-000000?style=flat-square&logo=x&logoColor=white)](https://x.com/reatools)
[![Supported platforms: macOS, Windows, and Linux](https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-4493F8?style=flat-square)](../getting-started/installation.md)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

**[ওয়েবসাইট](https://rea.tools/) · [গাইড](https://rea.tools/guides/) · [শোকেস](https://rea.tools/showcase/)**

<a href="https://discord.com/invite/GkcryMnJDM"><img alt="Join the REA community on Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Follow REA on X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

[দ্রুত শুরু](#দ্রুত-শুরু) · [উদাহরণ](#উদাহরণ) · [REA কীভাবে কাজ করে](#rea-কীভাবে-কাজ-করে) · [কী বিশ্লেষণ করতে পারবেন](#কী-বিশ্লেষণ-করতে-পারবেন) · [RL পরিবেশ তৈরি করুন](#rl-পরিবেশ-তৈরি-করুন) · [সাধারণ প্রশ্ন](#সাধারণ-প্রশ্ন) · [ডকুমেন্টেশন](#ডকুমেন্টেশন)

<code>npx rea-agents setup</code>

</div>

> [!IMPORTANT]
> REA সংগ্রহ করুন [morluto/rea](https://github.com/morluto/rea),
> [rea.tools](https://rea.tools/) অথবা [rea-agents npm প্যাকেজ](https://www.npmjs.com/package/rea-agents) থেকে।
> শুধু এই অফিসিয়াল উৎসগুলোর ইনস্টলেশন ও রিলিজ লিংক অনুসরণ করুন। একই রকম
> রিপোজিটরির নাম বা কপি করা README কোনো ডাউনলোডকে অফিসিয়াল প্রমাণ করে না।

<div align="center">

<br />

<img src="../assets/rea-hopper-analysis.png" alt="REA নেটিভ বাইনারি পরিদর্শনের সময় Hopper-এর ভিতরে তার বিশ্লেষণ সেতু চালু করছে" width="1200" />

<br /><br />

<table aria-label="REA কমিউনিটি">
<tr>
<td align="center" width="360">
  <a href="https://discord.gg/GkcryMnJDM">
    <img src="../assets/discord.svg" height="42" alt="Discord" /><br />
    <strong>রিভার্স ইঞ্জিনিয়ারিং কমিউনিটিতে যোগ দিন</strong>
  </a><br />
  <sub>Discord · প্রশ্নোত্তর · কাজ দেখান</sub>
</td>
<td align="center" width="360">
  <a href="https://x.com/intent/follow?screen_name=reatools">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="../assets/x-dark.svg" />
      <img src="../assets/x.svg" height="42" alt="X" />
    </picture><br />
    <strong>X-এ REA অনুসরণ করুন</strong>
  </a><br />
  <sub>@reatools · রিলিজ · শোকেস</sub>
</td>
</tr>
</table>

<br />

</div>

---

অ্যাপে এমন কোনো ফিচার দেখেছেন যা আপনার নিজের পণ্যে চান? আপনার এজেন্টকে REA দিয়ে সেটি অনুসন্ধান করতে বলুন। এটি সোর্স কোড ছাড়াই অ্যাপটি পরীক্ষা করতে, ফিচারটি কীভাবে কাজ করে তা ব্যাখ্যা করতে, প্রমাণ দেখাতে এবং আপনার প্রকল্পের জন্য একটি সংস্করণ তৈরি করতে পারে।

REA আপনার এজেন্টকে নেটিভ বাইনারি, JavaScript ও Electron অ্যাপ, .NET অ্যাসেম্বলি এবং ওয়েবসাইট পরিদর্শনের টুলের সঙ্গে যুক্ত করে। একই টুল টার্মিনাল থেকেও ব্যবহার করতে পারেন। বিশ্লেষণ স্থানীয়ভাবে চলে, এবং ফলাফলে প্রতিটি সিদ্ধান্তের পেছনের প্রমাণ ও সীমাবদ্ধতা থাকে।

সেটআপ আপনার এজেন্টে REA নিবন্ধন করে এবং সামঞ্জস্যপূর্ণ ওয়ার্কফ্লো নির্দেশনা ইনস্টল করে। নেটিভ বিশ্লেষণে আগে থেকে ইনস্টল করা Hopper, Ghidra, IDA বা Kuna ব্যবহার করা যায়; অনুমোদনসহ সেটআপ Hopper ইনস্টল করতে পারে। স্ট্যাটিক JavaScript বিশ্লেষণের জন্য কোনো নেটিভ বিশ্লেষণ ইঞ্জিন দরকার নেই।

## দ্রুত শুরু

**[rea.tools-এ শুরু করুন](https://rea.tools/bn/get-started/)** — অপারেটিং সিস্টেম, এজেন্ট এবং বিশ্লেষণ প্রোভাইডার অনুযায়ী ধাপে ধাপে নির্দেশনার জন্য।

### আপনার এজেন্ট সংযুক্ত করুন (MCP)

[Node.js এবং npm](../reference/supported-targets.md) ইনস্টল থাকলে, যে প্রকল্প বিশ্লেষণ করতে চান তার বাইরে কোনো বিশ্বস্ত ডিরেক্টরি থেকে এটি চালান।

```bash
npx rea-agents setup
```

আপনার এজেন্ট বেছে নিন, সেটআপ পরিকল্পনা দেখে অনুমোদন দিন, তারপর এজেন্ট রিস্টার্ট করুন। সেটআপ বিদ্যমান কনফিগারেশনের ব্যাকআপ রাখে এবং REA-এর MCP সংযোগ ও অনুসন্ধান স্কিল যোগ করে। সমর্থিত ক্লায়েন্ট, প্লাগইন, ম্যানুয়াল রেজিস্ট্রেশন এবং সমস্যা সমাধানের জন্য [ইনস্টলেশন গাইড](../getting-started/installation.md) দেখুন।

আপনার এজেন্টকে জিজ্ঞাসা করে দেখুন:

```text
Notes অ্যাপে সার্চ কীভাবে কাজ করে তা বুঝে নাও, প্রমাণ দেখাও, এবং
আমার প্রকল্পের জন্য একটি অনুরূপ ফিচার তৈরি করো।
```

Notes-এর জায়গায় আপনার লক্ষ্য অ্যাপ এবং আপনি যে ফিচারটি বুঝতে চান তা বসান।

### টার্মিনাল থেকে REA ব্যবহার করুন (CLI)

একটি এক্সট্র্যাক্ট করা JavaScript/Electron অ্যাপ ডিরেক্টরি বা ASAR পরিদর্শন করুন:

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --json
```

ফলাফলে মডিউল, ইমপোর্ট, Electron সীমানা এবং তাদের প্রমাণ থাকে। পথটির জায়গায় আপনার লক্ষ্য বসান, যেমন Windows-এ `"D:/apps/example"`।

নিয়মিত ব্যবহারের জন্য `rea` কমান্ড ইনস্টল করতে:

```bash
npm install --global rea-agents
rea --help
```

নেটিভ বিশ্লেষণের জন্য প্রথমে একটি প্রোভাইডার কনফিগার করুন। [CLI ও Evidence গাইড](../getting-started/cli.md)-এ প্রোভাইডার নির্বাচন, নেটিভ কমান্ড, স্ন্যাপশট ও স্ক্রিপ্টিংয়ের কথা আছে। Linux-এর পূর্বশর্তের জন্য [ইনস্টলেশন গাইড](../getting-started/installation.md#linux-owned-process-prerequisite) দেখুন।

### REA আপডেট করুন

গ্লোবাল npm বা Bun ইনস্টলেশনের জন্য আপডেটার চালান এবং এর সেটআপ নির্দেশনা অনুসরণ করুন।

```bash
rea update
```

`npx` ব্যবহার করলে নিচের কমান্ডে আপনার এজেন্ট সেটআপ রিফ্রেশ করুন:

```bash
npx rea-agents@latest setup
```

সেটআপ পরিবর্তনগুলো দেখে অনুমোদন দিন এবং আপনার এজেন্ট রিস্টার্ট করুন। আপনার এজেন্টকে REA আপডেট করতেও বলতে পারেন। প্যাকেজ রানার অপশন ও সমস্যা সমাধানের জন্য [আপডেট ও আনইনস্টল নির্দেশনা](../getting-started/installation.md#diagnose-update-and-remove) দেখুন।

## উদাহরণ

<a href="https://rea.tools/showcase/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/rea-showcases-dark.svg" />
    <img alt="DX-Ball সাউন্ড-প্যান, Notion ক্লিপবোর্ড-ব্রিজ এবং TH04 বুলেট-রিং শোকেসের চিত্র" src="../assets/rea-showcases.svg" />
  </picture>
</a>

<table>
<tbody>
<tr>
<td>
<h3>DX-Ball: সাউন্ড-প্যান গণনা পুনর্গঠন</h3>
<p>x86 নির্দেশনা থেকে অবস্থান-থেকে-প্যান হেল্পার উদ্ধার করুন এবং 3,205টি মূল-x86 কেস ও কম্পাইল করা ফাংশনের সব 63 বাইটের বিরুদ্ধে C পুনর্গঠন যাচাই করুন।</p>
<a href="https://rea.tools/showcase/dx-ball/">কেস স্টাডি পড়ুন</a> ·
<a href="https://github.com/N0zoM1z0/dx-ball">পুনর্গঠন রিপোজিটরি</a>
</td>
</tr>
<tr>
<td>
<h3>Notion: Electron ক্লিপবোর্ড ব্রিজ ট্রেস করুন</h3>
<p>রেন্ডারারের ক্লিপবোর্ড API preload ও IPC হয়ে মেইন প্রসেস পর্যন্ত অনুসরণ করুন এবং দেখুন Notion কীভাবে সমৃদ্ধ ক্লিপবোর্ড ডেটা সামলায়।</p>
<a href="https://rea.tools/showcase/notion/">কেস স্টাডি পড়ুন</a>
</td>
</tr>
<tr>
<td>
<h3>TH04: DOS বুলেট-রিং গণনা উদ্ধার করুন</h3>
<p>PC-98 গেমের 16-বিট নির্দেশনা থেকে নির্দিষ্ট ও লক্ষ্যভিত্তিক কোণ গণনা উদ্ধার করুন এবং পুনর্গঠিত C++ ঐতিহাসিক কম্পাইলার আউটপুটের সঙ্গে তুলনা করুন।</p>
<a href="https://rea.tools/showcase/th04/">কেস স্টাডি পড়ুন</a> ·
<a href="https://github.com/N0zoM1z0/th04">পুনর্গঠন রিপোজিটরি</a>
</td>
</tr>
</tbody>
</table>

যদি REA দিয়ে আকর্ষণীয় কিছু করেছেন, আমরা তা দেখতে চাই। আপনার কেস [issue](https://github.com/morluto/rea/issues) বা [pull request](https://github.com/morluto/rea/pulls)-এ শেয়ার করুন, যেখানে লক্ষ্য, আপনার প্রশ্ন, REA কীভাবে সাহায্য করেছে এবং আপনি কী পেয়েছেন তা থাকবে।

## REA কীভাবে কাজ করে

আপনার এজেন্ট MCP-এর মধ্য দিয়ে REA ব্যবহার করে একটি লক্ষ্য পরীক্ষা করে এবং সংশ্লিষ্ট কোড ট্রেস করে। REA যে প্রমাণ ফেরত দেয় তা ব্যবহার করে এটি ফলো-আপ প্রশ্ন করতে, আচরণ ব্যাখ্যা করতে বা একটি বাস্তবায়ন তৈরি ও পরীক্ষা করতে পারে। CLI একই ওয়ার্কফ্লো ব্যবহার করে।

![REA অনুসন্ধান প্রবাহ: আপনার এজেন্ট একটি লোকাল লক্ষ্য সম্পর্কে জিজ্ঞাসা করে, REA বিশ্লেষণ টুল দিয়ে তা পরীক্ষা ও ট্রেস করে, এবং এজেন্ট ফেরত পাওয়া কোড, রেফারেন্স ও অজানা বিষয় ব্যবহার করে ব্যাখ্যা, বাস্তবায়ন ও পরীক্ষা করে।](../../website/public/assets/figures/rea-investigation-flow.svg)

[পূর্ণ আকারের চিত্র খুলুন](../../website/public/assets/figures/rea-investigation-flow.svg)।

<a id="current-status"></a>

## কী বিশ্লেষণ করতে পারবেন

REA নেটিভ বাইনারি, JavaScript ও Electron অ্যাপ, ওয়েবসাইট, .NET অ্যাসেম্বলি, Android অ্যাপ, ফার্মওয়্যার এবং রেকর্ড করা রানটাইম ও নেটওয়ার্ক কার্যক্রম কভার করে।

[সমর্থিত লক্ষ্য ও প্রয়োজনীয়তা](../reference/supported-targets.md)

<a id="choosing-a-deep-analysis-provider"></a>

নেটিভ ডিকম্পাইলেশনের জন্য এমন একটি প্রোভাইডার বেছে নিন যা আপনার লক্ষ্য ফরম্যাট ও হোস্ট OS সমর্থন করে। দেখুন [গভীর বিশ্লেষণ প্রোভাইডার নির্বাচন](../reference/supported-targets.md#choosing-a-deep-analysis-provider)।

## RL পরিবেশ তৈরি করুন

রেকর্ড করা ওয়েব সেশন বা Linux ডেস্কটপ অ্যাপ থেকে একটি লোকাল পরিবেশ তৈরি করুন, যাতে একটি এজেন্ট কোনো কাজ অনুশীলন করে তার ফলাফল যাচাই করতে পারে। [REA দিয়ে RL পরিবেশ তৈরি করুন](https://rea.tools/guides/rl-environments/)।

## সাধারণ প্রশ্ন

<details>
<summary><strong>কোন কোন এজেন্ট REA ব্যবহার করতে পারে?</strong></summary>

যে কোনো এজেন্ট, যা লোকাল MCP সার্ভার সমর্থন করে। সেটআপ [সমর্থিত এজেন্টগুলো](../getting-started/installation.md#supported-agents) কনফিগার করে; অন্য ক্লায়েন্ট [ম্যানুয়াল MCP রেজিস্ট্রেশন](../getting-started/installation.md#mcp-registry) ব্যবহার করতে পারে।

</details>

<details>
<summary><strong>আমার কি নেটিভ বিশ্লেষণ ইঞ্জিন দরকার?</strong></summary>

গভীর নেটিভ বিশ্লেষণে লক্ষ্য ও অপারেশন অনুযায়ী Hopper, Ghidra, IDA বা Kuna ব্যবহৃত হয়। স্ট্যাটিক JavaScript ও .NET পরিদর্শন নেটিভ বিশ্লেষণ ইঞ্জিন ছাড়াই কাজ করে। সেটআপ অনুমোদনের পর Hopper ইনস্টল করতে পারে; Ghidra, IDA ও Kuna আপনার বিদ্যমান ইনস্টলেশন ব্যবহার করে। অপশন ও তাদের সমর্থিত লক্ষ্যের জন্য [প্রোভাইডার সেটআপ](../getting-started/installation.md#hopper) দেখুন।

</details>

<details>
<summary><strong>আমাকে কি আগে Hopper চালু করতে হবে?</strong></summary>

কোনো অপারেশনের প্রয়োজন হলে REA নিজেই Hopper চালু করে। macOS-এ প্রথম চালানোর সময় একটি ডায়ালগ দেখাতে পারে, যা ডেমো মোড বেছে নিতে বা লাইসেন্স সক্রিয় করতে বলে। আপনার প্রথম CLI/MCP অপারেশন বা মানুষের উপস্থিতি ছাড়াই চলা কাজের আগে একই ব্যবহারকারী সেশনে সেই প্রম্পটটি সম্পন্ন করুন। প্রয়োজনে Hopper ম্যানুয়ালি খুলুন। [Hopper স্টার্টআপ ও সমস্যা সমাধান](../getting-started/installation.md#launcher-paths-and-troubleshooting) দেখুন।

</details>

<details>
<summary><strong>skills.sh থেকে স্কিল ইনস্টল করলে কী হয়?</strong></summary>

স্কিলটি আপনার এজেন্টকে অনুসন্ধানের নির্দেশনা দেয়। REA-এর MCP সার্ভার নিবন্ধন করতে এবং সামঞ্জস্যপূর্ণ নির্দেশনা ইনস্টল করতে `npx rea-agents setup` ব্যবহার করুন, তারপর আপনার এজেন্ট রিস্টার্ট করুন। [শুধু স্কিল ইনস্টলেশন](../getting-started/installation.md#skill-only-installation) দেখুন।

</details>

<details>
<summary><strong>REA কী কোড ফেরত দেয়?</strong></summary>

নেটিভ বিশ্লেষণ সিউডোকোড ও অ্যাসেম্বলি ফেরত দেয়। JavaScript/Electron বিশ্লেষণ মডিউল ও তাদের সম্পর্ক উদ্ধার করে। আপনার এজেন্ট এই ফলাফল ব্যবহার করে একটি বাস্তবায়ন লেখে ও পরীক্ষা করে; [উদাহরণগুলো](#উদাহরণ) কাজ করা নমুনা দেয়।

</details>

<details>
<summary><strong>REA কি আমার অ্যাপ আপলোড করে?</strong></summary>

REA লক্ষ্য স্থানীয়ভাবে বিশ্লেষণ করে। আপনার এজেন্ট টুলের ফলাফল পায়, এবং তার মডেল প্রোভাইডারের নিজস্ব ডেটা নীতি রয়েছে।

</details>

<details>
<summary><strong>বাগে পড়লে আমার কী করা উচিত?</strong></summary>

প্রথমে আপডেট করুন; সাম্প্রতিক কোনো রিলিজে এটি ইতিমধ্যে ঠিক হয়ে থাকতে পারে।

`npm install --global` বা `bun add --global` দিয়ে ইনস্টল করা CLI-এর জন্য:

```bash
rea update
```

`npx` দিয়ে এজেন্ট সেটআপের জন্য:

```bash
npx rea-agents@latest setup
```

আপনি যদি এজেন্ট ব্যবহার করেন, তবে [সেটআপ রিফ্রেশ](#rea-আপডেট-করুন) সম্পন্ন করে এজেন্ট রিস্টার্ট করুন। একই কাজ আবার চেষ্টা করুন। সমস্যা থেকে গেলে আপনার REA সংস্করণ, লক্ষ্যের ধরন, পুনরুৎপাদনের ধাপ এবং ত্রুটির আউটপুটসহ [issue খুলুন](https://github.com/morluto/rea/issues)।

</details>

## ডকুমেন্টেশন

ওয়েবসাইটের [প্রায়োগিক গাইড](https://rea.tools/guides/) দিয়ে শুরু করুন। সঠিক অপশন, পূর্বশর্ত ও ফলাফল চুক্তির জন্য:

- [ইনস্টলেশন ও সেটআপ](../getting-started/installation.md): এজেন্ট নিবন্ধন, প্রোভাইডার কনফিগারেশন, আপডেট ও আনইনস্টল।
- [প্রস্তুতি ও সমস্যা সমাধান](../getting-started/installation.md#check-readiness-for-your-task): একটি এজেন্ট বা বিশ্লেষণ ইঞ্জিন নির্ণয় করুন।
- [CLI ও Evidence](../getting-started/cli.md): কমান্ড, প্রোভাইডার নির্বাচন, স্ন্যাপশট, ইমপোর্ট/এক্সপোর্ট এবং এক্সিট স্ট্যাটাস।
- [MCP চুক্তি](../reference/mcp-contracts.md) ও [এজেন্ট প্রম্পট](../getting-started/mcp-prompts.md): টুলের ফলাফল, সেশন এবং নির্দেশিত অনুসন্ধান।
- [টুল ক্যাটালগ](../reference/mcp-contracts.md#generated-catalog): টুল, প্রোভাইডার ও CLI কমান্ডের তৈরি তালিকা।

দুর্বলতা জানান [SECURITY.md](../../SECURITY.md)-এর মাধ্যমে।

## কমিউনিটি ও সহায়তা

- **Discord** — প্রশ্ন করুন এবং ৫০,০০০-এর বেশি রিভার্স ইঞ্জিনিয়ার ও নির্মাতার আমাদের উৎসাহী কমিউনিটির সঙ্গে আপনার অনুসন্ধান শেয়ার করুন! [![Join the REA Discord](https://img.shields.io/badge/Join%20Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/GkcryMnJDM)
- **Twitter / X** — আপডেট ও ঘোষণার জন্য [@reatools](https://x.com/reatools) অনুসরণ করুন।
- **মতামত ও আইডিয়া** — নতুন ফিচার বা ফাইল ফরম্যাট সাপোর্ট চান? [GitHub issue খুলুন](https://github.com/morluto/rea/issues) অথবা [আমাদের Discord-এ যোগ দিন](https://discord.gg/GkcryMnJDM) এবং জানান।

## স্টার ইতিহাস

🎉 **৪০০,০০০ GitHub স্টার — ধন্যবাদ!**

যারা REA ব্যবহার করছেন, বাগ রিপোর্ট করছেন, ফিচার চাইছেন, বিল্ড পরীক্ষা করছেন এবং সংশোধন অবদান রাখছেন — সবার প্রতি ধন্যবাদ।

<a href="https://rea.tools/bn/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA অবদানকারী" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA GitHub স্টার ইতিহাস" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## অবদান

আমরা REA-তে আপনার সাহায্য চাই! বাগ রিপোর্ট বা ফিচার প্রস্তাবের জন্য [issue খুলুন](https://github.com/morluto/rea/issues), অথবা কোড বা ডক উন্নত করতে [pull request পাঠান](https://github.com/morluto/rea/pulls)।

ডেভেলপমেন্ট সেটআপ ও চেকের জন্য [CONTRIBUTING.md](../../CONTRIBUTING.md) দেখুন। যাচাইকরণ লেনের জন্য [টেস্টিং গাইড](../development/testing.md) দেখুন।

## দাবিত্যাগ

দায়িত্বশীল ব্যবহারের নির্দেশনার জন্য [DISCLAIMER.md](../../DISCLAIMER.md) দেখুন।

অবৈধ বা অননুমোদিত ব্যবহার সম্পর্কে প্রকল্পের অবস্থান REA-এর সব সংস্করণ, বিতরণ চ্যানেল ও প্ল্যাটফর্মের ক্ষেত্রে প্রযোজ্য; প্রতিটি কপি তার প্রযোজ্য লাইসেন্স ধরে রাখে।

REA বৈধ গবেষণা, শিক্ষা, আন্তঃকার্যক্ষমতা, সফটওয়্যার সংরক্ষণ এবং আপনার মালিকানাধীন বা পরীক্ষা করার অনুমতি আছে এমন সফটওয়্যারের বিশ্লেষণের জন্য।

## লাইসেন্স

[MIT](../../LICENSE)

REA-র লেখা কোড MIT লাইসেন্সের অধীনে। তৃতীয় পক্ষের উপাদান নিজস্ব লাইসেন্স ও কপিরাইট নোট ধরে রাখে; নির্ভরতা তালিকা, সংরক্ষিত লাইসেন্স টেক্সট এবং বাহ্যিক টুলের শর্তাবলির জন্য [তৃতীয় পক্ষের নোটিশ](../../THIRD_PARTY_NOTICES.md) দেখুন।

**বাণিজ্যিক টুল আইনত সংগ্রহ করতে হবে এবং ব্যবহারের অনুমতি থাকতে হবে**, যার মধ্যে IDA Pro / Hex-Rays ডিকম্পাইলার, Hopper এবং JEB রয়েছে, তাদের প্রযোজ্য লাইসেন্স অনুযায়ী। REA কোনো টুল লাইসেন্স, কী বা অ্যাক্টিভেশন অধিকার দেয় না। ট্রায়াল ও ডেমো ভেন্ডরের শর্তের অধীন, যার মধ্যে ব্যবহারকারী, ফিচার, অটোমেশন ও আউটপুট শেয়ারিং সীমাবদ্ধতা রয়েছে। ক্র্যাক করা কপি, চুরি করা কী, অননুমোদিত কী শেয়ারিং এবং লাইসেন্স সীমাবদ্ধতা বাইপাস অনুমোদিত নয়। এই নির্দেশনা MIT বা তৃতীয় পক্ষের লাইসেন্স পরিবর্তন করে না।
