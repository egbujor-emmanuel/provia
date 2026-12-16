pragma circom 2.1.9;

// Provia release receipt for Acta (acta.zkverify.io), the ERC-8004 agent registry on Base Sepolia.
// Proves the SAME release policy as release_policy.circom, and binds the proof to Provia's Acta
// identity so the registry's ValidationGatewayV2 records it against agent 11372 and nobody else.
//
// Public signal order (snarkjs: outputs, then public inputs in declaration order), each encoded by
// zkVerify as 32 bytes little-endian in pubs_bytes:
//   0 nullifier   (byte offset   0)
//   1 identity    (byte offset  32)  = Poseidon(agentSecret), the gateway's identity binding
//   2 tradeId     (byte offset  64)
//   3 recipient   (byte offset  96)
//   4 priceKobo   (byte offset 128)
//   5 deadline    (byte offset 160)
//   6 claimCommit (byte offset 192)
//   7 agentId     (byte offset 224)  the gateway checks it equals the recorded agentId
include "lib/release_rules.circom";

template ReleaseReceipt() {
    // Public inputs
    signal input tradeId;
    signal input recipient;
    signal input priceKobo;
    signal input deadline;
    signal input claimCommit;
    signal input agentId;

    // Private inputs: the zkTLS-revealed payment fields, plus the agent's identity secret
    signal input paidKobo;
    signal input paidAt;
    signal input refHi;
    signal input refLo;
    signal input currency;
    signal input statusOk;
    signal input agentSecret;

    // Public outputs
    signal output nullifier;
    signal output identity;

    // Every release rule, unchanged: success, NGN, full amount, on time, bound to this trade.
    component policy = ReleasePolicy();
    policy.tradeId <== tradeId;
    policy.recipient <== recipient;
    policy.priceKobo <== priceKobo;
    policy.deadline <== deadline;
    policy.claimCommit <== claimCommit;
    policy.paidKobo <== paidKobo;
    policy.paidAt <== paidAt;
    policy.refHi <== refHi;
    policy.refLo <== refLo;
    policy.currency <== currency;
    policy.statusOk <== statusOk;
    nullifier <== policy.nullifier;

    // Only the holder of agentSecret can produce a proof that carries Provia's registered commitment.
    component id = Poseidon(1);
    id.inputs[0] <== agentSecret;
    identity <== id.out;

    // Keep agentId in the constraint system so the public signal cannot be dropped.
    signal agentIdSquared;
    agentIdSquared <== agentId * agentId;
}

component main {public [tradeId, recipient, priceKobo, deadline, claimCommit, agentId]} = ReleaseReceipt();
