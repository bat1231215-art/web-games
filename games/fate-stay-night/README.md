# Fate/stay night 한글판 — ONScripter Web

ONScripter용으로 변환된 《Fate/stay night》 한글판 데이터를 브라우저에서 그대로 실행하는 웹 포트입니다.
게임 에셋을 별도 뷰어로 재구성하지 않고, ONScripter 호환 런타임(**OnscripterYuri**)의 WebAssembly 빌드가 원본 스크립트(`0.txt`)와 아카이브(`arc.nsa`, `arc2.nsa`)를 직접 읽어 실행합니다.

- 플레이 주소: <https://bat1231215-art.github.io/web-games/games/fate-stay-night/>

## 구성

| 파일 | 설명 |
| --- | --- |
| `index.html`, `fate.css`, `fate.js` | 로딩 화면(진행률 표시), 터치 툴바, 세이브 백업, 도움말, 화면 맞춤 |
| `onsyuri.js`, `onsyuri.wasm` | OnscripterYuri v0.7.7beta 웹 빌드 (GPL-2.0) |
| `jszip.min.js` | 세이브 백업(.zip)용 JSZip 3.10.1 (MIT) |
| `onsyuri_index.json` | 데이터 파일 목록·크기·URL과 엔진 인자 (`--enc:utf8`) |
| `data/` | 게임 데이터 (아래 표) |
| `tools/prepare_data.py` | 원본 ONScripter 데이터를 웹 배포용으로 가공하는 스크립트 |
| `LICENSE-OnscripterYuri.txt` | 엔진 라이선스 (GPL-2.0) |

## 데이터 구성

현재 포함된 데이터는 한국어 ONScripter 변환판 **《Fate/stay night Réalta Nua》**(모바일용 ONScripter 배포본)에서 음성 팩(`arc1.nsa`, 1.23GB)을 제외한 것입니다. 사이트 전체 1GB·파일당 100MB인 GitHub Pages 제약 안에 들어오도록 음성 팩은 넣지 않았습니다(원문의 553MB 경량판과 같이 보이스 없음).

| 파일 | 크기 | 비고 |
| --- | --- | --- |
| `data/0.txt` | 11.0 MB | 원본 CP949 스크립트를 UTF-8로 변환, `clickstr` 비활성화 |
| `data/arc.nsa.part000` … `part006` | 96 MB × 6 + 16.5 MB | 원본 `arc.nsa`(592.5 MB)를 96MB 이하로 분할. 브라우저에서 순서대로 이어붙임 |
| `data/arc2.nsa` | 0.2 MB | 배경 추가분 |
| `data/default.ttf` | 4.3 MB | 게임 폰트 |

### 왜 Release 자산이 아니라 저장소 분할인가

GitHub Release 자산은 `Access-Control-Allow-Origin` 헤더를 보내지 않아 GitHub Pages 페이지의 `fetch()`로 직접 읽을 수 없습니다(리다이렉트 대상 `release-assets.githubusercontent.com` 포함). 그래서 100MB 미만 파트로 나눠 Pages(사이트 전체 1GB)로 서빙하고, `fate.js`의 `fetch_file`이 파트를 순서대로 이어 붙여 가상 파일시스템에 `arc.nsa`를 만듭니다. 553MB PMP판 데이터가 준비되면 아래 스크립트로 같은 방식으로 교체할 수 있습니다.

### 다른 원본 데이터로 교체하기 (예: 553MB PMP판)

```bash
cd games/fate-stay-night
python3 tools/prepare_data.py --src /path/to/raw_ons_data --out data --index onsyuri_index.json --chunk-mb 96
```

`prepare_data.py`가 하는 일:

1. CP949(EUC-KR) 스크립트(`0.txt`, `00.txt` 등)를 UTF-8로 변환하고 엔진 인자에 `--enc:utf8` 추가
2. 스크립트의 `clickstr` 줄을 주석 처리 (아래 설명)
3. 96MB를 넘는 파일(`arc.nsa` 등)을 `*.part000`, `*.part001` … 로 분할
4. `onsyuri_index.json` 생성 (파일 경로, URL/파트 목록, 크기)

### UTF-8 변환 시 `clickstr`을 끄는 이유

OnscripterYuri의 `ScriptHandler::checkClickstr()`은 클릭 문자를 2바이트 단위로 비교합니다(원래 Shift-JIS 2바이트 문자 기준). UTF-8 한글·전각 문자는 3바이트여서 `clickstr "」. ！？", 2` 목록의 2바이트 쌍과 앞 두 바이트가 우연히 같은 문자(예: U+3000, U+FF0C, U+FF0D, U+FF0E)가 클릭 지점으로 오인됩니다. 그 결과 첫 대사 줄부터 텍스트가 그려지지 않고 멈춥니다. 줄 끝의 `@`/`\`는 엔진이 `clickstr`과 무관하게 직접 처리하므로, `clickstr`을 주석 처리해도 텍스트 진행은 정상 동작합니다.

## 조작

| 동작 | 방법 |
| --- | --- |
| 진행 / 선택 | 화면 탭(클릭), `Enter` |
| 게임 메뉴 (세이브·로드·설정) | 하단 **게임 메뉴** 버튼, `ESC`, 마우스 오른쪽 클릭 |
| 스킵 | 하단 **스킵** 버튼(켜기/끄기) 또는 `Ctrl` |
| 자동 진행 | 하단 **자동** 버튼 또는 `A` (화면을 누르면 해제) |
| 전체 화면 | 하단 **전체 화면** 버튼 (데스크톱은 `F11`) |
| 화면 채우기 | **도움말** 패널의 "화면 채우기" |

### 모바일

- 툴바 버튼과 게임 화면 모두 터치로 동작합니다. (엔진이 터치를 마우스 클릭으로 변환)
- 세로 화면에서도 4:3 비율을 유지해 표시하며, 가로 화면을 권장합니다.
- 첫 터치 시 WebAudio가 활성화됩니다(브라우저 자동재생 정책).

## 세이브 / 로드

- 게임 메뉴의 `SAVE`/`LOAD`로 저장하면 Emscripten IDBFS가 브라우저 **IndexedDB**(`/onsyuri_save/fate-stay-night`)에 자동 보관합니다. 새로고침·재방문 후에도 유지됩니다.
- 하단 **백업** 패널에서 세이브 폴더를 `.zip`으로 내보내거나 가져올 수 있습니다. 가져오기는 기존 세이브에 덮어쓴 뒤 페이지를 다시 불러옵니다.
- 브라우저 데이터를 지우면 세이브도 사라지므로 중요한 세이브는 백업하세요.

## 로딩 동작

- 첫 실행 시 `0.txt`(11MB) → `default.ttf`(4MB) → `arc.nsa`(592.5MB, 7파트) 순으로 내려받습니다. 로딩 카드에 현재 파일·용량·퍼센트가 표시됩니다.
- 파트 내려받기는 3회까지 재시도하며, 실패하면 오류 카드와 **다시 시도** 버튼을 표시합니다.
- `fate.js`가 `putImageData` 훅으로 첫 프레임이 그려진 시점을 감지해 로딩 화면을 닫습니다.

## 스크린샷

| | |
| --- | --- |
| ![로딩](screenshots/fate-loading.png) 로딩(진행률) | ![타이틀](screenshots/fate-title.png) 타이틀 |
| ![본편](screenshots/fate-play.png) 본편 대사 | ![메뉴](screenshots/fate-menu.png) 게임 메뉴(rmenu) |
| ![세이브](screenshots/fate-save-slots.png) 세이브 슬롯 | ![백업](screenshots/fate-backup.png) 세이브 백업 |
| ![모바일](screenshots/fate-mobile.png) 모바일(가로) | ![모바일 메뉴](screenshots/fate-mobile-menu.png) 모바일 게임 메뉴 |

루트 페이지: `screenshots/root-before-desktop.png`(변경 전) → `screenshots/root-after-desktop.png` / `root-after-mobile.png`(변경 후).

## 라이선스 / 출처

- **엔진**: [OnscripterYuri](https://github.com/YuriSizuku/OnscripterYuri) v0.7.7beta (GPL-2.0) — 릴리스 자산 `onsyuri_v0.7.7beta_web.7z`의 `onsyuri.js`/`onsyuri.wasm`을 그대로 사용. 소스는 해당 태그에서 받을 수 있습니다. 라이선스 전문은 `LICENSE-OnscripterYuri.txt`.
- **세이브 백업**: JSZip 3.10.1 (MIT) — `jszip.min.js`.
- **게임 데이터**: 《Fate/stay night》 한국어 ONScripter 변환판(Réalta Nua, 음성 제외). 원작 © TYPE-MOON / 角川書店.
