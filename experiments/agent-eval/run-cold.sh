#!/bin/sh
# usage: run-cold.sh <outdir> <trials> <model>...   one model at a time, $0 or capped spend
cd "$(dirname "$0")"; out=$1; trials=$2; shift 2
for m in "$@"; do SPEND_LEDGER="$out/spend.jsonl" SPEND_CAP_USD="${SPEND_CAP_USD:-1.80}" OUT="$out/cold.jsonl" timeout 1500 bun --preload ./spend-guard.ts cold-world.ts "$m" "$trials" || echo "$m exit $?"; done
