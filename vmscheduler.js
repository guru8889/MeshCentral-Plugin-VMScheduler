'use strict';

/**
 * MeshCentral VM Scheduler Plugin — vmscheduler.js
 *
 * ARCHITECTURE NOTE:
 * MeshCentral serializes exported functions as strings and evals them in the
 * browser. Each exported function runs in the browser's global scope, NOT in
 * the Node.js module scope. Therefore exported functions cannot reference
 * `obj.*` helpers. Instead, all browser-side code lives in a standalone
 * global object (window.vmschedulerUI) that is defined inside
 * onWebUIStartupEnd (which runs first).
 */

module.exports.vmscheduler = function (parent) {
    var obj = {};
    obj.parent     = parent;
    obj.meshServer = parent.parent;

    // Tell MeshCentral which functions to expose to the browser
    obj.exports = [
        'onWebUIStartupEnd',
        'onDeviceRefreshEnd',   // double 's' — confirmed from live callHook intercept
        'registerPluginTab'
    ];

    // =========================================================================
    // SERVER-SIDE CODE  (Node.js — runs on the server)
    // =========================================================================

    var db         = obj.meshServer.db;
    var COLLECTION = 'plugin_vmscheduler';

    function getBookings(nodeId, cb) {
        db.GetAllType(COLLECTION, function (err, docs) {
            if (err) return cb(err, []);
            cb(null, (docs || []).filter(function (d) { return d.nodeId === nodeId; }));
        });
    }

    function getAllBookings(cb) {
        db.GetAllType(COLLECTION, function (err, docs) { cb(err, docs || []); });
    }

    function hasConflict(bookings, start, end, excludeId) {
        return bookings.some(function (b) {
            return b._id !== excludeId && start < b.end && end > b.start;
        });
    }

    obj.server_startup = function () {
        var tryRegister = function () {
            var ws = obj.meshServer.webserver;
            if (ws && ws.app) {
                registerRoutes(ws.app);
                console.log('[vmscheduler] REST routes registered.');
            } else {
                setTimeout(tryRegister, 3000);
            }
        };
        tryRegister();
    };

    function registerRoutes(app) {
        app.get('/vmscheduler/bookings', requireLogin, function (req, res) {
            var nodeId = req.query.nodeId;
            var fn = nodeId
                ? function (cb) { getBookings(nodeId, cb); }
                : getAllBookings;
            fn(function (err, docs) {
                if (err) return res.status(500).json({ error: err.message });
                res.json(docs);
            });
        });

        app.post('/vmscheduler/bookings', requireLogin, function (req, res) {
            // MeshCentral's Express instance has no JSON body-parser middleware,
            // so we must collect and parse the raw request body ourselves.
            var rawBody = '';
            req.on('data', function (chunk) { rawBody += chunk.toString(); });
            req.on('end', function () {
                var body;
                try { body = JSON.parse(rawBody); } catch(e) {
                    return res.status(400).json({ error: 'Invalid JSON body.' });
                }
                handlePost(req, res, body);
            });
        });

        function handlePost(req, res, body) {
            var nodeId = body.nodeId;
            var start  = parseInt(body.start, 10);
            var end    = parseInt(body.end,   10);
            var title  = (body.title || '').trim() || 'Reserved';

            if (!nodeId || isNaN(start) || isNaN(end) || start >= end)
                return res.status(400).json({ error: 'Invalid parameters.' });
            if (end - start > 86400000)
                return res.status(400).json({ error: 'Max booking duration is 24 hours.' });

            getBookings(nodeId, function (err, existing) {
                if (err) return res.status(500).json({ error: err.message });
                if (hasConflict(existing, start, end, null))
                    return res.status(409).json({ error: 'Conflicts with an existing booking.' });

                var users = obj.meshServer.webserver.users;
                var u     = users && users[req._userid];
                var uname = u ? (u.realname || u.name || req._userid) : req._userid;

                var booking = {
                    _id:       COLLECTION + '_' + Date.now() + '_' + Math.random().toString(36).slice(2),
                    type:      COLLECTION,
                    nodeId:    nodeId,
                    userId:    req._userid,
                    userName:  uname,
                    title:     title,
                    start:     start,
                    end:       end,
                    createdAt: Date.now()
                };
                booking.type = COLLECTION;
                db.Set(booking, function (err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    res.status(201).json(booking);
                });
            });
        }

        app.delete('/vmscheduler/bookings/:id', requireLogin, function (req, res) {
            db.Get(req.params.id, function (err, docs) {
                if (err || !docs || !docs.length)
                    return res.status(404).json({ error: 'Not found.' });
                var b    = docs[0];
                var users = obj.meshServer.webserver.users;
                var u    = users && users[req._userid];
                var admin = u && u.siteadmin === 0xFFFFFFFF;
                if (b.userId !== req._userid && !admin)
                    return res.status(403).json({ error: 'Permission denied.' });
                db.Remove(req.params.id, function (err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    res.json({ success: true });
                });
            });
        });

        // ── Admin page ────────────────────────────────────────────────────────
        // Serves a standalone HTML admin dashboard at /vmscheduler/admin
        // Only accessible to site administrators (siteadmin === 0xFFFFFFFF).

        app.get('/vmscheduler/admin', requireLogin, requireAdmin, function (req, res) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.send(buildAdminPage());
        });

        // API: all bookings with node names resolved
        app.get('/vmscheduler/admin/data', requireLogin, requireAdmin, function (req, res) {
            getAllBookings(function (err, bookings) {
                if (err) return res.status(500).json({ error: err.message });

                // Enrich each booking with the node name from MeshCentral's node list
                var meshes = obj.meshServer.webserver.meshes;
                var result = bookings.map(function (b) {
                    var nodeName = b.nodeId;
                    // Try to resolve node name via db
                    return Object.assign({}, b, { nodeName: nodeName });
                });

                // Resolve node names via db.Get for each unique nodeId
                var nodeIds = [];
                result.forEach(function(b) {
                    if (nodeIds.indexOf(b.nodeId) === -1) nodeIds.push(b.nodeId);
                });

                var nodeNames = {};
                var pending = nodeIds.length;
                if (pending === 0) return res.json(result);

                nodeIds.forEach(function (nodeId) {
                    db.Get(nodeId, function (err2, docs) {
                        nodeNames[nodeId] = (docs && docs[0] && docs[0].name) ? docs[0].name : nodeId;
                        pending--;
                        if (pending === 0) {
                            result = result.map(function (b) {
                                return Object.assign({}, b, { nodeName: nodeNames[b.nodeId] || b.nodeId });
                            });
                            res.json(result);
                        }
                    });
                });
            });
        });

        // Admin delete — same as regular delete but no ownership check
        app.delete('/vmscheduler/admin/bookings/:id', requireLogin, requireAdmin, function (req, res) {
            db.Remove(req.params.id, function (err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true });
            });
        });
    }

    function requireAdmin(req, res, next) {
        var users = obj.meshServer.webserver.users;
        var u = users && users[req._userid];
        if (!u || u.siteadmin !== 0xFFFFFFFF)
            return res.status(403).json({ error: 'Admin only.' });
        next();
    }

    function buildAdminPage() {
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>VM Scheduler — Admin</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Segoe UI", system-ui, sans-serif; background: #0d1117; color: #c9d1d9; min-height: 100vh; }
  header { background: #161b22; border-bottom: 1px solid #30363d; padding: 14px 28px; display: flex; align-items: center; gap: 16px; }
  header h1 { font-size: 1.1rem; font-weight: 600; color: #e6edf3; }
  header a { margin-left: auto; font-size: .82rem; color: #58a6ff; text-decoration: none; }
  header a:hover { text-decoration: underline; }
  .toolbar { padding: 16px 28px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; background: #0d1117; border-bottom: 1px solid #21262d; }
  .toolbar label { font-size: .82rem; color: #8b949e; }
  .toolbar select, .toolbar input { background: #161b22; border: 1px solid #30363d; color: #c9d1d9; padding: 5px 10px; border-radius: 6px; font-size: .82rem; }
  .toolbar select:focus, .toolbar input:focus { outline: none; border-color: #58a6ff; }
  .btn { padding: 5px 14px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #c9d1d9; cursor: pointer; font-size: .82rem; transition: background .15s; }
  .btn:hover { background: #30363d; }
  .btn-danger { border-color: #da3633; color: #f85149; }
  .btn-danger:hover { background: #2d1117; }
  main { padding: 24px 28px; }
  .stats { display: flex; gap: 16px; margin-bottom: 24px; flex-wrap: wrap; }
  .stat-card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 14px 20px; min-width: 140px; }
  .stat-card .val { font-size: 1.8rem; font-weight: 700; color: #58a6ff; }
  .stat-card .lbl { font-size: .75rem; color: #8b949e; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; font-size: .84rem; }
  thead th { background: #161b22; padding: 10px 12px; text-align: left; color: #8b949e; font-weight: 600; border-bottom: 1px solid #30363d; position: sticky; top: 0; }
  tbody tr:hover { background: #161b22; }
  tbody td { padding: 9px 12px; border-bottom: 1px solid #21262d; vertical-align: middle; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: .74rem; font-weight: 500; }
  .badge-upcoming { background: #1f3d2b; color: #3fb950; border: 1px solid #2ea043; }
  .badge-active   { background: #1f2d3d; color: #58a6ff; border: 1px solid #388bfd; }
  .badge-past     { background: #21262d; color: #6e7681; border: 1px solid #30363d; }
  .node-name { font-weight: 500; color: #e6edf3; }
  .node-id   { font-size: .72rem; color: #6e7681; margin-top: 1px; }
  .empty { text-align: center; padding: 48px; color: #6e7681; font-style: italic; }
  .loading { text-align: center; padding: 48px; color: #6e7681; }
  #search { width: 220px; }
  .table-wrap { overflow-x: auto; border: 1px solid #30363d; border-radius: 8px; }
</style>
</head>
<body>
<header>
  <span style="font-size:1.3rem">📅</span>
  <h1>VM Scheduler — Admin Overview</h1>
  <a href="javascript:history.back()">← Back to MeshCentral</a>
</header>

<div class="toolbar">
  <label>Filter:
    <select id="filter-status">
      <option value="all">All bookings</option>
      <option value="active">Active now</option>
      <option value="upcoming">Upcoming</option>
      <option value="past">Past</option>
    </select>
  </label>
  <label>VM:
    <select id="filter-node"><option value="">All VMs</option></select>
  </label>
  <label>User:
    <select id="filter-user"><option value="">All users</option></select>
  </label>
  <input id="search" type="search" placeholder="Search title…">
  <button class="btn" onclick="loadData()">↻ Refresh</button>
  <span id="count-label" style="margin-left:auto;font-size:.82rem;color:#8b949e"></span>
</div>

<main>
  <div class="stats">
    <div class="stat-card"><div class="val" id="stat-total">—</div><div class="lbl">Total bookings</div></div>
    <div class="stat-card"><div class="val" id="stat-active">—</div><div class="lbl">Active now</div></div>
    <div class="stat-card"><div class="val" id="stat-upcoming">—</div><div class="lbl">Upcoming</div></div>
    <div class="stat-card"><div class="val" id="stat-vms">—</div><div class="lbl">VMs booked</div></div>
  </div>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th onclick="sortBy('nodeName')" style="cursor:pointer">VM ↕</th>
          <th onclick="sortBy('start')" style="cursor:pointer">Start ↕</th>
          <th onclick="sortBy('end')" style="cursor:pointer">End ↕</th>
          <th>Duration</th>
          <th onclick="sortBy('title')" style="cursor:pointer">Purpose ↕</th>
          <th onclick="sortBy('userName')" style="cursor:pointer">User ↕</th>
          <th>Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody id="tbody">
        <tr><td colspan="8" class="loading">Loading…</td></tr>
      </tbody>
    </table>
  </div>
</main>

<script>
var allBookings = [];
var sortKey = 'start', sortAsc = true;

function pad(n) { return n < 10 ? '0'+n : ''+n; }
function fmtDateTime(ts) {
  var d = new Date(ts);
  return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())
       +' '+pad(d.getHours())+':'+pad(d.getMinutes());
}
function fmtDuration(ms) {
  var h = Math.floor(ms/3600000), m = Math.floor((ms%3600000)/60000);
  return h ? h+'h '+(m?m+'m':'') : m+'m';
}
function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function statusOf(b) {
  var now = Date.now();
  if (b.end < now) return 'past';
  if (b.start <= now && b.end >= now) return 'active';
  return 'upcoming';
}

function loadData() {
  document.getElementById('tbody').innerHTML = '<tr><td colspan="8" class="loading">Loading…</td></tr>';
  fetch('/vmscheduler/admin/data', {credentials:'same-origin'})
    .then(function(r){ return r.json(); })
    .then(function(data) {
      allBookings = data;
      populateFilters(data);
      renderTable();
    })
    .catch(function(e){ 
      document.getElementById('tbody').innerHTML = '<tr><td colspan="8" class="empty">Error loading data: '+esc(e.message)+'</td></tr>';
    });
}

function populateFilters(data) {
  var nodes = {}, users = {};
  data.forEach(function(b){ nodes[b.nodeId]=b.nodeName; users[b.userId]=b.userName; });
  
  var ns = document.getElementById('filter-node');
  var cur = ns.value;
  ns.innerHTML = '<option value="">All VMs</option>';
  Object.keys(nodes).sort().forEach(function(id){
    ns.innerHTML += '<option value="'+esc(id)+'"'+(cur===id?' selected':'')+'>'+esc(nodes[id])+'</option>';
  });

  var us = document.getElementById('filter-user');
  var curU = us.value;
  us.innerHTML = '<option value="">All users</option>';
  Object.keys(users).sort().forEach(function(id){
    us.innerHTML += '<option value="'+esc(id)+'"'+(curU===id?' selected':'')+'>'+esc(users[id])+'</option>';
  });
}

function renderTable() {
  var status = document.getElementById('filter-status').value;
  var nodeId = document.getElementById('filter-node').value;
  var userId = document.getElementById('filter-user').value;
  var search = document.getElementById('search').value.toLowerCase();
  var now = Date.now();

  var rows = allBookings.filter(function(b) {
    if (status !== 'all' && statusOf(b) !== status) return false;
    if (nodeId && b.nodeId !== nodeId) return false;
    if (userId && b.userId !== userId) return false;
    if (search && b.title.toLowerCase().indexOf(search) === -1) return false;
    return true;
  });

  // Sort
  rows.sort(function(a,b){
    var av = a[sortKey]||'', bv = b[sortKey]||'';
    return sortAsc ? (av>bv?1:av<bv?-1:0) : (av<bv?1:av>bv?-1:0);
  });

  // Stats (on full data, not filtered)
  document.getElementById('stat-total').textContent    = allBookings.length;
  document.getElementById('stat-active').textContent   = allBookings.filter(function(b){return statusOf(b)==='active';}).length;
  document.getElementById('stat-upcoming').textContent = allBookings.filter(function(b){return statusOf(b)==='upcoming';}).length;
  var vmSet = {}; allBookings.forEach(function(b){vmSet[b.nodeId]=1;});
  document.getElementById('stat-vms').textContent = Object.keys(vmSet).length;
  document.getElementById('count-label').textContent = 'Showing '+rows.length+' of '+allBookings.length+' bookings';

  if (!rows.length) {
    document.getElementById('tbody').innerHTML = '<tr><td colspan="8" class="empty">No bookings match the current filter.</td></tr>';
    return;
  }

  var html = '';
  rows.forEach(function(b) {
    var st = statusOf(b);
    var badgeClass = st === 'active' ? 'badge-active' : st === 'upcoming' ? 'badge-upcoming' : 'badge-past';
    html += '<tr>'
      + '<td><div class="node-name">'+esc(b.nodeName)+'</div></td>'
      + '<td>'+fmtDateTime(b.start)+'</td>'
      + '<td>'+fmtDateTime(b.end)+'</td>'
      + '<td>'+fmtDuration(b.end-b.start)+'</td>'
      + '<td>'+esc(b.title)+'</td>'
      + '<td>'+esc(b.userName)+'</td>'
      + '<td><span class="badge '+badgeClass+'">'+st+'</span></td>'
      + '<td><button class="btn btn-danger vms-admin-del" data-id="' + esc(b._id) + '">Delete</button></td>'
      + '</tr>';
  });
  document.getElementById('tbody').innerHTML = html;
}

function sortBy(key) {
  if (sortKey === key) sortAsc = !sortAsc; else { sortKey = key; sortAsc = true; }
  renderTable();
}

function deleteBooking(id) {
  if (!confirm('Delete this booking?')) return;
  fetch('/vmscheduler/admin/bookings/'+encodeURIComponent(id), {method:'DELETE',credentials:'same-origin'})
    .then(function(r){ return r.json(); })
    .then(function(){ loadData(); })
    .catch(function(e){ alert('Delete failed: '+e.message); });
}

// Event delegation for delete buttons — avoids inline onclick quoting issues
document.addEventListener('click', function(e) {
  var btn = e.target.closest('.vms-admin-del');
  if (btn) deleteBooking(btn.getAttribute('data-id'));
});

// Live filter — re-render on any control change
['filter-status','filter-node','filter-user','search'].forEach(function(id){
  document.getElementById(id).addEventListener('input', renderTable);
  document.getElementById(id).addEventListener('change', renderTable);
});

loadData();
</script>
</body>
</html>`;
    }

    // MeshCentral does not use Express sessions. Auth is via a signed
    // cookie named 'xid' whose value is base64(JSON).userid + '.' + signature.
    function getXidUser(req) {
        try {
            var cookies = req.headers.cookie || '';
            var match   = cookies.match(/(?:^|;\s*)xid=([^;]+)/);
            if (!match) return null;
            var payload = match[1].split('.')[0];
            // base64url → base64
            var b64 = payload.replace(/-/g,'+').replace(/_/g,'/');
            var json = Buffer.from(b64, 'base64').toString('utf8');
            var data = JSON.parse(json);
            return data.userid || null;
        } catch (e) { return null; }
    }

    function requireLogin(req, res, next) {
        req._userid = getXidUser(req);
        if (!req._userid)
            return res.status(401).json({ error: 'Not authenticated.' });
        next();
    }

    // =========================================================================
    // BROWSER-SIDE EXPORTED FUNCTIONS
    //
    // IMPORTANT: These functions are serialized as strings by MeshCentral and
    // eval'd in the browser. They do NOT share scope with the Node.js code
    // above. Any helpers they need must be defined WITHIN onWebUIStartupEnd
    // on the global window.vmschedulerUI object.
    // =========================================================================

    obj.onWebUIStartupEnd = function () {
        // Define the entire browser-side UI library as a global so the other
        // exported functions (which also run in the browser) can reach it.
        window.vmschedulerUI = (function () {
            var ui = {};
            ui.currentNodeId = null;
            ui.bookings      = [];
            ui.viewDate      = null;

            // ── CSS ──────────────────────────────────────────────────────────
            ui.injectStyles = function () {
                if (document.getElementById('vms-styles')) return;
                var css = ''
                    + '#vmscheduler{font-family:"Segoe UI",system-ui,sans-serif;color:#e0e6f0}'
                    + '.vms-wrap{display:flex;flex-direction:column;gap:20px;padding:16px}'
                    + '.vms-header{display:flex;align-items:center;gap:12px}'
                    + '.vms-week-label{font-weight:600;flex:1;text-align:center}'
                    + '.vms-btn{padding:5px 12px;border-radius:5px;border:1px solid #3a4a6a;background:#1e2a42;color:#a0b8d8;cursor:pointer;font-size:.84rem}'
                    + '.vms-btn:hover{background:#2a3a5a}'
                    + '.vms-primary{background:#1e6fa8;border-color:#2a8fd8;color:#fff;font-weight:600}'
                    + '.vms-primary:hover{background:#2980b9}'
                    + '.vms-btn-sm{padding:2px 7px;font-size:.76rem}'
                    + '.vms-edit{background:#1a3a5a;border:1px solid #2a6a9a;color:#7ac8f8;padding:2px 7px;border-radius:4px;font-size:.76rem;cursor:pointer}'
                    + '.vms-edit:hover{background:#1a4a7a}'
                    + '.vms-cal-wrap{overflow:auto;max-height:440px;border:1px solid #2a3a5a;border-radius:8px}'
                    + '.vms-cal{width:100%;border-collapse:collapse;table-layout:fixed}'
                    + '.vms-cal thead th{position:sticky;top:0;background:#141e30;padding:6px 2px;font-size:.78rem;font-weight:600;border-bottom:2px solid #2a3a5a;text-align:center;z-index:2}'
                    + '.vms-timecol{width:44px;font-size:.7rem;color:#6a8aaa;text-align:right;padding-right:5px;white-space:nowrap}'
                    + '.vms-cal thead .vms-timecol{background:#141e30}'
                    + '.vms-today{color:#5bc8f5!important}'
                    + '.vms-hour-row td{border-top:1px solid #2a3a5a}'
                    + '.vms-half-row td{border-top:1px dashed #1a2a3a}'
                    + '.vms-slot{height:17px;cursor:default;position:relative}'
                    + '.vms-free{cursor:pointer}.vms-free:hover{background:#1a3a5a!important}'
                    + '.vms-booked{overflow:hidden}'
                    + '.vms-mine{background:#1a4a7a;border-left:3px solid #3a9fd8}'
                    + '.vms-other{background:#3a2a1a;border-left:3px solid #d87a3a}'
                    + '.vms-slot-label{font-size:.66rem;padding:0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block}'
                    + '.vms-del{color:#f88;cursor:pointer;font-size:.76rem;background:transparent;border:none;padding:0}'
                    + '.vms-del:hover{color:#f44}'
                    + '.vms-slot .vms-del{position:absolute;top:1px;right:2px;font-size:.68rem;padding:0}'
                    + '.vms-del.vms-btn-sm{position:static;padding:2px 7px;border:1px solid #8a3a3a;border-radius:4px;background:#2d1117}'
                    + '.vms-form-wrap{background:#141e30;border:1px solid #2a3a5a;border-radius:8px;padding:16px}'
                    + '.vms-form-title{margin:0 0 12px;font-size:.95rem;color:#8ab8d8}'
                    + '.vms-form{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}'
                    + '.vms-field{display:flex;flex-direction:column;gap:3px}'
                    + '.vms-field label{font-size:.73rem;color:#7a9ab8}'
                    + '.vms-field input{background:#0e1828;border:1px solid #2a3a5a;color:#c8dce8;padding:5px 9px;border-radius:5px;font-size:.84rem}'
                    + '.vms-field input:focus{outline:none;border-color:#3a8fd8}'
                    + '.vms-msg{font-size:.8rem;padding:3px 0;min-height:1.1em}'
                    + '.vms-msg-error{color:#f87a6a}.vms-msg-success{color:#6af8a0}'
                    + '.vms-list-wrap{background:#141e30;border:1px solid #2a3a5a;border-radius:8px;padding:16px}'
                    + '.vms-list-wrap h3{margin:0 0 10px;font-size:.95rem;color:#8ab8d8}'
                    + '.vms-list{width:100%;border-collapse:collapse;font-size:.8rem}'
                    + '.vms-list th{border-bottom:1px solid #2a3a5a;padding:5px 7px;text-align:left;color:#6a8aaa;font-weight:600}'
                    + '.vms-list td{padding:5px 7px;border-bottom:1px solid #1a2a3a}'
                    + '.vms-row-mine td{color:#9ad8f8}'
                    + '.vms-empty{color:#5a7a9a;font-style:italic}'
                    + '.vms-loading{padding:24px;text-align:center;color:#5a8aaa}';
                var el = document.createElement('style');
                el.id = 'vms-styles';
                el.textContent = css;
                document.head.appendChild(el);
            };

            // ── Helpers ──────────────────────────────────────────────────────
            ui.pad = function (n) { return n < 10 ? '0' + n : '' + n; };
            ui.esc = function (s) {
                return String(s || '')
                    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
                    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
            };
            ui.startOfDay = function (d) { var x=new Date(d); x.setHours(0,0,0,0); return x.getTime(); };
            ui.fmtTime = function (ts) {
                var d=new Date(ts); return ui.pad(d.getHours())+':'+ui.pad(d.getMinutes());
            };
            ui.fmtShort = function (d) {
                return d.toLocaleDateString(undefined,{month:'short',day:'numeric'});
            };
            ui.fmtDateTime = function (ts) {
                var d=new Date(ts);
                return d.toLocaleDateString(undefined,{month:'short',day:'numeric'})+' '+ui.fmtTime(ts);
            };
            ui.isMe = function (userId) {
                return (typeof userinfo !== 'undefined') && userinfo._id === userId;
            };
            ui.showMsg = function (el, text, type) {
                if (!el) return;
                el.textContent = text;
                el.className = 'vms-msg vms-msg-' + type;
                clearTimeout(el._t);
                el._t = setTimeout(function(){ el.textContent=''; el.className='vms-msg'; }, 4000);
            };

            // ── Week navigation ───────────────────────────────────────────────
            ui.getViewDate = function () {
                if (!ui.viewDate) {
                    var d = new Date(); d.setHours(0,0,0,0);
                    d.setDate(d.getDate() - ((d.getDay()+6)%7));
                    ui.viewDate = d;
                }
                return ui.viewDate;
            };

            // ── Render pipeline ───────────────────────────────────────────────
            ui.render = function (container) {
                container.innerHTML = '<div class="vms-loading">Loading bookings…</div>';
                fetch('/vmscheduler/bookings?nodeId=' + encodeURIComponent(ui.currentNodeId), { credentials: 'same-origin' })
                    .then(function(r){ return r.json(); })
                    .then(function(data){
                        ui.bookings = Array.isArray(data) ? data : [];
                        ui.draw(container);
                    })
                    .catch(function(){ ui.bookings=[]; ui.draw(container); });
            };

            ui.draw = function (container) {
                var base  = ui.getViewDate();
                var wEnd  = new Date(base); wEnd.setDate(base.getDate()+6);
                var label = ui.fmtShort(base) + ' – ' + ui.fmtShort(wEnd);

                // ── Upcoming list ──────────────────────────────────────────────
                var nowTs=Date.now();
                var upcoming=ui.bookings
                    .filter(function(b){return b.end>nowTs;})
                    .sort(function(a,b){return a.start-b.start;})
                    .slice(0,20);
                var html = '<div class="vms-wrap">'
                    + '<div class="vms-header">'
                    + '<button class="vms-btn" id="vms-prev">&#8592; Prev</button>'
                    + '<span class="vms-week-label">' + label + '</span>'
                    + '<button class="vms-btn" id="vms-next">Next &#8594;</button>'
                    + '<a href="/vmscheduler/admin" target="_blank" style="margin-left:8px;font-size:.78rem;color:#58a6ff;text-decoration:none;padding:5px 10px;border:1px solid #30363d;border-radius:5px;background:#161b22">Admin ↗</a>'
                    + '</div>';
                html+='<div class="vms-list-wrap"><h3>Upcoming Bookings</h3>';
                if(!upcoming.length){
                    html+='<p class="vms-empty">No upcoming bookings for this device.</p>';
                } else {
                    html+='<table class="vms-list"><thead><tr>'
                        +'<th>Start</th><th>End</th><th>Purpose</th><th>User</th><th></th>'
                        +'</tr></thead><tbody>';
                    upcoming.forEach(function(b){
                        var mine=ui.isMe(b.userId);
                        html+='<tr class="'+(mine?'vms-row-mine':'')+'">'
                            +'<td>'+ui.fmtDateTime(b.start)+'</td>'
                            +'<td>'+ui.fmtDateTime(b.end)+'</td>'
                            +'<td>'+ui.esc(b.title)+'</td>'
                            +'<td>'+ui.esc(b.userName)+'</td>'
                            +'<td>'+(mine
                                ?'<button class="vms-edit vms-btn-sm" data-id="'+ui.esc(b._id)+'">Edit</button> '
                                 +'<button class="vms-del vms-btn-sm" data-id="'+ui.esc(b._id)+'">Delete</button>'
                                :'')+'</td>'
                            +'</tr>';
                    });
                    html+='</tbody></table>';
                }
                html+='</div>';

                // ── Booking form ───────────────────────────────────────────────
                var now=new Date(), edt=new Date(now.getTime()+3600000);
                var dv=now.getFullYear()+'-'+ui.pad(now.getMonth()+1)+'-'+ui.pad(now.getDate());
                var sv=ui.pad(now.getHours())+':'+ui.pad(now.getMinutes());
                var ev=ui.pad(edt.getHours())+':'+ui.pad(edt.getMinutes());
                html+='<div class="vms-form-wrap" id="vms-form-wrap"><h3 class="vms-form-title" id="vms-form-title">New Booking</h3>'
                    +'<div class="vms-form">'
                    +'<input type="hidden" id="vms-edit-id" value="">'
                    +'<div class="vms-field"><label>Title / Purpose</label>'
                    +'<input id="vms-title" type="text" placeholder="e.g. Load testing" maxlength="80"></div>'
                    +'<div class="vms-field"><label>Date</label>'
                    +'<input id="vms-date" type="date" value="'+dv+'"></div>'
                    +'<div class="vms-field"><label>Start</label>'
                    +'<input id="vms-start" type="time" value="'+sv+'"></div>'
                    +'<div class="vms-field"><label>End</label>'
                    +'<input id="vms-end" type="time" value="'+ev+'"></div>'
                    +'<button id="vms-submit" class="vms-btn vms-primary">Book Slot</button>'
                    +'<button id="vms-cancel-edit" class="vms-btn" style="display:none">Cancel</button>'
                    +'<div id="vms-msg" class="vms-msg"></div>'
                    +'</div></div>';

                // ── Calendar ──────────────────────────────────────────────────
                var days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
                var SLOT = 30, ROWS = (24*60)/SLOT;
                var cellMap = {};
                ui.bookings.forEach(function(b){
                    var s = new Date(b.start);
                    var dayOff = Math.floor((ui.startOfDay(s)-base.getTime())/86400000);
                    if (dayOff<0||dayOff>6) return;
                    var rs = Math.floor((s.getHours()*60+s.getMinutes())/SLOT);
                    var e  = new Date(b.end);
                    var re = Math.ceil((e.getHours()*60+e.getMinutes())/SLOT);
                    for(var i=rs;i<re;i++){
                        var k=dayOff+'_'+i; if(!cellMap[k]) cellMap[k]=b;
                    }
                });

                html += '<div class="vms-cal-wrap"><table class="vms-cal"><thead><tr>'
                     + '<th class="vms-timecol">Time</th>';
                days.forEach(function(day,i){
                    var dt=new Date(base); dt.setDate(base.getDate()+i);
                    var today = ui.startOfDay(new Date())===ui.startOfDay(dt);
                    html+='<th class="'+(today?'vms-today':'')+'">'+day
                        +' <b>'+dt.getDate()+'</b></th>';
                });
                html += '</tr></thead><tbody>';

                for(var row=0;row<ROWS;row++){
                    var hr=Math.floor(row*SLOT/60), mn=(row*SLOT)%60;
                    html+='<tr class="'+(mn===0?'vms-hour-row':'vms-half-row')+'">';
                    html+='<td class="vms-timecol">'+(mn===0?ui.pad(hr)+':00':'')+'</td>';
                    for(var col=0;col<7;col++){
                        var b=cellMap[col+'_'+row];
                        if(b){
                            var mine=ui.isMe(b.userId);
                            html+='<td class="vms-slot vms-booked '+(mine?'vms-mine':'vms-other')+'" '
                                +'title="'+ui.esc(b.userName)+': '+ui.esc(b.title)
                                +'\n'+ui.fmtTime(b.start)+' – '+ui.fmtTime(b.end)+'">'
                                +'<span class="vms-slot-label">'+ui.esc(b.title)+'</span>'
                                +(mine?'<button class="vms-del" data-id="'+ui.esc(b._id)+'">✕</button>':'')
                                +'</td>';
                        } else {
                            var dt2=new Date(base); dt2.setDate(base.getDate()+col);
                            dt2.setHours(hr,mn,0,0);
                            html+='<td class="vms-slot vms-free" data-ts="'+dt2.getTime()+'"></td>';
                        }
                    }
                    html+='</tr>';
                }
                html+='</tbody></table></div>';
                html+='</div>'; // close vms-wrap

                container.innerHTML = html;

                // ── Bind events ────────────────────────────────────────────────
                document.getElementById('vms-prev').addEventListener('click',function(){
                    ui.viewDate=new Date(ui.viewDate.getTime()-7*86400000); ui.render(container);
                });
                document.getElementById('vms-next').addEventListener('click',function(){
                    ui.viewDate=new Date(ui.viewDate.getTime()+7*86400000); ui.render(container);
                });
                container.querySelectorAll('.vms-free').forEach(function(cell){
                    cell.addEventListener('click',function(){
                        var ts=parseInt(cell.dataset.ts,10); if(!ts) return;
                        var d=new Date(ts), e2=new Date(ts+3600000);
                        var di=document.getElementById('vms-date');
                        var si=document.getElementById('vms-start');
                        var ei=document.getElementById('vms-end');
                        if(di) di.value=d.getFullYear()+'-'+ui.pad(d.getMonth()+1)+'-'+ui.pad(d.getDate());
                        if(si) si.value=ui.pad(d.getHours())+':'+ui.pad(d.getMinutes());
                        if(ei) ei.value=ui.pad(e2.getHours())+':'+ui.pad(e2.getMinutes());
                        var ti=document.getElementById('vms-title'); if(ti) ti.focus();
                    });
                });
                var sub=document.getElementById('vms-submit');
                if(sub) sub.addEventListener('click',function(){ ui.submit(container); });
                container.querySelectorAll('.vms-del').forEach(function(btn){
                    btn.addEventListener('click',function(e){
                        e.stopPropagation();
                        if(!confirm('Delete this booking?')) return;
                        ui.deleteBooking(btn.dataset.id, container);
                    });
                });

                container.querySelectorAll('.vms-edit').forEach(function(btn){
                    btn.addEventListener('click',function(e){
                        e.stopPropagation();
                        var id = btn.dataset.id;
                        var b  = ui.bookings.find(function(x){ return x._id === id; });
                        if (!b) return;
                        // Populate form fields
                        var d   = new Date(b.start);
                        var end = new Date(b.end);
                        document.getElementById('vms-edit-id').value = id;
                        document.getElementById('vms-title').value   = b.title;
                        document.getElementById('vms-date').value    = d.getFullYear()+'-'+ui.pad(d.getMonth()+1)+'-'+ui.pad(d.getDate());
                        document.getElementById('vms-start').value   = ui.pad(d.getHours())+':'+ui.pad(d.getMinutes());
                        document.getElementById('vms-end').value     = ui.pad(end.getHours())+':'+ui.pad(end.getMinutes());
                        // Switch form to edit mode
                        document.getElementById('vms-form-title').textContent = 'Edit Booking';
                        document.getElementById('vms-submit').textContent     = 'Update Booking';
                        document.getElementById('vms-cancel-edit').style.display = '';
                        document.getElementById('vms-form-wrap').style.outline = '2px solid #3a9fd8';
                        document.getElementById('vms-title').focus();
                    });
                });

                var cancelBtn = document.getElementById('vms-cancel-edit');
                if (cancelBtn) {
                    cancelBtn.addEventListener('click', function() {
                        ui.resetForm();
                    });
                }
            };

            ui.resetForm = function () {
                var now=new Date(), edt=new Date(now.getTime()+3600000);
                var p=ui.pad;
                var ei = document.getElementById('vms-edit-id');
                var ti = document.getElementById('vms-title');
                var di = document.getElementById('vms-date');
                var si = document.getElementById('vms-start');
                var en = document.getElementById('vms-end');
                if (ei) ei.value = '';
                if (ti) ti.value = '';
                if (di) di.value = now.getFullYear()+'-'+p(now.getMonth()+1)+'-'+p(now.getDate());
                if (si) si.value = p(now.getHours())+':'+p(now.getMinutes());
                if (en) en.value = p(edt.getHours())+':'+p(edt.getMinutes());
                var ft = document.getElementById('vms-form-title');
                var sb = document.getElementById('vms-submit');
                var cb = document.getElementById('vms-cancel-edit');
                var fw = document.getElementById('vms-form-wrap');
                if (ft) ft.textContent = 'New Booking';
                if (sb) sb.textContent = 'Book Slot';
                if (cb) cb.style.display = 'none';
                if (fw) fw.style.outline = '';
            };

            ui.submit = function (container) {
                var title  = document.getElementById('vms-title').value.trim();
                var date   = document.getElementById('vms-date').value;
                var start  = document.getElementById('vms-start').value;
                var end    = document.getElementById('vms-end').value;
                var editId = document.getElementById('vms-edit-id').value;
                var msg    = document.getElementById('vms-msg');
                if(!date||!start||!end)
                    return ui.showMsg(msg,'Please fill in all fields.','error');
                var s=new Date(date+'T'+start).getTime();
                var e=new Date(date+'T'+end).getTime();
                if(isNaN(s)||isNaN(e)||s>=e)
                    return ui.showMsg(msg,'End time must be after start time.','error');

                if (editId) {
                    // Edit mode: delete old booking then create new one
                    fetch('/vmscheduler/bookings/'+encodeURIComponent(editId),{method:'DELETE',credentials:'same-origin'})
                    .then(function(r){ return r.json(); })
                    .then(function() {
                        return fetch('/vmscheduler/bookings',{
                            method:'POST',
                            credentials:'same-origin',
                            headers:{'Content-Type':'application/json'},
                            body:JSON.stringify({nodeId:ui.currentNodeId,title:title||'Reserved',start:s,end:e})
                        });
                    })
                    .then(function(r){ return r.json().then(function(d){ return {ok:r.ok,data:d}; }); })
                    .then(function(res){
                        if(res.ok){ ui.showMsg(msg,'Booking updated!','success'); ui.resetForm(); ui.render(container); }
                        else ui.showMsg(msg,res.data.error||'Update failed.','error');
                    })
                    .catch(function(){ ui.showMsg(msg,'Network error.','error'); });
                } else {
                    // New booking
                    fetch('/vmscheduler/bookings',{
                        method:'POST',
                        credentials:'same-origin',
                        headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({nodeId:ui.currentNodeId,title:title||'Reserved',start:s,end:e})
                    })
                    .then(function(r){return r.json().then(function(d){return{ok:r.ok,data:d};});})
                    .then(function(res){
                        if(res.ok){ ui.showMsg(msg,'Booking confirmed!','success'); ui.render(container); }
                        else ui.showMsg(msg,res.data.error||'Booking failed.','error');
                    })
                    .catch(function(){ ui.showMsg(msg,'Network error.','error'); });
                }
            };

            ui.deleteBooking = function (id, container) {
                fetch('/vmscheduler/bookings/'+encodeURIComponent(id),{method:'DELETE',credentials:'same-origin'})
                    .then(function(){ ui.render(container); })
                    .catch(function(){ alert('Could not delete booking.'); });
            };

            return ui;
        })();

        // Inject styles immediately on page load
        window.vmschedulerUI.injectStyles();
    };

    obj.registerPluginTab = function () {
        // pluginHandler.registerPluginTab() is MeshCentral's own function that
        // actually shows the MainDevPlugins <td> and creates the tab header + div.
        pluginHandler.registerPluginTab({ tabId: 'vmscheduler', tabTitle: 'Bookings' });
    };

    obj.onDeviceRefreshEnd = function () {
        // MeshCentral calls this hook while the device panel DOM is still being
        // built. Defer so MainDevPlugins and p19headers are ready in the DOM.
        setTimeout(function () {
            pluginHandler.registerPluginTab({ tabId: 'vmscheduler', tabTitle: 'Bookings' });

            var container = document.getElementById('vmscheduler');
            if (!container) return;
            var node = (typeof currentNode !== 'undefined') ? currentNode : null;
            if (!node) return;
            if (!window.vmschedulerUI) return;
            window.vmschedulerUI.currentNodeId = node._id;
            window.vmschedulerUI.injectStyles();
            window.vmschedulerUI.render(container);
        }, 150);
    };

    return obj;
};
