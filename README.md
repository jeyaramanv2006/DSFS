# VoidShare

Anonymous, ephemeral, end-to-end encrypted file sharing.

Pick a file, choose how long it lives (10 minutes to 48 hours) and how many times it can be downloaded (1 to 100), and share the link. The file is encrypted in your browser before upload, and the server never sees its contents, its name or the key. When the time runs out or the last download starts, it is deleted. There are no accounts, cookies, analytics or third-party requests.

![Landing page](assets/landing-home.png)

## How it works

```
Browser ──encrypt──▶ presigned PUT ──▶ S3-compatible bucket (ciphertext only)
   │                                         ▲
   │ JSON API                                │ presigned GET
   ▼                                         │
Caddy (HTTPS) ──▶ Node/Fastify app ──▶ SQLite (transfer metadata, hard-deleted on expiry)
                    └─ serves the web app, sweeps expired transfers
```

1. The browser generates a random 32-byte secret. HKDF derives three values from it: an AES-256-GCM key for the file, another for the file name, and an auth token.
2. The file is split into 4 MiB chunks. Each chunk is encrypted with a fresh IV, and its additional authenticated data binds the transfer id, chunk index and chunk count, so chunks cannot be swapped or truncated.
3. The browser solves a small proof-of-work, creates the transfer, and uploads each chunk straight to the bucket using a presigned URL bound to the chunk's exact size. The server verifies the objects and marks the transfer ready.
4. The link is `https://<host>/d#<43-character code>`. Browsers never send the part after `#` to a server. The code also works on its own as a retrieval code.
5. A recipient previews the file name and size (this doesn't count as a download). Downloading spends one download atomically on the server, returns short-lived presigned GET URLs, and streams decrypted chunks straight to disk.
6. A sweeper deletes the objects and the database row once a transfer has expired, run out of downloads, or was abandoned mid-upload.

### What the server can and cannot see

- **Never sees:** file contents, file names or keys. It stores only `SHA-256(authToken)`.
- **Does see:** ciphertext size, chunk count, creation and expiry times, and download counts, until the transfer is deleted. It also keeps a salted hash of the client IP with that day's upload volume, used for quotas and deleted after a day.
- **Logs:** request method and path only. No IPs, no transfer ids, no query strings. Caddy writes no access logs.
- **Trust in the host:** as with any web-based end-to-end encryption, you trust the operator to serve unmodified JavaScript. A strict CSP blocks injected scripts, but not a malicious operator.
- **Presigned download URLs** can be reused until they expire (1 hour by default). The download limit is enforced when access is granted, not on every byte.

## Abuse handling

Anonymous encrypted hosting attracts abuse, so the service has:

- per-IP rate limits and a daily upload quota (default 2 GiB per client);
- a global storage cap (default 8 GiB, below typical 10 GB free tiers);
- a self-hosted proof-of-work on upload (no third-party CAPTCHA);
- a **Report this file** form on the download page;
- admin endpoints to review reports and take a transfer down immediately;
- `/terms` and `/privacy` pages. These are templates describing what the code does. Review them for your jurisdiction before launch.

```bash
# list reported transfers
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<host>/api/admin/reports
# delete one immediately
curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" https://<host>/api/admin/transfers/<fileId>
```

## Local development

Requires Node.js 22+ and Docker (for MinIO, a local S3-compatible bucket).

```bash
npm install
cp .env.example .env                              # defaults point at the local MinIO
docker compose -f docker-compose.dev.yml up -d    # MinIO on :9000, console on :9090
npm run dev:api                                   # API on :8080
npm run dev:web                                   # Vite on https://localhost:5173 (proxies /api)
```

The Vite dev server uses a self-signed certificate, so the streaming download service worker won't register there. Downloads fall back to the save picker or an in-memory save.

```bash
npm test                                           # all tests (vitest)
npx vitest run packages/api/src/routes             # one directory
npx vitest run -t "download limit"                 # tests matching a name
npm run build                                      # compile API + shared, bundle the web app
```

## Deploying for free

This setup costs nothing: a free VM, a free bucket and a free subdomain. Free-tier terms change, so check the provider pages before you rely on them.

### 1. Bucket

Use either of these:

- **Backblaze B2**: 10 GB free, and no card needed. Create a **private** bucket and an application key limited to it. The S3 endpoint is shown on the bucket page (`https://s3.<region>.backblazeb2.com`). Set `S3_REGION` to the region part.
- **Cloudflare R2**: 10 GB free and no egress fees, but it needs a payment method on file. Create a bucket and an R2 API token with object read and write. The endpoint is `https://<account-id>.r2.cloudflarestorage.com`, with `S3_REGION=auto`.

Then:

- **CORS:** allow `GET` and `PUT` from your site's origin. `deploy/bucket-cors.json` is a template; replace `YOUR-DOMAIN`. In R2, paste it under *Settings → CORS policy*. In B2, add equivalent CORS rules in the bucket settings.
- **Lifecycle rule** as a safety net: delete objects older than 3 days. The app deletes files itself, but this catches anything it misses.

### 2. Server

- **Oracle Cloud Always Free** (Ampere ARM VM) or a **Google Cloud e2-micro**. The image builds on both amd64 and arm64.
- Open ports 80 and 443. On Oracle you need to do this twice: once in the VCN security list, and once in the instance firewall (`iptables`/`firewalld`).
- Install Docker with the Compose plugin. On a 1 GB VM, add a swap file so building the native SQLite module doesn't run out of memory.

### 3. Domain

Create a free subdomain at [duckdns.org](https://www.duckdns.org) and point it at the VM's public IP. Caddy gets a Let's Encrypt certificate automatically.

### 4. Run

```bash
git clone <your fork> voidshare && cd voidshare
cp .env.example .env
#  - S3_* values from step 1 (remove S3_FORCE_PATH_STYLE unless your provider needs it)
#  - DOMAIN=yourname.duckdns.org
#  - ADMIN_TOKEN=$(openssl rand -hex 32)
#  - VITE_CONTACT_EMAIL=an address for abuse reports
docker compose up -d --build
docker compose logs -f app
```

To update: `git pull && docker compose up -d --build`. All persistent state is in the `app-data` volume (SQLite) and the bucket. Data is ephemeral by design, so backups are optional.

## Configuration

Set in `.env`. See `.env.example` for everything.

| Variable | Default | Purpose |
|---|---|---|
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | required | Bucket for encrypted chunks |
| `S3_FORCE_PATH_STYLE` | `false` | Path-style URLs (MinIO) |
| `DOMAIN` | required for compose | Hostname Caddy serves and gets a certificate for |
| `ADMIN_TOKEN` | unset (admin off) | Token for `/api/admin/*`, at least 32 characters |
| `VITE_CONTACT_EMAIL` | unset | Contact shown on the Terms and Privacy pages (build time) |
| `TRUST_PROXY` | `false` (`true` in compose) | Trust `X-Forwarded-For` from the reverse proxy |
| `MAX_FILE_SIZE_BYTES` | 1 GiB | Largest transfer (ciphertext) |
| `MAX_TOTAL_STORAGE_BYTES` | 8 GiB | Global cap across all live transfers |
| `DAILY_UPLOAD_BYTES_PER_CLIENT` | 2 GiB | Per-client daily quota |
| `MAX_DOWNLOADS_LIMIT` | 100 | Highest download limit a sender can choose |
| `POW_DIFFICULTY` | 18 | Proof-of-work bits for uploads (0 disables) |
| `UPLOAD_URL_TTL_SECONDS` / `DOWNLOAD_URL_TTL_SECONDS` | 3600 | Lifetime of presigned URLs |
| `STALE_UPLOAD_SECONDS` | 7200 | Unfinished uploads are deleted after this |
| `DB_PATH` | `./data/voidshare.db` | SQLite file |

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/limits` | none | Size, TTL and download limits |
| `GET` | `/api/challenge` | none | Proof-of-work challenge |
| `POST` | `/api/transfers` | proof-of-work | Create a transfer, returns presigned upload URLs |
| `POST` | `/api/transfers/:fileId/finalize` | upload token | Verify uploaded chunks, mark ready |
| `POST` | `/api/transfers/resolve` | link auth token | Preview metadata (no download spent) |
| `POST` | `/api/transfers/access` | link auth token | Spend one download, returns presigned download URLs |
| `POST` | `/api/reports` | link auth token | Report a transfer |
| `GET` | `/api/admin/reports` | `ADMIN_TOKEN` | Reported transfers |
| `DELETE` | `/api/admin/transfers/:fileId` | `ADMIN_TOKEN` | Take a transfer down |
| `GET` | `/api/health` | none | Liveness |

## Project layout

| Package | Purpose |
|---|---|
| `packages/shared` | Browser and Node crypto (HKDF, AES-GCM chunks, retrieval codes) and the proof-of-work solver |
| `packages/api` | Fastify server: routes, SQLite metadata, S3 presigning, sweeper, abuse controls, static hosting |
| `packages/web` | React app: upload and download flows, streaming save, report form, legal pages |

Design decisions and their trade-offs are recorded in [docs/DECISIONS.md](docs/DECISIONS.md).

## License

MIT. See [LICENSE](LICENSE).
