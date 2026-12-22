// The same rules as strategy.py in the MT5 bot. Pure functions, no screen code.
const RULES = { entry: 55, exit: 27, atr: 14, stop: 2, trendDays: 100 };
const H4 = 14400, DAY = 86400;

const nyParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
});

// Broker clock: the trading day starts at 17:00 New York, as on most MT5 servers.
function toServer(utc) {
  const p = {};
  for (const { type, value } of nyParts.formatToParts(utc * 1000)) p[type] = +value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 + 7 * 3600;
}

const weekday = server => new Date(server * 1000).getUTCDay();
const isOpen = server => weekday(server) % 6 !== 0 && server % DAY >= 3600;

// Hourly rows {t,o,h,l,c} in UTC, oldest first -> rows on the broker clock, weekend filler removed.
function cleanRows(rows) {
  return rows.map(r => ({ ...r, s: toServer(r.t) }))
    .filter(r => weekday(r.s) % 6 !== 0 && !(r.s % DAY < 3600 && r.h === r.l));
}

function group(rows, size) {
  const out = [];
  for (const r of rows) {
    const s = Math.floor(r.s / size) * size, b = out[out.length - 1];
    if (b && b.s === s) {
      b.h = Math.max(b.h, r.h); b.l = Math.min(b.l, r.l); b.c = r.c; b.lastRow = r.s;
    } else out.push({ s, o: r.o, h: r.h, l: r.l, c: r.c, lastRow: r.s });
  }
  return out;
}

// Candles whose time is over and whose final hour has arrived (or a later candle exists).
function finished(bars, size, now) {
  return bars.filter((b, i) => i < bars.length - 1 || (now >= b.s + size && b.lastRow >= b.s + size - 3600));
}

function addSignals(h4, days) {
  const top = (i, n) => { let m = -Infinity; for (let k = i - n; k < i; k++) m = Math.max(m, h4[k].h); return m; };
  const low = (i, n) => { let m = Infinity; for (let k = i - n; k < i; k++) m = Math.min(m, h4[k].l); return m; };
  const range = h4.map((b, i) => i ? Math.max(b.h, h4[i - 1].c) - Math.min(b.l, h4[i - 1].c) : b.h - b.l);
  const trends = days.map((d, i) => {
    if (i < RULES.trendDays - 1) return 0;
    let sum = 0;
    for (let k = i - RULES.trendDays + 1; k <= i; k++) sum += days[k].c;
    return Math.sign(d.c - sum / RULES.trendDays);
  });
  let d = -1;
  return h4.map((b, i) => {
    while (d + 1 < days.length && days[d + 1].s + DAY <= b.s + H4) d++;
    const trend = d >= 0 ? trends[d] : 0;
    let atr = NaN;
    if (i >= RULES.atr - 1) { atr = 0; for (let k = i - RULES.atr + 1; k <= i; k++) atr += range[k] / RULES.atr; }
    const ok = i >= RULES.entry, okExit = i >= RULES.exit;
    const hi = ok ? top(i, RULES.entry) : NaN, lo = ok ? low(i, RULES.entry) : NaN;
    const exitHi = okExit ? top(i, RULES.exit) : NaN, exitLo = okExit ? low(i, RULES.exit) : NaN;
    const side = b.c > hi ? 1 : b.c < lo ? -1 : 0;
    return { ...b, atr, hi, lo, exitHi, exitLo, trend, breakout: side,
      entry: side && side === trend ? side : 0, exitLong: b.c < exitLo, exitShort: b.c > exitHi };
  });
}

// Everything the screen needs. position: {side, entry, stop, time (UTC)}; usedBar: candle already traded.
function analyse(rawRows, nowUtc, position, usedBar) {
  const rows = cleanRows(rawRows), now = toServer(nowUtc);
  const h4 = finished(group(rows, H4), H4, now);
  // The first day may be incomplete, so it is dropped.
  const days = finished(group(rows, DAY), DAY, now).slice(1);
  if (h4.length < RULES.entry + 5 || days.length < RULES.trendDays) return { state: "nodata" };
  const bars = addSignals(h4, days), last = bars[bars.length - 1], lastRow = rows[rows.length - 1];
  const out = { bars, last, price: lastRow.c, now, open: isOpen(now), distance: RULES.stop * last.atr,
    nextLevels: channelNow(bars), state: "wait" };
  // Hours of trading missing between the newest price and now.
  if (out.open && now - lastRow.s > 3 * 3600 && now % DAY > 4 * 3600) out.state = "stale";
  else if (out.open && now >= last.s + 2 * H4 && Math.floor(now / DAY) === Math.floor(last.s / DAY)) out.state = "stale";
  if (out.state === "stale" && !position) return out;

  if (position) {
    const since = toServer(position.time), d = position.side;
    const hit = rows.some(r => r.s > since && (d === 1 ? r.l <= position.stop : r.h >= position.stop));
    const exit = bars.some(b => b.s > since - H4 && (d === 1 ? b.exitLong : b.exitShort));
    return { ...out, stale: out.state === "stale", state: hit ? "stopped" : exit ? "close" : "hold" };
  }
  if (last.entry && last.s !== usedBar) out.state = "enter";
  else if (last.breakout && !last.entry) out.state = "against";
  return out;
}

// Channels for the candle now forming: what its close must beat.
function channelNow(bars) {
  const e = bars.slice(-RULES.entry), x = bars.slice(-RULES.exit);
  return { hi: Math.max(...e.map(b => b.h)), lo: Math.min(...e.map(b => b.l)),
    exitHi: Math.max(...x.map(b => b.h)), exitLo: Math.min(...x.map(b => b.l)) };
}

// Lots rounded DOWN so the loss at the stop stays within the limit; 0 = account too small.
function lotsFor(balance, riskPercent, distance, ouncesPerLot) {
  if (!(balance > 0 && riskPercent > 0 && distance > 0 && ouncesPerLot > 0)) return 0;
  return Math.floor(balance * riskPercent / 100 / (distance * ouncesPerLot) * 100 + 1e-9) / 100;
}

if (typeof module !== "undefined")
  module.exports = { RULES, toServer, cleanRows, group, finished, addSignals, analyse, lotsFor, isOpen };
