// Records Provia's past releases on Acta (one ValidationGatewayV2 receipt per release).
// For each released receipt in the durable store it rebuilds the circuit input from the zkTLS-revealed fields,
// refuses unless (a) the rebuilt claimCommit equals the one in the original escrow proof and (b) the trade is
// Released on-chain, then proves release_receipt.circom and records it. Progress is kept in
// evidence/acta-backfill.json so a receipt is never recorded twice.
// Usage: node --env-file=.env agent/scripts/acta-backfill.ts [--list] [--limit N]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { HfReceiptMirror } from '../src/hf-store.ts';
import { Chain } from '../src/chain.ts';
import { KurierClient, AGGREGATION_DOMAIN, BASE_SEPOLIA_CHAIN_ID } from '../src/kurier.ts';
import { buildCircuitInput } from '../src/circuit-input.ts';
import { ACTA, loadActaSetup, deriveAgentSecret, recordOnActa } from '../src/acta.ts';
import type { Receipt } from '../src/receipts.ts';
import type { PaymentClaim, Trade } from '../src/policy.ts';

const env = process.env;
const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const limitArg = args.indexOf('--limit');
const limit = limitArg >= 0 ? Number(args[limitArg + 1]) : Infinity;
const progressPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evidence', 'acta-backfill.json');

interface Recorded { receiptId: string; tradeId: string; validationId: string | null; txHash: string; zkVerifyTxHash: string; attestationId: string; recordedAt: string }
const progress: Recorded[] = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, 'utf8')) : [];
const save = () => writeFileSync(progressPath, JSON.stringify(progress, null, 2) + '\n');

/** Rebuilds the release's trade and zkTLS claim from its receipt, or explains why it cannot. */
function fromReceipt(r: Receipt): { trade: Trade; claim: PaymentClaim; claimCommit: string } | string {
  const t = r.steps.find((s) => s.key === 'trade')?.data as Record<string, string> | undefined;
  const z = (r.steps.find((s) => s.key === 'zktls')?.data as { revealed?: Record<string, string> } | undefined)?.revealed;
  const g = r.steps.find((s) => s.key === 'groth16')?.data as { claimCommit?: string } | undefined;
  if (!t || !z || !g?.claimCommit) return 'missing trade, zkTLS or groth16 data';
  return {
    trade: { tradeId: BigInt(r.tradeId), recipient: t.recipient, priceKobo: BigInt(t.priceKobo), deadline: BigInt(t.deadline), locked: true },
    claim: { status: z.status, amountKobo: BigInt(z.amountKobo), currency: z.currency, paidAt: BigInt(z.paidAt), reference: z.reference, tradeId: BigInt(z.tradeId) },
    claimCommit: g.claimCommit,
  };
}

async function main(): Promise<void> {
  if (!env.HF_TOKEN || !env.DEPLOYER_PRIVATE_KEY || !env.KURIER_API_KEY_TESTNET) throw new Error('HF_TOKEN, DEPLOYER_PRIVATE_KEY and KURIER_API_KEY_TESTNET are required');
  const setup = loadActaSetup();
  if (!setup) throw new Error('evidence/acta.json missing: run agent/scripts/acta-setup.ts first');
  const mirror = new HfReceiptMirror(env.HF_RECEIPTS_REPO ?? 'Attrito/provia-receipts', env.HF_TOKEN);
  const released = (await mirror.loadAll()).filter((r) => r.outcome === 'released').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const done = new Set(progress.map((p) => p.receiptId));
  process.stdout.write(`${released.length} released receipts, ${done.size} already on Acta\n`);

  const chain = new Chain(env.DEPLOYER_PRIVATE_KEY);
  const kurier = new KurierClient('testnet', env.KURIER_API_KEY_TESTNET);
  const secret = deriveAgentSecret(env.DEPLOYER_PRIVATE_KEY);
  let recorded = 0;
  for (const r of released) {
    if (done.has(r.id)) continue;
    const parsed = fromReceipt(r);
    if (typeof parsed === 'string') {
      process.stdout.write(`skip ${r.id} (trade ${r.tradeId}): ${parsed}\n`);
      continue;
    }
    const input = await buildCircuitInput(parsed.trade, parsed.claim);
    if (input.claimCommit.toString() !== parsed.claimCommit) {
      process.stdout.write(`skip ${r.id}: rebuilt claimCommit differs from the escrow proof\n`);
      continue;
    }
    const state = (await chain.getTrade(parsed.trade.tradeId)).state;
    if (state !== 'Released') {
      process.stdout.write(`skip ${r.id}: trade ${r.tradeId} is ${state} on-chain\n`);
      continue;
    }
    if (listOnly) {
      process.stdout.write(`would record ${r.id} trade ${r.tradeId} (${r.createdAt})\n`);
      continue;
    }
    if (recorded >= limit) break;
    process.stdout.write(`recording ${r.id} trade ${r.tradeId}\n`);
    const res = await recordOnActa(
      {
        setup,
        secret,
        kurier,
        domainId: AGGREGATION_DOMAIN.baseSepolia,
        chainId: BASE_SEPOLIA_CHAIN_ID,
        record: (p) => chain.recordActaValidation(ACTA.gateway, p),
        onStatus: (text) => process.stdout.write(`  ${text}\n`),
      },
      input,
    );
    progress.push({ receiptId: r.id, tradeId: r.tradeId, validationId: res.validationId, txHash: res.txHash, zkVerifyTxHash: res.zkVerifyTxHash, attestationId: res.attestationId, recordedAt: new Date().toISOString() });
    save();
    recorded++;
    process.stdout.write(`  recorded: validation ${res.validationId} ${res.url}\n`);
  }
}

try {
  await main();
} finally {
  const curve = (globalThis as { curve_bn128?: { terminate: () => Promise<void> } }).curve_bn128;
  if (curve) await curve.terminate();
}
