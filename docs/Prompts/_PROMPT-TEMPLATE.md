# _PROMPT-TEMPLATE — Architect → Code-Agent prompt format (canonical)

> **What this is.** The standard shape of every Architect prompt in `docs/Prompts/`, plus the TeraSwap invariants that
> keep prompts accurate. This file is the *reference* — the **`/goal` paste itself always stays ≤ 4000 chars** and pulls
> in **only the facts relevant to that task**. Purpose: minimum credit burn, right-sized model, correct guardrails.
> PT-PT to the owner; **EN in every prompt/goal**. Updated 2026-09-23 per Anthropic's Opus 5.5 guidance (https://claude.dev/blog/getting-the-most-out-of-opus-5-5/); goal format revised 2026-12-22 (§1, §1a, §1b, §4).

---

## 0. Pick the MODEL + EFFORT first — the biggest cost lever

Decide this **before** writing the `/goal`. Match the tier to the work; never default to the top.

| Task | Model | Effort |
|---|---|---|
| read-only **recon / reconciliation** vs `origin/main`, investigation report, grep-and-report, **doc/index refresh**, reference/link fixes, mechanical find-replace | **Haiku** | low |
| standard implementation: **frontend, API route, adapter, tests**, bounded refactor, chore across a few files | **Sonnet** | medium |
| **fund-flow, contract/Solidity, keeper/signer, gate logic**, ADR/design authoring, security reasoning, **Auditor pass on anything touching funds** | **Opus** | high |

**Effort dial:** `low` = mechanical/deterministic · `medium` = normal implementation · `high` = only when a wrong answer
costs **funds or security**. Tier the **Auditor and recon** too (recon → Haiku; Auditor on docs → Sonnet; Auditor on
fund-flow/contract → Opus).

The Architect names the model beside the goal when handing it to the owner; the owner sets it with `/model` before
`/goal`. The CONTROL line of a Claude Code goal never names a model (a goal dispatched to Grok does: §7).

**Cost checklist on every `/goal`:** model+effort matched · a short start list (§1a) · `NO CI polling` ·
`FEEDBACK ≤ 1 screen` · batched with siblings, parallel only on disjoint files · parallel → own git worktree · fan-out
only for broad tasks.

---

## 1. The CONTROL header — first line of EVERY `/goal`

```
CONTROL: NO CI polling (push + report, don't watch) · FEEDBACK <= 1 screen · Exit = <one testable sentence>.
```

An audit adds `READ-ONLY` to that line and says that the report is the exit on `ANY verdict`.

Do not repeat in a goal what every agent already reads in `CLAUDE.md`: the local-run rules ("Local runs on the owner's
Mac"), when to stop (rule #15), credentials (rule #13), signing (rule #12), PRs, alerts and secrets. They hold whether or
not the goal says so:

NEVER invoke credential helpers or read the keychain (git credential-*, security find-*) for any purpose; if an action needs auth the session lacks, report the manual step and stop.

---

## 1a. What a goal contains

| Part | What it says |
|---|---|
| **Problem** | what is wrong or missing, with its evidence: PR number, finding id, `file:line`, measurement |
| **Outcome** | what must be true afterwards |
| **Proof** | what the agent must produce to show it: commands and output, named tests, a measurement |
| **Must not change** | behaviour, files or rules that stay as they are |
| **Start with** | the files to read first |
| **Time budget** | see below |
| **Exit** | §1b |

A goal does not prescribe steps or commit boundaries. **One exception:** fund-flow, contract, keeper/signer and gate
changes keep **numbered requirements and named tests**, one commit per requirement.

- **Reading.** Start with the files the task lists. Read further when the task needs it, and list what you read beyond
  them at the end of the report. Never read `.env*` files, keys or credential stores, listed or not.
- **Plan.** Every goal says: "Before starting, write your plan in one or two sentences in the report."
- **Time budget.** "Aim for about N minutes; if you pass it, report where you are and stop." The goal's own number wins:

| Agent | Default N |
|---|---|
| recon | 20 |
| implementer | 60 |
| auditor | 90 |

Example (an implementation goal; the PR, function and file names are placeholders):

```
CONTROL: NO CI polling (push + report, don't watch) · FEEDBACK <= 1 screen · Exit = branch fix/example pushed + compare link + report printed.

PROBLEM. Since PR #NNN the Orders tab shows a cancelled order as active until reload (finding X-1, src/path/file.ts:NN).
OUTCOME. A cancelled order leaves the active list within one poll, on Ethereum, Base and Arbitrum.
PROOF. A test that fails on main and passes on the branch; scripts/agent-verify.sh once, on the last commit.
MUST NOT CHANGE. The cancel transaction and the order status names.
START WITH. src/path/file.ts and its test.
Before starting, write your plan in one or two sentences in the report. Aim for about 60 minutes; if you pass it, report where you are and stop.
```

---

## 1b. Finish line — explicit exit condition in the CONTROL line

Every goal states `Exit = <one testable sentence>` in the CONTROL line itself (e.g., `Exit = branch pushed + compare link reported`). Never use "PR open" or "CI green" as exit conditions — rule #14 forbids both. A testable exit condition is verifiable at the moment the agent completes work, not something that requires the owner to act first or wait for external systems.

Exit is reached when the deliverable exists and the report is printed. Anything that departed from the goal (an extra read, a step that could not run, a check skipped and why) goes in the report under "Deviations". A disclosed deviation is a finished report, never a reason to keep working or to hold the goal open.

---

## 1c. What NOT to write in the `/goal` itself

Never write "think carefully", "step by step", "explain your reasoning", or other prose that asks the agent to reproduce its reasoning. The session's effort setting (§0) controls reasoning depth. In `/goal` text, ask for EVIDENCE: commands and their output, file:line citations, commit hashes, sha256 digests. Make the work verifiable.

---

## 2. Auditor gating (decide up front, in the blockquote)

- **fund-flow / gate / signer / contract** → flag **→ Auditor**; PR **UNMERGED until 0C/0H**.
- **contract change** → 0C/0H **+ 48h timelock + migration + runbook**; **never deploy un-audited**.
- **display / docs / read-only / frontend-only** → **no Auditor**.
- **gate-adjacent but strictly tightening** (e.g. threading `chainId` into a value gate) → **Auditor note** (can ride a
  future review).
- **Auditor scope > ~15 files:** split by module into subagents, each returning C/H/M/L with file:line; the parent
  re-verifies every C and H itself before reporting. **For recon goals with several questions:** answer each question
  once; later questions reuse earlier answers, never re-derive.

---

## 3. TeraSwap invariants & facts

*(Reference — pull only what the task needs into the `/goal`, keep it ≤ 4000.)*

- **What/where.** Permissionless, no-KYC meta-aggregator, 0.1% fee. **LIVE on Ethereum mainnet, Base and Arbitrum
  One.** 12 registered adapters, 4 in `DISABLED_SOURCES` (`src/lib/constants.ts`) → 8 live sources.
- **Contracts** (Solidity 0.8.28, Foundry). Addresses come only from the Contracts table in `docs/DEPLOYMENTS.md`,
  always qualified by chain: one address is a different contract per chain. `0xeFC3…f130` is the mainnet
  `OrderExecutor` v2 but the `FeeCollector` on Base and Arbitrum (swap fns only, **no** `executeOrder`) — **BaseScan
  mislabels it "OrderExecutor"**; env `NEXT_PUBLIC_BASE_FEE_COLLECTOR=0xeFC3…f130`. Base and Arbitrum each have an
  `OrderExecutor V3` (oracle floor) row; for whether it is operational, read its "Verified facts" column **and** the
  dated notes above the table (the 2026-11-13 note supersedes the Arbitrum row's "NOT operational").
- **Chain-awareness = the #1 historical root cause.** Most past bugs = a path not chain-aware (RPC URL, price feeds,
  safety/oracle gates, router whitelist) → Base priced/gated off mainnet. For ANY prompt touching pricing / gates / RPC
  / routers, require *"is this chain-aware?"*. Router whitelist: **mainnet Augustus V5 / Base V6**.
- **On-chain guards = terminal backstop.** `executeOrder` enforces `recipient == order.owner` + on-chain
  `minimumOutput` + chain-correct router whitelist. `api/swap` fail-closed gates: **SC-04** (`isKnownSwapSelector`) +
  **R1** (`validateCallDataRecipient`). **Chainlink validation is mandatory** for all swaps (29 mainnet feeds);
  **DefiLlama blocks swaps > $10k** when unavailable; never trust single-source price.
- **DCA floor (flagship P1a).** On the v2 signing path DCA signs `minOut = 1 wei` → the on-chain `minimumOutput` is a
  **NO-OP** there. Where V3 is wired (`getOrderExecutorV3(chainId)`, which `isDcaLive` requires) DCA signs a derived
  `minAmountOut`, never 1 (`src/components/DCAPanel.tsx`), and **OrderExecutor V3 enforces a per-chunk floor on-chain
  (ADR-013)**: the higher of the oracle floor and the scaled signed minimum, or the latter alone with no usable feed. The
  keeper adds its own floor (`order-floor.js`) with a price quorum (ADR-024: two agreeing sources → normal floor; one →
  tighter floor and a $ cap; none, or two that disagree → skip the cycle; never fill blind). Base uses the **sequencer
  private mempool** (not public-mempool-sandwichable).
- **Order engine.** DCA/Limit/SL·TP are **L2-only** (Base first; mainnet gas unviable for small orders). **Keeper is
  self-hosted** (Gelato deprecated Mar-2026); `executor.js` signs + pays gas; **keeper stays on KMS**, never
  `ALLOW_PLAINTEXT_KEY` in prod. DCA go-live = flip `NEXT_PUBLIC_DCA_ENABLED=true` (default off); DCA is live on a
  chain only when `isDcaLive(chainId)` holds (`src/lib/dca-launch.ts`: the chain is in `DCA_CHAINS` = 8453, 42161 —
  mainnet deliberately absent — is active, and has an `OrderExecutorV3` wired).
- **Stack invariants.** Next.js 16 · React 18 · TS 5.9 · wagmi 2 · viem 2 · RainbowKit 2 · Zustand 4 · Tailwind 3
  (exact pins: `package.json`). Backend: Next API Routes on **Vercel Pro** (no CPU cap) + **Upstash Redis** + **Supabase (PostgreSQL +
  RLS)**. Alchemy PAYG. **NEVER bump to wagmi v3** (P184 caused the WalletConnect multi-Core outage).
- **Repo conventions.** ADR: Proposed→Accepted→**Superseded (never deleted)**, `docs/ADR/ADR-NNN-slug.md`. Incidents:
  `INC-YYYY-MM-DD-NNN`, append-only, `Audits/Incidents/`. **RICE** for priority.
  **Marketing → `dex-aggregator 2.marketing/`, NEVER in the code repo.** Stay on
  **npm** (`min-release-age=7d`). **Never re-enable a disabled source** without its incident's reactivation criteria.
  Rule #4 = never delete → mark superseded OR move to `archive/`.
- **Roles & hard Do-NOTs.** Architect never edits source (produce prompts); Auditor never edits (classifies C/H/M/L,
  0C/0H = approved). **Never approve a contract/fund-flow change without checking `docs/security/AUDIT-TOTAL.md` + the
  latest sprint packet.** **Never deploy without 0C/0H.** Never hardcode secrets; no `NEXT_PUBLIC_` for server secrets.

---

## 4. The spec skeleton (`docs/Prompts/<NAME>.md`)

```
# <NAME> — <one-line what+why>

> **Source:** <finding / PR / AZ review>. <fund-flow? → Auditor? / docs-only → no Auditor>. SSH-signed.
> Branch off latest origin/main in a dedicated worktree.

## Problem                 (with its evidence: PR number, finding id, file:line, measurement)
## Outcome                 (what must be true afterwards)
## Requirements            (ONLY fund-flow, contract, keeper/signer and gate work: numbered, one commit each, named tests)
## Proof                   (commands, tests and measurements the agent must produce)
## Do NOT change           (what stays as it is, and the explicit "never" list)
## Files affected (start here)   (where to start reading, one path per line; read further as needed and list it.
                            Keep this heading in a spec for Grok: the dispatcher reads its safety checks from it, §7)
## Expected output         (branch name, time budget, report with "Also read" and "Deviations", FEEDBACK <= 1 screen)
   `docs/feedback/<branch>.md` is always created, in the branch's first commit, with the goal's task checklist; "no empty sections" applies only to its per-prompt sections.
   Tick items and add findings as you go; the final FEEDBACK is the last edit of that file, not a report written at the end.
   Exit = branch pushed + compare link reported + local verification done. CI runs once the OWNER opens the
   PR and must be green before merge — PR creation is never the agent's job.
   **Why:** compaction kills interim feedback; session death before final report loses the evidence. A
   file updated as you go survives both.

---

### `/goal` paste for the Code Agent (<=4000)   ← hard limit; include only the relevant §3 facts
```<goal fenced block — starts with the CONTROL header, self-contained>```
```

---

## 5. Parallelism & git hygiene

- **Each parallel session runs in its OWN git worktree** — `git worktree add "${TS_WORKTREE_BASE:-$HOME/ts-worktrees}/<slug>" origin/main`,
  outside the repo and never under `.claude/worktrees/`; never share the main checkout (a stray `git checkout` moves
  HEAD → one branch's commit leaks onto another's).
- **Parallelise only on non-overlapping files.**
- **Stray commit on an unmerged feature branch** → report it. Dropping it rewrites history, so it needs a force-push:
  never on a branch with an open PR, otherwise only on the owner's explicit word (CLAUDE.md "Branches"). If the owner
  says yes, **RE-SIGN the replayed commits** (rebase makes new objects → they lose signatures; verify
  `git log --show-signature` before the push).

---

## 6. Standing prompt-mechanics conventions

- **`/goal` ≤ 4000 chars**; the full spec lives here in `docs/Prompts/`.
- **Commit the spec in its implementation PR.** If the agent reports "missing spec file": **proceed from the
  self-contained `/goal` AND commit this spec in the PR**.
- **SSH-signed commits, noreply committer** (rule #12) — `main` rejects unsigned.
- **Per-PR feedback**, **not** the shared append-only `FEEDBACK.md`:
  `docs/feedback/<branch>.md` is always created, in the branch's first commit, with the goal's task checklist; "no empty sections" applies only to its per-prompt sections.
- **PT-PT to the owner, EN in prompts.**

---

## 6a. UI goals — design habits to leave out

For any frontend or UI goal, list the visual habits you do NOT want: decorative gradients, cards-inside-cards nesting, icons without function, placeholder copy, or other details that add visual noise or bulk without user value.

---

*(Memory: `feedback_architect_prompt_template`, `feedback_agent_cost_optimization`, `feedback_goal_char_limit`,
`feedback_commit_prompt_specs`; project memories under `project_*`.)*

---

## 7. Dispatching to Grok Build

Grok Build (xAI's coding-agent CLI) is a second Code Agent alongside Claude Code. It reads `AGENTS.md`, not
`CLAUDE.md`, so a spec's own `/goal` payload is the only thing carrying the rules to it — the `/goal` written
under §1–§4 above **is** the Grok Build payload, with one addition: the CONTROL line of a goal dispatched to Grok
still carries `model` and `effort`, because the dispatcher refuses without them. It must be the spec's first line that
starts with `CONTROL:`:

```
CONTROL: model <Haiku|Sonnet|Opus> · effort <low|medium|high> · NO CI polling (push + report, don't watch) · FEEDBACK <= 1 screen · Exit = <one testable sentence>.
STOP only if blocked or before anything irreversible (force-push, delete, prod DB write, secrets); otherwise keep going and put status in the same message as your next action.
```

The spec also keeps the `## Files affected` heading with one path per line: the dispatcher reads its `.env*` refusal and
its forced interactive mode from that list, and a spec without it passes both checks unseen.

- **`scripts/grok-dispatch.sh <spec> <branch> [--dry-run] [--execute]` is the only sanctioned entry point.**
  Never invoke `grok` directly against this repo's working tree.
- **`--execute` is always a human decision.** `--dry-run` is the default and prints the plan (resolved
  model, approval mode, every refusal check) without touching anything; a real run requires the operator to
  pass `--execute` explicitly, after reviewing a `--dry-run` first.
- The dispatcher resolves the Grok model from the CONTROL header's `effort` field and refuses to run when the
  header is missing model/effort, when "Files affected" names a `.env*` path or a keychain/credential
  reference, or forces interactive mode (never `--always-approve`) when "Files affected" touches
  `contracts/**`, `keeper/**`, an `*executor*` path, `src/lib/chains/**`, or any swap/gate/signer path — see
  `AGENTS.md` and the dispatcher's own refusal checks for the exact rules.
- The dispatcher always works in a fresh `git worktree add … origin/main`, never the main checkout, and never
  polls CI — it writes the run's JSON output plus a summary to `docs/feedback/<branch>.md` and stops.
