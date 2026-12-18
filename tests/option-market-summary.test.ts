import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeOptionBatch } from '../src/lib/option-market-summary.ts';

const base = { retrieved_at: '2026-12-18T15:00:00Z', source_name: 'Massive Options Starter · 15m delayed', expiration: '2027-01-15', price: 2, theta: -0.02, vega: 0.12, gamma: 0.01, implied_volatility: 0.22, bid: null, ask: null };
test('chain summary preserves missing versus observed zero, counts Greeks and avoids false quotes', () => {
  const rows = [
    {...base, option_symbol:'O:CALL1',option_type:'CALL',strike: 99,delta: 0,volume: 0,open_interest: 100},
    {...base, option_symbol:'O:CALL2',option_type:'CALL',strike: 100,delta: 0.5,volume: null,open_interest: 20},
    {...base, option_symbol:'O:PUT1',option_type:'PUT',strike: 100,delta: -0.48,volume: 10,open_interest: null},
  ];
  const summary = summarizeOptionBatch(rows,100);
  assert.equal(summary?.call_volume,null);
  assert.equal(summary?.put_volume,10);
  assert.equal(summary?.total_oi,null);
  assert.equal(summary?.unusual_options_volume,null);
  assert.equal(summary?.field_coverage.delta,3);
  assert.equal(summary?.field_coverage.volume,2);
  assert.equal(summary?.bid_ask_count,0);
  assert.equal(summary?.nearest_call?.symbol,'O:CALL2');
  assert.equal(summary?.nearest_put?.delta,-0.48);
  assert.equal(summarizeOptionBatch(rows,null)?.nearest_call,null);
});
test('observed zero remains zero and actual unusual screen is not ignored', () => {
  const summary = summarizeOptionBatch([
    {...base,option_type:'CALL',option_symbol:'C',strike:100,volume:0,open_interest:0},
    {...base,option_type:'PUT',option_symbol:'P',strike:100,volume:150,open_interest:20},
  ],100);
  assert.equal(summary?.call_volume,0);
  assert.equal(summary?.total_oi,20);
  assert.equal(summary?.put_call_ratio,null);
  assert.equal(summary?.unusual_options_volume,true);
  assert.equal(summarizeOptionBatch([],100),null);
});
