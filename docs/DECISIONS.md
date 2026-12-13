# Decisions

Major decisions for VoidShare. Each entry records status, context, the choice, and trade-offs.

---

## D1. Pivot from LAN distributed cluster to a hosted public service
- **Status:** Confirmed (user, 2026-12-10)
- **Context:** VoidShare was built as a distributed-systems demo (coordinator + storage daemons, RF=2 replication, hash ring, heartbeats, `/cluster` dashboard) and was never published. Goal is now a public, anonymous, ephemeral file-sharing service.
- **Decision:** Remove distributed features that are not useful for a single hosted deployment: storage-node daemon, placement ring, replication, replica read failover, heartbeats/health monitor, recovery/reconciler workers, cluster dashboard and its public API.
- **Trade-offs:** Loses the "distributed systems" showcase value; gains a much smaller operational surface. Durability/redundancy is delegated to the object store (D2).

## D2. Encrypted chunks stored in an S3-compatible bucket via presigned URLs
- **Status:** Confirmed (user, 2026-12-10)
- **Decision:** The browser uploads/downloads ciphertext chunks directly to an S3-compatible bucket (Backblaze B2 or Cloudflare R2) using short-lived presigned URLs issued by the API. The API never handles file bytes.
- **Trade-offs:**
  - (+) Server bandwidth/memory independent of file size; works on a tiny free VM.
  - (−) A presigned GET URL can be reused until it expires. Mitigation: short expiry (minutes) and the download is counted when access is granted (D5).
  - (−) Bucket must allow CORS from the site origin.
- **Assumption:** Provider supports presigned PUT with a fixed `Content-Length`. Checksum enforcement via `x-amz-checksum-sha256` in presigned PUTs is provider-dependent and must be verified; integrity is in any case guaranteed end-to-end by AES-GCM authentication on the client.

## D3. Hosting: single free VM, Docker Compose, Caddy, SQLite — $0 budget
- **Status:** Confirmed (user, 2026-12-10)
- **Decision:** Oracle Cloud Always Free (ARM) or GCP e2-micro VM; app container + Caddy (automatic Let's Encrypt HTTPS); free DuckDNS subdomain; SQLite metadata DB on the VM disk; free-tier bucket.
- **Constraints derived:** fits in ~1 GB RAM; multi-arch (amd64 + arm64) image; global stored-bytes cap defaulting to ~8 GB (below 10 GB free tiers); max file size default 1 GB; all limits env-configurable.
- **Risk:** Free-tier terms change and providers may reclaim idle free VMs. Verify limits on provider pricing pages before launch.

## D4. Moderate anti-abuse posture, no accounts
- **Status:** Confirmed (user, 2026-12-10)
- **Decision:** Per-IP rate limits and daily upload quota, a global storage cap, self-hosted ALTCHA-style proof-of-work on upload (no third-party captcha), an abuse report button, admin takedown protected by `ADMIN_TOKEN`, Terms and Privacy pages.
- **Risk:** End-to-end encrypted anonymous hosting attracts malware/illegal content (cf. Firefox Send shutdown). The operator cannot inspect content; takedown is by link report only.

## D5. Download quota is consumed when access is granted
- **Status:** Confirmed (follows from D2 and the review finding that `/complete` could be skipped to bypass limits)
- **Decision:** `POST /access` atomically increments `download_count` and returns presigned GET URLs. No exclusive download lease; concurrent downloads are allowed.
- **Trade-off:** A failed/aborted download still consumes one download. Acceptable for an ephemeral service; senders choose the limit.

## D6. Data minimisation
- **Status:** Confirmed (follows from "anonymous and ephemeral" requirement)
- **Decision:** Expired/consumed transfers are hard-deleted (rows and objects). No persistent event log. Request logs exclude IP addresses and fileIds. No third-party assets (fonts self-hosted).

## D7. Short share links and streaming downloads
- **Status:** Confirmed (part of the approved hosting plan)
- **Decision:** Share links are `/d#<43-char base64url secret>`, with the transfer id omitted from the URL. The server resolves transfers by capability hash. Downloads stream to disk via a service worker, falling back to the File System Access API, then to an in-memory save limited to 512 MiB.
- **Trade-offs:** The service worker needs real HTTPS. Browsers without either streaming path are limited to smaller files.

## D8. Self-hosted proof-of-work instead of a third-party CAPTCHA
- **Status:** Confirmed (user chose the moderate anti-abuse posture and $0, no third-party services)
- **Decision:** HMAC-signed, single-use SHA-256 proof-of-work challenges (`POW_DIFFICULTY` leading zero bits, default 18) are required to create a transfer.
- **Trade-offs:** Raises the cost of scripted bulk uploads, but doesn't stop a determined attacker the way an interactive CAPTCHA would. Takes a second or two on slow phones.

## Open questions
- **Question:** Verify on the chosen provider (R2 or B2) that presigned PUTs enforce the signed `content-length`. `finalize` re-checks every object's size regardless.
- **Risk:** The Terms and Privacy pages are plain-language templates, not legal advice. Review them for the operator's jurisdiction before launch.
