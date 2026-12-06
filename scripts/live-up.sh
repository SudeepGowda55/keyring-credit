#!/bin/bash
# Opens ONE live loan (demo modes off) on the agents of the e2e run ENS names today and leaves the agents watching it on testnet:
#   1. scripts/live-loan.ts prepare: a fresh borrower (+ its USDC association and HCS topic), HBAR for the lender agent, the
#      committee's oracles and the keeper, a USDC float for the keeper, the lender's allowance (the lender is the operator account)
#   2. scripts/watch.ts --oracles --borrower: the oracle processes (watch votes on live data), the lender node (live re-pricing,
#      model-decided top-up requests, liquidation rounds if the line is ever reached) and the borrower's agent (answers top-ups)
#   3. scripts/live-loan.ts open: the loan itself (the running oracles sign its safety exit)
# Usage: scripts/live-up.sh [runs/<time>]   (default: the newest run whose lender agent ENS names)
# Logs, pids.txt (with the kill command) and loan.json go to $LIVE_OUT. Keys are loaded from the key files inside this script only.
# Tunables (env): WATCH_SECONDS (oracle watch votes, default 600), LENDER_EVAL_MINUTES (10), LENDER_TOPUP_DRIFT (0.005: a deliberately
# tight demo setting, the price ~0.5% under the open), LENDER_TOPUP_SIGMAS (2), LENDER_TOPUP_ASK_MINUTES (20), LIVE_COLLATERAL_HBAR (5),
# LIVE_TERM_DAYS (2), LIVE_BORROWER_SPARE_HBAR (3), LIVE_RESERVE_HBAR (10).
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"
export PATH=$HOME/.nvm/versions/node/v22.23.5/bin:$PATH
OUT=${LIVE_OUT:-$REPO/runs/live-logs}  # git-ignored (runs/)
mkdir -p "$OUT"
# never a second set of agents: two borrower nodes could both pay one request
if [ -f "$OUT/pids.txt" ]; then
  OLD=$(grep -m1 '^kill -TERM' "$OUT/pids.txt" | awk '{print $3}')
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then echo "agents already running (pid $OLD, $OUT/pids.txt): stop them first with kill -TERM $OLD"; exit 1; fi
fi
K=$HOME/projects/.cache/keys

# ---------- which run: the newest whose "lender agent" is the account lender.<parent> publishes in ENS ----------
RUN=${1:-}
if [ -z "$RUN" ]; then
  ENS_LENDER=$(node --input-type=module -e "import {createPublicClient,http} from 'viem'; import {sepolia} from 'viem/chains';
    const p=createPublicClient({chain:sepolia,transport:http('https://ethereum-sepolia-rpc.publicnode.com')});
    console.log(await p.getEnsText({name:'lender.keyring-credit.eth',key:'hedera.account',universalResolverAddress:'0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe'}))")
  for d in $(ls -d runs/*/ | sort -r); do
    [ -f "$d/accounts.json" ] || continue
    id=$(node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=l.find(x=>x.role==="lender agent");console.log(e?e.id:"")' "$d/accounts.json")
    if [ "$id" = "$ENS_LENDER" ]; then RUN=${d%/}; break; fi
  done
fi
[ -n "$RUN" ] && [ -f "$RUN/accounts.json" ] || { echo "no run folder whose lender agent ENS names (ENS: ${ENS_LENDER:-?})"; exit 1; }
LIVE="$RUN/live"; mkdir -p "$LIVE"
echo "run $RUN (lender agent named by ENS); live folder $LIVE; logs $OUT"

# ---------- env: the operator (also the ENS owner) from the test wallet, the LLM keys; nothing printed ----------
set -a; . "$K/test-wallet.env"; . "$K/openai.env"; . "$K/free.env"; set +a
export NETWORK=testnet NO_DOTENV=1 TESTNET_OPERATOR_ID=0.0.11742468 OPERATOR_KEY="$TEST_PK" ENS_PARENT=keyring-credit.eth PRICE_SOURCE=coingecko LLM_PROVIDER=openai
export WATCH_SECONDS=${WATCH_SECONDS:-600} LENDER_EVAL_MINUTES=${LENDER_EVAL_MINUTES:-10} LENDER_TOPUP_DRIFT=${LENDER_TOPUP_DRIFT:-0.005} \
  LENDER_TOPUP_SIGMAS=${LENDER_TOPUP_SIGMAS:-2} LENDER_TOPUP_ASK_MINUTES=${LENDER_TOPUP_ASK_MINUTES:-20}
ENSK="$TEST_PK"; unset TEST_PK

# ---------- 1. prepare (budget-checked: leaves the operator at least LIVE_RESERVE_HBAR) ----------
RUN_DIR="$LIVE" node --import tsx scripts/live-loan.ts "$RUN" prepare 2>&1 | tee "$OUT/prepare.log"

# ---------- 2. the agents, detached; the watch holds the operator key only for its own top-ups (none passed here) ----------
RUN_DIR="$RUN/watch" nohup node --import tsx scripts/watch.ts "$RUN" --oracles --borrower "$LIVE" > "$OUT/watch.log" 2>&1 &
WPID=$!
{ echo "# keyring-credit live agents, started $(date -u +%FT%TZ) on $RUN"
  echo "# stop them (SIGTERM: each agent logs 'stop' to its topic; never -9, that would orphan the child processes holding keys):"
  echo "kill -TERM $WPID   # scripts/watch.ts: stops the lender node, the oracle processes and the borrower node"
  echo "# children (for reference): pgrep -P $WPID"; } > "$OUT/pids.txt"
echo "watch pid $WPID; waiting for the agents (WATCH READY)"
trap 'echo "a step failed; the agents are still running: stop them with kill -TERM $WPID (see $OUT/pids.txt)"' ERR
for i in $(seq 1 120); do
  grep -q "^WATCH READY" "$OUT/watch.log" 2>/dev/null && break
  kill -0 $WPID 2>/dev/null || { echo "watch exited:"; tail -20 "$OUT/watch.log"; exit 1; }
  sleep 5
done
grep -q "^WATCH READY" "$OUT/watch.log" || { echo "agents not ready after 10 min; see $OUT/watch.log"; exit 1; }
pgrep -P $WPID | sed 's/^/# child pid /' >> "$OUT/pids.txt"

# ---------- 3. the loan (the running oracles sign its safety exit) ----------
RUN_DIR="$LIVE" ENS_PK="$ENSK" node --import tsx scripts/live-loan.ts "$RUN" open 2>&1 | tee "$OUT/open.log"
[ -f "$LIVE/loan.json" ] && cp "$LIVE/loan.json" "$OUT/loan.json"
if [ -f "$LIVE/loan.json" ]; then
  echo "done: the lender node picks the loan up within ${LENDER_EVAL_MINUTES} min; follow $OUT/watch.log; stop with: kill -TERM $WPID"
else
  echo "NO LOAN OPENED (declined, refused or failed: see $OUT/open.log). The agents are still running with nothing to watch: kill -TERM $WPID"
fi
