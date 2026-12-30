# Rattle로 무엇까지 보장할 수 있을까

**멀티 LLM 채팅 코어 사례 분석** · 2026년 12월 30일  
[앱 소스 `407903a`](https://github.com/bangkh/llm-by-using-rattle/tree/407903a0641b72d8c21951482f502c92ba5725ac) · [Rattle `3237c149`](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56)

이 프로젝트에서 Rattle의 가장 큰 가치는 요금 비교나 요청 검색처럼 답이 분명한 규칙을 빌드 때마다 검사할 수 있다는 점이다. 빠른 기능 개발과 일상용 로컬 채팅에는 현재의 TypeScript 경로를 유지하고, 연구에서는 데이터 보존과 정산에 직접 영향을 주는 규칙을 우선 증명하는 편이 좋다.

## 1. 구조를 잘 나눈 덕에 비교할 수 있었다

브라우저에서 보낸 메시지는 Node.js 셸을 거쳐 코어로 간다. 코어는 모델과 대화 문맥을 정하고 비용을 예약한 뒤, 어떤 HTTP 요청을 보낼지 셸에 알린다. 셸이 HTTPS와 API 키를 처리하고 공급자의 응답 조각을 넘기면 코어가 이를 해석해 화면에 표시할 글자와 사용량을 내보낸다. LLM의 추론과 답변 품질은 외부 모델에 달려 있다. [프로토콜 설계](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/core-protocol.md#L10-L37)

셸과 코어를 표준 입출력으로 연결해 동일한 응답을 여러 구현에 재생할 수 있다. 외부 API를 호출하지 않고도 정산 기록과 다음 요청의 허용 여부까지 비교할 수 있는 이유다. 기본 실행과 `npm test`는 TypeScript 코어를 쓴다. `npm run local:rattle`은 Windows 셸에서 WSL의 Rattle 실행 파일을 호출한다. 두 코어의 대화 로그는 분리되지만 같은 폴더의 지출은 합산한다. [실행 설정](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/README.md#L26-L51)

## 2. 계약의 내용에 따라 보장의 강도가 달라진다

Anthropic이 공개한 Rattle은 Rust와 문법이 비슷한 시스템 언어다. 함수의 호출자가 지켜야 할 조건을 `requires`, 함수가 반환할 때 만족해야 할 조건을 `ensures`에 쓴다. 컴파일러가 이를 증명할 문제로 바꾸고, 증명 보조기 AnTT가 자동 생성한 증명과 사람이 보완한 증명을 검사한다. `#[total]`은 종료까지 요구하는 함수에 붙인다. [Rattle 구조](https://github.com/anthropics/rattle/blob/3237c149/rattle/README.md#how-it-works) · [언어 가이드](https://github.com/anthropics/rattle/blob/3237c149/rattle/docs/GUIDE.md)

예를 들어 `budget::reserve`는 `used + cost ≤ limit`일 때 그리고 그때만 참을 반환해야 한다. 구현은 정수 범위를 넘을 수 있는 덧셈을 피하고, 먼저 사용액이 한도 이내인지 확인한 뒤 남은 금액과 이번 비용을 비교한다. 한도가 100이고 90을 사용했다면 10은 허용하고 11은 거절한다. 계약은 이 두 예를 포함해 허용되는 입력 범위 전체에서 성립해야 한다. [실제 계약과 구현](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/budget/src/lib.rt#L38-L55)

반면 `base64::encode`의 사후조건은 출력의 길이다. 결과 글자가 잘못됐어도 길이가 같으면 그 조건만으로는 구분할 수 없다. 같은 모듈의 `digit`에는 문자와 값의 대응까지 명시했다. 어느 함수에 어떤 규칙을 적었는지 살펴봐야 하는 이유다. [Base64 구현](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/base64/src/lib.rt#L5-L42)

### 9개 라이브러리의 소스 집계

각 `core/*/src/lib.rt`에서 `pub fn`으로 선언된 함수와 메서드를 세고 하나 이상의 `ensures`가 있는지 확인했다. 애플리케이션 진입점, 테스트와 초기 실험은 제외했다.

| 모듈 | 사후조건 있는 공개 함수 / 공개 함수 | 명시한 성질 | 추가로 확인할 성질 |
|---|---:|---|---|
| [budget](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/budget/src/lib.rt) | 4 / 4 | 토큰 추정식, 남는 문맥, 요금 계산, 예약 허용 조건 | 실제 사용량과의 일치, 취소·재시작을 거친 정산 |
| [session](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/session/src/lib.rt) | 3 / 8 | 요청 검색 성공·실패의 의미, 인덱스 범위, 목록 길이 | 요청 하나가 최대 한 번만 종료되는지 |
| [store](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/store/src/lib.rt) | 0 / 4 | 내부 읽기 함수에 범위 전제조건이 있음 | 인코딩 후 복원, 손상 뒤 정상 기록 보존 |
| [lines](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/lines/src/lib.rt) | 1 / 3 | 다음 줄 길이 상태와 상한 | 실제 처리 결과가 조각 경계에 무관한지 |
| [sse](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/sse/src/lib.rt) | 5 / 7 | 줄 종류, 값 시작 위치, 끝의 CR 처리, 버린 이벤트 수의 상한 | 실시간 `push_checked`의 출력·순서·오류 시점 |
| [base64](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/base64/src/lib.rt) | 3 / 3 | 문자의 값, 인코딩 크기, 디코딩 길이 상한 | 인코딩 후 디코딩하면 원본과 같은지 |
| [json](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/json/src/lib.rt) | 2 / 4 | 공개 파서와 직렬화의 크기 제한 | 파싱 결과의 의미, 왕복과 종료 |
| [provider](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/provider/src/lib.rt) | 1 / 4 | 남은 공간에 새 데이터가 들어가는지 | 사용량·오류·응답 본문의 해석 |
| [router](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/router/src/lib.rt) | 2 / 5 | ASCII 단어 문자와 소문자 변환 | 최종 분류·모델 선택이 정책과 일치하는지 |
| **합계** | **21 / 42** | | |

비공개 함수까지 포함하면 65개 중 35개에 사후조건이 있고 16개에 `#[total]`이 붙어 있다. **이 숫자로 프로그램의 몇 퍼센트가 정확한지 계산할 수 없다.** 명시적인 사후조건이 없는 함수도 증명 빌드에서 안전성 검사를 받는다. 프로젝트 작성자는 9개 모듈의 배열 범위, 정수 오버플로, 명시한 계약을 검증했다고 기록했다. [현재 증명 범위](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/design.md#L159-L176)

특히 `core/app`은 Rust 방언으로 작성했다. 모듈 호출 시 전제조건을 지키는지 검증하지만 일부 전제조건은 실행 중 `assert!`로 확인한다. 그 검사에서 멈출 가능성, 누적 지출, 메시지 순서, 파일 기록까지 한꺼번에 보장하지는 않는다. 제공자가 추가 토큰을 청구하면 사용액이 예상 예약액을 넘을 수 있다는 점도 명세에 적혀 있다. [호출 및 정산](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/app/src/main.rs#L271-L326) · [지출 규칙](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/core-protocol.md#L113-L126)

## 3. 공통 테스트 뒤에 남은 차이

가짜 모델 하나를 등록하고 요청 본문으로 ‘안녕’을 보냈다. 단가는 입력·출력 모두 토큰당 1마이크로달러, 총한도는 3,000마이크로달러로 설정했다. 각 사례는 새 임시 폴더에서 시작하고 같은 SSE 응답을 13바이트 단위로 전달했다. 첫 요청의 예약액과 정산액은 각 코어가 직접 쓴 로그에서 읽었다. 실제 API 호출이나 청구는 없었다.

| 사용량과 오류 필드 | TypeScript | Rattle 및 동일 소스로 빌드한 Rust |
|---|---|---|
| 입력 `12`, 출력 `7` | 정상 완료, 19 정산, 다음 요청 허용 | 정상 완료, 19 정산, 다음 요청 허용 |
| 입력 `12.0`, 출력 `7` | 정상 완료, 19 정산, 다음 요청 허용 | 정상 완료, 사용량 0·0 반환, 2,276 정산, 다음 요청 거절 |
| 입력 `12`, 출력 `7`, `"error": null` | 정상 완료, 19 정산, 다음 요청 허용 | `provider_error`, 2,276 정산, 다음 요청 거절 |

첫 요청에 예약한 2,276은 요청 본문 228바이트와 출력 예약 2,048토큰을 더한 수다. 19마이크로달러를 정산하면 두 번째 요청을 예약하고도 705마이크로달러가 남는다. 2,276마이크로달러 전액을 정산하면 잔액이 724마이크로달러여서 같은 요청을 거절한다.

### 숫자 표기에 따라 정산이 달라진 이유

Rattle 쪽 JSON 파서는 숫자의 원래 문자열을 보존한다. 공급자 응답 처리부는 그 문자열을 바로 `u64`로 읽는다. `12.0`을 정수로 읽지 못하면 사용량 두 값을 함께 갱신하지 않는다. TypeScript는 JSON을 숫자로 변환한 다음 안전한 정수인지 검사해 `12.0`을 12로 받아들인다. [숫자 파싱](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/json/src/lib.rt#L191-L208) · [사용량 추출](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/provider/src/lib.rt#L27-L33) · [TypeScript 구현](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/shell/reference-core/main.ts#L316-L336)

### 오류 필드를 다르게 해석한 이유

Rattle 구현은 `error`라는 필드가 있으면 오류로 처리한다. TypeScript는 그 필드의 값이 참으로 평가될 때 오류로 처리한다. 프로토콜 문구는 필드 존재를 기준으로 해석할 여지가 있다. 사용량의 경우 ‘0 이상의 정수’가 값의 조건인지 표기법까지 제한하는지 정할 필요가 있다. [공급자 이벤트 처리](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/provider/src/lib.rt#L58-L85) · [프로토콜](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/core-protocol.md#L121-L142)

두 사례는 합성 입력에서 확인한 호환성 차이다. 실제 공급자가 이런 값을 얼마나 보내는지는 측정하지 않았다. 두 네이티브 실행 파일이 동일하게 동작했고 코드에서도 분기 원인이 확인된다. 이미 추출된 수를 받는 `quote`와 `reserve` 계약으로는 그 앞에서 어떤 입력을 유효한 사용량으로 해석했는지 검사할 수 없다.

## 4. 어떤 버그를 잡았나

작성자가 의도적으로 바꾼 10건을 Rattle 빌드는 모두 거절했고 모듈 테스트는 9건, 프로토콜 테스트는 7건을 찾았다. 두 테스트가 놓친 한 건은 체크섬 계산에서 나머지 연산을 빼 정수 범위를 넘게 한 경우였다. 평범한 Rust 컴파일의 0건은 컴파일러의 거절 횟수다. Rust 테스트를 포함한 전체 개발 절차의 성적과 비교하면 안 된다. 계약과 안전 검사가 있는 지점에서 고른 사례이고 변형 스크립트가 공개되지 않아 이번 분석에서는 재실행하지 않았다. [실험표와 한계](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/comparison.md#L39-L77)

- **검색을 잘못한 경우**　처음에는 요청을 건너뛰어도 검색 계약이 없어 통과했다. 일치하는 항목을 찾았는지, 검색 실패 시 일치하는 항목이 정말 없는지를 명시하고 반복문에서 이미 확인한 구간의 성질을 증명한 뒤에는 세 가지 변형을 거절했다. [검색 코드](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/session/src/lib.rt#L53-L82) · [반복문 불변식](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/session/proofs/Invariants.antt) · [검증 이력](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/design.md#L255-L274)
- **로그를 복원한 경우**　손상된 길이 값을 기록 도중 잘린 꼬리로 오인해 뒤의 정상 기록까지 지울 수 있던 문제는 증명과 테스트를 통과했다. 코드 검토에서 찾아 수정했다. 현재는 뒤에 온전한 기록이 있는지 확인하고, 잘라 낼 때는 먼저 원본을 백업한다. 복구 정책 자체에 대한 증명은 남아 있다. [복구 코드](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/app/src/main.rs#L435-L462) · [저장 명세](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/store/specs/Lib.antt)

## 5. 직접 실행한 테스트와 속도 비교

WSL2의 Linux 파일 시스템에서 세 코어가 각각 **공통 테스트 63개를 통과**했다. [코어 적합성](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/shell/tests/conformance.test.ts)과 [셸 단위·종단 간 테스트](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/shell/tests/shell.test.ts)를 합친 수로, 셸 자체의 검사도 포함한다. 세 구현이 모든 입력에서 같음을 뜻하지는 않는다.

- Rattle은 이 PC에 이미 있던 `llm-core-rattle` 실행 파일을 사용했다. SHA-256은 `f971efabfef6f1767989c8e1a418838d36bd7cc9159cb1e57d18ca2d0ef36d4a`이다. 이번에 Rattle 컴파일러를 구축하거나 증명 빌드를 다시 실행하지 않았다. 이 파일과 분석 대상 커밋의 일치 여부도 독립적으로 확인되지 않았다. 검증 결과는 [작성자의 빌드 기록](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/design.md#L255-L274)에 근거한다.
- Rust는 체크아웃한 소스에서 [로컬 빌드 절차](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/check.sh#L25-L45)와 같은 방식으로 계약·전용 구문을 제거하고 직접 빌드했다. 비교용으로 `rustc -O`와 glibc 2.39를 사용했다. 컴파일러는 `1.99.0-nightly (d453bdd8f)`이다.
- 참조 코어와 드라이버는 Node.js 24.13.0으로 돌렸다. Windows에서 먼저 실행한 TypeScript 테스트는 56개가 통과했고 7개가 코어 응답 제한 시간을 넘었다. 같은 제한 시간을 유지한 채 Windows에서 그 7개만 다시 실행하자 모두 통과했다. 첫 실패의 원인은 특정하지 못했다.

### 코어별 중앙값

저장소의 [측정 스크립트](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/shell/dev/compare.ts#L8-L62)를 사용했다. 준비 실행 한 번을 제외하고 같은 순서로 세 코어를 7회씩 실행했다. 짧은 대화는 매회 300건의 평균을 구했다. 긴 응답은 모의 SSE 이벤트 2만 개를 1,024바이트씩 전달했다. 아래 시간에는 드라이버와 파이프 통신이 들어가며, 메모리는 코어 자식 프로세스의 값이다.

| 항목 | Rattle | Rust · glibc | TypeScript · Node |
|---|---:|---:|---:|
| 시작 | 7.47 ms | 12.08 ms | 865.41 ms |
| 짧은 대화 1건 | 2.43 ms | 2.63 ms | 6.11 ms |
| 긴 응답 처리 | 638.52 ms | 681.16 ms | 2,964.97 ms |
| 긴 응답 최소~최대 | 553~691 ms | 606~794 ms | 2,166~5,230 ms |
| 로그가 있는 상태에서 재시작 | 25.00 ms | 25.38 ms | 816.18 ms |
| 대기 중 메모리 | 0.38 MiB | 2.00 MiB | 76.34 MiB |
| 최대 메모리 | 1.25 MiB | 2.88 MiB | 95.74 MiB |

**긴 응답에서 Rattle과 Rust의 측정 범위가 겹쳤다.** 이 환경에서는 Rattle도 Rust와 비슷한 처리 속도를 냈다. TypeScript에는 Node 실행 환경의 비용도 들어간다. 대기 메모리는 셸, 브라우저, WSL 가상 머신, 모델이 쓰는 양을 제외한 수치다.

저장소의 수정 전 측정은 같은 회차에서 Rattle 96ms, glibc Rust 95ms였다. 이번에는 세 구현 모두 절대 시간이 크게 늘었고 실행별 편차도 컸다. 시스템 부하를 통제하지 않아 버전 차이로 인한 성능 저하를 단정하기 어렵다. [이전 측정 조건](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/comparison.md#L13-L37)

실제 로컬 모델을 포함한 기존 8GB Windows 실험에서는 첫 글자까지 EXAONE이 Rattle 경로 22초, TypeScript 경로 7초였고 Gemma는 각각 77초, 22초였다. 각 조건을 한 번씩 측정했고 WSL 사용 여부도 달랐다. 이 수치로 언어 자체의 차이나 메모리 경합의 영향을 분리할 수 없다. 이번 실험에서는 실제 모델을 호출하지 않았다.

### 개발 부담

저장소는 네이티브 코어 본문 약 1,230줄에 계약·명세·증명 약 280줄, TypeScript 본문 약 420줄로 집계했다. TypeScript는 JSON과 Base64 내장 기능을 쓰기 때문에 전체 코드 차이를 증명 비용으로 계산할 수 없다. [규모 비교](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/comparison.md#L64-L77)

## 6. 실제 도입 판단과 다음 실험

**AI 코딩 도구를 쓸 때는 어떤 성질을 증명할지 사람이 먼저 검토하는 것이 중요하다.** AI가 구현과 증명을 작성해도, 둘이 같은 잘못된 가정을 공유하면 검증을 통과할 수 있다. 두 구현이 서로 다른 판단을 하는 짧은 입력을 모아 기대 동작을 먼저 정하고, 이후에 계약과 테스트로 고정하면 좋다. 이 저장소는 AI가 참여한 작업 이력을 제공한다. 사람의 검토 시간이나 에이전트가 독자적으로 증명한 비율은 공개 자료만으로 산정하기 어렵다. [작업 방식과 측정 계획](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/design.md#L178-L194)

| 순위 | 다음 작업 | 완료를 판단하는 기준 |
|---|---|---|
| 1 | 사용량·오류 해석 규칙을 명시하고 공통 테스트에 추가 | `12`, `12.0`, `error: null` 각각에서 세 코어의 종료 상태, 사용량, 정산액, 다음 요청 허용 여부가 일치한다. |
| 2 | 저장·복구 규칙의 계약 작성 | 유효한 레코드의 인코딩과 복원이 일치한다. 손상 뒤에 온전한 레코드가 남아 있으면 원본을 자르지 않는다. |
| 3 | 요청 종료와 정산을 한 상태 전이로 검증 | 취소·정상 완료·늦은 응답의 순서를 바꿔도 한 요청의 예약 해제와 정산이 중복되지 않는다. |
| 4 | 줄 분리와 실시간 SSE 처리의 명세를 실제 코드에 연결 | 같은 바이트를 어떻게 나눠도 출력 이벤트와 순서, 한도 초과 시점이 일치한다. 현재 줄 분리 정리는 추상 상태에 대해 작성돼 있다. [명세](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/lines/specs/Lib.antt#L17-L24) · [실제 처리](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/core/lines/src/lib.rt#L26-L43) |
| 5 | 검증 비용과 재현성 기록 | 커밋, 컴파일러 버전, 빌드 판정 로그, 실행 파일 해시, 결함 주입 스크립트, 증명 수정 시간을 함께 남긴다. |

### 언어와 도구의 제약

[공식 프로젝트](https://github.com/anthropics/rattle/blob/3237c149/README.md)는 연구용 공개판으로 현재 유지보수하지 않고 외부 기여도 받지 않는다고 밝히며 보안 감사를 거치지 않아 배포에 사용하지 말라고 명시한다. [빌드 문서](https://github.com/anthropics/rattle/blob/3237c149/rattle/README.md#limitations)는 x86-64 Linux와 AVX2를 요구하고, 일반 사용에 16GiB, 최초 컴파일러 구축에 32GiB를 안내한다. 이 사례에서는 8 vCPU 가상 머신에서 최초 구축에 3시간 3분이 걸렸다. 매번 코드를 고칠 때 드는 시간과 구별해야 한다. [프로젝트 실측 기록](https://github.com/bangkh/llm-by-using-rattle/blob/407903a0641b72d8c21951482f502c92ba5725ac/docs/design.md#L255-L259)

공식 설명에 따르면 외부 코드가 없는 프로그램에서 검증된 백엔드는 중간 표현(MIR)에 대한 증명을 실행 파일의 기계 모델까지 연결한다. 소스를 MIR로 옮기는 프런트엔드, AnTT와 기계 모델의 정확성 등은 신뢰한다. 스택이나 힙 고갈에 따른 중단, 응답시간, 디스크에 실제로 남은 내용은 별도 검토가 필요하다. [신뢰 가정과 한계](https://github.com/anthropics/rattle/blob/3237c149/rattle/docs/THREAT_MODEL.md)

### 재현 방법

저장소 루트에서 Node.js 24 이상으로 [비교 스크립트](../shell/dev/compare-usage.mjs)를 실행하면 3절의 입력을 재생한다. 각 실행 파일은 생략 가능하다. 인자를 모두 생략하면 TypeScript만 확인한다. 테스트 데이터는 임시 폴더에 만든다.

```sh
node shell/dev/compare-usage.mjs
node shell/dev/compare-usage.mjs /path/to/llm-core-rattle /path/to/llm-core
```

결과에서 `hold`와 `settled`는 각각 최초 예약액과 정산액이다. `next`가 `http_request`이면 두 번째 요청의 발송을 허용했다는 의미다. 이 실험은 전송 직전까지만 진행한다.
