# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project protocol (from AGENTS.md — must follow)

- Never invent requirements, APIs, schemas, technologies or security mechanisms.
- Label certainty explicitly (Confirmed / Proposed / Assumption / Question / Ambiguous / Missing Information / Decision Required / Risk), and never promote a proposal or assumption to a decision without explicit user approval.
- Architecture, framework, database, security and protocol choices need explicit user approval, presented with trade-offs. Record major decisions in `docs/DECISIONS.md`, and keep `docs/` in sync with the implementation.
- `notes/THOUGHTS.md` is raw, unorganized user input, processed via `/process-thoughts`. Don't treat it as confirmed requirements.
- Don't implement substantial features while fundamental requirements remain ambiguous; infer minor details from existing code and docs instead of asking.

## Commands

npm workspaces monorepo (ESM, TypeScript, Node ≥20; the servers use `process.loadEnvFile`).

```bash
npm install
npm test                                    # vitest run over packages/*/src/**/*.test.ts (root vitest.config.ts)
npx vitest run packages/api/src/placement/ring.test.ts   # single file
npx vitest run -t "fails over"              # tests matching a name
npm run build                               # tsc in every workspace; web also runs vite build

npm run dev:nodes                           # storage nodes node-1..3 on :9001–9003 (scripts/run-storage-nodes.mjs)
npm run dev -w packages/api                 # coordinator on :8080 (tsx src/main.ts)
npm run dev -w packages/web                 # Vite on :5173, HTTPS via plugin-basic-ssl, proxies /api → :8080
```

There is no lint script. `STORAGE_CLUSTER_SECRET` must match between the coordinator and the nodes. Both servers auto-load the first `.env` found among `packages/<pkg>/.env`, `./.env` (cwd), and the package's own directory. Templates: `.env.example`, and `config/pc-*.env.example` for the 3-machine LAN setup.

## Architecture

Zero-knowledge, replicated file transfer. Three runtime tiers:

1. **Browser (`packages/web`)**: generates a 32-byte secret, splits the file into 4 MiB chunks, and encrypts each with AES-256-GCM using `@voidshare/shared` crypto. The secret lives only in the URL fragment or in a `vs1-…` retrieval code. The server only ever sees `SHA-256`-derived capability hashes. Chunk AAD binds file/index/total count so that swapped ciphertexts fail authentication. `index.tsx` is a single large component file with hand-rolled path routing (`/cluster` → `ClusterDashboard`). Vite aliases `@voidshare/shared` straight to `../shared/src/index.ts`, so no build is needed for dev.
2. **Coordinator (`packages/api`)**: Fastify plus better-sqlite3 (`src/db/schema.sql`, wrapped by `MetadataDatabase`). `main.ts` is the composition root. It parses `STORAGE_NODES` (`id=url,…`) and wires `PlacementService` (consistent hash ring, virtual nodes, RF=2), `ReplicationService` (a chunk is `STORED` only after **both** replicas confirm; a transfer becomes `READY` when all chunks are stored), `ReplicaReadService` (read failover to the surviving replica, logs a `cluster_events` row), `HealthMonitor` (heartbeat age → HEALTHY/UNHEALTHY/UNAVAILABLE; `onNodeRecovered` triggers recovery and reconciliation), and `BackgroundWorkerManager` running `ExpirationSweeper`, `StorageReconciler` (purges `ORPHANED_PENDING_DELETE` chunks) and `RecoveryService`. `server.ts#buildApiServer` takes all of these as injectable dependencies; tests construct it with fakes.
3. **Storage node (`packages/storage-node`)**: a minimal Fastify chunk daemon (`PUT/GET/DELETE /chunks/:id`, `/health`) behind an `IStorageNode` interface (`storage.ts`). It sends bearer-authenticated heartbeats to `POST /api/nodes/heartbeat`, with constant-time secret comparison.

Transfer lifecycle (statuses in `transfers.status`): `CREATING → UPLOADING → READY → DOWNLOADING → CONSUMED/EXPIRED → DELETING`, plus `FAILED`. Download leases (`download_lease_until`) keep the sweeper away from active downloads.

`packages/cli` is a programmatic client. `two-pc-e2e.test.ts` builds a whole in-process cluster by importing api and storage-node **source** via relative paths, using an in-memory `IStorageNode`. It is the reference for end-to-end/failover test setup.

## Gotchas

- The README's timing defaults are stale compared with the code. The code uses a 2000 ms node heartbeat interval and 6000/12000 ms unhealthy/unavailable thresholds. `dev:nodes` starts 3 nodes, but the coordinator's default `STORAGE_NODES` lists only node-1 and node-2.
- Relative imports inside the Node packages use `.js` extensions (NodeNext resolution).
- Only `@voidshare/shared` is consumed as a workspace package (by web and cli). The api package does not depend on it.
