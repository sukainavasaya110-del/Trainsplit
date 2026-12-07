const express = require("express");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const API_BASE = "https://api.irctc.dev/api/v1";
const API_KEY = (process.env.IRCTC_API_KEY || process.env.API_KEY || "").trim();

const cache = new Map();

// Converts "2026-09-12" or "12/09/2026" or "12-09-2026" into both formats irctc.dev needs:
// ymd ("YYYY-MM-DD") for /trains/search
// dmy ("DD-MM-YYYY") for /trains/:trainNo/availability
function normalizeDate(input) {
  const clean = String(input || "").trim();
  const iso = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    const [, y, m, d] = iso;
    const mm = m.padStart(2, "0");
    const dd = d.padStart(2, "0");
    return { ymd: `${y}-${mm}-${dd}`, dmy: `${dd}-${mm}-${y}` };
  }
  const dmy = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    const dd = d.padStart(2, "0");
    const mm = m.padStart(2, "0");
    return { ymd: `${y}-${mm}-${dd}`, dmy: `${dd}-${mm}-${y}` };
  }
  return null;
}

function toMinutes(timeStr) {
  if (!timeStr) return null;
  const m = String(timeStr).match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function getTransferMinutes(arrTime, depTime) {
  const arr = toMinutes(arrTime);
  const dep = toMinutes(depTime);
  if (arr === null || dep === null) return 90;
  let diff = dep - arr;
  if (diff < 0) diff += 24 * 60;
  return diff;
}

async function irctcGet(path, params = {}, budget = null) {
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  const cacheKey = url.toString();
  if (cache.has(cacheKey)) {
    return { ok: true, cached: true, data: cache.get(cacheKey) };
  }

  if (budget && budget.used >= budget.max) {
    return { ok: false, budgetExceeded: true, error: "Lookup limit reached for this search." };
  }
  if (budget) budget.used += 1;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      "x-api-key": API_KEY,
      Accept: "application/json"
    }
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }

  if (res.status === 429 || /rate limit|quota|limit reached|exceeded/i.test(text)) {
    return {
      ok: false,
      rateLimited: true,
      status: res.status,
      error: "API limit reached. Try again later."
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      authError: true,
      status: res.status,
      error: "Invalid or missing IRCTC_API_KEY in Render Environment."
    };
  }

  if (!res.ok || json?.success === false) {
    return {
      ok: false,
      status: res.status,
      error: json?.error || json?.message || `API error (${res.status})`
    };
  }

  cache.set(cacheKey, json);
  return { ok: true, cached: false, data: json };
}

function extractArray(payload, keys) {
  if (Array.isArray(payload)) return payload;
  for (const k of keys) {
    if (Array.isArray(payload?.[k])) return payload[k];
    if (Array.isArray(payload?.data?.[k])) return payload.data[k];
  }
  return [];
}

function hasFreeSeat(statusText) {
  const s = String(statusText || "").toUpperCase();
  if (!s) return false;
  if (/REGRET|NOT AVAILABLE|CANCELLED|^WL\s*\d*/.test(s)) return false;
  return /AVAILABLE|AVL|CURR_AVBL|CNF|^RAC\s*\d+/.test(s);
}

// Checks live seat availability for one train segment across GN, RLGN, and PQWL
async function checkAvailability(trainNo, from, to, dmyDate, travelClass, budget) {
  const quotas = ["GN", "RLGN", "PQWL"];
  for (const quota of quotas) {
    const res = await irctcGet(
      `/trains/${encodeURIComponent(trainNo)}/availability`,
      { from, to, date: dmyDate, class: travelClass, quota },
      budget
    );
    if (!res.ok) {
      if (res.rateLimited || res.authError || res.budgetExceeded) {
        return { ok: false, stop: true, error: res.error };
      }
      continue;
    }

    const list = extractArray(res.data, ["availability", "data", "calendar"]);
    const dayObj = list.find((item) => String(item?.date || "").includes(dmyDate)) || list[0];
    const status = String(dayObj?.status || dayObj?.availability || res.data?.status || "").trim();

    if (hasFreeSeat(status)) {
      return { ok: true, available: true, quota, status };
    }
  }
  return { ok: true, available: false };
}

// Gets full station stops for a train via GET /api/v1/trains/:trainNo
async function getTrainHalts(trainNo, budget) {
  const res = await irctcGet(`/trains/${encodeURIComponent(trainNo)}`, {}, budget);
  if (!res.ok) return [];
  const raw = extractArray(res.data, ["route", "schedule", "stations", "halts", "data"]);
  return raw
    .map((s) => ({
      code: String(s.stationCode || s.station_code || s.code || s.station || "").toUpperCase(),
      name: s.stationName || s.station_name || s.name || "",
      arr: s.arrivalTime || s.arrival_time || s.arr || "",
      dep: s.departureTime || s.departure_time || s.dep || ""
    }))
    .filter((s) => s.code);
}

app.post("/api/find-routes", async (req, res) => {
  if (!API_KEY) {
    return res.status(500).json({
      error: "IRCTC_API_KEY is missing. Add it in Render -> Environment.",
      lookupsUsed: 0
    });
  }

  const origin = String(req.body?.from || "").trim().toUpperCase();
  const destination = String(req.body?.to || "").trim().toUpperCase();
  const travelClass = String(req.body?.classCode || "SL").trim().toUpperCase();
  const dates = normalizeDate(req.body?.date);

  if (!origin || !destination || !dates) {
    return res.status(400).json({
      error: "Please enter valid From, To, and Journey Date.",
      lookupsUsed: 0
    });
  }

  const budget = { used: 0, max: 20 };
  const direct = [];
  const splits = [];
  const connecting = [];
  let warningMessage = "";

  // 1. Find all trains running between origin and destination (YYYY-MM-DD)
  const searchRes = await irctcGet(
    "/trains/search",
    { from: origin, to: destination, date: dates.ymd },
    budget
  );

  if (!searchRes.ok) {
    return res.status(searchRes.rateLimited ? 429 : 502).json({
      error: searchRes.error,
      lookupsUsed: budget.used
    });
  }

  const trains = extractArray(searchRes.data, ["trains", "data"]).map((t) => ({
    trainNo: String(t.trainNumber || t.train_number || t.number || "").trim(),
    trainName: String(t.trainName || t.train_name || t.name || "").trim(),
    dep: t.departureTime || t.departure_time || t.fromTime || "",
    arr: t.arrivalTime || t.arrival_time || t.toTime || ""
  }));

  const hubSet = new Set();

  // 2. Check Direct availability + Same-Train Split (Cut) tickets
  for (const train of trains) {
    if (!train.trainNo || budget.used >= budget.max) break;

    const directAvail = await checkAvailability(
      train.trainNo,
      origin,
      destination,
      dates.dmy,
      travelClass,
      budget
    );
    if (directAvail.stop) {
      warningMessage = directAvail.error;
      break;
    }

    if (directAvail.available) {
      direct.push({
        trainNo: train.trainNo,
        trainName: train.trainName,
        from: origin,
        to: destination,
        dep: train.dep,
        arr: train.arr,
        status: directAvail.status,
        quota: directAvail.quota
      });
    }

    const halts = await getTrainHalts(train.trainNo, budget);
    const startIdx = halts.findIndex((h) => h.code === origin);
    const endIdx = halts.findIndex((h) => h.code === destination);

    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx + 1) {
      const midHalts = halts.slice(startIdx + 1, endIdx);
      const step = Math.max(1, Math.floor(midHalts.length / 4));

      for (let i = 0; i < midHalts.length; i += step) {
        const mid = midHalts[i];
        hubSet.add(mid.code);

        if (budget.used >= budget.max) break;
        const leg1 = await checkAvailability(
          train.trainNo,
          origin,
          mid.code,
          dates.dmy,
          travelClass,
          budget
        );
        if (leg1.stop) {
          warningMessage = leg1.error;
          break;
        }
        if (!leg1.available) continue;

        if (budget.used >= budget.max) break;
        const leg2 = await checkAvailability(
          train.trainNo,
          mid.code,
          destination,
          dates.dmy,
          travelClass,
          budget
        );
        if (leg2.stop) {
          warningMessage = leg2.error;
          break;
        }
        if (!leg2.available) continue;

        splits.push({
          trainNo: train.trainNo,
          trainName: train.trainName,
          splitAt: mid.code,
          leg1: { from: origin, to: mid.code, dep: train.dep, arr: mid.arr, status: leg1.status, quota: leg1.quota },
          leg2: { from: mid.code, to: destination, dep: mid.dep, arr: train.arr, status: leg2.status, quota: leg2.quota }
        });
      }
    }
  }

  // 3. Check Two-Train Connecting combinations via intermediate junctions
  for (const hub of Array.from(hubSet).slice(0, 3)) {
    if (budget.used >= budget.max) break;

    const s1 = await irctcGet("/trains/search", { from: origin, to: hub, date: dates.ymd }, budget);
    const s2 = await irctcGet("/trains/search", { from: hub, to: destination, date: dates.ymd }, budget);
    if (!s1.ok || !s2.ok) continue;

    const list1 = extractArray(s1.data, ["trains", "data"]).slice(0, 3);
    const list2 = extractArray(s2.data, ["trains", "data"]).slice(0, 3);

    for (const t1 of list1) {
      const no1 = String(t1.trainNumber || t1.train_number || t1.number || "").trim();
      const dep1 = t1.departureTime || t1.departure_time || "";
      const arr1 = t1.arrivalTime || t1.arrival_time || "";

      for (const t2 of list2) {
        const no2 = String(t2.trainNumber || t2.train_number || t2.number || "").trim();
        if (!no1 || !no2 || no1 === no2) continue;

        const dep2 = t2.departureTime || t2.departure_time || "";
        const arr2 = t2.arrivalTime || t2.arrival_time || "";
        const gap = getTransferMinutes(arr1, dep2);
        if (gap < 45 || gap > 600) continue;
        if (budget.used >= budget.max) break;

        const a1 = await checkAvailability(no1, origin, hub, dates.dmy, travelClass, budget);
        if (a1.stop || !a1.available) continue;

        const a2 = await checkAvailability(no2, hub, destination, dates.dmy, travelClass, budget);
        if (a2.stop || !a2.available) continue;

        connecting.push({
          hub,
          transferMins: gap,
          leg1: { trainNo: no1, from: origin, to: hub, dep: dep1, arr: arr1, status: a1.status, quota: a1.quota },
          leg2: { trainNo: no2, from: hub, to: destination, dep: dep2, arr: arr2, status: a2.status, quota: a2.quota }
        });
      }
    }
  }

  return res.json({
    lookupsUsed: budget.used,
    warning: warningMessage,
    direct,
    splits,
    connecting
  });
});

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Train Split</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; background: #f3f5f9; color: #111; }
    header { background: #142864; color: #fff; padding: 20px; }
    .card { background: #fff; margin: 16px; padding: 16px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,.06); }
    label { display: block; font-size: 13px; margin: 10px 0 4px; color: #333; }
    input, select, button { width: 100%; padding: 12px; font-size: 16px; border-radius: 8px; border: 1px solid #ccc; box-sizing: border-box; }
    button { background: #142864; color: #fff; font-weight: 600; border: none; margin-top: 16px; cursor: pointer; }
    .warn { background: #fff6d6; border: 1px solid #e6c86e; padding: 12px; border-radius: 8px; margin: 12px 16px; }
    .item { border-left: 4px solid #142864; padding-left: 10px; margin: 12px 0; }
  </style>
</head>
<body>
  <header>
    <h1 style="margin:0 0 6px">Train Split</h1>
    <p style="margin:0;opacity:.9">Find direct tickets, same-train split tickets, or connecting trains using live availability.</p>
  </header>
  <div class="card">
    <label>From (station code)</label>
    <input id="from" value="RJT" />
    <label>To (station code)</label>
    <input id="to" value="MMCT" />
    <label>Journey date</label>
    <input id="date" type="date" value="2026-09-12" />
    <label>Class</label>
    <select id="cls">
      <option value="SL">SL</option>
      <option value="3A">3A</option>
      <option value="3E">3E</option>
      <option value="2A">2A</option>
      <option value="1A">1A</option>
      <option value="CC">CC</option>
    </select>
    <button onclick="runSearch()">Find routes</button>
  </div>
  <div id="out"></div>
  <script>
    async function runSearch() {
      const out = document.getElementById("out");
      out.innerHTML = '<div class="warn">Searching direct, split, and connecting routes...</div>';
      const res = await fetch("/api/find-routes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: document.getElementById("from").value,
          to: document.getElementById("to").value,
          date: document.getElementById("date").value,
          classCode: document.getElementById("cls").value
        })
      });
      const data = await res.json();
      if (!res.ok) {
        out.innerHTML = '<div class="warn">' + (data.error || "Request failed") + '</div><p style="margin:16px">' + (data.lookupsUsed || 0) + ' live lookups used.</p>';
        return;
      }
      let html = "";
      if (data.warning) {
        html += '<div class="warn">' + data.warning + '</div>';
      }
      const total = data.direct.length + data.splits.length + data.connecting.length;
      if (!total) {
        html += '<div class="warn">No route with free seats found. Try another date or class.</div>';
      }
      if (data.direct.length) {
        html += '<div class="card"><h3>Direct Trains</h3>' + data.direct.map(d =>
          '<div class="item"><b>' + d.trainNo + ' ' + d.trainName + '</b><br>' + d.from + ' (' + d.dep + ') &rarr; ' + d.to + ' (' + d.arr + ')<br>' + d.status + ' [' + d.quota + ']</div>'
        ).join("") + '</div>';
      }
      if (data.splits.length) {
        html += '<div class="card"><h3>Same-Train Split (Cut) Tickets</h3>' + data.splits.map(s =>
          '<div class="item"><b>' + s.trainNo + ' ' + s.trainName + '</b> (Split at ' + s.splitAt + ')<br>Leg 1: ' + s.leg1.from + ' &rarr; ' + s.leg1.to + ' (' + s.leg1.status + ', ' + s.leg1.quota + ')<br>Leg 2: ' + s.leg2.from + ' &rarr; ' + s.leg2.to + ' (' + s.leg2.status + ', ' + s.leg2.quota + ')</div>'
        ).join("") + '</div>';
      }
      if (data.connecting.length) {
        html += '<div class="card"><h3>Connecting Trains</h3>' + data.connecting.map(c =>
          '<div class="item"><b>Via ' + c.hub + '</b> (' + c.transferMins + ' min transfer)<br>Train 1 (' + c.leg1.trainNo + '): ' + c.leg1.from + ' &rarr; ' + c.leg1.to + ' (' + c.leg1.status + ')<br>Train 2 (' + c.leg2.trainNo + '): ' + c.leg2.from + ' &rarr; ' + c.leg2.to + ' (' + c.leg2.status + ')</div>'
        ).join("") + '</div>';
      }
      html += '<p style="margin:16px">' + data.lookupsUsed + ' live lookups used.</p>';
      out.innerHTML = html;
    }
  </script>
</body>
</html>`);
});

app.listen(PORT, () => console.log("Train Split running on port " + PORT));
