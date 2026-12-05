<div align="center">

[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md)
· [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · **हिन्दी** · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)

# REA: Reverse Engineer Anything

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything" width="240">

### बाइनरी, ऐप्लिकेशन और रनटाइम व्यवहार की रिवर्स इंजीनियरिंग के लिए एक MCP।

**कोई फ़ीचर पसंद आया? समझें कि वह कैसे काम करता है, बाइनरी स्तर तक।**

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Monthly npm downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT लाइसेंस](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

[जल्दी शुरू करें](#quick-start) · [केस स्टडी](https://rea.tools/hi/showcase/)

<a href="https://rea.tools/hi/"><img alt="REA की वेबसाइट देखें" src="https://img.shields.io/badge/Visit%20our%20website-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.com/invite/GkcryMnJDM"><img alt="Discord पर REA कम्युनिटी से जुड़ें" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X पर REA को फ़ॉलो करें" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

[REA कैसे काम करता है](#how-rea-works) · [आप क्या एनालाइज़ कर सकते हैं](#what-you-can-analyze) · [RL एनवायरनमेंट बनाएँ](#build-rl-environments) · [FAQ](#faq) · [डॉक्यूमेंटेशन](#documentation)

<code>npx rea-agents setup</code>

</div>

> [!IMPORTANT]
> REA सिर्फ़ [morluto/rea](https://github.com/morluto/rea),
> [rea.tools](https://rea.tools/) या [rea-agents npm पैकेज](https://www.npmjs.com/package/rea-agents) से लें।
> इंस्टॉलेशन और रिलीज़ के लिंक इन्हीं आधिकारिक सोर्स से फ़ॉलो करें।
> मिलते-जुलते नाम वाली रिपॉज़िटरी या कॉपी किया गया README यह साबित नहीं करता कि डाउनलोड आधिकारिक है।

<div align="center">

<br />

<img src="../assets/rea-hopper-analysis.png" alt="नेटिव बाइनरी जाँचते समय Hopper के अंदर अपना एनालिसिस ब्रिज शुरू करता REA" width="1200" />

<br /><br />

<table aria-label="REA कम्युनिटी">
<tr>
<td align="center" width="360">
  <a href="https://discord.gg/GkcryMnJDM">
    <img src="../assets/discord.svg" height="42" alt="Discord" /><br />
    <strong>रिवर्स इंजीनियरिंग कम्युनिटी से जुड़ें</strong>
  </a><br />
  <sub>Discord · सवाल-जवाब · अपना काम दिखाएँ</sub>
</td>
<td align="center" width="360">
  <a href="https://x.com/intent/follow?screen_name=reatools">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="../assets/x-dark.svg" />
      <img src="../assets/x.svg" height="42" alt="X" />
    </picture><br />
    <strong>X पर REA को फ़ॉलो करें</strong>
  </a><br />
  <sub>@reatools · रिलीज़ · केस स्टडी</sub>
</td>
</tr>
</table>

<br />

</div>

---

किसी ऐप में कोई ऐसा फ़ीचर देखा जो आप अपने प्रोडक्ट में चाहते हैं? अपने एजेंट से कहें कि वह REA की मदद से उसकी जाँच करे। वह सोर्स कोड के बिना ऐप को जाँच सकता है, समझा सकता है कि फ़ीचर कैसे काम करता है, सबूत दिखा सकता है और आपके प्रोजेक्ट के लिए उसका एक वर्शन बना सकता है।

REA आपके एजेंट को नेटिव बाइनरी, JavaScript और Electron ऐप, .NET असेंबली और वेबसाइट जाँचने वाले टूल से जोड़ता है। आप यही टूल अपने टर्मिनल से भी इस्तेमाल कर सकते हैं। एनालिसिस आपके कंप्यूटर पर ही चलता है, और नतीजों में हर निष्कर्ष के पीछे के सबूत और सीमाएँ शामिल होती हैं।

सेटअप REA को आपके एजेंट में रजिस्टर करता है और उससे जुड़े वर्कफ़्लो निर्देश इंस्टॉल करता है। नेटिव एनालिसिस मौजूदा Hopper, Ghidra, IDA या Kuna इंस्टॉलेशन इस्तेमाल कर सकता है; आपकी मंज़ूरी से सेटअप Hopper को वैकल्पिक रूप से इंस्टॉल भी कर सकता है। स्टैटिक JavaScript एनालिसिस के लिए किसी नेटिव एनालिसिस इंजन की ज़रूरत नहीं होती।

<a id="quick-start"></a>

## जल्दी शुरू करें

**[rea.tools पर शुरू करें](https://rea.tools/hi/get-started/)**

### अपना एजेंट जोड़ें (MCP)

[Node.js और npm](../reference/supported-targets.md) इंस्टॉल होने के बाद यह कमांड किसी भरोसेमंद फ़ोल्डर से चलाएँ, जो उस प्रोजेक्ट से बाहर हो जिसका आप एनालिसिस करना चाहते हैं।

```bash
npx rea-agents setup
```

अपना एजेंट चुनें, सेटअप प्लान देखें और मंज़ूरी दें, फिर अपना एजेंट रीस्टार्ट करें।
सेटअप मौजूदा कॉन्फ़िगरेशन का बैकअप लेता है और REA का MCP कनेक्शन और
जाँच वाली स्किल जोड़ता है।

[इंस्टॉलेशन गाइड](../getting-started/installation.md)

अपने एजेंट से पूछकर देखें:

```text
समझें कि Notes ऐप में सर्च कैसे काम करता है, मुझे सबूत दिखाएँ, और मेरे
प्रोजेक्ट के लिए वैसा ही फ़ीचर बनाएँ।
```

Notes की जगह अपना टारगेट ऐप और वह फ़ीचर लिखें जिसे आप समझना चाहते हैं।

### टर्मिनल से REA इस्तेमाल करें (CLI)

एक्सट्रैक्ट किए गए JavaScript/Electron ऐप फ़ोल्डर या ASAR को जाँचें:

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --json
```

नतीजे में मॉड्यूल, इम्पोर्ट, Electron की सीमाएँ और उनके सबूत होते हैं।
पाथ की जगह अपना टारगेट डालें, जैसे Windows पर `"D:/apps/example"`।

`rea` कमांड को रोज़ाना इस्तेमाल के लिए इंस्टॉल करने के लिए:

```bash
npm install --global rea-agents
rea --help
```

नेटिव एनालिसिस के लिए पहले एक प्रोवाइडर कॉन्फ़िगर करें।
[CLI और Evidence गाइड](../getting-started/cli.md) में प्रोवाइडर चुनना, नेटिव कमांड,
स्नैपशॉट और स्क्रिप्टिंग की जानकारी है।

[Linux के लिए ज़रूरी चीज़ें](../getting-started/installation.md#linux-owned-process-prerequisite)

<a id="update-rea"></a>

### REA अपडेट करें

`npm install --global` या `bun add --global` से इंस्टॉल किए गए CLI के लिए:

```bash
rea update
```

अगर आप `npx` इस्तेमाल करते हैं, तो अपने एजेंट का सेटअप इससे रीफ़्रेश करें:

```bash
npx rea-agents@latest setup
```

[अपडेट और अनइंस्टॉल](../getting-started/installation.md#diagnose-update-and-remove)

<a id="showcases"></a>

## केस स्टडी

<a href="https://rea.tools/showcase/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/rea-showcases-dark.svg" />
    <img alt="DX-Ball साउंड-पैन, Notion क्लिपबोर्ड-ब्रिज और TH04 बुलेट-रिंग केस स्टडी के चित्र" src="../assets/rea-showcases.svg" />
  </picture>
</a>

<table>
<tbody>
<tr><td>
<h3>DX-Ball: साउंड-पैन कैलकुलेशन दोबारा बनाएँ</h3>
<p>x86 इंस्ट्रक्शन से पोज़िशन को पैन में बदलने वाला हेल्पर निकालें और C रीकंस्ट्रक्शन को
मूल x86 के 3,205 केस और कंपाइल किए गए फ़ंक्शन के सभी 63 बाइट से वेरिफ़ाई करें।</p>
<p><a href="https://rea.tools/showcase/dx-ball/">केस स्टडी पढ़ें</a> ·
<a href="https://github.com/N0zoM1z0/dx-ball">रीकंस्ट्रक्शन रिपॉज़िटरी</a></p>
</td></tr>
<tr><td>
<h3>Notion: Electron क्लिपबोर्ड ब्रिज ट्रेस करें</h3>
<p>renderer के क्लिपबोर्ड API को preload और IPC से होते हुए main process तक फ़ॉलो करें
और देखें कि Notion रिच क्लिपबोर्ड डेटा कैसे संभालता है।</p>
<p><a href="https://rea.tools/showcase/notion/">केस स्टडी पढ़ें</a></p>
</td></tr>
<tr><td>
<h3>TH04: DOS बुलेट-रिंग कैलकुलेशन निकालें</h3>
<p>PC-98 गेम के 16-बिट इंस्ट्रक्शन से तय और निशाना साधे एंगल के कैलकुलेशन निकालें और
दोबारा बनाए गए C++ की तुलना उस दौर के कंपाइलर के आउटपुट से करें।</p>
<p><a href="https://rea.tools/showcase/th04/">केस स्टडी पढ़ें</a> ·
<a href="https://github.com/N0zoM1z0/th04">रीकंस्ट्रक्शन रिपॉज़िटरी</a></p>
</td></tr>
</tbody>
</table>

अगर आपने REA से कुछ दिलचस्प किया है, तो हम उसे ज़रूर देखना चाहेंगे। अपना केस
किसी [issue](https://github.com/morluto/rea/issues) या
[pull request](https://github.com/morluto/rea/pulls) में शेयर करें, जिसमें टारगेट,
आपका सवाल, REA ने कैसे मदद की और आपको क्या मिला, यह सब शामिल हो।

<a id="how-rea-works"></a>

## REA कैसे काम करता है

आपका एजेंट किसी टारगेट को जाँचने और संबंधित कोड को ट्रेस करने के लिए MCP के ज़रिए REA इस्तेमाल करता है।
REA से मिले सबूत के आधार पर वह आगे के सवाल पूछ सकता है, व्यवहार समझा सकता है,
या कोई इम्प्लीमेंटेशन बनाकर टेस्ट कर सकता है। CLI भी यही वर्कफ़्लो इस्तेमाल करता है।

![REA जाँच का क्रम: आपका एजेंट किसी लोकल टारगेट के बारे में पूछता है, REA एनालिसिस टूल से उसे जाँचता और ट्रेस करता है, और एजेंट लौटाए गए कोड, रेफ़रेंस और अनजानी बातों से समझाता, लागू करता और टेस्ट करता है।](../../website/public/assets/figures/rea-investigation-flow.svg)

[फ़िगर पूरे साइज़ में खोलें](../../website/public/assets/figures/rea-investigation-flow.svg)।

<a id="current-status"></a>

<a id="what-you-can-analyze"></a>

## आप क्या एनालाइज़ कर सकते हैं

नेटिव बाइनरी · JavaScript / Electron · वेबसाइट · .NET असेंबली · Android APK · फ़र्मवेयर · प्रोसेस का व्यवहार

[सपोर्टेड टारगेट और ज़रूरतें](../reference/supported-targets.md)

<a id="choosing-a-deep-analysis-provider"></a>

[गहरे एनालिसिस के लिए प्रोवाइडर चुनना](../reference/supported-targets.md#choosing-a-deep-analysis-provider)

<a id="build-rl-environments"></a>

## RL एनवायरनमेंट बनाएँ

रिकॉर्ड किए गए वेब सेशन या Linux डेस्कटॉप ऐप से एक लोकल एनवायरनमेंट बनाएँ, जिसमें एजेंट कोई टास्क प्रैक्टिस कर सके और अपना नतीजा जाँच सके।

[REA से RL एनवायरनमेंट बनाएँ](https://rea.tools/guides/rl-environments/)

<a id="faq"></a>

## FAQ

<details>
<summary><strong>कौन-से एजेंट REA इस्तेमाल कर सकते हैं?</strong></summary>

कोई भी एजेंट जो लोकल MCP सर्वर सपोर्ट करता है। सेटअप
[सपोर्टेड एजेंट](../getting-started/installation.md#supported-agents) कॉन्फ़िगर करता है; दूसरे क्लाइंट
[मैनुअल MCP रजिस्ट्रेशन](../getting-started/installation.md#mcp-registry) इस्तेमाल कर सकते हैं।

</details>

<details>
<summary><strong>क्या मुझे नेटिव एनालिसिस इंजन चाहिए?</strong></summary>

गहरा नेटिव एनालिसिस टारगेट और ऑपरेशन के हिसाब से Hopper, Ghidra, IDA या Kuna इस्तेमाल करता है।
स्टैटिक JavaScript और .NET जाँच बिना नेटिव एनालिसिस इंजन के काम करती है।
सेटअप मंज़ूरी के बाद Hopper इंस्टॉल कर सकता है; Ghidra, IDA और Kuna के लिए
आपके मौजूदा इंस्टॉलेशन इस्तेमाल होते हैं। विकल्पों के लिए [प्रोवाइडर सेटअप](../getting-started/installation.md#hopper) देखें।

</details>

<details>
<summary><strong>क्या मुझे पहले Hopper शुरू करना होगा?</strong></summary>

जब किसी ऑपरेशन को Hopper की ज़रूरत होती है, REA उसे खुद शुरू कर देता है। macOS पर पहली बार खुलने
पर एक डायलॉग आपसे डेमो मोड चुनने या लाइसेंस एक्टिवेट करने को कह सकता है। अपने पहले
CLI/MCP ऑपरेशन या बिना निगरानी वाले काम से पहले उसी यूज़र सेशन में यह पूरा कर लें। ज़रूरत हो तो
Hopper को खुद खोलें। देखें
[Hopper स्टार्टअप और ट्रबलशूटिंग](../getting-started/installation.md#launcher-paths-and-troubleshooting)।

</details>

<details>
<summary><strong>skills.sh से स्किल इंस्टॉल करने से क्या होता है?</strong></summary>

स्किल आपके एजेंट को जाँच के निर्देश देती है। REA का MCP सर्वर रजिस्टर करने और उससे जुड़े
निर्देश इंस्टॉल करने के लिए `npx rea-agents setup` इस्तेमाल करें, फिर अपना एजेंट रीस्टार्ट करें।
देखें [सिर्फ़ स्किल इंस्टॉल करना](../getting-started/installation.md#skill-only-installation)।

</details>

<details>
<summary><strong>REA कौन-सा कोड लौटाता है?</strong></summary>

नेटिव एनालिसिस स्यूडोकोड और असेंबली लौटाता है। JavaScript/Electron एनालिसिस
मॉड्यूल और उनके आपसी रिश्ते निकालता है। आपका एजेंट इन नतीजों से
इम्प्लीमेंटेशन लिखता और टेस्ट करता है;
[केस स्टडी](#showcases) में पूरे उदाहरण हैं।

</details>

<details>
<summary><strong>क्या REA मेरा ऐप अपलोड करता है?</strong></summary>

REA टारगेट का एनालिसिस आपके कंप्यूटर पर ही करता है। टूल के नतीजे आपके एजेंट को मिलते हैं,
और उसके मॉडल प्रोवाइडर की अपनी डेटा पॉलिसी होती है।

</details>

<details>
<summary><strong>अगर कोई बग मिले तो क्या करूँ?</strong></summary>

पहले अपडेट करें; हो सकता है हाल की रिलीज़ में यह पहले ही ठीक हो गया हो।

`npm install --global` या `bun add --global` से इंस्टॉल किए गए CLI के लिए:

```bash
rea update
```

`npx` से किए गए एजेंट सेटअप के लिए:

```bash
npx rea-agents@latest setup
```

अगर आप कोई एजेंट इस्तेमाल कर रहे हैं, तो [सेटअप रीफ़्रेश](#update-rea) पूरा करें
और उसे रीस्टार्ट करें। वही टास्क फिर से आज़माएँ। अगर समस्या बनी रहे, तो
अपने REA वर्शन, टारगेट के प्रकार, समस्या दोहराने के स्टेप और एरर आउटपुट के साथ
[एक issue खोलें](https://github.com/morluto/rea/issues)।

</details>

<a id="documentation"></a>

## डॉक्यूमेंटेशन

वेबसाइट की [उदाहरणों वाली गाइड](https://rea.tools/guides/) से शुरू करें।
सटीक विकल्पों, ज़रूरी चीज़ों और नतीजों के कॉन्ट्रैक्ट के लिए:

- [इंस्टॉलेशन और सेटअप](../getting-started/installation.md): एजेंट रजिस्ट्रेशन, प्रोवाइडर कॉन्फ़िगरेशन, अपडेट और अनइंस्टॉल।
- [तैयारी की जाँच और ट्रबलशूटिंग](../getting-started/installation.md#check-readiness-for-your-task): किसी एक एजेंट या एनालिसिस इंजन की जाँच।
- [CLI और Evidence](../getting-started/cli.md): कमांड, प्रोवाइडर चुनना, स्नैपशॉट, इम्पोर्ट/एक्सपोर्ट और एग्ज़िट स्टेटस।
- [MCP कॉन्ट्रैक्ट](../reference/mcp-contracts.md) और [एजेंट प्रॉम्प्ट](../getting-started/mcp-prompts.md): टूल के नतीजे, सेशन और गाइड की गई जाँचें।
- [टूल कैटलॉग](../reference/mcp-contracts.md#generated-catalog): टूल, प्रोवाइडर और CLI कमांड की अपने-आप बनी सूची।

सुरक्षा से जुड़ी कमज़ोरियाँ [SECURITY.md](../../SECURITY.md) के ज़रिए रिपोर्ट करें।

## कम्युनिटी और सपोर्ट

- **Discord** — 50,000 से ज़्यादा रिवर्स इंजीनियर और बिल्डर्स की हमारी जोशीली कम्युनिटी से सवाल पूछें और बताएँ कि आप क्या जाँच रहे हैं! [![REA Discord से जुड़ें](https://img.shields.io/badge/Join%20Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/GkcryMnJDM)
- **Twitter / X** — अपडेट और घोषणाओं के लिए [@reatools](https://x.com/reatools) को फ़ॉलो करें।
- **फ़ीडबैक और आइडिया** — कोई नया फ़ीचर या किसी फ़ाइल फ़ॉर्मैट का सपोर्ट चाहिए? [GitHub](https://github.com/morluto/rea/issues) या [Discord](https://discord.gg/GkcryMnJDM) पर हमें बताएँ।

## स्टार हिस्ट्री

🎉 **GitHub पर 4,00,000 स्टार — शुक्रिया!**

REA इस्तेमाल करने, बग रिपोर्ट करने, फ़ीचर माँगने, बिल्ड टेस्ट करने और फ़िक्स में योगदान देने वाले
हर व्यक्ति का धन्यवाद।

<a href="https://rea.tools/hi/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA के योगदानकर्ता" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA की GitHub स्टार हिस्ट्री" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## योगदान दें

REA में आपकी मदद का हमें इंतज़ार है! बग रिपोर्ट करने या कोई फ़ीचर सुझाने के लिए
[एक issue खोलें](https://github.com/morluto/rea/issues), या कोड या डॉक्यूमेंटेशन बेहतर बनाने के लिए
[pull request भेजें](https://github.com/morluto/rea/pulls)।

डेवलपमेंट सेटअप और जाँचों के लिए [CONTRIBUTING.md](../../CONTRIBUTING.md) देखें, और वेरिफ़िकेशन
के अलग-अलग चरणों के लिए [टेस्टिंग गाइड](../development/testing.md) देखें।

## अस्वीकरण

ज़िम्मेदार इस्तेमाल से जुड़े मार्गदर्शन के लिए [DISCLAIMER.md](../../DISCLAIMER.md) देखें।

ग़ैरक़ानूनी या बिना अनुमति इस्तेमाल पर प्रोजेक्ट का रुख़ REA के सभी वर्शन,
डिस्ट्रिब्यूशन चैनल और प्लेटफ़ॉर्म पर लागू होता है; हर कॉपी पर उसके लागू लाइसेंस
बने रहते हैं।

REA क़ानूनी रिसर्च, शिक्षा, इंटरऑपरेबिलिटी, सॉफ़्टवेयर संरक्षण और ऐसे सॉफ़्टवेयर
के एनालिसिस के लिए है जो आपका है या जिसे जाँचने की आपको अनुमति है।

## लाइसेंस

[MIT](../../LICENSE)

REA का लिखा कोड MIT लाइसेंस के तहत है। थर्ड-पार्टी सामग्री पर उसके अपने लाइसेंस
और कॉपीराइट नोटिस लागू रहते हैं; डिपेंडेंसी की सूची, सहेजे गए लाइसेंस टेक्स्ट
और बाहरी टूल की शर्तों के लिए [थर्ड-पार्टी नोटिस](../../THIRD_PARTY_NOTICES.md) देखें।

**कमर्शियल टूल आपको क़ानूनी रूप से हासिल करने होंगे और उन्हें इस्तेमाल करने का अधिकार होना चाहिए**,
जिनमें IDA Pro / Hex-Rays डीकंपाइलर, Hopper और JEB शामिल हैं, उनके लागू लाइसेंस के तहत।
REA किसी टूल का लाइसेंस, की या एक्टिवेशन का अधिकार नहीं देता। ट्रायल और डेमो
वेंडर की शर्तों के अधीन रहते हैं, जिनमें यूज़र, फ़ीचर, ऑटोमेशन और आउटपुट शेयर करने
से जुड़ी पाबंदियाँ शामिल हैं। क्रैक की गई कॉपी, चोरी की गई की, बिना अनुमति की शेयर करना
और लाइसेंस की पाबंदियों को बायपास करना अनुमति में शामिल नहीं है। यह मार्गदर्शन MIT या थर्ड-पार्टी लाइसेंस में कोई बदलाव नहीं करता।
