#!/usr/bin/env bash
# Run on the VM after each start: bash ~/project/ops/cloud/vm-run.sh
# Starts (or resumes) the bootstrap in tmux, then the verification steps, then powers the OS off.
# Oracle keeps billing after an OS shutdown until the instance is stopped in the console. NO_SHUTDOWN=1 keeps it running for proof work.
# bootstrap.sh skips finished steps, so a run cut short by a stop starts again where it can.
set -uo pipefail
self=$(readlink -f "$0")
if [[ ${1:-} != --inside ]]; then
  if tmux has-session -t run 2>/dev/null; then echo 'Already running: tmux attach -t run'; exit 0; fi
  tmux new -d -s run "NO_SHUTDOWN=${NO_SHUTDOWN:-} bash '$self' --inside"
  echo 'Started. Logs: ~/bootstrap.log, ~/verify.log. Watch: tmux attach -t run'
  exit 0
fi

ROOT=$(cd -- "$(dirname -- "$self")/../.." && pwd)
export LAB="$HOME/rattle-tools" RATTLE_SRC="$HOME/rattle-work/upstream"
[[ -f ~/bootstrap.log ]] && mv -f ~/bootstrap.log ~/bootstrap.log.1
bash "$ROOT/ops/cloud/bootstrap.sh" > ~/bootstrap.log 2>&1
boot=$?
echo "EXIT=$boot" >> ~/bootstrap.log
{
  echo "bootstrap EXIT=$boot $(date -u +%FT%TZ)"
  if (( boot == 0 )); then
    cd "$ROOT"
    for step in "experiments/rattle/check.sh check" "experiments/rattle/check.sh full" "core/check.sh full"; do
      echo "==> $step $(date -u +%FT%TZ)"
      timeout 4h bash $step
      echo "STEP_EXIT=$? $step"
    done
  fi
  echo "DONE $(date -u +%FT%TZ)"
} > ~/verify.log 2>&1
if [[ -z ${NO_SHUTDOWN:-} ]]; then
  sync
  sudo shutdown -h +5 # time to copy the logs
fi
