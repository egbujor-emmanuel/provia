# Provia

**Crypto escrow that releases only on a verified payment proof.**

[Live site](https://provia-ten.vercel.app) · [Agent API](https://provia-ch7d.onrender.com/api/config) · [Public receipts](https://provia-ten.vercel.app/receipts) · [How it works](https://provia-ten.vercel.app/how-it-works) · [Judges, start here](JUDGES.md)

In a peer-to-peer trade, the seller of crypto usually releases it after looking at a payment alert, and alerts are easy to fake. Provia removes that step. The crypto waits in a contract. The agent proves what the payment processor's own API returned (zkTLS), proves the trade rules hold (Groth16, verified on zkVerify), and the contract checks zkVerify's attestation before paying out. No model, person or picture decides.

Built for the zkVerify Agent Games (Wildcard track).

## Try it in two minutes, no wallet

| Step | What to do | What you should see |
|---|---|---|
| 1 | Open [provia-ten.vercel.app](https://provia-ten.vercel.app) | Live Base Sepolia block height, the escrow address and the agent's latest receipt along the bottom |
| 2 | Click **Try a forged payment** | A real trade is locked on Base Sepolia, then refused within seconds with `NO_PAYMENT_AT_PSP`. No funds move |
| 3 | In the attack lab, run **Short payment**, **Someone else's payment**, **Replay** | Refused with `AMOUNT_SHORT`, `TRADE_MISMATCH`, `REF_REUSED` |
| 4 | Run **Honest buyer** | Paid on Base Sepolia in 1 to 4 minutes (the wait is zkVerify's aggregation reaching Base Sepolia). The receipt links the lock, both zkVerify transactions and the release |
| 5 | Open any receipt | Every step, its timing, and links to Basescan and zkVerify Subscan |

Or from a terminal, against the live agent:

```bash
curl -X POST https://provia-ch7d.onrender.com/api/demo/forged-screenshot
# → {"receiptId":"…","tradeId":"…"}
curl https://provia-ch7d.onrender.com/api/receipts/<receiptId>
```

Check every public claim yourself, without keys:

```bash
npm ci && npm run evidence:verify   # 19 on-chain and receipt checks
```

## What happens in a release

```
seller locks USDC ──► ProviaEscrow (Base Sepolia)
buyer pays fiat ───► payment processor (Paystack test mode; trade id in metadata)
buyer: "I've paid, ref X" ─► agent
   1. reads the trade from the escrow; refuses if not locked
   2. parses the reference from the buyer's words (deterministic, no model)
   3. nullifier = Poseidon(reference); refuses if already used
   4. zkTLS (Reclaim): proves the processor's verify response: status, amount, currency, paid_at, trade id
      → verified with Reclaim's official verifier against Reclaim's published attestor set
   5. release policy in code; refuses with a typed code on any mismatch
   6. Groth16 proof of release_policy.circom (same rules, binding the zkTLS fields via claimCommit)
   7. Kurier → zkVerify mainnet (finality)  and  zkVerify testnet → aggregated to Base Sepolia
   8. ProviaEscrow.release(): rebuilds the leaf from its own trade data + vkHash,
      calls verifyProofAggregation on the zkVerify proxy, burns the nullifier, pays the recorded buyer
```

Any error, timeout or mismatch ends in a refusal. The escrow is never asked to release unless every step passed.

## Why zkVerify is essential, and what is trusted

The contract never takes a picture or a person's word. It pays only when zkVerify attests a Groth16 proof whose public inputs the contract recomputes itself: trade id, recipient, price, deadline, the one-time nullifier and the claim commitment. No attested proof, no release.

The trust split is explicit:

| Who | Checks |
|---|---|
| The agent (the only address allowed to call `release`) | The zkTLS proof of the payment processor's response, verified with Reclaim's official verifier against Reclaim's published attestors, before it proves anything |
| The Groth16 circuit, verified on zkVerify | Payment succeeded, trade currency, paid ≥ price, paid before the deadline, bound to this trade and buyer; `claimCommit` ties the proof to the zkTLS-revealed fields |
| `ProviaEscrow`, on-chain | zkVerify's aggregation for the leaf it rebuilds itself, the recipient, the price, the deadline, the nullifier (one payment, one release), the aggregation domain, and that the caller is the agent |

So even the agent cannot pay a different address, accept a lower price or a late payment, or use one payment twice. The agent is trusted for one thing only: that the zkTLS proof it checked was valid.

## Proof it runs

A live honest trade on the current escrow ([receipt](https://provia-ch7d.onrender.com/api/receipts/0b660521-cecc-41a1-adb8-931c0ec005a4)):

| Step | Link |
|---|---|
| Lock 0.05 test USDC | [Basescan](https://sepolia.basescan.org/tx/0x097c4084cba8497ee58797c8eb7f4d1542b21680a973941f9a407c9ae9725792) |
| Groth16 proof verified on zkVerify mainnet | [Subscan](https://zkverify.subscan.io/extrinsic/0x63b3962731b091746017fb4a80c5d2180ccd9f29d86dc4d0f3d0eef38c2929b1) |
| Verified and aggregated on zkVerify testnet (aggregation 67287) | [Subscan](https://zkverify-testnet.subscan.io/extrinsic/0x6ba14ea7701a6e4a6a075d509f5e20c367f05511abfb1cec371b1096f9af55d8) |
| Escrow release to the buyer (sent by the agent) | [Basescan](https://sepolia.basescan.org/tx/0x19ff297143d46eece014b0fbc37b962265ab43de5fde14496cc7b27879ca27cb) |

All four attacks were refused on the same escrow; their receipts are in [evidence/claims.json](evidence/claims.json). An earlier escrow (`0x2786…9a26`, before the agent-only release fix) is recorded in `evidence/deployment-base-sepolia-v1.json`.

| Contract | Address |
|---|---|
| ProviaEscrow (Base Sepolia) | [`0x92C4a650CB874cB5d450765CEA619c3Dc49aeC79`](https://sepolia.basescan.org/address/0x92C4a650CB874cB5d450765CEA619c3Dc49aeC79) |
| zkVerify proxy (Base Sepolia) | `0x0807C544D38aE7729f8798388d89Be6502A1e8A8` |
| Release-policy vkHash (registered on Kurier testnet and mainnet) | `0x23abe0175caa02a03514d25fb4812e6ef5f2cee9a9f03800cafae54735446e14` |

## Listed on Acta, with a receipt for every release

Provia is registered on [Acta](https://acta.zkverify.io/agent/0x2c6c?network=sepolia), zkVerify's ERC-8004 agent registry, as **agent 11372** on Base Sepolia ([registration](https://sepolia.basescan.org/tx/0x72a7fa97eed4f2ea9afc53c50bc1e21107946148e6b49e3a8eac52aafd3e5876)). Pulse uptime monitoring is enrolled.

After each release, the agent proves `circuits/src/release_receipt.circom`. It enforces the same rules as the escrow circuit (both include `lib/release_rules.circom`), with Acta's agent ID and `Poseidon(agentSecret)` as extra public signals. The agent verifies that proof on zkVerify, aggregates it to Base Sepolia, and records it through Acta's `ValidationGatewayV2` under proof type `provia-release-v1`. The gateway rebuilds the zkVerify leaf from the raw public signals, checks the agent ID and identity commitment Provia registered, and checks the aggregation on-chain. The receipt step on each release links to the result.

| Step | Proof |
|---|---|
| Claim proof type `provia-release-v1` | [Basescan](https://sepolia.basescan.org/tx/0x5b052bd392a8a1ecbd5ee25f379a11c8f40048a4f09c9ea8acacd314f6e85e9b) |
| Allowlist the receipt VK `0x6583…0ddf` (Kurier testnet) | [Basescan](https://sepolia.basescan.org/tx/0x2fbe650eead16fa0b528ecd517ef69dafb80837079354c28329522c730b14727) |
| Register the identity commitment for agent 11372 | [Basescan](https://sepolia.basescan.org/tx/0xab0767f1efbbda3e72ede519c3810092746751146c7211e0d270a9e3f770ff41) |
| First release receipt (Acta validation 63127) | [Basescan](https://sepolia.basescan.org/tx/0x48dbac98ff9401be811974710eb17e80d5e87f99de4919946a1cba0afa587665) |
| Backfilled release receipts (validations 63128, 63129, 63130) | [63128](https://sepolia.basescan.org/tx/0xef79cf8c45c27d66ddf796a0581fdb65ed999370f0ba9b02625516d59756a2f1) · [63129](https://sepolia.basescan.org/tx/0x703a2360399f7c1098fe412e5ed7106414d4c12077c5fba2cb591b7fcf7b9c48) · [63130](https://sepolia.basescan.org/tx/0x52a6c076ff349b06ceedcf3b44b6148eb100835428310b24a204b7fcad66aeb4) |

Only releases are recorded: the deployed gateway writes `passed=true` for every validation, so a refusal recorded there would read as a pass. Refusals stay on Provia's own receipts. Earlier releases were backfilled with `agent/scripts/acta-backfill.ts`, which rebuilds each input from the zkTLS-revealed fields. It records nothing unless the rebuilt `claimCommit` equals the original escrow proof's and the trade is `Released` on-chain; the results are in `evidence/acta-backfill.json`. Setup: `agent/scripts/acta-setup.ts`, with the result in `evidence/acta.json`.

## Tests

`npm run verify` runs the agent typecheck and 75 tests: 19 circuit, 13 contract, 43 agent. Each attack class has a named test at every layer; see [THREAT_MODEL.md](THREAT_MODEL.md).

## Repository

| Path | What |
|---|---|
| `circuits/` | `release_policy.circom` (escrow) and `release_receipt.circom` (Acta), sharing `lib/release_rules.circom`; Groth16/BN128 artifacts |
| `contracts/` | `ProviaEscrow.sol` (Hardhat) |
| `agent/` | Node/TypeScript agent: trade API, release pipeline, zkTLS, prover, Kurier, Agent Games endpoint |
| `web/` | Next.js site: live escrow data, the truth lens, attack lab, receipts |
| `evidence/` | Deployment, spike results, live runs, `claims.json` |

For agents and AI judges: [`/llms.txt`](https://provia-ten.vercel.app/llms.txt), [`/api/openapi.json`](https://provia-ten.vercel.app/api/openapi.json). The zkVerify Agent Games endpoint is `POST https://provia-ch7d.onrender.com/agent` (HMAC-SHA256 over the raw body).

More: [JUDGES.md](JUDGES.md) · [THREAT_MODEL.md](THREAT_MODEL.md) · [REPRODUCE.md](REPRODUCE.md) · [SUBMISSION.md](SUBMISSION.md)
