---
'@workflow-worlds/redis': patch
---

Read the queue callback URL from `WORKFLOW_SERVICE_URL` when `baseUrl` is not set, as the MongoDB and Turso Worlds do. A worker on a separate host can now point at the deployed app through the environment alone.
