# PenX 1.0

PenX는 Pen 앱이나 클라우드 계정 없이 로컬 환경에서 `.pen`(스키마 2.26) 디자인 문서를 제작·편집·검증·검사·미리보기·내보내기하는 Python CLI, 웹 캔버스 스튜디오, MCP 서버다. 전체 마일스톤과 실측 결과는 [공식 로드맵](ROADMAP.md)과 [기능 지원표](docs/feature-matrix.md)에서 확인할 수 있다.

## 빠른 시작

```powershell
# 설치 (오프라인 무의존 PEP 517 휠 지원)
python -m pip install --no-build-isolation --no-deps -e .

# 재현 문서 생성 · 검증 · 디자인 검사
python -m penx fixture example.pen
python -m penx validate example.pen
python -m penx lint example.pen

# 7종 형식 내보내기 (png, jpeg, webp, svg, pdf, html-css, html-tailwind)
python -m penx export example.pen -f svg -o out-svg
python -m penx export example.pen -f html-tailwind -o out.html --package-assets

# 인터랙티브 뷰어 (읽기 전용) 및 PenX Studio (다중 탭 캔버스 편집기)
python -m penx view example.pen
python -m penx studio example.pen

# PenX Desktop: 서버 없이 단독 창으로 여는 Studio (pip install "penx[desktop]")
python -m penx desktop example.pen

# 디자인 시스템 토큰·문서 생성 및 외부 라이브러리 동기화
python -m penx tokens example.pen -o ds-out
python -m penx sync example.pen --dry-run

# AI 에이전트용 MCP 서버 및 클라이언트 설정 출력
python -m penx serve example.pen --preview --selection-only --review
python -m penx mcp-config --client claude --file example.pen
```

## 주요 기능

- **완전한 Pen 독립 실행 (M4)**: Pen 앱이나 스냅샷 없이 모든 핵심 기능(`validate`, `inspect`, `diff`, `apply`, `repair`, `render`, `export`, `shot`, `lint`, `tokens`, `sync`, `view`, `studio`, `serve`, `browser`, `report`, `benchmark`)이 실행된다. 내장 가이드 25종, 스타일 체계, 순수 Python HTML/CSS·Tailwind v4 직렬화, Google Fonts 카탈로그, 로컬 브라우저 캡처·DOM 변환기를 포함한다.
- **공통 순수 Python 레이아웃 엔진 (M2)**: `render`·`shot`·`view`·`execute`·`Export`가 동일한 `penx.layout` 배치 엔진을 공유한다(`--no-layout`으로 저장 좌표 모드 선택 가능). `--font-dir`, 가변 폰트(`fvar`/`HVAR`), OpenType `GPOS`/`kern` 커닝, Noto 47종 대체 글꼴과 한글 줄바꿈, `LayoutCache` 증분 재계산을 지원한다.
- **정밀 렌더링 및 7종 내보내기 (M3·M5)**: 순수 Python 벡터 선 외곽선 변환(`stroke_to_outline`), `<foreignObject>` 없는 순수 벡터 SVG(`export_svg.py`), 그림자·외부 선 시각 경계를 보존하는 PNG·JPEG·WebP, 다중 페이지 PDF, `--all-pages`·`--node` 일괄 내보내기 및 `--package-assets` 로컬 자산 패키징을 제공한다.
- **인터랙티브 뷰어 & PenX Studio (M6b·M8·M9)**: 레이어 트리·검색, 속성 인스펙터, 팬·줌, 375/768/1280 반응형 비교, 읽기 전용 드래그 앤 드롭, 2D 불리언 연산(`union`/`subtract`/`intersect`/`exclude`), 정렬·분배·스냅, 그룹·마스크, 컴포넌트·variant·slot·테마 편집, 다중 탭·영구 설정·비정상 종료 복구를 제공한다.
- **AI 공동 편집 안전장치 (M7)**: 뷰어 선택·뷰포트와 `get_app_state` 실시간 연동, `--selection-only` 선택 하위 트리 잠금, `--review` 변경 diff 검토·승인·취소, `penx lint` 넘침·WCAG 2.1 AA 대비·토큰 일관성 검사를 지원한다.
- **로컬 보안 및 무결성**: 모든 읽기 전용 명령은 입력 `.pen` 파일을 수정하지 않는다. 네트워크 공유(`\\host\share`, 호스트가 있는 `file:` URL) 및 원격 요청을 차단하고, 문서 내 `script` 노드는 자동 실행하지 않는다. 저장은 임시 파일 + `os.replace`, `.bak-N` 백업, SHA-256 충돌 감지로 보호된다.

## 문서 및 패키징

- [사용자 가이드](docs/user-guide.md)
- [개발자 가이드](docs/developer-guide.md)
- [기능 지원표](docs/feature-matrix.md)
- [성능 벤치마크 (1k / 10k / 50k 노드)](docs/performance.md)
- [서드파티 리소스 출처 및 고지](THIRD_PARTY_NOTICES.md)
- [라이선스 (MIT)](LICENSE)
- Windows 오프라인 패키징: `packaging/build_wheelhouse.py`, `packaging/install_offline.ps1`, `packaging/penx.spec`, `penx install-assoc --dry-run`

## 테스트 및 호환성 보고서

```powershell
# 전체 테스트 실행
python -m pytest tests -q -rs

# Pen 2.0.0 기준본 비교 보고서 (Pen 앱 불필요)
python -m penx report ..\.cache\pen-compare-20261202\docs\pencil-welcome.pen --pen-exports ..\.cache\pen-compare-20261202\out -o report-out

# 대형 문서 성능 벤치마크
python -m penx benchmark --sizes 1000,10000,50000 -o docs/performance.md
```

- 로컬 HTTP 필터(AdGuard 등) 환경에서 64KB 초과 루프백 응답이 지연되는 현상을 피하기 위해 뷰어와 스튜디오는 32KB 초과 응답을 16KB 단위로 1ms 간격 페이싱 전송하고 `X-Penx-Length` 무결성 검증을 수행한다.
- 실측 검증 환경: Windows 11 · Python 3.14.7. macOS 및 Linux 네이티브 환경은 미검증 범위로 명시한다.
