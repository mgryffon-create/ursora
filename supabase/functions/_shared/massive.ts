/**
 * Massive REST transport. The API key is accepted from server-side configuration
 * only, never added to query parameters or forwarded to arbitrary next_url hosts.
 */
export class MassiveError extends Error {
  readonly status: number;
  readonly capability?: string;
  constructor(message: string, status: number, capability?: string) {
    super(message);
    this.name = 'MassiveError';
    this.status = status;
    this.capability = capability;
  }
  get notEntitled() { return this.status === 401 || this.status === 403; }
}

const origin = 'https://api.massive.com';
type Params = Record<string, string | number | boolean | undefined>;
type JsonObject = Record<string, any>;

export function massiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function massiveUrl(path: string, params: Params = {}): URL {
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('Invalid Massive pagination origin.');
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  for (const key of Array.from(url.searchParams.keys())) {
    if (/^api_?key$/i.test(key)) url.searchParams.delete(key);
  }
  return url;
}

export function createMassiveClient(apiKey: string, fetcher: typeof fetch = fetch) {
  if (!apiKey.trim()) throw new Error('MASSIVE_API_KEY is not configured.');
  async function get(path: string, params: Params = {}, capability?: string): Promise<JsonObject> {
    const url = massiveUrl(path, params);
    const response = await fetcher(url, {
      headers: { Authorization: 'Bearer ' + apiKey.trim(), Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    let data: JsonObject;
    try { data = await response.json(); }
    catch { throw new MassiveError('Massive returned a non-JSON response (HTTP ' + response.status + ').', response.status, capability); }
    if (!response.ok || (typeof data.status === 'string' && /^(ERROR|NOT_AUTHORIZED|UNAUTHORIZED|FORBIDDEN)$/i.test(data.status))) {
      const denied = /^(NOT_AUTHORIZED|UNAUTHORIZED|FORBIDDEN)$/i.test(String(data.status));
      const status = !response.ok ? response.status : denied ? 403 : 502;
      const meaning = status === 401 || status === 403 ? 'API key or subscription does not authorize this dataset' : status === 429 ? 'rate limit reached' : 'upstream request failed';
      throw new MassiveError('Massive ' + (capability || 'request') + ': ' + meaning + ' (HTTP ' + status + ').', status, capability);
    }
    return data;
  }
  async function pages(path: string, params: Params = {}, maxPages = 5, capability?: string) {
    let next: string | null = path;
    const results: JsonObject[] = [];
    let count = 0;
    const visited = new Set<string>();
    while (next && count < maxPages) {
      const url = massiveUrl(next, count === 0 ? params : {});
      if (visited.has(url.href)) throw new MassiveError('Massive pagination loop.', 502, capability);
      visited.add(url.href);
      const payload = await get(url.href, {}, capability);
      if (Array.isArray(payload.results)) results.push(...payload.results);
      next = typeof payload.next_url === 'string' && payload.next_url ? payload.next_url : null;
      count++;
    }
    return { results, pages: count, complete: !next };
  }
  return { get, pages };
}

export type MassiveClient = ReturnType<typeof createMassiveClient>;

export function quoteTimeframe(item: JsonObject): string {
  const frames = [item.last_quote?.timeframe, item.last_trade?.timeframe].filter(Boolean).map(v => String(v).toUpperCase());
  // Never describe a mixed or unknown payload as real-time.
  if (!frames.length) return 'snapshot · quote latency unreported';
  if (frames.every(v => v === 'REAL-TIME')) return 'real-time quotes/trades';
  if (frames.some(v => v === 'DELAYED')) return 'delayed quotes/trades';
  return 'snapshot · mixed/unreported latency';
}

export function normalizeMassiveNews(item: JsonObject, symbol: string | null, retrievedAt: string) {
  const published = Date.parse(String(item.published_utc ?? ''));
  if (!Number.isFinite(published) || !item.title || !item.article_url) return null;
  const tickers = Array.isArray(item.tickers) ? item.tickers.map((v: unknown) => String(v).toUpperCase()) : [];
  if (symbol && !tickers.includes(symbol)) return null;
  const insight = symbol && Array.isArray(item.insights) ? item.insights.find((v: JsonObject) => String(v.ticker ?? '').toUpperCase() === symbol) : null;
  const label = String(insight?.sentiment ?? '').toLowerCase();
  const sentiment = label === 'positive' ? 'bullish' : label === 'negative' ? 'bearish' : label === 'neutral' ? 'neutral' : null;
  const ageHours = Math.max(0, (Date.parse(retrievedAt) - published) / 3600000);
  let articleUrl: URL;
  try { articleUrl = new URL(String(item.article_url)); } catch { return null; }
  if (!['https:', 'http:'].includes(articleUrl.protocol)) return null;
  return {
    symbol, headline: String(item.title), summary: item.description ? String(item.description) : null,
    category: symbol ? 'company news' : 'market news', url: articleUrl.href,
    source_name: (item.publisher?.name ? String(item.publisher.name) + ' · via Massive' : 'Massive News'),
    source_type: 'verified_news', sentiment, sentiment_score: null, impact: null,
    recency_weight: Math.max(0.05, Math.exp(-ageHours / 48)), confidence: null,
    published_at: new Date(published).toISOString(), retrieved_at: retrievedAt, is_demo: false,
  };
}

export async function getMassiveNews(client: MassiveClient, symbol: string | null, publishedAfter: string, limit = 25) {
  return client.pages('/v2/reference/news', {
    ticker: symbol ?? undefined,
    'published_utc.gte': publishedAfter,
    sort: 'published_utc', order: 'desc', limit,
  }, 1, 'news');
}

export async function getMassiveEarnings(client: MassiveClient, symbol: string, from: string, to: string) {
  return client.pages('/benzinga/v1/earnings', {
    ticker: symbol, 'date.gte': from, 'date.lte': to, sort: 'date.asc', limit: 100,
  }, 3, 'earnings');
}

export async function getMassiveTreasuries(client: MassiveClient) {
  const data = await client.get('/fed/v1/treasury-yields', {
    sort: 'date.desc', limit: 10, fields: 'date,yield_10_year,yield_2_year',
  }, 'treasury yields');
  const rows = Array.isArray(data.results) ? data.results : [];
  const latest10 = rows.find((row: JsonObject) => massiveNumber(row.yield_10_year) !== null);
  const latest2 = rows.find((row: JsonObject) => massiveNumber(row.yield_2_year) !== null);
  return {
    us10y: massiveNumber(latest10?.yield_10_year),
    us10yDate: latest10?.date ?? null,
    us02y: massiveNumber(latest2?.yield_2_year),
    us02yDate: latest2?.date ?? null,
  };
}

export async function getMassiveHistoricalGreeks(client: MassiveClient, ticker: string, date: string) {
  // This feed is a daily observation near the regular close, not historical
  // intraday Greeks. Keep its date and timing separate from execution-time facts.
  return client.pages('/options/v1/analytics', { ticker, date, limit: 100 }, 2, 'historical Greeks and IV');
}
