// Base Sepolia access to the deployed ProviaEscrow and test USDC (ethers v5).
// Every write is simulated first (callStatic) so a revert surfaces as a typed reason, not a lost fee.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ethers } from 'ethers';
import type { AggregationAttestation } from './kurier.ts';
import type { ActaValidationParams } from './acta.ts';

const deploymentPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evidence', 'deployment-base-sepolia.json');
export const DEPLOYMENT = JSON.parse(readFileSync(deploymentPath, 'utf8')) as {
  address: string;
  chainId: number;
  constructor: { zkVerify: string; vkHash: string; token: string };
};

export const BASE_SEPOLIA_RPC = 'https://sepolia.base.org';
export const BASESCAN = 'https://sepolia.basescan.org';
export const USDC_DECIMALS = 6;

const ESCROW_ABI = [
  'function trades(uint256) view returns (address seller, address recipient, uint256 tokenAmount, uint64 priceKobo, uint64 deadline, uint8 state)',
  'function nullifierUsed(uint256) view returns (bool)',
  'function lock(uint256 tradeId, address recipient, uint256 tokenAmount, uint64 priceKobo, uint64 deadline)',
  'function release(uint256 tradeId, uint256 nullifier, uint256 claimCommit, (uint256 domainId, uint256 aggregationId, bytes32[] merklePath, uint256 leafCount, uint256 index) att)',
  'function refund(uint256 tradeId)',
  'function statementLeaf(uint256,uint256,uint256,uint256,uint256,uint256) view returns (bytes32)',
  'error TradeExists()',
  'error InvalidTrade()',
  'error TradeNotLocked()',
  'error NotSeller()',
  'error DeadlinePassed()',
  'error DeadlineNotReached()',
  'error NullifierReused()',
  'error InputOutOfField()',
  'error ProofNotAttested()',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
];

const GATEWAY_ABI = [
  'function protocolFee() view returns (uint256)',
  'function recordValidation((uint256 agentId, string proofType, bytes32 zkVerifyTxHash, bytes32 zkVerifyBlockHash, uint256 domainId, uint256 attestationId, bytes32 leaf, bytes32[] merklePath, uint256 leafCount, uint256 index, bytes pubsBytes, bytes32 vkHash, bytes32 versionHash) p) payable returns (uint256)',
  'event AgentValidationRecorded(uint256 indexed agentId, uint256 indexed validationId, string proofType, uint256 attestationId, bytes32 leaf, bytes32 zkVerifyTxHash, bytes32 zkVerifyBlockHash)',
];
/** The gateway rejects a proof whose aggregation root has not yet been relayed to Base Sepolia. */
const NOT_RELAYED = 'Attestation verification failed';
const ACTA_ATTEMPTS = 15;
const ACTA_RETRY_MS = 20_000;

export const TRADE_STATES = ['None', 'Locked', 'Released', 'Refunded'] as const;
export type TradeState = (typeof TRADE_STATES)[number];

export interface OnchainTrade {
  readonly tradeId: bigint;
  readonly seller: string;
  readonly recipient: string;
  readonly tokenAmount: bigint;
  readonly priceKobo: bigint;
  readonly deadline: bigint;
  readonly state: TradeState;
}

export interface TxReceipt {
  readonly hash: string;
  readonly block: number;
  readonly url: string;
}

const escrowInterface = new ethers.utils.Interface(ESCROW_ABI);

/** Maps a revert to the escrow's custom error name, or a short message. */
export function revertReason(error: unknown): string {
  const e = error as { error?: { data?: string }; data?: string; reason?: string; message?: string };
  const data = e?.error?.data ?? e?.data;
  if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
    try {
      return escrowInterface.parseError(data).name;
    } catch {
      /* fall through */
    }
  }
  return e?.reason ?? (e?.message ?? String(error)).slice(0, 160);
}

export class Chain {
  readonly provider: ethers.providers.JsonRpcProvider;
  readonly escrow: ethers.Contract;
  readonly usdc: ethers.Contract;
  readonly #signer: ethers.Wallet | null;

  constructor(privateKey?: string, rpcUrl: string = BASE_SEPOLIA_RPC) {
    this.provider = new ethers.providers.JsonRpcProvider(rpcUrl, DEPLOYMENT.chainId);
    this.#signer = privateKey ? new ethers.Wallet(privateKey, this.provider) : null;
    const runner = this.#signer ?? this.provider;
    this.escrow = new ethers.Contract(DEPLOYMENT.address, ESCROW_ABI, runner);
    this.usdc = new ethers.Contract(DEPLOYMENT.constructor.token, ERC20_ABI, runner);
  }

  get signerAddress(): string | null {
    return this.#signer?.address ?? null;
  }

  async getTrade(tradeId: bigint): Promise<OnchainTrade> {
    const t = await this.escrow.trades(tradeId.toString());
    return {
      tradeId,
      seller: t.seller,
      recipient: t.recipient,
      tokenAmount: BigInt(t.tokenAmount.toString()),
      priceKobo: BigInt(t.priceKobo.toString()),
      deadline: BigInt(t.deadline.toString()),
      state: TRADE_STATES[Number(t.state)] ?? 'None',
    };
  }

  async isNullifierUsed(nullifier: bigint): Promise<boolean> {
    return this.escrow.nullifierUsed(nullifier.toString());
  }

  async usdcBalance(address: string): Promise<bigint> {
    return BigInt((await this.usdc.balanceOf(address)).toString());
  }

  async latestTimestamp(): Promise<bigint> {
    return BigInt((await this.provider.getBlock('latest')).timestamp);
  }

  #requireSigner(): ethers.Wallet {
    if (!this.#signer) throw new Error('no signer configured (DEPLOYER_PRIVATE_KEY)');
    return this.#signer;
  }

  /**
   * EIP-1559 fees from the network's real price. ethers v5 otherwise adds a 1.5 gwei tip and
   * reserves maxFee × gas up front, which on Base Sepolia (~0.006 gwei) is ~250× the real cost.
   */
  async #fees(): Promise<{ maxFeePerGas: ethers.BigNumber; maxPriorityFeePerGas: ethers.BigNumber }> {
    const block = await this.provider.getBlock('latest');
    const base = block.baseFeePerGas ?? (await this.provider.getGasPrice());
    const tip = ethers.utils.parseUnits('0.002', 'gwei');
    return { maxFeePerGas: base.mul(3).add(tip), maxPriorityFeePerGas: tip };
  }

  async #send(tx: Promise<ethers.ContractTransaction>): Promise<TxReceipt> {
    const sent = await tx;
    const mined = await sent.wait(1);
    return { hash: mined.transactionHash, block: mined.blockNumber, url: `${BASESCAN}/tx/${mined.transactionHash}` };
  }

  /** Seller side: approve (if needed) and lock test USDC for a trade. */
  async lock(args: { tradeId: bigint; recipient: string; tokenAmount: bigint; priceKobo: bigint; deadline: bigint }): Promise<TxReceipt> {
    const signer = this.#requireSigner();
    const allowance = BigInt((await this.usdc.allowance(signer.address, DEPLOYMENT.address)).toString());
    if (allowance < args.tokenAmount) {
      await this.#send(this.usdc.approve(DEPLOYMENT.address, ethers.constants.MaxUint256, await this.#fees()));
    }
    const params = [args.tradeId.toString(), args.recipient, args.tokenAmount.toString(), args.priceKobo.toString(), args.deadline.toString()] as const;
    try {
      await this.escrow.callStatic.lock(...params);
    } catch (e) {
      throw new Error(`lock would revert: ${revertReason(e)}`);
    }
    return this.#send(this.escrow.lock(...params, await this.#fees()));
  }

  /** Seller reclaims an unreleased trade after its deadline. Simulated before sending. */
  async refund(tradeId: bigint): Promise<TxReceipt> {
    this.#requireSigner();
    try {
      await this.escrow.callStatic.refund(tradeId.toString());
    } catch (e) {
      throw new Error(`refund would revert: ${revertReason(e)}`);
    }
    return this.#send(this.escrow.refund(tradeId.toString(), await this.#fees()));
  }

  /** Anyone may release; funds can only go to the recorded recipient. Simulated before sending. */
  async release(tradeId: bigint, nullifier: bigint, claimCommit: bigint, att: AggregationAttestation): Promise<TxReceipt> {
    this.#requireSigner();
    const attTuple = {
      domainId: att.domainId.toString(),
      aggregationId: att.aggregationId.toString(),
      merklePath: att.merklePath,
      leafCount: att.leafCount.toString(),
      index: att.index.toString(),
    };
    const params = [tradeId.toString(), nullifier.toString(), claimCommit.toString(), attTuple] as const;
    try {
      await this.escrow.callStatic.release(...params);
    } catch (e) {
      throw new Error(`release would revert: ${revertReason(e)}`);
    }
    return this.#send(this.escrow.release(...params, await this.#fees()));
  }

  /**
   * Read-only: simulates recordValidation until the gateway would accept it, retrying while the aggregation
   * root is still being relayed to Base Sepolia. Holds no write lock, so other trades are never delayed.
   */
  async waitActaReady(
    gateway: string,
    p: ActaValidationParams,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ): Promise<void> {
    const contract = new ethers.Contract(gateway, GATEWAY_ABI, this.#requireSigner());
    const fee = await contract.protocolFee();
    const args = { ...p, merklePath: [...p.merklePath] };
    for (let attempt = 1; ; attempt++) {
      try {
        await contract.callStatic.recordValidation(args, { value: fee });
        return;
      } catch (e) {
        const reason = (e as { reason?: string }).reason ?? (e as Error).message;
        if (!reason.includes(NOT_RELAYED) || attempt >= ACTA_ATTEMPTS) throw new Error(`recordValidation would revert: ${reason.slice(0, 160)}`);
        await sleep(ACTA_RETRY_MS);
      }
    }
  }

  /** Sends recordValidation with the exact protocol fee (the gateway rejects over- and under-payment). Simulated first. */
  async sendActaValidation(gateway: string, p: ActaValidationParams): Promise<TxReceipt & { validationId: string | null }> {
    const contract = new ethers.Contract(gateway, GATEWAY_ABI, this.#requireSigner());
    const fee = await contract.protocolFee();
    const args = { ...p, merklePath: [...p.merklePath] };
    try {
      await contract.callStatic.recordValidation(args, { value: fee });
    } catch (e) {
      throw new Error(`recordValidation would revert: ${revertReason(e)}`);
    }
    const sent = await contract.recordValidation(args, { value: fee, ...(await this.#fees()) });
    const mined = await sent.wait(1);
    const event = mined.events?.find((ev: ethers.Event) => ev.event === 'AgentValidationRecorded');
    const validationId = event?.args?.validationId ? event.args.validationId.toString() : null;
    return { hash: mined.transactionHash, block: mined.blockNumber, url: `${BASESCAN}/tx/${mined.transactionHash}`, validationId };
  }

  /** Wait, then send: for single-writer scripts (backfill) that have no shared write queue. */
  async recordActaValidation(gateway: string, p: ActaValidationParams): Promise<TxReceipt & { validationId: string | null }> {
    await this.waitActaReady(gateway, p);
    return this.sendActaValidation(gateway, p);
  }
}
