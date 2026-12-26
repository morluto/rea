<div align="center" dir="rtl">

<img src="../assets/rea-logo.png" alt="لوگوی REA: مهندسی معکوس هر چیزی" width="200">

# REA: مهندسی معکوس هر چیزی

**قابلیتی دیده‌اید که دوستش دارید؟ سازوکارش را تا سطح باینری درک کنید.**

دربارهٔ یک برنامه، بازی یا وب‌سایت از ایجنت برنامه‌نویسی خود بپرسید. REA به آن اجازه می‌دهد درونش را ببیند،<br />
توضیح دهد یک قابلیت چگونه کار می‌کند، شواهد را نشان دهد و نسخه‌ای از آن را برای پروژهٔ شما بسازد.

[![ستاره‌های GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![دانلودهای ماهانهٔ npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![مجوز MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · **فارسی** · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/fa/get-started/"><img alt="شروع کنید" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="در Discord به ما بپیوندید" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="REA را در X دنبال کنید" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="ایجنت برنامه‌نویسی شما از REA می‌پرسد /usr/bin/true چه کاری انجام می‌دهد. REA آن را در Hopper باز می‌کند، نقطهٔ ورود را در 0x100000368 پیدا می‌کند و دو دستورالعمل را نشان می‌دهد: mov w0, #0x0 و ret. برنامه موفقیت را گزارش می‌دهد و خارج می‌شود." width="1000" />

<sub>REA یک برنامهٔ واقعی را برای ایجنت در Hopper باز می‌کند. پاسخ همراه با دستورالعمل‌هایی می‌آید که پشت آن هستند.</sub>

</div>

<div dir="rtl">

## REA چه می‌کند

قابلیتی در یک برنامه دیده‌اید که می‌خواهید در محصول خودتان داشته باشید؟ از
ایجنت خود بخواهید با REA آن را بررسی کند. ایجنت می‌تواند برنامه را بدون کد
منبعش بررسی کند، توضیح دهد آن قابلیت چگونه کار می‌کند، شواهد را نشان دهد و
نسخه‌ای از آن را برای پروژهٔ شما بسازد.

REA ایجنت شما را به ابزارهایی برای بررسی باینری‌های بومی، برنامه‌های JavaScript
و Electron، اسمبلی‌های .NET و وب‌سایت‌ها متصل می‌کند. همین ابزارها را از ترمینال
هم می‌توانید به کار ببرید. تحلیل روی رایانهٔ خود شما انجام می‌شود و نتایج،
شواهد و محدودیت‌های پشت هر نتیجه‌گیری را هم در بر دارند.

## شروع کنید

**[راهنمای راه‌اندازی را در rea.tools دنبال کنید](https://rea.tools/fa/get-started/)**.
این راهنما هر مرحله را برای رایانه و ایجنت شما توضیح می‌دهد و متنی آماده در
اختیارتان می‌گذارد که می‌توانید آن را بچسبانید تا ایجنت خودش REA را برایتان
راه‌اندازی کند.

تا حالا از دستیار هوش مصنوعی استفاده نکرده‌اید؟ از [راهنمای مبتدیان](https://rea.tools/fa/guides/new-to-ai-agents/) شروع کنید. این اصطلاح برایتان تازه است؟ بخوانید [مهندسی معکوس چیست](https://rea.tools/fa/guides/what-is-reverse-engineering/).

اگر [Node.js](https://rea.tools/fa/get-started/#install-node) نصب است، این دستور
را از پوشه‌ای قابل اعتماد، بیرون از پروژه‌ای که می‌خواهید تحلیل کنید، اجرا کنید:

```bash
npx rea-agents setup
```

ایجنت خود را انتخاب کنید، برنامهٔ راه‌اندازی را تأیید کنید و سپس ایجنت را دوباره
اجرا کنید. راه‌اندازی ابتدا از تنظیمات فعلی شما نسخهٔ پشتیبان می‌گیرد. تحلیل
بومی می‌تواند از Hopper، Ghidra، IDA یا Kuna استفاده کند، اگر یکی از آن‌ها را
داشته باشید؛ راه‌اندازی می‌تواند پس از پرسیدن از شما Hopper را نصب کند. سپس
[نخستین بررسی خود](https://rea.tools/fa/first-investigation/) را امتحان کنید.

برای به‌روزرسانی در آینده، دوباره `npx rea-agents@latest setup` را اجرا کنید، یا
از ایجنت خود بخواهید REA را به‌روز کند. REA را فقط از همین مخزن،
[rea.tools](https://rea.tools/fa/) یا
[بستهٔ npm به نام rea-agents](https://www.npmjs.com/package/rea-agents) دریافت کنید.

راه‌اندازی با [ایجنت‌های پشتیبانی‌شده](../getting-started/installation.md#supported-agents)
کار می‌کند؛ ایجنت‌های دیگری که از سرورهای MCP محلی پشتیبانی می‌کنند می‌توانند از
[ثبت دستی](../getting-started/installation.md#mcp-registry) استفاده کنند.
[راهنمای نصب](../getting-started/installation.md) به‌روزرسانی و رفع اشکال را هم
پوشش می‌دهد.

## نمونه‌های عملی

هر نمونه با یک پرسش از ایجنت شروع می‌شود. مطالعهٔ موردی را بخوانید تا ببینید REA
چه شواهدی برگرداند و نتیجه چگونه بررسی شد.

### بازی دایناسور: سرعت بازی را تغییر دهید

<a href="https://rea.tools/fa/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="بازی دایناسورِ بازسازی‌شده در میانهٔ پرش، با یک لغزندهٔ سرعت، کنار پاسخ ایجنت: سرعت از ۶ شروع می‌شود و تا وقتی کمتر از ۱۳ است، در هر به‌روزرسانی ۰٫۰۰۱ بیشتر می‌شود." width="800" /></a>

قاعده‌ای را که باعث تندتر شدن بازی می‌شود پیدا کنید، سپس بازی را با یک لغزندهٔ
سرعت از نو بسازید.
[بازی بازسازی‌شده را اجرا کنید](https://rea.tools/fa/examples/dino-lab/)

### Notion: مسیر یک کپی را از صفحه تا کلیپ‌بورد دنبال کنید

<a href="https://rea.tools/fa/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="مسیر عمل کپی در Notion، از صفحه، از طریق preload و فرایند اصلی، تا کلیپ‌بورد Electron که با کانال notion:clipboard:write به هم وصل شده‌اند." width="800" /></a>

دنبال کنید که برنامهٔ دسکتاپ Notion چگونه متن و HTML را کپی می‌کند، گام‌به‌گام و
با کد هر گام. [مطالعهٔ موردی را بخوانید](https://rea.tools/fa/showcase/notion/)

### Aegis: کدهای ورود یک برنامهٔ اندروید را از نو بسازید

<a href="https://rea.tools/fa/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="نمایشی که یک زمان ساعت را به یک بازهٔ ۳۰ ثانیه‌ای و یک کد شش‌رقمی تبدیل می‌کند، کنار پاسخ ایجنت: برنامه شمارهٔ بازه را با کلید حساب ترکیب می‌کند." width="800" /></a>

پیدا کنید احرازکنندهٔ Aegis کدهای ورود شش‌رقمی‌اش را چگونه می‌سازد، سپس همان
محاسبه را با ساعتی که می‌توانید جابه‌جایش کنید از نو بسازید.
[مطالعهٔ موردی را بخوانید](https://rea.tools/fa/showcase/aegis/)

### DX-Ball: جهت صدای یک بازی را بازیابی کنید

<a href="https://rea.tools/fa/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="محاسبهٔ جهت صدا در DX-Ball، از تابعی در 0x00406400 تا کد C نگهداری‌شده که با ۳٬۲۰۵ مورد اصلی مقایسه شده است." width="800" /></a>

بازیابی کنید که جایگاه یک آجر چگونه تعیین می‌کند صدای برخورد را از کدام سمت
بشنوید، و کد C بازسازی‌شده را در ۳٬۲۰۵ مورد با نسخهٔ اصلی مقایسه کنید.
[مطالعهٔ موردی را بخوانید](https://rea.tools/fa/showcase/dx-ball/) ·
[مخزن بازسازی](https://github.com/N0zoM1z0/dx-ball)

### CTF: یک بررسی‌کنندهٔ flag را حل کنید

<a href="https://rea.tools/fa/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="یکی از ماسک‌های بررسی‌کنندهٔ flag که تنها یک جایگاه را انتخاب می‌کند، کنار پاسخ ایجنت: ۲۶ ماسک ۲۶ معادله می‌دهند و حل آن‌ها flag را به دست می‌دهد." width="800" /></a>

بررسی‌های چالش masked squares در DownUnderCTF را پیدا کنید، آن‌ها را به معادله
تبدیل کنید و flag را با برنامهٔ اصلی تأیید کنید.
[مطالعهٔ موردی را بخوانید](https://rea.tools/fa/showcase/ctf/)

### TH04: حلقه‌های گلولهٔ یک بازی DOS را بازیابی کنید

<a href="https://rea.tools/fa/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="دو حلقهٔ ۱۶ گلوله‌ای، یکی ثابت و دیگری نشانه‌رفته به سمت بازیکن، با فاصلهٔ ۱۶ واحد زاویه از هم." width="800" /></a>

پیدا کنید این بازی PC-98 گلوله‌های یک حلقه را چگونه فاصله‌گذاری می‌کند و آن را
به سمت بازیکن نشانه می‌رود.
[مطالعهٔ موردی را بخوانید](https://rea.tools/fa/showcase/th04/) ·
[مخزن بازسازی](https://github.com/N0zoM1z0/th04)

### ReaCut — یافتن ارجاع‌ها به پیش‌نویس پروژه‌های CapCut

ببینید CapCut Desktop 9.8.0 در کجا به فایل‌های محلی پیش‌نویس ارجاع می‌دهد. در این بررسی،
`draft_info.json` و `draft_content.json` در کتابخانهٔ ویرایشگر پیدا شدند. ReaCut
یافته‌های REA را در کتابخانهٔ عاملِ برنامه ثبت می‌کند. دموی ReaCut فرایند ساخت زیرنویس
را نشان می‌دهد.
[مطالعهٔ بررسی](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[دیدن دموی زیرنویس](https://reacut.app/#agent) ·
[مخزن ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[دیدن همهٔ نمونه‌ها](https://rea.tools/fa/showcase/)

با REA چیز جالبی را بررسی کرده‌اید؟ آن را در یک
[issue](https://github.com/morluto/rea/issues) یا
[pull request](https://github.com/morluto/rea/pulls) با ما در میان بگذارید و
هدف، پرسش خود و یافته‌هایتان را بنویسید.

## REA چگونه کار می‌کند

1. **شما می‌پرسید**: از ایجنت خود دربارهٔ یک برنامه، بازی یا وب‌سایت روی رایانه‌تان
   می‌پرسید.
2. **REA درونش را می‌بیند**: برای ایجنت شما و با ابزارهایی مانند Hopper، Ghidra
   یا IDA، کدِ پشت آن قابلیت را پیدا می‌کند.
3. **ایجنت شما شواهد را می‌خواند**: کد، جاهایی که از آن استفاده می‌شود و آنچه
   هنوز نامعلوم است. می‌تواند پرسش‌های بعدی را هم از REA بپرسد.
4. **ایجنت شما از آموخته‌هایش استفاده می‌کند** تا قابلیت را توضیح دهد، یا نسخه‌ای
   از آن را برای پروژهٔ شما بسازد و آزمایش کند.

ایجنت‌ها از طریق MCP به REA وصل می‌شوند و ابزار خط فرمان همین مراحل را اجرا
می‌کند.

<a id="current-status"></a>

## چه چیزهایی را می‌توانید تحلیل کنید

REA باینری‌های بومی، برنامه‌های JavaScript و Electron، وب‌سایت‌ها، اسمبلی‌های .NET،
برنامه‌های اندروید، Firmware و فعالیت ضبط‌شدهٔ زمان اجرا و شبکه را پوشش می‌دهد.
[اهداف پشتیبانی‌شده و پیش‌نیازها](../reference/supported-targets.md) و
[راهنماها](https://rea.tools/fa/guides/) را ببینید.

ایجنت شما همچنین می‌تواند هنگام اجرای یک برنامه درون آن را ببیند، مثلاً حافظهٔ
آن را بخواند؛ با Frida، یا در Linux با GDB یا Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

برای دیکامپایل بومی، ابزاری را انتخاب کنید که از قالب هدف و سیستم‌عامل شما
پشتیبانی کند. [انتخاب ابزار تحلیل عمیق](../reference/supported-targets.md#choosing-a-deep-analysis-provider)
را ببینید. از قبل با Ghidra یا IDA کار می‌کنید؟ [استفاده از Ghidra یا IDA با دستیار هوش مصنوعی](https://rea.tools/fa/guides/ghidra-ida-ai-agent/) را ببینید.

## امکانات دیگر

- **یک ابزار خط فرمان.** همان تحلیل را از ترمینال اجرا کنید، برای نمونه
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [راهنمای CLI و شواهد](../getting-started/cli.md) را ببینید.
- **محیط‌های تمرین برای ایجنت‌ها.** از یک نشست وب ضبط‌شده یا یک برنامهٔ دسکتاپ
  لینوکس نسخه‌ای محلی بسازید تا ایجنت بتواند کاری را تمرین کند و نتیجه‌اش را
  بررسی کند. [ساخت یک محیط RL](https://rea.tools/fa/guides/rl-environments/) را
  ببینید.

## پرسش‌ها

می‌خواهید بدانید به Hopper نیاز دارید یا نه، آیا برنامهٔ شما آپلود می‌شود، یا
وقتی چیزی خراب شد چه کنید؟ [پرسش‌های متداول](https://rea.tools/fa/faq/) پاسخ‌ها را
دارد و همیشه می‌توانید در [Discord](https://discord.gg/GkcryMnJDM) هم بپرسید.

## مستندات

از [راهنماهای عملی وب‌سایت](https://rea.tools/fa/guides/) شروع کنید.
برای گزینه‌های دقیق، پیش‌نیازها و قراردادهای خروجی:

- [نصب و راه‌اندازی](../getting-started/installation.md): ثبت ایجنت، پیکربندی ارائه‌دهنده، به‌روزرسانی و حذف نصب.
- [آمادگی و رفع اشکال](../getting-started/installation.md#check-readiness-for-your-task): عیب‌یابی یک ایجنت یا موتور تحلیل.
- [CLI و شواهد](../getting-started/cli.md): دستورات، انتخاب ارائه‌دهنده، snapshotها، ورود/خروج داده و وضعیت‌های خروج.
- [قراردادهای MCP](../reference/mcp-contracts.md) و [پرامپت‌های ایجنت](../getting-started/mcp-prompts.md): نتایج ابزارها، نشست‌ها و بررسی‌های هدایت‌شده.
- [فهرست ابزارها](../reference/mcp-contracts.md#generated-catalog): فهرست تولیدشدهٔ ابزارها، ارائه‌دهندگان و دستورات CLI.

آسیب‌پذیری‌ها را از طریق [SECURITY.md](../../SECURITY.md) گزارش کنید.

## جامعه

- **[Discord](https://discord.gg/GkcryMnJDM)**: پرسش‌های خود را مطرح کنید و آنچه را بررسی می‌کنید با دیگران در میان بگذارید.
- **[X (@reatools)](https://x.com/reatools)**: نسخه‌های تازه و نمونه‌های عملی جدید.
- **[issueهای GitHub](https://github.com/morluto/rea/issues)**: خطایی را گزارش کنید یا قابلیت یا قالب فایل تازه‌ای درخواست کنید.

## مشارکت

از کمک شما به REA خوشحال می‌شویم! برای گزارش خطا یا پیشنهاد قابلیت
[یک issue باز کنید](https://github.com/morluto/rea/issues)، یا برای بهبود کد یا
مستندات [یک pull request بفرستید](https://github.com/morluto/rea/pulls). برای
راه‌اندازی محیط توسعه و بررسی‌ها [CONTRIBUTING.md](../../CONTRIBUTING.md) و برای
مراحل اعتبارسنجی [راهنمای آزمایش](../development/testing.md) را ببینید.

از همهٔ کسانی که از REA استفاده می‌کنند، خطاها را گزارش می‌دهند، buildها را
آزمایش می‌کنند و اصلاحات را ارسال می‌کنند سپاسگزاریم.

<a href="https://rea.tools/fa/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="مشارکت‌کنندگان REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="تاریخچهٔ ستاره‌های GitHub پروژهٔ REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## سلب مسئولیت

برای راهنمای استفادهٔ مسئولانه، [DISCLAIMER.md](../../DISCLAIMER.md) را ببینید.

موضع این پروژه دربارهٔ استفادهٔ غیرقانونی یا غیرمجاز، همهٔ نسخه‌ها، کانال‌های
توزیع و پلتفرم‌های REA را در بر می‌گیرد؛ هر نسخه مجوزهای مربوط به خود را حفظ
می‌کند.

REA برای پژوهش، آموزش، تعامل‌پذیری، حفظ نرم‌افزار و تحلیل نرم‌افزارهایی است که
مالک آن‌ها هستید یا اجازهٔ بررسی آن‌ها را دارید، در چارچوب قانون.

## مجوز

[MIT](../../LICENSE)

کدی که توسط REA نوشته شده تحت مجوز MIT منتشر می‌شود. مطالب شخص ثالث مجوزها و
اعلان‌های حق نشر خود را حفظ می‌کنند؛ برای فهرست وابستگی‌ها، متن مجوزهای
حفظ‌شده و شرایط ابزارهای خارجی، [اعلان‌های شخص ثالث](../../THIRD_PARTY_NOTICES.md)
را ببینید.

**شما باید ابزارهای تجاری را به‌طور قانونی تهیه کرده باشید و مجاز به استفاده از
آن‌ها باشید**، از جمله دیکامپایلرهای IDA Pro / Hex-Rays، Hopper و JEB، مطابق
مجوزهای مربوط به آن‌ها. REA هیچ مجوز ابزار، کلید یا حق فعال‌سازی‌ای اعطا نمی‌کند.
نسخه‌های آزمایشی و نمایشی همچنان تابع شرایط فروشنده هستند، از جمله محدودیت‌های
مربوط به کاربر، قابلیت‌ها، خودکارسازی و اشتراک‌گذاری خروجی. استفاده از نسخه‌های
کرک‌شده، کلیدهای سرقتی، اشتراک‌گذاری غیرمجاز کلید و دور زدن محدودیت‌های مجوز
مجاز نیست. این راهنما مجوز MIT یا مجوزهای شخص ثالث را تغییر نمی‌دهد.

</div>
