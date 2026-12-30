<div align="center">

<img src="../assets/rea-logo.png" alt="Логотип REA: Реверс-инжиниринг чего угодно" width="200">

# REA: Реверс-инжиниринг чего угодно

**Нашли интересную функцию? Разберитесь, как она работает, вплоть до двоичного кода.**

Спросите своего агента для программирования о приложении, игре или сайте. REA позволяет ему заглянуть внутрь,<br />
объяснить, как работает функция, показать доказательства и сделать её версию для вашего проекта.

[![Звёзды на GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Загрузки npm в месяц](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Лицензия MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · **Русский** · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ru/get-started/"><img alt="Начать" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Присоединяйтесь к нам в Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Подписывайтесь на REA в X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Агент для программирования спрашивает REA, что делает /usr/bin/true. REA открывает программу в Hopper, находит точку входа по адресу 0x100000368 и показывает две инструкции: mov w0, #0x0 и ret. Программа сообщает об успехе и завершается." width="1000" />

<sub>REA открывает настоящую программу в Hopper для агента. Ответ приходит вместе с инструкциями, на которых он основан.</sub>

</div>

## Что делает REA

Увидели в приложении функцию, которую хотите добавить в свой продукт? Попросите
агента исследовать её с помощью REA. Он может изучить приложение без исходного
кода, объяснить, как работает функция, показать доказательства и сделать её
версию для вашего проекта.

REA подключает вашего агента к инструментам для изучения нативных бинарных
файлов, приложений JavaScript и Electron, сборок .NET и сайтов. Те же
инструменты можно использовать и из терминала. Анализ выполняется на вашем
компьютере, а результаты показывают доказательства и ограничения, на которых
основан каждый вывод.

## Как начать

**[Пройдите руководство по настройке на rea.tools](https://rea.tools/ru/get-started/)**.
Оно шаг за шагом проведёт вас через настройку для вашего компьютера и агента, а
также даст готовый запрос: вставьте его, и агент сам настроит REA.

Никогда не пользовались ИИ-агентом? Начните с [руководства для новичков](https://rea.tools/ru/guides/new-to-ai-agents/). Впервые слышите этот термин? Прочитайте, [что такое реверс-инжиниринг](https://rea.tools/ru/guides/what-is-reverse-engineering/).

Если у вас установлен [Node.js](https://rea.tools/ru/get-started/#install-node),
выполните эту команду в надёжной папке за пределами проекта, который собираетесь
анализировать:

```bash
npx rea-agents setup
```

Выберите агента, одобрите план настройки и перезапустите агента. Перед
изменениями настройка делает резервную копию текущей конфигурации. Для
нативного анализа подойдёт Hopper, Ghidra, IDA или Kuna, если один из них у вас
уже есть; после вашего согласия настройка может сама установить Hopper. Затем
попробуйте [своё первое исследование](https://rea.tools/ru/first-investigation/).

Чтобы обновиться позже, снова выполните `npx rea-agents@latest setup` или
попросите агента обновить REA. Загружайте REA только из этого репозитория, с
[rea.tools](https://rea.tools/ru/) или из
[npm-пакета rea-agents](https://www.npmjs.com/package/rea-agents).

Настройка работает с [поддерживаемыми агентами](../getting-started/installation.md#supported-agents);
другие агенты, поддерживающие локальные MCP-серверы, могут использовать
[ручную регистрацию](../getting-started/installation.md#mcp-registry).
[Руководство по установке](../getting-started/installation.md) также
рассказывает об обновлениях и устранении неполадок.

## Примеры

Каждый пример начинается с одного вопроса агенту. Прочитайте разбор, чтобы
увидеть, какие доказательства вернул REA и как проверялся результат.

### Игра с динозавриком: меняем скорость бега

<a href="https://rea.tools/ru/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Пересобранная игра с динозавриком в прыжке и ползунком скорости, рядом ответ агента: скорость начинается с 6 и растёт на 0,001 при каждом обновлении, пока она ниже 13." width="800" /></a>

Найдите правило, по которому игра ускоряется, а затем пересоберите её с ползунком
скорости. [Сыграть в пересобранную игру](https://rea.tools/ru/examples/dino-lab/)

### Notion: следим за копированием от страницы до буфера обмена

<a href="https://rea.tools/ru/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Путь действия копирования в Notion: от страницы через preload и главный процесс до буфера обмена Electron, связанный каналом notion:clipboard:write." width="800" /></a>

Шаг за шагом проследите, как настольное приложение Notion копирует текст и HTML,
с кодом на каждом шаге. [Читать разбор](https://rea.tools/ru/showcase/notion/)

### Aegis: воссоздаём коды входа Android-приложения

<a href="https://rea.tools/ru/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Демо, которое превращает время на часах в 30-секундный интервал и шестизначный код, рядом ответ агента: приложение смешивает номер интервала с ключом аккаунта." width="800" /></a>

Выясните, как аутентификатор Aegis создаёт шестизначные коды входа, а затем
воссоздайте этот расчёт с часами, которые можно переводить.
[Читать разбор](https://rea.tools/ru/showcase/aegis/)

### DX-Ball: восстанавливаем панорамирование звука в игре

<a href="https://rea.tools/ru/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Расчёт панорамирования звука в DX-Ball: от функции по адресу 0x00406400 до поддерживаемого кода на C, проверенного на 3205 исходных случаях." width="800" /></a>

Восстановите, как положение кирпича определяет, с какой стороны слышен удар, и
сравните пересобранный код на C с оригиналом в 3205 случаях.
[Читать разбор](https://rea.tools/ru/showcase/dx-ball/) ·
[Репозиторий реконструкции](https://github.com/N0zoM1z0/dx-ball)

### CTF: решаем проверку флага

<a href="https://rea.tools/ru/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Одна из масок проверки флага выбирает одну позицию, рядом ответ агента: 26 масок дают 26 уравнений, а их решение даёт флаг." width="800" /></a>

Найдите проверки в задании masked squares с DownUnderCTF, превратите их в
уравнения и подтвердите флаг с помощью исходной программы.
[Читать разбор](https://rea.tools/ru/showcase/ctf/)

### TH04: восстанавливаем кольца пуль в DOS-игре

<a href="https://rea.tools/ru/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Два кольца по 16 пуль: одно неподвижное, другое нацелено на игрока; между ними 16 единиц угла." width="800" /></a>

Выясните, как игра для PC-98 расставляет пули по кольцу и нацеливает его на
игрока. [Читать разбор](https://rea.tools/ru/showcase/th04/) ·
[Репозиторий реконструкции](https://github.com/N0zoM1z0/th04)

### ReaCut — Поиск ссылок на черновики проектов CapCut

Узнайте, где CapCut Desktop 9.8.0 обращается к локальным файлам черновиков. Исследование
обнаружило `draft_info.json` и `draft_content.json` в библиотеке редактора. ReaCut
сохраняет результаты REA в библиотеке агентов приложения. Демонстрация ReaCut
показывает, как создаются субтитры.
[Читать исследование](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Посмотреть демонстрацию субтитров](https://reacut.app/#agent) ·
[Репозиторий ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Все примеры](https://rea.tools/ru/showcase/)

Исследовали с помощью REA что-то интересное? Расскажите об этом в
[issue](https://github.com/morluto/rea/issues) или
[pull request](https://github.com/morluto/rea/pulls): укажите цель, свой вопрос и
то, что вы нашли.

## Как работает REA

1. **Вы спрашиваете** агента о приложении, игре или сайте на вашем компьютере.
2. **REA заглядывает внутрь** для вашего агента с помощью таких инструментов,
   как Hopper, Ghidra или IDA, и находит код, стоящий за функцией.
3. **Агент читает доказательства**: код, места, где он используется, и то, что
   пока неизвестно. Он может задать REA уточняющие вопросы.
4. **Агент применяет то, что узнал**: объясняет функцию или создаёт и тестирует
   её версию для вашего проекта.

Агенты подключаются к REA через MCP, а инструмент командной строки выполняет те
же шаги.

<a id="current-status"></a>

## Что можно анализировать

REA работает с нативными бинарными файлами, приложениями JavaScript и Electron,
сайтами, сборками .NET, Android-приложениями, прошивками, а также с записанной
активностью программ во время работы и сетевой активностью. См.
[поддерживаемые цели и требования](../reference/supported-targets.md) и
[руководства](https://rea.tools/ru/guides/).

Агент также может заглянуть внутрь программы во время её работы, например
прочитать её память, с помощью Frida или, в Linux, GDB либо Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Для нативной декомпиляции выберите провайдера, который поддерживает формат цели
и вашу операционную систему. См.
[выбор провайдера глубокого анализа](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Уже пользуетесь Ghidra или IDA? См. [Ghidra и IDA вместе с ИИ-агентом](https://rea.tools/ru/guides/ghidra-ida-ai-agent/).

## Что ещё входит в комплект

- **Инструмент командной строки.** Запускайте тот же анализ из терминала,
  например `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  См. [руководство по CLI и Evidence](../getting-started/cli.md).
- **Тренировочные среды для агентов.** Создайте локальную копию записанной
  веб-сессии или настольного приложения для Linux, чтобы агент мог потренироваться
  в задаче и проверить свой результат. См.
  [Создание RL-окружения](https://rea.tools/ru/guides/rl-environments/).

## Вопросы

Интересно, нужен ли вам Hopper, загружается ли куда-то ваше приложение или что
делать, если что-то сломалось? Ответы есть в [FAQ](https://rea.tools/ru/faq/), а
задать вопрос всегда можно в [Discord](https://discord.gg/GkcryMnJDM).

## Документация

Начните с [практических руководств](https://rea.tools/ru/guides/) на сайте.
Точные параметры, предварительные требования и контракты результатов:

- [Установка и настройка](../getting-started/installation.md): регистрация агентов, настройка провайдеров, обновление и удаление.
- [Проверка готовности и устранение неполадок](../getting-started/installation.md#check-readiness-for-your-task): диагностика одного агента или движка анализа.
- [CLI и Evidence](../getting-started/cli.md): команды, выбор провайдера, снимки, импорт/экспорт и коды завершения.
- [Контракты MCP](../reference/mcp-contracts.md) и [запросы для агентов](../getting-started/mcp-prompts.md): результаты инструментов, сессии и пошаговые исследования.
- [Каталог инструментов](../reference/mcp-contracts.md#generated-catalog): автоматически создаваемый список инструментов, провайдеров и команд CLI.

Об уязвимостях сообщайте в соответствии с [SECURITY.md](../../SECURITY.md).

## Сообщество

- **[Discord](https://discord.gg/GkcryMnJDM)**: задавайте вопросы и делитесь тем, что исследуете.
- **[X (@reatools)](https://x.com/reatools)**: новые выпуски и новые примеры.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: сообщите об ошибке или попросите новую функцию или поддержку формата файлов.

## Участие в проекте

Будем рады вашей помощи с REA! [Откройте issue](https://github.com/morluto/rea/issues),
чтобы сообщить об ошибке или предложить функцию, или
[отправьте pull request](https://github.com/morluto/rea/pulls), чтобы улучшить код
или документацию. Настройка среды разработки и проверки описаны в
[CONTRIBUTING.md](../../CONTRIBUTING.md), а этапы проверки — в
[руководстве по тестированию](../development/testing.md).

Спасибо всем, кто пользуется REA, сообщает об ошибках, тестирует сборки и
присылает исправления.

<a href="https://rea.tools/ru/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Участники проекта REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="История звёзд REA на GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Отказ от ответственности

Рекомендации по ответственному использованию приведены в [DISCLAIMER.md](../../DISCLAIMER.md).

Позиция проекта в отношении незаконного или несанкционированного использования
распространяется на все версии REA, каналы распространения и платформы; каждая
копия сохраняет применимые к ней лицензии.

REA предназначен для законных исследований, обучения, обеспечения совместимости, сохранения программного обеспечения и анализа программ, которыми вы владеете или которые вам разрешено изучать.

## Лицензия

[MIT](../../LICENSE)

Код, написанный авторами REA, распространяется по лицензии MIT. Материалы третьих
сторон сохраняют собственные лицензии и уведомления об авторских правах; перечень
зависимостей, сохранённые тексты лицензий и условия внешних инструментов приведены
в разделе [Уведомления о компонентах третьих сторон](../../THIRD_PARTY_NOTICES.md).

**Вы должны законно получить коммерческие инструменты и иметь право их
использовать** в соответствии с применимыми лицензиями, включая декомпиляторы
IDA Pro / Hex-Rays, Hopper и JEB. REA не предоставляет никаких лицензий, ключей
или прав на активацию инструментов. Пробные и демонстрационные версии остаются
под действием условий поставщика, включая ограничения по пользователям, функциям,
автоматизации и распространению результатов. Взломанные копии, украденные ключи,
несанкционированная передача ключей и обход лицензионных ограничений не
допускаются. Эти указания не изменяют лицензию MIT и лицензии третьих сторон.
