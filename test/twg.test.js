// ShipGuard Teamwork Graph retry tests — @forge/api is stubbed with
// node:test module mocks, so no network and no Forge runtime are needed.
// Run: npm test   (node --experimental-test-module-mocks --test ...)
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

// The live error that used to never retry: it matches none of the HTTP
// codes in the old TRANSIENT regex, so the first call returned the error
// and the assignee read failed outright.
const PERMISSION_DELAY = 'DataFetchingException: Permission checks are temporarily unavailable. Please retry after a short delay.';

let calls = 0;
let failWith = null;
let failTimes = 0;

const fakeRequestTeamworkGraph = async () => {
  calls += 1;
  if (failTimes > 0) {
    failTimes -= 1;
    return { status: 200, json: async () => ({ errors: [{ message: failWith, extensions: { classification: 'ERROR' } }] }) };
  }
  return { status: 200, json: async () => ({ data: { ping: true } }) };
};

const fakeApi = { asUser: () => ({ requestTeamworkGraph: fakeRequestTeamworkGraph }) };
mock.module('@forge/api', { exports: { default: fakeApi } });

const { twg } = await import('../src/twg.js');
const QUERY = 'query OP { ping }';

describe('twg transient retries (Dec 8)', () => {
  it('retries a "temporarily unavailable" permission-check error, then succeeds', async () => {
    calls = 0;
    failWith = PERMISSION_DELAY;
    failTimes = 1;
    const r = await twg('ping', QUERY, {});
    assert.equal(r.ok, true);
    assert.deepEqual(r.data, { ping: true });
    assert.equal(calls, 2);
  });

  it('does not retry a non-transient error', async () => {
    calls = 0;
    failWith = 'ValidationException: bad query';
    failTimes = 5;
    const r = await twg('ping', QUERY, {});
    assert.equal(r.ok, false);
    assert.equal(calls, 1);
  });

  it('a past deadline skips retries: one attempt, then the failure', async () => {
    // Round 7: past ~15s, a transient failure is reported instead of
    // retried — the first attempt always runs, only retries are cut.
    calls = 0;
    failWith = PERMISSION_DELAY;
    failTimes = 5;
    const r = await twg('ping', QUERY, {}, { deadline: Date.now() - 1 });
    assert.equal(r.ok, false);
    assert.equal(calls, 1);
  });

  it('a future deadline still retries a transient error', async () => {
    calls = 0;
    failWith = PERMISSION_DELAY;
    failTimes = 1;
    const r = await twg('ping', QUERY, {}, { deadline: Date.now() + 60_000 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.data, { ping: true });
    assert.equal(calls, 2);
  });
});
