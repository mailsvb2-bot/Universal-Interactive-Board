# Closure map — bootstrap
| Block | Priority | Evidence | Status |
|---|---|---|---|
| Canonical specification | P0 | v2.3, 130 sections | Stored |
| Complete stroke validation and deduplication | P0 | Rust implementation, unit tests; CI 47790434590 green | Partial |
| Input sampling, filtering, calibration, coordinate mapping | P0 | Pointer lifecycle, viewport, final ink filter | Partial; calibration/device adapters open |
| Browser/mobile/desktop rendering | P0 | None | Open |
| Secure LAN pairing and synchronization | P0 | Versioned stroke/ACK codec, room/write gate, bounded in-flight set, durable receive and retry | Partial; room runtime, expiring grants, revocation, preview lifecycle and bounded stream framing implemented; cryptographic pairing, concrete TLS/WebRTC adapter, bounded replay from the durable journal added; persisted per-peer ACKs, efficient missing-set reconciliation and device tests open |
| Durable journal, recovery and ACK | P0 | Versioned CRC frames, sync_all before local commit, replay, fail-closed | Partial; OS file lock and explicit incomplete-tail recovery tested in CI 47795775337; protocol durable ACK added; new CI pending; parent directory durability and partial magic recovery open |
| Resource governor and local diagnostics | P0 | Replay packet/byte budgets, global transient preview budget, aggregate diagnostics, thermal/profile policy | Partial; sensor adapters, rendering and actual energy measurements open |
| Zero-cloud and thermal device acceptance | P0 | None | Open |
| Other P1/P2 modules | P1/P2 | None | Open |
Stop condition: physical phone-to-PC acceptance, secure pairing, durable operations, WAN-denied network capture, measured input latency and energy/thermal testing. No readiness percentage inferred from code count.
RoomRuntime connects InputEngine, Session, Previews, SyncSession and JournaledBoard. Grants are in-process authorization records, not network credentials. Stream framing does not establish authentication or encryption; no raw network listener is exposed.

Replay uses the existing immutable durable stroke set. A fresh grant replays from scratch; duplicate commits are safe. ACK knowledge is volatile and no global convergence is claimed. Thermal policy suppresses optional remote previews but never discards durable operations. No actual thermal measurements are inferred.

Native LAN adapter: TLS 1.3, explicit private/local endpoint, certificate supplied out of band, random single-use invitation and lease, existing RoomRuntime protocol and durable ACK. No discovery, QR UI, persistent trusted identity, client certificate or browser adapter yet. Blocking prototype; device and denial-of-service acceptance remain open.

Browser local prototype: Rust WASM ABI, shared input preparation and canonical validation, Canvas renderer, coalesced pointer batches, IndexedDB transaction completion before commit confirmation, restoration. Native file journal remains native. Browser TLS/WebRTC, multi-tab coordination, hardware/energy tests and full UI acceptance open.

Browser-host prototype: explicit HTTPS TLS 1.3 endpoint, same-origin WSS, shared Invitations and RoomRuntime, editor/viewer grants, durable commit and bounded replay to the viewer. Local browser store supplies retry on new invitation. Loopback HTTPS/WSS stand transfers actual WASM stroke bytes to a second WASM instance. No claim of live in-progress preview broadcasting, physical devices, QR rendering, automatic reconnect or multi-room support. Existing local strokes are uploaded only after explicit user confirmation; one room per origin.

Guest board pairing: isolated Gateway and journal per automatically created board; one click issues editor QR, creator connects to the same board. Existing private operator API preserved. Bounded directory (64); persistent guest credentials/reopen, expiry/cleanup, multi-tab isolation, proxy routes, device acceptance and CI remain open. No production deployment. Local preflight unavailable in GitHub-only workflow; CI required before merge.

Guest board recovery and isolation (draft evidence): creator capability is HttpOnly/Secure/SameSite=Strict, scoped to board operator path; server stores only HMAC verifier and expiry beside the durable journal. Guests exchange the one-use QR for a scoped HttpOnly device cookie, and obtain rotating transport credentials through the existing Invitations registry without extending the lease. Participant list/revocation uses canonical Gateway grants. Browser guest IndexedDB is isolated by board ID; tab metadata contains no credentials. Owner journal can reopen after host restart; guest cookie registry is currently memory-only, so a host restart needs a new QR for the phone, not a document reset. No automated deletion of acknowledged server documents; 64-board capacity, archive/retention management, E2EE and cross-tab coordination remain open. No server changed; local preflight unavailable, CI required.

Guest recovery implementation: board-local device registry stores hashed credentials, absolute expiry and durable revocation records; Gateway uses an epoch-anchored monotonic clock and restores peer allocation above active restored IDs. QR and transport secrets remain volatile. CI and restart/clock rollback/storage fault acceptance pending; no deployment or physical acceptance claimed.

Browser network lifecycle: RoomConnection owns explicit connection intent, offline invalidation, retry identity and foreground deadline recovery. Browser online/offline/pageshow/visibility events feed that owner; manual pause and rejected credentials suppress automatic recovery. Regression tests cover stale token completion and cancelled retry callbacks. Local preflight and physical network-switch acceptance are not established; CI required before merge. Offline editing after exhausted recovery and portable document import/export remain open.
