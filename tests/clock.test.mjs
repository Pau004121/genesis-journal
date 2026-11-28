import test from 'node:test';
import assert from 'node:assert/strict';
import {getFxSession, formatClock} from '../public/clock.js';

test('winter and summer overlaps follow each city daylight-saving clock', () => {
  for (const instant of ['2026-01-14T13:30:00Z', '2026-07-15T12:30:00Z']) {
    assert.deepEqual(getFxSession(new Date(instant)), {
      key: 'london_new_york', label: 'London / New York', active: ['London', 'New York'],
    });
  }
  // The countries switch DST on different dates; fixed UTC offsets fail here.
  assert.equal(getFxSession(new Date('2026-03-18T16:30:00Z')).label, 'London / New York');
  assert.equal(getFxSession(new Date('2026-07-15T16:30:00Z')).label, 'New York');
  assert.equal(getFxSession(new Date('2026-10-28T16:30:00Z')).label, 'London / New York');
});

test('Asia uses Tokyo local weekday and 09:00 inclusive / 18:00 exclusive window', () => {
  assert.equal(getFxSession(new Date('2026-11-23T00:00:00Z')).label, 'Asia'); // Monday 09:00 Tokyo
  assert.equal(getFxSession(new Date('2026-11-22T23:59:59Z')).label, 'Pacific / rollover');
  assert.equal(getFxSession(new Date('2026-11-23T08:59:59Z')).label, 'Asia / London');
  assert.equal(getFxSession(new Date('2026-11-23T09:00:00Z')).label, 'London');
  assert.equal(getFxSession(new Date('2026-07-20T07:00:00Z')).label, 'Asia / London');
});

test('New York Friday 17:00 closes FX week, Sunday 17:00 opens it, including DST', () => {
  for (const [fridayClose, sundayOpen] of [
    ['2026-01-16T22:00:00Z', '2026-01-18T22:00:00Z'],
    ['2026-07-17T21:00:00Z', '2026-07-19T21:00:00Z'],
  ]) {
    const close = new Date(fridayClose), open = new Date(sundayOpen);
    assert.equal(getFxSession(new Date(close.getTime() - 1000)).label, 'New York');
    assert.deepEqual(getFxSession(close), {key: 'weekend', label: 'FX weekend', active: []});
    assert.equal(getFxSession(new Date(open.getTime() - 1000)).label, 'FX weekend');
    assert.equal(getFxSession(open).label, 'Pacific / rollover');
  }
  assert.equal(getFxSession(new Date('2026-11-28T08:00:00Z')).key, 'weekend');
});

test('clock formats Manila date, 24-hour seconds, and timezone across local midnight', () => {
  assert.deepEqual(formatClock(new Date('2026-11-28T08:09:10Z'), 'Asia/Manila'), {
    date: 'Nov 28, 2026', time: '16:09:10', zone: 'Asia/Manila',
  });
  assert.deepEqual(formatClock(new Date('2026-11-28T16:00:00Z'), 'Asia/Manila'), {
    date: 'Nov 29, 2026', time: '00:00:00', zone: 'Asia/Manila',
  });
  assert.equal(formatClock(new Date('2026-07-15T12:30:05Z'), 'America/New_York').time, '08:30:05');
  assert.equal(formatClock(new Date('2026-01-14T13:30:05Z'), 'America/New_York').time, '08:30:05');
});

test('invalid date and timezone inputs fail explicitly', () => {
  assert.throws(() => getFxSession(new Date('invalid')), /valid clock date/);
  assert.throws(() => formatClock(new Date(), 'Not/A_Timezone'), RangeError);
});
