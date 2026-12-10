const http = require("http");
const KEY = process.env.IRCTC_API_KEY || "";
const BASE = "https://api.irctc.dev";

async function call(path) {
  const r = await fetch(BASE + path, {
    headers: { "x-api-key": KEY, "Authorization": "Bearer " + KEY, "Accept": "application/json" }
  });
  return { status: r.status, body: await r.text() };
}

const form = `<!DOCTYPE html><meta name=viewport content="width=device-width,initial-scale=1">
<body style="font:16px system-ui;padding:16px;max-width:480px">
<h3>IRCTC availability test</h3>
<form action="/test">
Train no<br><input name=train placeholder="12557" style="width:100%;padding:8px"><br><br>
From code<br><input name=from placeholder="NKE" style="width:100%;padding:8px"><br><br>
To code<br><input name=to placeholder="ANVT" style="width:100%;padding:8px"><br><br>
Date (DD-MM-YYYY, within next 14 days)<br><input name=date style="width:100%;padding:8px"><br><br>
Class<br><input name=class value="3A" style="width:100%;padding:8px"><br><br>
Quota<br><input name=quota value="GN" style="width:100%;padding:8px"><br><br>
<button style="padding:12px 20px">Check</button>
</form>
<p><a href="/raw?path=/health">Test key and server</a></p></body>`;

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const q = u.searchParams;
  try {
    let path = null;
    if (u.pathname === "/test") {
      path = "/api/v1/trains/" + encodeURIComponent(q.get("train") || "") + "/availability?" +
        new URLSearchParams({
          from: q.get("from") || "", to: q.get("to") || "", date: q.get("date") || "",
          class: q.get("class") || "3A", quota: q.get("quota") || "GN"
        });
    } else if (u.pathname === "/raw") {
      path = q.get("path") || "/health";
      if (path[0] !== "/") path = "/" + path;
    }
    if (path) {
      const r = await call(path);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("URL: " + BASE + path + "\nKey set: " + (KEY ? "yes" : "NO") +
        "\nHTTP status: " + r.status + "\n\n" + r.body.slice(0, 6000));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(form);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Error: " + e.message);
  }
}).listen(process.env.PORT || 3000);
