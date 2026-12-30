# Cloud Migration Options: `toolforge-api` & Sigil Postgres

Status: **Proposal / Tracking** (2026-12-30)

Follow-up to the Dec 29–30, 2026 Sigil Postgres stall investigation (PR #526). After rebinding `sigil_postgres` to `127.0.0.1:55432` and disabling Docker Desktop's built-in Kubernetes, local stability and memory headroom recovered substantially:

| Metric | Before (k8s on, `::1:55432`) | After (k8s off, `127.0.0.1:55432`) |
| --- | --- | --- |
| Host free RAM | `1.33 GB` | `3.02 GB` |
| WSL2 `free -m` used / available | `1,887 MB` / `1,827 MB` | `1,378 MB` / `2,336 MB` |
| WSL2 `DMA32 order:7` (512 KB contiguous blocks) | `19` | `304` |
| Relay `relay.db_slow` / pool errors | `4,400` in prior 7 days | `0` in first ~1 hour post-rebind |

---

## 1. Current Local Footprint (What We'd Actually Move)

### `toolforge-api` (`sorensencc-dotcom/toolforge`)
- **Runtime:** Node.js `>=24`, ESM Express (`src/api/server.js`), already has a `Dockerfile`.
- **Database:** PostgreSQL via `pg` (`src/db/connect.js`), only **2 SQL migrations** (`0001_create_marketplace_schema.sql`, `0002_wave_c_taxonomy_ratings.sql`).
- **Env vars seen in k8s:** `DATABASE_URL`, `NODE_ENV`, `PORT`, `OLLAMA_BASE_URL`, `OLLAMA_TIMEOUT`, `COWORK_API_URL`, `COWORK_GATEWAY_ID`, `COWORK_SYNC_INTERVAL`, `COWORK_API_KEY`, `TELEMETRY_API_KEY`.
- **Previous k8s state:** 2 idle replicas (`LoadBalancer` `80:31414`), no requests logged since reboot.

### `sigil_postgres` (`sorensencc-dotcom/sigil`)
- **Runtime:** `postgres:16-alpine`, **24 MB** database, `69` public tables, `106` rows in `envelopes`.
- **Extensions:** `plpgsql`, `pg_trgm` (both widely supported on managed Postgres).
- **Backups:** Encrypted daily backup to Cloudflare R2 (`backup-status.json`: `sigil-backup-20261230T080003Z.sigilbk`, `306 KB`).
- **Relay host:** Runs on Windows under supervisor with Cloudflare Tunnel (`rooms.rewritelabs.io`, `sigil-ingress.rewritelabs.io`).

### `trm-research/research-worker-deployment` (retired with k8s)
- Staging worker (`trm-research-worker:v1.0.0`, `ClusterIP` `10.96.11.164:8085`) for `research.task.v1 -> research.result.v1` using local Ollama.
- `RESEARCH_WORKER_URL` is unset on Windows and port `8085` is not published; no live callers found. Source remains in `trm` under `deploy/research-worker`.

---

## 2. Cloud Options Comparison

> **Key distinction:** **Supabase** is a managed **Postgres + Auth/Storage/Edge Functions** platform — it is **not** a drop-in container host for a long-running Express server (`toolforge-api`). To use Supabase, pair it with a small API host (Fly.io, Railway, Render) or rewrite routes as Edge Functions (Deno).

| Option | DB Host | API Compute Host | Fit for `toolforge-api` | Fit for `sigil_postgres` | Rough Cost / Ops |
| --- | --- | --- | --- | --- | --- |
| **A. Supabase + Fly.io / Railway / Render** | Supabase Postgres | Fly.io / Railway / Render (existing `Dockerfile`) | Good — gives you Supabase UI, backups, Auth/RLS if you want them later. | Good (`pg_trgm` supported; keep R2 backup job). Note: Supabase free tier **pauses after inactivity**. | Low (~$0–$10/mo idle; paid ~$25/mo for non-pausing Supabase Pro). Two vendors. |
| **B. Railway (All-in-One)** | Railway Postgres | Railway service (existing `Dockerfile`) | **Simplest lift-and-shift** — one dashboard, private DB network, zero Dockerfile rewrite. | Good (always-on Postgres, private network if relay also moves). | ~$5–$15/mo usage-based. Lowest ops overhead. |
| **C. Neon + Fly.io / Cloud Run** | Neon Postgres | Fly.io or Cloud Run | Good if API is spiky/low-traffic and you want DB branching for PR previews. | Less ideal for relay's always-on `LISTEN sigil_admin` + 60 s workers unless autosuspend is disabled. | ~$0–$10/mo idle. Slight cold-start latency if suspended. |
| **D. Hybrid / Stay Local** | Local `sigil_postgres` (`127.0.0.1:55432`) | Local (no k8s) | Free; no network latency. | Already stable post-rebind + k8s disabled; R2 backups in place. | $0/mo; depends on laptop uptime & Modern Standby settings. |

---

## 3. Migration Gotchas (from Current Code)

1. **`toolforge/src/db/connect.js` pool config:** Currently `new pg.Pool({ connectionString: DATABASE_URL })` with no explicit `ssl`, `idleTimeoutMillis`, or `keepAlive`. Managed Postgres typically requires TLS (`?sslmode=require` or `ssl: { rejectUnauthorized: true }`) and benefits from `keepAlive: true`.
2. **Local Ollama dependency (`OLLAMA_BASE_URL`):** `toolforge-api` in k8s pointed at local Ollama. In the cloud, either disable/make optional Ollama-backed routes or point at a cloud LLM endpoint.
3. **CORS (`toolforge/src/api/server.js`):** Currently uses open `app.use(cors())`. Restrict allowed origins before exposing publicly.
4. **Auth & Secrets:** Verify `COWORK_API_KEY`, `TELEMETRY_API_KEY`, and `DATABASE_URL` are managed via the platform's secret store (never baked into images).
5. **Sigil `LISTEN sigil_admin`:** If `sigil_postgres` moves to a cloud host while the relay stays local, use a **direct (non-transaction-pooled)** connection string for the relay's `LISTEN` connection — PgBouncer transaction mode breaks `LISTEN/NOTIFY`.
6. **Sigil local sleep:** Windows Modern Standby still pauses the local relay (e.g., Dec 29 10:16–10:46 AM ET lid close caused a 29.6 min event-loop pause). Moving the **relay** to the cloud too is what eliminates standby downtime — moving only the DB does not.

---

## 4. Recommended Phased Path

1. **Now (done):** Keep k8s disabled, `sigil_postgres` on `127.0.0.1:55432`, merge PR #526 (5-min `idleTimeoutMillis` + `keepAlive`).
2. **Phase 1 — Move `toolforge-api` first (low risk, decoupled from Sigil):**
   - Pick **Railway (Option B)** for fastest single-vendor lift-and-shift, **or Supabase + Fly.io/Render (Option A)** if you specifically want Supabase Auth/Dashboard.
   - Update `toolforge/src/db/connect.js` for TLS + `keepAlive`, restrict CORS, run the 2 SQL migrations, deploy from the existing `Dockerfile`, smoke-test `/health` and `/api/v1/skills`.
3. **Phase 2 — Optional: Move `sigil_postgres` (+ relay) off laptop:**
   - Only worth doing if you want uptime through laptop sleep/reboots.
   - If you move Postgres to Supabase/Neon/Railway, move the relay to the same region (avoid cross-internet per-query latency and PgBouncer `LISTEN` caveats), and keep the encrypted R2 backup job running.
   - Verify restore with `sigil backup restore` / `drill` before cutting over.
4. **Decision needed from Chris:**
   - Target platform for `toolforge-api`: **Option A (Supabase + API host)** vs **Option B (Railway all-in-one)** vs **Option C (Neon + Fly/Cloud Run)**?
   - Whether `sigil_postgres` should stay local (Phase 1 only) or also be scoped for Phase 2.
