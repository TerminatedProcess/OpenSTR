/**
 * Property: the lock webhook (which creates cleaning sessions) touches the database only when a
 * secret is configured AND the X-Webhook-Secret header equals it exactly. Everything else is 401.
 */
import express from 'express';
import request from 'supertest';
import fc from 'fast-check';

const mockQuery = jest.fn();
jest.mock('../db/pool', () => ({ pool: { query: mockQuery } }));

import webhookRouter from './webhook';

const app = express();
app.use(express.json());
app.use('/webhook', webhookRouter);

const original = process.env.WEBHOOK_SECRET;
afterAll(() => {
  if (original === undefined) delete process.env.WEBHOOK_SECRET;
  else process.env.WEBHOOK_SECRET = original;
});

// Printable, no spaces: HTTP trims header whitespace, so it cannot be part of a secret.
const token = fc.stringMatching(/^[!-~]{1,32}$/);

/** A header derived from the real secret: missing, exact, or a near miss. */
const attempt = fc.oneof(
  fc.constant((_s: string): string | undefined => undefined),
  fc.constant((s: string) => s),
  fc.constant((s: string) => s.slice(0, -1)),
  fc.constant((s: string) => s.slice(1)),
  fc.constant((s: string) => s + 'x'),
  fc.constant((s: string) => s.toUpperCase()),
  fc.constant((s: string) => s.toLowerCase()),
  fc.constant((_s: string) => ''),
  token.map((t) => (_s: string) => t),
);

async function unlock(header: string | undefined) {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  // Express 4 never answers when an async handler throws; fail fast instead of hanging.
  const req = request(app).post('/webhook/home-assistant').timeout(2000);
  if (header !== undefined) req.set('X-Webhook-Secret', header);
  return req.send({ entity_id: 'lock.front', state: 'unlocked' });
}

describe('property: lock webhook rejects every wrong credential', () => {
  it('with a secret configured', async () => {
    await fc.assert(
      fc.asyncProperty(token, attempt, async (secret, make) => {
        process.env.WEBHOOK_SECRET = secret;
        const header = make(secret);
        const res = await unlock(header);
        const allowed = header === secret;
        expect(res.status).toBe(allowed ? 200 : 401);
        expect(mockQuery.mock.calls.length > 0).toBe(allowed);
      }),
      { numRuns: 200 },
    );
  });

  // POSSIBLE BUG (routes/webhook.ts `secret !== process.env.WEBHOOK_SECRET`): with the variable
  // unset, a request with NO header compares undefined === undefined and is accepted.
  // Owner decides; remove `.failing` once fixed.
  it.failing('with no secret configured, nothing is accepted', async () => {
    delete process.env.WEBHOOK_SECRET;
    await fc.assert(
      fc.asyncProperty(fc.option(token, { nil: undefined }), async (header) => {
        const res = await unlock(header);
        expect(res.status).toBe(401);
        expect(mockQuery).not.toHaveBeenCalled();
      }),
      { examples: [[undefined]] },
    );
  });
});
