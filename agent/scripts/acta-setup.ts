// One-time Acta setup for Provia's release receipts (run once; every step is idempotent-checked on-chain):
//   1. register the release_receipt verification key with Kurier (testnet) -> vkHash
//   2. derive Provia's Acta identity commitment Poseidon(secret) from the agent key
//   3. claim proofType "provia-release-v1" on ValidationGatewayV2, allowlist the VK, register the commitment
//      (unsigned txs built by Acta's MCP server, signed here with the agent key, broadcast in order)
//   4. write evidence/acta.json, which the agent loads at start
// Usage: node --env-file=.env agent/scripts/acta-setup.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ethers } from 'ethers';
import { KurierClient, KurierError } from '../src/kurier.ts';
import { ACTA, CTX_HASH, VERSION_HASH, receiptVerificationKey, deriveAgentSecret, agentCommitment } from '../src/acta.ts';
import { BASE_SEPOLIA_RPC } from '../src/chain.ts';

const MCP = 'https://acta.zkverify.io/api/mcp';
const env = process.env;
if (!env.DEPLOYER_PRIVATE_KEY || !env.KURIER_API_KEY_TESTNET) throw new Error('DEPLOYER_PRIVATE_KEY and KURIER_API_KEY_TESTNET are required');
const wallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, new ethers.providers.JsonRpcProvider(BASE_SEPOLIA_RPC, 84532));
const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evidence', 'acta.json');

const GATEWAY_VIEWS = [
  'function proofTypeRegistrar(string) view returns (address)',
  'function proofTypeAllowedVkHashes(string, bytes32) view returns (bool)',
  'function agentCommitments(uint256, string) view returns (bytes32)',
  'function proofTypeConfigs(string) view returns (bytes32 ctxHash, uint256 agentIdOffset, uint256 agentIdLength, bool agentIdLittleEndian, bool active, uint256 identityBindingOffset)',
];
const gateway = new ethers.Contract(ACTA.gateway, GATEWAY_VIEWS, wallet.provider);

async function mcp(name: string, args: Record<string, unknown>): Promise<{ text: string; data: Record<string, unknown> | null }> {
  const res = await fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { content: { text: string }[]; isError?: boolean }; error?: unknown };
  if (body.error || !body.result) throw new Error(`${name}: ${JSON.stringify(body.error ?? body).slice(0, 400)}`);
  const text = body.result.content.map((c) => c.text).join('\n');
  if (body.result.isError) throw new Error(`${name}: ${text.slice(0, 600)}`);
  const k = text.indexOf('--- structured ---');
  return { text, data: k >= 0 ? (JSON.parse(text.slice(text.indexOf('{', k))) as Record<string, unknown>) : null };
}

async function registerVk(): Promise<string> {
  const kurier = new KurierClient('testnet', env.KURIER_API_KEY_TESTNET!);
  try {
    return await kurier.registerVk(receiptVerificationKey());
  } catch (e) {
    // Kurier answers "already registered" with the existing hash in the body.
    const body = e instanceof KurierError ? (e.body as { meta?: { vkHash?: string }; vkHash?: string } | undefined) : undefined;
    const hash = body?.vkHash ?? body?.meta?.vkHash;
    if (hash) return hash;
    throw e;
  }
}

interface UnsignedTx { to: string; data: string; chainId: number | string; nonce?: number | string; gas?: string; maxFeePerGas?: string; maxPriorityFeePerGas?: string; value?: string }
interface BuiltStep { step: string; tx: UnsignedTx }

async function main(): Promise<void> {
  const vkHash = await registerVk();
  const commitment = await agentCommitment(deriveAgentSecret(env.DEPLOYER_PRIVATE_KEY!));
  process.stdout.write(`receipt vkHash ${vkHash}\ncommitment ${commitment}\nowner ${wallet.address}\n`);

  const registrar: string = await gateway.proofTypeRegistrar(ACTA.proofType);
  if (registrar !== ethers.constants.AddressZero && registrar.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`proofType ${ACTA.proofType} is already claimed by ${registrar}`);
  }
  const setupTxs: { label: string; hash: string }[] = [];
  const alreadyDone =
    registrar.toLowerCase() === wallet.address.toLowerCase() &&
    (await gateway.proofTypeAllowedVkHashes(ACTA.proofType, vkHash)) &&
    (await gateway.agentCommitments(ACTA.agentId.toString(), ACTA.proofType)).toLowerCase() === commitment.toLowerCase();

  if (!alreadyDone) {
    const built = await mcp('build_circuit_registration_tx', {
      walletAddress: wallet.address,
      agentId: ACTA.agentId.toString(),
      chain: 'base-sepolia',
      proofType: ACTA.proofType,
      ctxHash: CTX_HASH,
      agentIdOffset: String(ACTA.agentIdOffset),
      agentIdLength: String(ACTA.agentIdLength),
      agentIdLittleEndian: ACTA.littleEndian,
      identityBindingOffset: String(ACTA.identityOffset),
      vkHash,
      commitment,
    });
    const txs = built.data?.txs as BuiltStep[] | undefined;
    if (!txs?.length) throw new Error(`no transactions returned:\n${built.text.slice(0, 1500)}`);
    let nonce = await wallet.getTransactionCount('pending');
    for (const { step, tx } of txs) {
      if (Number(tx.chainId) !== 84532 || tx.to.toLowerCase() !== ACTA.gateway.toLowerCase()) throw new Error(`unexpected tx for ${step}: ${tx.to} on ${tx.chainId}`);
      const signed = await wallet.signTransaction({
        type: 2,
        to: tx.to,
        data: tx.data,
        chainId: Number(tx.chainId),
        nonce: nonce++,
        gasLimit: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        value: tx.value ?? 0,
      });
      const sub = await mcp('submit_gateway_tx', { signedTx: signed });
      const hash = String(sub.data?.txHash ?? sub.data?.hash ?? '');
      const label = step;
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`${label} was not confirmed:\n${sub.text.slice(0, 1200)}`);
      setupTxs.push({ label, hash });
      process.stdout.write(`${label}: ${hash}\n`);
    }
  }

  // Verify the on-chain state the agent depends on, then record it.
  const cfg = await gateway.proofTypeConfigs(ACTA.proofType);
  const checks = {
    registrarIsAgent: (await gateway.proofTypeRegistrar(ACTA.proofType)).toLowerCase() === wallet.address.toLowerCase(),
    configActive: cfg.active === true,
    ctxHash: cfg.ctxHash.toLowerCase() === CTX_HASH.toLowerCase(),
    offsets: cfg.agentIdOffset.toNumber() === ACTA.agentIdOffset && cfg.identityBindingOffset.toNumber() === ACTA.identityOffset && cfg.agentIdLittleEndian === true,
    vkAllowed: await gateway.proofTypeAllowedVkHashes(ACTA.proofType, vkHash),
    commitment: (await gateway.agentCommitments(ACTA.agentId.toString(), ACTA.proofType)).toLowerCase() === commitment.toLowerCase(),
  };
  process.stdout.write(`${JSON.stringify(checks)}\n`);
  if (Object.values(checks).some((v) => !v)) throw new Error('gateway state does not match; not writing evidence/acta.json');

  writeFileSync(
    out,
    JSON.stringify(
      {
        agentId: ACTA.agentId.toString(),
        proofType: ACTA.proofType,
        vkHash,
        commitment,
        owner: wallet.address,
        gateway: ACTA.gateway,
        registry: ACTA.registry,
        ctxHash: CTX_HASH,
        versionHash: VERSION_HASH,
        offsets: { identity: ACTA.identityOffset, agentId: ACTA.agentIdOffset, agentIdLength: ACTA.agentIdLength, littleEndian: ACTA.littleEndian },
        registrationTx: '0x72a7fa97eed4f2ea9afc53c50bc1e21107946148e6b49e3a8eac52aafd3e5876',
        pulseCommitmentTx: '0xec6618daf6d154209403d25608ac8f5eb0c64805c2ce942e091be6905105f36a',
        setupTxs,
        checkedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );
  process.stdout.write(`wrote ${out}\n`);
}

await main();
const curve = (globalThis as { curve_bn128?: { terminate: () => Promise<void> } }).curve_bn128;
if (curve) await curve.terminate();
