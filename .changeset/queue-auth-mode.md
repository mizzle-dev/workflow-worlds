---
"@workflow-worlds/starter": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/testing": minor
---

Authenticate queue deliveries. Each World declares `queueAuthMode: 'loopback'`, so the app's flow route refuses a delivery that does not carry the app's queue key. The key comes from `queueAuthSecret` in the config, then from `WORKFLOW_QUEUE_AUTH_SECRET`, then from a random key stored in the World's database (Turso table `workflow_queue_auth`, MongoDB collection `queue_auth`, Redis key `{keyPrefix}:queue-auth-key`). The starter keeps its generated key in memory. `@workflow-worlds/testing` adds `queueAuthTests`.

Upgrade the app and every queue worker together: the app refuses deliveries from a worker that does not send the key. During a rolling upgrade on a trusted network (when dynamic workflows are not enabled), you may temporarily set `WORKFLOW_QUEUE_AUTH=off` on the app, then remove it once every worker runs this version. The runtime refuses `WORKFLOW_QUEUE_AUTH=off` while dynamic workflows are enabled.
