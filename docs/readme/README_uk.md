<div align="center">

<img src="../assets/rea-logo.png" alt="Логотип REA: Реверс-інжиніринг будь-чого" width="200">

# REA: Реверс-інжиніринг будь-чого

**Побачили цікаву функцію? Зрозумійте, як вона працює, аж до рівня двійкового коду.**

Запитайте свого агента для програмування про застосунок, гру чи сайт. REA дає йому змогу зазирнути всередину,<br />
пояснити, як працює функція, показати підтвердження й створити її версію для вашого проєкту.

[![Зірки на GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Щомісячні завантаження з npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Ліцензія MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · **Українська** · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/uk/get-started/"><img alt="Почати" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Приєднуйтеся до нас у Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Стежте за REA в X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Агент для програмування запитує REA, що робить /usr/bin/true. REA відкриває його в Hopper, знаходить точку входу за адресою 0x100000368 і показує дві інструкції: mov w0, #0x0 і ret. Програма повідомляє про успіх і завершується." width="1000" />

<sub>REA відкриває справжню програму в Hopper для агента. Відповідь надходить разом з інструкціями, на яких вона ґрунтується.</sub>

</div>

## Що робить REA

Побачили в застосунку функцію, яку хочете мати у власному продукті? Попросіть
агента дослідити її за допомогою REA. Він може вивчити застосунок без його
вихідного коду, пояснити, як працює функція, показати підтвердження й створити
її версію для вашого проєкту.

REA під'єднує вашого агента до інструментів для дослідження нативних бінарних
файлів, застосунків на JavaScript і Electron, збірок .NET і сайтів. Ці самі
інструменти можна використовувати й у терміналі. Аналіз виконується на вашому
комп'ютері, а результати містять підтвердження й обмеження кожного висновку.

## Початок роботи

**[Скористайтеся посібником із налаштування на rea.tools](https://rea.tools/uk/get-started/)**.
Він крок за кроком проведе вас через налаштування для вашого комп'ютера й
агента та дасть текст, який можна вставити, щоб агент налаштував REA замість
вас.

Ніколи не користувалися ШІ-агентом? Почніть із [посібника для новачків](https://rea.tools/uk/guides/new-to-ai-agents/). Уперше чуєте цей термін? Прочитайте, [що таке реверс-інжиніринг](https://rea.tools/uk/guides/what-is-reverse-engineering/).

Коли [Node.js](https://rea.tools/uk/get-started/#install-node) встановлено,
виконайте цю команду з довіреної теки поза проєктом, який плануєте аналізувати:

```bash
npx rea-agents setup
```

Виберіть агента, схваліть план налаштування й перезапустіть агента. Спершу
налаштування створює резервну копію вашої поточної конфігурації. Нативний аналіз
може використовувати Hopper, Ghidra, IDA або Kuna, якщо один із них у вас є;
налаштування може встановити Hopper за вас, попередньо запитавши дозволу. Потім
спробуйте [своє перше дослідження](https://rea.tools/uk/first-investigation/).

Щоб оновити REA згодом, знову виконайте `npx rea-agents@latest setup` або
попросіть агента оновити REA. Завантажуйте REA лише з цього репозиторію,
[rea.tools](https://rea.tools/uk/) або
[npm-пакета rea-agents](https://www.npmjs.com/package/rea-agents).

Налаштування працює з [підтримуваними агентами](../getting-started/installation.md#supported-agents);
інші агенти, що підтримують локальні MCP-сервери, можуть скористатися
[ручною реєстрацією](../getting-started/installation.md#mcp-registry).
[Посібник зі встановлення](../getting-started/installation.md) також описує
оновлення й усунення неполадок.

## Приклади

Кожен приклад починається з одного запитання до агента. Прочитайте дослідження,
щоб побачити, які підтвердження повернув REA і як перевіряли результат.

### Гра з динозавриком: змінити швидкість

<a href="https://rea.tools/uk/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Відтворена гра з динозавриком у стрибку з повзунком швидкості поруч із відповіддю агента: швидкість починається з 6 і зростає на 0,001 з кожним оновленням, поки вона нижча за 13." width="800" /></a>

Знайдіть правило, через яке гра пришвидшується, а потім відтворіть її з
повзунком швидкості. [Зіграти у відтворену гру](https://rea.tools/uk/examples/dino-lab/)

### Notion: простежити копіювання від сторінки до буфера обміну

<a href="https://rea.tools/uk/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Шлях дії копіювання в Notion: від сторінки через preload і головний процес до буфера обміну Electron, з'єднаних каналом notion:clipboard:write." width="800" /></a>

Простежте крок за кроком, як настільний застосунок Notion копіює текст і HTML, з
кодом для кожного кроку. [Прочитати дослідження](https://rea.tools/uk/showcase/notion/)

### Aegis: відтворити коди входу Android-застосунку

<a href="https://rea.tools/uk/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Демонстрація, що перетворює час на годиннику на 30-секундний блок і шестизначний код, поруч із відповіддю агента: застосунок поєднує номер блоку з ключем облікового запису." width="800" /></a>

З'ясуйте, як автентифікатор Aegis створює шестизначні коди входу, а потім
відтворіть обчислення з годинником, який можна переводити.
[Прочитати дослідження](https://rea.tools/uk/showcase/aegis/)

### DX-Ball: відновити панорамування звуку в грі

<a href="https://rea.tools/uk/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Обчислення панорамування звуку в DX-Ball: від функції за адресою 0x00406400 до підтримуваного коду на C, перевіреного на 3205 оригінальних випадках." width="800" /></a>

Відновіть, як положення цеглини визначає, з якого боку ви чуєте удар, і
порівняйте відтворений код на C з оригіналом на 3205 випадках.
[Прочитати дослідження](https://rea.tools/uk/showcase/dx-ball/) ·
[Репозиторій реконструкції](https://github.com/N0zoM1z0/dx-ball)

### CTF: розв'язати перевірку прапорця

<a href="https://rea.tools/uk/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Одна з масок перевірки прапорця вибирає одну позицію; поруч відповідь агента: 26 масок дають 26 рівнянь, а їхній розв'язок дає прапорець." width="800" /></a>

Знайдіть перевірки в завданні masked squares з DownUnderCTF, перетворіть їх на
рівняння й підтвердьте прапорець за допомогою оригінальної програми.
[Прочитати дослідження](https://rea.tools/uk/showcase/ctf/)

### TH04: відновити кільця куль у DOS-грі

<a href="https://rea.tools/uk/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Два кільця по 16 куль, одне нерухоме, а друге націлене на гравця, з кроком 16 одиниць кута." width="800" /></a>

З'ясуйте, як гра для PC-98 розташовує кільце куль і націлює його на гравця.
[Прочитати дослідження](https://rea.tools/uk/showcase/th04/) ·
[Репозиторій реконструкції](https://github.com/N0zoM1z0/th04)

### ReaCut — Пошук посилань на чернетки проєктів CapCut

З’ясуйте, де CapCut Desktop 9.8.0 посилається на локальні файли чернеток. Під час
дослідження в бібліотеці редактора знайшли `draft_info.json` і `draft_content.json`.
ReaCut зберігає результати REA в бібліотеці агентів застосунку. Демонстрація ReaCut
показує процес створення субтитрів.
[Прочитати дослідження](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Переглянути демонстрацію субтитрів](https://reacut.app/#agent) ·
[Репозиторій ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Усі приклади](https://rea.tools/uk/showcase/)

Дослідили з REA щось цікаве? Поділіться цим в
[issue](https://github.com/morluto/rea/issues) або
[pull request](https://github.com/morluto/rea/pulls): вкажіть ціль, ваше
запитання й те, що ви з'ясували.

## Як працює REA

1. **Ви запитуєте** агента про застосунок, гру чи сайт на вашому комп'ютері.
2. **REA зазирає всередину** замість агента за допомогою таких інструментів, як
   Hopper, Ghidra або IDA, і знаходить код, що стоїть за функцією.
3. **Агент читає підтвердження**: код, місця, де він використовується, і те,
   що досі невідомо. Він може ставити REA уточнювальні запитання.
4. **Агент використовує здобуті знання**, щоб пояснити функцію або створити й
   протестувати її версію для вашого проєкту.

Агенти під'єднуються до REA через MCP, а інструмент командного рядка виконує ті
самі кроки.

<a id="current-status"></a>

## Що можна аналізувати

REA працює з нативними бінарними файлами, застосунками на JavaScript і Electron,
сайтами, збірками .NET, Android-застосунками, прошивками, а також із записаною
активністю під час виконання й мережевою активністю. Див.
[підтримувані цілі й вимоги](../reference/supported-targets.md) і
[посібники](https://rea.tools/uk/guides/).

Агент також може зазирнути всередину програми під час її роботи, наприклад
прочитати її пам'ять, за допомогою Frida або, у Linux, GDB чи Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Для нативної декомпіляції виберіть засіб аналізу, який підтримує формат вашої
цілі й вашу операційну систему. Див.
[вибір засобу глибокого аналізу](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Уже користуєтеся Ghidra чи IDA? Див. [Ghidra та IDA разом із ШІ-агентом](https://rea.tools/uk/guides/ghidra-ida-ai-agent/).

## Також у комплекті

- **Інструмент командного рядка.** Запускайте той самий аналіз із термінала,
  наприклад
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Див. [посібник із CLI та Evidence](../getting-started/cli.md).
- **Тренувальні середовища для агентів.** Створіть локальну копію записаного
  вебсеансу або настільного застосунку Linux, щоб агент міг потренуватися у
  виконанні завдання й перевірити результат. Див.
  [Створення RL-середовища](https://rea.tools/uk/guides/rl-environments/).

## Запитання

Цікавить, чи потрібен Hopper, чи кудись завантажується ваш застосунок або що
робити, коли щось не працює? Відповіді є в
[поширених запитаннях](https://rea.tools/uk/faq/), і ви завжди можете запитати
в [Discord](https://discord.gg/GkcryMnJDM).

## Документація

Почніть із [практичних посібників](https://rea.tools/uk/guides/) на сайті.
Точні параметри, передумови й контракти результатів описано тут:

- [Встановлення й налаштування](../getting-started/installation.md): реєстрація агентів, конфігурація провайдерів, оновлення та видалення.
- [Готовність та усунення неполадок](../getting-started/installation.md#check-readiness-for-your-task): діагностика конкретного агента або рушія аналізу.
- [CLI та Evidence](../getting-started/cli.md): команди, вибір провайдера, знімки, імпорт/експорт і статуси завершення.
- [Контракти MCP](../reference/mcp-contracts.md) і [промпти агентів](../getting-started/mcp-prompts.md): результати інструментів, сеанси й керовані дослідження.
- [Каталог інструментів](../reference/mcp-contracts.md#generated-catalog): згенерований перелік інструментів, провайдерів і команд CLI.

Повідомляйте про вразливості згідно з [SECURITY.md](../../SECURITY.md).

## Спільнота

- **[Discord](https://discord.gg/GkcryMnJDM)**: ставте запитання й діліться тим, що досліджуєте.
- **[X (@reatools)](https://x.com/reatools)**: нові версії й нові приклади.
- **[Issues на GitHub](https://github.com/morluto/rea/issues)**: повідомте про помилку або попросіть нову функцію чи підтримку формату файлів.

## Участь у проєкті

Будемо раді вашій допомозі з REA! [Відкрийте issue](https://github.com/morluto/rea/issues),
щоб повідомити про помилку чи запропонувати функцію, або
[надішліть pull request](https://github.com/morluto/rea/pulls) з поліпшеннями
коду чи документації. Налаштування середовища розробки й перевірки описано в
[CONTRIBUTING.md](../../CONTRIBUTING.md), шляхи верифікації — у
[посібнику з тестування](../development/testing.md).

Дякуємо всім, хто використовує REA, повідомляє про помилки, тестує збірки й
допомагає з виправленнями.

<a href="https://rea.tools/uk/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Учасники проєкту REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Історія зірок REA на GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Відмова від відповідальності

Рекомендації щодо відповідального використання наведено в
[DISCLAIMER.md](../../DISCLAIMER.md).

Позиція проєкту щодо незаконного або несанкціонованого використання поширюється
на всі версії, канали розповсюдження й платформи REA; кожна копія зберігає
ліцензії, що до неї застосовуються.

REA призначений для законних досліджень, навчання, забезпечення сумісності,
збереження програмного забезпечення й аналізу програм, якими ви володієте або
які маєте дозвіл досліджувати.

## Ліцензія

[MIT](../../LICENSE)

Код, створений для REA, поширюється за ліцензією MIT. Матеріали третіх сторін
зберігають власні ліцензії та повідомлення про авторські права; перелік
залежностей, збережені тексти ліцензій і умови зовнішніх інструментів наведено
в [повідомленнях щодо третіх сторін](../../THIRD_PARTY_NOTICES.md).

**Ви маєте законно отримати комерційні інструменти й мати право ними
користуватися**, зокрема IDA Pro / декомпіляторами Hex-Rays, Hopper і JEB,
згідно з їхніми ліцензіями. REA не надає жодних ліцензій, ключів чи права на
активацію інструментів. Пробні й демонстраційні версії підпадають під умови
постачальників, зокрема обмеження щодо користувачів, функцій, автоматизації та
поширення результатів. Зламані копії, викрадені ключі, несанкціоноване
поширення ключів та обхід ліцензійних обмежень не дозволені. Ці рекомендації не
змінюють ліцензію MIT чи ліцензії третіх сторін.
