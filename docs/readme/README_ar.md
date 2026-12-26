<div align="center">

<img src="../assets/rea-logo.png" alt="شعار REA: هندسة عكسية لأي شيء" width="200">

# REA: هندسة عكسية لأي شيء

**وجدت ميزة تعجبك؟ افهم طريقة عملها حتى مستوى الشيفرة الثنائية.**

اسأل وكيل البرمجة الخاص بك عن تطبيق أو لعبة أو موقع. يتيح له REA أن ينظر إلى الداخل،<br />
ويشرح طريقة عمل الميزة، ويعرض الأدلة، ويبني نسخة منها لمشروعك.

[![نجوم GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![التنزيلات الشهرية من npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![ترخيص MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · **العربية** · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ar/get-started/"><img alt="ابدأ الآن" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="انضم إلينا على Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="تابع REA على X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="وكيل البرمجة الخاص بك يسأل REA عمّا يفعله /usr/bin/true. يفتح REA البرنامج في Hopper، ويجد نقطة الدخول عند العنوان 0x100000368، ويعرض التعليمتين: mov w0, #0x0 وret. يُبلغ البرنامج بالنجاح ثم ينتهي." width="1000" />

<sub>REA يفتح برنامجًا حقيقيًا في Hopper لأحد الوكلاء. تأتي الإجابة مع التعليمات التي تستند إليها.</sub>

</div>

## ماذا يفعل REA

هل وجدت في تطبيق ميزة تريد إضافتها إلى منتجك؟ اطلب من وكيلك استقصاءها
باستخدام REA. يستطيع فحص التطبيق من دون شيفرته المصدرية، وشرح طريقة عمل
الميزة، وعرض الأدلة، ثم بناء نسخة تناسب مشروعك.

يربط REA وكيلك بأدوات لفحص الملفات الثنائية للشيفرة الأصلية، وتطبيقات
JavaScript وElectron، وتجميعات .NET، والمواقع. يمكنك أيضًا استخدام الأدوات
نفسها من الطرفية. يجري التحليل على جهازك، وتتضمن النتائج الأدلة والقيود التي
تستند إليها كل خلاصة.

## البدء

**[اتبع دليل الإعداد على rea.tools](https://rea.tools/ar/get-started/)**. يرشدك
الدليل خطوة بخطوة بحسب جهازك ووكيلك، ويعطيك نصًا جاهزًا تلصقه ليتولى وكيلك
إعداد REA نيابةً عنك.

لم تستخدم وكيل ذكاء اصطناعي من قبل؟ ابدأ بـ[دليل المبتدئين](https://rea.tools/ar/guides/new-to-ai-agents/). هل المصطلح جديد عليك؟ اقرأ [ما الهندسة العكسية](https://rea.tools/ar/guides/what-is-reverse-engineering/).

بعد تثبيت [Node.js](https://rea.tools/ar/get-started/#install-node)، شغّل هذا
الأمر من مجلد موثوق خارج المشروع الذي تريد تحليله:

```bash
npx rea-agents setup
```

اختر وكيلك، ووافق على خطة الإعداد، ثم أعد تشغيل الوكيل. يحتفظ الإعداد أولًا
بنسخة احتياطية من إعداداتك الحالية. يمكن لتحليل الشيفرة الأصلية استخدام Hopper
أو Ghidra أو IDA أو Kuna إن كان لديك أحدها؛ ويمكن للإعداد تثبيت Hopper لك بعد
أن يستأذنك. ثم جرّب [أول استقصاء لك](https://rea.tools/ar/first-investigation/).

للتحديث لاحقًا، شغّل `npx rea-agents@latest setup` مرة أخرى، أو اطلب من وكيلك
تحديث REA. احصل على REA من هذا المستودع فقط، أو من [rea.tools](https://rea.tools/ar/)
أو من [حزمة rea-agents على npm](https://www.npmjs.com/package/rea-agents).

يعمل الإعداد مع [الوكلاء المدعومين](../getting-started/installation.md#supported-agents)؛
ويمكن للوكلاء الآخرين الذين يدعمون خوادم MCP المحلية استخدام
[التسجيل اليدوي](../getting-started/installation.md#mcp-registry). ويشرح
[دليل التثبيت](../getting-started/installation.md) أيضًا التحديثات واستكشاف
الأخطاء وإصلاحها.

## دراسات الحالة

يبدأ كل مثال بسؤال واحد يُطرح على وكيل. اقرأ دراسة الحالة لترى الأدلة التي
أعادها REA وكيف جرى التحقق من النتيجة.

### لعبة الديناصور: غيّر سرعة اللعبة

<a href="https://rea.tools/ar/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="لعبة الديناصور المعاد بناؤها في منتصف قفزة مع شريط تمرير للسرعة، بجانب إجابة الوكيل: تبدأ السرعة من 6 وتزداد بمقدار 0.001 مع كل تحديث، ما دامت أقل من 13." width="800" /></a>

اعثر على القاعدة التي تجعل اللعبة تتسارع، ثم أعد بناءها مع شريط تمرير للسرعة.
[العب اللعبة المعاد بناؤها](https://rea.tools/ar/examples/dino-lab/)

### Notion: تتبّع عملية النسخ من الصفحة إلى الحافظة

<a href="https://rea.tools/ar/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="مسار أمر النسخ في Notion، من الصفحة مرورًا بـ preload والعملية الرئيسية وصولًا إلى حافظة Electron، عبر القناة notion:clipboard:write." width="800" /></a>

تتبّع خطوة بخطوة كيف ينسخ تطبيق Notion لسطح المكتب النص وHTML، مع الشيفرة في
كل خطوة. [اقرأ دراسة الحالة](https://rea.tools/ar/showcase/notion/)

### Aegis: أعد بناء رموز تسجيل الدخول في تطبيق Android

<a href="https://rea.tools/ar/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="عرض توضيحي يحوّل وقتًا على الساعة إلى فترة مدتها 30 ثانية ورمز من ست خانات، بجانب إجابة الوكيل: يمزج التطبيق رقم الفترة مع مفتاح الحساب." width="800" /></a>

اكتشف كيف يُنشئ تطبيق المصادقة Aegis رموز تسجيل الدخول المكوّنة من ست خانات،
ثم أعد بناء الحساب مع ساعة يمكنك تحريكها. [اقرأ دراسة الحالة](https://rea.tools/ar/showcase/aegis/)

### DX-Ball: استعد توزيع الصوت في لعبة

<a href="https://rea.tools/ar/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="حساب توزيع الصوت في DX-Ball، من الدالة عند العنوان 0x00406400 إلى شيفرة C مُصانة جرى التحقق منها مقابل 3,205 حالة من البرنامج الأصلي." width="800" /></a>

استعد الطريقة التي يحدد بها موضع الطوبة الجهة التي تسمع منها صوت الاصطدام،
وتحقق من شيفرة C المعاد بناؤها مقابل الأصل في 3,205 حالة.
[اقرأ دراسة الحالة](https://rea.tools/ar/showcase/dx-ball/) ·
[مستودع إعادة البناء](https://github.com/N0zoM1z0/dx-ball)

### CTF: حلّ برنامج التحقق من العلم

<a href="https://rea.tools/ar/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="إحدى أقنعة برنامج التحقق من العلم وهي تختار موضعًا واحدًا، بجانب إجابة الوكيل: 26 قناعًا تعطي 26 معادلة، وحلّها يكشف العلم." width="800" /></a>

اعثر على عمليات التحقق في تحدي masked squares من DownUnderCTF، وحوّلها إلى
معادلات، ثم أكّد العلم باستخدام البرنامج الأصلي.
[اقرأ دراسة الحالة](https://rea.tools/ar/showcase/ctf/)

### TH04: استعد حلقات الرصاص في لعبة DOS

<a href="https://rea.tools/ar/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="حلقتان من 16 رصاصة، إحداهما ثابتة والأخرى موجّهة نحو اللاعب، تفصل بين رصاصاتها 16 وحدة زاوية." width="800" /></a>

اكتشف كيف توزّع لعبة PC-98 حلقة من الرصاص وتوجّهها نحو اللاعب.
[اقرأ دراسة الحالة](https://rea.tools/ar/showcase/th04/) ·
[مستودع إعادة البناء](https://github.com/N0zoM1z0/th04)

### ReaCut — تتبّع الإشارات إلى مسودات مشاريع CapCut

اعثر على مواضع إشارة CapCut Desktop 9.8.0 إلى ملفات المسودات المحلية. وجد التحقيق
الاسمين `draft_info.json` و`draft_content.json` في مكتبة المحرّر، ويسجّل ReaCut نتائج
REA في مكتبة الوكيل داخل التطبيق. يعرض العرض التجريبي لـ ReaCut طريقة عمل الترجمة
النصية.
[اقرأ التحقيق](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[شاهد عرض الترجمة النصية](https://reacut.app/#agent) ·
[مستودع ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[اطّلع على جميع دراسات الحالة](https://rea.tools/ar/showcase/)

هل استخدمت REA في شيء مثير للاهتمام؟ شاركه في
[issue](https://github.com/morluto/rea/issues) أو
[pull request](https://github.com/morluto/rea/pulls)، واذكر الهدف وسؤالك وما
توصلت إليه.

## كيف يعمل REA

1. **تسأل** وكيلك عن تطبيق أو لعبة أو موقع على جهازك.
2. **ينظر REA إلى الداخل** نيابةً عن وكيلك، باستخدام أدوات مثل Hopper أو
   Ghidra أو IDA، ويجد الشيفرة التي تقف وراء الميزة.
3. **يقرأ وكيلك الأدلة**: الشيفرة، وأماكن استخدامها، وما لا يزال مجهولًا.
   ويمكنه أن يطرح على REA أسئلة إضافية.
4. **يستخدم وكيلك ما تعلّمه** لشرح الميزة، أو لبناء نسخة منها لمشروعك
   واختبارها.

تتصل الوكلاء بـ REA عبر MCP، وتنفّذ أداة سطر الأوامر الخطوات نفسها.

<a id="current-status"></a>

## ما الذي يمكنك تحليله

يغطي REA الملفات الثنائية للشيفرة الأصلية، وتطبيقات JavaScript وElectron،
والمواقع، وتجميعات .NET، وتطبيقات Android، والبرامج الثابتة، ونشاط التشغيل
ونشاط الشبكة المسجّلين. راجع
[التنسيقات المدعومة والمتطلبات](../reference/supported-targets.md) و
[الأدلة](https://rea.tools/ar/guides/).

ويمكن لوكيلك أيضًا أن ينظر داخل برنامج أثناء تشغيله، مثلًا لقراءة ذاكرته،
باستخدام Frida، أو باستخدام GDB أو Rizin على Linux.

<a id="choosing-a-deep-analysis-provider"></a>

لفك تجميع الشيفرة الأصلية، اختر موفّرًا يدعم تنسيق هدفك ونظام تشغيل جهازك.
راجع [اختيار موفّر التحليل المتعمق](../reference/supported-targets.md#choosing-a-deep-analysis-provider). هل تستخدم Ghidra أو IDA بالفعل؟ راجع [استخدام Ghidra أو IDA مع وكيل ذكاء اصطناعي](https://rea.tools/ar/guides/ghidra-ida-ai-agent/).

## ماذا يتضمن أيضًا

- **أداة سطر أوامر.** شغّل التحليل نفسه من الطرفية، مثلًا
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  راجع [دليل CLI وEvidence](../getting-started/cli.md).
- **بيئات تدريب للوكلاء.** ابنِ نسخة محلية من جلسة ويب مسجّلة أو من تطبيق سطح
  مكتب يعمل على Linux، ليتدرّب الوكيل على مهمة ويتحقق من نتيجتها. راجع
  [إنشاء بيئة تعلم معزز](https://rea.tools/ar/guides/rl-environments/).

## أسئلة

هل تتساءل إن كنت تحتاج إلى Hopper، أو إن كان تطبيقك سيُرفع إلى مكان ما، أو
ماذا تفعل عندما يتعطل شيء؟ ستجد الإجابات في [الأسئلة الشائعة](https://rea.tools/ar/faq/)،
ويسعدنا دائمًا أن تسأل على [Discord](https://discord.gg/GkcryMnJDM).

## التوثيق

ابدأ بـ [الأدلة العملية](https://rea.tools/ar/guides/) على الموقع. للخيارات
الدقيقة والمتطلبات وعقود النتائج:

- [التثبيت والإعداد](../getting-started/installation.md): تسجيل الوكلاء، وتهيئة الموفّرين، والتحديثات، وإلغاء التثبيت.
- [الجاهزية واستكشاف الأخطاء](../getting-started/installation.md#check-readiness-for-your-task): تشخيص وكيل أو محرك تحليل محدد.
- [CLI وEvidence](../getting-started/cli.md): الأوامر، واختيار الموفّر، واللقطات، والاستيراد/التصدير، وحالات الخروج.
- [عقود MCP](../reference/mcp-contracts.md) و[تعليمات الوكلاء](../getting-started/mcp-prompts.md): نتائج الأدوات، والجلسات، والاستقصاءات الموجّهة.
- [كتالوج الأدوات](../reference/mcp-contracts.md#generated-catalog): قائمة مولّدة بالأدوات والموفّرين وأوامر CLI.

أبلغ عن الثغرات الأمنية وفق [SECURITY.md](../../SECURITY.md).

## المجتمع

- **[Discord](https://discord.gg/GkcryMnJDM)**: اطرح أسئلتك وشارك ما تستقصيه.
- **[X (@reatools)](https://x.com/reatools)**: الإصدارات الجديدة ودراسات الحالة الجديدة.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: أبلغ عن خطأ أو اطلب ميزة أو دعم تنسيق ملفات.

## المساهمة

نرحّب بمساعدتك في تطوير REA! [افتح issue](https://github.com/morluto/rea/issues)
للإبلاغ عن خطأ أو اقتراح ميزة، أو [أرسل pull request](https://github.com/morluto/rea/pulls)
لتحسين الشيفرة أو التوثيق. راجع [CONTRIBUTING.md](../../CONTRIBUTING.md) لإعداد
بيئة التطوير والفحوص، و[دليل الاختبار](../development/testing.md) لمسارات
التحقق.

شكرًا لكل من يستخدم REA، ويبلّغ عن الأخطاء، ويختبر إصدارات البناء، ويساهم
بالإصلاحات.

<a href="https://rea.tools/ar/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="المساهمون في REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="سجل نجوم REA على GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## إخلاء المسؤولية

راجع [DISCLAIMER.md](../../DISCLAIMER.md) للحصول على إرشادات الاستخدام المسؤول.

يشمل موقف المشروع من الاستخدام غير القانوني أو غير المصرّح به جميع إصدارات REA
وقنوات توزيعه ومنصاته؛ وتحتفظ كل نسخة بالتراخيص المنطبقة عليها.

REA مخصص للبحث والتعليم والتشغيل البيني وحفظ البرمجيات بشكل قانوني، ولتحليل
البرمجيات التي تملكها أو لديك تفويض لفحصها.

## الترخيص

[MIT](../../LICENSE)

الشيفرة التي كتبها مؤلفو REA مرخّصة بموجب MIT. تحتفظ مواد الأطراف الثالثة
بتراخيصها وإشعارات حقوق النشر الخاصة بها؛ راجع
[إشعارات الأطراف الثالثة](../../THIRD_PARTY_NOTICES.md) للاطلاع على قائمة
التبعيات ونصوص التراخيص المحفوظة وشروط الأدوات الخارجية.

**يجب أن تحصل على الأدوات التجارية بطريقة قانونية وأن تكون مخوّلًا باستخدامها**،
بما في ذلك أدوات فك التجميع IDA Pro / Hex-Rays وHopper وJEB، وفق تراخيصها
المنطبقة. لا يمنح REA أي ترخيص أو مفتاح أو حق تفعيل لأي أداة. تظل النسخ
التجريبية ونسخ العرض خاضعة لشروط المورّدين، بما في ذلك القيود المتعلقة
بالمستخدمين والميزات والأتمتة ومشاركة المخرجات. النسخ المكسورة الحماية،
والمفاتيح المسروقة، ومشاركة المفاتيح دون تصريح، والتحايل على قيود الترخيص كلها
غير مصرّح بها. لا تعدّل هذه الإرشادات ترخيص MIT أو تراخيص الأطراف الثالثة.
