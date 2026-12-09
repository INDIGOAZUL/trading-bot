// Plain browser JavaScript, no build step. Ledger text is always inserted with
// textContent, never as HTML, so nothing written in a ledger can run as code.
const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const VENUE = { local: 'Local paper account', alpaca: 'Alpaca paper account', anvil: 'Local Ethereum fork', sepolia: 'Sepolia testnet', unknown: 'Unknown venue' };

let data = null;
let selected = decodeURIComponent(location.hash.slice(1));
let shown = '';

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids.filter((k) => k !== null && k !== undefined));
  return n;
}
function svg(tag, attrs = {}, text) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
}
const money = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (v) => (Math.abs(v) < 0.005 ? '0.00' : (v > 0 ? '+' : '−') + money(Math.abs(v)));
const qty = (v) => v.toLocaleString('en-US', { maximumSignificantDigits: 6 });
const when = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Status is always shape + word + color, never color alone. */
function status(b) {
  const [cls, path, word] =
    b.state === 'halted' ? ['critical', 'M5 1h6l4 4v6l-4 4H5l-4-4V5z', 'Halted']
    : b.state === 'working' ? ['warning', 'M8 1l7 14H1z', 'Order working']
    : b.live ? ['good', 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1z', 'Running']
    : ['idle', 'M2 2h12v12H2z', 'Stopped'];
  const icon = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  icon.append(svg('path', { d: path, class: cls }));
  return el('span', { className: 'status' }, icon, word);
}

function tile(label, value, note) {
  return el('div', {}, el('dt', { textContent: label }), el('dd', {}, value, note ? el('small', { textContent: note }) : null));
}

function table(heads, rows) {
  return el('div', { className: 'scroll' },
    el('table', {},
      el('thead', {}, el('tr', {}, ...heads.map(([h, c]) => el('th', { textContent: h, className: c ?? '', scope: 'col' })))),
      el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((v, i) => el('td', { className: heads[i][1] ?? '' }, v)))))));
}

function orderLink(b, id) {
  if (!id) return '';
  const short = id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  if (b.venue === 'sepolia' && /^0x[0-9a-f]{64}$/i.test(id)) return el('a', { href: `https://sepolia.etherscan.io/tx/${id}`, target: '_blank', rel: 'noreferrer', textContent: short });
  return el('span', { textContent: short, title: id });
}

function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(v);
  return { ticks: out, digits: Math.max(0, -Math.floor(Math.log10(step) + 1e-9)) };
}

function priceChart(b, width) {
  const pts = b.prices;
  const H = 260, L = 18, R = 70, T = 26, B = 26;
  const step = pts.length > 1 ? Math.min(...pts.slice(1).map((p, i) => p.t - pts[i].t).filter((d) => d > 0)) : 60000;
  const t0 = pts[0].t, t1 = Math.max(pts[pts.length - 1].t, t0 + step);
  let lo = Math.min(...pts.map((p) => p.close)), hi = Math.max(...pts.map((p) => p.close));
  const pad = (hi - lo) * 0.12 || hi * 0.001;
  lo -= pad; hi += pad;
  const x = (t) => (pts.length === 1 ? (L + width - R) / 2 : L + ((t - t0) / (t1 - t0)) * (width - L - R));
  const y = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B);

  const root = svg('svg', { viewBox: `0 0 ${width} ${H}`, role: 'img', tabindex: '0', 'aria-label': `Price seen by the bot, ${pts.length} candles, last ${money(pts[pts.length - 1].close)}. Use the arrow keys to read each candle.` });
  const { ticks, digits } = niceTicks(lo, hi, 4);
  for (const v of ticks) {
    root.append(svg('line', { class: 'grid', x1: L, x2: width - R, y1: y(v), y2: y(v) }));
    root.append(svg('text', { x: width - R + 8, y: y(v) + 4 }, v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })));
  }
  root.append(svg('text', { x: pts.length === 1 ? x(t0) : L, y: H - 6, 'text-anchor': pts.length === 1 ? 'middle' : 'start' }, clock(pts[0].t)));
  if (pts.length > 1) root.append(svg('text', { x: width - R, y: H - 6, 'text-anchor': 'end' }, clock(pts[pts.length - 1].t)));

  // Break the line where the bot was not running: a straight line there would invent prices.
  let d = '';
  pts.forEach((p, i) => {
    const gap = i === 0 || p.t - pts[i - 1].t > step * 1.5;
    if (gap && i > 0 && x(p.t) - x(pts[i - 1].t) > 70) root.append(svg('text', { x: (x(p.t) + x(pts[i - 1].t)) / 2, y: H - 6, 'text-anchor': 'middle' }, 'bot off'));
    d += `${gap ? 'M' : 'L'}${x(p.t).toFixed(1)} ${y(p.close).toFixed(1)}`;
    const next = pts[i + 1];
    if (gap && (!next || next.t - p.t > step * 1.5)) root.append(svg('circle', { class: 'dot', cx: x(p.t), cy: y(p.close), r: 4 }));
  });
  root.append(svg('path', { class: 'price', d }));

  // Fills sit on the candle that triggered them.
  const fills = new Map();
  for (const tr of b.trades) {
    if (!(tr.qty > 0)) continue;
    const at = [...pts].reverse().find((p) => p.t + step <= tr.t + 1000) ?? pts[0];
    fills.set(at, [...(fills.get(at) ?? []), tr]);
  }
  for (const [p, list] of fills) {
    const cx = x(p.t), cy = y(p.close), up = list[0].side === 'buy';
    root.append(svg('path', { class: 'fill', d: up ? `M${cx} ${cy - 8}l8 14h-16z` : `M${cx} ${cy + 8}l8 -14h-16z` }));
    const i = pts.indexOf(p);
    const near = [pts[i - 1], pts[i + 1]].filter(Boolean);
    const below = near.length > 0 && near.reduce((a, n) => a + n.close, 0) / near.length > p.close && cy + 24 < H - B; // label on the side the line leaves free
    root.append(svg('text', { class: 'mark', x: cx, y: below ? cy + 22 : cy - 13, 'text-anchor': 'middle' }, up ? 'Buy' : 'Sell'));
  }

  const cross = svg('line', { class: 'cross', y1: T, y2: H - B, visibility: 'hidden' });
  const dot = svg('circle', { class: 'dot', r: 5, visibility: 'hidden' });
  root.append(cross, dot);
  const tip = el('div', { className: 'tip', hidden: true });
  const wrap = el('div', { className: 'chart' }, root, tip);
  let at = pts.length - 1;
  const show = (i) => {
    at = Math.min(pts.length - 1, Math.max(0, i));
    const p = pts[at];
    for (const [k, v] of [['x1', x(p.t)], ['x2', x(p.t)], ['visibility', 'visible']]) cross.setAttribute(k, v);
    for (const [k, v] of [['cx', x(p.t)], ['cy', y(p.close)], ['visibility', 'visible']]) dot.setAttribute(k, v);
    tip.replaceChildren(el('b', { textContent: money(p.close) }), `${when(p.t)} · signal: ${p.signal}`);
    for (const tr of fills.get(p) ?? []) tip.append(el('div', { textContent: `${tr.side} filled ${qty(tr.qty)} at ${money(tr.price)}` }));
    tip.hidden = false;
    tip.style.left = `${Math.max(0, Math.min(x(p.t) + 12, width - tip.offsetWidth))}px`;
    if (x(p.t) + 12 + tip.offsetWidth > width) tip.style.left = `${Math.max(0, x(p.t) - 12 - tip.offsetWidth)}px`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); };
  root.addEventListener('pointermove', (e) => {
    const px = ((e.clientX - root.getBoundingClientRect().left) / root.getBoundingClientRect().width) * width;
    let best = 0;
    pts.forEach((p, i) => { if (Math.abs(x(p.t) - px) < Math.abs(x(pts[best].t) - px)) best = i; });
    show(best);
  });
  root.addEventListener('pointerleave', hide);
  root.addEventListener('focus', () => { if (root.matches(':focus-visible')) show(at); });
  root.addEventListener('blur', hide);
  root.addEventListener('keydown', (e) => {
    const move = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: pts.length - 1 }[e.key];
    if (move === undefined) return;
    e.preventDefault();
    show(move);
  });
  return wrap;
}

function detail(b) {
  const quote = b.symbol.includes('/') ? b.symbol.split('/')[1] : /USDT$/.test(b.symbol) ? 'USDT' : 'USD';
  const r = b.reconciliations;
  const head = el('section', { className: 'panel' },
    el('div', { className: 'title' },
      el('div', {}, el('h2', { textContent: b.symbol }), el('p', { className: 'sub', textContent: [VENUE[b.venue], b.strategy, b.interval && `${b.interval} candles`].filter(Boolean).join(', ') })),
      status(b)),
    b.haltReason ? el('p', { className: 'notice', textContent: `Halted: ${b.haltReason}. It stays halted until a person restarts it with --resume=yes.` }) : null,
    b.priceMismatch ? el('p', { className: 'notice', textContent: 'Profit and loss is hidden: orders filled on a market whose price is unrelated to the signal feed (testnet pools do not track real prices).' }) : null,
    el('dl', {},
      tile('Position', qty(b.position), b.position > 0 ? b.symbol.split('/')[0].replace(/(USDT|USD)$/, '') : 'no open position'),
      tile('Average cost', b.avgCost === null ? '–' : money(b.avgCost), b.avgCost === null ? '' : `${quote}, fees included`),
      tile('Last price seen', b.lastPrice === null ? '–' : money(b.lastPrice), 'signal feed (Binance)'),
      b.priceMismatch ? null : tile('Open profit / loss', b.unrealizedPnl === null ? '–' : signed(b.unrealizedPnl), b.unrealizedPnl === null ? '' : `${quote}, at last price`),
      b.priceMismatch ? null : tile('Closed profit / loss', signed(b.realizedPnl), quote),
      tile('Broker checks', `${r.ok} of ${r.ok + r.failed}`, r.lastOk === null ? '' : r.lastOk ? 'matched, latest included' : 'matched, latest failed')));

  const chart = el('section', { className: 'panel' }, el('h3', { textContent: 'Price the bot saw, and where it traded' }));
  $('detail').replaceChildren(head, chart);
  if (b.prices.length) {
    chart.append(priceChart(b, Math.max(280, chart.clientWidth - 36)));
    chart.append(el('details', {}, el('summary', { textContent: `Show ${b.prices.length} candle${b.prices.length === 1 ? '' : 's'} as a table` }),
      table([['Candle', 'when'], ['Close', 'n'], ['Signal']], [...b.prices].reverse().map((p) => [when(p.t), money(p.close), p.signal]))));
  } else chart.append(el('p', { className: 'sub', textContent: 'No candle has closed yet.' }));

  $('detail').append(
    el('section', { className: 'panel' }, el('h3', { textContent: 'Orders' }),
      b.trades.length
        ? table([['Time', 'when'], ['Side'], ['Result', 'text'], ['Quantity', 'n'], ['Price', 'n'], ['Order']], b.trades.map((t) => [when(t.t), t.side, t.reason ? `${t.status}: ${t.reason}` : t.status, t.qty > 0 ? qty(t.qty) : '–', t.qty > 0 ? money(t.price) : '–', orderLink(b, t.orderId)]))
        : el('p', { className: 'sub', textContent: 'No orders yet.' })),
    el('section', { className: 'panel log' }, el('h3', { textContent: 'Safety log' }),
      b.log.length ? table([['Time', 'when'], ['Event'], ['Detail', 'text']], b.log.slice(0, 100).map((e) => [when(e.t), e.kind, e.text])) : el('p', { className: 'sub', textContent: 'Nothing recorded yet.' }),
      b.log.length > 100 ? el('p', { className: 'sub', textContent: `Latest 100 of ${b.log.length} events. The ledger file has all of them.` }) : null));
}

function render(force) {
  if (!data) return;
  const bots = data.bots;
  if (!bots.length) {
    $('bots').replaceChildren();
    $('detail').replaceChildren(el('section', { className: 'panel' }, el('h3', { textContent: 'No bot has run yet' }), el('p', { textContent: 'Start one with "npm run paper" in another terminal. It will appear here on its own.' })));
    return;
  }
  const b = bots.find((x) => x.id === selected) ?? bots[0];
  const key = JSON.stringify([bots, b.id]);
  if (!force && key === shown) return; // nothing new: keep tooltips, focus and open tables
  shown = key;
  const focused = document.activeElement?.dataset?.id;
  const open = document.querySelector('details')?.open;
  $('bots').replaceChildren(...bots.map((x) => {
    const btn = el('button', { type: 'button', onclick: () => { selected = x.id; history.replaceState(null, '', `#${encodeURIComponent(x.id)}`); render(); } },
      el('b', { textContent: x.symbol }), el('span', { className: 'sub', textContent: VENUE[x.venue] }), el('br'), status(x));
    btn.dataset.id = x.id;
    btn.setAttribute('aria-current', String(x === b));
    return btn;
  }));
  if (focused) [...$('bots').children].find((n) => n.dataset.id === focused)?.focus();
  const current = $('bots').querySelector('[aria-current="true"]');
  $('bots').scrollLeft = current.offsetLeft - $('bots').offsetLeft - 20;
  detail(b);
  if (open && document.querySelector('details')) document.querySelector('details').open = true;
}

async function tick() {
  try {
    const res = await fetch('/api/bots');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    const last = data.bots[0]?.lastEventAt;
    $('feed').textContent = [last ? `Last bot activity ${ago(data.now - last)}` : 'Waiting for a bot', ...data.errors.map((e) => `Could not read ${e}`)].join('. ');
    render();
  } catch {
    $('feed').textContent = 'Dashboard server not responding. Showing the last data received.';
  }
  setTimeout(tick, 5000);
}
let resizing;
let lastWidth = innerWidth;
addEventListener('resize', () => {
  if (innerWidth === lastWidth) return; // height only (a phone's address bar): nothing to redraw
  lastWidth = innerWidth;
  clearTimeout(resizing);
  resizing = setTimeout(() => render(true), 150);
});
tick();
