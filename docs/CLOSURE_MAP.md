# Closure map — bootstrap
| Block | Priority | Evidence | Status |
|---|---|---|---|
| Canonical specification | P0 | v2.3, 130 sections | Stored |
| Complete stroke validation and deduplication | P0 | Rust implementation, unit tests; CI 47790434590 green | Partial |
| Input sampling, filtering, calibration, coordinate mapping | P0 | Pointer lifecycle, viewport, final ink filter | Partial; calibration/device adapters open |
| Browser/mobile/desktop rendering | P0 | None | Open |
| Secure LAN pairing and synchronization | P0 | None | Open |
| Durable journal, recovery and ACK | P0 | Versioned CRC frames, sync_all before local commit, replay, fail-closed | Partial; OS file lock and explicit incomplete-tail recovery implemented; CI pending; parent directory durability, partial magic recovery and remote ACK open |
| Resource governor and local diagnostics | P0 | None | Open |
| Zero-cloud and thermal device acceptance | P0 | None | Open |
| Other P1/P2 modules | P1/P2 | None | Open |
Stop condition: physical phone-to-PC acceptance, secure pairing, durable operations, WAN-denied network capture, measured input latency and energy/thermal testing. No readiness percentage inferred from code count.