import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  ACTA,
  SECRET_MODULUS,
  agentCommitment,
  deriveAgentSecret,
  proveReceipt,
  pubsBytes,
  receiptLeaf,
  recordOnActa,
  validationParams,
  type ActaSetup,
  type ActaValidationParams,
} from '../src/acta.ts';
import { buildCircuitInput } from '../src/circuit-input.ts';
import { proveRelease, shutdownProver } from '../src/prover.ts';
import { recordReleaseOnActa } from '../src/pipeline.ts';
import { ReceiptStore } from '../src/receipts.ts';
import type { KurierClient, JobStatusResponse } from '../src/kurier.ts';
import type { PaymentClaim, Trade } from '../src/policy.ts';

after(shutdownProver);

const KEY = '0x' + '11'.repeat(32);
const NOW = 1_795_100_000n;
const trade: Trade = { tradeId: 4242n, recipient: '0x1111111111111111111111111111111111111111', priceKobo: 5_000_000n, deadline: NOW + 3_600n, locked: true };
const claim: PaymentClaim = { status: 'success', amountKobo: 5_000_000n, currency: 'NGN', paidAt: NOW - 60n, reference: 'provia-T4242-ref-001', tradeId: 4242n };

/** Mirrors ValidationGatewayV2._extractField for the little-endian (snarkjs) case. */
function extractLE(pubs: string, offset: number, length: number): bigint {
  const bytes = ethers.utils.arrayify(pubs);
  let v = 0n;
  for (let i = 0; i < length; i++) v |= BigInt(bytes[offset + i]) << BigInt(8 * i);
  return v;
}

test('pubsBytes encodes each signal as 32 bytes little-endian', () => {
  const out = pubsBytes(['1', '258']);
  assert.equal(ethers.utils.hexDataLength(out), 64);
  assert.equal(out.slice(2, 4), '01');
  assert.equal(out.slice(66, 70), '0201');
});

test('leaf formula reproduces a real zkVerify leaf (evidence/g2-leaf-parity.json, aggregated on Base Sepolia)', () => {
  const g2 = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'evidence', 'g2-leaf-parity.json'), 'utf8'));
  const escrowVk = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'evidence', 'deployment-base-sepolia.json'), 'utf8')).constructor.vkHash;
  assert.equal(receiptLeaf(escrowVk, g2.publicSignals), g2.kurierLeaf);
});

test('agent secret is deterministic, in the field, and different per key', () => {
  const a = deriveAgentSecret(KEY);
  assert.equal(a, deriveAgentSecret(KEY));
  assert.ok(a > 0n && a < SECRET_MODULUS);
  assert.notEqual(a, deriveAgentSecret('0x' + '22'.repeat(32)));
});

test('receipt proof carries the commitment and agentId exactly where the gateway reads them', async () => {
  const secret = deriveAgentSecret(KEY);
  const input = await buildCircuitInput(trade, claim);
  const { publicSignals } = await proveReceipt(input, secret);
  const pubs = pubsBytes(publicSignals);
  assert.equal(extractLE(pubs, ACTA.agentIdOffset, ACTA.agentIdLength), ACTA.agentId);
  assert.equal(ethers.utils.hexZeroPad('0x' + extractLE(pubs, ACTA.identityOffset, 32).toString(16), 32), await agentCommitment(secret));
  // Same policy, same payment: the receipt's nullifier equals the escrow proof's.
  const escrow = await proveRelease(input);
  assert.equal(BigInt(publicSignals[0]), escrow.signals.nullifier);
});

const setupFor = async (vkHash: string): Promise<ActaSetup> => ({ vkHash, commitment: await agentCommitment(deriveAgentSecret(KEY)), agentId: '11372', proofType: 'provia-release-v1' });

function jobFor(leaf: string): JobStatusResponse {
  const h = (n: string) => '0x' + n.repeat(64);
  return { jobId: 'job-1', status: 'Aggregated', aggregationId: 77, txHash: h('a'), blockHash: h('b'), aggregationDetails: { receipt: h('c'), receiptBlockHash: h('d'), root: h('e'), leaf, leafIndex: 3, numberOfLeaves: 8, merkleProof: [h('f')] } };
}

test('validationParams refuses when zkVerify reports a different leaf', async () => {
  const setup = await setupFor('0x' + '33'.repeat(32));
  assert.throws(() => validationParams(jobFor('0x' + '00'.repeat(32)), 2, setup, ['1', '2']), /leaf mismatch/);
});

test('recordOnActa proves, submits to Kurier with chainId, and hands the gateway a consistent struct', async () => {
  const setup = await setupFor('0x' + '33'.repeat(32));
  let submitted: { chainId?: number; vkHash: string; publicSignals: readonly string[] } | undefined;
  const kurier = {
    submitGroth16: async (a: { chainId?: number; vkHash: string; publicSignals: readonly string[] }) => {
      submitted = a;
      return 'job-1';
    },
    waitFor: async () => jobFor(receiptLeaf(setup.vkHash, submitted!.publicSignals)),
  } as unknown as KurierClient;
  let recorded: ActaValidationParams | undefined;
  const res = await recordOnActa(
    { setup, secret: deriveAgentSecret(KEY), kurier, domainId: 2, chainId: 84532, record: async (p) => ((recorded = p), { hash: '0xabc', url: 'u', validationId: '9' }) },
    await buildCircuitInput(trade, claim),
  );
  assert.equal(submitted?.chainId, 84532);
  assert.equal(submitted?.vkHash, setup.vkHash);
  assert.equal(recorded?.attestationId, '77');
  assert.equal(recorded?.zkVerifyTxHash, '0x' + 'c'.repeat(64));
  assert.equal(recorded?.proofType, 'provia-release-v1');
  assert.equal(ethers.utils.keccak256(ethers.utils.solidityPack(['bytes32', 'bytes32', 'bytes32', 'bytes32'], [
    ethers.utils.keccak256(ethers.utils.toUtf8Bytes('groth16')), recorded!.vkHash, recorded!.versionHash, ethers.utils.keccak256(recorded!.pubsBytes),
  ])), recorded!.leaf);
  assert.equal(res.validationId, '9');
});

test('recordOnActa refuses a secret whose identity is not the registered commitment', async () => {
  const setup = await setupFor('0x' + '33'.repeat(32));
  const kurier = { submitGroth16: async () => assert.fail('must not submit') } as unknown as KurierClient;
  await assert.rejects(
    recordOnActa({ setup, secret: deriveAgentSecret('0x' + '22'.repeat(32)), kurier, domainId: 2, chainId: 84532, record: async () => assert.fail('must not record') }, await buildCircuitInput(trade, claim)),
    /registered Acta commitment/,
  );
});

test('a failed Acta recording never changes a released receipt', async () => {
  const store = new ReceiptStore(mkdtempSync(join(tmpdir(), 'provia-acta-')));
  const receipt = store.create(4242n, 'honest');
  receipt.outcome = 'released';
  const setup = await setupFor('0x' + '33'.repeat(32));
  const kurier = { submitGroth16: async () => { throw new Error('kurier down'); } } as unknown as KurierClient;
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    await recordReleaseOnActa({ setup, secret: deriveAgentSecret(KEY), kurier, domainId: 2, chainId: 84532, record: async () => assert.fail('must not record') }, store, receipt, await buildCircuitInput(trade, claim));
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(receipt.outcome, 'released');
  const step = receipt.steps.find((s) => s.key === 'acta');
  assert.equal(step?.status, 'error');
  assert.match(step?.detail ?? '', /release itself is final/);
});
