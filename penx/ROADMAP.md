# PenX 공식 개발 로드맵

2026-12-04 v1.0 완료 · 기준 제품 Pen 2.0.0 · 문서 스키마 2.26 · 현재 릴리스 **v1.0.0**

PenX의 1.0 목표는 Pen을 설치하지 않은 로컬 환경에서 사람과 AI가 같은 `.pen` 문서를 만들고 편집하고 검증하고 내보내는 것이다. 범위는 아래의 지원 목록([docs/feature-matrix.md](docs/feature-matrix.md))과 검증 결과로 관리한다. 계정, 클라우드 서비스, 원격 브라우저는 1.0 필수 범위에서 제외한다.

## 진행 순서

```mermaid
flowchart TD
    A["v0.3 엔진"] --> B["M0 호환성 측정 ✓"]
    A --> V["M6a 읽기 전용 미리보기 ✓"]
    B --> C["M1 문서 모델 ✓"]
    B --> D["M2 공통 레이아웃 ✓"]
    C --> E["M3 렌더링 정밀도 ✓"]
    D --> E
    C --> F["M4 Pen 의존성 제거 ✓"]
    E --> G["M5 7종 내보내기 ✓"]
    F --> G
    G --> H["v0.6 독립 엔진 ✓"]
    V --> I["M6b 인터랙티브 뷰어 ✓"]
    H --> I
    H --> J["M7 AI 편집 연동 ✓"]
    I --> K["v0.8 공동 작업 화면 ✓"]
    J --> K
    K --> L["M8 캔버스 편집기 ✓"]
    L --> M["M9 디자인 시스템 ✓"]
    M --> N["M10 제품화 · v1.0 ✓"]
    N --> O["M11 확장 후보 (1.0 이후)"]
```

## 완료된 마일스톤 (M0–M10 · v1.0.0)

- [x] **M0 호환성 측정**: 기능별 지원표(`penx matrix`, [docs/feature-matrix.md](docs/feature-matrix.md)), 재현 문서 생성(`fixture`: `layout`, `duplicate-id`, `unbound-variable`, `features`, `ref-cycle`, `typography`, `variants-slots`, `v1-legacy`), HTML·하위 마크업 트리·레이아웃·픽셀·MCP(`--pen-mcp`) 자동 비교 및 `report.json`·`report.md` 집계.
- [x] **M1 문서 모델**: Pen 1.0 → 2.0 → 2.26 마이그레이션, 알 수 없는 속성 보존, UTF-8/경로 정규화, 손상 파일 복구(`penx repair`), 로컬 외부 문서/변수 import 및 순환 참조 차단(`penx/imports.py`), 중첩 override·variant·slot 해석, SHA-256 저장 충돌 감지·실행 취소/재실행·복구 스냅샷(`penx/session.py`).
- [x] **M2 공통 레이아웃**: 순수 Python 공통 레이아웃 엔진(`penx/layout.py`)으로 `render`·`shot`·`view`·`execute`·`Export`를 단일 배치 경로로 통일. `--font-dir`, 가변 폰트(`fvar`/`HVAR`), OpenType `GPOS`/`kern` 커닝, Noto 47종 대체 글꼴과 한글 줄바꿈, `LayoutCache` 부분 재계산 지원.
- [x] **M3 렌더링 정밀도**: 순수 Python 벡터 선 외곽선 변환(`penx/render/stroke.py`), 부분 텍스트 스타일(`runs`)·밑줄·취소선·안전 `href`, 이미지 2D 아핀 변환(`transform`), SVG `<linearGradient>`/`<radialGradient>`, 18종 블렌드 모드, 아이콘 글꼴 벡터 윤곽(`fontTools` `SVGPathPen`), 메시 그라데이션 PNG 근사(`penx/render/mesh.py`), 문서 `script` 비자동실행 정책(`script.policy-no-auto-exec`).
- [x] **M4 Pen 의존성 제거**: 자체 내장 가이드 25종(`penx/guides.py`), 자체 시각 스타일 체계(`penx/styles.py`), 순수 Python HTML/CSS·Tailwind v4 직렬화·포맷터(`penx/codegen.py`)와 내장 Google Fonts 카탈로그(`penx/font_catalog.py`), 자체 로컬 브라우저 페이지 API·DOM-to-`.pen` 변환기(`penx/tools/page_api.js`, `penx/tools/dom_import.py`, SVG `<use>`·CSS `clip-path` 마스크·스프라이트 시트 포함), 리소스 출처·라이선스([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). Pen 미설치 환경 검증 완료.
- [x] **M5 7종 내보내기**: 순수 벡터 SVG 작성기(`penx/export_svg.py`, `<foreignObject>` 미사용), 그림자·외부 선 시각 경계를 포함한 PNG·JPEG·WebP 배율/품질/투명도 출력, 다중 페이지 PDF(PyMuPDF 재열기 검증), HTML/CSS·Tailwind, 일괄 출력(`--all-pages`/`--node`)과 로컬 자산 패키징(`--package-assets`), `penx export` CLI.
- [x] **M6a·M6b 인터랙티브 뷰어**: 파일 감시·MCP 실시간 미리보기, 계층 레이어 트리·검색, 속성 인스펙터, 캔버스 호버/선택 오버레이(갱신 후 선택·확대·위치 보존), 팬·줌, 375/768/1280 반응형 비교, 읽기 전용 드래그 앤 드롭, 로컬 HTTP 필터 대응 페이싱 응답.
- [x] **M7 AI 편집 연동**: 뷰어 실시간 선택·활성 페이지·뷰포트와 `get_app_state` 연동, 선택 범위 잠금(`--selection-only`), 다중 캔버스 세션 전환(`--multi-canvas`), 변경 diff 검토·승인·취소(`--review` + HTTP `/pending`, `/review/approve`, `/review/reject`), 넘침·WCAG 2.1 AA 대비·토큰/간격 일관성 검사(`penx lint`).
- [x] **M8 캔버스 편집기**: 순수 Python 2D 평면 불리언 연산(`union`/`subtract`/`intersect`/`exclude`, `penx/geometry.py`), 정렬·분배·스마트 스냅, 원자적 편집 명령 엔진(`penx/editor_ops.py`), 다중 선택·이동·변형·복제·그룹·마스크·도형/펜/텍스트/이미지·단축키·실행 취소·속성/자동 배치 편집을 갖춘 웹 캔버스 편집기 PenX Studio(`penx studio`/`penx edit`).
- [x] **M9 디자인 시스템**: 컴포넌트 승격·인스턴스화·분리(detach)·오버라이드 푸시/초기화·variant 세트·slot 편집, 변수·다축 테마 CRUD, 외부 라이브러리 동기화(`penx sync`, 인스턴스 예외와 테마 보존), W3C Design Tokens JSON·CSS 커스텀 속성·Markdown/HTML 시스템 문서 생성(`penx tokens`).
- [x] **M10 제품화 · v1.0**: 무의존 PEP 517 휠 빌더(`_build_backend.py`)·`pyproject.toml` v1.0.0, Windows PyInstaller 스펙 및 오프라인 휠하우스 설치 스크립트(`packaging/`), 백업·승인 기반 HKCU `.pen` 파일 연결(`penx install-assoc`), 멀티탭·영구 설정(`penx/settings.py`)·비정상 종료 복구, MCP 수명 관리·클라이언트 설정 생성(`penx mcp-config`), 1천·1만·5만 노드 캐시/부분 렌더링 벤치마크([docs/performance.md](docs/performance.md)), 사용·개발 문서([docs/user-guide.md](docs/user-guide.md), [docs/developer-guide.md](docs/developer-guide.md)), MIT [LICENSE](LICENSE).

## 확정된 설계 결정

| 항목 | 선택한 방향 | 근거 |
|---|---|---|
| **M2** 기본 `render` 경로 | 순수 Python 공통 레이아웃 엔진(`penx/layout.py`)을 기본 경로로 채택 (`--no-layout` / `--stored-geometry`로 저장 좌표 선택 가능) | Playwright/Chromium 기동(약 3.5초) 없이 2,950노드를 약 0.28초에 배치하며 `render`·`shot`·`view`·`execute`·`Export`가 동일한 레이아웃 상자를 공유하고 `--font-dir`을 직접 지원함 |
| **M3·M4** 벡터 선 외곽선 | Pen의 `pencil.wasm` 실행 대신 순수 Python 선 외곽선 알고리즘(`penx/render/stroke.py`) 이식 | M4 Pen 완전 독립 원칙을 지키면서 `pencil-welcome` 화살표(`AmD9T`) 기준 마크업 100%·픽셀 차이 0%를 달성함 |

## 2026-12-04 v1.0 독립 실행 측정 결과

Pen 앱 없이(`Pen app: not required (standalone)`) `penx report`로 Pen 2.0.0 내보내기 기준본 4종 및 MCP 응답 6종을 검증한 결과다.

| 기준본 | 출력 | HTML·CSS 선언 | ID 없는 하위 마크업 | 노드 경계 (0.5px) | 픽셀 차이 |
|---|---|---:|---:|---:|---:|
| pencil-welcome | render · Export · render+레이아웃 | 100% (30/30) | 100% (1/1) | 3/3 (max 0px) | 0% (0px) |
| pencil-shadcn | Export | 100% (4,613/4,613) | 7.81% (5/64) | 452/452 (max 0px) | 0.078% |
| pencil-shadcn | render+레이아웃 | 99.74% (4,613) | 7.81% (5/64) | 452/452 (max 0px) | 0.078% |
| pencil-demo | Export | 100% (27,110/27,110) | 0% (0/260) | 2,949/2,949 (max 0px) | 0.201% |
| pencil-demo | render+레이아웃 | 99.85% (27,110) | 0% (0/260) | 2,949/2,949 (max 0px) | 0.201% |
| features | Export | 100% (189/189) | 100% (2/2) | 21/21 (max 0px) | 0% (0px) |
| features | render+레이아웃 | 93.65% (189) | 100% (2/2) | 21/21 (max 0px) | 0% (0px) |
| MCP 6종 | initialize · tools/list (2) · get_app_state · read_skill · start_task | — | — | 6/6 pass | — |

### 1천·1만·5만 노드 성능 실측 (Windows 11 · Python 3.14.7)

세부 내용은 [docs/performance.md](docs/performance.md)에 기록했다. **macOS·Linux 실측은 본 환경에서 수행하지 않았으므로 미검증 범위로 명시한다.**

| 노드 수 | 파일 크기 | 로드 | 검증 | 전체 레이아웃 | 1노드 편집 증분 레이아웃 | 부분 렌더링 (1440×900) | 전체 렌더링 | 최대 추적 메모리 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 245.5 KB | 19.7 ms | 66.9 ms | 5,767.4 ms¹ | 20.6 ms | 51.7 ms (158 루트 컬링) | 195.7 ms | 73.8 MB |
| 10,000 | 2.41 MB | 207.2 ms | 700.5 ms | 2,609.3 ms | 194.0 ms | 172.5 ms (1,958 루트 컬링) | 2,037.2 ms | 61.6 MB |
| 50,000 | 12.09 MB | 1,193.4 ms | 3,584.4 ms | 13,365.4 ms | 942.5 ms | 910.3 ms (9,958 루트 컬링) | 10,488.6 ms | 308.9 MB |

¹ 첫 1,000노드 실행에는 프로세스 최초 시스템 글꼴 인덱스 로드 비용이 포함된다.

## 마일스톤 완료 현황

| 단계 | 구현 범위 | 상태 | 입증 검사 |
|---|---|---|---|
| M0 | 기능별 지원표, 정상·손상 문서 생성, 직렬화·레이아웃·그림·MCP 비교, 자동 집계 | **완료** | `tests/test_m0_matrix_mcp.py`, `tests/test_report.py` |
| M1 · v0.4 | 1.0 변환, 스키마 보정, 알 수 없는 속성 보존, 손상 복구, 외부 import·변수, override·variant·slot, 충돌·복구 이력 | **완료** | `tests/test_m1_document_model.py`, `tests/test_penio.py`, `tests/test_validate.py` |
| M2 · v0.4 | 공통 순수 Python 레이아웃, 제약·변환·테마, 한글·가변 폰트·GPOS 커닝·줄바꿈, 부분 재계산 | **완료** | `tests/test_m2_layout.py`, `tests/test_report.py` |
| M3 · v0.5 | 부분 텍스트 스타일, 이미지 변환, SVG 그라데이션·선 외곽선·아이콘 윤곽, 메시 근사·스크립트 비실행 정책 | **완료** | `tests/test_m3_rendering.py`, `tests/test_render.py` |
| M4 · v0.6 | 자체 가이드·스타일·HTML/Tailwind 직렬화·로컬 브라우저 캡처·출처 고지 | **완료** | `tests/test_m4_standalone.py`, `tests/test_browser.py` |
| M5 · v0.6 | PNG·JPEG·WebP 시각 경계/배율/품질, 순수 벡터 SVG, 다중 페이지 PDF, HTML/CSS·Tailwind, 일괄 출력·자산 패키징 | **완료** | `tests/test_m5_export.py` (7종 재열기 검증) |
| M6 · v0.7 | 파일/MCP 미리보기, 레이어·속성, 노드 선택, 이동·확대, 반응형 비교, 드래그 앤 드롭 | **완료** | `tests/test_m6b_viewer.py`, `tests/test_preview.py` |
| M7 · v0.8 | 선택·뷰포트 MCP 연동, 다중 캔버스 전환, 변경 비교·승인·취소, 넘침·WCAG 대비·토큰 일관성 검사 | **완료** | `tests/test_m7_ai_integration.py` |
| M8 · v0.9 | 다중 선택, 이동·변형·복제, 정렬·스냅, 그룹·마스크·불리언, 도형·펜·텍스트·이미지, 단축키·실행 취소, Studio UI | **완료** | `tests/test_m8_editor.py` (빈 문서 웹·모바일 제작 왕복) |
| M9 · v0.9 | 컴포넌트·인스턴스·variant·slot 편집, 토큰/테마, 외부 라이브러리 동기화, JSON·CSS·문서 생성 | **완료** | `tests/test_m9_design_system.py` (2개 소비자 문서 동기화) |
| M10 · v1.0 | Windows 패키지, 파일 연결·탭·설정, MCP 수명 관리, 대형 문서 캐시·부분 렌더링, 복구, 오프라인 설치, 문서·라이선스 | **완료** | `tests/test_m10_productization.py` (깨끗한 오프라인 venv 설치 + 50k 벤치) |
| M11 · 후보 | React·Vue·Svelte·Next.js, 코드 역변환·동기화, Godot·Unity UI, Git 비교·병합, 디자인 후보 생성, 프로토타이핑, 플러그인, 협업 | **1.0 이후 후보** | 1.0 이후 기능별 사용자 시나리오와 별도 완료 조건을 정한 뒤 착수한다. |

## 알려진 제한 및 미검증 범위

- **macOS·Linux 실측 미수행**: 모든 자동 테스트, 오프라인 설치 검증, 1k/10k/50k 성능 벤치마크는 Windows 11에서 실측했다. macOS/Linux의 시스템 글꼴 대체와 파일 연결 동작은 직접 검증하지 않았다.
- **M1 Pen 데스크톱 GUI 재열기**: Pen 2.0.0 스냅샷의 공식 스키마·마이그레이션 오라클(`2.0..2.26`) 및 `penx.penio.load`(`1.0`)로 검증했으며, Pen GUI 프로세스를 띄워 직접 재열기하는 테스트는 수행하지 않았다.
- **M2 `sandbox.js` 내부 레이아웃**: `render`, `export`, `view`, `lint`, `studio`와 `execute`의 `TakeScreenshot`/`Export`는 공통 순수 Python 레이아웃 엔진(`penx.layout`)을 사용한다. `execute` 워커 내부 JS `Get`/`FindEmptySpace` 보조 경로는 워커 내 경량 JS 레이아웃 구현을 유지한다.
- **M10 PyInstaller 번들·오프라인 설치 스크립트**: `pyproject.toml` + PEP 517 휠 빌드 및 격리된 새 가상 환경 `--no-index` 오프라인 설치·CLI 스모크 테스트는 실측 통과했다. `packaging/penx.spec`의 PyInstaller 단일 실행 파일 빌드와 `packaging/install_offline.ps1`의 전체 실행은 별도 패키징 환경에서 실행해야 한다.
- **아이콘 글꼴 윤곽 미세 차이**: `pencil-shadcn`·`pencil-demo`의 아이콘 픽셀 차이(0.078%·0.201%)는 설치된 아이콘 글꼴/Lucide 경로와 Pen Skia 외곽선 사이의 미세 차이에 기인한다.
- **셰이더·스크립트 정책**: GLSL `shader` 채우기는 미해결로 보고하며, 문서 `script` 노드는 로컬 보안 정책상 자동 실행하지 않는다.
