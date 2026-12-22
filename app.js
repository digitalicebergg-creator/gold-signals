{
  const $ = id => document.getElementById(id);
  const money = n => (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const px = n => n.toFixed(2);
  const word = side => side === 1 ? "buy" : "sell";
  const clock = d => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const nowSec = () => Date.now() / 1000;
  const MAX_DROP = 0.15;

  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  let saveFailed = false;
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

  let store = { key: "", balance: 0, peak: 0, oz: 100, risk: 1, position: null, usedBar: 0, log: [], undo: null, ...read("gold.store", {}) };
  let data = read("gold.rows", null);          // {rows, fetched}
  let view = null, error = "", busy = false;
  const save = () => { saveFailed = !write("gold.store", store); };

  // ---- prices ----
  async function refresh() {
    if (!store.key || busy) return;
    busy = true; $("refresh").textContent = "Checking…";
    try {
      const q = new URLSearchParams({ symbol: "XAU/USD", interval: "1h", outputsize: "5000", timezone: "UTC", order: "ASC", apikey: store.key });
      const r = await fetch("https://api.twelvedata.com/time_series?" + q, { signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (j.status === "error" || !Array.isArray(j.values)) throw new Error("Twelve Data: " + (j.message || "no prices returned"));
      const rows = j.values.map(v => ({ t: Date.parse(v.datetime.replace(" ", "T") + "Z") / 1000, o: +v.open, h: +v.high, l: +v.low, c: +v.close }))
        .filter(v => [v.t, v.o, v.h, v.l, v.c].every(Number.isFinite) && v.l > 0 && v.h >= v.l).sort((a, b) => a.t - b.t);
      if (rows.length < 2000) throw new Error("Twelve Data sent too little price history.");
      data = { rows, fetched: nowSec() }; error = "";
      write("gold.rows", data);
    } catch (e) {
      error = e.message.startsWith("Twelve Data") ? e.message.replaceAll(store.key, "your key") : "Could not get prices. Check your internet connection and try again.";
    }
    busy = false; $("refresh").textContent = "Check now";
    draw();
  }

  // ---- screen ----
  function hero(tone, title, why, nums = [], action = "") {
    $("hero").className = tone; $("title").textContent = title; $("why").textContent = why;
    $("nums").replaceChildren(...nums.map(([k, v]) => {
      const d = document.createElement("div"), t = document.createElement("dt"), n = document.createElement("dd");
      t.textContent = k; n.textContent = v; d.append(t, n); return d;
    }));
    $("nums").hidden = !nums.length;
    $("act").hidden = !action; $("act").textContent = action;
  }

  const paused = () => store.balance <= store.peak * (1 - MAX_DROP);

  function draw() {
    const p = store.position;
    view = data ? analyse(data.rows, nowSec(), p, store.usedBar) : null;
    const old = data && nowSec() - data.fetched > 1800;
    $("price").textContent = view?.price ? `Gold ${px(view.price)} at ${clock(new Date(data.fetched * 1000))}` : "Gold signals";
    if (!store.key) hero("", "Set up your app", "Add a free price key and your balance. It takes about two minutes.", [], "Start setup");
    else if (!view) hero("", error ? "No prices yet" : "Getting prices", error ? "See the message below." : "One moment.");
    else if (old) hero("warn", "Prices are old", p ? "Tap Check now before you decide anything. Your stop loss in MetaTrader still protects your trade." : "Tap Check now before you decide anything.");
    else if (view.state === "nodata") hero("warn", "Not enough prices", "The price source sent too little history to decide. Don't trade on this.");
    else if (view.state === "stale") hero("warn", "Prices are behind", "The market should be open but the newest prices are missing. It may be a holiday. Don't trade on this.");
    else if (p) heroPosition(p);
    else if (view.state === "enter") heroEntry();
    else if (view.state === "against") hero("", "No trade", `Gold broke ${view.last.breakout === 1 ? "up" : "down"}, but against its 100-day trend. The rules skip these.`);
    else {
      const n = view.nextLevels, up = view.last.trend === 1;
      hero("", view.open ? "No trade now" : "Market is closed", up
        ? `The trend is up. A 4-hour close above ${px(n.hi)} would be a buy.`
        : view.last.trend === -1 ? `The trend is down. A 4-hour close below ${px(n.lo)} would be a sell.` : "There is no clear trend.");
    }
    $("alert").hidden = !(error || saveFailed);
    $("alertText").textContent = error || "This browser is not saving your data. Turn off private browsing.";
    drawTimes(); drawLog(); drawChart();
  }

  function heroEntry() {
    const s = view.last.entry, lots = lotsFor(store.balance, store.risk, view.distance, store.oz), name = word(s);
    if (paused()) return hero("warn", "Paused after losses", `There is a ${name} signal, but your balance is 15% below its peak. Stop and review before trading on.`);
    if (!lots) return hero("warn", "Skip this trade", `There is a ${name} signal, but the smallest trade would lose ${money(view.distance * store.oz * 0.01)} at its stop. Your limit is ${money(store.balance * store.risk / 100)}.`);
    if (!view.open) return hero("", "Market is closed", `There is a ${name} signal. Check again when the market opens.`);
    hero(name, s === 1 ? "Buy gold" : "Sell gold",
      `Place it in MetaTrader with this stop loss and no take profit, before the next candle closes at ${clock(nextCloses()[0])}. Then record it here.`,
      [["Lots", lots.toFixed(2)], ["Stop loss", px(view.price - s * view.distance)], ["Most to lose", money(lots * store.oz * view.distance)]], "I placed this trade");
  }

  function heroPosition(p) {
    const pnl = p.side * (view.price - p.entry) * p.lots * p.oz;
    const nums = [["Entry", px(p.entry)], ["Stop loss", px(p.stop)], ["Now about", money(pnl)]];
    if (view.state === "stopped") return hero("warn", "Stop probably hit", "Gold reached your stop loss. Check MetaTrader, then record the closing price.", nums, "Record the close");
    if (view.state === "close") return hero("warn", `Close your ${word(p.side)}`, view.open ? "The exit signal has come. Close the trade in MetaTrader, then record it here." : "The exit signal has come. Close the trade when the market opens.", nums, "I closed this trade");
    const exit = p.side === 1 ? view.nextLevels.exitLo : view.nextLevels.exitHi;
    hero(word(p.side), `Hold your ${word(p.side)}`, `${view.stale ? "The newest prices are missing, so check again soon. " : ""}Close it only if a 4-hour candle closes ${p.side === 1 ? "below" : "above"} ${px(exit)}.`, nums, "I closed this trade");
  }

  // Next candle closes, in real time. The broker clock runs in 4-hour steps.
  function nextCloses() {
    const out = [], start = Math.ceil(nowSec() / 3600 + 1e-6) * 3600;
    for (let t = start; out.length < 6 && t < start + 5 * 86400; t += 3600) {
      const s = toServer(t);
      if (s % H4 === 0 && weekday(s - 1) % 6 !== 0) out.push(new Date(t * 1000));
    }
    return out;
  }

  function drawTimes() {
    const next = nextCloses(), day = d => d.toDateString() === new Date().toDateString() ? "" : d.toLocaleDateString([], { weekday: "short" }) + " ";
    $("times").replaceChildren(...next.map((d, i) => {
      const li = document.createElement("li"); li.textContent = (i ? "" : "Next: ") + day(d) + clock(d); li.className = i ? "" : "next"; return li;
    }));
  }

  function drawLog() {
    $("balance").textContent = store.balance ? `Balance ${money(store.balance)}` + (store.log.length ? `, ${store.log.length} closed` : ". Trades you record will show here.") : "Trades you record will show here.";
    $("log").replaceChildren(...store.log.slice().reverse().map(t => {
      const li = document.createElement("li"), a = document.createElement("span"), b = document.createElement("strong");
      a.textContent = `${new Date(t.closed * 1000).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}: ${word(t.side)} ${t.lots} lots, ${px(t.entry)} to ${px(t.exit)}`;
      b.textContent = money(t.pnl); if (t.pnl < 0) b.className = "bad";
      li.append(a, b); return li;
    }));
    $("undo").hidden = !store.undo;
  }

  function drawChart() {
    const show = view?.bars; $("chartBox").hidden = !show;
    if (!show) return;
    const p = store.position, bars = view.bars.slice(-60), n = view.nextLevels, w = $("chart").clientWidth || 340, h = 230, right = 64;
    const lines = p ? [["Stop", p.stop], ["Entry", p.entry], ["Exit", p.side === 1 ? n.exitLo : n.exitHi]] : [["High", n.hi], ["Low", n.lo]];
    const all = [...bars.flatMap(b => [b.h, b.l]), ...lines.map(l => l[1])], max = Math.max(...all), min = Math.min(...all);
    const y = v => 12 + (max - v) / (max - min || 1) * (h - 24), step = (w - right) / bars.length;
    let svg = bars.map((b, i) => {
      const x = i * step + step / 2, up = b.c >= b.o, c = up ? "light-dark(#0b6b41,#4cc38a)" : "light-dark(#a8201a,#ff8d85)";
      return `<path d="M${x} ${y(b.h)}V${y(b.l)}" style="stroke:${c}"/><rect x="${x - step * .32}" width="${step * .64}" y="${y(Math.max(b.o, b.c))}" height="${Math.max(1, Math.abs(y(b.o) - y(b.c)))}" style="fill:${c}"/>`;
    }).join("");
    // Labels are pushed apart when two levels are close together.
    let prev = -99;
    for (const [name, v] of lines.sort((a, b) => b[1] - a[1])) {
      const ty = Math.min(h - 18, Math.max(y(v) - 2, prev + 30)); prev = ty;
      svg += `<path d="M0 ${y(v)}H${w - right + 2}" style="stroke:var(--gold)" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${w - right + 6}" y="${ty}">${name}</text><text x="${w - right + 6}" y="${ty + 14}">${v.toFixed(0)}</text>`;
    }
    $("chart").setAttribute("viewBox", `0 0 ${w} ${h}`); $("chart").innerHTML = svg;
    $("chartTitle").textContent = p ? "Your trade" : "What gold must break";
    $("chartText").textContent = `The last 60 finished 4-hour candles. The 100-day trend is ${{ 1: "up", "-1": "down" }[view.last.trend] || "flat"}.`;
  }

  // ---- actions ----
  const remember = () => { store.undo = JSON.stringify({ balance: store.balance, peak: store.peak, position: store.position, usedBar: store.usedBar, log: store.log }); };

  function openSettings() {
    $("key").value = store.key; $("bal").value = store.balance ? store.balance.toFixed(2) : ""; $("oz").value = store.oz; $("risk").value = store.risk;
    $("settings").showModal();
  }
  $("openSettings").onclick = openSettings;
  $("settingsForm").onsubmit = () => {
    const bal = +$("bal").value, key = $("key").value.trim(), changed = key !== store.key;
    if (bal.toFixed(2) !== store.balance.toFixed(2)) { store.balance = store.peak = bal; store.undo = null; }
    store.key = key; store.oz = +$("oz").value; store.risk = +$("risk").value;
    save(); draw(); if (changed || !data) refresh();
  };

  let pending = null;
  $("act").onclick = () => {
    if (!store.key) return openSettings();
    const p = store.position;
    $("lotsBox").hidden = $("lots").disabled = !!p;
    if (p) {
      pending = { close: true };
      $("tradeTitle").textContent = `Close your ${word(p.side)}`;
      $("tradeHelp").textContent = "Use the closing price MetaTrader shows, so your balance here stays right.";
      $("fillLabel").textContent = "Closing price";
      $("fill").value = px(view.state === "stopped" ? p.stop : view.price);
    } else {
      pending = { side: view.last.entry, distance: view.distance, bar: view.last.s };
      $("tradeTitle").textContent = `Record your ${word(pending.side)}`;
      $("tradeHelp").textContent = "Use the numbers MetaTrader shows for the trade you placed.";
      $("fillLabel").textContent = "Price you got";
      $("fill").value = px(view.price);
      $("lots").value = lotsFor(store.balance, store.risk, view.distance, store.oz).toFixed(2);
    }
    stopLine(); $("trade").showModal();
  };
  function stopLine() {
    const f = +$("fill").value, l = +$("lots").value;
    if (pending.close) {
      const p = store.position;
      $("stopLine").textContent = f ? `Result: ${money(p.side * (f - p.entry) * p.lots * p.oz)} before fees` : "";
    } else {
      const loss = l * store.oz * pending.distance, limit = store.balance * store.risk / 100;
      $("stopLine").textContent = f ? `Set your stop loss in MetaTrader to ${px(f - pending.side * pending.distance)}. The most you should lose is ${money(loss)}${loss > limit * 1.01 ? `, which is over your ${money(limit)} limit` : ""}.` : "";
    }
  }
  $("fill").oninput = $("lots").oninput = stopLine;
  $("tradeForm").onsubmit = () => {
    const f = +$("fill").value; remember();
    if (pending.close) {
      const p = store.position, pnl = p.side * (f - p.entry) * p.lots * p.oz;
      store.log.push({ ...p, exit: f, closed: nowSec(), pnl });
      store.balance += pnl; store.peak = Math.max(store.peak, store.balance); store.position = null;
      store.usedBar = Math.max(store.usedBar, p.bar);
    } else {
      store.position = { side: pending.side, entry: f, lots: +$("lots").value, oz: store.oz, stop: f - pending.side * pending.distance, time: nowSec(), bar: pending.bar };
      store.usedBar = pending.bar;
    }
    save(); draw(); scrollTo(0, 0);
  };
  $("undo").onclick = () => { Object.assign(store, JSON.parse(store.undo), { undo: null }); save(); draw(); };
  document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => b.closest("dialog").close());
  $("refresh").onclick = refresh;
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { draw(); refresh(); } });
  setInterval(() => { if (!document.hidden) { nowSec() - (data?.fetched || 0) > 290 ? refresh() : draw(); } }, 60000);
  addEventListener("resize", drawChart);
  draw(); refresh();
}
