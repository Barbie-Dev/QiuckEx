# Capability Map: Live vs Mocked vs Partial vs Experimental

This document is the single place to check **what is actually built versus scaffolded** across all four product surfaces (`app/frontend`, `app/backend`, `app/mobile`, `app/contract`). Use it before picking an issue or building on top of an existing flow, so you don't depend on something that only *looks* implemented.

Companion docs:

- [BACKEND-CLIENT-CONTRACT-MAP.md](./BACKEND-CLIENT-CONTRACT-MAP.md) — endpoint-level wiring between clients and backend (mismatch numbers referenced below, e.g. "mismatch #1", come from that doc).
- [PUBLIC-API-REFERENCE.md](./PUBLIC-API-REFERENCE.md) — canonical public reference of all executable API route definitions.
- [API-KEY-SCOPE-MATRIX.md](./API-KEY-SCOPE-MATRIX.md) — maintained matrix mapping API-key scopes to route families, read/write access, and required environment (admin-only operations distinguished).
- [RELEASE-SCORECARD-GUIDE.md](./RELEASE-SCORECARD-GUIDE.md) — how to interpret each release scorecard field, its generating check, threshold semantics, and remediation owner.
- [DATABASE-MIGRATION-GUIDE.md](./DATABASE-MIGRATION-GUIDE.md) — authoring and rollback-review checklist for database migrations (naming, locking, backfill, rollback safety, verification).
- [SUPPORT-BUNDLE-PRIVACY-AND-ACCESS.md](./SUPPORT-BUNDLE-PRIVACY-AND-ACCESS.md) — what support bundles contain, redaction guarantees, access restriction, retention, and escalation.
- [CUSTODY-TRUST-THREAT-MODEL.md](./CUSTODY-TRUST-THREAT-MODEL.md) — security architecture, custody boundaries, and threat mitigations.
- [CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md](./CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md) — guide for selecting, implementing, and promoting capabilities.
- [MAINNET-PROMOTION-AND-GOVERNANCE.md](./MAINNET-PROMOTION-AND-GOVERNANCE.md) — mainnet launch evidence, multisig protocol, and rollback criteria.
- [MVP-CONTRACT-SCOPE.md](./MVP-CONTRACT-SCOPE.md) — what is deliberately on-chain vs deferred.
- [RUNTIME-CONFIG-MATRIX.md](./RUNTIME-CONFIG-MATRIX.md) — environment/config drift that affects whether "Live" flows actually work in your environment.
- [adr/README.md](./adr/README.md) — architecture decision records: the non-obvious decisions behind this map (self-custody, testnet-first, Supabase as system of record, this status vocabulary) and when a new one is required.
- [CI-TOKEN-PERMISSIONS.md](./CI-TOKEN-PERMISSIONS.md) — least-privilege `GITHUB_TOKEN` policy for workflow and job permissions.
- [../CONTRIBUTING.md](../CONTRIBUTING.md) — issue templates, the label vocabulary, and the ADR workflow.

## Status legend

Exactly four status terms are used in this document. If you update a row, use only these. The vocabulary is itself a recorded decision — see [ADR 0004](./adr/0004-canonical-status-vocabulary.md).

| Status | Meaning |
|---|---|
| **Live** | Wired end-to-end against real services (NestJS backend, Supabase, Horizon, Soroban RPC). Safe to build on. |
| **Partial** | Some segments are real, others are stubbed, missing, or broken. Read the notes column before relying on it. |
| **Mocked** | Returns hardcoded/simulated data. The UI or API shape exists, but nothing real happens behind it. |
| **Experimental** | Gated behind feature flags, testnet-only, or still at spec/requirements stage. Behavior may change or be disabled at any time. |

> "Planned but not fully wired" items from the contract map (client exists, backend route missing) are classified **Partial** here. Known-broken wiring is also **Partial**, with the breakage called out in the notes.

---

## Wallet capability discovery

Wallet capability discovery is the shared contract that lets every surface ask *what a connected wallet can actually do* before it renders a signing flow, and degrade gracefully when a wallet is unsupported. It is owned by `app/frontend/src/lib/wallet-capabilities.ts` (discovery + capability model) and consumed by the payment signing states and the link generator.

| Capability | Owning module | Status | Notes |
|---|---|---|---|
| Capability model & discovery | `app/frontend/src/lib/wallet-capabilities.ts` | **Live** | `discoverWalletCapabilities()` probes the injected provider for `signTransaction`, `signAuthEntry`, `signMessage`, and network passphrase support. Returns a stable `WalletCapabilities` object; never throws. |
| Unsupported-wallet handling | `app/frontend/src/components/payment-states/*` | **Live** | When discovery reports a missing capability, the signing flow renders an explicit unsupported state with a stable error code instead of fabricating a signature. |
| Soroban auth-entry signing | `app/frontend/src/lib/wallet-capabilities.ts` | **Experimental** | `signAuthEntry` is only required for Soroban contract writes; gated behind the `testnet.contract_writes` flag and `NetworkSafetyGuard`. Wallets without it still work for classic payments. |
| Capability discovery on mainnet | `app/frontend/src/lib/wallet-capabilities.ts` | **Experimental** | Discovery itself is network-agnostic, but mainnet signing remains gated by the `mainnet.refunds` / contract-write flags; unsupported wallets are rejected with a stable error rather than silently downgraded. |

### Stable error codes

Discovery and the signing flows surface these stable codes (never raw provider messages):

| Code | Meaning |
|---|---|
| `WALLET_NOT_INSTALLED` | No injected provider was found. |
| `WALLET_UNSUPPORTED` | Provider exists but lacks a required capability for the requested operation. |
| `WALLET_NETWORK_MISMATCH` | Provider's network passphrase does not match the requested network. |
| `WALLET_DISCOVERY_FAILED` | Provider threw or returned a malformed capability payload (dependency failure). |

### Observability

Discovery emits a structured log line (`wallet.capabilities.discovered`) with the wallet id, the resolved capability set, and latency in ms. It never logs addresses, signatures, or XDR. Failures emit `wallet.capabilities.failed` with the stable code above so success, latency, and failure are diagnosable without exposing secrets.

---

## Frontend (`app/frontend`)

Next.js 15 app. Base URL via `NEXT_PUBLIC_QUICKEX_API_URL` (`src/lib/api.ts`), default `http://localhost:4000`.

| Flow | Owning module | Status | Notes |
|---|---|---|---|
| Public profile page | `src/app/[username]` → backend `usernames` | **Live** | Real `GET /username/:username`; visibility levels (public / unlisted / private) are enforced server-side and private profiles degrade correctly. |
| Pay page + SSR OG previews | `src/app/pay`, `src/lib/og-metadata.ts` → backend `links` | **Live** | Real `GET /payment-links/status`. |
| Payment signing state | `src/components/payment-states/ActivePaymentState.tsx` | **Live** | Uses `discoverWalletCapabilities()`; unsupported wallets render an explicit unsupported state with a stable error code instead of a fabricated XDR. The review now embeds the simulation-backed fee/reserve disclosure below. |
| Payment review fee/reserve disclosure | `src/components/payment-states/SimulationCostDisclosure.tsx`, `src/lib/payment/simulationDisclosure.ts` | **Partial** | Renders network fee and account reserve as separate rows from optional simulation payload fields (`status.simulation` on the pay page). Missing values read `Not provided by simulation`; no value is estimated locally. A changed simulation hides the old values and disables signing until **Refresh review** is pressed. The payment state is still mocked end-to-end, so no real simulation payload reaches this UI yet. See [PAYMENT-REVIEW-COST-DISCLOSURE.md](./PAYMENT-REVIEW-COST-DISCLOSURE.md). |
| Link generator (assets, path preview, metadata, CSV bulk) | `src/app/generator` → backend `stellar`, `links` | **Live** | Real endpoints throughout; bulk gated by `bulk_link_generation` flag (enabled by default). The recipient-asset selector and confirmation view show the full issuer address (copyable) and a Verified/Unverified badge for non-native assets, so two issuers sharing a code are never conflated; path-preview and bulk requests already carry the resolved code+issuer pair, while `POST /links/metadata` itself only accepts the fixed `XLM`/`USDC`/`AQUA`/`yXLM` whitelist, each pinned to a single canonical issuer server-side. |
| Merchant payment preferences | `src/app/settings`, `src/app/generator` → backend `links` | **Experimental** | Wallet-signed accepted-asset and preferred requested-asset settings are stored off-chain and applied only to new links; testnet-only behind `merchant.payment_preferences`. This does not initiate payments or conversions. |
| Link generator — Soroban contract preflight | `src/app/generator` → backend `stellar` | **Experimental** | `POST /stellar/soroban-preflight` requires `testnet.contract_writes` flag + `NetworkSafetyGuard`; 503 if `QUICKEX_CONTRACT_ID` unset. |
| Dashboard analytics | `src/app/dashboard`, `src/hooks/analyticsApi.ts` → backend `analytics` | **Live** | Real report/export; silently falls back to empty data on API failure. The report cache and the dashboard's activity feed/bids/listings fetches are keyed by the active wallet's public key (`src/lib/publicKey.ts`) and dropped on an account switch; an in-flight response captured for the previous key is discarded instead of overwriting the newly active account's view. |
| Marketplace listings + detail | `src/app/marketplace` → backend `marketplace` | **Partial** | Listing fetch/detail hit real `GET /marketplace` routes, but see next two rows. |
| Marketplace — user bids & user listings | `src/hooks/marketplaceApi.ts` | **Mocked** | `MOCK_USER_BIDS` / `MOCK_USER_LISTINGS` returned behind fake delays. |
| Marketplace — real-time bid updates | `src/hooks/useRealtimeUpdates.ts` | **Mocked** | `MockWebSocket` class generates random bids on a timer; no server connection exists. |
| Marketplace — extend/cleanup contract actions | `src/hooks/mockApi.ts` | **Mocked** | `mockContractCall()` resolves `true` after a timeout. |
| Discovery page | `src/app/discovery` | **Live** | Real `GET /username/search\|trending\|recently-active\|featured` with category filtering, search, pagination, and resilient fallback. |
| Notification center | `src/app/notifications`, `src/components/NotificationCenterProvider.tsx` | **Partial** | UI is real but state is localStorage-only; not fed by the backend `notifications` module. |
| Webhook management | `src/app/webhooks` → backend `notifications` | **Live** | Full webhook CRUD/logs/redeliver/signature-verify family. |
| Developer settings (API keys) | `src/app/settings/developer` → backend `api-keys` | **Live** | Key CRUD, usage, rotate. |
| Profile settings | `src/app/settings` → backend `usernames` | **Live** | Profile settings persist to the backend via the real profile update endpoint. Concurrent edits are handled optimistically: the client applies the change locally, sends it with the last-known version, and reconciles on conflict by refetching and surfacing a stable conflict state rather than silently overwriting. |
| Team management | `src/app/settings/teams` | **Mocked** | In-memory member list and a hardcoded "admin" role; no backend module exists for teams. |
| Admin — system health | `src/components/admin/SystemHealth.tsx` → backend `health` | **Live** | `GET /health`. |
| Admin — feature flags & audit logs | `src/components/admin/*` → backend `feature-flags`, `audit` | **Partial** | Endpoints are real but called with **no auth header**, and the backend controllers are unguarded (mismatch #7 — known security gap). The flags UI fails closed in loading and fetch-error states: no toggles render in either state, asserted in `src/components/__tests__/NetworkSafetyGates.test.tsx`. |
| WalletConnect session lifecycle | `src/lib/walletconnect/session.ts`, `src/hooks/useWalletConnectSession.ts` | **Experimental** | Connect/active/disconnect/expiry/reconnect implemented with stable error codes (`WC_SESSION_EXPIRED`, `WC_SESSION_DUPLICATE`, `WC_SESSION_UNAUTHORIZED`, `WC_SESSION_MALFORMED`, `WC_DEPENDENCY_UNAVAILABLE`). Gated by `walletconnect.sessions` flag; disabled on mainnet until audited. Disconnected-session recovery resumes via persisted session topic without re-signing or duplicating operations. |
| Fiat ramp deposit/withdraw reconciliation | `src/app/ramps`, `src/hooks/useFiatRampReconciliation.ts` → backend `fiat-ramps` | **Experimental** | Provider callbacks (SEP-24 deposit/withdraw status) are reconciled against local intents with idempotent callback handling and outage recovery. Stable error codes (`RAMP_CALLBACK_UNAUTHORIZED`, `RAMP_CALLBACK_DUPLICATE`, `RAMP_INTENT_EXPIRED`, `RAMP_CALLBACK_MALFORMED`, `RAMP_PROVIDER_UNAVAILABLE`). Gated by `fiat_ramps.reconciliation` flag; disabled on mainnet until anchor integration is audited. Self-custody preserved: reconciliation never signs or moves funds, only records provider-observed state. |

## Backend (`app/backend`)

NestJS app, ~38 modules wired in `src/app.module.ts`. Supabase (40 migrations) and Horizon integrations are real. `ReconciliationModule`, `NotificationsModule`, and `DeveloperModule` are skipped when `SUPABASE_URL` points at local Supabase.

| Flow / module | Owning path | Status | Notes |
|---|---|---|---|
| Usernames & public profiles | `src/usernames` | **Live** | Includes search/trending/featured endpoints that no client consumes yet. Supports the three visibility levels (public / unlisted / private); unlisted profiles are reachable by direct link but excluded from discovery surfaces. |
| Username key rotation lifecycle | `src/usernames` (`username-key-rotation.service.ts`) | **Experimental** | Rotates the signing key bound to a claimed username while preserving ownership continuity. Gated by the `username.key_rotation` flag (dev/test only, **disabled on mainnet** until audited). Stable error codes (`ROTATION_NOT_AUTHORIZED`, `ROTATION_KEY_IN_USE`, `ROTATION_ALREADY_PENDING`, `ROTATION_DEPENDENCY_UNAVAILABLE`); every rotation is audited. Self-custody preserved: the service never signs or moves funds. |
| Username on-chain claim reconciliation | `src/usernames` (`username-reconciliation.service.ts`, `username-reconciliation.controller.ts`) | **Experimental** | Batch reconciliation of `claimed` usernames against Stellar Horizon. Accounts absent on-chain (404) are flagged for admin review (`ownership_status=flagged`). Transient Horizon errors are counted as `skipped` and are safely retryable via cursor. Results persisted to `username_reconciliation_runs` table. Endpoints: `POST /admin/username/reconciliation/run`, `GET /admin/username/reconciliation/status/:username`, `POST /admin/username/reconciliation/unflag/:username`. All admin endpoints require `X-API-Key` with `admin` scope. Gated by `username.claim_reconciliation` flag (dev/test only). Migration: `20260928000002`. Self-custody preserved: service is read-only against Horizon, never signs or moves funds. |
| Payment links (metadata, status, bulk, recurring, scam alerts) | `src/links` | **Live** | Recurring endpoints have no client consumer yet. |
| Merchant accepted assets and settlement preference | `src/links/merchant-payment-preferences.*` | **Experimental** | `GET/PUT /merchant/payment-preferences`; signed wallet authorization, five-minute expiry, optimistic versioning, 24-hour idempotency, database constraints and atomic update. Testnet only and gated by `merchant.payment_preferences`; preference is a requested-asset default, not an automatic conversion or settlement instruction. Migration `20261017000000`; paired rollback is in `supabase/migrations/rollback`. |
| Transactions (Horizon-backed, compose/build/simulate) | `src/transactions` | **Live** | Compose/simulate writes are **Experimental** (flag-gated, see below). `build` is a compatibility alias of `compose`. |
| Transaction submission, confirmation & retry orchestration | `src/transactions` (`submission`/`confirmation` services) | **Experimental** | `POST /transactions/submit` accepts a signed XDR, enforces idempotency via `Idempotency-Key`, and returns stable error codes (`DUPLICATE_TRANSACTION`, `TRANSACTION_EXPIRED`, `MALFORMED_XDR`, `UNAUTHORIZED`, `DEPENDENCY_UNAVAILABLE`). Confirmation polls Horizon with bounded backoff and retries only on transient failures; mainnet submission is gated by the `mainnet.transaction_submission` flag (disabled by default). Metrics/logs emit tx hash, status, latency, and attempt count without secrets. |
| Recent payments | `src/payments` → dashboard `src/hooks/activityFeedApi.ts` | **Live** | Dashboard consumes read-only Horizon results with stable cursor pagination, duplicate-page protection, retry/degraded states, optional API-key rate-limit uplift, and privacy-safe request telemetry. Mainnet reads use the configured Horizon network; no signing or funds movement occurs. |
| Testnet fixture manager | `src/testnet-fixtures` | **Live** | Deterministic, idempotent wallet fixtures: `name -> sha256 -> ed25519 -> account id`, so a fixture name always resolves to the same testnet account. Refuses to run unless `NETWORK=testnet` (checked before any I/O). Per-account failures carry stable codes (`FIXTURE_NETWORK_NOT_TESTNET`, `FIXTURE_INVALID_NAME`, `FIXTURE_DEPENDENCY_UNAVAILABLE`, `FIXTURE_FUNDING_FAILED`) and never abort the set. Metrics: `quickex_testnet_fixture_total` / `quickex_testnet_fixture_duration_seconds`; the fixture name is deliberately not a label. Self-custody preserved: reads balances and asks friendbot to create throwaway accounts, never signs for a user. See [TEST-FIXTURES-AND-CAPACITY.md](TEST-FIXTURES-AND-CAPACITY.md). |
| Support bundle | `src/support-bundle` | **Live** | `GET /api/admin/support/bundle` (admin scope). Redaction is asserted against the serialized bytes, not per field: secret keys, public keys and JWTs are sanitized in error summaries, actor names and request ids; email actors become `[REDACTED]`; request ids are opt-in. Capacity budgets: assembly < 500 ms, `recent_errors` capped at 50, and a sub-linear scaling check that catches an accidental N+1. Degrades to empty collections rather than throwing during an incident. Privacy, access, retention and escalation are documented in [SUPPORT-BUNDLE-PRIVACY-AND-ACCESS.md](./SUPPORT-BUNDLE-PRIVACY-AND-ACCESS.md). |
| Payment-journey regression suite | `app/backend/test/payment-journey.int.spec.ts` | **Live** | Pins the contract -> backend -> client path across the boundary no single type system spans. Parses the `deposit` argument list from `app/contract/contracts/quickex/src/lib.rs` at test time so ABI drift fails in CI rather than on-chain, decodes the assembled XDR back into its contract id/method/arg count, and covers the failure modes (unknown account, simulation error, restore-required, RPC outage, idempotent replay, idempotency-key reuse, payload limits). |
| DTO and cursor fuzz coverage | `app/backend/test/fuzz/quickex.fuzz.spec.ts` | **Live** | Property-based (fast-check, seeded `0x286`) coverage of DTO validation and pagination cursors. Asserts safety properties rather than examples: validation never throws on arbitrary payloads, accepted values stay inside documented bounds, a malformed cursor yields a stable `null` instead of a 500, and `paginateResult` never returns more rows than the limit or a cursor the next call cannot decode. |
| Stellar (verified assets, path payments, quotes) | `src/stellar` | **Partial** | Assets and path previews are Live; the quote **preflight is a stub that always reports feasible** (`quote.service.ts` L141). |
| Analytics (report, export, time-series) | `src/analytics` | **Live** | — |
| API keys | `src/api-keys` | **Live** | Scope-to-route-family mapping, read/write access, required environment, and admin-only operations are published in [API-KEY-SCOPE-MATRIX.md](./API-KEY-SCOPE-MATRIX.md), checked against the guards/route metadata. |
| Notifications & webhooks | `src/notifications` | **Live** | Disabled in local dev (local Supabase check in `app.module.ts`). |
| Observability: SLOs, error budgets, alerts, dependency probes, tracing | `src/observability` | **Live** | Five SLOs across the payment/link/indexing/notification paths with burn-rate classification, six alert rules with `for`-clause semantics and per-rule runbooks, six dependency readiness probes with criticality weighting, and W3C trace-context propagation on every request. Read-only surfaces are `GET /admin/observability/{slo,alerts,dependencies}` (admin scope). SLIs derive from the existing `/metrics` registry, so there is no second source of truth. See [OBSERVABILITY-OPERATIONS.md](./OBSERVABILITY-OPERATIONS.md). |
| Request correlation IDs | `src/observability` (correlation middleware) | **Live** | Every backend request carries a correlation ID sourced from the `X-Correlation-ID` request header. Inbound values are validated (non-empty, bounded length, restricted character set) and a fresh ID is generated when the header is absent or invalid, so a request never proceeds without one. The resolved ID is echoed on the `X-Correlation-ID` response header and propagated to downstream calls (Horizon, Supabase, internal service calls) and into structured logs, metrics, and error responses, so a single request can be traced end-to-end without exposing secrets. |
| Operator replay of notification/webhook deliveries | `src/observability/replay` | **Experimental** | `GET`/`POST /admin/observability/replay/:publicKey/:channel/:eventType/:eventId` (admin scope). Refuses to send a duplicate (`OPERATOR_REPLAY_ALREADY_DELIVERED`), enforces the existing replay cooldown/quota, and audits every attempt. **Mainnet blocked** by the `mainnet.operator_replay` flag (disabled by default). Replay re-sends a notification only — it never moves funds and cannot affect INV-01..INV-10. |
| Marketplace | `src/marketplace` | **Live** | Listings/detail only — no bids or real-time endpoints exist (frontend mocks those, see above). |
| Receipts | `src/receipts` | **Partial** | `receipts.service.ts` L206: `// TODO: replace with actual Supabase/database call`. |
| Reconciliation | `src/reconciliation` | **Partial** | Horizon-observed counts are placeholders that mirror expected values (`reconciliation.service.ts` L403–404) — it cannot detect real divergence yet. Disabled in local dev. |
| Fiat ramps (SEP-24 deposit/withdraw, KYC) | `src/fiat-ramps` | **Partial** | Anchor list and SEP-10 auth are real; interactive URLs are provider-issued. Deposit/withdraw callbacks are now reconciled against local intents with idempotency keys, expiry checks, and outage recovery (see `fiat-ramps/reconciliation`). Gated by `fiat_ramps.reconciliation` flag; disabled on mainnet until audited. |
| Contract registry | `src/contracts` | **Live** | ETag/304 support; admin-scoped writes/rollback. |
| Asset listing policy (issuers, verification, delisting) | `src/asset-listing` (policy + engine + store) → filtered into `src/asset-metadata` | **Experimental** | `GET /stellar/verified-assets` is policy-filtered when `assets.listing_policy` is on (flag defaults to dev/test only — **disabled on mainnet**); `GET /asset-listing/policy` publishes tiers/states/triggers; admin decisions at `POST /admin/asset-listing/decisions` (flag `assets.listing_decisions`, idempotency, audit, metrics). Policy of record: [policies/ASSET-LISTING-POLICY.md](policies/ASSET-LISTING-POLICY.md). |
| Privacy retention, deletion & user rights | `src/privacy` (retention + deletion-requests) | **Experimental** | `GET /privacy/retention-policy` is always available; signed proof-of-control intake (`POST /privacy/deletion-requests/challenge`, `POST /privacy/deletion-requests`, cancel, admin status) and the retention sweep (`POST /admin/privacy/retention/sweep`, dry-run default) are gated by `privacy.deletion_requests` / `privacy.retention_sweep` (dev/test only). Retention and deletion honor the username visibility levels (public / unlisted / private): private profiles are excluded from all retention exports. Policy of record: [policies/DATA-RETENTION-PRIVACY-POLICY.md](policies/DATA-RETENTION-PRIVACY-POLICY.md). |
| Feature flags | `src/feature-flags` | **Live** | Supabase-backed with kill-switch semantics; controller is **unguarded** (mismatch #7). |
| Audit logs | `src/audit` | **Live** | Controller is **unguarded** (mismatch #7). |
| Ingestion (Soroban events) | `src/ingestion` | **Live** | Versioned event schemas with legacy-topic fallback. |
| Refunds, job queue, health, metrics | `src/refunds`, `src/job-queue`, `src/health`, `src/metrics` | **Live** | Mainnet refund initiation gated by `mainnet.refunds` flag (disabled by default). |
| Canonical API reference & OpenAPI | `src/docs`, `docs` | **Live** | Executable routes serve Swagger UI at `/docs`, spec export at `GET /docs/json` and `POST /docs/json`. Canonical reference published in [PUBLIC-API-REFERENCE.md](./PUBLIC-API-REFERENCE.md). |
| Session bootstrap (`GET /session/bootstrap`) | — (no module) | **Partial** | Mobile client is wired; backend route does not exist (mismatch #2). |
| Feedback intake (`POST /feedback`) | — (no module) | **Partial** | Mobile client is wired with export fallback; backend route does not exist (mismatch #3). |
| Financial authorization mutation testing | `src/auth`, `src/contracts`, `src/transactions` | **Live** | Mutation verification harness (`scripts/run-mutation-tests.js` & `stryker.config.json`) testing INV-01, INV-02, INV-07, and INV-08 authorization invariants. |
| Database migration forward & rollback verification | `supabase/migrations`, `scripts/verify-migrations.js` | **Live** | Automated CI verification testing monotonic sequencing, Phase 1 forward, Phase 2 reverse-order rollback, and Phase 3 forward re-apply idempotency. Authoring and rollback-review checklist (naming, locking, backfill, irreversible data changes, verification commands) in [DATABASE-MIGRATION-GUIDE.md](./DATABASE-MIGRATION-GUIDE.md). |
| Horizon performance regression testing | `src/transactions`, `src/payments` | **Live** | Benchmarks cold vs warm cache p95, 100-request concurrency throughput, pagination scaling, degraded-mode 429 fail-fast, and memory leak checks. |
| Cross-package TypeScript strictness & generated-type checks | `scripts/check-generated-types.js` | **Live** | Cross-package strict compilation with manifest schema validation and contract type alignment. |

## Mobile (`app/mobile`)

Expo/React Native app, 25 screens in `app/mobile/app`. ⚠️ All "Live" rows are subject to base-URL drift: services default to `localhost:3000` (frontend's port) and `payment-confirmation.tsx` falls back to `api.quickex.com` (wrong TLD) — set `EXPO_PUBLIC_API_URL` explicitly (mismatch #4).

| Flow | Owning module | Status | Notes |
|---|---|---|---|
| Transaction history | `services/transactions.ts` → backend `transactions` | **Live** | Real Horizon-backed data. |
| Link creation & asset picker | `services/link-metadata.ts`, `app/link-generator.tsx` → backend `links`, `stellar` | **Live** | Same contracts as frontend, including the optional `Idempotency-Key` replay and concurrent-request coalescing. The generator screen uses a single-flight guard so a second tap cannot start a duplicate request, and form values survive a failed request. Unfinished amount/asset/memo/display-option input is also debounce-persisted to `localStorage` (versioned, never including a secret key or signed XDR) and offered back via an explicit restore prompt on return to the page; malformed or version-mismatched drafts are discarded silently, and a "Clear saved draft" action removes it outright. On testnet, saved merchant preferences for the destination wallet default new links; existing links are unchanged. |
| In-app notification center | `services/in-app-notifications.ts` → backend `notifications` | **Live** | Defensively handles two response shapes (mismatch #8). |
| Local notification store | `services/notifications.ts` | **Partial** | Real API when online with a wallet session; seeds `MOCK_NOTIFICATIONS` on offline/error/no-session paths. |
| Escrow confirmation (contract registry sync) | `app/payment-confirmation.tsx`, `services/contract-registry.ts` | **Partial** | **Broken today**: calls `/api/contracts/registry` but the backend serves `/contracts/registry` — every sync 404s (mismatch #1, highest-value small fix). |
| Session bootstrap | `services/session-bootstrap.ts`, `services/wallet-session.ts` | **Live** | Authenticated Bearer bootstrap, resilient degraded-mode fallback, and full session restoration. |
| In-app feedback | `services/feedback.ts`, `app/feedback.tsx` | **Partial** | No backend route; every submit silently degrades to the export path (mismatch #3). |
| Offline action queue | `services/offline-queue.ts` | **Live** | Queue machinery backed by AsyncStorage; full scenario test coverage in `__tests__/offline-background-restart.test.ts`. |
| Offline, background & restart resilience | `services/offline-queue.ts`, `services/background-sync.ts`, `services/wallet-session.ts` | **Live** | End-to-end scenario test coverage for offline queuing, background sync constraints, and app-restart recovery. |
| Contacts, security center, wallet session, local data | `services/contacts.ts`, `services/security*.ts`, `services/wallet-session.ts` | **Live** | Deliberately device-local (AsyncStorage/SecureStore); no backend sync by design. |
| Push notification token lifecycle | `services/push-notifications.ts` | **Live** | Registration, rotation, and revocation with offline fallback. |
| Share receipt | `src/screens/ReceiptScreen.tsx` | **Live** | Builds a *web* share URL; does not consume the backend `GET /v1/receipts/*` API (which has no client consumer yet). |
| Debug screens (deep-link, notification, offline-queue inspector, QA checklist) | `app/*-debug.tsx`, `app/qa-smoke-checklist.tsx` | **Experimental** | Developer tooling; hidden in production+mainnet builds. |

## CI & Developer Tooling

| Capability | Owning file / module | Status | Notes |
|---|---|---|---|
| DevContainer reproducible toolchain | `.devcontainer/Dockerfile`, `scripts/verify-devcontainer.sh` | **Live** | Provisions Node 20 LTS, pnpm, Rust toolchain with wasm32 Soroban target, and Stellar CLI cleanly. |
| Affected-package CI matrix execution | `.github/workflows/ci.yml`, `turbo.json` | **Live** | Parallel matrix execution with Turbo caching (`.turbo/cache`) scoped to affected packages against base ref. |
| Release-quality scorecard generator | `scripts/generate-release-scorecard.mjs`, `.github/workflows/ci.yml` | **Live** | Generates weighted quality score (A+/A/B/C/F), emits `release-scorecard.md`/`json`, and attaches to CI summary and build artifacts. Field-by-field interpretation, generating checks, threshold semantics, and remediation owners are documented in [RELEASE-SCORECARD-GUIDE.md](./RELEASE-SCORECARD-GUIDE.md). |


## Contract (`app/contract`)

Monolithic Soroban contract `QuickexContract` (`contracts/quickex/src/lib.rs`). Deployed to **testnet** (ID via env / contract registry); **mainnet deployment is post-audit and has not happened** — see [MVP-CONTRACT-SCOPE.md](./MVP-CONTRACT-SCOPE.md).

| Capability | Owning module | Status | Notes |
|---|---|---|---|
| Escrow deposit / withdraw / commitments | `src/escrow.rs`, `src/commitment.rs`, `src/escrow_id.rs` | **Live** | Testnet only; extensive test suite (unit, fuzz, bench, upgrade). Complete state machine with all valid transitions: Created→Pending→Spent, Created→Pending→Refunded, Created→Pending→Disputed→Spent/Refunded. |
| Fee routing (basis points, per-asset overrides) | `src/fee` modules | **Live** | Static fees only. |
| Pause policy, emergency mode, admin/roles | `src/admin.rs`, `src/pause_policy.rs` | **Live** | Emergency mode is irreversible by design. |
| `create_escrow` counter endpoint | `src/lib.rs` (`create_escrow`) | **Mocked** | Only increments a counter; `_from`/`_to`/`_amount` params are reserved and ignored. |
| Oracle-priced dynamic fees | `src/oracle.rs` | **Mocked** | Explicit MVP stub; fees fall back to static basis points (deferred per scope doc). |
| X-Ray proof verification (`verify_proof`, `create_xray_commitment`) | `src/zk_verifier.rs` | **Experimental** | Testnet MVP stub (issue #456). `verify_proof(commitment: BytesN<32>, proof: Bytes) -> bool` is implemented with unit tests, but it checks a **SHA-256 hash-commitment opening** (version `0x01`), **not a zero-knowledge proof**: submitting the proof reveals the amount and blinding factor. Pure view: no storage, auth, or events. Not yet wired into deposit/withdraw or any backend route. Groth16/BLS12-381 is reserved as proof version `0x02`. Format: [ZK-PROOF-SPEC.md](../app/contract/docs/ZK-PROOF-SPEC.md). |
| Stealth addresses & stealth withdrawals | `src/stealth.rs` | **Live** | Testnet only. `stealth_withdraw` enforces a persistent nullifier registry keyed by `SHA256(domain_prefix \|\| contract_id \|\| escrow_id \|\| ephemeral_pubkey)`, so a valid withdrawal cannot be replayed against the same or another escrow (INV-02, INV-04). Withdrawals are rejected for already-consumed nullifiers, expired escrows, and escrows in `Disputed`/`Refunded` states. `derive_shared_secret` and stealth commitment derivations include `env.current_contract_address()` as domain separation, preventing proof replay across deployments. |
| Custom nonces/signatures, dispute arbitration, on-chain X-Ray privacy, hook registry | — | **Experimental** | Deliberately deferred out of MVP scope; partial primitives exist (privacy level storage, nonce checks, the `verify_proof` hash-commitment stub above) but are not product-complete. Amounts and senders are **not** hidden on-chain today. |
| M-of-N multisig governance | `.kiro/specs/governance-model-v1`, `app/contract/contracts/quickex/src/admin.rs` | **Live** | Production-ready role split and threshold-based governance controls are documented and aligned with the deployment playbook; admin, deployer, operator, and pauser responsibilities are separated, with governance action events and rehearsal artifacts captured. |
| Upgrade rehearsal and emergency drill evidence | `app/contract/scripts/testnet-upgrade-rehearsal.sh`, `app/contract/docs/TESTNET_UPGRADE_REHEARSAL.md` | **Live** | Automated pre/post contract metadata capture, local upgrade invariant checks, and rehearsal artifacts are recorded for release governance and emergency rollback drills. |
| SAC asset compatibility matrix | `.kiro/specs/sac-asset-compatibility-matrix`, `src/storage.rs`, `src/escrow.rs` | **Live** | Enforced on deposit paths. Per-token compatibility metadata (allowed flag, decimals, min/max deposit bounds, fee-exempt flag) is governance-managed in `storage.rs`; `deposit*` rejects unsupported/disabled assets with a deterministic `QuickexError` before state mutation, enforces per-asset `min_deposit`/`max_deposit` bounds, and compares pre-/post-transfer contract token balances to reject fee-on-transfer or rebasing tokens whose received delta != `amount` (INV-01, INV-03). Bounds are documented in [ASSET-ONBOARDING-GUIDE.md](./ASSET-ONBOARDING-GUIDE.md). |

## Governance & policy (documentation and enforcement)

| Capability | Owning path | Status | Notes |
|---|---|---|---|
| Governance hub + policies | `docs/GOVERNANCE.md`, `docs/policies/*.md` + `docs/policies/data/*.json` | **Live** | Policy of record for listing, retention/privacy and a11y/localization; each has a machine-readable companion that the backend mirrors (unit-tested for equality) |
| Architecture decision records | `docs/adr/NNNN-*.md` + index | **Live** | Six `Accepted` records cover custody, monolithic contract, mainnet gating, irreversible pause, static fees, registry rollback ([adr/README.md](adr/README.md)) |
| Governance gate (CI) | `scripts/governance/check.mjs` (+ `__tests__`) | **Live** | Dependency-free, offline; runs in `.github/workflows/ci.yml` and validates docs ↔ JSON ↔ code drift, ADR format/index, and i18n key parity against a ratcheted baseline |

## Feature-flag gates (Experimental switchboard)

Defaults from `app/backend/src/feature-flags/feature-flags.service.ts`:

| Flag | Default | Gates |
|---|---|---|
| `testnet.contract_writes` | enabled | `POST /transactions/compose\|build\|simulate`, `POST /stellar/soroban-preflight` |
| `mainnet.contract_writes` | **disabled** | All Soroban writes on mainnet |
| `mainnet.refunds` | **disabled** | Refund initiation on mainnet |
| `mainnet.dispute_actions` | **disabled** | Escrow dispute actions on mainnet |
| `assets.listing_policy`, `assets.listing_decisions` | enabled in dev/test, **disabled in production/mainnet** | Asset listing policy enforcement and governed delisting (see [policies/ASSET-LISTING-POLICY.md](policies/ASSET-LISTING-POLICY.md)) |
| `privacy.deletion_requests`, `privacy.retention_sweep` | enabled in dev/test, **disabled in production/mainnet** | Signed deletion requests and the retention sweep (see [policies/DATA-RETENTION-PRIVACY-POLICY.md](policies/DATA-RETENTION-PRIVACY-POLICY.md)) |
| `bulk_invoicing_v2`, `bulk_link_generation` | enabled | Generator bulk flows |
| `username.claim_reconciliation` | enabled in dev/test, **disabled in production/mainnet** | On-chain username claim reconciliation against Horizon; flags accounts with no active Stellar account (issue #193) |
| `username.key_rotation` | enabled in dev/test, **disabled in production/mainnet** | Username signing-key rotation lifecycle (see `src/usernames`) |
| `merchant.payment_preferences` | enabled in dev/test, **disabled in production/mainnet** and rejected on mainnet | Merchant accepted assets and preferred requested asset; does not authorize transactions or swaps |

A separate env-var rollback guard exists at `app/backend/flags.js` (`FEATURE_<NAME>=true`); it is unrelated to the flags module above.

## Contributor notes — do not rely on these yet

1. **Fiat on/off-ramps** (`app/backend/src/fiat-ramps`) — everything is fabricated, including the SEP-24 interactive URLs. Do not build UI assuming real anchor behavior.
2. **Marketplace bids / real-time updates** — there is no backend or WebSocket server behind them; the frontend generates the data locally.
3. **Frontend payment signing** — `ActivePaymentState.tsx` produces a fake XDR. No transaction is actually signed or submitted from that state. The review's fee/reserve disclosure only reflects a supplied simulation payload; treat it as **Partial** until a real payment simulation is wired in (see [PAYMENT-REVIEW-COST-DISCLOSURE.md](./PAYMENT-REVIEW-COST-DISCLOSURE.md)).
4. **Reconciliation results** — observed values mirror expected values, so "everything reconciles" is not evidence of correctness.
5. **Stellar quote preflight** — always reports feasible; do not treat it as a real feasibility check.
6. **Mobile escrow registry sync** — 404s today due to the `/api` path prefix (mismatch #1). Fix the path before building on it.
7. **`admin/feature-flags` and `admin/audit`** — unguarded endpoints; adding guards must land together with auth-header changes in the frontend admin pages (mismatch #7).
8. **Mainnet anything on-chain** — the contract is not deployed to mainnet and all `mainnet.*` flags default to disabled. Treat all on-chain flows as testnet-only.
9. **Frontend discovery / teams pages** — pure scaffolding on mock or in-memory data. (Profile settings now persists to the backend; see the Frontend table.)
10. **Everything in `.kiro/specs/`** — requirements documents, not shipped behavior.

## How to use this map

- **Picking an issue?** "Mocked" rows paired with an existing Live backend module (e.g., discovery page vs the real `username/*` endpoints) are the highest-leverage wiring tasks. See [CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md](./CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md) for detailed selection guidance.
- **Building on a flow?** Anything not marked **Live** needs the notes column read first; **Partial** rows tell you exactly which segment is missing.
- **Promoting a capability to Live?** Follow the 9-point checklist in [CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md](./CONTRIBUTOR-CAPABILITY-SELECTION-GUIDE.md).
- **Preparing for Mainnet?** Verify the five promotion gateways and multisig approvals defined in [MAINNET-PROMOTION-AND-GOVERNANCE.md](./MAINNET-PROMOTION-AND-GOVERNANCE.md).
- **Changing a flow's status?** Update the relevant row **in the same PR**, using only the four status terms defined above. If the change also touches endpoint wiring, update [BACKEND-CLIENT-CONTRACT-MAP.md](./BACKEND-CLIENT-CONTRACT-MAP.md) too.
