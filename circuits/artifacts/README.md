# Frozen release-policy artifacts

The deployed ProviaEscrow pins vkHash 0x23abe0175caa02a03514d25fb4812e6ef5f2cee9a9f03800cafae54735446e14,
computed from verification_key.json by the zkVerify node (agent/scripts/vk-hash.mjs).
Do not regenerate these; a new setup produces a new vkHash and breaks every deployed escrow.
Trusted setup: local development ceremony (see scripts/build.sh). Production requires a multi-party ceremony.

# Acta receipt artifacts (release_receipt.*)

`release_receipt.circom` proves the same rules (shared `src/lib/release_rules.circom`) plus Acta's agent ID and
Poseidon(agentSecret). Its vkHash 0x6583a38ce979b8a7b34aa0f18bb8bc32eecc00675de2e4f9668711c5c5e00ddf is registered with Kurier
testnet and allowlisted on Acta's ValidationGatewayV2 under proofType `provia-release-v1` (evidence/acta.json).
Do not regenerate them either; a new setup needs the VK re-registered and re-allowlisted. Built by scripts/build-receipt.sh.
