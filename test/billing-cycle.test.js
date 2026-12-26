import assert from 'node:assert/strict';
import test from 'node:test';

import * as backend from '../src/utils/serverBilling.js';
import * as frontend from '../src/frontend/utils/server.js';

for (const [name, billing] of Object.entries({ backend, frontend })) {
  test(`${name} recognizes full billing units in legacy price strings`, () => {
    for (const [price, expected] of [
      ['7 DKK/month', 'month'], ['30 dollars/year', 'year'],
      ['17 days', ''], ['17天', ''], ['130 days', ''], ['130日', ''],
      ['1.7d', ''], ['1,30 days', ''], ['30 daypass', ''],
      ['€4/7d', 'week'], ['7 days', 'week'], ['每7天', 'week'],
      ['週付', 'week'], ['weekly', 'week'], ['USD 3/wk', 'week'], ['€2/1wk', 'week'],
      ['30D', 'thirty_days'], ['30 day', 'thirty_days'], ['30 days', 'thirty_days'],
      ['￥12/30天', 'thirty_days'], ['30日', 'thirty_days']
    ]) {
      assert.equal(billing.detectBillingCycle(price), expected, price);
    }
  });

  test(`${name} distinguishes calendar and fixed-day renewals at month end`, () => {
    for (const [price, expected] of [
      ['7 DKK/month', '2024-02-29'], ['30 dollars/year', '2025-01-31'],
      ['7 days', '2024-02-07'], ['30 days', '2024-03-01'],
      ['17天', '2024-04-30']
    ]) {
      const cycle = billing.normalizeBillingCycle(billing.detectBillingCycle(price) || 'quarter');
      const renewal = billing.renewExpireDateIfNeeded('2024-01-31', cycle, true, Date.UTC(2024, 0, 31));
      assert.deepEqual(renewal, { expire_date: expected, renewed: true }, price);
    }
  });
}
