import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as snarkjs from 'snarkjs';
import { buildPoseidon } from 'circomlibjs';

// The Acta receipt circuit: the same release rules as release_policy.circom, plus Acta identity binding.
const here = dirname(fileURLToPath(import.meta.url));
const artifacts = join(here, '..', 'artifacts');
const WASM = join(artifacts, 'release_receipt.wasm');
const ZKEY = join(artifacts, 'release_receipt_final.zkey');
const VKEY = JSON.parse(readFileSync(join(artifacts, 'verification_key_receipt.json'), 'utf8'));

const NGN = 566n;
const AGENT_ID = 11372n;
const SECRET = 123456789012345678901234567890n;
let poseidon;
let F;

before(async () => {
  poseidon = await buildPoseidon();
  F = poseidon.F;
});

after(async () => {
  if (globalThis.curve_bn128) await globalThis.curve_bn128.terminate();
});

const hash = (xs) => F.toObject(poseidon(xs));

function withCommit(i) {
  const claimCommit = hash([i.paidKobo, i.paidAt, i.refHi, i.refLo, i.currency, i.statusOk, i.tradeId]);
  return { ...i, claimCommit };
}

function honestInput() {
  return withCommit({
    tradeId: 1001n,
    recipient: 0x1111111111111111111111111111111111111111n,
    priceKobo: 5_000_000n,
    deadline: 1_795_200_000n,
    paidKobo: 5_000_000n,
    paidAt: 1_795_100_000n,
    refHi: 0x70726f7669615f726566n,
    refLo: 0x30303031n,
    currency: NGN,
    statusOk: 1n,
    agentId: AGENT_ID,
    agentSecret: SECRET,
  });
}

const toStrings = (i) => Object.fromEntries(Object.entries(i).map(([k, v]) => [k, v.toString()]));
const prove = (input) => snarkjs.groth16.fullProve(toStrings(input), WASM, ZKEY);
const assertUnprovable = (input, label) => assert.rejects(() => prove(input), undefined, `${label} must not produce a proof`);

test('verification key has the 8 public signals the Acta gateway offsets assume', () => {
  assert.equal(VKEY.nPublic, 8);
});

test('honest release proves, and the signal order matches the gateway offsets', async () => {
  const input = honestInput();
  const { proof, publicSignals } = await prove(input);
  assert.equal(await snarkjs.groth16.verify(VKEY, publicSignals, proof), true);
  const [nullifier, identity, tradeId, recipient, priceKobo, deadline, claimCommit, agentId] = publicSignals.map(BigInt);
  assert.equal(nullifier, hash([input.refHi, input.refLo]), 'signal 0 (offset 0) is the nullifier');
  assert.equal(identity, hash([SECRET]), 'signal 1 (offset 32) is Poseidon(agentSecret)');
  assert.deepEqual([tradeId, recipient, priceKobo, deadline, claimCommit], [input.tradeId, input.recipient, input.priceKobo, input.deadline, input.claimCommit]);
  assert.equal(agentId, AGENT_ID, 'signal 7 (offset 224) is the Acta agentId');
});

test('same nullifier as the escrow circuit for the same payment', async () => {
  const input = honestInput();
  const { publicSignals } = await prove(input);
  assert.equal(BigInt(publicSignals[0]), hash([input.refHi, input.refLo]));
});

test('a different secret yields a different identity (cannot impersonate the registered commitment)', async () => {
  const { publicSignals } = await prove({ ...honestInput(), agentSecret: SECRET + 1n });
  assert.notEqual(BigInt(publicSignals[1]), hash([SECRET]));
});

test('AMOUNT_SHORT is unprovable in the receipt circuit too', async () => {
  await assertUnprovable(withCommit({ ...honestInput(), paidKobo: 4_999_999n }), 'short payment');
});

test('WRONG_CURRENCY is unprovable', async () => {
  await assertUnprovable(withCommit({ ...honestInput(), currency: 840n }), 'wrong currency');
});

test('PAID_AFTER_DEADLINE is unprovable', async () => {
  const i = honestInput();
  await assertUnprovable(withCommit({ ...i, paidAt: i.deadline + 1n }), 'late payment');
});

test('TRADE_MISMATCH is unprovable', async () => {
  const i = honestInput();
  const other = hash([i.paidKobo, i.paidAt, i.refHi, i.refLo, i.currency, i.statusOk, 1002n]);
  await assertUnprovable({ ...i, claimCommit: other }, 'cross-trade claim');
});

test('a proof does not verify against a changed agentId', async () => {
  const { proof, publicSignals } = await prove(honestInput());
  const swapped = [...publicSignals];
  swapped[7] = '11373';
  assert.equal(await snarkjs.groth16.verify(VKEY, swapped, proof), false);
});
