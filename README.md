# inky-mcp

WYRE-owned MCP sidecar for the [INKY Phish Fence](https://docs.inkyphishfence.com/overview) External API.

**v1 is read-only:** billing / mailbox counts (`inky_usage_*`, `inky_billable_users_list`), teams / estate discovery, plus the other stable and beta reads listed in the design doc. No write or remediation tools.

Design reference: [WYRE-AI/conduit#2961](https://github.com/WYRE-AI/conduit/pull/2961) (`design-docs/inky-connector.md`).

## Gateway mode (Conduit)

| Item | Value |
| --- | --- |
| `AUTH_MODE` | `gateway` |
| Endpoints | `POST /mcp`, `GET /health` |
| Tenant headers | `X-Inky-Api-Key` (required), `X-Inky-Region` (`us` \| `eu`, optional; default `us`) |
| Upstream auth | `X-API-Key` (mapped from the gateway header) |
| Region hosts | `us` → `https://api.inkyphishfence.com`, `eu` → `https://api.eu.inkyphishfence.com` |
| S2S | `X-Gateway-S2S` HMAC over `CONDUIT_S2S_SECRET` (fail-closed on empty/placeholder) |

Any other region returns **400**. Free-form base URLs are never accepted. The API key is never logged.

## Local development

```bash
npm ci
npm test
npm run build
MCP_ALLOW_INSECURE_DEV=1 MCP_TRANSPORT=http AUTH_MODE=gateway npm run start:http
```

Copy `.env.example` for stdio / env mode. Generate a real `CONDUIT_S2S_SECRET` with `openssl rand -hex 32` for non-dev HTTP.

## Tool tiers

Classification is recorded in [`tiers/inky-jev-tiers.json`](tiers/inky-jev-tiers.json) (`classified-jev`, model `jev-latest`, 2026-12-16). Runtime metadata matches those ratings (`wyre/tier` on each tool; `INKY_TOOL_TIERS` + `X-Conduit-Tool-Tiers` narrowing). Unclassified tools must not default to admin.

## Out of scope (v1)

- Write / remediation tools (`INKY_ENABLE_WRITE_TOOLS` later)
- Partner HMAC `_integration` signing
- Vendor-hosted MCP / GHCR publish from this PR
- Conduit catalog entry (blocked until image + Jev tiers ship)

## License

Apache-2.0
