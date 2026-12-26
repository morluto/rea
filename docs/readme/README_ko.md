<div align="center">

<img src="../assets/rea-logo.png" alt="REA: 무엇이든 리버스 엔지니어링 로고" width="200">

# REA: 무엇이든 리버스 엔지니어링

**마음에 드는 기능을 발견했다면, 바이너리 수준까지 작동 원리를 이해하세요.**

코딩 에이전트에게 앱, 게임, 웹사이트에 대해 물어보세요. REA를 쓰면 에이전트가 그 안을 들여다보고,<br />
기능의 작동 원리를 설명하고, 근거를 보여 주고, 내 프로젝트에 맞는 버전을 만들 수 있습니다.

[![GitHub 스타](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![월간 npm 다운로드](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT 라이선스](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · **한국어** · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ko/get-started/"><img alt="시작하기" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord에서 함께해요" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X에서 REA 팔로우하기" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="코딩 에이전트가 REA에게 /usr/bin/true가 무슨 일을 하는지 묻습니다. REA는 Hopper에서 프로그램을 열어 0x100000368의 진입점을 찾고, mov w0, #0x0과 ret 두 명령을 보여 줍니다. 프로그램은 성공을 알리고 종료합니다." width="1000" />

<sub>REA가 에이전트를 위해 실제 프로그램을 Hopper에서 여는 모습. 답에는 그 근거가 된 명령이 함께 나옵니다.</sub>

</div>

## REA가 하는 일

앱에서 내 제품에도 넣고 싶은 기능을 발견했나요? 에이전트에게 REA로 조사해
달라고 요청하세요. 소스 코드가 없어도 앱을 살펴보고, 기능의 작동 원리를
설명하고, 근거를 보여 주고, 내 프로젝트에 맞는 버전을 만들 수 있습니다.

REA는 에이전트를 네이티브 바이너리, JavaScript와 Electron 앱, .NET 어셈블리,
웹사이트를 살펴보는 도구에 연결합니다. 같은 도구를 터미널에서도 쓸 수 있습니다.
분석은 내 컴퓨터에서 실행되며, 결과에는 각 결론의 근거와 한계가 함께 담깁니다.

## 시작하기

**[rea.tools의 설정 가이드를 따라 하세요](https://rea.tools/ko/get-started/)**.
내 컴퓨터와 에이전트에 맞춰 단계별로 안내하고, 붙여 넣기만 하면 에이전트가
REA를 대신 설정해 주는 프롬프트도 제공합니다.

AI 에이전트를 써 본 적이 없다면 [입문자 가이드](https://rea.tools/ko/guides/new-to-ai-agents/)부터 시작하세요. 리버스 엔지니어링이라는 말이 처음이라면 [리버스 엔지니어링이란?](https://rea.tools/ko/guides/what-is-reverse-engineering/)을 읽어 보세요.

[Node.js](https://rea.tools/ko/get-started/#install-node)가 설치되어 있다면,
분석하려는 프로젝트 밖의 신뢰할 수 있는 폴더에서 다음 명령을 실행하세요.

```bash
npx rea-agents setup
```

에이전트를 고르고 설정 계획을 승인한 다음, 에이전트를 다시 시작하세요. 설정
과정은 먼저 기존 설정을 백업합니다. 네이티브 분석에는 이미 가지고 있는 Hopper,
Ghidra, IDA 또는 Kuna를 사용할 수 있고, 설정 과정에서 물어본 뒤 Hopper를 대신
설치해 줄 수도 있습니다. 그다음 [첫 번째 조사](https://rea.tools/ko/first-investigation/)를 해 보세요.

나중에 업데이트하려면 `npx rea-agents@latest setup`을 다시 실행하거나,
에이전트에게 REA를 업데이트해 달라고 요청하세요. REA는 이 저장소,
[rea.tools](https://rea.tools/ko/), [rea-agents npm 패키지](https://www.npmjs.com/package/rea-agents)에서만 받으세요.

설정은 [지원하는 에이전트](../getting-started/installation.md#supported-agents)에서
작동합니다. 로컬 MCP 서버를 지원하는 다른 에이전트는
[수동 등록](../getting-started/installation.md#mcp-registry)을 이용할 수 있습니다.
[설치 가이드](../getting-started/installation.md)에서 업데이트와 문제 해결 방법도
확인할 수 있습니다.

## 사례

각 사례는 에이전트에게 던진 질문 하나에서 시작합니다. 사례 연구를 읽으면 REA가
돌려준 근거와 결과를 확인한 방법을 볼 수 있습니다.

### 공룡 게임: 달리는 속도 바꾸기

<a href="https://rea.tools/ko/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="속도 슬라이더가 달린 재구현 공룡 게임이 점프하는 장면과 에이전트의 답: 속도는 6에서 시작해 13보다 낮은 동안 업데이트마다 0.001씩 늘어납니다." width="800" /></a>

게임이 빨라지는 규칙을 찾은 다음, 속도 슬라이더를 넣어 다시 만듭니다.
[재구현한 게임 해 보기](https://rea.tools/ko/examples/dino-lab/)

### Notion: 페이지에서 클립보드까지 복사 과정 따라가기

<a href="https://rea.tools/ko/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion의 복사 동작이 페이지에서 preload와 메인 프로세스를 거쳐 Electron 클립보드까지 이어지는 경로. notion:clipboard:write 채널로 연결됩니다." width="800" /></a>

Notion 데스크톱 앱이 텍스트와 HTML을 복사하는 과정을 단계마다 코드와 함께
따라갑니다. [사례 연구 읽기](https://rea.tools/ko/showcase/notion/)

### Aegis: Android 앱의 로그인 코드 다시 만들기

<a href="https://rea.tools/ko/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="시계 시간을 30초 단위 구간과 여섯 자리 코드로 바꾸는 데모와 에이전트의 답: 앱은 구간 번호와 계정 키를 섞습니다." width="800" /></a>

Aegis 인증 앱이 여섯 자리 로그인 코드를 만드는 방법을 찾은 다음, 시계를 직접
움직여 볼 수 있게 계산을 다시 만듭니다. [사례 연구 읽기](https://rea.tools/ko/showcase/aegis/)

### DX-Ball: 게임의 사운드 패닝 복원하기

<a href="https://rea.tools/ko/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball의 사운드 패닝 계산. 0x00406400의 함수에서 시작해 원본의 3,205가지 경우와 대조한 C 코드까지." width="800" /></a>

벽돌의 위치가 맞는 소리가 들리는 방향을 어떻게 정하는지 복원하고, 다시 만든
C 코드를 원본과 3,205가지 경우로 비교합니다.
[사례 연구 읽기](https://rea.tools/ko/showcase/dx-ball/) ·
[재구현 저장소](https://github.com/N0zoM1z0/dx-ball)

### CTF: 플래그 검사기 풀기

<a href="https://rea.tools/ko/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="플래그 검사기의 마스크 하나가 한 위치를 고르는 모습과 에이전트의 답: 마스크 26개가 방정식 26개가 되고, 이를 풀면 플래그가 나옵니다." width="800" /></a>

DownUnderCTF의 masked squares 문제에서 검사 과정을 찾아 방정식으로 바꾸고,
원본 프로그램으로 플래그를 확인합니다.
[사례 연구 읽기](https://rea.tools/ko/showcase/ctf/)

### TH04: DOS 게임의 원형 탄막 복원하기

<a href="https://rea.tools/ko/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="탄환 16개로 이루어진 고리 두 개. 하나는 고정되어 있고 하나는 플레이어를 겨냥하며, 16 각도 단위 간격으로 배치됩니다." width="800" /></a>

PC-98 게임이 탄환 고리의 간격을 정하고 플레이어를 겨냥하는 방법을 찾습니다.
[사례 연구 읽기](https://rea.tools/ko/showcase/th04/) ·
[재구현 저장소](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut 프로젝트 초안 참조 찾기

CapCut Desktop 9.8.0이 로컬 초안 파일을 어디에서 참조하는지 찾아봅니다. 조사 중 편집기 라이브러리에서 `draft_info.json`과
`draft_content.json`을 찾았습니다. ReaCut은 REA의 조사 결과를 앱의 에이전트 라이브러리에 기록합니다. ReaCut 데모에서 자막 작업
흐름을 볼 수 있습니다.
[조사 내용 읽기](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[자막 데모 보기](https://reacut.app/#agent) ·
[ReaCut 저장소](https://github.com/Xiangyu-CAS/ReaCut)

[모든 사례 보기](https://rea.tools/ko/showcase/)

REA로 흥미로운 것을 분석해 보셨나요? 대상, 질문, 알아낸 내용을 담아
[issue](https://github.com/morluto/rea/issues)나
[pull request](https://github.com/morluto/rea/pulls)로 공유해 주세요.

## REA의 작동 방식

1. **질문합니다.** 내 컴퓨터에 있는 앱, 게임, 웹사이트에 대해 에이전트에게 물어봅니다.
2. **REA가 안을 들여다봅니다.** Hopper, Ghidra, IDA 같은 도구를 사용해 에이전트
   대신 대상을 살펴보고, 기능 뒤에 있는 코드를 찾습니다.
3. **에이전트가 근거를 읽습니다.** 코드, 그 코드가 쓰이는 곳, 아직 모르는 점을
   확인합니다. 필요하면 REA에게 추가로 질문할 수 있습니다.
4. **에이전트가 알아낸 것을 활용합니다.** 기능을 설명하거나, 내 프로젝트에 맞는
   버전을 만들고 테스트합니다.

에이전트는 MCP를 통해 REA에 연결되고, 명령줄 도구도 같은 단계를 실행합니다.

<a id="current-status"></a>

## 분석할 수 있는 대상

REA는 네이티브 바이너리, JavaScript와 Electron 앱, 웹사이트, .NET 어셈블리,
Android 앱, 펌웨어, 그리고 기록된 실행 중 동작과 네트워크 활동을 다룹니다.
[지원 대상 및 요구 사항](../reference/supported-targets.md)과
[가이드](https://rea.tools/ko/guides/)를 참고하세요.

에이전트는 실행 중인 프로그램의 내부도 볼 수 있습니다. 예를 들어 Frida로, Linux에서는 GDB나 Rizin으로도 프로그램의 메모리를
읽을 수 있습니다.

<a id="choosing-a-deep-analysis-provider"></a>

네이티브 디컴파일에는 대상 형식과 내 운영체제를 지원하는 제공자를 고르세요.
[심층 분석 제공자 선택](../reference/supported-targets.md#choosing-a-deep-analysis-provider)을 참고하세요. 이미 Ghidra나 IDA를 쓰고 있다면 [AI 에이전트로 Ghidra나 IDA 사용하기](https://rea.tools/ko/guides/ghidra-ida-ai-agent/)를 참고하세요.

## 함께 제공되는 것

- **명령줄 도구.** 같은 분석을 터미널에서 실행할 수 있습니다. 예:
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [CLI 및 Evidence 가이드](../getting-started/cli.md)를 참고하세요.
- **에이전트 연습 환경.** 기록한 웹 세션이나 Linux 데스크톱 앱의 로컬 사본을
  만들어 에이전트가 작업을 연습하고 결과를 확인하게 할 수 있습니다.
  [RL 환경 만들기](https://rea.tools/ko/guides/rl-environments/)를 참고하세요.

## 질문

Hopper가 꼭 필요한지, 내 앱이 업로드되는지, 문제가 생기면 어떻게 해야 하는지
궁금하신가요? [자주 묻는 질문](https://rea.tools/ko/faq/)에서 답을 찾을 수 있고,
[Discord](https://discord.gg/GkcryMnJDM)에서 언제든 편하게 물어보셔도 됩니다.

## 문서

웹사이트의 [실습 가이드](https://rea.tools/ko/guides/)부터 읽어 보세요.
정확한 옵션, 사전 요구 사항, 결과 계약은 다음 문서를 참고하세요.

- [설치 및 설정](../getting-started/installation.md): 에이전트 등록, 제공자 설정, 업데이트, 제거.
- [준비 상태 확인 및 문제 해결](../getting-started/installation.md#check-readiness-for-your-task): 특정 에이전트 또는 분석 엔진 진단.
- [CLI 및 Evidence](../getting-started/cli.md): 명령, 제공자 선택, 스냅샷, 가져오기/내보내기, 종료 상태.
- [MCP 계약](../reference/mcp-contracts.md) 및 [에이전트 프롬프트](../getting-started/mcp-prompts.md): 도구 결과, 세션, 안내에 따른 조사.
- [도구 카탈로그](../reference/mcp-contracts.md#generated-catalog): 자동 생성되는 도구, 제공자, CLI 명령 목록.

취약점은 [SECURITY.md](../../SECURITY.md)에 따라 보고하세요.

## 커뮤니티

- **[Discord](https://discord.gg/GkcryMnJDM)**: 질문하고, 조사 중인 내용을 공유하세요.
- **[X (@reatools)](https://x.com/reatools)**: 새 릴리스와 새 사례 소식.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: 버그를 알리거나 기능 또는 파일 형식 지원을 요청하세요.

## 기여

REA에 도움을 보태 주세요! [issue를 등록](https://github.com/morluto/rea/issues)해
버그를 알리거나 기능을 제안하거나, [pull request를 보내](https://github.com/morluto/rea/pulls)
코드와 문서를 개선할 수 있습니다. 개발 환경과 검사 항목은
[CONTRIBUTING.md](../../CONTRIBUTING.md), 검증 절차는
[테스트 가이드](../development/testing.md)를 참고하세요.

REA를 사용하고, 버그를 보고하고, 빌드를 테스트하고, 수정에 기여해 주신 모든 분께 감사드립니다.

<a href="https://rea.tools/ko/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA 기여자" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA GitHub 스타 기록" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## 면책 조항

책임 있는 사용에 관한 안내는 [DISCLAIMER.md](../../DISCLAIMER.md)를 참고하세요.

불법적이거나 허가되지 않은 사용에 대한 프로젝트의 입장은 모든 REA 버전, 배포 채널, 플랫폼에 적용되며, 각 사본에는 해당 라이선스가 그대로 유지됩니다.

REA는 법을 준수하는 연구, 교육, 상호운용성 확보, 소프트웨어 보존, 그리고 본인이 소유하거나 조사 권한을 가진 소프트웨어의 분석을 위한 도구입니다.

## 라이선스

[MIT](../../LICENSE)

REA가 작성한 코드는 MIT 라이선스를 따릅니다. 제3자 자료에는 각자의 라이선스와 저작권 고지가 그대로 유지됩니다. 의존성 목록, 보존된 라이선스 원문, 외부 도구 약관은 [제3자 고지](../../THIRD_PARTY_NOTICES.md)를 참고하세요.

IDA Pro / Hex-Rays 디컴파일러, Hopper, JEB 등 상용 도구는 해당 라이선스에 따라 **합법적으로 취득하고 사용 권한을 갖춰야 합니다.** REA는 어떤 도구의 라이선스, 키, 활성화 권한도 부여하지 않습니다. 체험판과 데모는 사용자, 기능, 자동화, 출력 공유 제한을 포함한 공급업체 약관을 따릅니다. 크랙 버전, 도난 키, 무단 키 공유, 라이선스 제한 우회는 허용되지 않습니다. 이 안내는 MIT 라이선스나 제3자 라이선스를 변경하지 않습니다.
