#!/usr/bin/env bash
# Compile release_receipt.circom (the Acta receipt circuit), run its Groth16 setup on the existing
# local powers-of-tau, and copy the artifacts next to the frozen release-policy ones.
# The escrow circuit's artifacts are NOT touched. Re-running this produces a new VK, which must then be
# re-registered with Kurier and re-allowlisted on Acta's gateway; normally run it exactly once.
set -euo pipefail
cd "$(dirname "$0")/.."
SNARKJS="node ../node_modules/snarkjs/build/cli.cjs"
if [ ! -f build/pot14_final.ptau ]; then echo "missing build/pot14_final.ptau (run scripts/build.sh first)" >&2; exit 1; fi
mkdir -p build
circom src/release_receipt.circom --r1cs --wasm --sym -o build
$SNARKJS r1cs info build/release_receipt.r1cs
$SNARKJS groth16 setup build/release_receipt.r1cs build/pot14_final.ptau build/release_receipt_0000.zkey
$SNARKJS zkey contribute build/release_receipt_0000.zkey build/release_receipt_final.zkey --name="provia acta receipt zkey" -e="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
$SNARKJS zkey export verificationkey build/release_receipt_final.zkey build/verification_key_receipt.json
cp build/release_receipt_js/release_receipt.wasm artifacts/release_receipt.wasm
cp build/release_receipt_final.zkey artifacts/release_receipt_final.zkey
cp build/verification_key_receipt.json artifacts/verification_key_receipt.json
(cd artifacts && sha256sum release_receipt.wasm release_receipt_final.zkey verification_key_receipt.json)
echo "receipt build ok"
