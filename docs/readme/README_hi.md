<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Reverse Engineer Anything का लोगो" width="200">

# REA: Reverse Engineer Anything

**कोई फ़ीचर पसंद आया? समझें कि वह कैसे काम करता है, बाइनरी स्तर तक।**

अपने कोडिंग एजेंट से किसी ऐप, गेम या वेबसाइट के बारे में पूछें। REA उसे अंदर झाँकने देता है,<br />
ताकि वह समझा सके कि कोई फ़ीचर कैसे काम करता है, सबूत दिखा सके और आपके प्रोजेक्ट के लिए उसका एक वर्शन बना सके।

[![GitHub स्टार](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![हर महीने के npm डाउनलोड](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT लाइसेंस](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · **हिन्दी** · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/hi/get-started/"><img alt="शुरू करें" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord पर हमसे जुड़ें" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X पर REA को फ़ॉलो करें" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="आपका कोडिंग एजेंट REA से पूछता है कि /usr/bin/true क्या करता है। REA उसे Hopper में खोलता है, 0x100000368 पर एंट्री पॉइंट ढूँढता है और दो इंस्ट्रक्शन दिखाता है: mov w0, #0x0 और ret। प्रोग्राम सफलता बताकर बंद हो जाता है।" width="1000" />

<sub>REA एक एजेंट के लिए Hopper में एक असली प्रोग्राम खोल रहा है। जवाब के साथ उसके पीछे के इंस्ट्रक्शन भी मिलते हैं।</sub>

</div>

## REA क्या करता है

किसी ऐप में कोई ऐसा फ़ीचर देखा जो आप अपने प्रोडक्ट में चाहते हैं? अपने एजेंट
से कहें कि वह REA की मदद से उसकी जाँच करे। वह सोर्स कोड के बिना ऐप को जाँच
सकता है, समझा सकता है कि फ़ीचर कैसे काम करता है, सबूत दिखा सकता है और आपके
प्रोजेक्ट के लिए उसका एक वर्शन बना सकता है।

REA आपके एजेंट को नेटिव बाइनरी, JavaScript और Electron ऐप, .NET असेंबली और
वेबसाइट जाँचने वाले टूल से जोड़ता है। आप यही टूल अपने टर्मिनल से भी इस्तेमाल
कर सकते हैं। एनालिसिस आपके कंप्यूटर पर ही चलता है, और नतीजों में हर निष्कर्ष
के पीछे के सबूत और सीमाएँ शामिल होती हैं।

## शुरू करें

**[rea.tools पर सेटअप गाइड देखें](https://rea.tools/hi/get-started/)**। यह आपके
कंप्यूटर और एजेंट के लिए हर स्टेप समझाती है, और एक प्रॉम्प्ट देती है जिसे आप
पेस्ट कर सकते हैं ताकि आपका एजेंट आपके लिए REA सेट अप कर दे।

कभी AI एजेंट इस्तेमाल नहीं किया? [शुरुआती गाइड](https://rea.tools/hi/guides/new-to-ai-agents/) से शुरू करें। यह शब्द नया है? पढ़ें [रिवर्स इंजीनियरिंग क्या है](https://rea.tools/hi/guides/what-is-reverse-engineering/)।

[Node.js](https://rea.tools/hi/get-started/#install-node) इंस्टॉल होने के बाद, जिस
प्रोजेक्ट का एनालिसिस करना है उसके बाहर किसी भरोसेमंद फ़ोल्डर से यह चलाएँ:

```bash
npx rea-agents setup
```

अपना एजेंट चुनें, सेटअप प्लान को मंज़ूरी दें, फिर अपने एजेंट को रीस्टार्ट करें।
सेटअप सबसे पहले आपकी मौजूदा सेटिंग्स का बैकअप लेता है। अगर आपके पास Hopper,
Ghidra, IDA या Kuna में से कोई है, तो नेटिव एनालिसिस उसका इस्तेमाल कर सकता है;
सेटअप आपसे पूछकर Hopper इंस्टॉल भी कर सकता है। फिर
[अपनी पहली जाँच](https://rea.tools/hi/first-investigation/) आज़माएँ।

बाद में अपडेट करने के लिए `npx rea-agents@latest setup` फिर से चलाएँ, या अपने
एजेंट से REA अपडेट करने को कहें। REA सिर्फ़ इसी रिपॉज़िटरी,
[rea.tools](https://rea.tools/hi/) या
[rea-agents npm पैकेज](https://www.npmjs.com/package/rea-agents) से लें।

सेटअप [सपोर्ट किए गए एजेंट](../getting-started/installation.md#supported-agents) के
साथ काम करता है; लोकल MCP सर्वर सपोर्ट करने वाले दूसरे एजेंट
[मैनुअल रजिस्ट्रेशन](../getting-started/installation.md#mcp-registry) इस्तेमाल कर
सकते हैं। [इंस्टॉलेशन गाइड](../getting-started/installation.md) में अपडेट और
समस्याएँ सुलझाने की जानकारी भी है।

## केस स्टडी

हर उदाहरण एजेंट से पूछे गए एक सवाल से शुरू होता है। REA ने कौन-से सबूत लौटाए
और नतीजे को कैसे जाँचा गया, यह देखने के लिए केस स्टडी पढ़ें।

### डायनासोर गेम: बदलें कि वह कितना तेज़ चलता है

<a href="https://rea.tools/hi/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="दोबारा बनाया गया डायनासोर गेम छलाँग के बीच में, स्पीड स्लाइडर के साथ, और बगल में एजेंट का जवाब: स्पीड 6 से शुरू होती है और जब तक वह 13 से कम है, हर अपडेट पर 0.001 बढ़ती है।" width="800" /></a>

वह नियम ढूँढें जिससे गेम तेज़ होता जाता है, फिर स्पीड स्लाइडर के साथ उसे दोबारा
बनाएँ। [दोबारा बनाया गया गेम खेलें](https://rea.tools/hi/examples/dino-lab/)

### Notion: पेज से क्लिपबोर्ड तक कॉपी का रास्ता देखें

<a href="https://rea.tools/hi/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion के कॉपी ऐक्शन का रास्ता, पेज से preload और मुख्य प्रोसेस होते हुए Electron के क्लिपबोर्ड तक, जो notion:clipboard:write चैनल से जुड़े हैं।" width="800" /></a>

देखें कि Notion का डेस्कटॉप ऐप टेक्स्ट और HTML को कदम-दर-कदम कैसे कॉपी करता है,
हर कदम के कोड के साथ। [केस स्टडी पढ़ें](https://rea.tools/hi/showcase/notion/)

### Aegis: किसी Android ऐप के लॉगिन कोड दोबारा बनाएँ

<a href="https://rea.tools/hi/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="एक डेमो जो घड़ी के समय को 30 सेकंड के ब्लॉक और छह अंकों के कोड में बदलता है, बगल में एजेंट का जवाब: ऐप ब्लॉक नंबर को अकाउंट की कुंजी के साथ मिलाता है।" width="800" /></a>

पता करें कि Aegis ऑथेंटिकेटर अपने छह अंकों वाले लॉगिन कोड कैसे बनाता है, फिर
उस हिसाब को ऐसी घड़ी के साथ दोबारा बनाएँ जिसे आप आगे-पीछे कर सकें।
[केस स्टडी पढ़ें](https://rea.tools/hi/showcase/aegis/)

### DX-Ball: किसी गेम की साउंड पैनिंग वापस पाएँ

<a href="https://rea.tools/hi/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball की साउंड-पैन गणना, 0x00406400 पर मौजूद फ़ंक्शन से लेकर रखरखाव वाले C कोड तक, जिसे 3,205 मूल मामलों से मिलाकर जाँचा गया।" width="800" /></a>

पता करें कि ईंट की जगह कैसे तय करती है कि टक्कर की आवाज़ किस तरफ़ सुनाई दे, और
दोबारा बनाए गए C कोड को 3,205 मामलों में मूल प्रोग्राम से मिलाकर जाँचें।
[केस स्टडी पढ़ें](https://rea.tools/hi/showcase/dx-ball/) ·
[रीकंस्ट्रक्शन रिपॉज़िटरी](https://github.com/N0zoM1z0/dx-ball)

### CTF: एक फ़्लैग चेकर हल करें

<a href="https://rea.tools/hi/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="फ़्लैग चेकर का एक मास्क जो सिर्फ़ एक पोज़िशन चुनता है, बगल में एजेंट का जवाब: 26 मास्क से 26 समीकरण बनते हैं, और उन्हें हल करने पर फ़्लैग मिलता है।" width="800" /></a>

DownUnderCTF के masked squares चैलेंज में जाँचें ढूँढें, उन्हें समीकरणों में बदलें
और मूल प्रोग्राम से फ़्लैग की पुष्टि करें।
[केस स्टडी पढ़ें](https://rea.tools/hi/showcase/ctf/)

### TH04: किसी DOS गेम की गोलियों के घेरे वापस पाएँ

<a href="https://rea.tools/hi/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16-16 गोलियों के दो घेरे, एक स्थिर और एक खिलाड़ी की ओर निशाना साधे हुए, जिनके बीच 16 कोण इकाइयों का फ़ासला है।" width="800" /></a>

पता करें कि PC-98 गेम गोलियों के घेरे में फ़ासला कैसे रखता है और उसे खिलाड़ी की
ओर कैसे मोड़ता है। [केस स्टडी पढ़ें](https://rea.tools/hi/showcase/th04/) ·
[रीकंस्ट्रक्शन रिपॉज़िटरी](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut प्रोजेक्ट के ड्राफ़्ट के संदर्भ ढूँढना

पता लगाएँ कि CapCut Desktop 9.8.0 स्थानीय ड्राफ़्ट फ़ाइलों का संदर्भ कहाँ देता है। जाँच
में एडिटर की लाइब्रेरी में `draft_info.json` और `draft_content.json` मिले। ReaCut, REA
के निष्कर्ष ऐप की एजेंट लाइब्रेरी में दर्ज करता है। ReaCut का डेमो सबटाइटल बनाने का
तरीका दिखाता है।
[जाँच पढ़ें](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[सबटाइटल का डेमो देखें](https://reacut.app/#agent) ·
[ReaCut रिपॉज़िटरी](https://github.com/Xiangyu-CAS/ReaCut)

[सभी केस स्टडी देखें](https://rea.tools/hi/showcase/)

REA से कुछ दिलचस्प किया? उसे किसी [issue](https://github.com/morluto/rea/issues)
या [pull request](https://github.com/morluto/rea/pulls) में शेयर करें, और बताएँ
कि टारगेट क्या था, आपका सवाल क्या था और आपको क्या मिला।

## REA कैसे काम करता है

1. **आप पूछते हैं** अपने एजेंट से, अपने कंप्यूटर पर मौजूद किसी ऐप, गेम या
   वेबसाइट के बारे में।
2. **REA अंदर झाँकता है** आपके एजेंट के लिए, Hopper, Ghidra या IDA जैसे टूल
   की मदद से, और फ़ीचर के पीछे का कोड ढूँढता है।
3. **आपका एजेंट सबूत पढ़ता है**: कोड, वह कहाँ इस्तेमाल होता है और क्या अब भी
   पता नहीं है। वह REA से आगे के सवाल भी पूछ सकता है।
4. **आपका एजेंट सीखी हुई बातों का इस्तेमाल करता है** फ़ीचर समझाने के लिए, या
   आपके प्रोजेक्ट के लिए उसका एक वर्शन बनाने और टेस्ट करने के लिए।

एजेंट MCP के ज़रिए REA से जुड़ते हैं, और कमांड-लाइन टूल भी यही स्टेप चलाता है।

<a id="current-status"></a>

## आप क्या एनालाइज़ कर सकते हैं

REA नेटिव बाइनरी, JavaScript और Electron ऐप, वेबसाइट, .NET असेंबली, Android
ऐप, फ़र्मवेयर, और रिकॉर्ड की गई रनटाइम व नेटवर्क गतिविधि को कवर करता है।
[सपोर्ट किए गए टारगेट और ज़रूरतें](../reference/supported-targets.md) और
[गाइड](https://rea.tools/hi/guides/) देखें।

आपका एजेंट किसी प्रोग्राम के चलते समय भी उसके अंदर देख सकता है, जैसे उसकी मेमोरी
पढ़ना, Frida से, या Linux पर GDB या Rizin से।

<a id="choosing-a-deep-analysis-provider"></a>

नेटिव डीकंपाइलेशन के लिए ऐसा प्रोवाइडर चुनें जो आपके टारगेट के फ़ॉर्मैट और
आपके कंप्यूटर के ऑपरेटिंग सिस्टम को सपोर्ट करता हो।
[गहरे एनालिसिस के लिए प्रोवाइडर चुनना](../reference/supported-targets.md#choosing-a-deep-analysis-provider) देखें। पहले से Ghidra या IDA इस्तेमाल करते हैं? देखें [AI एजेंट के साथ Ghidra या IDA इस्तेमाल करें](https://rea.tools/hi/guides/ghidra-ida-ai-agent/)।

## साथ में और क्या मिलता है

- **एक कमांड-लाइन टूल।** यही एनालिसिस अपने टर्मिनल से चलाएँ, जैसे
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`।
  [CLI और Evidence गाइड](../getting-started/cli.md) देखें।
- **एजेंट के लिए अभ्यास के माहौल।** रिकॉर्ड किए गए वेब सेशन या Linux डेस्कटॉप
  ऐप की एक लोकल कॉपी बनाएँ, ताकि एजेंट कोई टास्क अभ्यास कर सके और अपना नतीजा
  जाँच सके। [RL एनवायरनमेंट बनाएँ](https://rea.tools/hi/guides/rl-environments/) देखें।

## सवाल

सोच रहे हैं कि क्या आपको Hopper चाहिए, क्या आपका ऐप कहीं अपलोड होता है, या कुछ
गड़बड़ हो जाए तो क्या करें? [अक्सर पूछे जाने वाले सवालों](https://rea.tools/hi/faq/)
में जवाब हैं, और आप [Discord](https://discord.gg/GkcryMnJDM) पर कभी भी पूछ
सकते हैं।

## डॉक्यूमेंटेशन

वेबसाइट की [उदाहरणों वाली गाइड](https://rea.tools/hi/guides/) से शुरू करें।
सटीक विकल्पों, ज़रूरी चीज़ों और नतीजों के कॉन्ट्रैक्ट के लिए:

- [इंस्टॉलेशन और सेटअप](../getting-started/installation.md): एजेंट रजिस्ट्रेशन, प्रोवाइडर कॉन्फ़िगरेशन, अपडेट और अनइंस्टॉल।
- [तैयारी की जाँच और ट्रबलशूटिंग](../getting-started/installation.md#check-readiness-for-your-task): किसी एक एजेंट या एनालिसिस इंजन की जाँच।
- [CLI और Evidence](../getting-started/cli.md): कमांड, प्रोवाइडर चुनना, स्नैपशॉट, इम्पोर्ट/एक्सपोर्ट और एग्ज़िट स्टेटस।
- [MCP कॉन्ट्रैक्ट](../reference/mcp-contracts.md) और [एजेंट प्रॉम्प्ट](../getting-started/mcp-prompts.md): टूल के नतीजे, सेशन और गाइड की गई जाँचें।
- [टूल कैटलॉग](../reference/mcp-contracts.md#generated-catalog): टूल, प्रोवाइडर और CLI कमांड की अपने-आप बनी सूची।

सुरक्षा से जुड़ी कमज़ोरियाँ [SECURITY.md](../../SECURITY.md) के ज़रिए रिपोर्ट करें।

## कम्युनिटी

- **[Discord](https://discord.gg/GkcryMnJDM)**: सवाल पूछें और बताएँ कि आप क्या जाँच रहे हैं।
- **[X (@reatools)](https://x.com/reatools)**: नए रिलीज़ और नई केस स्टडी।
- **[GitHub issues](https://github.com/morluto/rea/issues)**: बग रिपोर्ट करें या कोई फ़ीचर या फ़ाइल फ़ॉर्मैट माँगें।

## योगदान दें

REA में आपकी मदद का हमें इंतज़ार है! बग रिपोर्ट करने या कोई फ़ीचर सुझाने के लिए
[एक issue खोलें](https://github.com/morluto/rea/issues), या कोड या डॉक्यूमेंटेशन
बेहतर बनाने के लिए [pull request भेजें](https://github.com/morluto/rea/pulls)।
डेवलपमेंट सेटअप और जाँचों के लिए [CONTRIBUTING.md](../../CONTRIBUTING.md) देखें,
और वेरिफ़िकेशन के अलग-अलग चरणों के लिए [टेस्टिंग गाइड](../development/testing.md) देखें।

REA इस्तेमाल करने, बग रिपोर्ट करने, बिल्ड टेस्ट करने और फ़िक्स में योगदान देने
वाले हर व्यक्ति का धन्यवाद।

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
