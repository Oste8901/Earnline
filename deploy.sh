#!/usr/bin/env sh
set -eu

if [ -f .env ]; then
    set -a
    . ./.env
    set +a
fi

QDAY_RPC_URL="${QDAY_RPC_URL:-https://rpc-test.qday.info}"

forge script script/DeployEarnline.s.sol:DeployEarnline \
    --rpc-url "$QDAY_RPC_URL" \
    --chain 44005 \
    --broadcast
