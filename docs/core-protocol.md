# Rattle 코어 ↔ 서비스 셸 인터페이스 명세 (v0.2)

작성: Claude (총괄/서비스 개발)
상태: v0.2. 참조 구현(`shell/reference-core/main.ts`)과 적합성 테스트(`shell/tests/conformance.test.ts`)가 이 문서와 일치한다. 문서와 테스트가 다르면 둘 중 틀린 쪽을 고치고 7장에 기록한다.

## 1. 목적

Rattle 코어가 프로토콜 처리와 결정 로직을 맡고, 셸은 운영체제가 해야 하는 일만 하게 하는 경계를 정한다.

## 2. 설계 방향: 함수형 코어, 명령형 셸

코어는 네트워크를 직접 다루지 않는다. 외부 요청이 필요하면 "이 HTTP 요청을 보내 달라"는 효과(effect) 메시지를 셸에 내보낸다. 셸은 요청을 보내고, 받은 원시 바이트를 그대로 코어에 돌려준다. HTTP 응답 본문 해석(SSE, JSON)은 코어가 한다.

이렇게 하면:

- 코어에 필요한 Rattle 기능은 stdin/stdout과 파일 I/O뿐이다. TCP와 TLS 지원 여부에 의존하지 않는다.
- stunnel이 필요 없다. TLS는 셸(Node)이 처리한다.
- API 키는 셸만 읽는다. 코어는 비밀값을 읽지 않고 받지도 않는다. 다만 코어도 같은 사용자 권한으로 돌므로 운영체제가 막아 주는 것은 아니다.
- 코어는 한 스레드에서 stdin을 순서대로 읽는 이벤트 루프가 된다. 여러 요청이 동시에 진행돼도 요청 ID로 구분하므로 스레드가 필요 없다. 증명 대상이 단순해진다.
- 파싱 코드(SSE, JSON, base64)는 전부 코어에 남는다. 증명 범위는 줄지 않는다.

셸이 하는 일: 브라우저용 HTTP 서버와 SSE 전달, 공급자 HTTPS 요청, 코어 프로세스 실행·재시작, 비밀값 보관.
코어가 하는 일: 대화 상태, 저장(로그 파일), 모델 선택, 컨텍스트 자르기, 공급자 요청 본문 생성, 응답 스트림 해석, 사용량 집계.

TCP 직접 방식(코어가 HTTP 서버)은 Rattle 소켓 스파이크가 성공하면 Phase 5 이후 실험으로 남긴다.

## 3. 전송

- 셸이 코어 바이너리를 자식 프로세스로 띄운다. 코어 stdin = 셸→코어, 코어 stdout = 코어→셸. stderr는 로그.
- 실행 인자: `<core> --data <폴더> --models <models.json>`. 환경변수는 비워서 띄운다. 코어는 `--data` 폴더 안에만 쓴다.
- stdin이 닫히면(EOF) 코어는 종료한다.
- 형식: JSON Lines. UTF-8, 한 줄에 JSON 객체 하나, `\n`으로 끝난다. 잘못된 UTF-8이나 짝 없는 서로게이트 이스케이프(`\ud800` 등)가 든 줄은 `bad_json`이다.
- 한 줄 최대 1 MiB(`\n` 앞 바이트 수, `\r`은 포함). 보내는 쪽과 받는 쪽이 같은 기준을 쓴다. 넘으면 수신 측이 해당 줄을 버리고 `error`(code `line_too_long`)를 보낸다.
- 모든 메시지에 `t`(종류) 필드가 있다. 모르는 `t`는 `error`(code `unknown_type`)로 답하고 계속 동작한다.
- 코어는 잘못된 입력 때문에 종료하면 안 된다. 이것이 증명 목표 1번(파서 패닉 없음)과 직결된다.
- 바이트 데이터는 base64로 싣는다. UTF-8 문자가 청크 경계에서 잘릴 수 있으므로 텍스트로 싣지 않는다.
- base64로 싣는 원시 청크는 최대 512 KiB다. base64는 3바이트를 4문자로 늘리므로, 이 값이면 한 줄 1 MiB 안에 JSON 바깥 필드가 들어갈 자리가 남는다. 큰 응답 조각은 셸이 나눠 보낸다. 코어는 base64 길이(699,052자 초과), 표준 base64 여부(패딩과 남는 비트 포함), 디코딩한 크기를 차례로 검사한다. 699,052자는 512 KiB와 512 KiB + 1바이트가 같아서 디코딩 뒤에도 검사한다. 크기 초과는 `response_too_large`, 형식 오류나 `b64` 누락은 `bad_message`로 그 모델을 끝내고 `http_abort`를 보낸다.
- 코어의 stdin 읽기: 4 KiB씩 바이트로 읽는다. 줄바꿈 전까지 최대 1 MiB만 보관하고, 넘으면 다음 `\n`까지 버리는 상태로 들어간다. `experiments/rattle/src/policy.rt`의 `next_size`가 이 상태 기계다. 제한 없는 줄 읽기는 쓰지 않는다.
- 코어의 stdout 쓰기: 출력은 한 곳에서만 한다. 메시지 한 줄을 끝까지 쓰고 flush한다.
- JSON 중첩 깊이는 최대 32다. 한 요청에서 쌓이는 이벤트 버퍼 크기에도 상한을 둔다(값은 구현할 때 정한다).
- 셸 쪽 대기열에도 상한과 타임아웃을 둔다. 대화나 조회 요청을 보낸 뒤 30초 동안 코어가 아무 출력도 내지 않으면 셸이 코어를 재시작한다. 시작 10초 초과와 입력 대기열 64 MiB 초과도 같다.

## 4. 메시지

ID 규칙: `id`는 셸이 정하는 사용자 요청 ID, `req`는 코어가 정하는 HTTP 요청 ID. 둘 다 문자열. `req` 하나는 `(id, model)` 한 쌍에 대응한다. 비교 모드에서는 사용자 요청 하나에 `req`가 여러 개 생긴다.

상태 규칙:

- `req` 하나의 종료 이벤트(`http_end`, `http_fail`, 취소)는 먼저 들어온 하나만 처리한다. 나중에 들어온 것은 무시한다.
- 모르는 `id`나 `req`, 그리고 취소된 뒤 늦게 들어온 `http_chunk`는 상태를 바꾸지 않는다.
- `done`과 `error`는 `(id, model)`마다 합쳐서 최대 한 번 나간다.
- 공급자 응답이 끝나기 전에 모델이 오류로 끝나면(크기 상한, 스트림 안 오류, 취소) 코어는 그 `req`에 `http_abort`를 보낸다. 셸은 코어와 별개로 응답 하나가 16 MiB를 넘으면 읽기를 멈추고 `http_fail`(reason `response_too_large`)을 보낸다.
- 코어의 SSE 처리 시간은 입력 크기에 비례해야 한다. 적합성 테스트에 빈 `data:` 줄 15만 개 사례가 있다.
- 코어가 재시작되면 진행 중이던 요청을 다시 보내지 않는다. 셸이 해당 요청에 오류를 보낸다.

### 셸 → 코어

| t | 필드 | 의미 |
|---|---|---|
| `hello` | `version` | 시작 직후 1회. 코어는 `ready`로 답한다 |
| `chat` | `id`, `conv`(`null`이면 새 대화), `models`(배열. `["auto"]` 또는 모델 ID 1~3개), `text` | 사용자 메시지. 모델이 2개 이상이면 비교 모드 |
| `cancel` | `id` | 진행 중인 요청 취소. 끝나지 않은 `req`마다 `http_abort`를 내고, 모델마다 `error`(code `cancelled`)를 낸다. 그때까지 받은 답은 `partial: true`로 저장한다 |
| `list_models` | `id` | 모델 목록 요청 |
| `list_conversations` | `id` | 대화 목록 요청 |
| `get_conversation` | `id`, `conv` | 대화 내용 요청 |
| `delete_conversation` | `id`, `conv` | 대화 삭제. 로그에 삭제 레코드를 추가해 목록에서 숨긴다. 본문은 로그에 남으므로 실제로 지우려면 로그 재작성(compaction)이 필요하다 |
| `http_head` | `req`, `status`, `headers`(`[[이름, 값], ...]`) | 공급자 응답 상태와 헤더 |
| `http_chunk` | `req`, `b64` | 응답 본문 조각(받은 그대로) |
| `http_end` | `req` | 응답 끝 |
| `http_fail` | `req`, `reason` | 연결 실패, 타임아웃 등 |

### 코어 → 셸

| t | 필드 | 의미 |
|---|---|---|
| `ready` | `version`, `models`(`[{id, label, tags}]`, 활성 모델만) | 시작 완료 |
| `accepted` | `id`, `conv` | `chat`을 받아들였다. 새 대화면 여기서 대화 ID를 알려 준다. `chat`에 대한 첫 응답이다 |
| `http_request` | `req`, `endpoint`(`openrouter` 또는 `ollama`), `method`, `path`, `headers`, `body_b64` | 셸에 HTTP 요청 위임. 셸은 `endpoint`, `method`, `path`, 헤더 이름을 허용 목록으로 검사한다. 목적지를 확정한 뒤에만 인증 헤더를 붙이고, 리디렉션은 따르지 않는다 |
| `http_abort` | `req` | 진행 중인 HTTP 요청 중단(취소 시) |
| `route` | `id`, `model`, `category`(`chat`/`writing`/`coding`/`analysis`) | 자동 모드에서 고른 모델. `accepted` 다음, `http_request` 전에 나온다 |
| `delta` | `id`, `model`, `text` | 응답 텍스트 조각(UTF-8 경계가 맞춰진 상태) |
| `done` | `id`, `model`, `usage`(`input_tokens`, `output_tokens`) | 모델 하나의 응답 완료 |
| `result` | `id`, `data` | 목록·조회 요청의 결과. 형식은 아래 표 |
| `error` | `id`(없을 수 있음), `model`(없을 수 있음), `code`, `message` | 오류. 코어는 계속 동작한다. `model`이 있으면 그 모델만 끝난 것이고, 없으면 `id` 요청 전체가 끝난 것이다 |

### result 형식

| 요청 | data |
|---|---|
| `list_models` | `{models: [{id, label, tags}]}` |
| `list_conversations` | `{conversations: [{conv, title}], truncated}`, 최근에 바뀐 순 |
| `get_conversation` | `{conv, title, messages: [{role, text, model?, primary?, partial?}], truncated}` |
| `delete_conversation` | `{deleted: conv}` |

결과가 한 줄(1 MiB)에 안 들어가면 약 900 KiB까지만 담고 `truncated: true`로 표시한다. 대화 목록은 최근 것부터, 대화 내용은 최근 메시지부터 남긴다.

대화 ID는 `c1`, `c2`처럼 `c` + 숫자다. 로그를 다시 읽어 가장 큰 번호 다음부터 쓴다. 제목은 첫 메시지 앞 40자다.

### 대화 기록과 컨텍스트

- 다음 요청에 넣는 기록은 사용자 메시지와 `primary` 답변이다. 비교 모드에서는 `models`의 첫 번째 모델 답변이 `primary`다. 사용자 메시지 하나에 답변이 여럿이면 하나만 넣는다. 끝까지 온 답변이 중단된 답변보다 먼저고, 그다음이 `primary`, 그다음이 먼저 끝난 순서다. 첫 모델이 실패하면 다른 모델의 답변이 들어간다.
- 컨텍스트 계산: 토큰 추정 = UTF-8 바이트 수 / 3 올림. 출력 예약은 2048. 시스템 프롬프트 + 최신 메시지 + 출력 예약이 `context_window`를 넘으면 `context_too_long`. 남는 공간에 최근 기록부터 거꾸로 넣고, 안 들어가는 기록에서 멈춘다.

### 자동 모델 선택

`core/router`의 규칙과 같다. 기준 사례는 `fixtures/router.tsv`이고, 참조 코어(`shell/reference-core/router.ts`)와 Rattle 코어가 같은 표로 검사한다.

- 순서대로 처음 맞는 규칙: 코딩 → 글쓰기 → 분석 → 일상(`chat`).
- 코딩: 백틱 세 개(`` ``` ``), 영어 단어(`function class def import error exception bug stacktrace "stack trace" compile regex sql`, ASCII 대소문자 무시, 앞뒤가 `[A-Za-z0-9_]`가 아니어야 함), 한국어 부분 문자열(코드 함수 에러 오류 버그 컴파일 디버그 프로그래밍).
- 글쓰기·분석은 한국어 부분 문자열만 본다.
- 고르기: 그 분류 태그가 있는 첫 모델, 없으면 `chat` 태그가 있는 첫 모델, 없으면 첫 모델.

### 지출 상한

`models.json`에 선택 항목 두 가지를 둔다.

- 모델별 `price: { "input": n, "output": n }`: 100만 토큰당 마이크로달러(정수, 0~10억). 없으면 무료로 본다. 단, `spend_limit`이 있으면 `ollama`가 아닌 모델에는 꼭 있어야 하고, 무료 모델은 0으로 적는다.
- 최상위 `spend_limit`: 이 `--data` 폴더가 쓸 수 있는 총액(마이크로달러). 없으면 상한이 없다. 두 코어는 로그가 따로지만, 시작할 때 상대 로그의 정산액과 정산되지 않은 예약액을 읽어 더한다. 상대 로그가 손상됐으면 시작하지 않는다.
- 값이 잘못되면 코어는 시작하지 않는다.

요청마다:

1. 컨텍스트를 정한 뒤 최대 비용을 계산한다: `quote(보낼 요청 본문 JSON의 UTF-8 바이트 수, 2048)` = ⌈(입력 × 입력 단가 + 출력 × 출력 단가) / 1,000,000⌉. 토큰은 보통 1바이트 이상이므로 토큰 추정(바이트 / 3)보다 안전한 값이다. 공급자가 안 보이는 토큰을 많이 더하면 넘을 수 있다.
2. `정산액 + 진행 중 예약액 + 비용 ≤ spend_limit`이면 예약하고 `http_request`를 보낸다. 아니면 그 모델은 `budget_exceeded`로 끝나고 요청은 나가지 않는다. 비용이 0인 요청은 정산액이 상한을 넘은 뒤에도 항상 보낸다.
3. 끝날 때 정산한다. 실패하면 많이 내는 쪽으로 정한다. 공급자가 200이 아닌 상태로 답했으면 0, `done`이고 `usage`가 있으면(입력·출력 중 하나라도 0보다 큼) 그것으로 계산한 실제 비용, 그 밖(사용량 없음, 취소, `http_fail`, 상한 초과, 스트림 오류)은 예약액 전부다. 사용량은 0 이상의 정수만 받는다. 실제 비용이 예약액을 넘을 수 있다(초과분도 정산액에 더한다).
4. 예약과 정산은 로그에 남는다. 코어가 멈춘 사이 정산되지 않은 예약은 다음 시작 때 예약액 전부로 정산한다.

### 로그

코어는 `--data` 폴더에 추가 전용 로그를 쓴다. Rattle 코어는 `log.bin`(`core/store` 프레임: 헤더 길이, 본문 길이, JSON 헤더, 본문, Adler-32), 참조 코어는 `reference-log.jsonl`을 쓴다.

- 끝이 잘린 기록(쓰다 멈춤, 끝의 0 채움 포함)은 시작할 때 `log-tails/`에 원본을 보존한 뒤 잘라 내고 계속한다. 보존하지 못하면 자르지 않고 시작을 거부한다. 체크섬이 틀린 마지막 기록도 같다.
- 끝이 아닌 곳의 손상은 시작을 거부하고 파일을 그대로 둔다. 손상 뒤에 새 기록을 이어 쓰지 않기 위해서다. `log.bin`의 길이 값이 손상돼 끝이 잘린 것처럼 보여도, 그 뒤에 온전한 기록이 있으면 손상으로 본다. `reference-log.jsonl`에는 체크섬이 없어서 JSON 문법을 깨지 않는 손상은 알아채지 못한다.
- 한 `--data` 폴더는 코어 하나만 쓴다. 두 코어가 같이 쓰면 상대의 진행 중 예약을 끊긴 요청으로 보고 정산한다. 셸이 시작할 때 폴더 잠금으로 막는다. Windows의 셸과 WSL 안의 셸은 서로의 잠금을 보지 못한다.

### 공급자 응답 해석

- 상태 200: 본문을 SSE로 해석한다. 줄 끝은 `\n` 또는 `\r\n`. `:`로 시작하는 줄은 주석. 빈 줄에서 이벤트를 내보낸다. `data: [DONE]`은 무시한다.
- 이벤트 JSON의 `choices[0].delta.content`를 `delta`로, `usage.prompt_tokens`/`completion_tokens`를 `done`의 `usage`로 쓴다. 사용량이 없으면 0이다.
- 이벤트에 `error`가 있으면 그 모델은 `provider_error`로 끝난다.
- 크기 상한(모두 UTF-8 바이트): SSE 줄은 `\n` 앞 64 KiB(`\r` 포함), 이벤트는 `data:` 값들을 `\n`으로 이은 1 MiB(첫 값 앞에는 `\n`이 없다), 답변 누적은 4 MiB. 넘기는 조각은 일부도 반영하지 않는다.
- 이벤트 데이터가 올바른 UTF-8이 아니거나, JSON이 아니거나, 짝 없는 서로게이트가 있으면 그 이벤트만 건너뛴다. 청크 경계에서 잘린 UTF-8 문자는 이벤트 단위로 합친 뒤 판단한다.
- 상태가 200이 아니면 본문 앞 64 KiB만 모아 두었다가 `http_end`에서 `provider_http_<상태>`로 끝낸다. `message`에 본문 앞 500자(Rattle 코어는 500바이트)를 싣는다.
- `http_fail`은 `provider_unreachable`이고, `message`는 `reason`이다.

### 오류 코드

| code | 뜻 | 범위 |
|---|---|---|
| `bad_json` | 줄이 JSON이 아님(잘못된 UTF-8 포함) | 줄 |
| `bad_message` | `t`가 없거나 필수 필드가 없음 | 줄 |
| `unknown_type` | 모르는 `t` | 줄 |
| `line_too_long` | 1 MiB 초과 | 줄 |
| `duplicate_id` | 진행 중인 `id`를 다시 씀 | 요청 |
| `not_found` | 없거나 삭제된 대화 | 요청 |
| `no_model` | 자동 모드에서 고를 모델이 없음 | 요청 |
| `unknown_model` | 없는 모델 ID (`model` 필드에 그 ID) | 모델 |
| `context_too_long` | 컨텍스트에 안 들어감 | 모델 |
| `budget_exceeded` | 지출 상한에 걸림 (요청을 보내지 않음) | 모델 |
| `cancelled` | 취소됨 | 모델 |
| `provider_http_<n>` | 공급자가 200이 아닌 상태를 돌려줌 | 모델 |
| `provider_error` | 스트림 안의 오류 이벤트 | 모델 |
| `provider_unreachable` | 셸이 요청을 보내지 못함 (`http_fail`) | 모델 |
| `response_too_large` | SSE 줄 64 KiB 초과, 이벤트 1 MiB 초과, 답변 4 MiB 초과 | 모델 |
| `message_too_large` | 코어가 보낼 메시지가 한 줄 한도를 넘음 (보내지 않고 이 오류로 대신함) | 요청 |

셸이 만드는 코드: `core_unavailable`, `core_timeout`, `core_restarted`.

### 흐름 예시 (단일 모델)

```
셸→코어 {"t":"chat","id":"u1","conv":null,"models":["auto"],"text":"파이썬 정렬 코드"}
코어→셸 {"t":"accepted","id":"u1","conv":"c1"}
코어→셸 {"t":"route","id":"u1","model":"m-coder","category":"coding"}
코어→셸 {"t":"http_request","req":"r1","endpoint":"openrouter","method":"POST","path":"/api/v1/chat/completions","headers":[["content-type","application/json"]],"body_b64":"..."}
셸→코어 {"t":"http_head","req":"r1","status":200,"headers":[["content-type","text/event-stream"]]}
셸→코어 {"t":"http_chunk","req":"r1","b64":"ZGF0YTog..."}
코어→셸 {"t":"delta","id":"u1","model":"m-coder","text":"다음은"}
...
셸→코어 {"t":"http_end","req":"r1"}
코어→셸 {"t":"done","id":"u1","model":"m-coder","usage":{"input_tokens":42,"output_tokens":310}}
```

비교 모드는 모델마다 `http_request`가 하나씩 나가고, `delta`가 `model` 필드로 구분돼 섞여 나온다.

## 5. 셸 (Claude 담당, `shell/src/`)

- Node.js(TypeScript), 의존성 최소. HTTP 서버와 요청은 Node 내장(`node:http`, `node:https`)을 쓴다. `fetch`는 5분 동안 바이트가 오지 않으면 끊어서 쓰지 않는다. 프레임워크 없음.
- 브라우저 API: `POST /api/chat`(SSE로 `accepted`/`route`/`delta`/`done`/`error` 전달), `GET /api/models`, `GET /api/conversations`, `GET/DELETE /api/conversations/:id`. 셸은 코어 메시지를 거의 그대로 전달한다.
- `127.0.0.1`에만 바인딩. `Host` 헤더가 `127.0.0.1:<포트>`나 `localhost:<포트>`가 아니면 421로 거절한다(DNS 리바인딩 방지). 다른 출처의 `Origin`이 붙은 POST/DELETE는 403, JSON이 아닌 POST는 415.
- 비밀값: `secrets/openrouter.key`(Git 제외)를 셸이 읽는다.
- 코어 프로세스가 죽으면 셸이 재시작하고, 진행 중이던 요청에는 오류를 보낸다. 재시작 횟수는 기록한다(코어 패닉 빈도 = 연구 지표).
- 셸은 Windows와 Linux 모두에서 돈다. Rattle 코어는 Linux 바이너리라 Windows에서는 `wsl.exe`로 띄운다(`npm run local:rattle`).
- 브라우저 연결이 끊기면 셸이 `cancel`을 보낸다.

## 6. 증명과의 관계

이 명세에서 새로 생기는 증명 대상:

- JSON Lines 줄 분리: 임의 바이트열을 어떻게 나눠 읽어도 같은 줄 목록이 나온다.
- base64 디코더: 패닉 없음, `decode(encode(x)) = x`.
- 요청 상태 기계: 모르는 `req`/`id`에 대한 메시지는 상태를 바꾸지 않는다. `done`은 요청마다 최대 한 번 나간다.

## 적합성 테스트

- `shell/tests/conformance.test.ts`가 이 명세를 실행 가능한 형태로 옮긴 것이다. 코어를 파이프로 직접 구동한다.
- Rattle 코어 검사: `CORE_CMD='["/path/to/core"]' node --test shell/tests/conformance.test.ts`. 드라이버가 `--data`, `--models`를 덧붙인다.
- 응답 녹화본은 `fixtures/sse/`에 있다. 같은 본문을 1, 2, 3, 5, 7, 64바이트 등으로 나눠 넣어도 결과가 같아야 한다.

## 7. 검토 기록

- v0.3 보완 (2026-12-29, 독립 검토 반영): 메시지 형식은 그대로다. 중간 손상 판정, 상대 코어의 지출 합산, 단가 없는 모델 거부, 비교 모드의 기록 선택, 오류 설명 전달, 응답 없는 코어의 재시작, 폴더 잠금을 정했다. `models`에 같은 ID가 두 번 있으면 두 코어 모두 `bad_message`다.
- v0.3 (2026-12-28, Claude): Phase 3. 자동 모델 선택 규칙과 공용 사례 표, 지출 상한(`price`, `spend_limit`, `budget_exceeded`, 예약·정산 규칙), 로그 형식과 손상 처리를 정했다. 메시지 형식은 바뀌지 않았다. 두 코어가 적합성 테스트 37개를 모두 통과한다.
- v0.2 보완 (2026-12-28, Codex 교차 검토 반영): 모든 상한을 UTF-8 바이트로 센다. SSE 이벤트 크기는 `data:` 값들 사이의 LF만 센다. 잘못된 UTF-8과 짝 없는 서로게이트는 입력 줄이면 `bad_json`, SSE 이벤트면 해석 불가 이벤트처럼 건너뛴다. `http_chunk` 검사 순서를 정했다. 참조 코어와 Rust 실험 코어가 적합성 테스트 32개를 모두 통과한다.

- v0.1 → v0.2 (Claude): `accepted` 메시지 추가(새 대화 ID 전달). `error`에 `model` 필드 추가와 범위 규칙. 취소 시 모델별 `cancelled`. `result` 형식, 대화 ID, 컨텍스트 계산, SSE 해석 규칙, 오류 코드 표, 실행 인자를 확정했다. 참조 코어와 적합성 테스트 23개를 추가했다. **Codex 검토 필요.**
- v0 → v0.1: Codex 검토([spikes.md](./spikes.md)의 "코어 프로토콜 v0 검토")를 반영했다. 반영한 항목은 4 KiB 읽기와 1 MiB 버림 상태, base64 청크 512 KiB 상한, 중첩 깊이 상한, `(id, model)`별 종료 처리, 재시작 시 요청을 다시 보내지 않는 규칙, 삭제의 한계, 셸의 허용 목록과 리디렉션 차단이다.
- Codex 의견: 증명이 가장 어려운 부분은 중첩 JSON, 청크 경계에서 잘린 UTF-8과 SSE 줄, 취소와 종료의 경합이다. 증명 순서는 길이 상한과 복구 → 임의 분할 불변성 → 종료 중복 방지로 간다.
