/**
 * @jest-environment <rootDir>/src/routes/timezone.properties-env.js
 */
/**
 * Property: importing a calendar never loses, duplicates or moves a booking.
 * For any set of VEVENTs, POST /ical/sync upserts each UID exactly once with the calendar's
 * own check-in date, check-out date, guest name and blocked flag — whatever the line endings,
 * folding, parameters, property order, network chunking or server timezone.
 *
 * No network and no database: http.get and the pool are faked.
 */
import { EventEmitter } from 'events';
import http from 'http';
import fc from 'fast-check';

const mockQuery = jest.fn();
jest.mock('../db/pool', () => ({ pool: { query: mockQuery } }));
jest.mock('../lib/auth', () => ({ auth: { api: { getSession: jest.fn() } } }));

import { syncPropertyIcal } from './ical';

declare const setServerTimezone: (tz: string) => void;

interface Booking { uid: string; checkin: string; checkout: string; name: string; blocked: boolean }

/** Serve `body` to fetchIcal, cut into chunks at the given byte offsets. */
function serve(body: string, cuts: number[] = []) {
  jest.spyOn(http, 'get').mockImplementation(((_url: string, cb: (res: EventEmitter) => void) => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    process.nextTick(() => {
      cb(res);
      const bytes = Buffer.from(body);
      let from = 0;
      for (const to of [...cuts.map((c) => c % (bytes.length + 1)).sort((a, b) => a - b), bytes.length]) {
        res.emit('data', bytes.subarray(from, to));
        from = to;
      }
      // In production a parser throw here is uncaught (it kills the process); surface it as a rejection.
      try { res.emit('end'); } catch (err) { req.emit('error', err); }
    });
    return req;
  }) as unknown as typeof http.get);
}

/** Run a sync and return what would have been written to `reservations`. */
async function sync(): Promise<Booking[]> {
  const rows: Booking[] = [];
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, p: unknown[]) => {
    if (sql.includes('FROM properties')) return { rows: [{ id: 'p1', ical_url: 'http://calendar.test/a.ics' }] };
    rows.push({
      uid: p[1] as string, checkin: p[2] as string, checkout: p[3] as string,
      name: (p[5] as string | null) ?? '', blocked: p[10] as boolean,
    });
    return { rows: [{ inserted: true }] };
  });
  const result = await syncPropertyIcal('p1');
  expect(result).toEqual({ synced: rows.length, created: rows.length, updated: 0 });
  return rows;
}

const DAY = 86_400_000;
const iso = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
const basic = (date: string) => date.replace(/-/g, '');
const firstDay = Date.UTC(2000, 0, 1) / DAY;
const lastDay = Date.UTC(2099, 0, 1) / DAY;

const booking = (name: fc.Arbitrary<string>): fc.Arbitrary<Booking> =>
  fc.record({
    uid: fc.stringMatching(/^[a-z0-9]{8,40}(@airbnb\.com)?$/),
    day: fc.integer({ min: firstDay, max: lastDay }),
    nights: fc.integer({ min: 1, max: 60 }),
    name,
    blocked: fc.boolean(),
  }).map(({ uid, day, nights, name, blocked }) => ({
    uid, checkin: iso(day), checkout: iso(day + nights), name: blocked ? '' : name, blocked,
  }));

const bookings = (name: fc.Arbitrary<string>) =>
  fc.uniqueArray(booking(name), { selector: (b) => b.uid, maxLength: 12 });

/** How the feed happens to be written; none of this may change the result. */
const layout = fc.record({
  eol: fc.constantFrom('\r\n', '\n'),
  fold: fc.integer({ min: 12, max: 75 }),
  valueParam: fc.boolean(),
  reverse: fc.boolean(),
  cuts: fc.array(fc.nat(), { maxLength: 6 }),
  // Both far ends of the clock, where a local-time conversion moves a date.
  timezone: fc.constantFrom('Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC', 'America/New_York'),
});

type Layout = typeof layout extends fc.Arbitrary<infer T> ? T : never;

/** RFC 5545 folding (CRLF + space). The parser does not unfold bare-LF feeds, so those stay unfolded. */
const foldLine = (line: string, l: Layout) =>
  l.eol === '\n' || !line ? line : line.match(new RegExp(`.{1,${l.fold}}`, 'gu'))!.join('\r\n ');

function calendar(list: Booking[], l: Layout, date: (key: string, d: string) => string) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0'];
  for (const b of list) {
    const props = [
      `UID:${b.uid}`,
      date('DTSTART', b.checkin),
      date('DTEND', b.checkout),
      `SUMMARY:${b.blocked ? 'Airbnb (Not available)' : b.name || 'Reserved'}`,
      'DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/ABC\\nPhone Number (Last 4 Digits): 1532',
    ];
    lines.push('BEGIN:VEVENT', ...(l.reverse ? props.reverse() : props), 'END:VEVENT');
  }
  lines.push('END:VCALENDAR', '');
  return lines.map((line) => foldLine(line, l)).join(l.eol);
}

const allDay = (l: Layout) => (key: string, d: string) =>
  `${key}${l.valueParam ? ';VALUE=DATE' : ''}:${basic(d)}`;

const asciiName = fc.stringMatching(/^([A-Z][a-z]{1,12}( [A-Z][a-z]{1,30}){0,3})?$/)
  .filter((n) => n !== 'Reserved');

afterEach(() => jest.restoreAllMocks());

describe('property: calendar import keeps every booking and its dates', () => {
  it('all-day events (the Airbnb shape)', async () => {
    await fc.assert(
      fc.asyncProperty(bookings(asciiName), layout, async (list, l) => {
        setServerTimezone(l.timezone);
        serve(calendar(list, l, allDay(l)), l.cuts);
        expect(await sync()).toEqual(list);
      }),
      { numRuns: 200 },
    );
  });

  // POSSIBLE BUG (services/ical.ts parseDate): iCal date-times are basic format (20260401T150000Z),
  // which `new Date()` cannot read, so toISOString() throws "Invalid time value" inside the
  // response 'end' handler. Owner decides; remove `.failing` once fixed.
  it.failing('date-time events keep their calendar date', async () => {
    await fc.assert(
      fc.asyncProperty(bookings(asciiName), layout, async (list, l) => {
        serve(calendar(list, l, (key, d) => `${key}:${basic(d)}T120000Z`), l.cuts);
        expect(await sync()).toEqual(list);
      }),
      { examples: [[[{ uid: 'abcdefgh', checkin: '2026-04-01', checkout: '2026-04-05', name: 'Ann', blocked: false }],
        { eol: '\r\n', fold: 75, valueParam: false, reverse: false, cuts: [], timezone: 'UTC' }]] },
    );
  });

  // POSSIBLE BUG (services/ical.ts `data += chunk.toString()`): each network chunk is decoded on its
  // own, so a multi-byte character split between two chunks is corrupted.
  it.failing('non-ASCII guest names survive any network chunking', async () => {
    const l: Layout = { eol: '\r\n', fold: 75, valueParam: true, reverse: false, cuts: [], timezone: 'UTC' };
    const list = [{ uid: 'abcdefgh', checkin: '2026-04-01', checkout: '2026-04-05', name: 'Zoë', blocked: false }];
    const body = calendar(list, l, allDay(l));
    const insideE = Buffer.from(body).indexOf('ë') + 1;
    await fc.assert(
      fc.asyncProperty(fc.constant(insideE), async (cut) => {
        serve(body, [cut]);
        expect(await sync()).toEqual(list);
      }),
      { numRuns: 1 },
    );
  });
});
