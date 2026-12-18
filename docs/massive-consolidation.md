# Massive-first consolidation — staged, not active in production

## Scope
One server-side Massive credential and a normalized set of market-data capabilities. Keep SnapTrade as the authorized brokerage/account-history connector (Massive market feeds are not a brokerage connection). Do not change trade execution, agreement gates, or user data.

## Capability inventory
| Dataset | Current URSORA path | Massive path | Migration status |
| --- | --- | --- | --- |
| Stock quotes, daily and intraday stock/option bars | Massive | /v2/snapshot; /v2/aggs/ticker/... | Existing |
| Current option chain, delta, gamma, theta, vega, IV, OI, volume | sync-massive-options | /v3/snapshot/options/{underlying} | Staged transport, field-coverage and latency corrections |
| Ticker news and categorical sentiment | Marketaux, prior Alpha/Yahoo | /v2/reference/news | Disabled new Edge Function, ready for database/entitlement validation |
| Upcoming earnings and revisions | Alpha Vantage | /benzinga/v1/earnings | Read adapter staged; separately entitled, production ingestion pending safe schema/idempotency validation |
| Treasury yields | FRED DGS10/DGS2 | /fed/v1/treasury-yields | Read adapter staged; verify data/date and cache before switching market-context |
| Sector ETFs | Massive, Yahoo fallback | Massive stock snapshots/aggregates | Existing; only remove fallback after entitlement verification or operator selects strict mode |
| Gold spot | Alpha Vantage | Forex C:XAUUSD under Currencies subscription | Verify coverage; do not substitute ETF/futures for spot |
| VIX index | Unavailable in market context | Indices I:VIX | Separately entitled; verify |
| Broad trade-weighted USD index and WTI spot | FRED | No equivalent verified in the selected Massive plans | Keep exact source or explicitly unavailable, not a mislabeled ETF/futures proxy |
| Historical Greeks and implied volatility | Historical playback currently uses bars and brokerage fills | /options/v1/analytics | Read adapter staged; never label daily 15:45 ET data as execution-time Greeks |
| Actual fills/holdings/account balances | SnapTrade | Not a market-data capability | Keep |

Provider docs: https://massive.com/docs/rest/stocks/news ; https://massive.com/docs/rest/partners/benzinga/earnings ; https://massive.com/docs/rest/economy/treasury-yields ; https://massive.com/docs/rest/options/analytics/greeks-iv

## Safety and commissioning gates
- Confirm the exact Stocks, Options, Indices, Currencies, historical analytics and partner entitlements using server-side test requests. A key being accepted for one endpoint is not proof all endpoints are licensed. If URSORA serves other users, confirm the applicable commercial redistribution/display and analytical use rights with Massive before activation.
- Obtain authorized access to project xnwpkoddbdkzrodubtyi. Inspect deployed functions, tables, migrations, RLS/grants and provider configuration before deployment. Do not alter a Trellis project. Keep existing ingestion live until replacement end-to-end validation.
- Review the staged news function against the original news scheduler. Seed a dedicated `massive_news` row in `news_provider_limits` with a deliberately chosen daily cap and reserves for the actual Massive plan; keep the existing server-only quota RPC and audit provider state. Do not set `MASSIVE_NEWS_ENABLED=true` until that is confirmed. Use one bounded page per reserved call. The refresh-state table currently has a single row per symbol: don't run old and new news writers simultaneously after switching.
- Verify ticker/news dedupe and per-ticker sentiment. No invented numerical sentiment strength, impact, confidence, or broad-market sentiment. Store first receipt/publication timestamps separately; historical evidence may not have been available at publication time.
- Test quote snapshot fields independently: last_quote and last_trade depend on plan, Greeks can be absent in valid responses, and an incomplete options chain is not stored as a complete fresh batch. The current chain bounds cover 7–60 DTE and a selected strike window, not the entire market. Do not apply aggregate IV/flow to contracts outside the queried scope. The current downstream 1,000-contract batch bound remains; larger chains need end-to-end pagination improvements before increasing it.
- For earnings, verify date/time and confirmation semantics, preserve projected vs confirmed and distinguish unknown report time, and implement provider-event identity before activating writes. Never remove previously stored events before successful replacement. For treasury yields verify observation dates and preserve units.
- Select strict Massive-only vs entitlement-aware fallback with the operator. Unsupported components must remain missing rather than fabricated; no change to production fallback behavior has been made on this branch.
- Deploy backend first, validate existing/new function auth, valid and invalid subscriptions, cache freshness, no-data and rate-limit behavior, then update frontend analysis and login/background calls and provider tiles. Only then retire obsolete market-data secrets and functions. Preserve any existing data and source attribution.

## Local verification
`node --test tests/massive.test.ts` (Node 24 or compatible TypeScript support). Mocks verify origin-safe Bearer auth, bounded pagination, subscription/rate errors, per-ticker news sentiment, official endpoint filters, and quote latency/missing-value handling. No calls to the live Massive key or production database were made.

## Confirmed Options Starter configuration
The operator confirmed Options Starter (individual subscription). Its published coverage includes current Greeks and IV, current open interest, delayed aggregates and chain snapshots; individual trades and quotes are not included. Do not enable historical Greeks analytics without a separate entitlement. See https://massive.com/pricing?product=options and https://massive.com/knowledge-base/article/does-massive-have-an-endpoint-that-returns-the-latest-trades-quotes-and-aggregates-in-one-request .

Set `MASSIVE_OPTIONS_TIER=starter` in the actual URSORA project when verifying deployment. The configured tier supplies a latency label for aggregate-only responses; if API quotes or trades report a different timeframe, use the observed timeframe. Normalization limits premium math to standard 100-share contracts and excludes invalid/nonstandard records. The latest-chain coverage UI reads the actual stored Massive batch separately from immutable analysis evidence, reports field counts and nearest-strike descriptive observations, and does not interpret aggregate close as a bid/ask midpoint. Research candidates require observed delta and an observed price; missing volume/OI are null. All option analysis and candidate reads exclude demo or prior non-Massive sources.

Tests: `node --test tests/massive.test.ts tests/option-market-summary.test.ts`. The existing 1,000-contract end-to-end bound is unchanged; large chains that cannot be completely retrieved remain unrefreshed and must be addressed with verified pagination across all consumers before expanding. No live access has been validated.
