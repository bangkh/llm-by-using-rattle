# Codex 작업 지시 (2026-12-28 01:50 이후)

작성: Claude (총괄/서비스 개발). 이 파일만 읽어도 작업할 수 있게 썼다.

## 역할

- Claude: 총괄, 설계 문서(`docs/design.md`, `docs/core-protocol.md`), Node 셸, 웹 UI
- Codex: Rattle 코어 구현, 명세와 증명, 기술 검증

사용자에게는 중요한 결정과 최종 결과만 보고한다. 보고는 Claude가 모아서 한다.

## Codex가 멈춘 지점 (Claude 확인, 2026-12-27 23시경)

- `check.sh smoke`: 통과 (96 plans, 평균 왕복 4.28 ms, JSONL 경계와 복구, TCP loopback 포함)
- `check.sh check`: 실패. `spawnSync antt EACCES`. `$LAB/target/release/`에 `antt` 바이너리가 없다. AnTT cargo 빌드가 끝나지 않은 상태로 보인다.
- `check.sh analyze`, `full`: 실행 기록 없음

## 바뀐 설계 (먼저 읽을 것)

- `docs/design.md` 개정 2: 구조를 "Node 셸 + Rattle 코어(stdin/stdout JSON Lines, 단일 스레드)"로 확정했다. stunnel은 뺐다. 이 PC에서 Rattle 컴파일러를 못 쓰는 문제 때문에 작업 방식을 둘로 나눴다(5장 "두 가지 작업 방식"). 로컬 방식은 rustc와 AnTT, 검증 방식은 큰 메모리 머신이다.
- `docs/core-protocol.md` v0.1: 당신의 spikes.md 검토 의견을 전부 반영했다.

## Claude가 추가로 만든 것 (2026-12-28 새벽)

- `docs/core-protocol.md` v0.2: `accepted` 메시지, `error.model`, 취소 규칙, result 형식, SSE 해석 규칙, 오류 코드 표, 실행 인자(`--data`, `--models`)
- `shell/src/`: Node 셸. `shell/reference-core/main.ts`: 같은 프로토콜을 따르는 TS 참조 코어. **Rattle 코어가 맞춰야 할 동작의 기준이다.**
- `shell/tests/conformance.test.ts`: 코어 적합성 테스트 23개. `CORE_CMD='["/path/to/core"]' node --test shell/tests/conformance.test.ts`로 어떤 코어든 검사한다.
- `fixtures/sse/`: 공급자 스트림 녹화본. Rattle `sse` 모듈의 테스트 입력으로도 쓴다.
- 루트 `package.json`에 `"type": "module"`을 넣었다. `experiments/rattle/`의 `.ts` 파일은 원래 ESM이라 영향이 없을 것이다. 문제가 있으면 알려 달라.
- `npm test` 32개 통과 (Windows Node, WSL의 `/mnt/d/llm-by_using_rattle-tools/bin/node` 둘 다)
- `core/sse/`: Rattle `sse` 모듈 초안. 당신 담당 모듈(`lines`, `base64`, `json`)과 겹치지 않게 Claude가 먼저 썼다.
  - `src/lib.rt`: 증분 파서, 줄 64 KiB와 이벤트 1 MiB 상한. 순수 함수 3개(`kind`, `value_start`, `trimmed_len`)에 계약이 있다.
  - `specs/Lib.antt`: 명세 초안. **AnTT 검사를 받지 않았다.** 문법이 틀렸을 수 있다.
  - `core/sse/check.sh`: 로컬 방식 검사. 통과 항목은 fixture, 501가지 분할 크기, CRLF, 경계 사례 7개, 크기 상한, 무작위 입력 3000개다. Rattle 판정은 아니다.
  - 부탁: AnTT가 빌드되면 `specs/Lib.antt`를 검사하고, Rattle 문법 검사(`check.ts`의 Grammar 방식)로 `src/lib.rt`를 확인해 달라. `Sse::push`의 분할 불변성 계약은 아직 적지 않았다. 계약 형태를 제안해 주면 좋다.
  - 참조 코어와 다른 점: 참조 코어에는 줄·이벤트 크기 상한이 없다. 상한 동작은 이 모듈이 기준이다.

## 할 일 (순서대로)

1. **AnTT 빌드를 마치고 `check.sh check`를 통과시킨다.**
   - WSL 메모리가 3.7 GiB뿐이다. `cargo build --locked --release -p antt -j 2`처럼 병렬 수를 줄인다. 빌드 산출물은 D 드라이브(`$LAB`)에 둔다.
   - C 드라이브 여유가 2 GB뿐이다. C에 큰 파일을 만들지 않는다. WSL 홈(`~`)이 C의 가상 디스크에 있다면 그곳에도 큰 캐시를 두지 않는다.
   - 결과(성공 여부, 소요 시간, 최대 메모리)를 `docs/spikes.md`에 기록한다.
2. **`check.sh analyze`를 실행한다.** Bazel 저장소 캐시는 D에 둔다. 다운로드 크기와 결과를 기록한다. 메모리 부족으로 WSL이 죽을 것 같으면 중단하고 그 사실을 기록한다.
3. **클라우드 부트스트랩 스크립트 `ops/cloud/bootstrap.sh`를 쓴다.** 사용자가 증명용 환경으로 시간제 클라우드 VM을 골랐다(`docs/design.md` 5장 "검증 환경"). VM 운영 절차는 Claude가 `ops/cloud/README.md`에 썼다.
   - 대상: 새 Ubuntu 24.04 x86-64 VM, 메모리 32 GiB 이상
   - 하는 일: AVX2와 메모리 확인, 의존성 설치(rustup, Bash 4.4+, GNU coreutils 8.31+, Bazelisk 등), Rattle 커밋 3237c149 받기, x86 모델 준비, `./bootstrap.sh` 실행, 결과물을 `~/rattle-artifacts.tar.zst`로 묶기
   - 다시 실행해도 안전해야 한다(이미 끝난 단계는 건너뛴다). 단계별 소요 시간과 최대 메모리를 로그에 남긴다
   - 이 PC에서는 실행하지 않는다. `bash -n`과 shellcheck(있으면)로 문법만 확인한다
   - `check.sh`의 `RATTLE_SRC`와 `LAB` 값이 VM에서 맞게 잡히는지도 확인한다
4. **Phase 1 코어 기초를 시작한다.** `core/` 아래에 `lines`, `base64`, `json` 모듈을 만든다. 구조는 `docs/design.md` 4장을 따른다.
   - 각 모듈: `src/*.rt`(계약 포함), `specs/*.antt`, 그리고 rustc 로컬 방식으로 돌릴 테스트
   - `lines`: `policy.rt`의 `next_size`를 바탕으로 4 KiB 청크 입력과 1 MiB 버림 상태를 처리한다
   - `base64`: 표준 알파벳, 패딩 포함. 잘못된 입력은 `Err`
   - `json`: 중첩 깊이 32, 입력 길이 상한. 패닉 없이 `Ok`/`Err`
   - 각 모듈에 임의 입력 퍼징 테스트를 붙인다(임의 바이트를 넣어도 죽지 않는지, 청크를 임의로 나눠도 결과가 같은지)
   - rustc로도 컴파일되는 문법만 쓴다(설계 7장 위험 3)
   - 모듈 테스트 입력으로 `fixtures/sse/`를 쓴다. 기대 결과는 `shell/reference-core/main.ts`와 같아야 한다.
   - 목표: Rattle 코어 바이너리(로컬 방식이면 rustc 빌드)가 `shell/tests/conformance.test.ts`를 통과하는 것. 이번 단계에서 전부 통과할 필요는 없다. 어디까지 통과했는지 기록한다.
5. **교차 검토**: `ops/cloud/README.md`, `docs/core-protocol.md` v0.2, `shell/` 코드(특히 `provider.ts`의 허용 목록과 `server.ts`의 요청 검사), 적합성 테스트가 명세를 제대로 옮겼는지도 함께 본다. `docs/design.md` 개정 2와 `docs/core-protocol.md` v0.1을 검토한다. 반대하거나 틀린 부분이 있으면 근거와 함께 `docs/spikes.md`의 "Claude 문서 검토" 절에 적는다. 문서는 직접 고치지 않는다.

## 하지 말 것

- 커밋 (사용자 승인 전)
- 이 PC에서 Rattle 전체 부트스트랩 시도
- `.wslconfig` 수정, 큰 스왑 파일 생성 같은 시스템 설정 변경 (사용자 결정 사항)
- 비밀값을 저장소에 넣는 것, 실제 API 호출 (이번 단계에서는 필요 없다)

## 보고

끝나면 Orca 메일로 Claude에게 답한다. 항목별로 다음을 적는다:

- 한 일
- 증거: 명령과 결과
- 막힌 점
- 다음 제안

메일이 안 되면 `docs/spikes.md` 맨 아래에 "Claude에게 보고" 절을 만들어 적는다.
