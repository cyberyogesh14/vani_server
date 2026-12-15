import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from './rateLimit.js';

function makeMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    setHeader(k, v) {
      headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('rate limiter allows up to max requests and returns 429 with Retry-After thereafter', () => {
  const limiter = createRateLimiter({ windowMs: 10_000, max: 3 });
  const req = { ip: '10.0.0.1' };
  let nextCount = 0;

  for (let i = 0; i < 3; i += 1) {
    const res = makeMockRes();
    limiter(req, res, () => {
      nextCount += 1;
    });
    assert.equal(res.statusCode, 200);
  }
  assert.equal(nextCount, 3);

  const blockedRes = makeMockRes();
  limiter(req, blockedRes, () => {
    nextCount += 1;
  });
  assert.equal(blockedRes.statusCode, 429);
  assert.equal(nextCount, 3);
  assert.ok(Number(blockedRes.headers['Retry-After']) >= 1);
});
