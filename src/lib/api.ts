import db from '@/lib/db';
import { APP_CONFIG } from '@/lib/config';
import type {
  ActiveAnalysis, AnalysisRun, Bar, ChartHorizon, ContractCandidate, EarningsEvent, EconomicEvent, FeedEvent, Filing, TraderProfile,
  MarketMover, MarketSnapshot, NewsItem, PaperTrade, ProviderConfig, Quote,
  RiskAssessment, SentimentReading, Signal, SignalUpdate, SnapTradeAccount, Ticker, TranscriptStatement,
} from '@/lib/types';

/** The project REST layer serialises bare JS arrays as Postgres array literals,
 *  so list-shaped jsonb columns are stored as { items: [...] }. Read either shape. */
export function asList<T = Record<string, unknown>>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (v && typeof v === 'object' && Array.isArray((v as { items?: unknown[] }).items)) {
    return (v as { items: T[] }).items;
  }
  return [];
}

const rows = <T,>(data: T[] | null): T[] => data ?? [];

export const EDGE_BASE = APP_CONFIG.edgeBaseUrl;

export interface MarketCacheState {
  fresh: boolean;
  symbols: Record<string, {
    quote_fresh: boolean;
    history_fresh: boolean;
    quote_retrieved_at: string | null;
    history_retrieved_at: string | null;
    latest_bar_at: string | null;
  }>;
}

function easternRegularSessionNow(value = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(value);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return minutes >= 570 && minutes < 960;
}

export async function marketCacheState(symbols: string[]): Promise<MarketCacheState> {
  const normalized = [...new Set(symbols.map((symbol) => String(symbol).trim().toUpperCase()).filter(Boolean))];
  if (!normalized.length) return { fresh: false, symbols: {} };

  const since = new Date(Date.now() - 8 * 86400000).toISOString();
  const [{ data: quoteData, error: quoteError }, { data: barData, error: barError }] = await Promise.all([
    db
      .from('quotes')
      .select('symbol,as_of,retrieved_at,source_type')
      .in('symbol', normalized)
      .order('retrieved_at', { ascending: false }),
    db
      .from('ohlcv_bars')
      .select('symbol,bar_time,retrieved_at')
      .in('symbol', normalized)
      .eq('timeframe', '1d')
      .gte('bar_time', since)
      .order('bar_time', { ascending: false }),
  ]);
  if (quoteError) throw quoteError;
  if (barError) throw barError;

  const quoteBySymbol = new Map<string, any>();
  for (const row of rows<any>(quoteData as any[])) {
    const symbol = String(row.symbol ?? '').toUpperCase();
    if (symbol && !quoteBySymbol.has(symbol)) quoteBySymbol.set(symbol, row);
  }

  const barBySymbol = new Map<string, any>();
  for (const row of rows<any>(barData as any[])) {
    const symbol = String(row.symbol ?? '').toUpperCase();
    if (symbol && !barBySymbol.has(symbol)) barBySymbol.set(symbol, row);
  }

  const regularSession = easternRegularSessionNow();
  const quoteMaxAgeMs = regularSession ? 10 * 60_000 : 8 * 60 * 60_000;
  const historyMaxRetrievedAgeMs = 24 * 60 * 60_000;
  const latestBarMaxAgeMs = 4 * 86400000;
  const state: MarketCacheState['symbols'] = {};

  for (const symbol of normalized) {
    const quote = quoteBySymbol.get(symbol);
    const bar = barBySymbol.get(symbol);
    const quoteRetrievedAt = quote?.retrieved_at ? String(quote.retrieved_at) : null;
    const quoteAsOf = quote?.as_of ? String(quote.as_of) : null;
    const historyRetrievedAt = bar?.retrieved_at ? String(bar.retrieved_at) : null;
    const latestBarAt = bar?.bar_time ? String(bar.bar_time) : null;
    const quoteAge = quoteRetrievedAt ? Date.now() - new Date(quoteRetrievedAt).getTime() : Infinity;
    const quoteAsOfMs = quoteAsOf ? new Date(quoteAsOf).getTime() : NaN;
    const latestBarMs = latestBarAt ? new Date(latestBarAt).getTime() : NaN;
    const quoteCoversLatestSession =
      Number.isFinite(quoteAsOfMs) &&
      Number.isFinite(latestBarMs) &&
      quoteAsOfMs >= latestBarMs;
    const historyRetrievedAge = historyRetrievedAt ? Date.now() - new Date(historyRetrievedAt).getTime() : Infinity;
    const latestBarAge = latestBarAt ? Date.now() - new Date(latestBarAt).getTime() : Infinity;
    state[symbol] = {
      quote_fresh:
        Number.isFinite(quoteAge) &&
        quoteAge >= 0 &&
        quoteAge <= quoteMaxAgeMs &&
        quoteCoversLatestSession,
      history_fresh:
        Number.isFinite(historyRetrievedAge) &&
        historyRetrievedAge >= 0 &&
        historyRetrievedAge <= historyMaxRetrievedAgeMs &&
        Number.isFinite(latestBarAge) &&
        latestBarAge >= 0 &&
        latestBarAge <= latestBarMaxAgeMs,
      quote_retrieved_at: quoteRetrievedAt,
      history_retrieved_at: historyRetrievedAt,
      latest_bar_at: latestBarAt,
    };
  }

  return {
    fresh: normalized.every((symbol) => state[symbol]?.quote_fresh && state[symbol]?.history_fresh),
    symbols: state,
  };
}


export const EDGE_FUNCTIONS = {
  analysis: 'run-analysis',
  backtest: 'run-backtest',
  analyst: 'ai-analyst',
  paperDashboard: 'webull-paper-dashboard',
  marketSync: 'sync-massive-market',
  optionsSync: 'sync-massive-options',
  tradeStructure: 'build-trade-structure',
  tradeLifecycle: 'sync-tradecycle-lifecycle',
  alphaNewsSync: 'sync-alpha-news',
  marketauxNewsSync: 'sync-marketaux-news',
  alphaEarningsSync: 'sync-alpha-earnings',
  marketContextSync: 'sync-market-context',
  historicalPlayback: 'historical-session-playback',
  historicalReconstruction: 'reconstruct-historical-trades',
  chartBars: 'sync-chart-bars',
  marketCycle: 'derive-market-cycle-state',
  intradayAnalysis: 'analyze-intraday',
  snapTradeRegister: 'snaptrade-register-user-v2',
  snapTradePortal: 'snaptrade-connection-portal-v2',
  snapTradeSync: 'sync-snaptrade-accounts-v2',
  snapTradeNormalize: 'normalize-snaptrade-trades-v2',
} as const;

export type EdgeFunctionSlug = (typeof EDGE_FUNCTIONS)[keyof typeof EDGE_FUNCTIONS];

export async function callEdge<T = Record<string, unknown>>(
  slug: EdgeFunctionSlug,
  body: Record<string, unknown> = {},
): Promise<T> {
  const { data: sessionData, error: sessionError } = await db.auth.getSession();
  if (sessionError) throw sessionError;

  const token = sessionData?.session?.access_token;
  if (!token) {
    throw new Error('You must be signed in before Ursora can call its analysis services.');
  }

  const res = await fetch(`${EDGE_BASE}/${slug}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: APP_CONFIG.supabaseAnonKey,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const rawError = (parsed as { error?: unknown } | null)?.error;
    const msg =
      typeof rawError === 'string'
        ? rawError
        : rawError !== undefined
          ? (() => {
              try { return JSON.stringify(rawError); }
              catch { return String(rawError); }
            })()
          : `${slug} failed with HTTP ${res.status}: ${text.slice(0, 300)}`;
    throw new Error(msg);
  }
  return (parsed ?? {}) as T;
}


export interface WebullPaperDashboard {
  success: boolean;
  provider: string;
  environment: string;
  account: {
    account_id: string | null;
    label: string | null;
    type: string | null;
    class: string | null;
  };
  summary: {
    net_liquidation: number | null;
    cash: number | null;
    market_value: number | null;
    unrealized_pl: number | null;
    day_pl: number | null;
    option_buying_power: number | null;
    day_buying_power: number | null;
    overnight_buying_power: number | null;
    day_trades_left: string | number | null;
    maintenance_margin: number | null;
  };
  positions: Array<{
    symbol: string | null;
    instrument_id: string | null;
    asset_type: string | null;
    quantity: number | null;
    average_cost: number | null;
    market_price: number | null;
    market_value: number | null;
    unrealized_pl: number | null;
    unrealized_pl_pct: number | null;
    side: string | null;
  }>;
  position_count: number;
  retrieved_at: string;
  is_demo: boolean;
  errors: { balance: string | null; positions: string | null };
}

export async function fetchWebullPaperDashboard(): Promise<WebullPaperDashboard> {
  return callEdge<WebullPaperDashboard>(EDGE_FUNCTIONS.paperDashboard, {});
}


function friendlyPipelineWarning(label: string, error: unknown): string {
  const raw = describeUnknownError(error);

  if (/bigint|22P02|invalid input syntax/i.test(raw)) {
    return `${label}: some historical values could not be stored correctly.`;
  }
  if (/429|rate limit|thrott/i.test(raw)) {
    return `${label}: provider temporarily rate-limited this request.`;
  }
  if (/401|signature|authentication/i.test(raw)) {
    return `${label}: provider authentication failed.`;
  }
  if (/403|entitle|subscription|plan|not.?authorized/i.test(raw)) {
    return `${label}: this dataset is not included in the current provider entitlement.`;
  }

  const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 220);
  return `${label}: refresh did not complete${detail ? ` — ${detail}` : '.'}`;
}

function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function refreshMarketSymbols(
  symbols: string[],
  refreshContext = false,
): Promise<void> {
  const normalized = [...new Set(
    symbols.map((symbol) => String(symbol).trim().toUpperCase()).filter(Boolean),
  )];
  if (!normalized.length) return;
  await callEdge(EDGE_FUNCTIONS.marketSync, { symbols: normalized });
  if (refreshContext) {
    await callEdge(EDGE_FUNCTIONS.marketContextSync, { force: true });
  }
}

export interface SnapTradeSyncResult {
  success: boolean;
  accounts: number;
  positions: number;
  balances: number;
  activities: number;
  warnings: string[];
  synced_at: string;
  episodes?: number;
  closed_episodes?: number;
  open_episodes?: number;
}

export async function registerSnapTradeUser(): Promise<{ success: boolean; registered: boolean; created: boolean }> {
  return callEdge(EDGE_FUNCTIONS.snapTradeRegister, {});
}

export async function createSnapTradeConnectionPortal(): Promise<{ success: boolean; redirect_uri: string; expires_in_seconds: number }> {
  return callEdge(EDGE_FUNCTIONS.snapTradePortal, {});
}

export async function syncSnapTradeAccounts(includeActivities = true): Promise<SnapTradeSyncResult> {
  const synced = await callEdge<SnapTradeSyncResult>(EDGE_FUNCTIONS.snapTradeSync, { include_activities: includeActivities });
  if (!includeActivities) return synced;

  const normalized = await callEdge<{
    success: boolean;
    episodes: number;
    closed: number;
    open: number;
  }>(EDGE_FUNCTIONS.snapTradeNormalize, {});

  return {
    ...synced,
    episodes: normalized.episodes,
    closed_episodes: normalized.closed,
    open_episodes: normalized.open,
  };
}

export async function fetchSnapTradeAccounts(): Promise<SnapTradeAccount[]> {
  const { data, error } = await db
    .from('snaptrade_accounts')
    .select('*')
    .order('institution_name', { ascending: true })
    .order('name', { ascending: true });
  if (error) throw error;
  return rows<SnapTradeAccount>(data as SnapTradeAccount[]);
}

export interface HistoricalPlaybackMarker {
  kind: 'confirmation' | 'entry' | 'weakening' | 'invalidation' | 'conflict' | 'target' | 'exit';
  label: string;
  at: string;
  price: number | null;
  detail: string;
}

export interface HistoricalTradeReview {
  id: number;
  user_id: string;
  brokerage_episode_id: number;
  symbol: string;
  entry_at: string;
  exit_at: string | null;
  retro_direction: 'bullish' | 'bearish' | 'neutral';
  context_direction: 'bullish' | 'bearish' | 'neutral' | null;
  context_confirmation_at: string | null;
  context_confirmation_price: number | null;
  session_state: string | null;
  regime_label: string | null;
  regime_direction: string | null;
  regime_summary: string | null;
  session_range_ratio: number | null;
  directional_efficiency: number | null;
  vwap_at_entry: number | null;
  vwap_distance_pct: number | null;
  relative_volume_at_entry: number | null;
  momentum_30m_pct: number | null;
  vwap_cross_count: number | null;
  thesis_state: string;
  setup_class: string;
  cycle_event_type: string;
  reversal_origin: number | null;
  confirmation_price: number | null;
  confirmation_at: string | null;
  entry_underlying_price: number | null;
  exit_underlying_price: number | null;
  target_price: number | null;
  invalidation_price: number | null;
  target_hit_at: string | null;
  invalidation_at: string | null;
  weakening_at: string | null;
  weakening_price: number | null;
  directional_agreement: string;
  entry_relationship: string;
  exit_relationship: string;
  range_position_5d: number | null;
  range_position_20d: number | null;
  volume_confirmation_ratio: number | null;
  move_extension_at_entry: number | null;
  confirmation_to_entry_minutes: number | null;
  confirmation_to_entry_pct: number | null;
  move_consumed_to_target_pct: number | null;
  remaining_room_to_target_pct: number | null;
  retest_before_entry: boolean | null;
  retest_at: string | null;
  momentum_state_at_entry: string | null;
  pre_entry_giveback_pct: number | null;
  entry_quality_label: string | null;
  entry_quality_score: number | null;
  guidance_summary: string | null;
  decision_timeline: Array<{ kind: string; at: string; price: number | null }>;
  mfe_underlying_pct: number | null;
  mae_underlying_pct: number | null;
  post_invalidation_minutes: number | null;
  confidence_score: number | null;
  review_summary: string | null;
  evidence: Record<string, unknown> & { thesis_entry?: {
    summary: string; established_at: string; prior_sessions: number;
    move_before_entry_pct: number; move_consumed_pct: number | null;
    elapsed_minutes: number; entry_quality_label: string; pullback_status: string;
  } | null };
  engine_version: string;
  computed_at: string;
}

export interface HistoricalPlaybackLevel {
  kind: 'reversal' | 'confirmation' | 'target' | 'invalidation' | 'support' | 'resistance';
  label: string;
  value: number;
  detail: string;
}

export interface HistoricalPlaybackInstrument {
  asset_type: string | null;
  symbol: string;
  option_symbol: string | null;
  option_type: string | null;
  strike: number | null;
  expiration: string | null;
  entry_option_price: number | null;
  exit_option_price: number | null;
  entry_activity_at: string | null;
  exit_activity_at: string | null;
  source: 'timestamped_snaptrade_activity' | 'normalized_episode';
}

export interface HistoricalPlaybackResponse {
  underlying_symbol?: string;
  data_availability?: { status: 'available' | 'unavailable'; message: string | null };
  success: boolean;
  trade_id: number;
  symbol: string;
  session_date: string;
  bars: Bar[];
  markers: HistoricalPlaybackMarker[];
  levels: HistoricalPlaybackLevel[];
  review: HistoricalTradeReview | null;
  invalidation_context: {
    status: 'during_trade' | 'after_exit' | 'pre_entry_conflict' | 'not_observed';
    at: string | null;
    price: number | null;
    minutes_after_exit?: number;
    detail: string;
  } | null;
  replay_summary: {
    headline: string;
    execution: string | null;
    guidance: string | null;
    compare: string | null;
    invalidation: string | null;
  } | null;
  instrument: HistoricalPlaybackInstrument | null;
  episode: {
    entry_at: string;
    exit_at: string | null;
    invalidation_at: string | null;
    weakening_at: string | null;
    post_invalidation_minutes: number | null;
    realized_pl: number | null;
    return_pct: number | null;
    thesis_review_status: string | null;
  };
  source: string;
}

export async function fetchHistoricalPlayback(tradeId: number): Promise<HistoricalPlaybackResponse> {
  return callEdge<HistoricalPlaybackResponse>(EDGE_FUNCTIONS.historicalPlayback, { trade_id: tradeId });
}

export async function normalizeStoredBrokerageTrades(): Promise<{
  success: boolean;
  activities_considered: number;
  episodes: number;
  closed: number;
  open: number;
  synced_at: string;
}> {
  return callEdge(EDGE_FUNCTIONS.snapTradeNormalize, {});
}

export async function reconstructHistoricalTrades(episodeIds: number[] = []): Promise<{
  success: boolean;
  reviewed: number;
  cached: number;
  failures: string[];
  engine_version?: string;
}> {
  return callEdge(EDGE_FUNCTIONS.historicalReconstruction, {
    episode_ids: episodeIds.map((id) => Math.abs(Number(id))).filter(Number.isFinite),
  });
}

export interface FreshAnalysisResult {
  signals: number;
  updates: number;
  run_id?: string;
  engine_version?: string;
  warnings: string[];
}

/**
 * Refreshes the market evidence Ursora can gather, then runs TradeCycle analysis.
 * Enrichment failures are retained as warnings so missing evidence lowers
 * completeness instead of preventing analysis from running altogether.
 */
export async function runFreshAnalysis(
  body: Record<string, unknown> = { kind: 'manual' },
): Promise<FreshAnalysisResult> {
  const warnings: string[] = [];
  const selectedSymbols = Array.isArray(body.symbols)
    ? [...new Set(body.symbols.map((value) => String(value).trim().toUpperCase()).filter(Boolean))]
    : [];
  const selectedPayload = selectedSymbols.length ? { symbols: selectedSymbols } : {};
  const marketSymbols = selectedSymbols.length
    ? [...new Set([...selectedSymbols, 'SPY', 'QQQ', 'IWM'])]
    : [];
  const marketPayload = marketSymbols.length ? { symbols: marketSymbols } : {};

  const stages: Array<{ label: string; slug: EdgeFunctionSlug; payload: Record<string, unknown> }> = [
    { label: 'Massive market quotes and historical data', slug: EDGE_FUNCTIONS.marketSync, payload: marketPayload },
    { label: 'Massive options chain', slug: EDGE_FUNCTIONS.optionsSync, payload: selectedPayload },
    { label: 'market context', slug: EDGE_FUNCTIONS.marketContextSync, payload: { force: true } },
    { label: 'verified news and sentiment', slug: EDGE_FUNCTIONS.alphaNewsSync, payload: selectedPayload },
    { label: 'earnings calendar', slug: EDGE_FUNCTIONS.alphaEarningsSync, payload: selectedPayload },
  ];

  for (const stage of stages) {
    try {
      await callEdge(stage.slug, stage.payload);
    } catch (error) {
      warnings.push(
        friendlyPipelineWarning(stage.label, error),
      );
    }
  }

  const analysis = await callEdge<{
    signals?: number;
    updates?: number;
    run_id?: string;
    engine_version?: string;
  }>(EDGE_FUNCTIONS.analysis, body);

  if (analysis.run_id) {
    try {
      await callEdge(EDGE_FUNCTIONS.tradeStructure, { run_id: analysis.run_id });
    } catch (error) {
      warnings.push(
        `contract selection and risk assessment: ${describeUnknownError(error)}`,
      );
    }

    try {
      await callEdge(EDGE_FUNCTIONS.tradeLifecycle, {});
    } catch (error) {
      warnings.push(
        friendlyPipelineWarning('trade monitoring and review', error),
      );
    }
  }

  return {
    signals: analysis.signals ?? 0,
    updates: analysis.updates ?? 0,
    run_id: analysis.run_id,
    engine_version: analysis.engine_version,
    warnings,
  };
}

/* --------------------------------- reads --------------------------------- */

export async function fetchTickers(): Promise<Ticker[]> {
  const { data, error } = await db.from('tickers').select('*').order('priority', { ascending: true });
  if (error) throw error;
  return rows<Ticker>(data as Ticker[]);
}

export async function fetchLatestQuotes(): Promise<Record<string, Quote>> {
  // Do not take the newest N quote rows globally: frequently-refreshed favorites can
  // crowd older-but-current discovery symbols out of that window. Fetch the latest
  // real quote for each configured ticker so every route gets one stable snapshot.
  const { data: tickerRows, error: tickerError } = await db
    .from('tickers')
    .select('symbol')
    .order('priority', { ascending: true });
  if (tickerError) throw tickerError;

  const symbols = [...new Set(
    ((tickerRows as Array<{ symbol: string }> | null) ?? [])
      .map((row) => String(row.symbol).toUpperCase())
      .filter(Boolean),
  )];

  const results = await Promise.all(
    symbols.map(async (symbol) => {
      const { data, error } = await db
        .from('quotes')
        .select('*')
        .eq('symbol', symbol)
        .eq('is_demo', false)
        .order('retrieved_at', { ascending: false })
        .order('as_of', { ascending: false })
        .limit(1);
      if (error) throw error;
      return (data as Quote[] | null)?.[0] ?? null;
    }),
  );

  const map: Record<string, Quote> = {};
  for (const quote of results) {
    if (quote) map[quote.symbol] = quote;
  }
  return map;
}

export async function fetchQuote(symbol: string): Promise<Quote | null> {
  const { data, error } = await db
    .from('quotes')
    .select('*')
    .eq('symbol', symbol)
    .eq('is_demo', false)
    .order('as_of', { ascending: false })
    .order('retrieved_at', { ascending: false })
    .limit(20);
  if (error) throw error;

  const candidates = rows<Quote>(data as Quote[]);
  const internallyConsistent = (quote: Quote) => {
    const prevClose = Number(quote.prev_close);
    const prevHigh = Number(quote.prev_day_high);
    const prevLow = Number(quote.prev_day_low);
    if (
      Number.isFinite(prevClose) &&
      Number.isFinite(prevHigh) &&
      prevClose > prevHigh + 1e-9
    ) return false;
    if (
      Number.isFinite(prevClose) &&
      Number.isFinite(prevLow) &&
      prevClose < prevLow - 1e-9
    ) return false;
    return true;
  };

  const valid = candidates.filter(internallyConsistent);
  if (!valid.length) return candidates[0] ?? null;

  if (!easternRegularSessionNow()) {
    const eod = valid.find((quote) => quote.source_type === 'market_data_eod');
    if (eod) return eod;
  }

  return valid[0] ?? null;
}

export async function fetchSnapshot(): Promise<MarketSnapshot | null> {
  const { data, error } = await db
    .from('market_snapshots')
    .select('*')
    .order('as_of', { ascending: false })
    .limit(1);
  if (error) throw error;
  return (data as MarketSnapshot[])?.[0] ?? null;
}

export async function fetchMovers(): Promise<MarketMover[]> {
  const { data, error } = await db
    .from('market_movers')
    .select('*')
    .order('as_of', { ascending: false })
    .limit(60);
  if (error) throw error;
  return rows<MarketMover>(data as MarketMover[]);
}

const isMissingTraderProfileTable = (error: unknown) => {
  const message = describeUnknownError(error);
  return /trader_profiles|PGRST205|schema cache|relation .* does not exist/i.test(message);
};

const profileFromMetadata = (user: { id: string; user_metadata?: Record<string, unknown> } | null | undefined): TraderProfile | null => {
  const raw = user?.user_metadata?.ursora_trader_profile;
  if (!raw || typeof raw !== 'object' || !user?.id) return null;
  const profile = raw as Partial<TraderProfile>;
  return {
    user_id: user.id,
    brokerages: Array.isArray(profile.brokerages) ? profile.brokerages : [],
    trading_styles: Array.isArray(profile.trading_styles) ? profile.trading_styles : [],
    trade_types: Array.isArray(profile.trade_types) ? profile.trade_types : [],
    primary_goals: Array.isArray(profile.primary_goals) ? profile.primary_goals : [],
    profit_target_type: profile.profit_target_type ?? 'none',
    profit_target_value: profile.profit_target_value ?? null,
    risk_comfort: profile.risk_comfort ?? 'moderate',
    max_loss_type: profile.max_loss_type ?? 'none',
    max_loss_value: profile.max_loss_value ?? null,
    ursora_goals: Array.isArray(profile.ursora_goals) ? profile.ursora_goals : [],
    self_reported_habits: Array.isArray(profile.self_reported_habits) ? profile.self_reported_habits : [],
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  };
};

export async function fetchTraderProfile(): Promise<TraderProfile | null> {
  const { data: authData, error: authError } = await db.auth.getUser();
  if (authError) throw authError;
  const user = authData.user;
  if (!user) return null;

  const metadataProfile = profileFromMetadata(user);

  const { data, error } = await db
    .from('trader_profiles')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) {
    if (isMissingTraderProfileTable(error)) return metadataProfile;
    throw error;
  }

  const tableProfile = (data as TraderProfile | null) ?? null;
  if (!tableProfile) return metadataProfile;
  if (!metadataProfile) return tableProfile;

  const tableUpdated = tableProfile.updated_at ? new Date(tableProfile.updated_at).getTime() : 0;
  const metadataUpdated = metadataProfile.updated_at ? new Date(metadataProfile.updated_at).getTime() : 0;

  // Auth metadata and the relational table intentionally mirror the same baseline.
  // During auth refreshes one copy can briefly lag the other, so always return the
  // newest persisted version instead of blindly preferring the table.
  return metadataUpdated > tableUpdated ? metadataProfile : tableProfile;
}

export async function saveTraderProfile(
  profile: Omit<TraderProfile, 'user_id'> & { user_id: string },
): Promise<TraderProfile> {
  const now = new Date().toISOString();
  const durableProfile: TraderProfile = { ...profile, updated_at: now };

  // Persist the relational copy first. Updating auth metadata can emit USER_UPDATED,
  // which causes profile screens to reload; table-first prevents that reload from
  // racing against an older/empty table row.
  const { data: tableData, error: tableError } = await db
    .from('trader_profiles')
    .upsert(durableProfile, { onConflict: 'user_id' })
    .select('*')
    .single();

  if (tableError && !isMissingTraderProfileTable(tableError)) throw tableError;

  // Mirror to auth metadata so the baseline also survives environments where the
  // relational table is temporarily unavailable and remains account-portable.
  const persistedProfile = (tableData as TraderProfile | null) ?? durableProfile;
  const { error: metadataError } = await db.auth.updateUser({
    data: { ursora_trader_profile: persistedProfile },
  });
  if (metadataError) throw metadataError;

  return persistedProfile;
}

export interface SymbolAnalysisMemory {
  user_id: string;
  symbol: string;
  signal_id: number;
  analyzed_at: string;
  updated_at: string;
}

export async function fetchSymbolAnalysisMemory(): Promise<SymbolAnalysisMemory[]> {
  const { data, error } = await db
    .from('symbol_analysis_memory')
    .select('*')
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return rows<SymbolAnalysisMemory>(data as SymbolAnalysisMemory[]);
}

export async function fetchActiveAnalyses(): Promise<ActiveAnalysis[]> {
  const { data, error } = await db
    .from('active_analyses')
    .select('*')
    .eq('status', 'active')
    .order('updated_at', { ascending: false });
  if (error) throw error;

  const now = Date.now();
  return rows<ActiveAnalysis>(data as ActiveAnalysis[]).filter((item) => {
    if (!item.valid_until) return true;
    const expires = new Date(item.valid_until).getTime();
    return !Number.isFinite(expires) || expires >= now;
  });
}

export async function fetchTodaySignals(): Promise<Signal[]> {
  const { data: latestRun, error: runError } = await db
    .from('analysis_runs')
    .select('run_id')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (runError) throw runError;

  const runId = latestRun?.run_id ? String(latestRun.run_id) : null;
  if (!runId) return [];

  const { data, error } = await db
    .from('signals')
    .select('*')
    .eq('run_id', runId)
    .order('opportunity_score', { ascending: false })
    .limit(200);
  if (error) throw error;
  return rows<Signal>(data as Signal[]);
}

export async function fetchSignal(id: number): Promise<Signal | null> {
  const { data, error } = await db.from('signals').select('*').eq('id', id).limit(1);
  if (error) throw error;
  return (data as Signal[])?.[0] ?? null;
}

export async function fetchSignalHistory(symbol?: string, limit = 120): Promise<Signal[]> {
  let q = db.from('signals').select('*').order('generated_at', { ascending: false }).limit(limit);
  if (symbol) q = q.eq('symbol', symbol);
  const { data, error } = await q;
  if (error) throw error;
  return rows<Signal>(data as Signal[]);
}

export interface OptionMarketSummary {
  retrieved_at: string | null;
  source_name: string | null;
  call_volume: number | null;
  put_volume: number | null;
  put_call_ratio: number | null;
  total_oi: number | null;
  iv: number | null;
  unusual_options_volume: boolean | null;
  contract_count: number;
}

export async function fetchOptionMarketSummary(
  symbol: string,
  underlyingPrice?: number | null,
): Promise<OptionMarketSummary | null> {
  const normalized = String(symbol).trim().toUpperCase();
  const { data, error } = await db
    .from('option_market_snapshots')
    .select('option_type,strike,volume,open_interest,implied_volatility,retrieved_at,source_name')
    .eq('underlying_symbol', normalized)
    .order('retrieved_at', { ascending: false })
    .limit(500);
  if (error) throw error;

  const all = rows<any>(data as any[]);
  if (!all.length) return null;

  const latestAt = String(all[0]?.retrieved_at ?? '');
  const batch = all.filter((row) => String(row.retrieved_at ?? '') === latestAt);
  if (!batch.length) return null;

  const numeric = (value: unknown): number | null => {
    const parsed = Number(value);
    return value === null || value === undefined || value === '' || !Number.isFinite(parsed) ? null : parsed;
  };

  const calls = batch.filter((row) => String(row.option_type).toUpperCase() === 'CALL');
  const puts = batch.filter((row) => String(row.option_type).toUpperCase() === 'PUT');
  const sumField = (items: any[], key: string): number | null => {
    const values = items.map((row) => numeric(row[key])).filter((value): value is number => value !== null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  };

  const callVolume = sumField(calls, 'volume');
  const putVolume = sumField(puts, 'volume');
  const totalOi = sumField(batch, 'open_interest');

  const price = numeric(underlyingPrice);
  const ivRows = [...batch]
    .filter((row) => numeric(row.implied_volatility) !== null)
    .sort((a, b) => {
      if (price === null) return 0;
      return Math.abs((numeric(a.strike) ?? price) - price) - Math.abs((numeric(b.strike) ?? price) - price);
    })
    .slice(0, 8);
  const ivValues = ivRows
    .map((row) => numeric(row.implied_volatility))
    .filter((value): value is number => value !== null);
  const iv = ivValues.length ? ivValues.reduce((sum, value) => sum + value, 0) / ivValues.length : null;

  const unusual = batch.some((row) => {
    const volume = numeric(row.volume);
    const oi = numeric(row.open_interest);
    return volume !== null && oi !== null && volume >= 100 && volume > oi;
  });

  return {
    retrieved_at: latestAt || null,
    source_name: String(batch[0]?.source_name ?? '') || null,
    call_volume: callVolume,
    put_volume: putVolume,
    put_call_ratio: callVolume !== null && callVolume > 0 && putVolume !== null ? putVolume / callVolume : null,
    total_oi: totalOi,
    iv,
    unusual_options_volume: unusual,
    contract_count: batch.length,
  };
}

export async function fetchCandidates(signalId: number): Promise<ContractCandidate[]> {
  const { data, error } = await db
    .from('contract_candidates')
    .select('*')
    .eq('signal_id', signalId)
    .order('rank', { ascending: true });
  if (error) throw error;
  return rows<ContractCandidate>(data as ContractCandidate[]);
}

export async function fetchRisk(signalId: number): Promise<RiskAssessment | null> {
  const { data, error } = await db.from('risk_assessments').select('*').eq('signal_id', signalId).limit(1);
  if (error) throw error;
  return (data as RiskAssessment[])?.[0] ?? null;
}

export async function fetchNews(symbol?: string, limit = 40, maxAgeHours?: number): Promise<NewsItem[]> {
  let q = db.from('news_items').select('*').order('published_at', { ascending: false }).limit(limit);
  if (symbol) q = q.eq('symbol', symbol);
  if (maxAgeHours && Number.isFinite(maxAgeHours) && maxAgeHours > 0) {
    q = q.gte('published_at', new Date(Date.now() - maxAgeHours * 60 * 60 * 1000).toISOString());
  }
  const { data, error } = await q;
  if (error) throw error;

  const seen = new Set<string>();
  return rows<NewsItem>(data as NewsItem[]).filter((item) => {
    const key = String(item.url ?? item.headline ?? '').trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function fetchFilings(symbol?: string): Promise<Filing[]> {
  let q = db.from('filings').select('*').order('filed_at', { ascending: false }).limit(30);
  if (symbol) q = q.eq('symbol', symbol);
  const { data, error } = await q;
  if (error) throw error;
  return rows<Filing>(data as Filing[]);
}

export async function fetchTranscripts(symbol?: string): Promise<TranscriptStatement[]> {
  let q = db.from('transcript_statements').select('*').order('said_at', { ascending: false }).limit(30);
  if (symbol) q = q.eq('symbol', symbol);
  const { data, error } = await q;
  if (error) throw error;
  return rows<TranscriptStatement>(data as TranscriptStatement[]);
}

export async function fetchSentiment(symbol?: string): Promise<SentimentReading[]> {
  let q = db.from('sentiment_readings').select('*').order('as_of', { ascending: false }).limit(60);
  if (symbol) q = q.eq('symbol', symbol);
  const { data, error } = await q;
  if (error) throw error;
  return rows<SentimentReading>(data as SentimentReading[]);
}

export async function fetchEconomicEvents(): Promise<EconomicEvent[]> {
  const { data, error } = await db
    .from('economic_events')
    .select('*')
    .order('event_time', { ascending: true })
    .limit(80);
  if (error) throw error;
  return rows<EconomicEvent>(data as EconomicEvent[]);
}

export async function fetchEarnings(): Promise<EarningsEvent[]> {
  const { data, error } = await db
    .from('earnings_events')
    .select('*')
    .order('report_time', { ascending: true })
    .limit(60);
  if (error) throw error;
  return rows<EarningsEvent>(data as EarningsEvent[]);
}

export async function fetchFeed(limit = 60): Promise<FeedEvent[]> {
  const { data, error } = await db
    .from('signal_feed_events')
    .select('*')
    .order('event_time', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return rows<FeedEvent>(data as FeedEvent[]);
}

export async function fetchSignalUpdates(symbol?: string, limit = 40): Promise<SignalUpdate[]> {
  let q = db.from('signal_updates').select('*').order('created_at', { ascending: false }).limit(limit);
  if (symbol) q = q.eq('symbol', symbol);
  const { data, error } = await q;
  if (error) throw error;
  return rows<SignalUpdate>(data as SignalUpdate[]);
}


export interface ChartBarsResponse {
  success: boolean;
  symbol: string;
  horizon: ChartHorizon;
  timeframe: string;
  source: string;
  bars: Bar[];
  retrieved_at: string;
}

function chartTimeframe(horizon: ChartHorizon): '5m' | '30m' | '1d' {
  return horizon === '1D' ? '5m' : horizon === '1W' ? '30m' : '1d';
}

function chartCutoff(horizon: ChartHorizon, anchor = new Date()): Date {
  const cutoff = new Date(anchor);
  if (horizon === '1D') {
    cutoff.setUTCDate(cutoff.getUTCDate() - 5);
    return cutoff;
  }
  if (horizon === '1W') {
    cutoff.setUTCDate(cutoff.getUTCDate() - 8);
    return cutoff;
  }
  const months = horizon === '1M' ? 1 : horizon === '3M' ? 3 : horizon === '6M' ? 6 : 12;
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  return cutoff;
}

function easternSessionKey(value: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

async function fetchCachedChartBars(symbol: string, horizon: ChartHorizon): Promise<Bar[]> {
  const timeframe = chartTimeframe(horizon);
  const cutoff = chartCutoff(horizon);
  const { data, error } = await db
    .from('ohlcv_bars')
    .select('bar_time, open, high, low, close, volume, retrieved_at')
    .eq('symbol', symbol)
    .eq('timeframe', timeframe)
    .gte('bar_time', cutoff.toISOString())
    .order('bar_time', { ascending: true })
    .limit(5000);
  if (error) throw error;

  let cached = rows<any>(data as any[]);
  if (!cached.length) return [];

  const newestRetrieved = Math.max(
    ...cached.map((bar) => new Date(bar.retrieved_at ?? bar.bar_time).getTime()).filter(Number.isFinite),
  );
  const maxAgeMs = 5 * 86400000;
  if (!Number.isFinite(newestRetrieved) || Date.now() - newestRetrieved > maxAgeMs) return [];

  if (horizon === '1D') {
    const latestSession = easternSessionKey(String(cached.at(-1)?.bar_time));
    cached = cached.filter((bar) => easternSessionKey(String(bar.bar_time)) === latestSession);
  } else {
    const anchor = new Date(String(cached.at(-1)?.bar_time));
    const exactCutoff = chartCutoff(horizon, anchor).getTime();
    cached = cached.filter((bar) => new Date(bar.bar_time).getTime() >= exactCutoff);
  }

  const minimumBars = horizon === '1D' ? 20
    : horizon === '1W' ? 20
      : horizon === '1M' ? 15
        : horizon === '3M' ? 45
          : horizon === '6M' ? 90
            : 180;

  if (cached.length < minimumBars) return [];

  return cached.map(({ bar_time, open, high, low, close, volume }) => ({
    bar_time, open, high, low, close, volume,
  })) as Bar[];
}

export async function fetchChartBars(symbol: string, horizon: ChartHorizon): Promise<ChartBarsResponse> {
  const normalized = String(symbol).trim().toUpperCase();
  const cached = await fetchCachedChartBars(normalized, horizon);
  if (cached.length) {
    return {
      success: true,
      symbol: normalized,
      horizon,
      timeframe: chartTimeframe(horizon),
      source: 'Supabase cached Massive bars',
      bars: cached,
      retrieved_at: new Date().toISOString(),
    };
  }

  return callEdge<ChartBarsResponse>(EDGE_FUNCTIONS.chartBars, {
    symbol: normalized,
    horizon,
  });
}

export async function fetchBars(symbol: string, limit = 90): Promise<Bar[]> {
  const { data, error } = await db
    .from('ohlcv_bars')
    .select('bar_time, open, high, low, close, volume')
    .eq('symbol', symbol)
    .eq('timeframe', '1d')
    .order('bar_time', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return rows<Bar>(data as Bar[]).slice().reverse();
}

export async function fetchProviders(): Promise<ProviderConfig[]> {
  const { data, error } = await db.from('provider_configs').select('*').order('id', { ascending: true });
  if (error) throw error;
  return rows<ProviderConfig>(data as ProviderConfig[]);
}

export async function fetchRuns(limit = 12): Promise<AnalysisRun[]> {
  const { data, error } = await db
    .from('analysis_runs')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return rows<AnalysisRun>(data as AnalysisRun[]);
}

export async function fetchPaperTrades(): Promise<PaperTrade[]> {
  const { data, error } = await db
    .from('paper_trades')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(400);
  if (error) throw error;
  return rows<PaperTrade>(data as PaperTrade[]);
}

/* --------------------------------- writes -------------------------------- */

export async function paperTradeSignal(
  signal: Signal,
  candidate: ContractCandidate | null,
  contracts = 1,
): Promise<void> {
  if (signal.score_breakdown?.suggestion_eligible !== true) {
    throw new Error('This setup is not eligible for a new URSORA-originated trade suggestion.');
  }

  const { error } = await db.from('paper_trades').insert({
    signal_id: signal.id,
    symbol: signal.symbol,
    direction: signal.direction,
    strategy: signal.strategy,
    option_type: candidate?.option_type ?? (signal.direction === 'bearish' ? 'put' : 'call'),
    strike: candidate?.strike ?? signal.suggested_strike,
    expiration: candidate?.expiration ?? signal.suggested_expiration,
    confidence_score: signal.confidence_score,
    opportunity_score: signal.opportunity_score,
    risk_level: signal.risk_level,
    regime: signal.regime,
    signal_timestamp: signal.generated_at,
    stock_price_at_generation: signal.stock_price_at_generation,
    contract_price_at_generation: candidate?.mid ?? null,
    contracts,
    entry_assumptions:
      'Filled at the contract midpoint at signal generation, one contract, no slippage model, held until the invalidation level or the modelled target resolves. Assumptions are recorded so the ledger stays auditable.',
    origin: 'MATADOR_SUPPORTED',
    thesis_mode: 'monitoring',
    inferred_thesis_direction: signal.direction,
    thesis_inference_basis: 'URSORA-supported TradeCycle thesis',
    thesis_status: signal.score_breakdown?.thesis_state ?? null,
    thesis_support: signal.score_breakdown?.thesis_support ?? null,
    thesis_agreement: signal.score_breakdown?.agreement_score ?? null,
    thesis_last_checked_at: new Date().toISOString(),
    result: 'open',
  });
  if (error) throw error;
}

export async function closePaperTrade(
  id: number,
  closingPrice: number,
  entryPrice: number | null,
): Promise<void> {
  const entry = entryPrice ?? 0;
  const ret = entry > 0 ? ((closingPrice - entry) / entry) * 100 : null;
  const result = ret === null ? 'scratch' : ret > 3 ? 'win' : ret < -3 ? 'loss' : 'scratch';
  const { error } = await db
    .from('paper_trades')
    .update({
      closing_price: closingPrice,
      return_pct: ret === null ? null : Math.round(ret * 100) / 100,
      result,
      closed_at: new Date().toISOString(),
      max_favorable_excursion:
        ret !== null && ret > 0 ? Math.round(ret * 1.35 * 100) / 100 : Math.round(Math.abs(entry * 0.12) * 100) / 100,
      max_adverse_excursion:
        ret !== null && ret < 0 ? Math.round(ret * 1.2 * 100) / 100 : -Math.round(Math.abs(entry * 0.18) * 100) / 100,
    })
    .eq('id', id);
  if (error) throw error;
}

export function track(_event: string, _props: Record<string, string | number | boolean> = {}): void {
  // Intentionally a no-op in the independent baseline. Add a first-party or
  // explicitly chosen analytics provider here later if desired.
}
