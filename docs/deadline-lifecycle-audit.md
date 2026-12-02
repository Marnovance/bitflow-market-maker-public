# PR #14: deadline lifecycle verification

AI-assisted independent verification, 2 December 2026. Contribution offered under the repository's MIT license. No production source changes.

## Finding

PR #14 fixes the prepare-time deadline on every signing path tested. On `a447820d9a484768650f65116fc4d59f0912b7a5`, the original and all three replacements receive `floor(signTime / 1000) + TX_DEADLINE_SECONDS`. Both swap directions use the v6 SDK boundary; add and one-bin/64-bin withdrawals use v7. Nonce, non-deadline arguments, slippage bounds, post-conditions, contract, function and post-condition mode remain unchanged. Fees increase within the configured cap; the cap itself is never raised.

The same test file runs against the pre-fix `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` without importing newly added helpers. Its tests fail on stale deadline values, rather than missing imports. The logs identify both commits and the identical test SHA-256.

## Method and coverage

`test/deadlineLifecycle.audit.test.ts` drives the **real** builders, signing adapters and `submitWithConfirmation`. Only SDK signing/broadcast and the status-fetch boundary are replaced. A fake clock advances actual polling timers; a small chain model recognizes replacement statuses, permits one mined transaction per nonce and checks chain time against the signed deadline. Global `fetch` throws and is asserted unused. No real keys, signatures, broadcasts or wallet funding are involved.

Twenty tests cover five actions at TTL 120/600 seconds, original confirmation during a replacement broadcast, transient/persistent lookup errors, chain offsets -45/+45/+150 seconds, early cap exhaustion, deadline equality, a late-mining final replacement and small/large payload comparison. Every scenario also checks stable intent, bounded fees, one caller outcome, no timers or further signatures after return, and no call mutation. Compact traces report signing times, deadlines, fees and modeled results.

## Does it recur on larger withdrawals?

**The size-dependent stale-deadline explanation does not reproduce.** One-bin and 64-bin calls have identical signing-time/deadline and fee sequences under the same inclusion schedule, despite substantially different argument and post-condition counts. This verifies deadline stamping, not live inclusion performance. It does not establish the cause of a particular production incident.

The fix still leaves two reproducible reliability limits: (1) deadlines use the host wall clock, not chain time; a chain 150 seconds ahead rejects a freshly stamped 120-second deadline; (2) a timeout returns without cancelling the last broadcast, which can subsequently mine after its deadline. Persistent lookup failures also return a bounded timeout without knowing whether the chain settled anything. More TTL headroom, chain-time awareness and post-timeout reconciliation merit separate investigation. Fixed absolute fees versus growing payload size are a plausible inclusion-pressure hypothesis, **not measured here**. This is a controlled model, not a full Stacks node or router execution.

## Reproduction and validation

Use Node 20+ and the committed npm lockfile:

```text
npm ci
npm test -- test/deadlineLifecycle.audit.test.ts --reporter=verbose
npm test
npm run typecheck
npm run build
```

Apply the unchanged test file to `ea8e689` to reproduce red; use `a447820` for green. The local Windows run has 20/20 new tests passing, and typecheck/build pass. The complete suite has two existing POSIX-mode assertions failing on Windows (`console.test.ts`); the unchanged suite reproduces those same failures with this new file excluded.

**Linux verification passed** on public commit `a998a65f75c51ffd5a36a020bf4204f179039b84`: npm ci, the full npm test suite, npm run typecheck, npm run build, and the UI dependency install/build all succeeded. [Public CI run and output](https://github.com/Marnovance/bitflow-market-maker-public/actions/runs/46827078886). The published test matches SHA-256 `8362d2af25ecda209a3a4811129ecd114fcaf428e83d7745a0be8f3bd092d22c`. [Old-code output](old-focused.txt) and [fixed-code output](fixed-focused.txt) record the real local comparison; only local machine paths and hostname were redacted.
