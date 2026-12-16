// Acta receipts (acta.zkverify.io): after a release, Provia proves the SAME release policy again with its
// Acta identity bound in (circuits/src/release_receipt.circom), verifies that proof on zkVerify with
// aggregation to Base Sepolia, and records it in Acta's ERC-8004 ValidationRegistry through
// ValidationGatewayV2. The gateway rebuilds the zkVerify leaf from the raw public signals, checks the
// agentId and identity-binding signals against what Provia registered, and checks the aggregation itself.
//
// Only releases are recorded: the deployed gateway writes passed=true for every validation, so recording a
// refusal would show it as a pass. Refusals stay on Provia's own receipts.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ethers } from 'ethers';
import * as snarkjs from 'snarkjs';
import { buildPoseidon } from 'circomlibjs';
import type { CircuitInput } from './circuit-input.ts';
import type { KurierClient, JobStatusResponse } from './kurier.ts';

const here = dirname(fileURLToPath(import.meta.url));
const artifacts = join(here, '..', '..', 'circuits', 'artifacts');
export const RECEIPT_WASM = join(artifacts, 'release_receipt.wasm');
export const RECEIPT_ZKEY = join(artifacts, 'release_receipt_final.zkey');
let receiptVk: object | undefined;
/** Loaded on first use, so a missing or bad artifact can only fail an Acta step, never the agent's start. */
export function receiptVerificationKey(): object {
  receiptVk ??= JSON.parse(readFileSync(join(artifacts, 'verification_key_receipt.json'), 'utf8')) as object;
  return receiptVk;
}

/**
 * Modulus of the frozen secret derivation. NOT the BN254 scalar order (it is slightly larger); the circuit
 * and circomlibjs reduce the secret mod the real order anyway. Changing it would change the secret and break
 * the commitment registered on the gateway, so it stays as deployed.
 */
export const SECRET_MODULUS = 21888242871839275222246405745257275088548364400416711303009522949311349895999n + 618n;

/** Acta / ValidationGatewayV2 constants on Base Sepolia (acta.zkverify.io/docs, Sourcify-verified source). */
export const ACTA = {
  agentId: 11372n,
  proofType: 'provia-release-v1',
  gateway: '0xbbdcb0C9C3B9ce60555fdF50cFB99802E7c33920',
  registry: '0x75a7f712635D7918563659795450ddE6751D71BC',
  profileUrl: 'https://acta.zkverify.io/agent/0x2c6c?network=sepolia',
  /** Byte offsets into pubs_bytes (32 bytes per signal): see release_receipt.circom. */
  identityOffset: 32,
  agentIdOffset: 224,
  agentIdLength: 32,
  littleEndian: true,
} as const;

/** zkVerify's Groth16 statement context: identical to ProviaEscrow.PROVING_SYSTEM_ID and VERSION_HASH. */
export const CTX_HASH = ethers.utils.keccak256(ethers.utils.toUtf8Bytes('groth16'));
export const VERSION_HASH = ethers.utils.sha256('0x');

/** Written by agent/scripts/acta-setup.ts once the receipt VK is registered with Kurier and the gateway. */
export interface ActaSetup {
  readonly vkHash: string;
  readonly commitment: string;
  readonly agentId: string;
  readonly proofType: string;
}
const setupPath = join(here, '..', '..', 'evidence', 'acta.json');
export function loadActaSetup(): ActaSetup | null {
  if (!existsSync(setupPath)) return null;
  try {
    const s = JSON.parse(readFileSync(setupPath, 'utf8')) as Partial<ActaSetup>;
    const hex32 = /^0x[0-9a-fA-F]{64}$/;
    if (!s.vkHash || !hex32.test(s.vkHash) || !s.commitment || !hex32.test(s.commitment) || !s.agentId || !s.proofType) throw new Error('missing or malformed fields');
    return { vkHash: s.vkHash, commitment: s.commitment, agentId: s.agentId, proofType: s.proofType };
  } catch (e) {
    process.stderr.write(`acta setup ignored: ${(e as Error).message}\n`);
    return null;
  }
}

/** Provia's Acta identity secret, derived from the agent key it already holds (no extra secret to manage). */
export function deriveAgentSecret(deployerKey: string): bigint {
  const digest = BigInt(ethers.utils.keccak256(ethers.utils.toUtf8Bytes(`provia-acta-identity:${deployerKey}`)));
  return digest % SECRET_MODULUS;
}

type Poseidon = Awaited<ReturnType<typeof buildPoseidon>>;
let poseidonPromise: Promise<Poseidon> | undefined;

/** bytes32 of Poseidon(secret): the gateway compares it to the identity signal read little-endian. */
export async function agentCommitment(secret: bigint): Promise<string> {
  poseidonPromise ??= buildPoseidon();
  const poseidon = await poseidonPromise;
  const value = poseidon.F.toObject(poseidon([secret])) as bigint;
  return ethers.utils.hexZeroPad(ethers.BigNumber.from(value.toString()).toHexString(), 32);
}

/** zkVerify's Groth16 pubs_bytes: every public signal as 32 bytes little-endian, concatenated. */
export function pubsBytes(publicSignals: readonly string[]): string {
  const parts = publicSignals.map((s) => {
    const be = ethers.utils.arrayify(ethers.utils.hexZeroPad(ethers.BigNumber.from(s).toHexString(), 32));
    return ethers.utils.hexlify(be.reverse());
  });
  return ethers.utils.hexConcat(parts);
}

/** The statement leaf the gateway rebuilds: keccak256(ctxHash ‖ vkHash ‖ versionHash ‖ keccak256(pubs)). */
export function receiptLeaf(vkHash: string, publicSignals: readonly string[]): string {
  return ethers.utils.solidityKeccak256(
    ['bytes32', 'bytes32', 'bytes32', 'bytes32'],
    [CTX_HASH, vkHash, VERSION_HASH, ethers.utils.keccak256(pubsBytes(publicSignals))],
  );
}

export interface ReceiptProof {
  readonly proof: snarkjs.Groth16Proof;
  readonly publicSignals: string[];
}

/** Proves release_receipt.circom for a release that already satisfied the escrow circuit. */
export async function proveReceipt(input: CircuitInput, secret: bigint, agentId: bigint = ACTA.agentId): Promise<ReceiptProof> {
  const all = { ...input, agentId, agentSecret: secret };
  const asStrings = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, (v as bigint).toString()]));
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(asStrings, RECEIPT_WASM, RECEIPT_ZKEY);
  if (!(await snarkjs.groth16.verify(receiptVerificationKey(), publicSignals, proof))) {
    throw new Error('locally generated Acta receipt proof failed verification');
  }
  if (BigInt(publicSignals[7]) !== agentId) throw new Error('receipt agentId signal is not at index 7');
  return { proof, publicSignals };
}

/** ValidationGatewayV2.recordValidation's struct, built from a Kurier aggregation. */
export interface ActaValidationParams {
  readonly agentId: string;
  readonly proofType: string;
  readonly zkVerifyTxHash: string;
  readonly zkVerifyBlockHash: string;
  readonly domainId: string;
  readonly attestationId: string;
  readonly leaf: string;
  readonly merklePath: readonly string[];
  readonly leafCount: string;
  readonly index: string;
  readonly pubsBytes: string;
  readonly vkHash: string;
  readonly versionHash: string;
}

export function validationParams(job: JobStatusResponse, domainId: number, setup: ActaSetup, publicSignals: readonly string[]): ActaValidationParams {
  const d = job.aggregationDetails;
  if (job.aggregationId == null || !d) throw new Error(`job ${job.jobId} has no aggregation yet (status ${job.status})`);
  const zkVerifyTxHash = d.receipt ?? job.txHash ?? null;
  const zkVerifyBlockHash = d.receiptBlockHash ?? job.blockHash ?? null;
  if (!zkVerifyTxHash || !zkVerifyBlockHash) throw new Error(`job ${job.jobId} has no zkVerify tx/block hash`);
  const leaf = receiptLeaf(setup.vkHash, publicSignals);
  if (leaf.toLowerCase() !== d.leaf.toLowerCase()) throw new Error(`leaf mismatch: local ${leaf} vs zkVerify ${d.leaf}`);
  return {
    agentId: setup.agentId,
    proofType: setup.proofType,
    zkVerifyTxHash,
    zkVerifyBlockHash,
    domainId: String(domainId),
    attestationId: String(job.aggregationId),
    leaf: d.leaf,
    merklePath: d.merkleProof,
    leafCount: String(d.numberOfLeaves),
    index: String(d.leafIndex),
    pubsBytes: pubsBytes(publicSignals),
    vkHash: setup.vkHash,
    versionHash: VERSION_HASH,
  };
}

/** Everything recordOnActa needs; injected so tests and scripts can supply their own. */
export interface ActaDeps {
  readonly setup: ActaSetup;
  readonly secret: bigint;
  readonly kurier: KurierClient;
  readonly domainId: number;
  readonly chainId: number;
  /** Waits (read-only, outside any write queue) until the gateway would accept p, e.g. the root is relayed. */
  readonly ready?: (p: ActaValidationParams) => Promise<void>;
  /** Sends recordValidation. Callers serialise this with their other writes. */
  readonly record: (p: ActaValidationParams) => Promise<{ hash: string; url: string; validationId: string | null }>;
  readonly onStatus?: (text: string, links?: Record<string, string>) => void;
  readonly aggregationTimeoutMs?: number;
}

export interface ActaResult {
  readonly jobId: string;
  readonly zkVerifyTxHash: string;
  readonly attestationId: string;
  readonly txHash: string;
  readonly url: string;
  readonly validationId: string | null;
}

/** Prove → zkVerify (aggregated to Base Sepolia) → ValidationGatewayV2.recordValidation. Throws on any failure. */
export async function recordOnActa(deps: ActaDeps, input: CircuitInput): Promise<ActaResult> {
  const say = deps.onStatus ?? (() => undefined);
  say('proving the release policy with the Acta identity bound in');
  const { proof, publicSignals } = await proveReceipt(input, deps.secret, BigInt(deps.setup.agentId));
  const expected = deps.setup.commitment.toLowerCase();
  const identity = ethers.utils.hexZeroPad(ethers.BigNumber.from(publicSignals[1]).toHexString(), 32).toLowerCase();
  if (identity !== expected) throw new Error('identity signal does not match the registered Acta commitment');

  const jobId = await deps.kurier.submitGroth16({ proof, publicSignals, vkHash: deps.setup.vkHash, chainId: deps.chainId });
  const job = await deps.kurier.waitFor(jobId, 'Aggregated', {
    intervalMs: 10_000,
    timeoutMs: deps.aggregationTimeoutMs ?? 30 * 60_000,
    onStatus: (j) => say(`zkVerify status: ${j.status}`, j.txHash ? { zkverify: `https://zkverify-testnet.subscan.io/extrinsic/${j.txHash}` } : undefined),
  });
  const params = validationParams(job, deps.domainId, deps.setup, publicSignals);
  if (deps.ready) {
    say('waiting for the aggregation root to reach Base Sepolia');
    await deps.ready(params);
  }
  say('recording on Acta (ValidationGatewayV2)');
  const tx = await deps.record(params);
  return { jobId, zkVerifyTxHash: params.zkVerifyTxHash, attestationId: params.attestationId, txHash: tx.hash, url: tx.url, validationId: tx.validationId };
}
