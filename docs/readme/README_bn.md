<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything লোগো" width="200">

# REA: Reverse Engineer Anything

**পছন্দের কোনো ফিচার দেখেছেন? সেটি কীভাবে কাজ করে বুঝে নিন, একেবারে বাইনারি স্তর পর্যন্ত।**

আপনার কোডিং এজেন্টকে কোনো অ্যাপ, গেম বা ওয়েবসাইট নিয়ে জিজ্ঞেস করুন। REA-র সাহায্যে সে ভেতরে দেখতে পারে,<br />
একটি ফিচার কীভাবে কাজ করে ব্যাখ্যা করতে পারে, প্রমাণ দেখাতে পারে এবং আপনার প্রজেক্টের জন্য একটি সংস্করণ বানাতে পারে।

[![GitHub স্টার](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![মাসিক npm ডাউনলোড](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT লাইসেন্স](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · **বাংলা**</sub>

<a href="https://rea.tools/bn/get-started/"><img alt="শুরু করুন" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord-এ আমাদের সঙ্গে যোগ দিন" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X-এ REA-কে ফলো করুন" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="আপনার কোডিং এজেন্ট REA-কে জিজ্ঞেস করছে /usr/bin/true কী করে। REA সেটি Hopper-এ খোলে, 0x100000368 ঠিকানায় শুরুর বিন্দু খুঁজে পায় এবং দুটি নির্দেশ দেখায়: mov w0, #0x0 ও ret। প্রোগ্রামটি সফলতা জানিয়ে বন্ধ হয়।" width="1000" />

<sub>REA একটি এজেন্টের জন্য Hopper-এ একটি আসল প্রোগ্রাম খুলছে। উত্তরের সঙ্গে থাকে তার পেছনের নির্দেশগুলো।</sub>

</div>

## REA কী করে

কোনো অ্যাপে এমন একটি ফিচার দেখেছেন, যা নিজের প্রোডাক্টে চান? আপনার
এজেন্টকে REA দিয়ে সেটি খুঁটিয়ে দেখতে বলুন। সোর্স কোড ছাড়াই সে অ্যাপটি
পরীক্ষা করতে, ফিচারটি কীভাবে কাজ করে ব্যাখ্যা করতে, প্রমাণ দেখাতে এবং
আপনার প্রজেক্টের জন্য একটি সংস্করণ বানাতে পারে।

REA আপনার এজেন্টকে নেটিভ বাইনারি, JavaScript ও Electron অ্যাপ, .NET
অ্যাসেম্বলি এবং ওয়েবসাইট পরীক্ষার টুলের সঙ্গে যুক্ত করে। একই টুল আপনি
টার্মিনাল থেকেও ব্যবহার করতে পারেন। বিশ্লেষণ চলে আপনার নিজের কম্পিউটারে,
আর ফলাফলে প্রতিটি সিদ্ধান্তের পেছনের প্রমাণ ও সীমাবদ্ধতা থাকে।

## শুরু করুন

**[rea.tools-এর সেটআপ গাইড অনুসরণ করুন](https://rea.tools/bn/get-started/)**।
এটি আপনার কম্পিউটার ও এজেন্টের জন্য প্রতিটি ধাপ দেখিয়ে দেয়, এবং একটি
প্রম্পট দেয় যা পেস্ট করলে আপনার এজেন্ট নিজেই REA সেট আপ করে দেবে।

আগে কখনো এআই এজেন্ট ব্যবহার করেননি? [নতুনদের গাইড](https://rea.tools/bn/guides/new-to-ai-agents/) দিয়ে শুরু করুন। শব্দটা নতুন? পড়ুন [রিভার্স ইঞ্জিনিয়ারিং কী](https://rea.tools/bn/guides/what-is-reverse-engineering/)।

[Node.js](https://rea.tools/bn/get-started/#install-node) ইনস্টল করা থাকলে,
যে প্রজেক্ট বিশ্লেষণ করতে চান তার বাইরের একটি বিশ্বস্ত ফোল্ডার থেকে এটি চালান:

```bash
npx rea-agents setup
```

আপনার এজেন্ট বেছে নিন, সেটআপ পরিকল্পনা অনুমোদন করুন, তারপর এজেন্ট
রিস্টার্ট করুন। সেটআপ আগে আপনার বর্তমান কনফিগারেশনের ব্যাকআপ রাখে। নেটিভ
বিশ্লেষণে Hopper, Ghidra, IDA বা Kuna থাকলে সেগুলো ব্যবহার করা যায়; আপনাকে
জিজ্ঞেস করে সেটআপ আপনার জন্য Hopper ইনস্টল করতে পারে। তারপর
[আপনার প্রথম অনুসন্ধান](https://rea.tools/bn/first-investigation/) চেষ্টা করে দেখুন।

পরে আপডেট করতে আবার `npx rea-agents@latest setup` চালান, অথবা আপনার
এজেন্টকে REA আপডেট করতে বলুন। REA শুধু এই রিপোজিটরি,
[rea.tools](https://rea.tools/bn/) অথবা
[npm প্যাকেজ rea-agents](https://www.npmjs.com/package/rea-agents) থেকেই নিন।

সেটআপ [সমর্থিত এজেন্টগুলোর](../getting-started/installation.md#supported-agents)
সঙ্গে কাজ করে; লোকাল MCP সার্ভার সমর্থন করে এমন অন্য এজেন্টরা
[ম্যানুয়াল নিবন্ধন](../getting-started/installation.md#mcp-registry) ব্যবহার করতে
পারে। [ইনস্টলেশন গাইডে](../getting-started/installation.md) আপডেট ও সমস্যা
সমাধানের কথাও আছে।

## কেস স্টাডি

প্রতিটি উদাহরণ শুরু হয় এজেন্টকে করা একটি প্রশ্ন দিয়ে। REA কী প্রমাণ ফেরত
দিয়েছে এবং ফলাফল কীভাবে যাচাই করা হয়েছে, তা দেখতে কেস স্টাডিটি পড়ুন।

### ডাইনোসর গেম: এটি কত দ্রুত চলে তা বদলান

<a href="https://rea.tools/bn/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="নতুন করে বানানো ডাইনোসর গেম, লাফের মাঝখানে, সঙ্গে একটি গতির স্লাইডার, পাশে এজেন্টের উত্তর: গতি শুরু হয় 6 থেকে এবং 13-এর নিচে থাকা পর্যন্ত প্রতিটি আপডেটে 0.001 করে বাড়ে।" width="800" /></a>

যে নিয়মে গেমের গতি বাড়ে সেটি খুঁজে বের করুন, তারপর একটি গতির স্লাইডারসহ
গেমটি নতুন করে বানান। [নতুন করে বানানো গেমটি খেলুন](https://rea.tools/bn/examples/dino-lab/)

### Notion: পেজ থেকে ক্লিপবোর্ড পর্যন্ত একটি কপি অনুসরণ করুন

<a href="https://rea.tools/bn/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion-এর কপি অ্যাকশনের পথ, পেজ থেকে preload ও মূল প্রসেস হয়ে Electron-এর ক্লিপবোর্ড পর্যন্ত, notion:clipboard:write চ্যানেল দিয়ে যুক্ত।" width="800" /></a>

Notion-এর ডেস্কটপ অ্যাপ কীভাবে টেক্সট ও HTML কপি করে, তা ধাপে ধাপে, প্রতিটি
ধাপের কোডসহ অনুসরণ করুন। [কেস স্টাডি পড়ুন](https://rea.tools/bn/showcase/notion/)

### Aegis: একটি Android অ্যাপের লগইন কোড নতুন করে বানান

<a href="https://rea.tools/bn/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="একটি ডেমো যা ঘড়ির সময়কে 30 সেকেন্ডের একটি ব্লক ও ছয় অঙ্কের একটি কোডে রূপান্তর করে, পাশে এজেন্টের উত্তর: অ্যাপটি ব্লক নম্বরকে অ্যাকাউন্টের কী-এর সঙ্গে মেশায়।" width="800" /></a>

Aegis অথেন্টিকেটর কীভাবে তার ছয় অঙ্কের লগইন কোড বানায় তা খুঁজে বের করুন,
তারপর এমন একটি ঘড়িসহ হিসাবটি নতুন করে বানান যা আপনি সরাতে পারেন।
[কেস স্টাডি পড়ুন](https://rea.tools/bn/showcase/aegis/)

### DX-Ball: একটি গেমের সাউন্ড প্যানিং পুনরুদ্ধার করুন

<a href="https://rea.tools/bn/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball-এর সাউন্ড প্যানিংয়ের হিসাব, 0x00406400 ঠিকানার ফাংশন থেকে রক্ষণাবেক্ষণযোগ্য C কোড পর্যন্ত, যা 3,205টি মূল কেসের সঙ্গে যাচাই করা।" width="800" /></a>

একটি ইটের অবস্থান কীভাবে ঠিক করে আপনি আঘাতের শব্দ কোথায় শুনবেন, তা পুনরুদ্ধার
করুন, এবং নতুন করে লেখা C-কে মূলটির সঙ্গে 3,205টি কেসে মিলিয়ে দেখুন।
[কেস স্টাডি পড়ুন](https://rea.tools/bn/showcase/dx-ball/) ·
[পুনর্গঠনের রিপোজিটরি](https://github.com/N0zoM1z0/dx-ball)

### CTF: একটি ফ্ল্যাগ চেকার সমাধান করুন

<a href="https://rea.tools/bn/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="ফ্ল্যাগ চেকারের একটি মাস্ক একটিমাত্র অবস্থান বেছে নিচ্ছে, পাশে এজেন্টের উত্তর: 26টি মাস্ক থেকে 26টি সমীকরণ হয়, আর সেগুলো সমাধান করলে ফ্ল্যাগ পাওয়া যায়।" width="800" /></a>

DownUnderCTF-এর masked squares চ্যালেঞ্জের যাচাইগুলো খুঁজে বের করুন, সেগুলোকে
সমীকরণে রূপান্তর করুন, এবং মূল প্রোগ্রাম দিয়ে ফ্ল্যাগটি নিশ্চিত করুন।
[কেস স্টাডি পড়ুন](https://rea.tools/bn/showcase/ctf/)

### TH04: একটি DOS গেমের বুলেট রিং পুনরুদ্ধার করুন

<a href="https://rea.tools/bn/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16টি বুলেটের দুটি রিং, একটি স্থির এবং একটি খেলোয়াড়ের দিকে তাক করা, বুলেটগুলোর মাঝে 16 কোণ-একক ব্যবধান।" width="800" /></a>

PC-98 গেমটি কীভাবে বুলেটের একটি রিং সাজায় এবং খেলোয়াড়ের দিকে তাক করে, তা
খুঁজে বের করুন। [কেস স্টাডি পড়ুন](https://rea.tools/bn/showcase/th04/) ·
[পুনর্গঠনের রিপোজিটরি](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut প্রকল্পের খসড়ার উল্লেখ খুঁজে বের করা

CapCut Desktop 9.8.0 কোথায় স্থানীয় খসড়া ফাইলের উল্লেখ করে, তা খুঁজে দেখুন। অনুসন্ধানে
সম্পাদকের লাইব্রেরিতে `draft_info.json` ও `draft_content.json` পাওয়া গেছে, আর ReaCut
অ্যাপের এজেন্ট লাইব্রেরিতে REA-এর ফলাফল সংরক্ষণ করে। ReaCut-এর ডেমোতে সাবটাইটেল তৈরির
ধাপগুলো দেখানো হয়েছে।
[অনুসন্ধানটি পড়ুন](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[সাবটাইটেলের ডেমো দেখুন](https://reacut.app/#agent) ·
[ReaCut-এর রিপোজিটরি](https://github.com/Xiangyu-CAS/ReaCut)

[সব কেস স্টাডি দেখুন](https://rea.tools/bn/showcase/)

মজার কিছুতে REA ব্যবহার করেছেন? টার্গেট, আপনার প্রশ্ন আর যা খুঁজে পেয়েছেন
তা নিয়ে একটি [issue](https://github.com/morluto/rea/issues) বা
[pull request](https://github.com/morluto/rea/pulls)-এ শেয়ার করুন।

## REA কীভাবে কাজ করে

1. **আপনি জিজ্ঞেস করেন** আপনার এজেন্টকে, আপনার কম্পিউটারের কোনো অ্যাপ, গেম বা ওয়েবসাইট নিয়ে।
2. **REA ভেতরে দেখে** আপনার এজেন্টের হয়ে, Hopper, Ghidra বা IDA-র মতো টুল
   ব্যবহার করে, এবং ফিচারটির পেছনের কোড খুঁজে বের করে।
3. **আপনার এজেন্ট প্রমাণ পড়ে**: কোড, সেটি কোথায় ব্যবহৃত হয়, আর কী এখনও
   অজানা। সে REA-কে আরও প্রশ্ন করতে পারে।
4. **আপনার এজেন্ট যা শিখেছে তা কাজে লাগায়**, ফিচারটি ব্যাখ্যা করতে, অথবা
   আপনার প্রজেক্টের জন্য একটি সংস্করণ বানাতে ও টেস্ট করতে।

এজেন্টরা MCP-র মাধ্যমে REA-র সঙ্গে যুক্ত হয়, আর কমান্ড-লাইন টুলও একই ধাপগুলো চালায়।

<a id="current-status"></a>

## কী কী বিশ্লেষণ করা যায়

REA নেটিভ বাইনারি, JavaScript ও Electron অ্যাপ, ওয়েবসাইট, .NET অ্যাসেম্বলি,
Android অ্যাপ, ফার্মওয়্যার, এবং রেকর্ড করা রানটাইম ও নেটওয়ার্ক কার্যকলাপ
বিশ্লেষণ করতে পারে। দেখুন [সমর্থিত টার্গেট ও প্রয়োজনীয়তা](../reference/supported-targets.md)
এবং [গাইডগুলো](https://rea.tools/bn/guides/)।

আপনার এজেন্ট কোনো প্রোগ্রাম চলার সময়ও তার ভেতরে দেখতে পারে, যেমন তার মেমরি
পড়তে, Frida দিয়ে, অথবা Linux-এ GDB বা Rizin দিয়ে।

<a id="choosing-a-deep-analysis-provider"></a>

নেটিভ ডিকম্পাইলেশনের জন্য এমন একটি বিশ্লেষণ টুল বেছে নিন যা আপনার টার্গেটের
ফরম্যাট ও অপারেটিং সিস্টেম সমর্থন করে। দেখুন [গভীর বিশ্লেষণের টুল বাছাই](../reference/supported-targets.md#choosing-a-deep-analysis-provider)। আগে থেকেই Ghidra বা IDA ব্যবহার করেন? দেখুন [এআই এজেন্টের সঙ্গে Ghidra বা IDA ব্যবহার](https://rea.tools/bn/guides/ghidra-ida-ai-agent/)।

## আরও যা আছে

- **একটি কমান্ড-লাইন টুল।** একই বিশ্লেষণ আপনার টার্মিনাল থেকে চালান, যেমন
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`।
  দেখুন [CLI ও Evidence গাইড](../getting-started/cli.md)।
- **এজেন্টদের অনুশীলনের পরিবেশ।** রেকর্ড করা একটি ওয়েব সেশন বা Linux ডেস্কটপ
  অ্যাপের একটি লোকাল কপি বানান, যাতে এজেন্ট একটি কাজ অনুশীলন করতে ও তার
  ফলাফল যাচাই করতে পারে। দেখুন [RL এনভায়রনমেন্ট তৈরি করুন](https://rea.tools/bn/guides/rl-environments/)।

## প্রশ্ন

ভাবছেন Hopper লাগবে কি না, আপনার অ্যাপ আপলোড হয় কি না, বা কিছু ভেঙে গেলে কী
করবেন? [প্রায়ই জিজ্ঞাসিত প্রশ্নে](https://rea.tools/bn/faq/) উত্তর আছে, আর
[Discord](https://discord.gg/GkcryMnJDM)-এ প্রশ্ন করতে আপনাকে সবসময় স্বাগত।

## ডকুমেন্টেশন

ওয়েবসাইটের [ধাপে ধাপে গাইডগুলো](https://rea.tools/bn/guides/) দিয়ে শুরু করুন।
সুনির্দিষ্ট অপশন, প্রয়োজনীয়তা ও ফলাফলের কন্ট্র্যাক্টের জন্য:

- [ইনস্টলেশন ও সেটআপ](../getting-started/installation.md): এজেন্ট নিবন্ধন, বিশ্লেষণ টুল কনফিগার, আপডেট ও আনইনস্টল।
- [প্রস্তুতি ও সমস্যা সমাধান](../getting-started/installation.md#check-readiness-for-your-task): একটি এজেন্ট বা বিশ্লেষণ ইঞ্জিনের সমস্যা নির্ণয়।
- [CLI ও Evidence](../getting-started/cli.md): কমান্ড, বিশ্লেষণ টুল বাছাই, স্ন্যাপশট, ইমপোর্ট/এক্সপোর্ট ও এক্সিট স্ট্যাটাস।
- [MCP কন্ট্র্যাক্ট](../reference/mcp-contracts.md) ও [এজেন্টের জন্য প্রম্পট](../getting-started/mcp-prompts.md): টুলের ফলাফল, সেশন ও নির্দেশিত অনুসন্ধান।
- [টুল ক্যাটালগ](../reference/mcp-contracts.md#generated-catalog): টুল, বিশ্লেষণ টুল ও CLI কমান্ডের স্বয়ংক্রিয়ভাবে তৈরি তালিকা।

নিরাপত্তা-দুর্বলতা জানান [SECURITY.md](../../SECURITY.md)-এর মাধ্যমে।

## কমিউনিটি

- **[Discord](https://discord.gg/GkcryMnJDM)**: প্রশ্ন করুন এবং আপনি কী অনুসন্ধান করছেন তা শেয়ার করুন।
- **[X (@reatools)](https://x.com/reatools)**: রিলিজ ও নতুন কেস স্টাডি।
- **[GitHub issues](https://github.com/morluto/rea/issues)**: বাগ রিপোর্ট করুন, অথবা কোনো ফিচার বা ফাইল ফরম্যাট চেয়ে অনুরোধ করুন।

## অবদান রাখুন

REA-তে আপনার সাহায্যকে আমরা খুবই মূল্য দিই! বাগ রিপোর্ট বা ফিচারের প্রস্তাব দিতে
[একটি issue খুলুন](https://github.com/morluto/rea/issues), অথবা কোড বা
ডকুমেন্টেশন উন্নত করতে [একটি pull request পাঠান](https://github.com/morluto/rea/pulls)।
ডেভেলপমেন্ট এনভায়রনমেন্ট সেটআপ ও যাচাইয়ের জন্য [CONTRIBUTING.md](../../CONTRIBUTING.md)
এবং যাচাইয়ের ধরনগুলোর জন্য [টেস্টিং গাইড](../development/testing.md) দেখুন।

যাঁরা REA ব্যবহার করেন, বাগ রিপোর্ট করেন, বিল্ড টেস্ট করেন এবং ফিক্স দিয়ে
অবদান রাখেন, তাঁদের সবাইকে ধন্যবাদ।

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
