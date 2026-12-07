// sap-daemon.js — HTTP daemon over SAP GUI for Java Scripting API.
// v2 (production). Runs inside SAP GUI's Nashorn engine on a background thread.
//
// Launch:   SAPGUI -f /path/to/sap-daemon.js
// Listen:   127.0.0.1:18765  (loopback only)
// Auth:     every request must carry  X-Token: <contents of ~/.sap-daemon/token>
//
// Endpoints (all POST take a JSON body; all responses are JSON):
//   GET  /health                          → { ok, ts, conns, version, busy }
//   POST /exec      { script, edt? }       → { ok, value | error }
//   POST /snapshot  { id?, maxDepth? }     → { ok, tree }
//   POST /screenshot{ path?, match? }      → { ok, path, w, h }
//   POST /transact  { steps: [...] }       → { ok, results }   (see runStep)
//
// One request at a time: every route except /health runs under a single
// request gate. A second caller waits up to lockWaitMs (default 10s) and then
// gets 409 { error:"busy", busy:{route, heldMs} }. A request whose client
// deadline (epoch ms, sent by sapctl) has already passed is not started
// (408 "expired"), so a timed-out client never leaves a stale batch behind.
//
// Design notes learned during the spike:
//   - SAP wrapper objects do their own threading; calling them ON the Swing EDT
//     deadlocks. So EDT is OFF by default. Only Frame.paintAll() needs the EDT.
//   - openConnection("name") returns null; auto-login via conn= arg hangs.
//     The supported path is: user double-clicks a Logon Pad entry once.
//   - Robot screen-capture only sees the primary display and is occluded by
//     other windows. Frame.paintAll() renders the component tree directly, so
//     it is occlusion- and multi-monitor-independent.

var PORT  = Number(java.lang.System.getProperty("sapdaemon.port", "18765"));  // override only for tests
var BIND  = "127.0.0.1";
var TOKEN_PATH = java.lang.System.getProperty("user.home") + "/.sap-daemon/token";
var CACHE_DIR  = java.lang.System.getProperty("user.home") + "/Library/Caches/sap-daemon";
var LOG   = CACHE_DIR + "/daemon.log";
var SHOT_TTL_MS = 60 * 60 * 1000;   // screenshots older than 1h get swept
var SWEEP_EVERY_MS = 10 * 60 * 1000;

var ServerSocket   = java.net.ServerSocket;
var InetAddress    = java.net.InetAddress;
var Runnable       = java.lang.Runnable;
var Thread         = java.lang.Thread;
var SwingUtilities = javax.swing.SwingUtilities;
var File           = java.io.File;

function ts() { return new java.util.Date().toString(); }

function log(msg) {
  try {
    var fw = new java.io.FileWriter(LOG, true);
    fw.write(ts() + " | " + msg + "\n");
    fw.close();
  } catch (e) {}
}

function readToken() {
  try {
    var f = new File(TOKEN_PATH);
    if (!f.exists()) return null;
    var s = new java.util.Scanner(f, "UTF-8");
    try { return s.hasNext() ? String(s.next()).trim() : null; }
    finally { s.close(); }
  } catch (e) { return null; }
}

var EXPECTED_TOKEN = readToken();

// ---- request gate (one SAP-touching request at a time) ----
// SAP GUI for Java does not serialize our HTTP handler threads: two batches
// sent at once interleave their steps on the same screen. The gate makes the
// daemon process one request at a time.
var GATE = new java.util.concurrent.Semaphore(1, true);
var GATE_INFO = null;                 // { route, since } of the current holder
var DEFAULT_LOCK_WAIT_MS = 10000;

function nowMs() { return java.lang.System.currentTimeMillis(); }

function gateBusyInfo() {
  var g = GATE_INFO;
  return g ? { route: g.route, heldMs: nowMs() - g.since } : null;
}

// Returns null when acquired, or an error object for the caller.
function enterGate(route, body) {
  var wait = (body.lockWaitMs != null) ? Number(body.lockWaitMs) : DEFAULT_LOCK_WAIT_MS;
  if (body.deadline != null) wait = Math.min(wait, Number(body.deadline) - nowMs());
  if (wait < 0) wait = 0;
  if (!GATE.tryAcquire(wait, java.util.concurrent.TimeUnit.MILLISECONDS)) {
    return { code: 409, text: "Conflict",
             body: { ok: false, error: "busy", busy: gateBusyInfo() } };
  }
  if (body.deadline != null && nowMs() > Number(body.deadline)) {
    GATE.release();
    return { code: 408, text: "Request Timeout",
             body: { ok: false, error: "expired: client deadline passed before start" } };
  }
  GATE_INFO = { route: route, since: nowMs() };
  return null;
}

function leaveGate() { GATE_INFO = null; GATE.release(); }

// ---- EDT helper (only used for Swing paint) ----
function runOnEDT(fn) {
  var box = { value: undefined, err: null };
  var r = new Runnable({ run: function() { try { box.value = fn(); } catch (e) { box.err = e; } } });
  if (SwingUtilities.isEventDispatchThread()) r.run();
  else SwingUtilities.invokeAndWait(r);
  if (box.err) throw box.err;
  return box.value;
}

// ---- target resolution ----
// A target is a (connection, session) pair. Identify it by index (con/ses) or
// by name (system substring / window-title substring). resolveTarget returns
// {con, ses, prefix} where prefix = "/app/con[c]/ses[s]".
function listTargets() {
  var out = [];
  var conns = application.getConnections();
  for (var c = 0; c < conns.getLength(); c++) {
    var conn = conns.elementAt(c);
    var sessions = conn.getSessions();
    for (var s = 0; s < sessions.getLength(); s++) {
      var ses = sessions.elementAt(s);
      var t = { con: c, ses: s, prefix: "/app/con[" + c + "]/ses[" + s + "]" };
      try {
        var info = ses.info;
        t.system = String(info.getSystemName());
        t.client = String(info.getClient());
        t.user = String(info.getUser());
        t.tcode = String(info.getTransaction());
      } catch (e) { t.infoErr = String(e); }
      // window titles + count (popups stack as wnd[0], wnd[1], ...)
      t.windows = [];
      for (var w = 0; w < 8; w++) {
        try {
          var wnd = ses.findById("wnd[" + w + "]");
          if (wnd == null) break;
          t.windows.push(String(wnd.getText()));
        } catch (e) { break; }
      }
      out.push(t);
    }
  }
  return out;
}

function resolveTarget(opts) {
  opts = opts || {};
  // explicit index wins
  if (opts.con != null || opts.ses != null) {
    var c = opts.con || 0, s = opts.ses || 0;
    return { con: c, ses: s, prefix: "/app/con[" + c + "]/ses[" + s + "]" };
  }
  // name-based: match against system name or any window title
  if (opts.system != null || opts.match != null) {
    var targets = listTargets();
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      if (opts.system != null && t.system && t.system.indexOf(opts.system) >= 0) return t;
      if (opts.match != null) {
        for (var w = 0; w < t.windows.length; w++) {
          if (t.windows[w].indexOf(opts.match) >= 0) return t;
        }
      }
    }
    throw new java.lang.RuntimeException("no target matches system=" + opts.system + " match=" + opts.match);
  }
  // default
  return { con: 0, ses: 0, prefix: "/app/con[0]/ses[0]" };
}

function session(idx) {
  return application.findById("/app/con[0]/ses[" + (idx || 0) + "]");
}

// ---- snapshot (recursive UI walk) ----
function snapshot(comp, depth, maxDepth) {
  if (depth > maxDepth) return { _truncated: true };
  var node = { id: String(comp.getId()), type: String(comp.getType()), name: String(comp.getName()) };
  try { var t = comp.getText(); if (t != null) node.text = String(t); } catch (e) {}
  try {
    if (comp.isContainerType && comp.isContainerType()) {
      var kids = comp.getChildren();
      if (kids != null) {
        var len = kids.getLength();
        node.children = [];
        for (var i = 0; i < Math.min(len, 200); i++) {
          node.children.push(snapshot(kids.elementAt(i), depth + 1, maxDepth));
        }
        if (len > 200) node._dropped = len - 200;
      }
    }
  } catch (e) { node._err = String(e); }
  return node;
}

// ---- screenshot via Frame.paintAll (occlusion-independent) ----
// enlarge (default true): temporarily grow a small SAP window so the capture is
// large/legible, then restore. setSize/setBounds do NOT change z-order or focus
// (verified) — the window does NOT come to front, so the user's other work is
// undisturbed. paintAll renders the component tree regardless of occlusion.
var ENLARGE_W = 1600, ENLARGE_H = 1000;
var ENLARGE_RELAYOUT_MS = 600;     // SAP relayouts its working pane async on resize
var ENLARGE_OFFSCREEN_X = 30000;   // move off-screen during enlarge so it's invisible

function screenshot(path, match, enlarge) {
  var Window        = java.awt.Window;
  var BufferedImage = java.awt.image.BufferedImage;
  var ImageIO       = javax.imageio.ImageIO;

  var target = null, origBounds = null;

  // step 1 (EDT): locate the window; if it's the small main window, move it
  // OFF-SCREEN and enlarge. Doing the resize off-screen means the user never
  // sees the window grow/shrink; setBounds does NOT change z-order/focus, so the
  // window does not come to front.
  runOnEDT(function() {
    // Window.getWindows() includes Frames AND Dialogs. SAP modal popups are
    // SAPDialog (a java.awt.Dialog), which Frame.getFrames() does NOT return —
    // so matching only Frames misses every modal. Scan all windows.
    var wins = Window.getWindows();
    for (var i = 0; i < wins.length; i++) {
      var f = wins[i];
      if (!f.isShowing()) continue;
      var title = ""; try { title = String(f.getTitle()); } catch (e) {}  // Window base has no getTitle
      var cls = String(f.getClass().getName());
      var isSap = cls.indexOf("SAPFrame") >= 0 || cls.indexOf("SAPDialog") >= 0;
      if (match && title.indexOf(match) >= 0) { target = f; break; }
      if (!match && isSap) {
        if (target == null || (f.getWidth() * f.getHeight()) > (target.getWidth() * target.getHeight())) target = f;
      }
    }
    if (target == null) throw new java.lang.RuntimeException("no matching SAP window (match=" + match + ")");
    // Enlarge ONLY the main window (SAPFrame). SAP modals/dialogs are
    // fixed-layout: growing them doesn't reflow content, it just pads the
    // capture with whitespace (issue #2). The main window's working pane does
    // reflow, so enlarge is useful there.
    var isFrame = String(target.getClass().getName()).indexOf("SAPFrame") >= 0;
    if (enlarge !== false && isFrame && (target.getWidth() < ENLARGE_W || target.getHeight() < ENLARGE_H)) {
      origBounds = target.getBounds();
      var ew = Math.max(ENLARGE_W, target.getWidth()), eh = Math.max(ENLARGE_H, target.getHeight());
      target.setBounds(ENLARGE_OFFSCREEN_X, origBounds.y, ew, eh);  // off-screen + enlarged, atomic
      target.validate();
    }
  });

  // step 2: let SAP process the resize (relayout the working pane) before
  // painting — otherwise the content stays small inside a large canvas.
  if (origBounds != null) { try { Thread.sleep(ENLARGE_RELAYOUT_MS); } catch (e) {} }

  // step 3 (EDT): paint the (now enlarged) component tree to PNG.
  var result = runOnEDT(function() {
    var w = target.getWidth(), h = target.getHeight();
    var img = new BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB);
    var g = img.createGraphics();
    target.paintAll(g);
    g.dispose();
    new File(CACHE_DIR).mkdirs();
    ImageIO.write(img, "png", new File(path));
    var tt = ""; try { tt = String(target.getTitle()); } catch (e) {}
    return { ok: true, path: path, w: w, h: h, title: tt, enlarged: (origBounds != null) };
  });

  // step 4 (EDT): restore original size.
  if (origBounds != null) {
    runOnEDT(function() { try { target.setBounds(origBounds); target.validate(); } catch (e) {} });
  }
  return result;
}

// ---- transact: declarative multi-step driver ----
// step kinds:
//   { tcode: "MM03" }                              → /n<tcode> + Enter
//   { set: "wnd[0]/usr/ctxtRMMG1-MATNR", to: "X" } → field.setText
//   { vkey: 0, wnd: 0 }                            → window.sendVKey
//   { tab: "wnd[0]/usr/tabsTABSPR1/tabpSP02" }     → tab.select
//   { selectRows: "wnd[1]/usr/tblXXX", rows: [0] } → table row select (others off)
//   { readGrid: "wnd[0]/usr/cntlGRID1/shellcont/shell", columns?: [...],
//     allowBlankColumns?: [...], keyColumns?: [...], totalRow?: "last",
//     sumColumns?: [...], verify?: true }      → whole grid, settle-checked
//   { select: "wnd[0]/usr/chkX", value: true }     → checkbox/radio setSelected
//   { press: "wnd[1]/tbar[0]/btn[0]" }             → button.press
//   { read: "wnd[0]/usr/ctxtX" }                   → returns getText
//   { sleep: 500 }                                 → Thread.sleep(ms)
//   { snapshot: "wnd[0]/usr", maxDepth: 4 }        → subtree snapshot
//   { screenshot: true, match?: "...", path?: "...", enlarge?: false }
function abs(id, prefix) {
  if (id.indexOf("/app/") === 0) return id;       // already absolute
  return (prefix || "/app/con[0]/ses[0]") + "/" + id;
}

// ---- readGrid: read a whole ALV grid (GuiGridView) without lazy-load gaps ----
// SAP sends grid rows to the front end only around the visible window, so a
// cell read right after scrolling can come back empty before the data arrives.
// readGrid scrolls one visible page at a time, waits until the session is idle,
// and accepts a page only when two reads in a row are identical and every
// cell is filled. A blank cell cannot be told apart from a cell that has not
// arrived yet, so by default no blank is accepted; the caller names the
// columns that may be legitimately blank (allowBlankColumns) and a row that
// is blank in every column is never accepted. It never guesses: pages that do
// not settle are reported (complete:false, unresolved/mismatches) instead of
// filled in. A fixed sleep alone cannot prove a page is loaded.
function jget(obj, name) {
  var cap = name.charAt(0).toUpperCase() + name.substring(1);
  if (typeof obj["get" + cap] === "function") return obj["get" + cap]();
  if (typeof obj["is" + cap] === "function") return obj["is" + cap]();
  return obj[name];
}

function toJsList(coll) {
  if (coll == null) return [];
  var out = [], i;
  if (typeof coll.getLength === "function") {
    for (i = 0; i < coll.getLength(); i++) out.push(String(coll.elementAt(i)));
  } else if (typeof coll.size === "function") {
    for (i = 0; i < coll.size(); i++) out.push(String(coll.get(i)));
  } else if (coll.length != null) {
    for (i = 0; i < coll.length; i++) out.push(String(coll[i]));
  }
  return out;
}

// Wait until the SAP session reports not busy. Returns false when the session
// object has no busy flag (then only the settle check guards the read).
function waitIdle(sess, untilMs) {
  var probe;
  try { probe = jget(sess, "busy"); } catch (e) { return false; }
  if (probe == null) return false;
  while (String(jget(sess, "busy")) === "true") {
    if (nowMs() > untilMs) throw new java.lang.RuntimeException("timeout: session stayed busy");
    Thread.sleep(50);
  }
  return true;
}

function readRows(grid, from, to, columns) {
  var rows = [];
  for (var r = from; r < to; r++) {
    var row = [];
    for (var c = 0; c < columns.length; c++) {
      var v = grid.getCellValue(r, columns[c]);
      row.push(v == null ? "" : String(v));
    }
    rows.push(row);
  }
  return rows;
}

function sameRows(a, b) {
  if (a == null || b == null || a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) {
    for (var j = 0; j < a[i].length; j++) if (a[i][j] !== b[i][j]) return false;
  }
  return true;
}

function isBlank(v) { return String(v).replace(/^\s+|\s+$/g, "") === ""; }

// Cells that are blank but not allowed to be. In the total row (skipRow) only
// the "row is not blank everywhere" rule applies: its key columns are usually
// empty, but a total row with no value at all has not arrived.
function missingRequired(rows, from, columns, allowBlank, skipRow) {
  var miss = [];
  for (var i = 0; i < rows.length; i++) {
    var isTotal = (from + i === skipRow);
    var filled = 0;
    for (var c = 0; c < columns.length; c++) {
      if (!isBlank(rows[i][c])) { filled++; continue; }
      if (!isTotal && allowBlank.indexOf(columns[c]) < 0) miss.push({ row: from + i, column: columns[c] });
    }
    if (filled === 0) miss.push({ row: from + i, reason: "empty row" });
  }
  return miss;
}

// Parse a shown amount into an exact java.math.BigDecimal.
// Returns null for a blank cell and false for text that is not a number.
function parseAmount(v, decimalSep) {
  var t = String(v).replace(/\s/g, "");
  if (t === "") return null;
  var neg = false;
  if (t.charAt(t.length - 1) === "-") { neg = true; t = t.substring(0, t.length - 1); }
  if (t.charAt(0) === "-") { neg = true; t = t.substring(1); }
  var group = decimalSep === "," ? "." : ",";
  t = t.split(group).join("");
  if (decimalSep === ",") t = t.replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(t)) return false;
  var n = new java.math.BigDecimal(t);
  return neg ? n.negate() : n;
}

function readGrid(step, sess, prefix, deadline) {
  var started = nowMs();
  var timeoutMs = step.timeoutMs != null ? Number(step.timeoutMs) : 120000;
  var until = started + timeoutMs;
  if (deadline != null) until = Math.min(until, Number(deadline));
  var settleMs = step.settleMs != null ? Number(step.settleMs) : 150;
  var maxRetries = step.maxRetries != null ? Number(step.maxRetries) : 8;
  var maxRows = step.maxRows != null ? Number(step.maxRows) : 20000;

  var grid = application.findById(abs(step.readGrid, prefix));
  if (grid == null) throw new java.lang.RuntimeException("grid not found: " + step.readGrid);
  var rowCount = Number(jget(grid, "rowCount"));
  if (!(rowCount >= 0)) throw new java.lang.RuntimeException("grid has no rowCount: " + step.readGrid);
  if (rowCount > maxRows) throw new java.lang.RuntimeException("grid has " + rowCount + " rows > maxRows " + maxRows + "; narrow the query or raise maxRows");
  var visible = Number(jget(grid, "visibleRowCount"));
  var page = Number(step.pageSize || visible || 10);
  if (visible > 0 && page > visible) page = visible;   // never read past the loaded window
  if (!(page >= 1)) page = 1;
  var columns = step.columns ? step.columns.slice(0) : toJsList(jget(grid, "columnOrder"));
  if (columns.length === 0) throw new java.lang.RuntimeException("no columns: pass columns:[...] (grid columnOrder unavailable)");
  var allowBlank = step.allowBlankColumns || [];
  for (var q = 0; q < allowBlank.length; q++) {
    if (columns.indexOf(allowBlank[q]) < 0) throw new java.lang.RuntimeException("allowBlankColumns not in columns: " + allowBlank[q]);
  }
  var tIdx = null;
  if (step.totalRow != null) {
    tIdx = step.totalRow === "first" ? 0 : (step.totalRow === "last" ? rowCount - 1 : Number(step.totalRow));
    if (!(tIdx >= 0 && tIdx < rowCount)) throw new java.lang.RuntimeException("totalRow out of range: " + step.totalRow);
  }
  var origFirst = null;
  try { origFirst = Number(jget(grid, "firstVisibleRow")); } catch (e) {}

  var stats = { pages: 0, rereads: 0, busyFlag: null };
  var unresolved = [], timedOut = false;

  function passRead() {
    var all = [];
    for (var start = 0; start < rowCount; start += page) {
      var end = Math.min(start + page, rowCount);
      grid.setFirstVisibleRow(start);
      var prev = null, cur = null, ok = false;
      for (var attempt = 0; attempt <= maxRetries; attempt++) {
        if (nowMs() > until) { timedOut = true; break; }
        var hasBusy = waitIdle(sess, until);
        if (stats.busyFlag == null) stats.busyFlag = hasBusy;
        Thread.sleep(settleMs * (attempt === 0 ? 1 : Math.min(attempt, 4)));
        cur = readRows(grid, start, end, columns);
        if (attempt > 0) stats.rereads++;
        if (nowMs() > until) { timedOut = true; break; }   // a read that ends late does not count
        if (sameRows(prev, cur) && missingRequired(cur, start, columns, allowBlank, tIdx).length === 0) { ok = true; break; }
        prev = cur;
      }
      stats.pages++;
      if (cur == null) cur = readRows(grid, start, end, columns);
      if (!ok) {
        var miss = missingRequired(cur, start, columns, allowBlank, tIdx);
        if (miss.length === 0) miss = [{ rows: [start, end - 1], reason: "page did not settle" }];
        unresolved = unresolved.concat(miss);
      }
      all = all.concat(cur);
      if (timedOut) break;
    }
    return all;
  }

  var rows = passRead();
  var mismatches = [];
  if (step.verify !== false && !timedOut && rows.length === rowCount) {
    var unresolvedFirst = unresolved;
    unresolved = [];
    var second = passRead();
    for (var i = 0; i < rows.length && i < second.length; i++) {
      for (var j = 0; j < columns.length; j++) {
        if (rows[i][j] !== second[i][j]) mismatches.push({ row: i, column: columns[j], first: rows[i][j], second: second[i][j] });
      }
    }
    unresolved = unresolvedFirst.concat(unresolved);
  }

  if (origFirst != null && step.restoreScroll !== false) {
    try { grid.setFirstVisibleRow(origFirst); } catch (e) {}
  }

  // optional checks: duplicate keys and a total row
  var dupKeys = [];
  if (step.keyColumns) {
    var seen = Object.create(null), kidx = [];
    for (var k = 0; k < step.keyColumns.length; k++) kidx.push(columns.indexOf(step.keyColumns[k]));
    for (var r = 0; r < rows.length; r++) {
      var key = [];
      for (var m = 0; m < kidx.length; m++) key.push(kidx[m] >= 0 ? rows[r][kidx[m]] : "");
      var ks = key.join("\u0001");
      if (seen[ks] !== undefined) { if (dupKeys.length < 50) dupKeys.push({ key: key, rows: [seen[ks], r] }); }
      else seen[ks] = r;
    }
  }
  var totals = null, totalsOk = true;
  if (tIdx != null && step.sumColumns && rows.length === rowCount) {
    var dec = step.decimalSep || ".";
    totals = { totalRowIndex: tIdx, columns: {} };
    for (var s2 = 0; s2 < step.sumColumns.length; s2++) {
      var col = step.sumColumns[s2], ci = columns.indexOf(col), bad = 0;
      var sum = java.math.BigDecimal.ZERO;
      if (ci < 0) throw new java.lang.RuntimeException("sumColumns not in columns: " + col);
      for (var r2 = 0; r2 < rows.length; r2++) {
        if (r2 === tIdx) continue;
        var n = parseAmount(rows[r2][ci], dec);
        if (n === null) continue;
        if (n === false) { bad++; continue; }
        sum = sum.add(n);
      }
      var tv = parseAmount(rows[tIdx][ci], dec);
      // exact decimal comparison (no tolerance, no floating point)
      var match = (tv !== null && tv !== false && bad === 0 && sum.compareTo(tv) === 0);
      if (!match) totalsOk = false;
      totals.columns[col] = { sumOfRows: String(sum.toPlainString()), totalRowValue: rows[tIdx][ci],
                              unparsable: bad, match: match };
    }
  }

  if (nowMs() > until) timedOut = true;
  var blankCounts = {};
  for (var b = 0; b < columns.length; b++) {
    var nb = 0;
    for (var r3 = 0; r3 < rows.length; r3++) if (r3 !== tIdx && isBlank(rows[r3][b])) nb++;
    blankCounts[columns[b]] = nb;
  }
  var complete = !timedOut && rows.length === rowCount && unresolved.length === 0 && mismatches.length === 0 && totalsOk;
  return { readGrid: step.readGrid, complete: complete, rowCount: rowCount, readRows: rows.length,
           pageSize: page, columns: columns, rows: rows,
           unresolved: unresolved.slice(0, 200), mismatches: mismatches.slice(0, 200),
           duplicateKeys: dupKeys, totals: totals, timedOut: timedOut, blankCounts: blankCounts,
           stats: { pages: stats.pages, rereads: stats.rereads, sessionBusyFlag: stats.busyFlag,
                    ms: nowMs() - started } };
}

function runStep(step, tgt) {
  var prefix = tgt.prefix;
  if (step.tcode != null) {
    var s = application.findById(prefix);
    var raw = String(step.tcode).replace(/^\s+|\s+$/g, "");
    var tc = (raw.substring(0, 2).toLowerCase() === "/n" ? raw.substring(2) : raw).toUpperCase();
    var go = function() {
      s.findById("wnd[0]/tbar[0]/okcd").setText("/n" + tc);
      s.findById("wnd[0]").sendVKey(0);
    };
    go();
    var now = String(s.info.getTransaction());
    if (now.toUpperCase() !== tc) {
      // First tcode right after attach can silently no-op (BUG-5); retry once.
      try { Thread.sleep(300); } catch (e) {}
      go();
      now = String(s.info.getTransaction());
    }
    return { tcode: tc, now: now, ok: (now.toUpperCase() === tc) };
  }
  if (step.set != null) {
    var f = application.findById(abs(step.set, prefix));
    f.setText(String(step.to));
    return { set: step.set, value: String(f.getText()) };
  }
  if (step.vkey != null) {
    var wid = "wnd[" + (step.wnd || 0) + "]";
    application.findById(abs(wid, prefix)).sendVKey(step.vkey);
    return { vkey: step.vkey };
  }
  if (step.tab != null) {
    application.findById(abs(step.tab, prefix)).select();
    return { tab: step.tab };
  }
  if (step.selectRows != null) {
    var t = application.findById(abs(step.selectRows, prefix));
    var rows = t.getRows();
    var want = {}; for (var i = 0; i < step.rows.length; i++) want[step.rows[i]] = true;
    for (var j = 0; j < rows.getLength(); j++) rows.elementAt(j).setSelected(!!want[j]);
    return { selectRows: step.selectRows, selected: step.rows };
  }
  if (step.readGrid != null) {
    return readGrid(step, application.findById(prefix), prefix, tgt.deadline);
  }
  if (step.press != null) {
    application.findById(abs(step.press, prefix)).press();
    return { press: step.press };
  }
  if (step.select != null) {                 // checkbox / radio toggle
    var c = application.findById(abs(step.select, prefix));
    c.setSelected(step.value !== false);      // value omitted → true
    return { select: step.select, selected: (step.value !== false) };
  }
  if (step.read != null) {
    var r = application.findById(abs(step.read, prefix));
    var val = (step.read.indexOf("sbar") >= 0)
      ? (String(r.getMessageType()) + ":" + String(r.getText()))   // status bar: type+text
      : String(r.getText());
    return { read: step.read, value: val };
  }
  if (step.sleep != null) {
    Thread.sleep(step.sleep);
    return { slept: step.sleep };
  }
  if (step.snapshot != null) {
    var comp = application.findById(abs(step.snapshot, prefix));
    return { snapshot: snapshot(comp, 0, step.maxDepth || 6) };
  }
  if (step.screenshot != null) {
    var p = step.path || (CACHE_DIR + "/transact-" + java.lang.System.nanoTime() + ".png");
    // screenshot matches by window title; default to the target's active window
    // title. step.wnd pins a specific window index (e.g. modal popup wnd[1]).
    var m = step.match;
    if (m == null) {
      if (step.wnd != null) {
        try { m = String(application.findById(prefix + "/wnd[" + step.wnd + "]").getText()); } catch (e) {}
      } else {
        var tlist = listTargets();
        for (var k = 0; k < tlist.length; k++) {
          if (tlist[k].con === tgt.con && tlist[k].ses === tgt.ses && tlist[k].windows.length > 0) {
            m = tlist[k].windows[tlist[k].windows.length - 1]; break;
          }
        }
      }
    }
    return screenshot(p, m, step.enlarge);
  }
  return { error: "unknown step", step: step };
}

// ---- HTTP plumbing ----
function readBody(br, contentLength) {
  if (contentLength <= 0) return "";
  var buf = java.lang.reflect.Array.newInstance(java.lang.Character.TYPE, contentLength);
  var read = 0;
  while (read < contentLength) {
    var r = br.read(buf, read, contentLength - read);
    if (r < 0) break;
    read += r;
  }
  return String(new java.lang.String(buf, 0, read));
}

function sendJSON(pw, code, codeText, obj) {
  var body = JSON.stringify(obj);
  var bodyBytes = body.getBytes("UTF-8");
  pw.print("HTTP/1.1 " + code + " " + codeText + "\r\n");
  pw.print("Content-Type: application/json; charset=utf-8\r\n");
  pw.print("Content-Length: " + bodyBytes.length + "\r\n");
  pw.print("Connection: close\r\n\r\n");
  pw.print(body);
  pw.flush();
}

function handle(sock) {
  var gated = false;
  var br = new java.io.BufferedReader(new java.io.InputStreamReader(sock.getInputStream(), "UTF-8"));
  var pw = new java.io.PrintWriter(new java.io.OutputStreamWriter(sock.getOutputStream(), "UTF-8"));
  try {
    var requestLine = br.readLine();
    if (requestLine == null) { sock.close(); return; }
    var parts = String(requestLine).split(" ");
    var method = parts[0], path = parts[1];
    var contentLength = 0, token = null;
    while (true) {
      var h = br.readLine();
      if (h == null || String(h).length() === 0) break;
      var hs = String(h);
      var low = hs.toLowerCase();
      if (low.indexOf("content-length:") === 0) contentLength = parseInt(hs.substring(15).trim());
      else if (low.indexOf("x-token:") === 0) token = hs.substring(8).trim();
    }
    var bodyStr = contentLength > 0 ? readBody(br, contentLength) : "";
    var bodyJson = {};
    if (bodyStr.length > 0) { try { bodyJson = JSON.parse(bodyStr); } catch (e) {} }

    // auth (health is open so monitoring can ping without token)
    if (path !== "/health" && EXPECTED_TOKEN != null && token !== EXPECTED_TOKEN) {
      log("AUTH FAIL " + method + " " + path);
      sendJSON(pw, 401, "Unauthorized", { ok: false, error: "bad or missing X-Token" });
      sock.close();
      return;
    }

    log("req " + method + " " + path + " bodyLen=" + bodyStr.length);

    if (path !== "/health") {
      var gateErr = enterGate(path, bodyJson);
      if (gateErr) {
        log("gate " + gateErr.code + " " + path);
        sendJSON(pw, gateErr.code, gateErr.text, gateErr.body);
        return;
      }
      gated = true;
    }

    if (method === "GET" && path === "/health") {
      var conns = -1;
      try { conns = application.getConnections().getLength(); } catch (e) {}
      sendJSON(pw, 200, "OK", { ok: true, ts: ts(), conns: conns, port: PORT,
                                version: application.getMajorVersion() + "." + application.getMinorVersion(),
                                busy: gateBusyInfo() });

    } else if ((method === "GET" || method === "POST") && path === "/targets") {
      try {
        sendJSON(pw, 200, "OK", { ok: true, targets: listTargets() });
      } catch (e) {
        sendJSON(pw, 500, "Error", { ok: false, error: String(e) });
      }

    } else if (method === "POST" && path === "/exec") {
      var script = bodyJson.script || "";
      var useEDT = bodyJson.edt === true;   // default OFF
      try {
        var tgt = resolveTarget(bodyJson);
        // expose target helpers to the script scope:
        //   T    = target path prefix string ("/app/con[c]/ses[s]")
        //   sess = the session wrapper object
        var T = tgt.prefix;
        var sess = application.findById(T);
        var fn = function() { return eval(script); };
        var value = useEDT ? runOnEDT(fn) : fn();
        sendJSON(pw, 200, "OK", { ok: true, target: { con: tgt.con, ses: tgt.ses },
                                  value: (value === undefined ? null : String(value)) });
      } catch (e) {
        sendJSON(pw, 500, "Error", { ok: false, error: String(e) });
      }

    } else if (method === "POST" && path === "/snapshot") {
      try {
        var tgt2 = resolveTarget(bodyJson);
        // id defaults to the target's root; relative ids get the target prefix
        var startId = bodyJson.id ? abs(bodyJson.id, tgt2.prefix) : tgt2.prefix;
        var maxDepth = bodyJson.maxDepth || 10;
        var comp = application.findById(startId);
        if (comp == null) throw new java.lang.RuntimeException("not found: " + startId);
        sendJSON(pw, 200, "OK", { ok: true, target: { con: tgt2.con, ses: tgt2.ses },
                                  tree: snapshot(comp, 0, maxDepth) });
      } catch (e) {
        sendJSON(pw, 500, "Error", { ok: false, error: String(e) });
      }

    } else if (method === "POST" && path === "/screenshot") {
      try {
        var p = bodyJson.path || (CACHE_DIR + "/shot-" + java.lang.System.nanoTime() + ".png");
        var m = bodyJson.match;
        // No explicit title → target the resolved (or default) session's window.
        // wnd given → that window index; otherwise the active/topmost window, so
        // modal popups (wnd[1]+) are captured instead of the main window beneath.
        if (m == null) {
          var tgt3 = resolveTarget(bodyJson);
          if (bodyJson.wnd != null) {
            try { m = String(application.findById(tgt3.prefix + "/wnd[" + bodyJson.wnd + "]").getText()); } catch (e0) {}
          } else {
            var tl = listTargets();
            for (var z = 0; z < tl.length; z++) {
              if (tl[z].con === tgt3.con && tl[z].ses === tgt3.ses && tl[z].windows.length > 0) {
                m = tl[z].windows[tl[z].windows.length - 1]; break;
              }
            }
          }
        }
        sendJSON(pw, 200, "OK", screenshot(p, m, bodyJson.enlarge));
      } catch (e) {
        sendJSON(pw, 500, "Error", { ok: false, error: String(e) });
      }

    } else if (method === "POST" && path === "/transact") {
      var results = [];
      try {
        var tgt4 = resolveTarget(bodyJson);
        tgt4.deadline = bodyJson.deadline;
        var steps = bodyJson.steps || [];
        for (var i = 0; i < steps.length; i++) {
          if (bodyJson.deadline != null && nowMs() > Number(bodyJson.deadline)) {
            // The client already gave up; do not run the rest of the batch.
            results.push({ error: "stopped: client deadline passed", step: steps[i] });
            sendJSON(pw, 200, "OK", { ok: false, target: { con: tgt4.con, ses: tgt4.ses },
                                      results: results, error: "stopped before step " + i + ": client deadline passed" });
            return;
          }
          try {
            results.push(runStep(steps[i], tgt4));
          } catch (se) {
            // Stop the batch on first failure (don't act on a wrong screen);
            // return the results gathered so far + which step failed.
            results.push({ error: String(se), step: steps[i] });
            sendJSON(pw, 200, "OK", { ok: false, target: { con: tgt4.con, ses: tgt4.ses },
                                      results: results, error: "step failed: " + String(se) });
            sock.close();
            return;
          }
        }
        sendJSON(pw, 200, "OK", { ok: true, target: { con: tgt4.con, ses: tgt4.ses }, results: results });
      } catch (e) {
        sendJSON(pw, 500, "Error", { ok: false, error: String(e), results: results, partial: true });
      }

    } else {
      sendJSON(pw, 404, "Not Found", { ok: false, error: "unknown route " + method + " " + path });
    }
  } catch (e) {
    log("handle err: " + e);
    try { sendJSON(pw, 500, "Error", { ok: false, error: String(e) }); } catch (e2) {}
  } finally {
    if (gated) leaveGate();
    try { sock.close(); } catch (e) {}
  }
}

// ---- dismiss SAP's "script finished" popup ----
// SAP GUI for Java pops a modal titled "스크립팅" ("스크립트 실행이 완료되었습니다")
// whenever an -f script returns. It can't be disabled — it fires even for an
// empty script and no settings flag controls it. So we dismiss it: while the
// dialog is present, bring SAP frontmost and press Return (its default OK
// button). AXPress on the Swing button does NOT work, but the default-button
// keystroke does. Polls ~9s and only acts while the dialog exists, so it won't
// steal focus afterward. Requires macOS Automation permission for the launcher
// app (granted once on first run).
function dismissFinishDialogs() {
  var as =
    'repeat 30 times\n' +
    '  set hit to false\n' +
    '  try\n' +
    '    tell application "System Events"\n' +
    '      repeat with proc in (every application process whose name contains "SAPGUI")\n' +
    '        repeat with w in (every window of proc)\n' +
    '          if (name of w) is "스크립팅" then set hit to true\n' +
    '        end repeat\n' +
    '        if hit then set frontmost of proc to true\n' +
    '      end repeat\n' +
    '      if hit then\n' +
    '        delay 0.1\n' +
    '        key code 36\n' +
    '      end if\n' +
    '    end tell\n' +
    '  end try\n' +
    '  delay 0.3\n' +
    'end repeat\n';
  new Thread(new Runnable({ run: function() {
    try { new java.lang.ProcessBuilder(["osascript", "-e", as]).start().waitFor(); }
    catch (e) { log("dismiss err: " + e); }
  }}), "sap-daemon-dismiss").start();
}

// ---- accept loop ----
function acceptLoop(srv) {
  log("accept loop start");
  while (true) {
    try {
      var sock = srv.accept();
      new Thread(new Runnable({ run: function() { handle(sock); } }), "sap-daemon-handler").start();
    } catch (e) { log("accept err: " + e); }
  }
}

// ---- housekeeping: sweep old screenshots ----
function startSweeper() {
  new Thread(new Runnable({ run: function() {
    while (true) {
      try {
        var dir = new File(CACHE_DIR);
        if (dir.exists()) {
          var files = dir.listFiles();
          var cutoff = java.lang.System.currentTimeMillis() - SHOT_TTL_MS;
          for (var i = 0; i < files.length; i++) {
            var f = files[i];
            if (String(f.getName()).toLowerCase().endsWith(".png") && f.lastModified() < cutoff) f.delete();
          }
        }
        Thread.sleep(SWEEP_EVERY_MS);
      } catch (e) { try { Thread.sleep(SWEEP_EVERY_MS); } catch (e2) {} }
    }
  }}), "sap-daemon-sweeper").start();
}

// ---- boot ----
new File(CACHE_DIR).mkdirs();
log("=== sap-daemon v2 starting (auth=" + (EXPECTED_TOKEN != null) + ") ===");
var server = null;
try {
  server = new ServerSocket(PORT, 50, InetAddress.getByName(BIND));
  log("bound on " + BIND + ":" + PORT);
} catch (e) {
  // Another SAP instance already owns the daemon port. Do NOT throw — throwing
  // pops a SAP scripting error dialog. Just skip the daemon: this SAP window
  // works normally, and the existing daemon already covers every connection
  // and session via multi-target, so a second daemon is unnecessary.
  log("port " + PORT + " already in use — skipping daemon (another SAP instance owns it): " + e);
  server = null;
}

// Always auto-dismiss SAP's "script finished" popup (fires whether or not we
// bound the port — the -f script returns in both cases).
if (java.lang.System.getProperty("sapdaemon.noDismiss") == null) dismissFinishDialogs();

if (server != null) {
  startSweeper();
  // Run the accept loop on a NON-daemon background thread and let the -f script
  // return immediately. Blocking the -f script thread interferes with SAP's
  // startup/UI (the login form becomes briefly unclickable), so we must return.
  // setDaemon(false) keeps the JVM (and thus the daemon) alive after return.
  var t = new Thread(new Runnable({ run: function() { acceptLoop(server); } }), "sap-daemon");
  t.setDaemon(false);
  t.start();
  log("daemon ready (background thread)");
}
// else: port already owned by another SAP instance's daemon — just return.
