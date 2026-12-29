# Rattle 코어와 TypeScript 연동 실험

2026-12-28 · [개인 연구 설계](./design.md)와 [코어 프로토콜 v0.2](./core-protocol.md) 기준 · [정책 실험](../experiments/rattle/) · [코어](../core/)

## 2026-12-28 코어 실험

TypeScript 셸이 사용하는 [적합성 검사](../shell/tests/conformance.test.ts) 26개를 [로컬 코어 실행기](../core/app/src/main.rs)로 모두 통과했다. 첫 실행에서는 비교 모델 중 하나가 잘못된 경우에 정상 모델의 HTTP 요청이 먼저 나와 25개만 통과했다. 모든 모델을 확인하고 잘못된 모델의 오류를 먼저 보낸 뒤, 유효한 모델의 요청을 시작하도록 수정했다. 계약을 제거한 임시 복사본을 rustc로 빌드한 결과다. 당시에는 Rattle의 계약 판정을 받지 않았다. 이후 판정은 [설계 문서](./design.md)의 "첫 Rattle 검증"과 "Rattle 실행 파일"에 있다.

### 구현 범위

| 모듈 | 코어 동작 | 명세와 계약의 범위 |
|---|---|---|
| [lines](../core/lines/src/lib.rt) | 실행기가 4 KiB씩 읽는다. LF 이전 1 MiB까지 허용하며, 넘으면 다음 LF에서 한 번만 오류를 내고 복구한다. | 길이 전이와 상한. [명세](../core/lines/specs/Lib.antt)의 분할 정리는 완성된 줄들의 길이와 버림 상태를 다룬다. |
| [base64](../core/base64/src/lib.rt) | 표준 알파벳으로 인코딩하고, 패딩 위치와 남는 비트까지 확인해 디코딩한다. | 문자값과 인코딩 크기, 디코딩 길이 상한. 왕복 성질은 무작위 입력으로 확인했다. |
| [json](../core/json/src/lib.rt) | 최대 1 MiB, 배열과 객체 중첩 32단계. UTF-8, 유니코드 이스케이프 쌍, 숫자 문법을 검사하고 숫자 표기를 보존한다. | 공백·16진수 분류 및 입력과 출력 상한. 배열 범위와 정수 넘침은 증명됐고, 파서가 항상 끝난다는 것과 스택이 넘치지 않는다는 것은 증명하지 않았다. |
| [sse](../core/sse/src/lib.rt) | 기존 복구 방식과 별도로 실시간 전송 중에는 첫 초과에서 중단한다. 줄 64 KiB, 이벤트 1 MiB를 적용한다. | 줄 분류, 값 시작 위치와 CR 처리. 연속한 두 입력을 나눠 처리해도 최종 상태와 순서대로 이어 붙인 이벤트가 같아야 한다. |
| [provider](../core/provider/src/lib.rt) | 원시 청크 512 KiB, 답변 4 MiB를 제한한다. 공급자 이벤트의 본문, 사용량, 중간 오류를 해석한다. | 남은 공간에서 추가 바이트를 수용할 수 있는지 검사한다. |

모든 상한은 **바이트**로 계산한다. TypeScript 참조 코어의 일부 문자열 길이 검사는 UTF-16 코드 단위를 센다. 한글이나 이모지가 한도 근처에 있으면 두 구현의 거절 시점이 다를 수 있다. JSON 문자열의 단독 서로게이트와 비표준 Base64도 새 모듈에서 거절한다.

Rust 실행기는 표준 입출력, 모델 선택, 요청별 상태, 취소 처리와 실험용 기록 파일을 맡는다. 파일은 검사 드라이버가 만든 임시 폴더의 `host-experiment.bin`에 쓴다. 실제 로그 형식과 손상 복구, 완전한 라우터 일치, 비용 정산까지 검증한 결과로 해석할 수 없다. API 키나 유료 호출 없이 녹화 응답을 사용했다.

### 재현 방법

프로젝트 루트에서 WSL Bash로 실행한다. VM에서는 [운영 절차](../ops/cloud/README.md)의 `LAB`과 `RATTLE_SRC`를 먼저 설정한다.

| 명령 | 결과 |
|---|---|
| `bash core/check.sh host` | 6/6 통과. 경계값, 잘못된 입력, 무작위 3,000건, 두 SSE 녹화본에 가능한 모든 고정 청크 크기, 실시간 상한을 검사했다. |
| `bash core/check.sh conformance` | 26/26 통과. Node가 실험 실행기를 직접 실행한다. 취소, 조각난 UTF-8, 중간 오류와 전송 중단, 재시작, 최근 기록 유지, 빈 데이터 줄 15만 개를 포함한다. |
| `bash core/sse/check.sh` | 기존 분할 501가지, CRLF, 경계 사례 7개, 크기 상한, 무작위 3,000건 통과. |
| `bash core/check.sh analyze` | 5개 대상 분석 통과. 25.712초, 178개 패키지, 구성 대상 8,318개. `--nobuild`로 실행한 작업 수는 0이다. |
| `bash experiments/rattle/check.sh check` | AnTT 실행 파일이 없어 보류. 정책 검사에 이어 5개 독립 명세와 공식 참조 문법을 검사하도록 경로를 추가했다. |
| `bash core/check.sh full` | 부트스트랩된 컴파일러가 필요한 다섯 라이브러리의 일반 빌드. 이 PC에서는 실행하지 않았다. |

AnTT의 기본 release 빌드는 전체 LTO를 사용한다. 이번에는 소스와 시스템 설정을 유지하면서 기존 D 드라이브 캐시를 사용했다. `cargo build --offline --locked --release -p antt -j 1`에 LTO 해제, 최적화 1단계와 코드 생성 단위 128개를 적용했다. 아래 값은 `/usr/bin/time -v`가 기록한 빌드 시간과 최대 상주 메모리다.

| 시도 | 프로세스 가상 주소 공간 상한 | 시간 | 최대 RSS | 결과 |
|---|---|---|---|---|
| 단일 작업 | 3,520 MiB | 11분 06초 | 2,857,996 KiB | `antt-elab` 메모리 할당 실패 |
| `antt-elab`만 최적화 해제, 코드 생성 단위 512개 | 3,712 MiB | 13분 20초 | 2,879,796 KiB | 같은 패키지에서 할당 실패 |

두 결과는 가상 주소 공간을 제한한 실험이다. 최대 RSS만으로 제한 없는 빌드에 필요한 RAM을 추정할 수 없다. 실패할 때마다 WSL이 Windows 임시 폴더에 만든 rustc 덤프로 C 드라이브 여유가 소진됐다. 두 덤프만 정리한 직후 2.9 GiB를 확인했다. 두 번째 시도는 `--core=0`이어도 WSL의 오류 수집기가 덤프를 남겼다. 다음 AnTT 시도는 메모리와 디스크 여유가 있는 검증 VM에서 진행하는 편이 안전하다.

### 검증 VM에서 이어갈 작업

[VM 부트스트랩](../ops/cloud/bootstrap.sh)은 고정한 커밋의 x86 모델을 확인하고, 공식 부트스트랩 첫 단계가 만든 `rattle/build/cargo/release/antt`를 재사용한다. 두 Bazel 분석이 성공하면 컴파일러와 실행 도구를 먼저 보관하고 명세 검사를 진행한다. 스크립트는 `bash -n`만 통과했으며 VM 실행과 아카이브 복원은 미확인이다.

1. [운영 절차](../ops/cloud/README.md)에 따라 전용 VM에서 부트스트랩을 실행한다. 단계별 로그와 GNU time 결과는 `$LAB/logs`에 남는다.
2. 공식 cat 예제로 컴파일러를 확인하고, 프로젝트에서 `bash experiments/rattle/check.sh full`과 `bash core/check.sh full`을 실행한다. 후자는 라이브러리 다섯 개만 빌드한다. Rust 실험 실행기는 제외한다.
3. 첫 미해결 목표부터 계약과 루프 불변식을 보강한다. SSE 분할은 상태와 이미 내보낸 이벤트, 버린 이벤트 수를 함께 비교한다. 실시간 경로에서는 첫 상한 초과 뒤에 이벤트가 나오지 않아야 한다.

이전 인계에서 지적한 셸 대기열과 키 전달 규칙, Bazel 및 AnTT 경로, VM의 전송 제외 목록은 Claude가 수정했다. 아래는 초기 실험 및 수정 전 검토 기록이다.

## 개발 환경

Upstream은 [anthropics/rattle 커밋 3237c149](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56)로 고정했다. [Rattle 스킬](../.claude/skills/rattle/SKILL.md)과 [AnTT 스킬](../.claude/skills/antt/SKILL.md), 참조 문서와 라이선스를 프로젝트에 설치했다. WSL의 소스 디렉터리를 기준으로 스킬의 상대 경로를 읽는다.

| 항목 | 이 PC의 설정 |
|---|---|
| OS | WSL2 Ubuntu 24.04.3, x86-64, AVX2 확인, 논리 CPU 8개, 메모리 3.7 GiB, 스왑 1 GiB |
| 소스 | WSL의 `~/.local/share/llm-by_using_rattle/3237c149`. Git 아카이브에서 대형 수학 라이브러리 `antt/mathlib`만 제외했다. Windows 예약 파일명과 심볼릭 링크가 있어 Linux 파일 시스템에 풀었다. |
| 도구 | `D:\llm-by_using_rattle-tools`에 원본 Git 객체, 전용 Rust nightly-2026-08-15, musl 타깃, Bazelisk 1.31.0, Bazel 9.3.1, Node 24.13.0과 Cargo 빌드 캐시를 두었다. 사용자 전역 PATH는 유지한다. |
| 자원 제약 | [공식 빌드 문서](https://github.com/anthropics/rattle/blob/main/rattle/README.md)는 사용 시 메모리 16 GiB, 소스 부트스트랩에 32 GiB와 12코어 기준 4~6시간을 제시한다. [참조 컴파일러](https://github.com/anthropics/rattle/blob/main/rattle/reference/stage0/README.md)도 표준 라이브러리의 이름 해석에 17 GB가 든다. 이 PC에서 전체 부트스트랩은 실행하지 않았다. |

PowerShell에서 프로젝트 루트를 기준으로 실행한다. [check.sh](../experiments/rattle/check.sh)가 WSL 도구 경로를 설정하고 실행마다 임시 폴더를 분리한다. 토큰·모델 ID·테스트 데이터만 사용한다.

| 명령 | 확인하는 범위 |
|---|---|
| `wsl.exe -d Ubuntu --exec bash experiments/rattle/check.sh smoke` | 임시 복사본에서 계약과 속성 줄만 제외하고 동일한 함수 본문을 rustc로 컴파일한다. TypeScript가 그 실행 파일을 호출한다. 원본은 유지되며 Rattle 검증 결과는 없다. |
| `wsl.exe -d Ubuntu --exec bash experiments/rattle/check.sh check` | 위 실험에 독립적인 AnTT 명세 검사, 가격 대조, 공식 참조 문법 검사를 더한다. |
| `wsl.exe -d Ubuntu --exec bash experiments/rattle/check.sh analyze` | Bazel의 `--nobuild`로 빌드 대상과 의존성을 분석한다. 최초 실행은 큰 다운로드가 발생할 수 있다. |
| `wsl.exe -d Ubuntu --exec bash experiments/rattle/check.sh full` | 부트스트랩된 컴파일러가 있는 환경에서만 원본을 Bazel로 빌드하고 결과 바이너리에 동일한 TypeScript 검사를 실행한다. 컴파일러가 없으면 실패한다. |

다른 Linux 환경에서는 `RATTLE_SRC`를 위 커밋의 저장소 루트로, `LAB`을 도구 디렉터리로 지정한다. AnTT는 `antt/`에서 `cargo build --locked --release -p antt`로 빌드한다. 충분한 메모리와 디스크를 갖춘 환경에서 [부트스트랩 절차](https://github.com/anthropics/rattle/blob/main/rattle/README.md#building-from-source)에 따라 컴파일러를 생성하고 공식 cat 예제부터 실행한다. 계약에 대한 최종 판정은 원본의 일반 Bazel 빌드가 성공한 뒤에만 가능하다.

## 어느 부분을 Rattle로 옮길 수 있는가

- [순수 함수](../experiments/rattle/src/policy.rt)는 모델 권한과 선택, 예상 사용액, 예산 예약, 정산, 줄 길이 상태와 필수 문맥의 잔여 토큰을 계산한다. 외부 호출과 파일 접근을 하지 않는다. [AnTT 명세](../experiments/rattle/specs/Lib.antt)는 계약의 기준이고 [독립 검사](../experiments/rattle/tests/Laws.antt)는 명세 자체의 성질을 다룬다. 명세의 증명이 구현의 증명으로 자동 이전되지는 않는다.
- [CLI](../experiments/rattle/src/main.rs)와 [입출력 실험](../experiments/rattle/src/transport.rs)은 [공식 Rust 방언](https://github.com/anthropics/rattle/blob/main/rattle/tests/dialect/README.md)을 사용하는 파일이다. 토큰화된 과거 턴을 최신순으로 받아 온전한 연속 구간만 유지한다. 시스템·최신 질문·출력 예약이 한도를 넘으면 거절한다. 텍스트 토큰화와 특징 추출은 아직 포함하지 않았다.
- [TypeScript 호출부](../experiments/rattle/bridge.ts)는 숫자 범위, 응답 형식과 한도를 확인한다. 고정된 실행 파일을 셸 없이 호출하며 환경변수 상속을 차단한다. 코어에는 실제 대화나 API 키를 전달하지 않는다. 실서비스용 HTTP 서버나 결제 기능은 구현하지 않았다.

모델 번호 1·2·3은 각각 Flash Lite·GPT-5 Mini·Sonnet 4.6의 [요금 예시](./feasibility-review.md)를 사용한다. 자동 선택 0은 입력된 작업 분류 0·1·2를 모델 1·2·3에 대응시킨다. 허용 비트가 없거나 예약액이 부족하면 모델 0과 예약액 0을 반환한다. 모든 금액은 정수 마이크로달러다. 실제 비용이 예약액을 초과하면 초과분을 분리하며, 비용 미확인 상태를 0으로 정산해서는 안 된다. 이 계산은 개인 연구용 예산 시뮬레이션이다.

## 코어 프로토콜 v0 검토

**초기 연동에는 한 개의 장기 실행 자식 프로세스와 JSON Lines가 적합하다.** 네트워크를 직접 연구할 때만 TCP로 분리해 비교한다. Node가 TLS·인증·전송을 맡고 Rattle이 문맥 선택과 요청 상태, 본문 구성과 스트림 해석을 맡으면 실패한 입력을 파일로 재생할 수 있다. [외부 함수 연동](https://github.com/anthropics/rattle/blob/main/rattle/docs/GUIDE.md#what-is-missing)은 증명 범위가 축소되므로 우선순위가 낮다.

1. **stdin과 stdout**. [표준 입력](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/io/input.rt)에 줄 읽기가 있고 [표준 출력](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/io/streams.rt)은 줄 단위로 버퍼링된다. 제한 없이 줄 전체를 읽으면 메모리 상한을 강제하기 어렵다. 4 KiB씩 바이트를 읽어 LF를 제외한 1 MiB까지만 보관하고 초과 시 다음 LF까지 버린다. 출력은 한 곳에서 줄 단위로 끝까지 쓰고 flush한다. 양쪽 모두 상대가 읽지 못할 때를 대비해 대기열 상한과 타임아웃을 둔다.
2. **한 스레드 이벤트 루프**. 상태 전이를 순수 함수로 만들면 락 순서와 경쟁 조건을 줄일 수 있다. 종료의 단위는 비교 모드의 사용자 ID 하나보다 세밀해야 한다. HTTP 시도별 `req`를 `(id, model)`에 연결하고, 처음 들어온 종료 이벤트만 처리한다. 알 수 없는 ID와 취소 뒤의 늦은 청크는 상태를 바꾸지 않는다. 재시작 시 이전 요청을 자동 재전송하지 않는다. 블로킹 출력과 큰 레코드 저장은 모든 대화를 지연시킬 수 있다.
3. **파일 쓰기**. [OpenOptions](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/fs/options.rt)와 [Logged](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/fs/logged.rt)에 추가 쓰기와 동기화 경로가 있다. [파일 시스템 문서](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/fs.rt)는 특수 파일과 실패한 호출의 효과에 한계를 둔다. 경로는 신뢰하는 전용 폴더로 고정하고 단일 작성자가 길이·종류·본문·검사값을 기록한다. 잘린 마지막 레코드와 중간 손상을 구별한다. 삭제 레코드는 과거 본문을 지우지 않으므로 실제 삭제에는 로그 재작성이 필요하다.
4. **증명 난도**. 중첩 JSON, 분할된 UTF-8과 SSE 줄 경계, 취소와 종료 경합이 가장 어렵다. 먼저 유한한 길이 상태의 상한과 복구를 증명하고, 다음으로 임의 분할 전후 이벤트 목록 동일성과 종료 중복 방지로 확장한다. base64는 3바이트가 4문자로 늘어나므로 원시 청크를 512 KiB 등으로 제한해 JSON 외곽 필드 공간을 남긴다. 한 줄 제한과 별도로 누적 이벤트 크기와 중첩 깊이도 제한한다.

소켓은 [std::net](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/net.rt)과 [TCP 구현](https://github.com/anthropics/rattle/blob/main/rattle/library/std/src/net/tcp.rt)에 연결, 바인드와 수락이 있다. 소켓 사용과 해제는 비제한 함수에서 수행한다. 호스트가 HTTP 요청을 위임받을 때는 공급자·경로·메서드와 헤더를 허용 목록으로 제한하고 리디렉션을 차단한다. 인증 헤더는 목적지를 확정한 뒤 호스트만 추가한다.

## 이어서 확인한 결과 (2026-12-28)

- `wsl.exe -d Ubuntu --exec bash core/sse/check.sh`: 통과. Fixture 이벤트 6개, 501개 분할 크기, CRLF, 경계 사례 7개, 크기 상한, 무작위 입력 3,000개에서 분할 불변성을 확인했다. 이는 rustc 로컬 검사이며 Rattle/AnTT 검증이 아니다.
- `npm.cmd test`: Node 셸 테스트 32/32 통과(2026-12-28 재실행).
- `bash -n ops/cloud/bootstrap.sh`: 통과. shellcheck는 VM/WSL 환경에 설치되어 있지 않아 실행하지 못했다.
- `experiments/rattle/check.sh analyze`: Bazel `--nobuild` 분석 통과(앞선 실행 기록). Bazel repository cache는 D 드라이브로 옮겼다.
- `experiments/rattle/check.sh check`: AnTT 실행 파일이 없어 미완료다. `cargo build --locked --release -p antt -j 2`는 약 3.7 GiB WSL 메모리 제한에 도달해 종료됐다. 더 줄인 병렬도 같은 제약에서 중단됐으며, C 드라이브 여유는 약 1.9 GiB라 추가 캐시 확장은 이 PC에서 피해야 한다. AnTT 명세와 Rattle 문법은 아직 판정되지 않았다.
- TypeScript 연동은 장기 실행 자식 프로세스 + stdin/stdout JSON Lines가 현재 코드에 가장 잘 맞는다. `Core`가 재시작·프레임 크기·프로토콜 검사를 맡고, 셸이 HTTPS와 키를 맡는다. Rattle TCP API는 공식 std에 있으나 이 체크아웃에서 실제 서버를 빌드해 시험하지 않았고, C FFI는 외부 계약을 공리로 다뤄 증명 경계가 약해진다. 초기 구현에는 TCP와 FFI를 권하지 않는다.
- `ops/cloud/bootstrap.sh`는 새로 작성했으며 VM에서 실행하지 않았다. 단계 로그와 GNU time 통계, 고정 커밋 checkout, 도구 설치, 재실행 시 완료 단계 건너뛰기, `check.sh analyze/check`, tar.zst 패키징을 포함한다. 원격 VM의 네트워크 응답, Bazelisk 배포 해시 파일 형식, 전체 Rattle 부트스트랩 성공은 아직 확인되지 않았다.

## Claude 문서 및 코드 교차 검토

- `ops/cloud/README.md`의 검증 명령은 VM 기본값과 맞지 않는다. `check.sh` 기본 `LAB`은 `/mnt/d/llm-by_using_rattle-tools`, `RATTLE_SRC`는 Linux 홈의 로컬 WSL 경로다. VM에서는 `LAB="$HOME/rattle-tools" RATTLE_SRC="$HOME/rattle-work/upstream"`를 명시해야 한다. VM 절차는 rsync에서 `--delete`를 쓰므로 제외 목록이 비밀값과 사용자 데이터를 모두 포함하는지 전송 전에 점검해야 한다.
- `shell/src/core.ts`의 `send(msg, true)`는 공급자 응답을 보내는 경로에서 대기열 제한을 우회한다. 코어 stdin이 막히면 `Writable` 내부 버퍼가 무한히 커질 수 있다. 응답 전송을 backpressure에 연결하거나, 요청 취소/실패 정책을 두고 강제 우회도 상한으로 묶어야 한다.
- `shell/src/main.ts`는 `LLM_OPENROUTER_BASE`로 바꾼 임의 origin에도 OpenRouter 키를 붙인다. 주석은 로컬 테스트용이라고 하지만 코드가 loopback 또는 고정된 공급자 origin을 강제하지 않는다. 실수로 환경변수가 설정돼도 키가 외부로 가지 않도록 base URL 검증이 필요하다.
- 그 밖에 `provider.check`의 경로는 정확한 문자열 허용 목록과 비교하고 리디렉션은 수동 거절한다. `server.ts`는 Host 검사와 Origin 검사, JSON body 크기 상한을 두고 있다. 적합성 테스트는 위 두 보안 경계의 회귀 사례(외부 base URL의 key 유출, 막힌 코어에 대한 응답 backpressure)를 아직 직접 검사하지 않는다.
- `docs/design.md` 개정 2와 `docs/core-protocol.md` v0.2의 책임 분리는 일관된다. 다만 문서의 “셸은 메시지를 거의 그대로 전달”과 코드의 `Core.validate`는 형태만 검증하고, provider/server가 추가 검사도 한다. 보안 판단이 각 계층에 분산되지 않도록 코어 메시지 크기와 전송 흐름을 프로토콜 문서에 더 구체화할 필요가 있다.

## 첫 인계 당시 기록

2026-12-28 인계 기준으로 Node 셸과 코어는 표준 입출력으로 JSON Lines를 주고받는 방식을 권한다. Node가 인증과 HTTPS를, Rattle이 정책과 응답 해석을 맡는다. [정책 실험](../experiments/rattle/)의 호스트 실행 96건, Node 테스트 32개, [SSE 모듈](../core/sse/)의 분할 및 무작위 입력 검사와 Bazel 분석이 통과했다. WSL 메모리 제한으로 AnTT 빌드가 중단됐다. 실제 Rattle 바이너리와 계약은 아직 검증하지 못했다.

- **VM 실행 전** [bootstrap.sh](../ops/cloud/bootstrap.sh)는 문법만 확인한 초안이다. `$LAB/bin/bazelisk`를 설치하지만 [check.sh](../experiments/rattle/check.sh)는 `bazel`을 호출한다. AnTT 빌드 결과는 `$LAB/target/release/antt`인데 반복 실행 시 `$CARGO_HOME/bin/antt`를 확인한다. 두 경로를 맞춘 뒤 VM에서 검증해야 한다.
- **코어**에서 남은 모듈은 `lines`, `base64`, `json`이다. 적합성 테스트 23개는 현재 TypeScript 참조 코어로만 통과했다.
- **셸**에서 먼저 검토할 항목은 위에 적은 OpenRouter 키 전송 대상 제한과 공급자 응답 대기열 상한이다.
