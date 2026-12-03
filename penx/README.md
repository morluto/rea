# PenX

PenX는 로컬 `.pen` 문서를 검사하고 편집하는 Python CLI와 MCP 서버다. 개발 순서와 릴리스 조건은 [공식 로드맵](ROADMAP.md)에서 관리한다.

## 읽기 전용 실시간 미리보기

이 디렉터리에서 Python으로 실행한다. 아래 예시의 첫 명령은 새 파일을 만들며 같은 이름의 파일이 있으면 거부한다.

```powershell
python -m penx fixture example.pen
python -m penx view example.pen
```

터미널에 표시된 로컬 주소를 브라우저에서 연다. 서버는 127.0.0.1의 임시 포트에서 실행되며 Ctrl+C로 종료한다. 주소는 실행마다 달라진다. 문서를 볼 수 있는 주소이므로 다른 사람에게 공유하지 않는다.

- `view FILE.pen`은 디스크 파일을 약 0.75초 간격으로 확인한다. 파일을 쓰는 도중 읽기에 실패하면 직전 화면과 오류 메시지를 보여 준다.
- `view FILE.pen --page 1`은 두 번째 페이지로 시작한다. 페이지 이름이나 ID도 가능하다. 페이지가 둘 이상이면 화면 위쪽 목록으로 바꿀 수 있다. `--node ID`는 해당 노드만 표시한다.
- 갱신된 뒤에도 확대 비율과 스크롤 위치는 유지된다. 문서 폴더의 이미지와 문서가 지정한 폰트 파일은 화면에 포함해 보낸다.
- `serve FILE.pen --preview`는 MCP 서버의 표준 오류에 주소를 출력한다. 그 서버에 연결된 클라이언트의 저장 전 편집도 반영한다. 별도 프로세스의 메모리에는 접근하지 않는다. 기존 서버 설정에는 자동으로 추가되지 않는다.
- 미리보기는 기본적으로 저장된 좌표로 그리는 일반 `render`를 사용하므로 레이아웃을 계산한 `Export`와 결과가 다를 수 있다. `view FILE.pen --layout`(MCP 세션은 `serve --preview-layout`)은 `Export`와 같은 레이아웃 계산으로 그린다. 파일에는 `render --layout`, `shot --layout`을 쓴다. 이 옵션들은 Playwright와 Chromium이 필요하지만 Pen 앱은 필요 없다. 계산할 수 없으면 저장된 좌표로 그리고 하단에 "저장된 좌표 (레이아웃 계산 불가)"와 이유를 표시한다. 레이아웃 계산은 이 PC에 설치된 폰트로 글자를 재므로 `--layout`은 `--font-dir`과 함께 쓸 수 없다. 외부 URL의 이미지·폰트는 로드하지 않는다. 네트워크 공유(`\\host\share`, 호스트가 있는 `file:` URL)에 있는 파일도 읽지 않는다. 문서 내 스크립트는 실행하지 않는다. 하단에 미해결 노드, 생략, 근사 처리, 경고 건수를 표시한다.

로컬 HTTP 통신을 검사하는 프로그램(AdGuard 등)은 64KB를 넘는 응답이 한 번에 몰려오면 붙잡을 수 있다. 뷰어는 큰 상태 응답을 16KB씩 1ms 간격으로 보내 이를 피한다. 그래도 필터가 응답을 바꾸면 화면이 "연결 중"에서 멈출 수 있다. 뷰어는 받은 크기가 보낸 크기와 다르면 "오는 도중 바뀌었습니다"를, 15초 넘게 응답이 없거나 세 번 연속 실패하면 필터를 의심하라는 안내를 위쪽에 표시한다. 응답 헤더의 Content-Security-Policy에 그 프로그램의 주소가 보이면 해당 프로그램에서 Python 또는 127.0.0.1을 검사 대상에서 제외한다.

## 호환성 보고서

```powershell
python -m penx report ..\.cache\pen-compare-20261202\docs\pencil-welcome.pen --pen-exports ..\.cache\pen-compare-20261202\out --pen-app ..\.cache\pen-inspection-20261201-075018\results\extracted-snapshot.zip -o report-out
```

`-o`에는 새 폴더나 빈 폴더를 지정한다. 문서는 읽기만 한다. 문서마다 아래 검사가 통과(pass), 차이(differ), 실패(fail), 생략(skipped) 중 하나로 기록되며 생략에는 사유가 붙는다. 실패가 하나라도 있으면 종료 코드는 1이다. 어떤 단계에서 처리할 수 없는 문서는 그 단계를 이유와 함께 실패로 기록하고, 나머지 문서는 계속 검사한다.

| 검사 | 내용 |
|---|---|
| validate | Pen의 로드·검증 규칙 |
| render | 저장된 좌표로 그린 render, 미해결·생략·근사 건수 |
| export | 레이아웃을 계산한 penx Export와 그 레이아웃 상자 |
| render-layout | penx 레이아웃 계산 결과(Export와 같음)를 적용한 render, Pen 앱 불필요 |
| html | 출력별 요소 구조·태그·텍스트·CSS 선언과 ID 없는 하위 요소(SVG 경로 등) 마크업 일치율 |
| layout | Chromium에서 잰 노드 경계, 최상위 노드 기준 0.5px 허용 |
| pixels | 최상위 노드별 스크린샷 비교와 차이 이미지 |

비교 기준은 `--pen-exports DIR/<문서 이름>/page.html`에 있는 Pen의 내보내기다. 없으면 penx Export를 기준으로 삼고 그 사실을 기록한다. Export에는 Playwright와 Pen 앱(`--pen-app`)이, 픽셀 비교에는 Pillow가 필요하다. Export는 문서의 이미지 URL을 문서 기준 상대 경로로 두므로, 보고서는 Export의 상대 URL을 문서 폴더 기준으로 해석해 비교·측정한다. 외부 네트워크 요청은 차단하고 차단한 주소를 보고서에 남긴다. 결과 폴더에는 `report.json`, `report.md`, 문서별 HTML 출력, 스크린샷, 차이 이미지가 생긴다.

## 재현 문서와 호환성 검사

```powershell
python -m penx fixture duplicate.pen --case duplicate-id
python -m penx fixture variable.pen --case unbound-variable
python -m penx fixture features.pen --case features
python -m penx validate duplicate.pen variable.pen
python -m pytest tests/test_compare.py::AgainstPensExport -v -rs
python -m pytest tests -q -rs
```

두 오류 문서는 각각 중복 ID와 정의되지 않은 변수 진단을 재현한다. 이 예시에서 validate의 종료 코드 1은 예상 결과다. 기본 `layout` 문서는 한글과 영문, 수직 배치, 가변 너비와 색상 변수를 포함한다. `features` 문서는 그라데이션 3종, 이미지 채우기(cover·contain·stretch), 잘라내기, 회전·뒤집기·투명도·그림자·흐림을 담고 같은 이름의 `.png`를 옆에 만든다. 두 파일 중 하나라도 이미 있으면 아무것도 쓰지 않는다. `report`로 Export와 비교할 때 쓴다.

뷰어 자체는 Python 표준 라이브러리로 실행된다. MCP 편집과 브라우저 검사는 Playwright 및 Chromium이 필요하다. 원본 비교 검사는 저장소의 로컬 캐시에서 다음 자료를 읽는다.

- `.cache/pen-inspection-20261201-075018/results/extracted-snapshot.zip`
- `.cache/pen-compare-20261202/docs/<이름>.pen`
- `.cache/pen-compare-20261202/out/<이름>/page.html`

| Pen 2.0.0 기준본 | CSS 선언 수 | 검사 대상 |
|---|---:|---|
| pencil-demo | 27,110 | 구조·태그·텍스트·CSS |
| pencil-shadcn | 4,613 | 구조·태그·텍스트·CSS |
| pencil-welcome | 30 | 구조·태그·텍스트·CSS |

세 검사는 Pen에서 레이어 ID를 포함해 내보낸 HTML과 PenX의 `--via export` 결과를 비교한다. 입력 파일의 바이트와 디렉터리 내용도 확인한다. 기준 자료가 없으면 해당 검사를 건너뛴다. 이 결과만으로 픽셀 일치나 Pen 미설치 환경의 독립 실행을 보장할 수 없다.
