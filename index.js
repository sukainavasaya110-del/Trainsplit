// Train Split v2 - all classes, all seat-change cuts, train changes with layover check. Run: node index.js
import http from 'node:http';

const KEY = process.env.IRCTC_API_KEY;
const BASE = 'https://api.irctc.dev';
const BUDGET = +process.env.CALL_BUDGET || 250;
const list = (v, d) => (v || d).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const QUOTAS = list(process.env.QUOTAS, 'GN');
const SPLIT_QUOTAS = list(process.env.SPLIT_QUOTAS, 'GN');
const HUBS = list(process.env.HUBS, 'ADI,BRC,ST,NDLS,BPL,NGP,KYN,PUNE,JP,RTM,BVI,MMCT');
const ALL_CLASSES = ['SL', '3A', '2A', '1A', '3E', 'CC', '2S', 'EC'];
const DEFAULT_CLASSES = ['SL', '3A', '2A', '1A', '3E', 'CC', '2S'];
const MAX_TRAINS = +process.env.MAX_TRAINS || 4;
const MAX_TICKETS = +process.env.MAX_TICKETS || 4;
const MAX_PLANS = +process.env.MAX_PLANS || 2;

const cache = new Map();
const hits = new Map();
const jobs = new Map();
const selfHits = [];

const KEYS = ['data', 'trains', 'stations', 'route', 'results', 'availability', 'availabilities', 'calendar', 'schedule', 'halts', 'stops'];
const arr = d => Array.isArray(d) ? d : (d && typeof d === 'object' && KEYS.some(k => d[k])) ? arr(d[KEYS.find(k => d[k])]) : [];
const tno = t => String(t.trainNumber || t.trainNo || t.train_no || t.train_number || t.number || '').trim();
const tname = t => t.trainName || t.train_name || t.name || '';
const dep = t => t.departureTime || t.departure || t.dep || t.fromTime || t.from_time || '';
const arrv = t => t.arrivalTime || t.arrival || t.arr || t.toTime || t.to_time || '';
const scode = s => String(s.stationCode || s.code || s.station_code || s.stnCode || '').trim().toUpperCase();

function parseMinutes(s) {
  const m = typeof s === 'string' && s.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return +m[1] * 60 + +m[2];
}
function parseDur(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 0 ? Math.round(v) : null;
  const s = String(v).trim();
  let m = s.match(/^(\d{1,3}):(\d{2})$/);
  if (m) return +m[1] * 60 + +m[2];
  const d = s.match(/(\d+)\s*d/i), h = s.match(/(\d+)\s*h/i), mi = s.match(/(\d+)\s*m/i);
  if (d || h || mi) return (d ? +d[1] * 1440 : 0) + (h ? +h[1] * 60 : 0) + (mi ? +mi[1] : 0);
  return +s > 0 ? +s : null;
}
// Absolute minutes from midnight of the journey date. baseDay = days after journey date.
function legTiming(t, baseDay) {
  const d = parseMinutes(dep(t)), a = parseMinutes(arrv(t));
  if (d === null) return null;
  let dur = parseDur(t.durationMin ?? t.duration ?? t.travelTime ?? t.travel_time ?? t.durationMinutes ?? t.duration_minutes ?? t.journeyTime ?? t.runTime);
  if (dur === null && a !== null) dur = (a - d + 1440) % 1440;
  if (dur === null) return null;
  const depAbs = baseDay * 1440 + d;
  return { depAbs, arrAbs: depAbs + dur, dur };
}
function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  const y = d.getUTCFullYear(), m = String(d.getUTCMonth() + 1).padStart(2, '0'), dd = String(d.getUTCDate()).padStart(2, '0');
  return { iso: `${y}-${m}-${dd}`, dmy: `${dd}-${m}-${y}` };
}
// Which of the wanted classes this train really has (one fare lookup per train, remembered)
const clsCache = new Map();
async function trainClasses(c, no, a, b, wanted) {
  if (!clsCache.has(no)) {
    const v = await api(c, `/api/v1/trains/${encodeURIComponent(no)}/fare?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}&class=all&quota=GN`);
    const l = v.availableClasses || (v.data && v.data.availableClasses);
    clsCache.set(no, Array.isArray(l) && l.length ? l.map(x => String(x.code || x).toUpperCase()) : null);
  }
  const o = clsCache.get(no);
  return o ? wanted.filter(x => o.includes(x)) : wanted;
}

const GAP = +process.env.CALL_GAP_MS || 600;
const MAX_SECONDS = +process.env.MAX_SECONDS || 170;
const LIMIT_MSG = 'API limit reached. Wait a few minutes and try again. If it keeps happening, check your remaining credits on irctc.dev.';
let blocked = 0;
// irctc.dev allows only 10 live seat checks per minute on the free plan (30 on Pro)
const LIVE_PER_MIN = +process.env.LIVE_PER_MIN || 10;
const LIVE_GAP = Math.ceil(60000 / LIVE_PER_MIN) + 300;
const MAX_LIVE = +process.env.MAX_LIVE || 15;
let liveNext = 0;
const liveSlot = () => { const w = Math.max(0, liveNext - Date.now()); liveNext = Math.max(Date.now(), liveNext) + LIVE_GAP; return sleep(w); };
const WINDOW_MAX = +process.env.WINDOW_MAX || 560;
const stamps = [];
function useWindow() {
  const now = Date.now();
  while (stamps.length && now - stamps[0] > 6e5) stamps.shift();
  if (stamps.length >= WINDOW_MAX) throw new Error('Nearly all of the 600 requests allowed per 10 minutes are used. Wait a few minutes and try again.');
  stamps.push(now);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let chain = Promise.resolve();
const slot = () => (chain = chain.then(() => sleep(GAP)));

async function api(c, path) {
  const h = cache.get(path);
  if (h && Date.now() - h.t < 6e5) return h.v;
  if (!KEY) throw new Error('The server has no IRCTC_API_KEY yet. Add it in Environment.');
  if (Date.now() < blocked) throw new Error(LIMIT_MSG);
  if (Date.now() > c.deadline) throw new Error('TIME');
  const live = path.includes('/availability');
  if (live && ++c.live > c.maxLive) throw new Error('LIVE');
  if (++c.n > c.max) throw new Error('BUDGET');
  let r;
  for (let tries = 0; tries < 2; tries++) {
    await (live ? liveSlot() : slot());
    useWindow();
    r = await fetch(BASE + path, { headers: { 'x-api-key': KEY, accept: 'application/json' } });
    if (r.status !== 429) break;
    const ra = Math.min(+r.headers.get('retry-after') || 5, 40);
    if (live) liveNext = Math.max(liveNext, Date.now() + ra * 1000 + 300);
    else await sleep(1500 * (tries + 1));
  }
  if (r.status === 401 || r.status === 403) throw new Error('The API key was rejected. Check IRCTC_API_KEY.');
  if (r.status === 402) throw new Error('Your irctc.dev credits are finished. Add credits on the irctc.dev dashboard.');
  if (r.status === 429) {
    if (!live) blocked = Date.now() + 6e4;
    const hd = [...r.headers].filter(([k]) => /limit|retry|remaining|reset/i.test(k)).map(([k, x]) => k + '=' + x).join(' ');
    const body = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(LIMIT_MSG + ' [irctc.dev said: ' + body + ' ' + hd + ']');
  }
  const v = await r.json().catch(() => ({}));
  if (r.ok && !(Array.isArray(v.data) && !v.data.length)) cache.set(path, { t: Date.now(), v });
  return v;
}

const between = (c, a, b, iso) =>
  api(c, `/api/v1/trains/search?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}&date=${encodeURIComponent(iso)}`).then(arr);

async function routeStops(c, no) {
  const v = await api(c, `/api/v1/trains/${encodeURIComponent(no)}`);
  const d = v.data || v;
  return arr(d.route || d.halts || d.stops || d.schedule || d.stations)
    .map(x => ({ code: scode(x), arr: arrv(x), dep: dep(x) }))
    .filter(x => x.code);
}

function evaluateAvailabilityText(text) {
  if (!text) return null;
  if (/"(available|isAvailable|is_available|bookable)"\s*:\s*false/i.test(text)) return { ok: false, seats: 0 };
  if (/\b(REGRET|WL|WAITLIST|NOT\s*AVAILABLE|TRAIN\s*CANCELLED|CANCELLED)\b/i.test(text) && !/\b(AVAILABLE|AVL|CURR_AVBL)\b/i.test(text)) return { ok: false, seats: 0 };
  const n = text.match(/(?:AVAILABLE|AVL|CURR_AVBL)[\s:\-_a-zA-Z]*?(\d+)/i);
  if (n) return +n[1] > 0 ? { ok: true, seats: +n[1] } : { ok: false, seats: 0 };
  if (/\b(AVAILABLE|AVL|CURR_AVBL)\b/i.test(text)) return { ok: true, seats: 1 };
  return null;
}

const hasDate = s => /\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}/.test(s);

async function avSingleQuota(c, no, a, b, p, quota) {
  const v = await api(c, `/api/v1/trains/${encodeURIComponent(no)}/availability?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}&date=${encodeURIComponent(p.dmy)}&class=${encodeURIComponent(p.cls)}&quota=${encodeURIComponent(quota)}`);
  const root = v.data || v;
  const items = arr(root).filter(x => x && typeof x === 'object');
  const dated = items.filter(x => hasDate(JSON.stringify(x)));
  // Only look at the journey date; never count another date's seats.
  const pool = dated.length
    ? dated.filter(x => { const r = JSON.stringify(x); return r.includes(p.iso) || r.includes(p.dmy); })
    : (items.length ? items : [root]);
  for (const item of pool) {
    const raw = JSON.stringify(item);
    const st = String(item.status || item.currentStatus || item.availabilityStatus || item.avlStatus || item.type || item.label || '');
    const r = evaluateAvailabilityText(`${st} ${raw}`);
    if (r && r.ok) return { ...r, quota };
  }
  return { ok: false, seats: 0, quota };
}

async function av(c, no, a, b, p, quotas = QUOTAS) {
  for (const q of quotas) {
    const r = await avSingleQuota(c, no, a, b, p, q);
    if (r.ok) return r;
  }
  return { ok: false, seats: 0, quota: quotas[0] || 'GN' };
}

// Every class that has a seat for this leg
async function classAvail(c, no, a, b, day, classes) {
  const out = await Promise.all(classes.map(async cls => {
    const r = await av(c, no, a, b, { ...day, cls }, SPLIT_QUOTAS);
    return r.ok ? { cls, seats: r.seats, quota: r.quota } : null;
  }));
  return out.filter(Boolean);
}

// Same train, one class: fewest tickets using seat changes. Whole trip first,
// else binary-search the farthest station reachable from each start (seats free
// for a longer stretch are also free for any shorter stretch inside it).
async function seatChange(c, no, stops, i, j, p) {
  const tix = [];
  let k = i;
  while (k < j) {
    if (tix.length >= MAX_TICKETS) return null;
    let best;
    const whole = await av(c, no, stops[k].code, stops[j].code, p, QUOTAS);
    if (whole.ok) best = { e: j, a: whole };
    else if (p.cuts && j - k > 1) {
      const first = await av(c, no, stops[k].code, stops[k + 1].code, p, SPLIT_QUOTAS);
      if (!first.ok) return null;
      best = { e: k + 1, a: first };
      let lo = k + 1, hi = j - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const r = await av(c, no, stops[k].code, stops[mid].code, p, SPLIT_QUOTAS);
        if (r.ok) { lo = mid; best = { e: mid, a: r }; } else hi = mid - 1;
      }
    } else return null;
    tix.push({ from: stops[k].code, to: stops[best.e].code, seats: best.a.seats, quota: best.a.quota, dep: stops[k].dep, arr: stops[best.e].arr });
    k = best.e;
  }
  return tix;
}

// Phase 1: direct trains, with every class and every seat-change cut
async function singleTrain(c, p, plans) {
  const direct = await between(c, p.from, p.to, p.iso);
  for (const t of direct.slice(0, MAX_TRAINS)) {
    if (plans.length >= MAX_PLANS) break;
    const no = tno(t);
    if (!no) continue;
    const stops = await routeStops(c, no);
    const i = stops.findIndex(s => s.code === p.from), j = stops.findIndex(s => s.code === p.to);
    if (i < 0 || j <= i) continue;
    const cl = await trainClasses(c, no, p.from, p.to, p.classes);
    const res = await Promise.all(cl.map(async cls => ({ cls, tix: await seatChange(c, no, stops, i, j, { ...p, cls }) })));
    const merged = new Map();
    for (const { cls, tix } of res) {
      if (!tix) continue;
      const key = tix.map(x => x.from + '>' + x.to).join('|');
      if (!merged.has(key)) merged.set(key, tix.map(x => ({ train: no, name: tname(t), from: x.from, to: x.to, dep: x.dep, arr: x.arr, date: p.iso, avail: [] })));
      const legs = merged.get(key);
      tix.forEach((x, n) => legs[n].avail.push({ cls, seats: x.seats, quota: x.quota }));
    }
    const tm = legTiming(t, 0);
    for (const legs of merged.values()) {
      if (legs.length === 1) { legs[0].dep = dep(t) || legs[0].dep; legs[0].arr = arrv(t) || legs[0].arr; }
      plans.push({ type: legs.length > 1 ? 'seat-change' : 'direct', totalMins: tm ? tm.dur : null, legs });
    }
  }
}

// Phase 2: two trains via change stations (your extra stations first), only pairs whose wait is inside min..max.
// Each station is finished before the next, so the search stops as soon as it has enough routes.
async function trainChange(c, p, plans) {
  const hubs = [...new Set([...p.hubs, ...HUBS])].filter(h => h !== p.from && h !== p.to);
  const day0 = { iso: p.iso, dmy: p.dmy };
  for (const h of hubs) {
    if (plans.length >= MAX_PLANS) break;
    const l1 = await between(c, p.from, h, p.iso);
    if (!l1.length) continue;
    const t1s = l1.map(t => ({ t, tm: legTiming(t, 0) }));
    const maxArr = Math.max(0, ...t1s.map(x => x.tm ? x.tm.arrAbs : 0));
    const maxDay = Math.min(3, Math.floor((maxArr + p.maxLay) / 1440));
    const t2s = [];
    for (let d = 0; d <= maxDay; d++) {
      const day = addDays(p.iso, d);
      for (const t of await between(c, h, p.to, day.iso)) t2s.push({ t, day, tm: legTiming(t, d) });
    }
    const cand = [];
    for (const a of t1s) for (const b of t2s) {
      if (tno(a.t) === tno(b.t)) continue;
      let layover = null, total = null;
      if (a.tm && b.tm) {
        layover = b.tm.depAbs - a.tm.arrAbs;
        if (layover < p.minLay || layover > p.maxLay) continue;
        total = b.tm.arrAbs - a.tm.depAbs;
      }
      cand.push({ a: a.t, b: b.t, bd: b.day, layover, total });
    }
    cand.sort((x, y) => (x.total ?? 1e9) - (y.total ?? 1e9) || (x.layover ?? 1e9) - (y.layover ?? 1e9));
    for (const x of cand.slice(0, 4)) {
      if (plans.length >= MAX_PLANS) break;
      const v1 = await classAvail(c, tno(x.a), p.from, h, day0, await trainClasses(c, tno(x.a), p.from, h, p.classes));
      if (!v1.length) continue;
      const v2 = await classAvail(c, tno(x.b), h, p.to, x.bd, await trainClasses(c, tno(x.b), h, p.to, p.classes));
      if (!v2.length) continue;
      plans.push({
        type: 'train-change', totalMins: x.total, layover: x.layover, hub: h,
        legs: [
          { train: tno(x.a), name: tname(x.a), from: p.from, to: h, dep: dep(x.a), arr: arrv(x.a), date: p.iso, avail: v1 },
          { train: tno(x.b), name: tname(x.b), from: h, to: p.to, dep: dep(x.b), arr: arrv(x.b), date: x.bd.iso, avail: v2 }
        ]
      });
    }
  }
}

async function search(p) {
  const c = { n: 0, live: 0, maxLive: MAX_LIVE, max: Math.floor(BUDGET * 0.4), deadline: Date.now() + MAX_SECONDS * 1000 };
  const plans = [];
  const notes = [];
  const phase = async (fn, label) => {
    try { await fn(c, p, plans); }
    catch (e) {
      if (!['BUDGET', 'TIME', 'LIVE'].includes(e.message)) throw e;
      const m = label + (e.message === 'LIVE' ? ' stopped after ' + MAX_LIVE + ' live seat checks, because the free plan allows only 10 per minute. Tick fewer classes or turn off one search type.' : e.message === 'TIME' ? ' stopped after ' + MAX_SECONDS + ' seconds. Try fewer classes.' : ' stopped early to protect your free credits. Raise CALL_BUDGET or untick classes to search deeper.');
      if (!notes.includes(m)) notes.push(m);
    }
  };
  try {
    await phase(singleTrain, 'Same-train search');
    c.max = BUDGET;
    if (p.changes && plans.length < MAX_PLANS && c.live < c.maxLive) await phase(trainChange, 'Train-change search');
  } catch (e) { notes.push(e.message); }
  plans.sort((x, y) => (x.totalMins ?? 1e9) - (y.totalMins ?? 1e9) || x.legs.length - y.legs.length);
  return { plans: plans.slice(0, MAX_PLANS), calls: c.n, live: c.live, note: notes.join(' ') };
}

const send = (r, o, s = 200) => {
  r.writeHead(s, { 'content-type': 'application/json' });
  r.end(JSON.stringify(o));
};

const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Train Split</title>
<style>:root{--ink:#14181f;--blue:#1b2b6b;--sig:#f2b705;--bg:#eef1f6;--line:#cdd4e3}*{box-sizing:border-box}body{margin:0;font:16px/1.5 "Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header{background:var(--blue);color:#fff;padding:20px 16px 26px;border-bottom:6px solid var(--sig)}h1{margin:0;font-size:26px}header p{margin:4px 0 0;opacity:.85}
main{max-width:720px;margin:-14px auto 40px;padding:0 12px}form,.ticket{background:#fff;border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:14px}
form{display:grid;grid-template-columns:1fr 1fr;gap:10px}.full{grid-column:1/-1}label{font-size:13px;font-weight:600;display:block;margin-bottom:3px}input,select,button{width:100%;padding:10px;font:inherit;border:1px solid var(--line);border-radius:8px}
.cl label{display:inline-flex;gap:5px;align-items:center;margin:0 12px 6px 0}.cl input{width:auto;padding:0}
button{grid-column:1/-1;background:var(--blue);color:#fff;border:0;font-weight:700}:focus-visible{outline:3px solid var(--sig)}
.ticket{border-left:8px solid var(--blue)}.ticket h3{margin:0}.sub{font-size:13px;color:#475569;margin-bottom:6px}.leg{padding:8px 0;border-top:2px dashed var(--line)}
.chip{display:inline-block;background:#e6f4ea;color:#17692c;border-radius:6px;padding:2px 8px;margin:3px 4px 0 0;font-size:13px;font-weight:700}
.wait{background:#fff7d6;border:1px solid #e8cf63;border-radius:8px;padding:6px 10px;margin:8px 0;font-size:14px;font-weight:600}
.msg{padding:12px;background:#fff7d6;border:1px solid #e8cf63;border-radius:8px;margin-bottom:10px}@media(max-width:480px){form{grid-template-columns:1fr}}</style></head><body>
<header><h1>Train Split</h1><p>All classes, all seat-change cuts and train changes with waiting time checked. (version 4)</p></header>
<main><form id="f"><div><label for="from">From (station code)</label><input id="from" list="st" placeholder="BVC" autocomplete="off" required></div>
<div><label for="to">To (station code)</label><input id="to" list="st" placeholder="BCT" autocomplete="off" required></div>
<div class="full"><label for="date">Journey date</label><input id="date" type="date" required></div>
<div><label for="minLay">Minimum wait to change trains</label><select id="minLay"><option value="30">30 min</option><option value="45" selected>45 min</option><option value="60">1 hour</option><option value="90">1.5 hours</option><option value="120">2 hours</option></select></div>
<div><label for="maxLay">Maximum wait</label><select id="maxLay"><option value="180">3 hours</option><option value="360" selected>6 hours</option><option value="720">12 hours</option><option value="1440">24 hours</option></select></div>
<div class="full cl" id="cl"><label style="display:block">Classes to check (fewer classes use fewer credits)</label>
<label><input type="checkbox" value="SL" checked>SL</label><label><input type="checkbox" value="3A" checked>3A</label><label><input type="checkbox" value="2A" checked>2A</label><label><input type="checkbox" value="1A" checked>1A</label><label><input type="checkbox" value="3E" checked>3E</label><label><input type="checkbox" value="CC" checked>CC</label><label><input type="checkbox" value="2S" checked>2S</label><label><input type="checkbox" value="EC">EC</label></div>
<div class="full cl"><label><input type="checkbox" id="cuts" checked>Look for seat-change cuts on the same train</label><label><input type="checkbox" id="chg" checked>Look for train changes</label><small>The free plan allows only 10 live seat checks per minute, so a search can take 1 to 3 minutes.</small></div>
<div class="full"><label for="hubs">Extra change stations (optional, codes with commas)</label><input id="hubs" placeholder="RTM, KOTA"></div>
<datalist id="st"></datalist><button>Find all routes</button><button type="button" id="tst" style="background:#fff;color:#1b2b6b;border:2px solid #1b2b6b">Test connection (about 5 requests)</button></form><div id="out"></div></main>
<script>
var $=function(i){return document.getElementById(i)};$('date').min=new Date().toISOString().slice(0,10);
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function hm(m){if(m==null||isNaN(m))return '';var h=Math.floor(m/60),n=m%60;return h+'h '+(n<10?'0':'')+n+'m'}
function chips(a){return (a||[]).map(function(x){return '<span class="chip">'+esc(x.cls)+': '+(x.seats>1?x.seats+' seats':'available')+(x.quota?' ('+esc(x.quota)+')':'')+'</span>'}).join('')}
var tm;['from','to'].forEach(function(id){$(id).addEventListener('input',function(e){clearTimeout(tm);var v=e.target.value;if(v.length<3)return;
 tm=setTimeout(function(){fetch('/api/stations?q='+encodeURIComponent(v)).then(function(r){return r.json()}).then(function(r){
  $('st').innerHTML=(r||[]).map(function(s){return '<option value="'+esc(s.stationCode||s.code)+'">'+esc(s.stationName||s.name)+'</option>'}).join('')}).catch(function(){})},350)})});
function startSearch(q){return fetch('/api/search?'+q).then(function(r){return r.json()}).then(function(s){
 if(!s.id)return s;
 return new Promise(function(ok){(function poll(){fetch('/api/job?id='+s.id).then(function(r){return r.json()}).then(function(j){if(j.done)ok(j);else setTimeout(poll,3000)}).catch(function(){setTimeout(poll,4000)})})()})})}
$('tst').addEventListener('click',function(){var d=$('date').value;if(!d){$('out').innerHTML='<div class="msg">Choose the date first.</div>';return}var p=d.split('-');
 $('out').innerHTML='<div class="msg">Testing...</div>';
 var q=new URLSearchParams({from:$('from').value.trim(),to:$('to').value.trim(),iso:d,dmy:p[2]+'-'+p[1]+'-'+p[0]});
 fetch('/api/selftest?'+q).then(function(r){return r.json()}).then(function(r){
  $('out').innerHTML=r.steps.map(function(s){return '<div class="msg"><b>'+(s.ok?'OK: ':'FAILED: ')+esc(s.name)+'</b><br><small style="word-break:break-all">'+esc(s.info)+'</small></div>'}).join('')+'<p><small>Requests used: '+r.calls+'</small></p>'
 }).catch(function(){$('out').innerHTML='<div class="msg">Could not reach the server.</div>'})});
var LAB={'direct':'Direct ticket','seat-change':'Same train, split tickets','train-change':'Change trains'};
function leg(l){return '<div class="leg"><b>'+esc(l.train)+' '+esc(l.name)+'</b><br>Ticket: '+esc(l.from)+' to '+esc(l.to)+'<br><small>'+esc(l.dep)+(l.arr?' to '+esc(l.arr):'')+(l.date?' (leaves '+esc(l.date)+')':'')+'</small><div>'+chips(l.avail)+'</div></div>'}
$('f').addEventListener('submit',function(e){e.preventDefault();
 var cls=[].map.call(document.querySelectorAll('#cl input:checked'),function(x){return x.value}).join(',');
 if(!cls){$('out').innerHTML='<div class="msg">Tick at least one class.</div>';return}
 var d=$('date').value.split('-');
 $('out').innerHTML='<div class="msg">Searching all splits, trains and classes. The free plan allows 10 live seat checks per minute, so please wait 1 to 3 minutes.</div>';
 var q=new URLSearchParams({from:$('from').value.trim(),to:$('to').value.trim(),iso:$('date').value,dmy:d[2]+'-'+d[1]+'-'+d[0],classes:cls,minLay:$('minLay').value,maxLay:$('maxLay').value,hubs:$('hubs').value,cuts:$('cuts').checked?'1':'0',changes:$('chg').checked?'1':'0'});
 startSearch(q).then(function(r){
  if(!r.plans){$('out').innerHTML='<div class="msg">'+esc(r.error||'Something went wrong.')+'</div>';return}
  var h=r.plans.length?r.plans.map(function(p){
   var sub=(p.totalMins?'Total '+hm(p.totalMins):'')+(p.type==='train-change'&&p.layover!=null?' | wait '+hm(p.layover)+' at '+esc(p.hub):'')+(p.legs.length>1&&p.type==='seat-change'?' | '+p.legs.length+' tickets':'');
   var body=p.legs.map(function(l,n){return leg(l)+(p.type==='train-change'&&n===0?'<div class="wait">Change at '+esc(p.hub)+(p.layover!=null?': wait '+hm(p.layover):': check the timings yourself')+'</div>':'')}).join('');
   return '<div class="ticket"><h3>'+LAB[p.type]+'</h3><div class="sub">'+sub+'</div>'+body+
   (p.type==='seat-change'?'<div class="msg">Book each ticket separately; you may need to shift seats at the change station.</div>':'')+'</div>'}).join(''):(r.note?'':'<div class="msg">No route with free seats found. Try another date, wider waiting time or more classes.</div>');
  if(r.note)h+='<div class="msg">'+esc(r.note)+'</div>';$('out').innerHTML=h+'<p><small>'+r.calls+' lookups used, '+(r.live||0)+' of them live seat checks.</small></p>'
 }).catch(function(){$('out').innerHTML='<div class="msg">Could not reach the server.</div>'})});
</script></body></html>`;

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const q = Object.fromEntries(u.searchParams);
  try {
    if (u.pathname === '/api/search') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
      const h = (hits.get(ip) || []).filter(t => Date.now() - t < 36e5);
      if (h.length >= 10) return send(res, { error: 'Too many searches from your network. Try again in an hour.' }, 429);
      h.push(Date.now());
      hits.set(ip, h);
      const p = {
        from: (q.from || '').toUpperCase(), to: (q.to || '').toUpperCase(), iso: q.iso || '', dmy: q.dmy || '',
        classes: list(q.classes, '').filter(x => ALL_CLASSES.includes(x)),
        minLay: Math.min(Math.max(+q.minLay || 45, 0), 600),
        maxLay: Math.min(Math.max(+q.maxLay || 360, 60), 1440),
        cuts: q.cuts !== '0', changes: q.changes !== '0',
        hubs: list(q.hubs, '').filter(x => /^[A-Z]{1,5}$/.test(x)).slice(0, 8)
      };
      if (!p.classes.length) p.classes = DEFAULT_CLASSES;
      if (p.maxLay < p.minLay) p.maxLay = p.minLay;
      if (!/^[A-Z]{1,5}$/.test(p.from) || !/^[A-Z]{1,5}$/.test(p.to) || !/^\d{4}-\d{2}-\d{2}$/.test(p.iso) || !/^\d{2}-\d{2}-\d{4}$/.test(p.dmy)) {
        return send(res, { error: 'Enter valid station codes and a date.' }, 400);
      }
      const id = Math.random().toString(36).slice(2);
      jobs.set(id, { done: false });
      console.log('search start', p.from, p.to, p.iso, p.classes.join('/'));
      search(p)
        .then(x => { jobs.set(id, { done: true, ...x }); console.log('search done', x.plans.length + ' plans', x.calls + ' calls', x.note || ''); })
        .catch(e => { console.error('search failed', e); jobs.set(id, { done: true, error: String(e.message || e) }); });
      setTimeout(() => jobs.delete(id), 6e5);
      return send(res, { id });
    }
    if (u.pathname === '/api/selftest') {
      while (selfHits.length && Date.now() - selfHits[0] > 36e5) selfHits.shift();
      const f = (q.from || '').toUpperCase(), t = (q.to || '').toUpperCase();
      const bad = selfHits.length >= 20 ? 'Too many tests this hour. Try later.' : (!/^[A-Z]{1,5}$/.test(f) || !/^[A-Z]{1,5}$/.test(t) || !/^\d{4}-\d{2}-\d{2}$/.test(q.iso || '') || !/^\d{2}-\d{2}-\d{4}$/.test(q.dmy || '')) ? 'Enter station codes and a date first.' : '';
      if (bad) return send(res, { steps: [{ name: 'Input', ok: false, info: bad }], calls: 0 });
      selfHits.push(Date.now());
      blocked = 0;
      const c = { n: 0, live: 0, maxLive: 3, max: 8 }, steps = [];
      const step = async (name, fn) => { try { steps.push({ name, ok: true, info: await fn() }); } catch (e) { steps.push({ name, ok: false, info: String(e.message || e) }); throw e; } };
      let first, ff = f, tt = t;
      const lookup = (a, b) => `/api/v1/trains/search?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}&date=${encodeURIComponent(q.iso)}`;
      const read = x => 'number ' + tno(x) + ', name ' + tname(x) + ', leaves ' + dep(x) + ', arrives ' + arrv(x);
      try {
        await step('1. Key is set on the server', async () => { if (!KEY) throw new Error('IRCTC_API_KEY is missing in Render Environment.'); return 'yes'; });
        await step('2. Direct trains ' + f + ' to ' + t, async () => {
          const l = await between(c, f, t, q.iso);
          if (l.length) { first = l[0]; return l.length + ' direct trains. First read as: ' + read(first); }
          return '0 direct trains. This can be normal, the app then looks for train changes. Answer was: ' + JSON.stringify(await api(c, lookup(f, t))).slice(0, 200);
        });
        if (!first) await step('3. Control search NDLS to MMCT (always has trains)', async () => {
          const l = await between(c, 'NDLS', 'MMCT', q.iso);
          if (!l.length) throw new Error('0 trains, so irctc.dev gives nothing for this date. Answer: ' + JSON.stringify(await api(c, lookup('NDLS', 'MMCT'))).slice(0, 250));
          first = l[0]; ff = 'NDLS'; tt = 'MMCT';
          return l.length + ' trains. First read as: ' + read(first) + '. Raw: ' + JSON.stringify(first).slice(0, 250);
        });
        await step('4. Route of train ' + tno(first), async () => {
          const st = await routeStops(c, tno(first));
          if (!st.length) throw new Error('0 stops could be read');
          return st.length + ' stops: ' + st.slice(0, 12).map(x => x.code).join(', ');
        });
        await step('5. Seats for SL, ' + ff + ' to ' + tt, async () => {
          const raw = await api(c, `/api/v1/trains/${encodeURIComponent(tno(first))}/availability?from=${encodeURIComponent(ff)}&to=${encodeURIComponent(tt)}&date=${encodeURIComponent(q.dmy)}&class=SL&quota=GN`);
          const rd = await avSingleQuota(c, tno(first), ff, tt, { iso: q.iso, dmy: q.dmy, cls: 'SL' }, 'GN');
          return 'Raw: ' + JSON.stringify(raw).slice(0, 400) + ' | App read it as: ' + JSON.stringify(rd);
        });
      } catch (e) { /* the failed step is already listed */ }
      return send(res, { steps, calls: c.n });
    }
    if (u.pathname === '/api/job') return send(res, jobs.get(q.id) || { done: true, error: 'Search was lost. Please search again.' });
    if (u.pathname === '/api/stations') {
      return send(res, arr(await api({ n: 0, max: 5 }, '/api/v1/trains/stations?q=' + encodeURIComponent(q.q || ''))));
    }
    if (u.pathname === '/api/raw' && process.env.DEBUG === '1' && String(q.path).startsWith('/api/v1/')) {
      return send(res, await api({ n: 0, max: 5 }, q.path));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  } catch (e) {
    send(res, { error: String(e.message || e) }, 500);
  }
}).listen(+process.env.PORT || 3000, '0.0.0.0', () => console.log('Running on port ' + (process.env.PORT || 3000)));
