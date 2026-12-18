import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMassiveClient, MassiveError, getMassiveNews, getMassiveEarnings, getMassiveTreasuries, getMassiveHistoricalGreeks, massiveUrl, massiveNumber, normalizeMassiveNews, normalizeMassiveOption, quoteTimeframe } from '../supabase/functions/_shared/massive.ts';

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('credentials are Bearer-only, bounded to the Massive origin', async () => {
  assert.throws(() => massiveUrl('https://evil.example/v1'), /Invalid Massive/);
  const client = createMassiveClient('test-key', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.massive.com');
    assert.equal(url.searchParams.has('apiKey'), false);
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-key');
    assert.equal(init?.redirect, 'error');
    return response({ status: 'OK', results: [] });
  });
  await client.get('/v2/reference/news?apiKey=remove-me');
});

test('pagination reports incomplete chains and rejects untrusted next URLs', async () => {
  let count = 0;
  const client = createMassiveClient('test-key', async () => response({ results: [{ id: ++count }], next_url: '/v1/next?cursor=' + count }));
  const result = await client.pages('/v1/start', {}, 2);
  assert.equal(result.complete, false);
  assert.deepEqual(result.results, [{ id: 1 }, { id: 2 }]);
  const bad = createMassiveClient('test-key', async () => response({ results: [], next_url: 'https://other.example/next' }));
  await assert.rejects(bad.pages('/v1/start'), /Invalid Massive/);
});

test('authorization and rate limit errors are distinguishable without leaking provider payloads', async () => {
  const denied = createMassiveClient('test-key', async () => response({ status: 'NOT_AUTHORIZED', message: 'secret-like-value' }, 403));
  await assert.rejects(denied.get('/v1/foo'), (e: MassiveError) => e.notEntitled && !e.message.includes('secret-like-value'));
  const capped = createMassiveClient('test-key', async () => response({}, 429));
  await assert.rejects(capped.get('/v1/foo'), (e: MassiveError) => e.status === 429 && !e.notEntitled);
});

test('news preserves publisher and only uses the requested ticker sentiment, not a fabricated score', () => {
  const item = { title: 'Test', article_url: 'https://example.com/story', published_utc: '2026-12-17T15:00:00Z', publisher: { name: 'Publisher' }, tickers: ['AAPL','MSFT'], insights: [{ ticker: 'MSFT', sentiment: 'negative' }, { ticker: 'AAPL', sentiment: 'positive' }] };
  const row = normalizeMassiveNews(item, 'AAPL', '2026-12-18T15:00:00Z');
  assert.equal(row?.source_name, 'Publisher · via Massive');
  assert.equal(row?.sentiment, 'bullish');
  assert.equal(row?.sentiment_score, null);
  assert.equal(normalizeMassiveNews(item, 'NVDA', '2026-12-18T15:00:00Z'), null);
  assert.equal(normalizeMassiveNews(item, null, '2026-12-18T15:00:00Z')?.sentiment, null);
  assert.equal(normalizeMassiveNews({ ...item, insights: [] }, 'AAPL', '2026-12-18T15:00:00Z')?.sentiment, null);
});

test('dataset adapters use verified Massive paths and scoped filters', async () => {
  const urls: URL[] = [];
  const client = createMassiveClient('test-key', async input => {
    const url = new URL(String(input)); urls.push(url);
    return response({ results: url.pathname.includes('treasury') ? [{ date: '2026-12-18', yield_10_year: 4.2 }, { date: '2026-12-17', yield_2_year: 4.0 }] : [] });
  });
  await getMassiveNews(client, 'AAPL', '2026-12-15T00:00:00Z');
  await getMassiveEarnings(client, 'AAPL', '2026-12-18', '2027-03-18');
  assert.deepEqual(await getMassiveTreasuries(client), { us10y: 4.2, us10yDate: '2026-12-18', us02y: 4, us02yDate: '2026-12-17' });
  await getMassiveHistoricalGreeks(client, 'O:AAPL270115C00200000', '2026-12-17');
  assert.deepEqual(urls.map(url => url.pathname), ['/v2/reference/news','/benzinga/v1/earnings','/fed/v1/treasury-yields','/options/v1/analytics']);
  assert.equal(urls[1].searchParams.get('date.gte'), '2026-12-18');
  assert.equal(urls[3].searchParams.get('date'), '2026-12-17');
});

test('zero is observed, missing is null, and latency is based on the response', () => {
  assert.equal(massiveNumber(0), 0);
  assert.equal(massiveNumber(null), null);
  assert.equal(massiveNumber(false), null);
  assert.match(quoteTimeframe({ last_quote: { timeframe: 'REAL-TIME' }, last_trade: { timeframe: 'DELAYED' } }), /delayed/);
  assert.match(quoteTimeframe({ greeks: { delta: 0 } }), /unreported/);
  assert.match(quoteTimeframe({ last_quote: { timeframe: 'REAL-TIME' } }), /real-time/);
});

test('Starter option snapshot supplies actual Greeks and indicative aggregate close without invented quotes', () => {
  const raw = {
    details: { ticker: 'O:AAPL270115C00200000', contract_type: 'call', expiration_date: '2027-01-15', strike_price: 200, shares_per_contract: 100 },
    greeks: { delta: 0.49, gamma: 0.021, theta: -0.08, vega: 0.13 },
    implied_volatility: 0.28, open_interest: 0, day: { close: 2.15, volume: 44 },
  };
  const row = normalizeMassiveOption(raw, 'AAPL', '2026-12-18T15:00:00Z', 'starter');
  assert.equal(row?.delta, 0.49);
  assert.equal(row?.gamma, 0.021);
  assert.equal(row?.theta, -0.08);
  assert.equal(row?.vega, 0.13);
  assert.equal(row?.price, 2.15);
  assert.equal(row?.open_interest, 0);
  assert.equal(row?.bid, null);
  assert.equal(row?.ask, null);
  assert.equal(row?.spread_pct, null);
  assert.match(row?.source_name ?? '', /15m delayed aggregates/);
  const missing = normalizeMassiveOption({ ...raw, greeks: {}, day: {} }, 'AAPL', '2026-12-18T15:00:00Z', 'starter');
  assert.equal(missing?.delta, null);
  assert.equal(missing?.price, null);
  const crossed = normalizeMassiveOption({ ...raw, last_quote: { bid: 3, ask: 2, timeframe: 'DELAYED' } }, 'AAPL','2026-12-18T15:00:00Z','starter');
  assert.equal(crossed?.spread_pct, null);
  assert.equal(crossed?.bid, null);
  assert.equal(normalizeMassiveOption({ ...raw, details: { ...raw.details, shares_per_contract: 50 } }, 'AAPL','2026-12-18T15:00:00Z','starter'), null);
});
