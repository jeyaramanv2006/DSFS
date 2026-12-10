# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project protocol (from AGENTS.md — must follow)

- Never invent requirements, APIs, schemas, technologies or security mechanisms.
- Label certainty explicitly (Confirmed / Proposed / Assumption / Question / Ambiguous / Missing Information / Decision Required / Risk), and never promote a proposal or assumption to a decision without explicit user approval.
- Architecture, framework, database, security and protocol choices need explicit user approval, presented with trade-offs. Record major decisions in `docs/DECISIONS.md`, and keep `docs/` in sync with the implementation.
- `notes/THOUGHTS.md` is raw, unorganized user input, processed via `/process-thoughts`. Don't treat it as confirmed requirements.
- Don't implement substantial features while fundamental requirements remain ambiguous; infer minor details from existing code and docs instead of asking.

## Commands

npm workspaces monorepo (ESM, TypeScript, Node ≥22).

```bash
npm install
npm test                                         # vitest over packages/*/src/**/*.test.ts (root vitest.config.ts)
npx vitest run packages/api/src/routes/transfers.test.ts   # single file
npx vitest run -t "download limit"               # tests matching a name
npm run build                                    # api (tsc + copies schema.sql), shared (tsc), web (tsc + vite)

docker compose -f docker-compose.dev.yml up -d   # MinIO bucket on :9000 for local dev
npm run dev:api                                  # API on :8080 (tsx src/main.ts), loads ./.env or packages/api/.env
npm run dev:web                                  # Vite on https://localhost:5173, proxies /api -> :8080
```

There is no lint script. `npx tsc -p packages/<pkg> --noEmit` typechecks a package. The web typecheck needs `packages/shared/dist`, so build shared first. Production runs `docker compose up -d --build` (app + Caddy). See README "Deploying for free".

## Architecture

Hosted, anonymous, ephemeral file sharing. The server never handles file bytes or keys.

- **Browser (`packages/web`)**: generates a 32-byte secret and uses HKDF (`packages/shared/src/crypto.ts`) to derive the encryption key, the filename key and an auth token. It encrypts 4 MiB chunks with AES-256-GCM; the AAD binds the fileId, chunk index and chunk count. It PUTs ciphertext straight to the bucket with presigned URLs. Share links are `/d#<43-char base64url code>`; the fragment never reaches the server. `index.tsx` is one large component file with hand-rolled routing (`/`, `/send`, `/d`, `/terms`, `/privacy`). `save.ts` streams decrypted downloads through `public/sw.js` (service worker), `showSaveFilePicker`, or an in-memory fallback. Vite aliases `@voidshare/shared` to its source.
- **API (`packages/api`)**: Fastify + better-sqlite3. `main.ts` is the composition root (env → `S3BlobStore`, `UsageGuard`, `ProofOfWork`, `ExpirationSweeper`). `server.ts#buildApiServer(database, blobStore, options)` takes everything by injection; tests pass `MemoryBlobStore` and a `RouteRateLimiter({})`. It also serves `packages/web/dist` (SPA fallback) and sends a strict CSP whose `connect-src` is the bucket origin (`hardening/security-headers.ts`).
- **Transfer lifecycle** (`transfers.status`): `UPLOADING → READY → CONSUMED`, plus `DELETING` while objects are removed. `POST /api/transfers/access` spends a download atomically (`grantDownload`) and returns presigned GETs; there is no completion call. The sweeper (`cleanup/cleanup.ts`) deletes the objects and then **hard-deletes** the row. Consumed and expired transfers are kept for `DOWNLOAD_URL_TTL_SECONDS` after the last grant, so in-flight downloads can finish.
- **Abuse controls**: per-route in-memory rate limits (`hardening/rate-limit.ts`); a global storage cap plus a per-client daily quota keyed by an HMAC of the IP (`hardening/usage.ts`); HMAC-signed single-use proof-of-work challenges (`hardening/proof-of-work.ts`, solved by `packages/shared/src/pow.ts`); link-holder abuse reports; and `ADMIN_TOKEN`-gated takedown (`routes/abuse.ts`).
- **Schema** (`db/schema.sql`, version in `PRAGMA user_version`): `MetadataDatabase` drops the retired v1 cluster tables on first start. Server secrets (IP-hash and proof-of-work keys) live in the `settings` table.

## Gotchas

- Relative imports in the Node packages use `.js` extensions (NodeNext). API tests import shared code by relative source path (`../../../shared/src/index.js`); the api package does not depend on `@voidshare/shared` at runtime.
- `packages/api/tsconfig.json` sets `rootDir`/`outDir` and excludes tests. The base tsconfig's `outDir` would otherwise resolve to the repo root.
- Never log IPs, fileIds or tokens: `hardening/logging.ts` anonymizes request URLs and redacts auth fields.
- The Vite dev server's self-signed certificate stops the service worker from registering, so streaming downloads only work over real HTTPS.
