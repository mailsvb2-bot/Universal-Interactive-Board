# Browser pairing deployment contract

The browser host has one canonical Gateway per shared board and retains the previous explicit private operator endpoints. The default local browser remains zero-network until the pairing action or a previously requested session is restored.

For an HTTPS reverse proxy, forward `POST /operator/board`, `POST /operator/board/<64 hex>/<action>` (including `revoke/<peer>`) and the existing invite endpoints to the browser host. Preserve the request Origin and Cookie headers on these operator routes; preserve Set-Cookie on responses; never log Authorization or Cookie. Forward `/room/<64 hex>` and the existing `/room` using the existing WSS upgrade, exact path, verified upstream TLS and connection limits. No cookie or Authorization forwarding is needed on WSS; the transport credential is sent inside WSS.

The host creates a sibling `<journal>.boards` directory under its existing writable state directory. Preserve that directory across deployments and backups. Never serve it as static files. No third-party QR service. The browser host terminates TLS and can read shared documents; this is not E2EE.

Capacity is intentionally bounded to 64 durable shared boards and 12 creations/minute in the host, plus reverse proxy request limits. Do not silently delete acknowledged boards when capacity is reached. Administrative archive/retention and production scaling remain separate work. Cookie owner lifetime is 30 days; phone session lease is one hour. Reconnect after network interruptions and page refresh preserves the lease; after host restart, the owner can reopen the journal but phone access must be reissued. Physical camera scan, latency and large-board performance must be measured before release.
