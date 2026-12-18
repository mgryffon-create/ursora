import { createClient } from 'npm:@supabase/supabase-js@2';
import { createMassiveClient, getMassiveNews, MassiveError, normalizeMassiveNews } from '../_shared/massive.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const PROVIDER = 'massive_news';
const BROAD = '__BROAD_US__';
type Row = Record<string, any>;

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String((error as Row | null)?.message ?? 'Unknown failure');
}
function symbols(input: unknown) {
  return Array.isArray(input) ? [...new Set(input.map(s => String(s).trim().toUpperCase()).filter(s => /^[A-Z][A-Z0-9.\-]{0,14}$/.test(s)))] : [];
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'POST required' }, 405);
  // Deliberately disabled until the operator confirms API entitlements, licensing
  // and the provider's quota configuration in the existing database.
  if (Deno.env.get('MASSIVE_NEWS_ENABLED') !== 'true') return json({ error: 'Massive news has not been enabled.' }, 503);
  const header = req.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return json({ error: 'Authentication required.' }, 401);

  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: { user }, error: authError } = await db.auth.getUser(header.slice(7));
    if (authError || !user) return json({ error: 'Invalid or expired session.' }, 401);
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      auth: { persistSession: false }, global: { headers: { Authorization: header } },
    });
    const { data: allowed, error: accountError } = await caller.rpc('account_api_allowed');
    if (accountError || allowed !== true) return json({ error: 'Complete account verification and agreement acknowledgement first.' }, 403);
    const body = await req.json().catch(() => ({}));
    const priority = ['manual','watchlist_login','background'].includes(String(body.priority)) ? String(body.priority) : 'manual';
    const force = priority === 'manual' || body.force === true;
    const includeBroad = body.include_broad === true || priority !== 'manual';
    const requested = symbols(body.symbols);
    const maxSymbols = Math.max(1, Math.min(10, Math.trunc(Number(body.max_symbols)) || (priority === 'background' ? 5 : 10)));
    const { data: watchRows, error: watchError } = await db.from('watchlists').select('symbol').eq('user_id', user.id).order('added_at');
    if (watchError) throw watchError;
    const watch = symbols((watchRows ?? []).map(r => r.symbol));
    let candidates = priority === 'manual' && requested.length ? requested : watch;
    if (priority === 'background') {
      const { data, error } = await db.from('tickers').select('symbol').order('priority').limit(500);
      if (error) throw error;
      candidates = symbols((data ?? []).map(r => r.symbol)).filter(s => !watch.includes(s));
    }
    const keys = [...candidates, BROAD];
    const { data: state, error: stateError } = await db.from('news_symbol_refresh_state').select('symbol,last_refreshed_at,provider_key').in('symbol', keys).eq('provider_key', PROVIDER);
    if (stateError) throw stateError;
    const previous = new Map((state ?? []).map(r => [r.symbol, Date.parse(r.last_refreshed_at)]));
    const now = Date.now();
    const retrievedAt = new Date(now).toISOString();
    const staleMs = priority === 'background' ? 24 * 3600000 : 60 * 60000;
    const due = candidates.filter(s => force || now - (previous.get(s) ?? 0) >= staleMs).slice(0,maxSymbols);
    if (includeBroad && (force || now - (previous.get(BROAD) ?? 0) >= 4 * 3600000)) due.push(BROAD);
    if (!due.length) return json({ success: true, provider: 'Massive', cached: true, inserted: 0, calls_made: 0 });

    const client = createMassiveClient(Deno.env.get('MASSIVE_API_KEY') ?? '');
    let calls = 0;
    let inserted = 0;
    const diagnostics: Row[] = [];
    for (const scope of due) {
      const { data: quota, error: quotaError } = await db.rpc('consume_news_provider_call', {
        p_provider_key: PROVIDER, p_priority: scope === BROAD ? 'background' : priority,
      });
      if (quotaError) throw new Error('Massive news quota is not configured: ' + message(quotaError));
      if (!quota?.allowed) { diagnostics.push({ scope, status: 'quota_reserved' }); break; }
      calls++;
      try {
        const symbol = scope === BROAD ? null : scope;
        // The scheduler consumes exactly one reservation per API request.
        // Fetch the latest 25 articles, not an exhaustive history/backfill.
        const page = await getMassiveNews(client, symbol, new Date(now - 72 * 3600000).toISOString());
        const rows = page.results.map(item => normalizeMassiveNews(item, symbol, retrievedAt)).filter((row): row is NonNullable<typeof row> => row !== null);
        if (rows.length) {
          const { error: insertError, count } = await db.from('news_items').upsert(rows, { onConflict: 'dedupe_key', ignoreDuplicates: true, count: 'exact' });
          if (insertError) throw insertError;
          inserted += count ?? 0;
        }
        const { error: refreshError } = await db.from('news_symbol_refresh_state').upsert({
          symbol: scope, provider_key: PROVIDER, priority, last_refreshed_at: retrievedAt, articles_found: rows.length, updated_at: retrievedAt,
        }, { onConflict: 'symbol' });
        if (refreshError) throw refreshError;
        diagnostics.push({ scope, status: 'available', returned: page.results.length, accepted: rows.length, more_available: !page.complete });
      } catch (error) {
        const notEntitled = error instanceof MassiveError && error.notEntitled;
        const rateLimited = error instanceof MassiveError && error.status === 429;
        diagnostics.push({ scope, status: notEntitled ? 'not_entitled' : rateLimited ? 'rate_limited' : 'error', error: message(error) });
        if (notEntitled || rateLimited) break;
      }
    }
    const succeeded = diagnostics.some(r => r.status === 'available');
    const firstError = diagnostics.find(r => r.error);
    if (succeeded || firstError) {
      const status = await db.from('provider_configs').upsert({
        provider_key: PROVIDER, interface_name: 'NewsProvider', display_name: 'Massive News',
        adapter: 'MassiveTickerNewsAdapter', mode: succeeded ? 'connected' : 'error',
        supplies: ['ticker news', 'publisher attribution', 'per-ticker categorical sentiment'],
        candidate_providers: ['Massive'], secret_env_name: 'MASSIVE_API_KEY',
        docs_url: 'https://massive.com/docs/rest/stocks/news',
        notes: 'Bounded current news refresh with server-side priority quota. Missing sentiment and impact are not treated as neutral observations.',
        ...(succeeded ? { last_sync: retrievedAt } : {}), last_error: firstError?.error ?? null,
      }, { onConflict: 'provider_key' });
      if (status.error) throw status.error;
    }
    const status = succeeded || !firstError ? 200 : firstError.status === 'not_entitled' ? 403 : firstError.status === 'rate_limited' ? 429 : 502;
    return json({ success: succeeded || !firstError, provider: 'Massive', priority, inserted, calls_made: calls, diagnostics }, status);
  } catch (error) {
    return json({ error: message(error) }, 500);
  }
});
