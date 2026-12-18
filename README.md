# inky-mcp

WYRE-owned MCP sidecar for the [INKY Phish Fence](https://docs.inkyphishfence.com/overview) External API.

**v1 is read-only:** billing / mailbox counts (`inky_usage_*`, `inky_billable_users_list`), teams / estate discovery, plus the other stable and beta reads listed in the design doc. No write or remediation tools.

Design reference: [WYRE-AI/conduit#2961](https://github.com/WYRE-AI/conduit/pull/2961) (`design-docs/inky-connector.md`).

## Gateway mode (Conduit)

| Item | Value |
| --- | --- |
| `AUTH_MODE` | `gateway` (required; only `gateway` \| `env` accepted — blank/unset/unknown refuse to listen) |
| Endpoints | `POST /mcp`, `GET /health` |
| Tenant headers | `X-Inky-Api-Key` (required), `X-Inky-Region` (`us` \| `eu`, **required** — gateway must forward the tenant region; no process-default fallback) |
| Tool tiers | `X-Conduit-Tool-Tiers` **required** in gateway mode (Conduit always sends it for `forwardToolTiers` vendors; empty = no tools) |
| Upstream auth | `X-API-Key` (mapped from the gateway header) |
| Region hosts | `us` → `https://api.inkyphishfence.com`, `eu` → `https://api.eu.inkyphishfence.com` |
| S2S | `X-Gateway-S2S` HMAC over `CONDUIT_S2S_SECRET` (fail-closed on empty/placeholder) |

Missing, blank, or unknown `X-Inky-Region` returns **400** before any upstream call (the process `INKY_REGION` / default is used only in `AUTH_MODE=env` / stdio). Free-form base URLs are never accepted. The API key is never logged.

**Ingress:** Deploy the sidecar behind internal-only ingress so only Conduit can reach `POST /mcp`. The sidecar does not authenticate Conduit's tier decision beyond requiring `X-Conduit-Tool-Tiers` (missing → 400; blank → zero tools; unknown tokens → 400). S2S proves the caller shares `CONDUIT_S2S_SECRET`; it does not bind tiers into the HMAC.

## Local development

```bash
npm ci
npm test
npm run build
MCP_ALLOW_INSECURE_DEV=1 MCP_TRANSPORT=http AUTH_MODE=gateway npm run start:http
```

Copy `.env.example` for stdio / env mode. Generate a real `CONDUIT_S2S_SECRET` with `openssl rand -hex 32` for non-dev HTTP.

## Tool tiers

Classification is recorded in [`tiers/inky-tool-tiers.json`](tiers/inky-tool-tiers.json) (`sec-reviewed`, [WYREAI-2289](https://linear.app/wyre-ai/issue/WYREAI-2289)). Runtime metadata matches (`wyre/tier` on each tool; `INKY_TOOL_TIERS` + `X-Conduit-Tool-Tiers` narrowing). Unclassified tools must not default to admin. PII and message-metadata reads are `admin`.

In **gateway** mode the process tier set is never used as a fallback when the header is absent: Conduit always forwards `X-Conduit-Tool-Tiers` (possibly empty). Fleet tokens are `read,write,admin`; this sidecar enables only `read` and `admin` from that list (`write` is ignored).

| Tier | Tools |
| --- | --- |
| **read** | `inky_status`, `inky_teams_list`, `inky_teams_get`, `inky_teams_find`, `inky_usage_get`, `inky_usage_history`, `inky_statistics_get`, `inky_result_types_list` |
| **admin** | `inky_test_connection`, `inky_billable_users_list`, `inky_messages_search`, `inky_threat_summary`, `inky_reported_mail_list`, `inky_reported_mail_get`, `inky_reported_mail_item_actions`, `inky_allow_list_list`, `inky_allow_list_get`, `inky_block_list_list`, `inky_block_list_get`, `inky_vips_list`, `inky_vips_get`, `inky_admins_list`, `inky_admins_get` |

## Reported-mail polling and output budget

`inky_reported_mail_list` returns `poll_from` for the next incremental poll. If a page exceeds `INKY_MAX_OUTPUT_CHARS`, the sidecar shortens the delivered `records`, sets `delivery_incomplete`, clears `next_cursor`, and **withholds** `poll_from` so callers do not advance past omitted rows. Dropped rows are listed in `omitted_records` as `{ team_id, record_id }` (accumulated across every budget-reduction pass) so each can still be fetched with `inky_reported_mail_get`. If even the id list would exceed the budget, the response keeps as many ids as fit, sets `omitted_records_truncated` / `omitted_count`, and includes a continuation hint (rerun with a smaller list `limit`). List projections also cap user-reports per item (`reports_omitted` when truncated); **get** does not apply that cap.

**Get limits (v1, no redesign):** `inky_reported_mail_get` takes `max_items` as a **prefix** of the upstream item list (default 100, hard max 500). There is no item offset or cursor, so lowering `max_items` cannot reach later items. If the first projected item alone exceeds `INKY_MAX_OUTPUT_CHARS`, fitToBudget may drop items without returning their ids — raise the budget or keep `max_items` large enough that early items still fit.

**Upstream body cap:** Before projection, the HTTP client rejects an INKY response larger than `INKY_MAX_RESPONSE_BYTES` (default 5 MiB; supported range 64 KiB–50 MiB). That path returns a specific `response_too_large` recovery hint — raise `INKY_MAX_RESPONSE_BYTES` within range. Raising only `INKY_MAX_OUTPUT_CHARS` does not help, and lowering `max_items` cannot help either: it only changes the local projection after the upstream body is already received.

Recovery stays with the triage consumer: keep the previous checkpoint, retry with a smaller `limit` / narrower filters, or fetch heavy / omitted records via `inky_reported_mail_get`. A single oversized record can still stall list progress at the minimum page size — that is intentional fail-visible behavior, not silent acknowledgment.

## Out of scope (v1)

- Write / remediation tools (`INKY_ENABLE_WRITE_TOOLS` later)
- Partner HMAC `_integration` signing
- Vendor-hosted MCP / GHCR publish from this PR
- Conduit catalog entry (blocked until image + SEC tiers ship)

## License

Apache-2.0
