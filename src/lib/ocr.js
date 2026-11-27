// Reads a broker trade-history screenshot (MT4/MT5 phone app or MT5 desktop History tab) into layers.
// OCR runs fully in the browser with tesseract.js; the English model is fetched once from its CDN and cached.
import { round } from './format';

let workerPromise;

async function getWorker(onProgress) {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('tesseract.js');
      const w = await createWorker('eng', 1, {
        logger: (m) => m.status === 'recognizing text' && onProgress?.(m.progress),
      });
      await w.setParameters({
        tessedit_pageseg_mode: '6', // one uniform block of text
        tessedit_char_whitelist: '0123456789.,-+>/: ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
        preserve_interword_spaces: '1',
      });
      return w;
    })().catch((e) => {
      workerPromise = null;
      throw e;
    });
  }
  return workerPromise;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not read that image.'));
    img.src = url;
  });
}

/**
 * Broker apps draw white/red/blue text on dark rows, and MT5 desktop adds a blue selected row and red
 * S/L cells. Tesseract wants black text on white, so each pixel is compared with its own scanline's
 * typical lightness: whatever stands out from the row's background is text, whatever its colour.
 * Small desktop screenshots are enlarged first so decimal points and minus signs survive.
 */
async function preprocess(file) {
  const img = await loadImage(file);
  const scale = Math.max(1, Math.min(3, (img.width < 2000 ? 5000 : 2400) / img.width));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  const px = data.data;
  const W = c.width;
  const light = new Uint8ClampedArray(W * c.height);
  for (let p = 0, i = 0; i < px.length; i += 4, p++) {
    light[p] = (Math.max(px[i], px[i + 1], px[i + 2]) + Math.min(px[i], px[i + 1], px[i + 2])) / 2;
  }
  const hist = new Uint32Array(256);
  for (let y = 0; y < c.height; y++) {
    hist.fill(0);
    const row = y * W;
    for (let x = 0; x < W; x++) hist[light[row + x]]++;
    let acc = 0;
    let bg = 0;
    while (bg < 255 && (acc += hist[bg]) < W / 2) bg++;
    for (let x = 0; x < W; x++) {
      const v = Math.abs(light[row + x] - bg) > 55 ? 0 : 255;
      const i = (row + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = v;
    }
  }
  ctx.putImageData(data, 0, 0);
  return c;
}

const PRICE_PAIR = /(\d{2,6}[.,]\d{1,5})[^\d]{1,8}?(\d{2,6}[.,]\d{1,5})/;
const HEADER = /([A-Za-z]{3,}[A-Za-z0-9._#-]*)?\s*\b(buy|sell)\b\s*(\d+[.,]\d+)?(.*)$/i;
const toNum = (s) => (s == null ? null : Number(String(s).replace(',', '.')));

export function normalizePair(symbol) {
  if (!symbol) return null;
  const base = symbol.split(/[._#-]/)[0].toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z]{6}$/.test(base) ? `${base.slice(0, 3)}/${base.slice(3)}` : base || null;
}

/** MT4/MT5 print "2026.10.19 07:14:12"; also accept - or / separators. */
function parseWhen(s) {
  const m = s.match(/(20\d{2})[.\-/](\d{2})[.\-/](\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  const date = `${y}-${mo}-${d}`;
  const time = `${hh.padStart(2, '0')}:${mm}`;
  return { date, time, ts: new Date(+y, +mo - 1, +d, +hh, +mm, +(ss || 0)).getTime() };
}

/**
 * Splits scanned rows into separate trades:
 * - buys and sells are never in the same trade;
 * - layers of one setup close together, so rows whose exits sit within ~0.08% of price stay together
 *   (≈3 points on gold), and a cluster closing elsewhere becomes its own trade;
 * - rows of one cluster that are more than `gapMin` minutes apart are split as well.
 * Returns an array of row-index arrays, in screenshot order.
 */
export function groupRows(rows, { gapMin = 120 } = {}) {
  const groups = [];
  for (const dir of ['SELL', 'BUY']) {
    const idx = rows.map((r, i) => i).filter((i) => rows[i].direction === dir);
    if (!idx.length) continue;
    const withExit = idx.filter((i) => rows[i].exit != null).sort((a, b) => rows[a].exit - rows[b].exit);
    const clusters = [];
    for (const i of withExit) {
      const cur = clusters[clusters.length - 1];
      const prev = cur && rows[cur[cur.length - 1]];
      const tol = Math.max(rows[i].exit * 0.0008, 1e-6);
      if (cur && rows[i].exit - prev.exit <= tol) cur.push(i);
      else clusters.push([i]);
    }
    const noExit = idx.filter((i) => rows[i].exit == null);
    if (noExit.length) (clusters[0] || clusters[clusters.push([]) - 1]).push(...noExit);
    for (const c of clusters) {
      const timed = c.filter((i) => rows[i].ts != null).sort((a, b) => rows[a].ts - rows[b].ts);
      if (timed.length < 2) {
        groups.push(c);
        continue;
      }
      let part = [];
      timed.forEach((i, k) => {
        if (k && rows[i].ts - rows[timed[k - 1]].ts > gapMin * 60000) {
          groups.push(part);
          part = [];
        }
        part.push(i);
      });
      part.push(...c.filter((i) => rows[i].ts == null));
      groups.push(part);
    }
  }
  return groups.map((g) => [...g].sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
}

/** Turns OCR text into rows of { symbol, direction, lots, entry, exit, profit, date, time }. */
export function parseBrokerText(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(HEADER);
    if (!h) continue;
    // The price line is usually the next one; tolerate one junk line in between.
    let prices = null;
    for (let j = i + 1; j <= i + 2 && j < lines.length; j++) {
      if (HEADER.test(lines[j])) break;
      const m = lines[j].match(PRICE_PAIR);
      if (m) {
        prices = m;
        break;
      }
    }
    if (!prices) continue;
    const tail = h[4] || '';
    const profitMatch = tail.match(/([-+]?\s?\d[\d ,]*[.,]\d{2})\s*$/);
    const when = parseWhen(`${lines[i]} ${prices.input}`);
    rows.push({
      date: when?.date || null,
      time: when?.time || null,
      ts: when?.ts ?? null,
      symbol: h[1] || null,
      direction: h[2].toLowerCase() === 'sell' ? 'SELL' : 'BUY',
      lots: toNum(h[3]) || null,
      entry: toNum(prices[1]),
      exit: toNum(prices[2]),
      profit: profitMatch ? toNum(profitMatch[1].replace(/[\s]/g, '').replace(/,(?=\d{3})/g, '')) : null,
    });
  }
  return rows;
}

/*
 * MT5 desktop History tab: one line per position,
 *   2026.11.17 07:03:30  xauusd.stp  19794167  sell  0.01  3876.08  [S/L]  [T/P]  2026.11.17 07:40:02  3873.91  2.17
 * OCR occasionally drops a decimal point ("001", "387350") or the colons of a time, so numbers are repaired
 * using the decimals the rest of the screenshot shows.
 */
const DT = String.raw`(20\d{2})[.\-/](\d{2})[.\-/](\d{2})\s+(\d{1,2})[:.]?(\d{2})[:.]?(\d{2})?`;
const DESKTOP_ROW = new RegExp(
  `${DT}\\s+(\\S*?)\\s*(\\d{5,})?\\s*\\b(buy|sell)\\b\\s+([\\d.,]+)\\s+([\\d.,]+)(.*?)${DT}\\s+([\\d.,]+)\\s+([-+]?\\s?[\\d.,]+)`,
  'i',
);

const whenOf = (y, mo, d, hh, mm, ss) => ({
  date: `${y}-${mo}-${d}`,
  time: `${hh.padStart(2, '0')}:${mm}`,
  ts: new Date(+y, +mo - 1, +d, +hh, +mm, +(ss || 0)).getTime(),
});

function fixNum(tok, dp) {
  const s = String(tok).replace(',', '.').replace(/[^\d.\-+]/g, '');
  if (s.includes('.')) return Number(s);
  const digits = s.replace(/[^\d]/g, '');
  if (!digits || !dp || digits.length <= dp) return digits ? Number(digits) : null;
  return Number(`${s.startsWith('-') ? '-' : ''}${digits.slice(0, -dp)}.${digits.slice(-dp)}`);
}

const fixLots = (tok) => {
  const s = String(tok).replace(',', '.').replace(/[^\d.]/g, '');
  if (s.includes('.')) return Number(s);
  return /^0\d+$/.test(s) ? Number(`0.${s.slice(1)}`) : Number(s) || null;
};

export function parseDesktopText(text) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const raw = lines.map((l) => l.match(DESKTOP_ROW)).filter(Boolean);
  // Decimals the broker prints for this symbol (2 on gold), taken from prices that kept their point.
  const dpCount = {};
  for (const m of raw) {
    for (const p of [m[11], m[19]]) {
      const d = p.match(/[.,](\d+)$/)?.[1].length;
      if (d) dpCount[d] = (dpCount[d] || 0) + 1;
    }
  }
  const dp = Number(Object.entries(dpCount).sort((a, b) => b[1] - a[1])[0]?.[0] || 2);
  return raw.map((m) => {
    const open = whenOf(m[1], m[2], m[3], m[4], m[5], m[6]);
    const close = whenOf(m[13], m[14], m[15], m[16], m[17], m[18]);
    return {
      ...open,
      closeDate: close.date,
      closeTime: close.time,
      closeTs: close.ts,
      symbol: /[a-z]{3}/i.test(m[7]) ? m[7] : null,
      ticket: m[8] || null,
      direction: m[9].toLowerCase() === 'sell' ? 'SELL' : 'BUY',
      lots: fixLots(m[10]),
      entry: fixNum(m[11], dp),
      exit: fixNum(m[19], dp),
      profit: fixNum(m[20].replace(/\s/g, ''), 2),
    };
  });
}

/** Moves broker server time to local time (STMarket prints server time; Malaysia is +8 h ahead). */
export function shiftRows(rows, hours) {
  if (!hours) return rows;
  const fmt = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` };
  };
  const ms = hours * 3600000;
  return rows.map((r) => {
    const out = { ...r };
    if (r.ts != null) Object.assign(out, fmt(r.ts + ms), { ts: r.ts + ms });
    if (r.closeTs != null) {
      const c = fmt(r.closeTs + ms);
      Object.assign(out, { closeDate: c.date, closeTime: c.time, closeTs: r.closeTs + ms });
    }
    return out;
  });
}

/**
 * Setups are positions of one direction that were open at the same time (each opens before the
 * previous ones have all closed; re-entering after a full close starts a new setup). Without close times
 * (phone screenshots) it falls back to groupRows.
 */
function setups(rows) {
  if (!rows.length || rows.some((r) => r.ts == null || r.closeTs == null)) return groupRows(rows);
  const out = [];
  for (const dir of ['SELL', 'BUY']) {
    const idx = rows.map((r, i) => i).filter((i) => rows[i].direction === dir).sort((a, b) => rows[a].ts - rows[b].ts);
    let cur = null;
    let end = 0;
    for (const i of idx) {
      if (cur && rows[i].ts < end) {
        cur.push(i);
        end = Math.max(end, rows[i].closeTs);
      } else {
        cur = [i];
        out.push(cur);
        end = rows[i].closeTs;
      }
    }
  }
  return out;
}

/**
 * Journal grouping: a setup with more than `maxSmall` layers is its own trade; every smaller setup
 * of the same day (buys and sells alike) is merged into one trade. Returns row-index arrays, oldest first.
 */
export function journalGroups(rows, { maxSmall = 3 } = {}) {
  const groups = [];
  const smallByDay = new Map();
  for (const s of setups(rows)) {
    if (s.length > maxSmall) {
      groups.push(s);
      continue;
    }
    const day = rows[s[0]].date || '';
    if (!smallByDay.has(day)) groups.push(smallByDay.set(day, []).get(day));
    smallByDay.get(day).push(...s);
  }
  const first = (g) => Math.min(...g.map((i) => rows[i].ts ?? i));
  return groups
    .map((g) => [...g].sort((a, b) => (rows[a].ts ?? a) - (rows[b].ts ?? b) || a - b))
    .sort((a, b) => first(a) - first(b));
}

/** Contract size implied by the broker's own profit figures (median across rows). */
export function impliedContract(rows) {
  const vals = rows
    .filter((r) => r.profit != null && r.lots && r.entry != null && r.exit != null && r.exit !== r.entry)
    .map((r) => r.profit / ((r.exit - r.entry) * (r.direction === 'SELL' ? -1 : 1) * r.lots))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (!vals.length) return null;
  return round(vals[Math.floor(vals.length / 2)], 2);
}

export async function readTradesFromImage(file, onProgress) {
  const [worker, canvas] = await Promise.all([getWorker(onProgress), preprocess(file)]);
  const { data } = await worker.recognize(canvas);
  // MT5 desktop (one line per position) or the phone layout (two lines per position), whichever reads more.
  const desktop = parseDesktopText(data.text);
  const phone = desktop.length ? [] : parseBrokerText(data.text);
  return { rows: desktop.length >= phone.length ? desktop : phone, text: data.text };
}
