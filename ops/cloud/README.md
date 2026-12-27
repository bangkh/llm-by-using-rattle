# 클라우드 검증 VM 운영 절차

Rattle 컴파일러를 빌드하고 증명을 돌리는 용도로만 쓰는 시간제 VM이다. 설계 배경은 [design.md](../../docs/design.md) 5장 "검증 환경"에 있다.

`bootstrap.sh`는 Codex가 작성한다. 이 문서는 VM을 만들고, 쓰고, 지우는 순서만 다룬다.

## 0. 계정 준비 (1회, 사용자)

1. 공급자 계정을 만들고 결제 수단을 등록한다.
2. **월 예산 알림을 먼저 설정한다.** 예: 월 $30을 넘으면 메일. VM을 켜 둔 채 잊어도 알 수 있게 한다.
3. SSH 키를 만든다. PowerShell에서 실행한다.
   ```
   ssh-keygen -t ed25519 -f $HOME\.ssh\rattle_vm
   ```
   공개키(`rattle_vm.pub`)만 공급자에 등록한다. 개인키는 PC 밖으로 내보내지 않는다.

## 1. 처음 1회: 부트스트랩

1. VM을 만든다.
   - x86-64, AVX2 지원 CPU (ARM 불가)
   - vCPU 12개 이상 권장, 메모리 32 GiB 이상
   - Ubuntu 24.04, SSD 100 GB
   - 방화벽: 22번 포트만, 내 IP에서만 허용
2. 접속해 AVX2를 확인한다.
   ```
   ssh -i ~/.ssh/rattle_vm ubuntu@<VM_IP>
   grep -c avx2 /proc/cpuinfo
   ```
   결과가 0이면 VM을 지우고 다른 인스턴스 종류로 다시 만든다.
3. 작업 트리를 올린다. WSL에서 실행한다. 비밀값과 대화 기록은 올리지 않는다. `--delete`는 VM 쪽에만 있는 파일을 지우므로, 먼저 `--dry-run`으로 보낼 파일 목록을 확인한다. 목록에 `secrets/`나 `data/*.jsonl`이 보이면 멈춘다.
   ```
   RSYNC_EXCLUDES="--exclude .git --exclude secrets/ --exclude data/*.jsonl --exclude data/log.bin --exclude reports/ --exclude node_modules/"
   rsync -az --delete --dry-run -v $RSYNC_EXCLUDES -e "ssh -i ~/.ssh/rattle_vm" ./ ubuntu@<VM_IP>:~/project/
   rsync -az --delete $RSYNC_EXCLUDES -e "ssh -i ~/.ssh/rattle_vm" ./ ubuntu@<VM_IP>:~/project/
   ```
4. 부트스트랩을 돌린다. 몇 시간 걸리므로 접속이 끊겨도 계속 돌도록 `tmux` 안에서 실행한다.
   ```
   tmux new -s boot
   bash ~/project/ops/cloud/bootstrap.sh 2>&1 | tee ~/bootstrap.log
   ```
5. 끝나면 결과물을 보관한다. 둘 중 하나를 고른다.
   - 디스크 스냅샷을 만든다. 다음부터 이 스냅샷으로 VM을 띄운다.
   - `~/rattle-artifacts.tar.zst`를 내려받아 D 드라이브에 보관한다.
6. `bootstrap.log`를 내려받아 `docs/spikes.md`에 소요 시간과 최대 메모리를 기록한다.
7. VM을 삭제한다(3절).

## 2. 검증할 때마다

1. 스냅샷으로 VM을 띄운다. 평소 검증에는 메모리 16 GiB 이상이면 된다. 스냅샷 대신 압축 파일을 보관했다면 `tar --zstd -xf rattle-artifacts.tar.zst -C ~`로 푼다.
2. 1절 3번의 rsync로 작업 트리를 올린다.
3. 검증을 실행하고 결과를 남긴다.
   ```
   # check.sh의 기본 경로는 이 PC(WSL)용이다. VM에서는 bootstrap.sh와 같은 경로를 지정한다.
   export LAB="$HOME/rattle-tools" RATTLE_SRC="$HOME/rattle-work/upstream"
   cd ~/project && bash experiments/rattle/check.sh full 2>&1 | tee ~/verify.log
   ```
   `core/` 모듈이 생기면 같은 방식으로 해당 Bazel 대상을 빌드한다.
4. 로그를 내려받는다.
   ```
   scp -i ~/.ssh/rattle_vm ubuntu@<VM_IP>:~/verify.log ./reports/verify-$(date +%Y%m%d).log
   ```
5. VM을 삭제한다(3절).

## 3. 끝낼 때 확인

- 공급자 콘솔에서 실행 중인 VM이 0개인지 확인한다.
- 남은 비용 항목은 스냅샷 디스크뿐이어야 한다.
- 고정 IP를 따로 할당했다면 해제한다. 일부 공급자는 사용하지 않는 고정 IP에도 요금을 매긴다.

## 하지 말 것

- `secrets/`, API 키, 대화 기록을 VM에 올리지 않는다. 증명에는 필요 없다.
- SSH 비밀번호 로그인을 켜지 않는다.
- VM에 공개 웹 서버를 띄우지 않는다. Rattle은 보안 감사를 받지 않았다.
