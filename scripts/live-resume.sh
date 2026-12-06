#!/bin/bash
# Restarts the live agents (oracles with x402 paid reads, lender node, borrower agent) on the loan live-up.sh already opened,
# after a reboot. Opens nothing. Usage: scripts/live-resume.sh runs/<time>
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd); cd "$REPO"
export PATH=$HOME/.nvm/versions/node/v22.23.5/bin:$PATH
RUN=${1:?usage: scripts/live-resume.sh runs/<time>}; LIVE="$RUN/live"
[ -f "$LIVE/loan.json" ] || { echo "no $LIVE/loan.json"; exit 1; }
OUT=${LIVE_OUT:-$REPO/runs/live-logs}; mkdir -p "$OUT"
if [ -f "$OUT/pids.txt" ]; then
  OLD=$(grep -m1 '^kill -TERM' "$OUT/pids.txt" | awk '{print $3}')
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then echo "agents already running (pid $OLD)"; exit 1; fi
fi
K=$HOME/projects/.cache/keys
set -a; . "$K/test-wallet.env"; . "$K/openai.env"; . "$K/free.env"; set +a
export NETWORK=testnet NO_DOTENV=1 TESTNET_OPERATOR_ID=0.0.11742468 OPERATOR_KEY="$TEST_PK" ENS_PARENT=keyring-credit.eth PRICE_SOURCE=coingecko LLM_PROVIDER=openai
export MARKET_X402_URL=${MARKET_X402_URL:-https://keyring-credit.vercel.app/api/x402/market?pair=HBAR-USD}
export WATCH_SECONDS=${WATCH_SECONDS:-600} LENDER_EVAL_MINUTES=${LENDER_EVAL_MINUTES:-10} LENDER_TOPUP_DRIFT=${LENDER_TOPUP_DRIFT:-0.005} \
  LENDER_TOPUP_SIGMAS=${LENDER_TOPUP_SIGMAS:-2} LENDER_TOPUP_ASK_MINUTES=${LENDER_TOPUP_ASK_MINUTES:-20}
unset TEST_PK
BORROWERS="$LIVE"; for d in "$RUN"/live[0-9]*; do [ -f "$d/loan.json" ] && BORROWERS="$BORROWERS,$d"; done  # every later live loan's borrower too
RUN_DIR="$RUN/watch" nohup node --import tsx scripts/watch.ts "$RUN" --oracles --borrower "$BORROWERS" >> "$OUT/watch.log" 2>&1 &
WPID=$!
nohup caffeinate -is -w $WPID >/dev/null 2>&1 &   # keeps the Mac awake while the watcher lives
{ echo "# keyring-credit live agents, resumed $(date -u +%FT%TZ) on $RUN"; echo "kill -TERM $WPID   # scripts/watch.ts: stops the lender node, the oracles and the borrower node"; } > "$OUT/pids.txt"
echo "resumed: pid $WPID, log $OUT/watch.log"
