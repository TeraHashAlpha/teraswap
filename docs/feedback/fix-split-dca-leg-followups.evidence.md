# Evidence tables: fix/split-dca-leg-followups (goal 168)

The feedback file beside this one (`fix-split-dca-leg-followups.md`) is the summary; these are the tables behind it.

## §1 Commit 1: what public Base nodes print for a SwapFailed revert (measured 2026-12-12)

Script: `contracts/order-engine/executor/measure-swapfailed-node.mjs` (read-only JSON-RPC, stdout only). An `eth_call` and an
`eth_estimateGas` from a derived address to a derived fresh address whose code (a state override: a 14-byte prelude that
CODECOPYs the payload and REVERTs with it) reverts with:

| Payload | What it is | Bytes |
|---|---|---|
| A | `SwapFailed(bytes)` around `Error("ERC20: transfer amount exceeds balance")`: the router's require text | 228 |
| B | `SwapFailed(bytes)` around the raw UTF-8 bytes of the same text: a router reverting with raw text | 132 |
| P | `Error("ERC20: transfer amount exceeds balance")` alone: positive control (a node decodes Error(string)) | 132 |
| N | `InsufficientBalance()`: negative control (no text at all) | 4 |

The script's own header lines (run 2), verbatim (selectors computed from their signatures, never typed):

```
target 0x67e75d19eb3c76992fc8f2b724eb23dcdb58630a (20 bytes), from 0x24fa16e7778b89f329c3641074bc9a184deef186 (20 bytes)
payload A swapfailed(Error(string)): 228 bytes, selector 0xff9fa595, code = 14-byte prelude + payload
payload B swapfailed(raw utf-8): 132 bytes, selector 0xff9fa595, code = 14-byte prelude + payload
payload P error(string) alone: 132 bytes, selector 0x08c379a0, code = 14-byte prelude + payload
payload N InsufficientBalance(): 4 bytes, selector 0xf4d678b8, code = 14-byte prelude + payload
selectors: SwapFailed(bytes) 0xff9fa595, Error(string) 0x08c379a0, InsufficientBalance() 0xf4d678b8
```

### Run 2: every answer (eth_call and eth_estimateGas gave the same code, message and data on every node)

| Endpoint | `web3_clientVersion` | A: message | B: message | P: message | N: message | data = planted (computed), 8 answers |
|---|---|---|---|---|---|---|
| mainnet.base.org | reth/v2.5.2-9e380dd/…/base/v1.5.6 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| base-rpc.publicnode.com | reth/v2.8.1-2b20e42/…/base/v1.7.0 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| base.drpc.org | Geth/v10.0.0/drpc (the provider's own label) | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |
| 1rpc.io/base | reth/v2.5.2-9e380dd/…/base/v1.5.6 | `execution reverted` | `execution reverted` | `execution reverted: ERC20: transfer amount exceeds balance` | `execution reverted` | 8 of 8 |

Every answer: JSON-RPC code 3. Data lengths printed against the planted length: A 228/228, B 132/132, P 132/132, N 4/4.

viem's own error (a `CallExecutionError` from `publicClient.call` with the same state override) through origin/main's
`unfundedCauseOf` (leg-unfunded.js at 08c697db), per node, identical on all four:

| Payload | viem `details` | `unfundedCauseOf` |
|---|---|---|
| A | `execution reverted` | `null` |
| B | `execution reverted` | `null` |
| P | `execution reverted: ERC20: transfer amount exceeds balance` | `"balance"` |
| N | `execution reverted` | `"balance"` |

### Run 1
Same table, with one exception: 1rpc.io/base answered eth_call for payload A with an error object that had neither `code` nor
`message` (the script did not print its raw text then; it was changed to print such an object, and run 2 had none). Its
eth_estimateGas for A answered as the table above.

### Answer
No node printed the router's words in its message, for either SwapFailed shape: 16 SwapFailed answers per run (4 nodes, A and
B, eth_call and eth_estimateGas), 31 of the 32 with message `execution reverted` and the planted data, the 32nd the malformed
answer above. The 8 answers per run that named the text were all the positive control P (counted per payload from the log). A122b's own runs: anvil 1.5.1 printed it for B only. R2-1 is not reachable through these four
production-like endpoints, and commit 2 makes the rule independent of what any node prints.
