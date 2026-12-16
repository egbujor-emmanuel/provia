pragma circom 2.1.9;

// The rules live in lib/release_rules.circom so the Acta receipt circuit proves exactly the same policy.
// Compiles to the same R1CS as before the split (checked against SHA256SUMS); the artifacts stay frozen.
include "lib/release_rules.circom";

component main {public [tradeId, recipient, priceKobo, deadline, claimCommit]} = ReleasePolicy();
