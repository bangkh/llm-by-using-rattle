# 비교 실험 재현 (Linux / WSL2)

기존 [비교 결과](../../docs/comparison.md)는 2026-12-29에 기록된 수치다. 아래는 최신 소스에서 독립적으로 새로 측정하는 절차다. 당시의 Rust 빌드·버그 삽입 스크립트 원본은 남아 있지 않아, 버그 실험은 표의 설명에 맞춰 재구성했다. 결과가 동일할 것이라고 가정하지 않는다.

## 준비

- Node.js 24+, Bash, Python 3.9+, Rust 2024 edition 지원 버전.
- Linux x86-64. WSL에서는 코어 바이너리, 저장소 및 임시 데이터를 같은 Linux 파일 시스템에 둔다. /mnt/c, /mnt/d의 I/O와 혼합하면 비교가 왜곡된다.
- Rattle 열을 재현하려면 [검증 VM/컴파일러 준비](../../ops/cloud/README.md)와 `bash core/check.sh full`을 통해 최신 체크아웃의 증명 바이너리를 먼저 만든다. Rust 빌드만으로 대체해서는 안 된다.
- 모든 실험은 기록된 가짜 SSE 응답을 사용하며 실제 LLM 호출, API 키, 과금이 없다. 사용자 대화 데이터를 사용하지 않는다.

## 1. 성능 비교

저장소 루트에서 실행한다.

```bash
# 빌드 전 필요한 타깃을 설치한다 (rustup 사용 시).
rustup target add x86_64-unknown-linux-musl
mkdir -p "$HOME/rattle-bench-bin" reports
bash experiments/benchmarks/build-rust.sh "$HOME/rattle-bench-bin/rust-musl" musl
bash experiments/benchmarks/build-rust.sh "$HOME/rattle-bench-bin/rust-gnu" gnu
# 기존 Rattle proof build의 결과물을 여기에 복사하거나 경로를 지정한다.
RATTLE_BIN="$HOME/rattle-bench-bin/llm-core-rattle"
export LLM_TMP="$HOME/rattle-bench-tmp"
node shell/dev/compare.ts "$(python3 - "$RATTLE_BIN" "$HOME/rattle-bench-bin/rust-musl" "$HOME/rattle-bench-bin/rust-gnu" <<'PY'
import json, sys
print(json.dumps({"rattle": [sys.argv[1]], "rust-musl": [sys.argv[2]], "rust-gnu": [sys.argv[3]], "typescript": ["node", "shell/reference-core/main.ts"]}))
PY
)" --json > reports/compare.json
```

Rattle 바이너리가 없으면 JSON에서 그 항목만 제외해 Rust와 TypeScript를 먼저 비교할 수 있다. `--json`을 빼면 중앙값·최솟값·최댓값이 출력된다. 원시 JSON에는 환경, 명령, 각 회차 수치가 남는다.

기본값: 웜업 1회 제외, 측정 7회, 회차마다 짧은 채팅 300회 및 SSE 이벤트 20,000개, 로그 재시작. 코어 순서는 회차마다 회전한다. 빠른 동작 확인에는 아래처럼 입력 크기를 줄인다. **이 수치를 정식 성능 결과로 사용하지 않는다.**

```bash
BENCH_ROUNDS=1 BENCH_CHATS=3 BENCH_EVENTS=30 \
  node shell/dev/compare.ts '{"typescript":["node","shell/reference-core/main.ts"]}'
```

Rust는 같은 `core/` 소스의 계약을 제거한 뒤 `rustc -O -C strip=symbols`로 빌드한다. musl과 glibc 결과는 따로 보고한다. 실행 파일 크기는 `stat -c '%n %s' "$RATTLE_BIN" "$HOME/rattle-bench-bin/rust-musl" "$HOME/rattle-bench-bin/rust-gnu" "$(command -v node)"`로 확인한다. Node 경로가 심볼릭 링크이면 `stat -L`을 사용한다. 런타임, 컴파일러 버전, 커밋, CPU와 메모리 여유를 함께 기록한다.

## 2. 버그 검출 비교

```bash
# 단일 버그로 검증 (출력 디렉터리는 새 이름이어야 함)
python3 experiments/benchmarks/run-mutations.py --out reports/mutations-smoke --case session-wrong-field
# 10개 버그 전체: Rust 컴파일, 모듈 테스트, 프로토콜 적합성 테스트
python3 experiments/benchmarks/run-mutations.py --out reports/mutations
# 준비된 Rattle 컴파일러도 포함: 매우 오래 걸릴 수 있음
LAB="$HOME/rattle-tools" RATTLE_SRC="$HOME/rattle-work/upstream" \
  python3 experiments/benchmarks/run-mutations.py --out reports/mutations-proof --proof
```

WSL에서 공간이 부족하면 작업 가능한 디스크에 `TMPDIR`을 지정한다. `--timeout N`은 명령 하나의 제한 시간(초)이다. `--case`를 여러 번 지정할 수 있다.

각 버그는 임시 복사본에 한 번만 적용되며 원래 소스를 수정하지 않는다. baseline부터 검사하며 baseline이 실패하면 중단한다. 모듈 테스트용 Rust는 기존 `core/check.sh host`와 동일하게 overflow check와 debug assertion을 켜서 컴파일한다. `results.json`과 케이스별 로그로 결과를 확인한다.

- `rust_compile`: 계약 제거 소스 및 테스트 바이너리 컴파일 결과.
- `host_tests`, `state_tests`: 각각 기존 모듈 테스트 실행 결과.
- `protocol_tests`: 기존 코어 적합성 테스트 결과.
- `rattle_build` (선택): baseline은 앱 전체, mutant는 변경 모듈의 일반 Bazel 빌드 결과.
- `failed`는 nonzero 종료, `timeout`/ `unavailable`은 미판정이다. Rattle 실패 로그의 증명 목표/컴파일 오류를 검토하여 **실제로 증명 거부인지** 판정한다. 도구/환경 오류를 검출로 세지 않는다.

표의 버그는 선택된 10개만 대상으로 한다. 전체 프로그램의 정확성을 증명하거나 보안이 보장된다는 결론을 의미하지 않는다. 모듈 및 증명 경계는 [설계 문서](../../docs/design.md)를 참고한다.
