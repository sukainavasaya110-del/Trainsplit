// Train Split - live app using irctc.dev. No packages needed. Run: node index.js
import http from 'node:http';
const KEY=process.env.IRCTC_API_KEY, BASE='https://api.irctc.dev', BUDGET=+process.env.CALL_BUDGET||40;
const HUBS=(process.env.HUBS||'ADI,BRC,ST,NDLS,BPL,NGP,KYN,PUNE,JP,RTM,BVI,MMCT').split(',');
const cache=new Map(), hits=new Map();
const arr=d=>Array.isArray(d)?d:(d&&typeof d==='object'&&(d.data||d.trains||d.stations||d.route||d.results))?arr(d.data||d.trains||d.stations||d.route||d.results):[];
const tno=t=>String(t.trainNumber||t.trainNo||t.train_no||t.train_number||t.number||'');
const tname=t=>t.trainName||t.train_name||t.name||'';
const dep=t=>t.departureTime||t.departure||t.dep||t.fromTime||t.from_time||'';
const arrv=t=>t.arrivalTime||t.arrival||t.arr||t.toTime||t.to_time||'';
const scode=s=>String(s.stationCode||s.code||s.station_code||s.stnCode||'').toUpperCase();
async function api(c,path){const h=cache.get(path);if(h&&Date.now()-h.t<6e5)return h.v;
 if(!KEY)throw new Error('The server has no IRCTC_API_KEY yet. Add it in Secrets.');
 if(++c.n>BUDGET)throw new Error('BUDGET');
 const r=await fetch(BASE+path,{headers:{'x-api-key':KEY,accept:'application/json'}});
 if(r.status===401||r.status===403)throw new Error('The API key was rejected. Check IRCTC_API_KEY.');
 if(r.status===429)throw new Error('API limit reached. Try again later.');
 const v=await r.json().catch(()=>({}));cache.set(path,{t:Date.now(),v});return v}
const between=(c,a,b,iso)=>api(c,`/api/v1/trains/search?from=${a}&to=${b}&date=${iso}`).then(arr);
async function route(c,no){const v=await api(c,`/api/v1/trains/${no}`),d=v.data||v;
 return arr(d.route||d.halts||d.stops||d.schedule||d.stations).map(scode).filter(Boolean)}
async function av(c,no,a,b,p){const v=await api(c,`/api/v1/trains/${no}/availability?from=${a}&to=${b}&date=${p.dmy}&class=${p.cls}&quota=GN`);
 const s=JSON.stringify(v.data||v),ch=s.split(/[{}]/),dated=ch.filter(x=>x.includes(p.dmy)||x.includes(p.iso)),
 m=(dated.length?dated:[s]).join(' ').match(/(?:AVAILABLE|AVL)[-\s:]*(\d+)/i);return{ok:!!m,seats:m?+m[1]:0}}
async function seatChange(c,no,st,i,j,p){const tix=[];let k=i;
 while(k<j){let f=-1;for(let e=j;e>k;e--){const a=await av(c,no,st[k],st[e],p);if(a.ok){f=e;tix.push({from:st[k],to:st[e],seats:a.seats});break}}
  if(f<0||tix.length>3)return null;k=f}return tix}
async function search(p){const c={n:0},plans=[],{from,to,iso}=p;let note='';
 try{
  const direct=await between(c,from,to,iso);
  for(const t of direct.slice(0,4)){const no=tno(t),st=await route(c,no),i=st.indexOf(from),j=st.indexOf(to);if(i<0||j<=i)continue;
   const tix=await seatChange(c,no,st,i,j,p);
   if(tix)plans.push({type:tix.length>1?'seat-change':'direct',legs:tix.map(x=>({train:no,name:tname(t),dep:dep(t),arr:arrv(t),...x}))})}
  if(!plans.length)for(const h of HUBS){if(h===from||h===to)continue;
   const t1=await between(c,from,h,iso);if(!t1.length)continue;const t2=await between(c,h,to,iso);if(!t2.length)continue;
   const a=await av(c,tno(t1[0]),from,h,p);if(!a.ok)continue;const b=await av(c,tno(t2[0]),h,to,p);if(!b.ok)continue;
   plans.push({type:'train-change',legs:[{train:tno(t1[0]),name:tname(t1[0]),dep:dep(t1[0]),arr:arrv(t1[0]),from,to:h,seats:a.seats},{train:tno(t2[0]),name:tname(t2[0]),dep:dep(t2[0]),arr:arrv(t2[0]),from:h,to,seats:b.seats}]});if(plans.length>=3)break}
 }catch(e){note=e.message==='BUDGET'?'Stopped early to protect your free credits. Raise CALL_BUDGET to search deeper.':e.message}
 return{plans,calls:c.n,note}}
const send=(r,o,s=200)=>{r.writeHead(s,{'content-type':'application/json'});r.end(JSON.stringify(o))};
const PAGE=`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Train Split</title>
<style>:root{--ink:#14181f;--blue:#1b2b6b;--sig:#f2b705;--bg:#eef1f6;--line:#cdd4e3}*{box-sizing:border-box}body{margin:0;font:16px/1.5 "Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header{background:var(--blue);color:#fff;padding:20px 16px 26px;border-bottom:6px solid var(--sig)}h1{margin:0;font-size:26px}header p{margin:4px 0 0;opacity:.85}
main{max-width:720px;margin:-14px auto 40px;padding:0 12px}form,.ticket{background:#fff;border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:14px}
form{display:grid;grid-template-columns:1fr 1fr;gap:10px}label{font-size:13px;font-weight:600;display:block;margin-bottom:3px}input,select,button{width:100%;padding:10px;font:inherit;border:1px solid var(--line);border-radius:8px}
button{grid-column:1/-1;background:var(--blue);color:#fff;border:0;font-weight:700}:focus-visible{outline:3px solid var(--sig)}
.ticket{border-left:8px solid var(--blue)}.ticket h3{margin:0 0 8px}.leg{display:flex;gap:10px;justify-content:space-between;padding:8px 0;border-top:2px dashed var(--line)}.leg b{display:block}.seats{color:#17692c;font-weight:700;white-space:nowrap}
.msg{padding:12px;background:#fff7d6;border:1px solid #e8cf63;border-radius:8px;margin-bottom:10px}@media(max-width:480px){form{grid-template-columns:1fr}}</style></head><body>
<header><h1>Train Split</h1><p>No direct ticket? Find routes with a seat change or a train change, using live availability.</p></header>
<main><form id="f"><div><label for="from">From (station code)</label><input id="from" list="st" placeholder="BVC" autocomplete="off" required></div>
<div><label for="to">To (station code)</label><input id="to" list="st" placeholder="BCT" autocomplete="off" required></div>
<div><label for="date">Journey date</label><input id="date" type="date" required></div>
<div><label for="cls">Class</label><select id="cls"><option>SL</option><option>3A</option><option>2A</option><option>1A</option><option>3E</option><option>CC</option><option>2S</option></select></div>
<datalist id="st"></datalist><button>Find routes</button></form><div id="out"></div></main>
<script>
var $=function(i){return document.getElementById(i)};$('date').min=new Date().toISOString().slice(0,10);
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
var tm;['from','to'].forEach(function(id){$(id).addEventListener('input',function(e){clearTimeout(tm);var v=e.target.value;if(v.length<3)return;
 tm=setTimeout(function(){fetch('/api/stations?q='+encodeURIComponent(v)).then(function(r){return r.json()}).then(function(r){
  $('st').innerHTML=(r||[]).map(function(s){return '<option value="'+esc(s.stationCode||s.code)+'">'+esc(s.stationName||s.name)+'</option>'}).join('')}).catch(function(){})},350)})});
var LAB={'direct':'Direct ticket','seat-change':'One train, change seat','train-change':'Change trains'};
$('f').addEventListener('submit',function(e){e.preventDefault();var d=$('date').value.split('-');
 $('out').innerHTML='<div class="msg">Searching live data. This can take a minute.</div>';
 var q=new URLSearchParams({from:$('from').value.trim(),to:$('to').value.trim(),iso:$('date').value,dmy:d[2]+'-'+d[1]+'-'+d[0],cls:$('cls').value});
 fetch('/api/search?'+q).then(function(r){return r.json()}).then(function(r){
  if(!r.plans){$('out').innerHTML='<div class="msg">'+esc(r.error||'Something went wrong.')+'</div>';return}
  var h=r.plans.length?r.plans.map(function(p){return '<div class="ticket"><h3>'+LAB[p.type]+'</h3>'+p.legs.map(function(l){
   return '<div class="leg"><div><b>'+esc(l.train)+' '+esc(l.name)+'</b>Ticket: '+esc(l.from)+' to '+esc(l.to)+'<br><small>'+esc(l.dep)+(l.arr?' to '+esc(l.arr):'')+'</small></div><div class="seats">'+l.seats+' seats free</div></div>'}).join('')+
   (p.type==='train-change'?'<div class="msg">Check that the first train reaches the change station well before the second one leaves.</div>':'')+'</div>'}).join(''):'<div class="msg">No route with free seats found. Try another date or class.</div>';
  if(r.note)h+='<div class="msg">'+esc(r.note)+'</div>';$('out').innerHTML=h+'<p><small>'+r.calls+' live lookups used.</small></p>'
 }).catch(function(){$('out').innerHTML='<div class="msg">Could not reach the server.</div>'})});
</script></body></html>`;
http.createServer(async(req,res)=>{const u=new URL(req.url,'http://x'),q=Object.fromEntries(u.searchParams);
 try{
  if(u.pathname==='/api/search'){
   const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0],h=(hits.get(ip)||[]).filter(t=>Date.now()-t<36e5);
   if(h.length>=10)return send(res,{error:'Too many searches from your network. Try again in an hour.'},429);h.push(Date.now());hits.set(ip,h);
   const p={from:(q.from||'').toUpperCase(),to:(q.to||'').toUpperCase(),iso:q.iso,dmy:q.dmy,cls:q.cls||'SL'};
   if(!/^[A-Z]{1,5}$/.test(p.from)||!/^[A-Z]{1,5}$/.test(p.to)||!p.iso||!p.dmy)return send(res,{error:'Enter valid station codes and a date.'},400);
   return send(res,await search(p))}
  if(u.pathname==='/api/stations')return send(res,arr(await api({n:0},'/api/v1/trains/stations?q='+encodeURIComponent(q.q||''))));
  if(u.pathname==='/api/raw'&&process.env.DEBUG==='1'&&String(q.path).startsWith('/api/v1/'))return send(res,await api({n:0},q.path));
  res.writeHead(200,{'content-type':'text/html'});res.end(PAGE)
 }catch(e){send(res,{error:String(e.message||e)},500)}
}).listen(+process.env.PORT||3000,'0.0.0.0',()=>console.log('Running on port '+(process.env.PORT||3000)));
