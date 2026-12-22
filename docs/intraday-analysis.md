# Intraday scenario analysis
The ticker Analysis page has a separate Intraday tab. It requests one bounded Massive 5-minute aggregate history, including observed premarket and regular-session bars, then derives completed 15m, 30m and 1h bars aligned to each Eastern session's start. This is intentionally separate from the standard saved 1–5 day TradeCycle thesis; it generates no option recommendations and does not submit orders.

The report describes price structure, three-candle price change, observed support/resistance, 20-period two-standard-deviation Bollinger Bands where sufficient, and volume against at least three prior matching ET session slots. Incomplete/sparse buckets are omitted rather than forward-filled. A conservative provider watermark excludes the final potentially partial 5m bar. The UI displays phase, timestamps, age at retrieval and delay caveats. Data is fetched on tab open or Refresh; this is not a streaming service (warm instances cache per symbol for 60 seconds).

The opening scenarios are symmetric:
- Before the open, a premarket rejection and directionally consistent pressure can establish an anticipated scenario.
- An opening-hour breach of the observed premarket boundary is developing. A subsequent reclaim and separate directional candle holding the sweep extreme confirms the **pattern**, not a trade recommendation.
- Two consecutive completed closes beyond the boundary before reclaim, or a close beyond the sweep extreme after confirmation, invalidate the scenario.
- A target touch after confirmation resolves the scenario; a target already touched by confirmation expires it. No-sweep scenarios expire after the observed opening hour.
- Thin, stale or missing data is labeled unavailable (minimum 12 premarket candles, 85% elapsed premarket slots, contiguous elapsed regular slots, provider watermark within 30 minutes). Extended-hours values reflect eligible trades only. The selected 85%/30-minute thresholds are deliberately conservative operational heuristics, not empirically optimized.
- Statuses are reconstructed as of the current snapshot; they are not stored historical predictions, calibrated odds or an automated execution gate.

## Deployment
1. Run the repository frontend build and tests with dependencies installed: npm install (the repository does not currently contain a lockfile), npm run build, node --test tests/*.test.cjs.
2. Deploy analyze-intraday to the **URSORA** Supabase project specified in supabase/config.toml (not Oreva/Trellis) with the same MASSIVE_API_KEY already used for chart bars. The function validates the Supabase user token itself, requires JWT verification, and checks the existing MFA/agreement RPC with the caller's JWT before touching Massive or the cache. Include both index.ts and engine.ts.
3. Publish the frontend only once the endpoint is deployed. Open a non-demo ticker's Analysis > Intraday, refresh, and confirm current-session timestamps, coverage, provider entitlement, and all three horizons. Verify error handling if data is unavailable.
4. No SQL migration is required; the function does not write market or user tables. Existing chart and signal functions are unchanged.

Unit tests use synthetic bars; real provider access, production runtime and UI build must be validated before release. No claim is made that the scenarios are statistically profitable.
