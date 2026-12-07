---
'@workflow-worlds/mongodb': patch
'@workflow-worlds/redis': patch
'@workflow-worlds/turso': patch
---

Document how to deploy to Vercel, Netlify, and other serverless platforms. Register the World with `setWorld()` at startup, so the build includes the package and the first workflow call no longer fails with `Cannot find module`. Run `world.start()` in a separate long-running worker, because a function exits before its queue workers can deliver messages.
