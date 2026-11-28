// Indicative FX session clock, expressed in each financial centre's local
// time so London and New York daylight-saving changes are handled by Intl.
// Conventional local windows: Tokyo 09–18, London 08–17, New York 08–17.
// These are clock labels, not broker opening hours or a holiday calendar.
// Reference: https://www.oanda.com/us-en/skills-and-insights/education/trading-asset-classes/forex/when-is-the-best-time-for-forex-trading/

const CITY_FORMATTERS = new Map();
const WEEKDAYS = {Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6};

function validDate(value) {
  const instant = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(instant.getTime())) throw new RangeError('Choose a valid clock date.');
  return instant;
}

function cityTime(instant, timeZone) {
  if (!CITY_FORMATTERS.has(timeZone)) {
    CITY_FORMATTERS.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = Object.fromEntries(CITY_FORMATTERS.get(timeZone).formatToParts(instant)
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return {day: WEEKDAYS[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute)};
}

function activeWindow(local, opening, closing) {
  return local.day >= 1 && local.day <= 5 && local.minutes >= opening * 60 && local.minutes < closing * 60;
}

export function getFxSession(date = new Date()) {
  const instant = validDate(date);
  const newYork = cityTime(instant, 'America/New_York');
  if (newYork.day === 6 || (newYork.day === 5 && newYork.minutes >= 17 * 60)
      || (newYork.day === 0 && newYork.minutes < 17 * 60)) {
    return {key: 'weekend', label: 'FX weekend', active: []};
  }
  const active = [];
  if (activeWindow(cityTime(instant, 'Asia/Tokyo'), 9, 18)) active.push('Asia');
  if (activeWindow(cityTime(instant, 'Europe/London'), 8, 17)) active.push('London');
  if (activeWindow(newYork, 8, 17)) active.push('New York');
  if (active.includes('London') && active.includes('New York')) {
    return {key: 'london_new_york', label: 'London / New York', active};
  }
  if (active.includes('Asia') && active.includes('London')) {
    return {key: 'asia_london', label: 'Asia / London', active};
  }
  if (active.length) return {key: {Asia: 'asia', London: 'london', 'New York': 'new_york'}[active[0]], label: active[0], active};
  return {key: 'pacific', label: 'Pacific / rollover', active: []};
}

export function formatClock(date = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  const instant = validDate(date);
  const dateFormatter = new Intl.DateTimeFormat('en-US', {timeZone, month: 'short', day: 'numeric', year: 'numeric'});
  const timeFormatter = new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
  return {date: dateFormatter.format(instant), time: timeFormatter.format(instant), zone: dateFormatter.resolvedOptions().timeZone};
}
