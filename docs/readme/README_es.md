<div align="center">

<img src="../assets/rea-logo.png" alt="Logotipo de REA: Ingeniería inversa de cualquier cosa" width="200">

# REA: Ingeniería inversa de cualquier cosa

**¿Ves una función que te gusta? Entiende cómo funciona, hasta el nivel binario.**

Pregunta a tu agente de programación por una aplicación, un juego o un sitio web. REA le permite mirar por dentro,<br />
explicar cómo funciona una función, mostrar las pruebas y crear una versión para tu proyecto.

[![Estrellas en GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Descargas mensuales en npm](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Licencia MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · **Español** · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/es/get-started/"><img alt="Empezar" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Únete a nosotros en Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Sigue a REA en X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Tu agente de programación pregunta a REA qué hace /usr/bin/true. REA lo abre en Hopper, encuentra el punto de entrada en 0x100000368 y muestra las dos instrucciones: mov w0, #0x0 y ret. El programa indica que todo ha ido bien y termina." width="1000" />

<sub>REA abriendo un programa real en Hopper para un agente. La respuesta llega con las instrucciones que la respaldan.</sub>

</div>

## Qué hace REA

¿Has visto una función en una aplicación que quieres en tu propio producto? Pide
a tu agente que la investigue con REA. Puede inspeccionar la aplicación sin su
código fuente, explicar cómo funciona la función, mostrar las pruebas y crear
una versión para tu proyecto.

REA conecta tu agente con herramientas para inspeccionar binarios nativos,
aplicaciones JavaScript y Electron, ensamblados .NET y sitios web. También
puedes usar las mismas herramientas desde la terminal. El análisis se hace en tu
ordenador, y los resultados incluyen las pruebas y las limitaciones que
sustentan cada conclusión.

## Empezar

**[Sigue la guía de configuración en rea.tools](https://rea.tools/es/get-started/)**.
Te acompaña paso a paso según tu ordenador y tu agente, y te da un texto que
puedes pegar para que tu agente configure REA por ti.

¿Nunca has usado un agente de IA? Empieza con la [guía para principiantes](https://rea.tools/es/guides/new-to-ai-agents/). ¿Es la primera vez que oyes el término? Lee [qué es la ingeniería inversa](https://rea.tools/es/guides/what-is-reverse-engineering/).

Con [Node.js](https://rea.tools/es/get-started/#install-node) instalado, ejecuta
esto desde una carpeta de confianza fuera del proyecto que vas a analizar:

```bash
npx rea-agents setup
```

Elige tu agente, aprueba el plan de configuración y reinicia tu agente. La
configuración guarda antes una copia de seguridad de tu configuración actual.
El análisis nativo puede usar Hopper, Ghidra, IDA o Kuna si ya tienes alguno; la
configuración puede instalar Hopper por ti después de preguntarte. Luego prueba
[tu primera investigación](https://rea.tools/es/first-investigation/).

Para actualizar más adelante, vuelve a ejecutar `npx rea-agents@latest setup` o
pide a tu agente que actualice REA. Descarga REA solo desde este repositorio,
[rea.tools](https://rea.tools/es/) o el
[paquete npm rea-agents](https://www.npmjs.com/package/rea-agents).

La configuración funciona con los [agentes compatibles](../getting-started/installation.md#supported-agents);
otros agentes que admitan servidores MCP locales pueden usar el
[registro manual](../getting-started/installation.md#mcp-registry). La
[guía de instalación](../getting-started/installation.md) también explica las
actualizaciones y la resolución de problemas.

## Casos prácticos

Cada ejemplo empieza con una sola pregunta a un agente. Lee el caso práctico
para ver las pruebas que devolvió REA y cómo se comprobó el resultado.

### Juego del dinosaurio: cambiar su velocidad

<a href="https://rea.tools/es/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="El juego del dinosaurio reconstruido en pleno salto con un control de velocidad, junto a la respuesta del agente: la velocidad empieza en 6 y aumenta 0,001 en cada actualización, mientras esté por debajo de 13." width="800" /></a>

Encuentra la regla que hace que el juego se acelere y reconstrúyelo con un
control de velocidad. [Juega al juego reconstruido](https://rea.tools/es/examples/dino-lab/)

### Notion: seguir una copia desde la página hasta el portapapeles

<a href="https://rea.tools/es/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="El recorrido de la acción de copiar de Notion, desde la página, pasando por preload y el proceso principal, hasta el portapapeles de Electron, unidos por el canal notion:clipboard:write." width="800" /></a>

Sigue paso a paso cómo la aplicación de escritorio de Notion copia texto y HTML,
con el código de cada paso. [Lee el caso práctico](https://rea.tools/es/showcase/notion/)

### Aegis: reconstruir los códigos de inicio de sesión de una app Android

<a href="https://rea.tools/es/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Una demostración que convierte una hora del reloj en un bloque de 30 segundos y un código de seis dígitos, junto a la respuesta del agente: la app combina el número de bloque con la clave de la cuenta." width="800" /></a>

Descubre cómo el autenticador Aegis genera sus códigos de seis dígitos y
reconstruye el cálculo con un reloj que puedes mover. [Lee el caso práctico](https://rea.tools/es/showcase/aegis/)

### DX-Ball: recuperar la panoramización del sonido de un juego

<a href="https://rea.tools/es/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="El cálculo de panoramización del sonido de DX-Ball, desde la función en 0x00406400 hasta código C mantenido y comprobado con 3.205 casos originales." width="800" /></a>

Recupera cómo la posición de un ladrillo decide desde dónde oyes el golpe, y
compara el C reconstruido con el original en 3.205 casos.
[Lee el caso práctico](https://rea.tools/es/showcase/dx-ball/) ·
[Repositorio de reconstrucción](https://github.com/N0zoM1z0/dx-ball)

### CTF: resolver un comprobador de flags

<a href="https://rea.tools/es/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Una de las máscaras del comprobador de flags seleccionando una sola posición, junto a la respuesta del agente: 26 máscaras dan 26 ecuaciones, y al resolverlas se obtiene la flag." width="800" /></a>

Encuentra las comprobaciones del reto masked squares de DownUnderCTF,
conviértelas en ecuaciones y confirma la flag con el programa original.
[Lee el caso práctico](https://rea.tools/es/showcase/ctf/)

### TH04: recuperar los anillos de proyectiles de un juego de DOS

<a href="https://rea.tools/es/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Dos anillos de 16 proyectiles, uno fijo y otro apuntando al jugador, separados por 16 unidades de ángulo." width="800" /></a>

Descubre cómo el juego de PC-98 reparte un anillo de proyectiles y lo apunta
hacia el jugador. [Lee el caso práctico](https://rea.tools/es/showcase/th04/) ·
[Repositorio de reconstrucción](https://github.com/N0zoM1z0/th04)

### ReaCut — Encontrar referencias a borradores de proyectos de CapCut

Busca dónde CapCut Desktop 9.8.0 hace referencia a archivos de borrador locales. La
investigación encontró `draft_info.json` y `draft_content.json` en la biblioteca del
editor. ReaCut registra los hallazgos de REA en la biblioteca del agente de la
aplicación. La demostración de ReaCut muestra el flujo de trabajo de subtítulos.
[Leer la investigación](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Ver la demostración de subtítulos](https://reacut.app/#agent) ·
[Repositorio de ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Ver todos los casos de estudio](https://rea.tools/es/showcase/)

¿Has usado REA en algo interesante? Compártelo en una
[issue](https://github.com/morluto/rea/issues) o una
[pull request](https://github.com/morluto/rea/pulls) con el objetivo, tu
pregunta y lo que encontraste.

## Cómo funciona REA

1. **Tú preguntas** a tu agente por una aplicación, un juego o un sitio web de
   tu ordenador.
2. **REA mira por dentro** por tu agente, con herramientas como Hopper, Ghidra
   o IDA, y encuentra el código que hay detrás de la función.
3. **Tu agente lee las pruebas**: el código, dónde se usa y lo que aún se
   desconoce. Puede hacer a REA preguntas de seguimiento.
4. **Tu agente usa lo que ha aprendido** para explicar la función, o para crear
   y probar una versión para tu proyecto.

Los agentes se conectan a REA mediante MCP, y la herramienta de línea de
comandos sigue los mismos pasos.

<a id="current-status"></a>

## Qué puedes analizar

REA abarca binarios nativos, aplicaciones JavaScript y Electron, sitios web,
ensamblados .NET, aplicaciones Android, firmware y actividad de ejecución y de
red grabada. Consulta los
[objetivos compatibles y requisitos](../reference/supported-targets.md) y las
[guías](https://rea.tools/es/guides/).

Tu agente también puede mirar dentro de un programa mientras se ejecuta, por
ejemplo para leer su memoria, con Frida o, en Linux, con GDB o Rizin.

<a id="choosing-a-deep-analysis-provider"></a>

Para la descompilación nativa, elige un proveedor compatible con el formato de
tu objetivo y con tu sistema operativo. Consulta
[elegir un proveedor de análisis en profundidad](../reference/supported-targets.md#choosing-a-deep-analysis-provider). ¿Ya usas Ghidra o IDA? Consulta [usar Ghidra o IDA con un agente de IA](https://rea.tools/es/guides/ghidra-ida-ai-agent/).

## También incluye

- **Una herramienta de línea de comandos.** Ejecuta el mismo análisis desde tu
  terminal, por ejemplo
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Consulta la [guía de CLI y Evidence](../getting-started/cli.md).
- **Entornos de práctica para agentes.** Crea una copia local de una sesión web
  grabada o de una aplicación de escritorio Linux para que un agente practique
  una tarea y compruebe su resultado. Consulta
  [Crear un entorno de RL](https://rea.tools/es/guides/rl-environments/).

## Preguntas

¿Te preguntas si necesitas Hopper, si tu aplicación se sube a algún sitio o qué
hacer cuando algo falla? Las [preguntas frecuentes](https://rea.tools/es/faq/)
tienen respuestas, y siempre puedes preguntar en
[Discord](https://discord.gg/GkcryMnJDM).

## Documentación

Empieza con las [guías prácticas](https://rea.tools/es/guides/) del sitio web.
Para opciones exactas, requisitos y contratos de resultados:

- [Instalación y configuración](../getting-started/installation.md): registro de agentes, configuración de proveedores, actualizaciones y desinstalación.
- [Preparación y resolución de problemas](../getting-started/installation.md#check-readiness-for-your-task): diagnóstico de un agente o motor de análisis concreto.
- [CLI y Evidence](../getting-started/cli.md): comandos, selección de proveedores, instantáneas, importación/exportación y estados de salida.
- [Contratos de MCP](../reference/mcp-contracts.md) y [prompts para agentes](../getting-started/mcp-prompts.md): resultados de herramientas, sesiones e investigaciones guiadas.
- [Catálogo de herramientas](../reference/mcp-contracts.md#generated-catalog): inventario generado de herramientas, proveedores y comandos de CLI.

Informa de vulnerabilidades siguiendo [SECURITY.md](../../SECURITY.md).

## Comunidad

- **[Discord](https://discord.gg/GkcryMnJDM)**: haz preguntas y comparte lo que estás investigando.
- **[X (@reatools)](https://x.com/reatools)**: nuevas versiones y nuevos casos prácticos.
- **[Issues de GitHub](https://github.com/morluto/rea/issues)**: informa de un error o pide una función o un formato de archivo.

## Contribuir

¡Nos encantaría que ayudaras con REA! [Abre una issue](https://github.com/morluto/rea/issues)
para informar de un error o proponer una función, o
[envía una pull request](https://github.com/morluto/rea/pulls) para mejorar el
código o la documentación. Consulta [CONTRIBUTING.md](../../CONTRIBUTING.md)
para preparar el entorno de desarrollo y las comprobaciones, y la
[guía de pruebas](../development/testing.md) para los procesos de verificación.

Gracias a todas las personas que usan REA, informan de errores, prueban
compilaciones y contribuyen con correcciones.

<a href="https://rea.tools/es/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Colaboradores de REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Historial de estrellas de REA en GitHub" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Aviso legal

Consulta [DISCLAIMER.md](../../DISCLAIMER.md) para obtener orientación sobre el
uso responsable.

La postura del proyecto sobre el uso ilegal o no autorizado abarca todas las
versiones, canales de distribución y plataformas de REA; cada copia conserva sus
licencias aplicables.

REA está destinado a la investigación, la educación, la interoperabilidad, la
preservación de software y el análisis de software propio o que estés autorizado
a examinar, dentro de la ley.

## Licencia

[MIT](../../LICENSE)

El código escrito por REA se distribuye bajo la licencia MIT. El material de
terceros conserva sus propias licencias y avisos de copyright; consulta los
[avisos de terceros](../../THIRD_PARTY_NOTICES.md) para ver el inventario de
dependencias, los textos de licencia conservados y las condiciones de las
herramientas externas.

**Debes obtener legalmente las herramientas comerciales y estar autorizado a
usarlas**, incluidos IDA Pro / los descompiladores de Hex-Rays, Hopper y JEB,
según sus licencias aplicables. REA no concede ninguna licencia, clave ni
derecho de activación de herramientas. Las versiones de prueba y demostración
siguen sujetas a las condiciones del proveedor, incluidas las restricciones de
usuarios, funciones, automatización y uso compartido de resultados. No se
autorizan copias crackeadas, claves robadas, el uso compartido no autorizado de
claves ni la elusión de restricciones de licencia. Esta orientación no modifica
la licencia MIT ni las licencias de terceros.
