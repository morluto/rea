<div align="center">

<img src="../assets/rea-logo.png" alt="Лого на REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**Харесва ви функция в някое приложение? Разберете как работи, чак до ниво бинарен код.**

Попитайте своя агент за програмиране за приложение, игра или уебсайт. REA му позволява да надникне вътре,<br />
да обясни как работи дадена функция, да покаже доказателствата и да изгради подобна версия за вашия проект.

[![Звезди в GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Месечни изтегляния от npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Лиценз MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · **Български** · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/bg/get-started/"><img alt="Започнете оттук" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Присъединете се към нас в Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Последвайте REA в X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Вашият агент за програмиране пита REA какво прави /usr/bin/true. REA го отваря в Hopper, намира началната точка на адрес 0x100000368 и показва двете инструкции: mov w0, #0x0 и ret. Програмата съобщава за успех и приключва." width="1000" />

<sub>REA отваря истинска програма в Hopper за агент. Отговорът идва заедно с инструкциите зад него.</sub>

</div>

## Какво прави REA

Видели сте функция в приложение и искате същата във вашия продукт? Помолете
агента си да я проучи с REA. Той може да изследва приложението без изходния му
код, да обясни как работи функцията, да покаже доказателствата и да изгради
подобна версия за вашия проект.

REA свързва агента ви с инструменти за изследване на нативни бинарни файлове,
JavaScript и Electron приложения, .NET асемблита и уебсайтове. Същите инструменти
можете да използвате и от терминала. Анализът се извършва на вашия компютър, а
резултатите включват доказателствата и ограниченията зад всеки извод.

## Първи стъпки

**[Следвайте ръководството за настройка на rea.tools](https://rea.tools/bg/get-started/)**.
То ви превежда през всяка стъпка за вашия компютър и агент и ви дава текст,
който можете да поставите, за да настрои агентът REA вместо вас.

Никога не сте използвали ИИ агент? Започнете с [ръководството за начинаещи](https://rea.tools/bg/guides/new-to-ai-agents/). Терминът е нов за вас? Прочетете [какво е обратно инженерство](https://rea.tools/bg/guides/what-is-reverse-engineering/).

След като инсталирате [Node.js](https://rea.tools/bg/get-started/#install-node),
изпълнете тази команда от надеждна папка извън проекта, който ще анализирате:

```bash
npx rea-agents setup
```

Изберете агента си, одобрете плана за настройка и рестартирайте агента.
Настройката първо прави резервно копие на текущата ви конфигурация. Нативният
анализ може да използва Hopper, Ghidra, IDA или Kuna, ако имате някой от тях;
настройката може да инсталира Hopper вместо вас, след като ви попита. След това
опитайте [първото си проучване](https://rea.tools/bg/first-investigation/).

За да обновите по-късно, изпълнете отново `npx rea-agents@latest setup` или
помолете агента си да обнови REA. Изтегляйте REA само от това хранилище, от
[rea.tools](https://rea.tools/bg/) или от
[npm пакета rea-agents](https://www.npmjs.com/package/rea-agents).

Настройката работи с [поддържаните агенти](../getting-started/installation.md#supported-agents);
други агенти, които поддържат локални MCP сървъри, могат да използват
[ръчна регистрация](../getting-started/installation.md#mcp-registry).
[Ръководството за инсталиране](../getting-started/installation.md) описва и
обновяването и отстраняването на проблеми.

## Примери

Всеки пример започва с един въпрос към агент. Прочетете казуса, за да видите
доказателствата, които REA върна, и как беше проверен резултатът.

### Играта с динозавъра: променете колко бързо върви

<a href="https://rea.tools/bg/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Пресъздадената игра с динозавъра по време на скок, с плъзгач за скоростта, до отговора на агента: скоростта започва от 6 и нараства с 0,001 при всяко обновяване, докато е под 13." width="800" /></a>

Намерете правилото, което ускорява играта, и я пресъздайте с плъзгач за
скоростта. [Играйте пресъздадената игра](https://rea.tools/bg/examples/dino-lab/)

### Notion: проследете копирането от страницата до клипборда

<a href="https://rea.tools/bg/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Пътят на действието за копиране в Notion: от страницата през preload и главния процес до клипборда на Electron, свързани чрез канала notion:clipboard:write." width="800" /></a>

Проследете стъпка по стъпка как десктоп приложението на Notion копира текст и
HTML, с кода на всяка стъпка. [Прочетете казуса](https://rea.tools/bg/showcase/notion/)

### Aegis: пресъздайте кодовете за вход на Android приложение

<a href="https://rea.tools/bg/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Демонстрация, която превръща часа в 30-секунден интервал и шестцифрен код, до отговора на агента: приложението смесва номера на интервала с ключа на акаунта." width="800" /></a>

Разберете как приложението за удостоверяване Aegis създава шестцифрените си
кодове за вход и пресъздайте изчислението с часовник, който можете да местите.
[Прочетете казуса](https://rea.tools/bg/showcase/aegis/)

### DX-Ball: възстановете позиционирането на звука в игра

<a href="https://rea.tools/bg/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Изчислението за позициониране на звука в DX-Ball: от функцията на адрес 0x00406400 до поддържан C код, проверен срещу 3205 оригинални случая." width="800" /></a>

Разберете как позицията на тухлата определя откъде чувате удара и проверете
пресъздадения C код срещу оригинала в 3205 случая.
[Прочетете казуса](https://rea.tools/bg/showcase/dx-ball/) ·
[Хранилище с реконструкцията](https://github.com/N0zoM1z0/dx-ball)

### CTF: решете проверка на флаг

<a href="https://rea.tools/bg/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Една от маските на проверката на флага, която избира една-единствена позиция, до отговора на агента: 26 маски дават 26 уравнения, а решаването им дава флага." width="800" /></a>

Намерете проверките в задачата с маскираните квадрати от DownUnderCTF,
превърнете ги в уравнения и потвърдете флага с оригиналната програма.
[Прочетете казуса](https://rea.tools/bg/showcase/ctf/)

### TH04: възстановете кръговете от куршуми в DOS игра

<a href="https://rea.tools/bg/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Два кръга от по 16 куршума, единият неподвижен, а другият насочен към играча, разположени на 16 ъглови единици един от друг." width="800" /></a>

Разберете как играта за PC-98 разпределя кръг от куршуми и го насочва към
играча. [Прочетете казуса](https://rea.tools/bg/showcase/th04/) ·
[Хранилище с реконструкцията](https://github.com/N0zoM1z0/th04)

### ReaCut — Откриване на препратки към черновите на проекти в CapCut

Вижте къде CapCut Desktop 9.8.0 препраща към локални файлове с чернови. Проучването
откри `draft_info.json` и `draft_content.json` в библиотеката на редактора, а ReaCut
записва резултатите от REA в библиотеката на агента в приложението. Демонстрацията на
ReaCut показва как се създават субтитри.
[Прочетете проучването](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Гледайте демонстрацията за субтитри](https://reacut.app/#agent) ·
[Хранилище на ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Вижте всички казуси](https://rea.tools/bg/showcase/)

Използвали сте REA за нещо интересно? Споделете го в
[issue](https://github.com/morluto/rea/issues) или в
[pull request](https://github.com/morluto/rea/pulls), като посочите целта,
въпроса си и какво открихте.

## Как работи REA

1. **Вие питате** агента си за приложение, игра или уебсайт на вашия компютър.
2. **REA надниква вътре** вместо агента ви с инструменти като Hopper, Ghidra или
   IDA и намира кода зад функцията.
3. **Агентът ви чете доказателствата**: кода, къде се използва и какво все още не
   е известно. Той може да зададе на REA допълнителни въпроси.
4. **Агентът ви използва наученото**, за да обясни функцията или да изгради и
   тества подобна версия за вашия проект.

Агентите се свързват с REA чрез MCP, а инструментът за командния ред изпълнява
същите стъпки.

<a id="current-status"></a>

## Какво можете да анализирате

REA обхваща нативни бинарни файлове, JavaScript и Electron приложения,
уебсайтове, .NET асемблита, Android приложения, фърмуер и записана активност по
време на изпълнение и в мрежата. Вижте
[поддържаните цели и изисквания](../reference/supported-targets.md) и
[ръководствата](https://rea.tools/bg/guides/).

Агентът ви може също да погледне в програма, докато тя работи, например за да
прочете паметта ѝ, с Frida или с GDB или Rizin в Linux.

<a id="choosing-a-deep-analysis-provider"></a>

За нативна декомпилация изберете доставчик, който поддържа формата на целта и
операционната система на компютъра ви. Вижте
[избор на доставчик за задълбочен анализ](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Вече използвате Ghidra или IDA? Вижте [Ghidra или IDA с ИИ агент](https://rea.tools/bg/guides/ghidra-ida-ai-agent/).

## Още в комплекта

- **Инструмент за командния ред.** Изпълнете същия анализ от терминала,
  например `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Вижте [ръководството за CLI и Evidence](../getting-started/cli.md).
- **Среди за упражнения на агенти.** Изградете локално копие на записана уеб
  сесия или на Linux десктоп приложение, в което агентът да упражни задача и да
  провери резултата си. Вижте
  [Изградете RL среда](https://rea.tools/bg/guides/rl-environments/).

## Въпроси

Чудите се дали ви трябва Hopper, дали приложението ви се качва някъде или какво
да правите, когато нещо се счупи? [Често задаваните въпроси](https://rea.tools/bg/faq/)
имат отговорите, а в [Discord](https://discord.gg/GkcryMnJDM) винаги сте добре
дошли да попитате.

## Документация

Започнете с [практическите ръководства](https://rea.tools/bg/guides/) на уебсайта.
За точните опции, предварителните изисквания и договорите за резултатите:

- [Инсталиране и настройка](../getting-started/installation.md): регистриране на агенти, конфигуриране на доставчици, обновяване и деинсталиране.
- [Готовност и отстраняване на проблеми](../getting-started/installation.md#check-readiness-for-your-task): диагностика на конкретен агент или двигател за анализ.
- [CLI и Evidence](../getting-started/cli.md): команди, избор на доставчик, моментни снимки, импорт/експорт и изходни статуси.
- [MCP договори](../reference/mcp-contracts.md) и [подсказки за агенти](../getting-started/mcp-prompts.md): резултати от инструментите, сесии и насочвани изследвания.
- [Каталог с инструменти](../reference/mcp-contracts.md#generated-catalog): генериран списък с инструменти, доставчици и CLI команди.

Съобщавайте за уязвимости чрез [SECURITY.md](../../SECURITY.md).

## Общност

- **[Discord](https://discord.gg/GkcryMnJDM)**: задавайте въпроси и споделяйте какво проучвате.
- **[X (@reatools)](https://x.com/reatools)**: нови версии и нови примери.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: съобщете за грешка или поискайте функция или файлов формат.

## Принос към проекта

Ще се радваме на помощта ви с REA! [Отворете issue](https://github.com/morluto/rea/issues),
за да съобщите за грешка или да предложите функция, или
[изпратете pull request](https://github.com/morluto/rea/pulls), за да подобрите
кода или документацията. Вижте [CONTRIBUTING.md](../../CONTRIBUTING.md) за
настройка на средата за разработка и проверките, и
[ръководството за тестване](../development/testing.md) за видовете проверки.

Благодарим на всички, които използват REA, съобщават за грешки, тестват версии и
допринасят с поправки.

<a href="https://rea.tools/bg/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Участници в проекта REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="История на звездите на REA в GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Отказ от отговорност

Вижте [DISCLAIMER.md](../../DISCLAIMER.md) за насоки за отговорна употреба.

Позицията на проекта относно незаконната или неразрешената употреба обхваща
всички версии, канали за разпространение и платформи на REA; всяко копие запазва
приложимите за него лицензи.

REA е предназначен за законни изследвания, обучение, оперативна съвместимост,
съхраняване на софтуер и анализ на софтуер, който притежавате или имате
разрешение да изследвате.

## Лиценз

[MIT](../../LICENSE)

Кодът, написан за проекта REA, е лицензиран под MIT. Материалите от трети страни
запазват собствените си лицензи и бележки за авторски права; вижте
[бележките за трети страни](../../THIRD_PARTY_NOTICES.md) за списъка със
зависимости, запазените текстове на лицензите и условията на външните
инструменти.

**Трябва да сте придобили законно търговските инструменти и да имате право да ги
използвате**, включително IDA Pro / декомпилаторите на Hex-Rays, Hopper и JEB,
съгласно приложимите им лицензи. REA не предоставя лиценз, ключ или право на
активиране за нито един инструмент. Пробните и демо версиите остават обект на
условията на производителя, включително ограниченията за брой потребители,
функции, автоматизация и споделяне на резултатите. Кракнати копия, откраднати
ключове, неразрешено споделяне на ключове и заобикаляне на лицензионни
ограничения не са разрешени. Тези насоки не изменят лиценза MIT или лицензите на
трети страни.
