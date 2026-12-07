---
"@workflow-worlds/starter": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/testing": minor
---

Reserve `experimental_rateLimit()` slots and mint spec 10 by default on Worlds that already implement the in-band fence.

- Declare `capabilities.rateLimits` and pass `rateLimits: true` to `mintedSpecVersion`, so new runs are spec 10 unless `WORKFLOW_SPEC_VERSION` pins 8 or 9. MongoDB declares it only together with the fence, and keeps spec 8 on a standalone server.
- Decide each in-band `rate_created` and `rate_acquired` inside the existing atomic write (in-memory assignment, Turso batch, MongoDB transaction, Redis Lua) and store the key's GCRA `tat` with the event that the decision commits. A stale fence or a finished run reserves nothing, and in-band rate events advance `seqInBand`.
- Export `rateLimitTests` from `@workflow-worlds/testing`.

Turso: run `pnpm exec workflow-turso-setup` to apply migration `0006`, which adds the `workflow_rate_limits` table, before restarting workers. The Turso World does not migrate on startup. Without `0006`, a database already on `0005` can still create a spec 10 run, but its first rate write fails because the rate-limit table is missing.
