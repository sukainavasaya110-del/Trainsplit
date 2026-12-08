import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT) || 3000;
const API_BASE = "https://api.irctc.dev/api/v1";
const API_KEY = (
  process.env.IRCTC_API_KEY ||
  process.env.API_KEY ||
  process.env.KEY ||
  ""
).trim();

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  if (cache.size > 2000) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

function parseJourneyDate(input) {
  const clean = String(input || "").trim();
  const iso = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    const [, y, m, d] = iso;
    return {
      ymd: `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`,
      dmy: `${d.padStart(2, "0")}-${m.padStart(2, "0")}-${y}`
    };
  }
  const dmy = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return {
      ymd: `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`,
      dmy: `${d.padStart(2, "0")}-${m.padStart(2, "0")}-${y}`
    };
  }
  return null;
}

function parseMinutes(timeStr) {
  if (!timeStr) return null;
  const m = String(timeStr).match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function getTransferMinutes(arrTime, depTime) {
  const arr = parseMinutes(arrTime);
  const dep = parseMinutes(depTime);
  if (arr === null || dep === null) return 90;
  let diff = dep - arr;
  if (diff < 0) diff += 24 * 60;
  return diff;
}

function extractArray(payload, keys) {
  if (Array.isArray(payload)) return payload;
  for (const k of keys) {
    if (Array.isArray(payload?.[k])) return payload[k];
    if (Array.isArray(payload?.data?.[k])) return payload.data[k];
  }
  return [];
}

function classifySeat(statusText) {
  const s = String(statusText || "").trim();
  const u = s.toUpperCase();
  if (!s) return { label: "Status not returned", isFree: false };
  if (/REGRET|NOT AVAILABLE|CANCELLED|^WL\s*\d*/.test(u)) {
    return { label: s, isFree: false };
  }
  if (/AVAILABLE|AVL|CURR_AVBL|CNF|^RAC\s*\d+/.test(u)) {
    return { label: s, isFree: true };
  }
  return { label: s, isFree: false };
}

async function irctcGet(path, params = {}, budget = null) {
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  const cacheKey = url.toString();
  const hit = getCached(cacheKey);
  if (hit) return { ok: true, cached: true, data: hit };

  if (budget && budget.used >= budget.max) {
    return { ok: false, stop: true, error: "Search credit cap reached for this click." };
  }
  if (budget) budget.used += 1;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  let res;
  let text = "";
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        "x-api-key": API_KEY,
        Accept: "application/json"
      },
      signal: controller.signal
    });
    text = await res.text();
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      stop: false,
      error: err?.name === "AbortError" ? "IRCTC API timed out." : "Network error reaching IRCTC API."
    };
  }
  clearTimeout(timer);

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }

  if (res.status === 429 || /rate limit|quota|limit reached|exceeded/i.test(text)) {
    return {
      ok: false,
      stop: true,
      status: 429,
      error: "API credit limit reached. Use Offline Bulk Paste below or try again later."
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      stop: true,
      status: res.status,
      error: "Invalid or missing IRCTC_API_KEY in Render Environment."
    };
  }

  if (!res.ok || json?.success === false) {
    return {
      ok: false,
      stop: false,
      status: res.status,
      error: json?.error || json?.message || `API error (${res.status})`
    };
  }

  setCached(cacheKey, json);
  return { ok: true, cached: false, data: json };
}

// Checks GN first to save free API credits; shows whatever status comes back
async function checkSegment(trainNo, from, to, dmyDate, travelClass, budget) {
  const res = await irctcGet(
    `/trains/${encodeURIComponent(trainNo)}/availability`,
    { from, to, date: dmyDate, class: travelClass, quota: "GN" },
    budget
  );
  if (!res.ok) {
    return { ok: false, stop: Boolean(res.stop), error: res.error, status: res.error };
  }

  const list = extractArray(res.data, ["availability", "data", "calendar"]);
  const dayObj =
    list.find((item) => String(item?.date || "").includes(dmyDate)) || list[0];
  const rawStatus =
    dayObj?.status || dayObj?.availability || res.data?.status || res.data?.message || "";
  const parsed = classifySeat(rawStatus);

  return {
    ok: true,
    isFree: parsed.isFree,
    quota: "GN",
    status: parsed.label
  };
}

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

function analyzeBulkPaste(rawText, origin, destination) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const legs = [];
  for (const line of lines) {
    const parts = line.split("|").map((p) => p.trim());
    if (parts.length < 6) continue;
    const [trainNo, from, to, dep, arr, status, quota = "GN"] = parts;
    const seat = classifySeat(status);
    legs.push({
      trainNo,
      trainName: `Train ${trainNo}`,
      from: from.toUpperCase(),
      to: to.toUpperCase(),
      dep,
      arr,
      status: seat.label,
      isFree: seat.isFree,
      quota: quota.toUpperCase()
    });
  }

  const direct = legs.filter((l) => l.from === origin && l.to === destination);
  const firstLegs = legs.filter((l) => l.from === origin && l.to !== destination);
  const secondLegs = legs.filter((l) => l.from !== origin && l.to === destination);

  const splits = [];
  const connecting = [];

  for (const l1 of firstLegs) {
    for (const l2 of secondLegs) {
      if (l1.to !== l2.from) continue;
      if (l1.trainNo === l2.trainNo) {
        splits.push({
          trainNo: l1.trainNo,
          trainName: l1.trainName,
          splitAt: l1.to,
          leg1: l1,
          leg2: l2
        });
      } else {
        const gap = getTransferMinutes(l1.arr, l2.dep);
        if (gap >= 30 && gap <= 720) {
          connecting.push({
            hub: l1.to,
            transferMins: gap,
            leg1: l1,
            leg2: l2
          });
        }
      }
    }
  }

  return { direct, splits, connecting };
}

async function handleFindRoutes(body) {
  const origin = String(body?.from || "").trim().toUpperCase();
  const destination = String(body?.to || "").trim().toUpperCase();
  const travelClass = String(body?.classCode || "SL").trim().toUpperCase();
  const bulkText = String(body?.bulkText || "").trim();

  if (!origin || !destination) {
    return { status: 400, payload: { error: "Enter valid From and To station codes.", lookupsUsed: 0 } };
  }

  if (bulkText) {
    const parsed = analyzeBulkPaste(bulkText, origin, destination);
    return { status: 200, payload: { lookupsUsed: 0, warning: "", ...parsed } };
  }

  if (!API_KEY) {
    return {
      status: 500,
      payload: { error: "IRCTC_API_KEY is missing in Render Environment.", lookupsUsed: 0 }
    };
  }

  const dates = parseJourneyDate(body?.date);
  if (!dates) {
    return { status: 400, payload: { error: "Enter a valid Journey Date.", lookupsUsed: 0 } };
  }

  // Tight credit cap per click so free credits last longer
  const budget = { used: 0, max: 12 };
  const direct = [];
  const splits = [];
  const connecting = [];
  let warning = "";

  const searchRes = await irctcGet(
    "/trains/search",
    { from: origin, to: destination, date: dates.ymd },
    budget
  );

  if (!searchRes.ok) {
    return {
      status: searchRes.status === 429 ? 429 : 502,
      payload: { error: searchRes.error, lookupsUsed: budget.used }
    };
  }

  const trains = extractArray(searchRes.data, ["trains", "data"]).map((t) => ({
    trainNo: String(t.trainNumber || t.train_number || t.number || "").trim(),
    trainName: String(t.trainName || t.train_name || t.name || "").trim(),
    dep: t.departureTime || t.departure_time || t.fromTime || "",
    arr: t.arrivalTime || t.arrival_time || t.toTime || ""
  }));

  // DEBUG: if no trains were found, show the raw API reply on the page
  if (!trains.length) {
    return {
      status: 200,
      payload: {
        lookupsUsed: budget.used,
        warning: "RAW API REPLY: " + JSON.stringify(searchRes.data).slice(0, 600),
        direct: [],
        splits: [],
        connecting: []
      }
    };
  }

  const hubCandidates = new Set();

  for (const train of trains) {
    if (!train.trainNo || budget.used >= budget.max || warning) break;

    const directCheck = await checkSegment(
      train.trainNo,
      origin,
      destination,
      dates.dmy,
      travelClass,
      budget
    );
    if (directCheck.stop) {
      warning = directCheck.error;
      break;
    }

    // Show whatever direct train & status the API returns
    direct.push({
      trainNo: train.trainNo,
      trainName: train.trainName,
      from: origin,
      to: destination,
      dep: train.dep,
      arr: train.arr,
      status: directCheck.status,
      isFree: directCheck.isFree,
      quota: directCheck.quota || "GN"
    });

    const halts = await getTrainHalts(train.trainNo, budget);
    const startIdx = halts.findIndex((h) => h.code === origin);
    const endIdx = halts.findIndex((h) => h.code === destination);

    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx + 1) {
      const midHalts = halts.slice(startIdx + 1, endIdx);
      const mid = midHalts[Math.floor(midHalts.length / 2)];
      if (mid) {
        hubCandidates.add(mid.code);

        if (budget.used < budget.max && !warning) {
          const leg1 = await checkSegment(
            train.trainNo,
            origin,
            mid.code,
            dates.dmy,
            travelClass,
            budget
          );
          if (leg1.stop) {
            warning = leg1.error;
          } else if (budget.used < budget.max) {
            const leg2 = await checkSegment(
              train.trainNo,
              mid.code,
              destination,
              dates.dmy,
              travelClass,
              budget
            );
            if (leg2.stop) {
              warning = leg2.error;
            } else {
              splits.push({
                trainNo: train.trainNo,
                trainName: train.trainName,
                splitAt: mid.code,
                leg1: {
                  from: origin,
                  to: mid.code,
                  dep: train.dep,
                  arr: mid.arr,
                  status: leg1.status,
                  isFree: leg1.isFree,
                  quota: "GN"
                },
                leg2: {
                  from: mid.code,
                  to: destination,
                  dep: mid.dep,
                  arr: train.arr,
                  status: leg2.status,
                  isFree: leg2.isFree,
                  quota: "GN"
                }
              });
            }
          }
        }
      }
    }
  }

  for (const hub of Array.from(hubCandidates).slice(0, 1)) {
    if (budget.used >= budget.max || warning) break;

    const s1 = await irctcGet("/trains/search", { from: origin, to: hub, date: dates.ymd }, budget);
    const s2 = await irctcGet("/trains/search", { from: hub, to: destination, date: dates.ymd }, budget);
    if (!s1.ok || !s2.ok) continue;

    const list1 = extractArray(s1.data, ["trains", "data"]).slice(0, 2);
    const list2 = extractArray(s2.data, ["trains", "data"]).slice(0, 2);

    for (const t1 of list1) {
      const no1 = String(t1.trainNumber || t1.train_number || t1.number || "").trim();
      const dep1 = t1.departureTime || t1.departure_time || "";
      const arr1 = t1.arrivalTime || t1.arrival_time || "";

      for (const t2 of list2) {
        const no2 = String(t2.trainNumber || t2.train_number || t2.number || "").trim();
        if (!no1 || !no2 || no1 === no2 || budget.used >= budget.max || warning) continue;

        const dep2 = t2.departureTime || t2.departure_time || "";
        const arr2 = t2.arrivalTime || t2.arrival_time || "";
        const gap = getTransferMinutes(arr1, dep2);

        const a1 = await checkSegment(no1, origin, hub, dates.dmy, travelClass, budget);
        if (a1.stop) {
          warning = a1.error;
          break;
        }
        if (budget.used >= budget.max) break;

        const a2 = await checkSegment(no2, hub, destination, dates.dmy, travelClass, budget);
        if (a2.stop) {
          warning = a2.error;
          break;
        }

        connecting.push({
          hub,
          transferMins: gap,
          leg1: { trainNo: no1, from: origin, to: hub, dep: dep1, arr: arr1, status: a1.status, isFree: a1.isFree },
          leg2: { trainNo: no2, from: hub, to: destination, dep: dep2, arr: arr2, status: a2.status, isFree: a2.isFree }
        });
      }
    }
  }

  return {
    status: 200,
    payload: { lookupsUsed: budget.used, warning, direct, splits, connecting }
  };
}

const HTML_PAGE = `<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Train Split</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; background: #f3f5f9; color: #111; }
    header { background: #142864; color: #fff; padding: 20px; }
    .card { background: #fff; margin: 16px; padding: 16px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,.06); }
    label { display: block; font-size: 13px; margin: 10px 0 4px; color: #333; }
    input, select, textarea, button { width: 100%; padding: 12px; font-size: 16px; border-radius: 8px; border: 1px solid #ccc; box-sizing: border-box; }
    button { background: #142864; color: #fff; font-weight: 600; border: none; margin-top: 16px; cursor: pointer; }
    .warn { background: #fff6d6; border: 1px solid #e6c86e; padding: 12px; border-radius: 8px; margin: 12px 16px; word-break: break-word; }
    .item { border-left: 4px solid #142864; padding-left: 10px; margin: 12px 0; }
    details { margin-top: 14px; font-size: 14px; }
  </style>
</head>
<body>
  <header>
    <h1 style="margin:0 0 6px">Train Split</h1>
    <p style="margin:0;opacity:.9">Shows whatever direct, split, and connecting trains are found.</p>
  </header>
  <div class="card">
    <label>From (station code)</label>
    <input id="from" value="RJT" />
    <label>To (station code)</label>
    <input id="to" value="MMCT" />
    <label>Journey date</label>
    <input id="date" type="date" value="2026-12-15" />
    <label>Class</label>
    <select id="cls">
      <option value="SL">SL</option>
      <option value="3A">3A</option>
      <option value="3E">3E</option>
      <option value="2A">2A</option>
      <option value="1A">1A</option>
      <option value="CC">CC</option>
    </select>
    <details>
      <summary>Offline Bulk Paste (0 API credits)</summary>
      <label>Paste segments: TRAIN | FROM | TO | DEP | ARR | STATUS | QUOTA</label>
      <textarea id="bulk" rows="4" placeholder="12958 | RJT | ADI | 22:10 | 02:30 | AVAILABLE-0014 | GN"></textarea>
    </details>
    <button onclick="runSearch()">Find routes</button>
  </div>
  <div id="out"></div>
  <script>
    async function runSearch() {
      const out = document.getElementById("out");
      out.innerHTML = '<div class="warn">Checking whatever trains, splits, and combinations exist...</div>';
      try {
        const res = await fetch("/api/find-routes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            from: document.getElementById("from").value,
            to: document.getElementById("to").value,
            date: document.getElementById("date").value,
            classCode: document.getElementById("cls").value,
            bulkText: document.getElementById("bulk").value
          })
        });
        const data = await res.json();
        if (!res.ok) {
          out.innerHTML = '<div class="warn">' + (data.error || "Request failed") + '</div><p style="margin:16px">' + (data.lookupsUsed || 0) + ' live lookups used.</p>';
          return;
        }
        let html = "";
        if (data.warning) html += '<div class="warn">' + data.warning + '</div>';
        const total = data.direct.length + data.splits.length + data.connecting.length;
        if (!total && !data.warning) html += '<div class="warn">No trains or combinations returned for this search.</div>';
        if (data.direct.length) {
          html += '<div class="card"><h3>Direct Trains Found</h3>' + data.direct.map(d =>
            '<div class="item"><b>' + d.trainNo + ' ' + d.trainName + '</b><br>' + d.from + ' (' + d.dep + ') &rarr; ' + d.to + ' (' + d.arr + ')<br>Status: ' + d.status + ' [' + d.quota + ']</div>'
          ).join("") + '</div>';
        }
        if (data.splits.length) {
          html += '<div class="card"><h3>Same-Train Split (Cut) Found</h3>' + data.splits.map(s =>
            '<div class="item"><b>' + s.trainNo + ' ' + s.trainName + '</b> (Split at ' + s.splitAt + ')<br>Leg 1: ' + s.leg1.from + ' &rarr; ' + s.leg1.to + ' (' + s.leg1.status + ')<br>Leg 2: ' + s.leg2.from + ' &rarr; ' + s.leg2.to + ' (' + s.leg2.status + ')</div>'
          ).join("") + '</div>';
        }
        if (data.connecting.length) {
          html += '<div class="card"><h3>Connecting Trains Found</h3>' + data.connecting.map(c =>
            '<div class="item"><b>Via ' + c.hub + '</b> (' + c.transferMins + ' min gap)<br>Train 1 (' + c.leg1.trainNo + '): ' + c.leg1.from + ' &rarr; ' + c.leg1.to + ' (' + c.leg1.status + ')<br>Train 2 (' + c.leg2.trainNo + '): ' + c.leg2.from + ' &rarr; ' + c.leg2.to + ' (' + c.leg2.status + ')</div>'
          ).join("") + '</div>';
        }
        html += '<p style="margin:16px">' + data.lookupsUsed + ' live lookups used.</p>';
        out.innerHTML = html;
      } catch (e) {
        out.innerHTML = '<div class="warn">Network error while contacting server.</div>';
      }
    }
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(HTML_PAGE);
  }

  if (req.method === "GET" && req.url === "/debug") {
    const tests = [
      "/trains/search?from=RJT&to=MMCT&date=2026-12-15",
      "/trains/between?from=RJT&to=MMCT&date=2026-12-15",
      "/trains?from=RJT&to=MMCT&date=2026-12-15"
    ];
    let out = "Key present: " + (API_KEY ? "YES, starts " + API_KEY.slice(0, 4) : "NO") + "\n\n";
    for (const base of ["https://api.irctc.dev/api/v1", "https://api.irctc.dev"]) {
      for (const t of tests) {
        try {
          const r = await fetch(base + t, { headers: { "x-api-key": API_KEY, Accept: "application/json" } });
          const txt = await r.text();
          out += base + t + "\nSTATUS " + r.status + "\n" + txt.slice(0, 300) + "\n\n";
        } catch (e) {
          out += base + t + "\nERROR " + e.message + "\n\n";
        }
      }
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(out);
  }

  if (req.method === "POST" && req.url === "/api/find-routes") {
    let rawBody = "";
    req.on("data", (chunk) => {
      rawBody += chunk;
      if (rawBody.length > 1e6) req.destroy();
    });
    req.on("end", async () => {
      let body = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Invalid JSON request." }));
      }
      const result = await handleFindRoutes(body);
      res.writeHead(result.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(result.payload));
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, () => {
  console.log(`Train Split running on port ${PORT}`);
});
