# B07 and B08 review checkpoint

Branch `reliability/b07-execution` starts at PR #57, `d87324f6b1534f7d36ec6274b2a1e13f4542a33f`. The December 4 incident cause remains unconfirmed.

| Checkpoint | Change | Evidence recovered |
|---|---|---|
| `9c4c90bd67d92aee4352f530e4873a649f2eaf98` | Correlated metadata events, bounded buffer and SQLite retention | Baseline and Phase A TypeScript exit 0 |
| `dc5c7bc28252dec2314a9a6f8055ba329f71733f` | Provider and tool budgets, scheduler overlap guard retained through settlement | Phase B TypeScript exit 0 |
| `051e9e2602cf52d03dd9de0633572ce83d27c5ea` | Public grammY poll, durable inbox, ordered worker, response claims, health monitor and schema 2 | Middleware regression passed. TypeScript checkpoint initially found an incompatible AbortSignal declaration, then passed after adapting the grammY boundary |
| Working tree at resumption | Meeting reply context and reminder intent instructions | Four unstaged files, no staged changes. TypeScript log empty. Integrated failure tests pending |

## Verification to finish

Exercise the production worker behind fake Telegram and model transports, transaction boundaries, expired waiters, non-cooperating work, scheduled notifications, health signals and B08 context. Review deployment compatibility and document results. Real production evidence and live model evaluation are outside this run.
