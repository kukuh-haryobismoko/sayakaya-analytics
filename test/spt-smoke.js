// SPT: average-cost replay, switch in/out as buy/sell, identity open+buy-sell+rgl=end, PDF renders.
const assert = require('assert');
const Q = require('../server/queries.js');
const PDF = require('../server/pdf.js');
const rows = [
  { d: '20230301', t: '1', fund: 'A', u: 100, n: 1000 },
  { d: '20240110', t: '3', fund: 'A', u: 50, n: 600 },   // switch in = purchase
  { d: '20240615', t: '4', fund: 'A', u: 75, n: 1000 },  // switch out = sale, avg cost 800 -> gain 200
  { d: '20250101', t: '1', fund: 'A', u: 10, n: 100 },
];
const r = Q.sptCompute(rows, 2024, '20241231');
assert.deepStrictEqual([r.open, r.buy, r.sell, r.rgl, r.end, r.cutCost], [1000, 600, 1000, 200, 800, 800]);
assert.strictEqual(r.open + r.buy - r.sell + r.rgl, r.end);
assert.strictEqual(Q.sptCompute(rows, 2022).end, 0); // before first trade
PDF.sptReport({ sid: 'IDD1', year: 2024, name: 'Test', ...r }).then((b) => {
  assert.strictEqual(b.subarray(0, 4).toString(), '%PDF');
  console.log('spt smoke ok');
});

// Backoffice source: same query contract, reads main.transactions by users.sid_code.
const db = Q.sptLedger('IDD1', 'db');
assert(db.sql.includes('main.transactions') && db.sql.includes('us.sid_code = @sid') && db.params.sid === 'IDD1');
assert(Q.sptLedger('IDD1').sql.includes('sinvest.trx_history'));
