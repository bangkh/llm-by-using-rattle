# Rattle 기반 멀티 LLM 플랫폼 설계 문서

작성일: 2026-12-27 (개정 2: Codex 검증 결과 반영, 코어/셸 구조 확정)
상태: 동작한다. Node 셸, 웹 UI, Rattle 코어(`core/`), TypeScript 참조 코어가 같은 적합성 테스트를 통과한다. 아래 6장에는 날짜별 진행 기록이 섞여 있어 그때의 숫자와 상태가 남아 있다. 현재 증명 범위는 5장 "지금 증명된 것"에 있다.
관련 문서: [코어 프로토콜](./core-protocol.md), [Rattle 실험 결과](./spikes.md)

## 1. 목표

여러 LLM을 한 곳에서 쓰는 채팅 플랫폼을 만들되, 가능한 많은 부분을 Rattle로 작성하고 증명한다. 상용 서비스가 아니라 개인 기술 연구 프로젝트다.

연구 질문:

1. 네트워크 프로토콜 파싱(HTTP, SSE, JSON) 같은 "현실 코드"를 Rattle로 어디까지 증명할 수 있는가?
2. AI 코딩 에이전트(Claude Code + Rattle/AnTT 스킬)가 증명 작성을 얼마나 대신할 수 있는가?
3. 증명된 코드와 증명되지 않은 코드의 경계(신뢰 경계)를 얼마나 얇게 만들 수 있는가?

원칙:

1. Rattle로 쓸 수 있는 것은 Rattle로 쓴다. Rattle로 못 쓰는 것만 외부 도구로 둔다.
2. 처음엔 `--unproved`로 동작하게 만들고, 증명은 모듈별로 나중에 붙인다. 증명이 막혀도 기능 개발은 멈추지 않는다.
3. 운영체제가 해야 하는 일(TLS, 소켓, 프로세스 관리)만 얇은 Node 셸에 둔다. 판단과 해석은 Rattle 코어가 한다.
4. 로컬 전용. `127.0.0.1`에만 바인딩하고 외부에 공개하지 않는다.

제외: 결제, 회원가입·로그인, 다중 사용자, 클라우드 배포, 상용 운영 기능.

## 2. Rattle 제약 (2026-12 저장소 문서 기준)

설계는 아래 사실을 전제로 한다. 출처: `rattle/README.md`, `rattle/docs/GUIDE.md`, `rattle/library/std/README.md`, `compiler/backend/abi/ffi/README.md`.

| 항목 | 상태 | 설계 영향 |
|---|---|---|
| 플랫폼 | x86-64 Linux만. AVX2, 메모리 16 GiB, 디스크 약 10 GB 필요 | WSL2 Ubuntu 24.04에서 개발한다 |
| 컴파일러 부트스트랩 | `./bootstrap.sh`, 12코어 32 GiB 기준 4~6시간. 참조 컴파일러도 표준 라이브러리 이름 해석에 17 GB 사용 | 이 PC(메모리 7.7 GB, 4코어, WSL 할당 3.7 GiB)에서는 불가. 7장 위험 1 참고 |
| 빌드 | Bazel (`rattle_library`, `rattle_binary`) | 프로젝트도 Bazel 모노레포로 구성 |
| 파일 I/O, stdin/stdout | 있음 (`fs`, `io`, `StdinSession`, `StdoutSession`) | 저장소, CLI를 Rattle로 작성 가능 |
| 소켓, DNS | 있음. `std::net`의 TCP에 connect, bind, accept가 있다(Codex 확인). `#[unconfined]` 함수 필요 | 기본 구조에서는 쓰지 않는다. TCP 직접 방식은 후속 실험 |
| 스레드, 락, async | 있음 (`thread`, `Mutex`, `Condvar`, `async`). `mpsc`는 Rust dialect에만 | 코어는 단일 스레드 이벤트 루프로 만들어 쓰지 않는다 |
| HTTP, TLS, JSON | 없음 | JSON과 SSE 해석은 코어가 직접 구현한다. HTTP 전송과 TLS는 셸이 한다 |
| 프로세스 생성 | 없음 (`Command` 없음) | 셸이 코어를 자식 프로세스로 띄운다 |
| 환경변수 설정 | 불가 | API 키는 셸만 가진다. 코어는 비밀값을 읽지 않는다 |
| C FFI | 호출·내보내기 가능. 단, C 함수 계약은 공리로 취급되고 증명이 끝까지 이어지지 않음 | FFI는 최후 수단 |
| 패닉 | 언와인딩 없음. 패닉 시 `SIGILL`로 프로세스 종료 | "패닉 없음" 증명이 가용성과 직결된다 |
| 상태 | "Research preview. Not maintained", 보안 감사 없음 | 로컬 전용으로만 운영한다 |

문서 불일치 주의: GUIDE는 "no glibc"만 지원한다고 하고, FFI 문서는 libc와 pthreads를 언급한다. FFI를 쓰게 되면 실제 동작을 먼저 확인한다.

## 3. 아키텍처

구조는 "함수형 코어, 명령형 셸"이다. 메시지 형식은 [core-protocol.md](./core-protocol.md)에 있다.

```
[브라우저: 정적 HTML + 바닐라 JS]   화면 표시만 담당
        |  HTTP, SSE (127.0.0.1)
        v
[Node 셸 (TypeScript, 프레임워크 없음)]
  - 브라우저용 HTTP 서버, SSE 전달
  - 공급자 HTTPS 요청 (node:https), 허용 목록 검사, 인증 헤더 추가
  - 코어 프로세스 실행·감시·재시작
  - 비밀값 보관 (secrets/openrouter.key)
        |  stdin/stdout, JSON Lines (바이트는 base64)
        v
[Rattle 코어 (단일 프로세스, 단일 스레드 이벤트 루프)]
  lines     stdin 줄 분리 (4 KiB 읽기, 1 MiB 상한)
  json      JSON 파서·직렬화
  base64    인코딩·디코딩
  sse       SSE 스트림 파서
  provider  OpenAI 호환 요청 본문 생성, 응답 이벤트 해석
  session   요청 상태 기계 ((id, model)별 진행·종료)
  router    자동 모델 선택 (순수 함수)
  budget    컨텍스트 자르기, 토큰·지출 상한
  store     대화 기록 (추가 전용 로그 파일, 코어가 직접 씀)
        |
   셸이 HTTPS로 전달
        v
[OpenRouter]   [Ollama, 127.0.0.1:11434]
```

### 구성 요소와 신뢰 경계

| 구성 요소 | 언어 | 증명 여부 |
|---|---|---|
| `lines`, `json`, `base64`, `sse`, `session`, `router`, `budget`, `store` 인코딩 | Rattle | 증명 대상 (5장) |
| stdin/stdout·파일 I/O 호출부 | Rattle `#[unconfined]` | 증명 경계. 얇게 유지 |
| 셸 | TypeScript | 신뢰. 메시지 형식 검사와 전달만 한다. 판단 로직은 두지 않는다 |
| UI | HTML + JS, 빌드 도구 없음 | 신뢰. 표시만 한다 |
| LLM | OpenRouter, Ollama | 외부 |

### 왜 이 구조인가

- 코어에 필요한 Rattle 기능이 stdin/stdout과 파일 I/O뿐이다. Rattle에서 가장 단순하고 문서화가 잘 된 부분만 쓴다.
- TLS를 Rattle로 짜지 않아도 된다. 이전 안의 stunnel도 필요 없다.
- 응답 바이트를 그대로 코어에 넘기므로 파싱 코드는 전부 코어에 남는다. 증명 범위는 줄지 않는다.
- 단일 스레드라 락 순서나 경쟁 조건을 증명할 필요가 없다. Codex 검토 의견도 같다.
- 실패한 입력을 JSON Lines 파일로 저장해 코어에 다시 넣어 재현할 수 있다.
- OpenRouter와 Ollama 모두 OpenAI 호환 API(`/v1/chat/completions`)라 `provider` 모듈 하나로 처리한다.

### 데이터 저장

DB 없이 `store` 모듈이 추가 전용 로그 파일을 관리한다.

- `data/models.json`: 모델 목록 (id, endpoint, provider_model_id, tags, context_window, 단가, enabled). 시작 시 `json` 모듈로 읽는다.
- `data/log.bin`: 레코드 연속. 레코드 = 길이 + 종류 + 본문 + 체크섬. 종류: 대화 생성, 메시지, 라우팅 결정, 토큰 사용량, 삭제.
- `secrets/openrouter.key`: API 키. 셸만 읽는다. 권한 0600, Git에서 제외한다.

시작 시 로그를 처음부터 읽어 메모리 상태를 재구성한다. 끝에서 잘린 레코드와 중간 손상은 구별해 처리한다. 삭제는 삭제 레코드로 숨기기만 한다. 실제로 지우려면 로그를 재작성한다.

### 자동 모델 선택

`router`는 순수 함수다.

1. 입력에서 특징 추출: 길이, 코드 블록 유무, 한글 비율, 키워드.
2. 규칙 표로 카테고리 결정: 일상 / 글쓰기 / 코딩 / 분석.
3. 카테고리 태그가 있고, 허용됐고, 지출 상한 안에 드는 모델 중 첫 번째를 고른다. 없으면 이유와 함께 거절한다.

LLM에게 분류를 맡기지 않는다. 라우터를 순수 함수로 두어야 증명할 수 있다. 결정은 로그에 남겨 규칙 개선에 쓴다.

### 지출 상한

결제는 없지만 내 API 비용은 제한한다. 요청 전에 최대 비용을 예약하고, 끝나면 실제 비용으로 정산한다. 최대 비용 계산(`quote`)과 상한 비교(`reserve`)는 `core/budget`에 있고 증명됐다. 예약과 정산의 합산은 `core/app`에 있고 테스트로만 확인한다. 금액은 정수 마이크로달러로 다룬다. 규칙은 [core-protocol.md](./core-protocol.md)의 "지출 상한"에 있다.

## 4. 저장소 구조

```
core/                 Rattle 코어 (Bazel)
  MODULE.bazel
  lines/ json/ base64/ sse/ provider/ session/ router/ budget/ store/
    각각 src/*.rt  specs/*.antt  proofs/*.antt  BUILD.bazel
  bin/core/           이벤트 루프 진입점
shell/                Node 셸 (TypeScript, 의존성 없음)
  src/                셸 본체
  reference-core/     TS 참조 코어 (Rattle 코어의 기준 구현, 테스트 오라클)
  dev/                가짜 공급자 (API 키 없이 실행)
  tests/              단위, 종단 간, 코어 적합성 테스트
web/                  index.html, app.js, style.css
data/                 models.json (예시만 커밋)
fixtures/             JSON Lines 재현 입력, 공급자 응답 녹화본
experiments/rattle/   Codex 검증 실험 (이후 core/로 옮길 것은 옮긴다)
.claude/skills/       rattle, antt 스킬
docs/
```

## 5. 증명 계획

모듈마다 먼저 `--unproved`로 동작시키고 테스트를 붙인 뒤, 아래 성질을 순서대로 증명한다. 패닉이 곧 프로세스 종료이므로 "외부 입력으로 패닉하지 않는다"를 모든 파서의 1순위 목표로 둔다. Codex 검토에 따라 길이 상한과 복구를 먼저 증명하고, 임의 분할 불변성과 종료 중복 방지는 그다음에 증명한다.

| 순위 | 모듈 | 증명할 성질 |
|---|---|---|
| 1 | `lines` | 줄 길이 상태는 항상 1 MiB + 1 이하다(`next_size`, 실험에 계약 있음). 버림 상태는 줄바꿈으로만 끝난다 |
| 1 | `json` | 임의 바이트 입력에 대해 패닉 없이 `Ok`/`Err`를 돌려준다. 중첩 깊이 32와 길이 상한을 지킨다 |
| 1 | `base64` | 패닉 없음. `decode(encode(x)) = x` |
| 2 | `json` | `parse(serialize(v)) = v` (왕복 성질) |
| 2 | `sse` | 임의 입력에 패닉 없음. 이벤트 버퍼 상한 준수 |
| 2 | `budget` | 컨텍스트 여유 계산이 정확하다(`room`, 실험에 계약 있음). 시스템 프롬프트와 마지막 사용자 메시지는 항상 남는다 |
| 3 | `lines`, `sse` | 청크 분할 불변성: 바이트열을 어떻게 나눠 넣든 나오는 줄·이벤트 목록이 같다. UTF-8 경계 처리 포함 |
| 3 | `session` | 모르는 `req`와 취소 뒤 청크는 상태를 바꾸지 않는다. `done`/`error`는 `(id, model)`마다 최대 한 번 |
| 4 | `router` | 전역 함수(`#[total]`). 결과는 허용된 모델이거나 거절이다(`route`, 실험에 계약 있음) |
| 4 | `store` | 레코드 왕복 성질. 끝이 잘린 로그를 읽어도 패닉 없이 완전한 레코드까지만 복원한다 |

### 지금 증명된 것 (2026-12-29)

위 표는 계획이다. 실제로 증명된 것은 더 적다.

- `core/`의 모듈 9개: 배열 범위와 정수 넘침 안전, 그리고 코드에 `ensures`로 적은 계약. 주로 요금 계산, 상한 비교, base64 출력 길이, SSE 줄 분류, 입력과 출력의 상한, `session` 검색의 의미다.
- `core/app`: 모듈 함수를 부를 때 전제 조건을 지킨다는 것뿐이다. Rust 방언(`.rs`)이라 계약을 적을 수 없고, 정수 넘침이나 잘못된 인덱스는 막는 대신 실행 중에 멈춘다(패닉).

증명되지 않아 테스트로만 확인하는 것:

- `store`: `encode`, `decode`, `resumes`에 계약이 없다. 왕복, 잘린 끝과 손상의 구별이 모두 그렇다.
- `session`: `add`와 `take`에 계약이 없다. "요청은 최대 한 번 끝난다"는 테스트로만 확인한다.
- `sse`: `push`의 계약은 버린 수가 입력 길이 이하라는 것뿐이고, 앱이 쓰는 `push_checked`에는 없다.
- `lines`: 조각 나눔 정리는 명세 함수에 대한 것이고 `Lines::push`와 이어지지 않았다.
- 파서가 항상 끝난다는 것과 스택이 넘치지 않는다는 것(`#[total]`이 없다). JSON 파싱의 정확성, base64 왕복, `router` 선택의 의미.
- 지출 합산, 메시지 순서, 파일 기록 등 앱의 동작.

증명하지 않는 것: stdin/stdout·파일 시스템 호출의 실제 동작(공리), Node 셸, 브라우저 JS, LLM 응답 내용의 의미.
셸에서 테스트로만 확인하는 것: 정적 파일 경로 탈출 방지, HTTP 요청 허용 목록, 코어 재시작.

### 에이전트 활용

- `.claude/skills/`에 rattle, antt 스킬이 설치돼 있다(Rattle 커밋 3237c149 기준).
- 사람은 명세(`specs/*.antt`)를 쓰고 검토한다. 구현과 증명은 에이전트에게 먼저 맡긴다. 명세가 틀리면 증명은 의미가 없으므로 명세 검토가 사람의 핵심 업무다.
- 역할: Codex는 Rattle 코어와 증명, Claude는 셸·UI·프로토콜·총괄을 맡는다. 서로의 결과를 교차 검토한다.
- 기록할 지표: 모듈별 코드 줄 수와 증명 줄 수, 증명 소요 시간, 에이전트가 혼자 끝낸 증명 비율, 증명 과정에서 발견한 버그, 코어 재시작 횟수.

### 두 가지 작업 방식

이 PC에서는 Rattle 컴파일러를 돌릴 수 없으므로(7장 위험 1) 작업을 둘로 나눈다.

| 방식 | 하는 일 | 어디서 |
|---|---|---|
| 로컬 방식 | 계약 줄을 뺀 같은 함수 본문을 rustc로 컴파일해 동작 테스트. AnTT 명세 검사. Bazel 분석(`--nobuild`) | 이 PC의 WSL (`experiments/rattle/check.sh check`) |
| 검증 방식 | Rattle 컴파일러로 계약 검사와 증명, 실제 Rattle 바이너리 생성 | 시간제 클라우드 x86-64 Linux (`check.sh full`) |

로컬 방식의 통과는 동작이 맞다는 뜻일 뿐, 증명 결과는 아니다. 문서와 보고에서 둘을 구분해 적는다.

### 검증 환경: 시간제 클라우드 VM (2026-12-27 사용자 결정)

사양:

- x86-64, AVX2 지원 CPU. ARM 인스턴스는 쓸 수 없다.
- 메모리 32 GiB 이상. 부트스트랩 문서 기준이다. 평소 검증에는 16 GiB 이상이면 된다.
- vCPU는 12개 이상이 좋다. 문서의 부트스트랩 시간(4~6시간)이 12코어 기준이다. 8개면 더 오래 걸린다.
- 디스크 100 GB SSD. 소스 약 10 GB에 Bazel 캐시와 빌드 산출물이 더해진다.
- OS는 로컬과 같은 Ubuntu 24.04.

운영 방식:

1. **처음 1회, 부트스트랩**: 32 GiB 이상 VM에서 `ops/cloud/bootstrap.sh`를 돌려 컴파일러를 만든다. 결과(컴파일러, AnTT, Bazel 캐시)는 VM 디스크 스냅샷이나 압축 파일로 보관한다.
2. **검증할 때마다**: 스냅샷으로 VM을 띄운다. 로컬 작업 트리를 rsync로 올리고, `check.sh full`과 증명 검사를 돌린다. 보고서와 로그를 내려받은 뒤 VM을 삭제한다. 디스크 비용만 남는다.
3. 검증은 모아서 한다. 로컬 방식으로 모듈 몇 개를 끝낸 뒤 한 번에 올린다.

보안:

- SSH 키 인증만 쓴다. 방화벽은 SSH 포트만, 내 IP에서만 연다.
- API 키와 대화 기록 같은 비밀값은 VM에 올리지 않는다. 증명에는 필요 없다.
- 작업이 끝나면 VM이 꺼졌는지(삭제됐는지) 확인한다. 켜 둔 채로 두면 요금이 계속 나간다.

공급자는 정하지 않았다. 위 사양을 시간 단위로 빌릴 수 있는 곳이면 된다(AWS, GCP, Hetzner 등). 가격은 계정을 만들 때 공급자 요금표로 확인한다.

## 6. 개발 로드맵

주당 15~20시간, 연구 프로젝트라 일정은 느슨하게 잡는다. 각 단계의 완료 기준을 넘기면 다음 단계로 간다.

### Phase 0. 환경과 가능성 확인 (진행 중)

완료 (Codex, 2026-12-27):

- WSL2 Ubuntu 24.04, AVX2 확인. Rattle 커밋 3237c149로 고정. 도구는 `D:\llm-by_using_rattle-tools`에 둠
- rattle, antt 스킬 설치
- `experiments/rattle/`: 순수 정책 함수(`policy.rt`, 계약 포함), AnTT 명세, Node 연동 테스트, `check.sh`(smoke/check/analyze/full)
- 프로토콜 v0 검토, TCP API 존재 확인

완료 (Claude, 2026-12-28):

- 프로토콜 v0.2 확정, `shell/` 셸 구현, `web/` UI, `shell/reference-core/` 참조 코어
- `shell/tests/conformance.test.ts`: 어떤 코어든 `CORE_CMD`로 지정해 검사하는 적합성 테스트 23개
- 가짜 공급자로 브라우저 API까지 종단 간 확인(실제 API 호출과 브라우저 화면 확인은 아직)
- `core/sse/`: Rattle `sse` 모듈 초안과 로컬 방식 검사(분할 불변성 퍼징 포함). Rattle·AnTT 검사는 아직

완료 (Codex·Claude, 2026-12-28):

- Codex: `core/lines`, `base64`, `json`, `provider` 구현과 `core/app/src/main.rs` 실험 코어. 계약을 뺀 rustc 빌드가 적합성 테스트를 모두 통과한다.
- `check.sh analyze` 통과(Bazel 분석만). `check.sh check`는 AnTT가 이 PC 메모리로 빌드되지 않아 보류.
- `ops/cloud/bootstrap.sh`(Codex), `ops/cloud/README.md`(Claude) 작성. 둘 다 VM에서는 아직 실행하지 않았다.
- 교차 검토로 두 코어의 상한을 UTF-8 바이트 기준으로 맞추고, base64와 잘못된 UTF-8 처리를 통일했다. 적합성 테스트 32개를 두 코어가 모두 통과한다.
- 작업 산출물은 D 드라이브에만 둔다. WSL Ubuntu를 `D:\WSL\Ubuntu`로 옮겼다(백업 `D:\WSL\backup\ubuntu-2026-12-28.tar`).

완료 (Claude, 2026-12-28, Phase 3 로컬):

- `core/router`, `core/budget`, `core/store` Rattle 모듈과 명세 초안. 실험 코어(`core/app/src/main.rs`)가 이 모듈로 라우팅, 컨텍스트, 지출 상한, 로그를 처리한다.
- 참조 코어에 지출 상한과 잘린 로그 복구를 넣었다. 두 코어가 적합성 테스트 37개를 통과하고, 라우터는 `fixtures/router.tsv` 34건에서 일치한다. 계약을 뺀 rustc 빌드이며 Rattle 증명은 아직이다.
- `core/session`: 진행 중 요청 표. 요청은 `take`로 한 번만 빠지므로 최대 한 번 끝난다.
- Rust 실험 코어를 실제 셸에 붙여 가짜 공급자로 종단 간 확인했다(`core/check.sh build`, 적합성과 셸 종단 간 테스트 51개 통과).

완료 (Claude, 2026-12-28, 첫 Rattle 검증):

- VM에서 Rattle 컴파일러 부트스트랩 성공(8 vCPU, 3시간 3분, 메모리 최대 7.3 GiB). Stage 4와 5가 같다. 산출물 사본은 `D:\llm-by_using_rattle-tools\rattle-artifacts.tar.zst`.
- `core/` 모듈 9개와 `experiments/rattle`의 `llm_policy`가 증명을 포함한 `bazel build`를 통과했다.
- 증명된 것: 9개 모듈의 배열 범위와 정수 넘침 안전, 그리고 코드에 `ensures`로 쓴 계약. 계약은 요금 계산과 정산, base64 출력 길이, SSE 줄 분류, JSON 입력과 출력 상한 등이다.
- 고의로 넣은 버그 9개 중 8개를 거절했다. 놓친 것은 계약이 없는 `session`의 검색이다.
- 아직 증명하지 않은 것: SSE와 줄 분리의 조각 나눔 불변성, base64 왕복, JSON 파싱의 정확성, `store`의 encode/decode 왕복, `router` 선택의 의미.

완료 (Claude, 2026-12-28, Rattle 실행 파일):

- `core/app`이 Rattle의 `bazel build`를 증명 포함으로 통과했다. 이 실행 파일로 적합성과 셸 종단 간 테스트 51개가 모두 통과한다.
- 앱에서 증명된 것은 모듈 함수를 부를 때 전제 조건(요금 상한, 요청 번호 범위)을 지킨다는 것이다. 앱 자체의 동작(메시지 순서, 파일 기록)은 증명이 아니라 테스트로 확인했다.
- `session` 검색의 의미를 증명했다. 찾은 요청은 이름이 같고, 못 찾으면 같은 이름이 없다. 지난번에 놓친 버그를 포함해 검색에 심은 버그 3개를 모두 거절한다. 여러 개가 맞을 때 첫 번째를 준다는 것은 계약에 없다.
- `npm run local:rattle`: 셸과 Ollama는 Windows에서, 코어는 `wsl.exe`로 WSL에서 돈다. EXAONE과 Gemma가 이 경로로 답하고, 코어를 다시 켜도 대화가 남는다. 첫 글자까지 22초와 77초가 걸렸다(TypeScript 코어로는 7초와 22초, 각 1회 측정). WSL이 메모리를 나눠 쓰기 때문으로 보인다.
- Codex가 로그 꼬리 보존과 예약 금액 계산을 고쳤다. Rattle 빌드를 다시 통과했고 두 코어가 테스트 54개를 통과한다.

완료 (Claude, 2026-12-29, 독립 검토 반영):

- 새 Claude가 저장소를 검토해 찾은 문제를 고쳤다. 기록과 지출(중간 손상으로 정상 기록이 잘림, 두 코어의 지출이 따로 계산됨, 폴더를 두 셸이 같이 씀), 응답 없는 코어, 비교 모드의 기록, 오류 설명, 5분 제한, 한글 긴 글이다.
- 두 코어가 테스트 63개를 통과한다. Rattle 쪽은 증명 빌드를 다시 통과한 실행 파일이다. `store::resumes`의 배열 범위 검사를 일부러 망가뜨리면 빌드가 거절한다.

### 사용자가 할 일

1. ~~클라우드 계정, VM, SSH 키~~: 완료(2026-12-28, Oracle Cloud, [ops/cloud/README.md](../ops/cloud/README.md) 맨 위). 부트스트랩도 끝났다.
2. 다음 VM 세션: 콘솔에서 `rattle-vm`을 Start하고 Claude에게 알려 준다. 부트스트랩은 다시 하지 않는다. 작업이 끝나면 콘솔에서 Stop을 누른다(OS만 꺼지면 요금이 멈추지 않는다).
3. (선택) 예산 알림을 건다(Billing → Budgets).
4. (선택) 지출 상한을 조정한다. `data/models.json`에 OpenRouter 공개 목록의 단가(2026-12-28)와 `spend_limit` 5달러(5,000,000 마이크로달러)를 넣었다. 단가가 바뀌면 같이 고친다.
5. (선택) 실제 모델 호출을 시험하려면 `secrets/openrouter.key`에 OpenRouter 키를 넣는다. 저장소에는 올라가지 않는다. `data/models.json`의 모델 ID도 그때 확인한다.

다음 증명 작업:

1. `store` 왕복의 계약
2. SSE와 줄 분리의 조각 나눔 불변성

완료 기준: 위 결과를 `docs/spikes.md`에 기록. VM이 준비되기 전에는 로컬 방식으로 Phase 1을 진행한다.

### Phase 1. 코어 기초 (2~3주)

- `lines`, `base64`, `json`을 `--unproved`로 구현, 로컬 방식으로 테스트
- 명세(`specs/*.antt`) 작성과 교차 검토
- 완료 기준: OpenAI 호환 응답 예시와 잘못된 입력 모음을 파싱하고, 어떤 입력에도 코어가 죽지 않는다(로컬 퍼징).

### Phase 2. 스트리밍 경로 (2~3주, 셸 쪽은 완료)

- 코어: `sse`, `provider`, `session`, 이벤트 루프 진입점
- 셸: 코어 실행·감시, `http_request` 처리(허용 목록, 인증 헤더), 녹화 응답 재생 모드
- Ollama 먼저, 이어서 OpenRouter
- 완료 기준: 셸의 테스트 CLI로 모델 2개 이상과 스트리밍 대화. 녹화 응답을 임의로 나눠 넣어도 같은 출력.

### Phase 3. 상태와 라우팅 (2주)

- 코어: `store`, `router`, `budget`(실험의 `policy.rt` 함수를 옮겨 씀)
- 완료 기준: 재시작해도 대화가 남아 있고, 자동 모드가 질문 종류에 따라 모델을 바꾸고, 지출 상한을 넘는 요청은 거절된다.

### Phase 4. 웹 UI (2주, 1차 구현 완료)

- 셸: 브라우저용 API와 SSE, 정적 파일 서빙
- `web/`: 대화 목록, 모델 선택, 스트리밍 표시, 비교 모드(모델 2~3개 나란히)
- 완료 기준: 브라우저에서 위 기능을 쓰고, 비교 모드가 동시에 스트리밍된다.

### Phase 5. 증명 (검증 환경 필요)

- 5장 표 순서대로 증명
- 성능 측정: 파서 처리량, 메모리 사용량, 셸↔코어 왕복 지연
- 연구 결과 정리: `docs/findings.md`

Phase 4까지 약 9~12주. Phase 5는 검증 환경이 생기는 시점부터 Phase 1~4와 병행할 수 있다.

## 7. 위험

| 위험 | 대응 |
|---|---|
| 1. 이 PC로는 Rattle 컴파일러를 빌드·실행할 수 없음 (메모리 7.7 GB, 요구 16~32 GiB) | 결정함(2026-12-27): 시간제 클라우드 VM. 5장 "검증 환경" 참고. 남은 위험은 VM을 켜 둔 채 잊어 요금이 나가는 것이다. 공급자 예산 알림을 설정한다 |
| 2. C 드라이브 여유 2 GB | WSL 가상 디스크가 C에 있으면 빌드 중 디스크가 가득 찰 수 있다. 큰 파일과 캐시는 D에 둔다. WSL 디스크를 D로 옮기는 것을 검토 |
| 3. 로컬 방식 테스트와 증명의 차이 | rustc 통과를 증명으로 보고하지 않는다. Rattle 전용 문법은 rustc 경로에서 못 쓰므로 둘 다 통과하는 코드로 제한한다 |
| 4. 증명이 너무 오래 걸림 | 기능을 먼저 완성. 증명은 순위대로, 막히면 다음 모듈로 |
| 5. Rattle이 유지보수되지 않음 | 커밋 3237c149 고정. 컴파일러 버그는 우회하고 기록 |
| 6. 보안 감사 없는 코드 | 셸은 `127.0.0.1`에만 바인딩, 외부 공개 금지. API 키는 셸만 읽고 Git에서 제외 |
| 7. API 비용 | OpenRouter 계정에 지출 한도 설정, 코어 지출 상한, 실험은 Ollama와 녹화 응답 위주 |

## 참고

- Rattle 저장소: https://github.com/anthropics/rattle
- Rattle 가이드: https://github.com/anthropics/rattle/blob/main/rattle/docs/GUIDE.md
- Rattle std 문서: https://github.com/anthropics/rattle/blob/main/rattle/library/std/README.md
- 참고: [feasibility-review.md](./feasibility-review.md)는 이전 상용 설계안에 대한 검토다. 현재 연구 설계에는 2장 Rattle 부분과 지출 상한 아이디어만 반영했다.
