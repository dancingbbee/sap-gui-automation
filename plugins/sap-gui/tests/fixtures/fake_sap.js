// Fake SAP GUI scripting objects for tests. Loaded by jjs before sap-daemon.js.
// The grid imitates ALV lazy loading: after setFirstVisibleRow the rows of the
// new window stay blank until loadMs passes (and the session reports busy
// while loading, when busyFlag is on).
var SCEN = JSON.parse(String(java.lang.System.getProperty("fake.scenario", "{}")));

function now() { return java.lang.System.currentTimeMillis(); }

var grid = {
  rowCount: SCEN.rows.length,
  visibleRowCount: SCEN.visible || 10,
  firstVisibleRow: 0,
  _loaded: {},        // row -> epoch ms when it becomes readable
  getRowCount: function() { return this.rowCount; },
  getVisibleRowCount: function() { return this.visibleRowCount; },
  getFirstVisibleRow: function() { return this.firstVisibleRow; },
  getColumnOrder: function() { return SCEN.columns; },
  setFirstVisibleRow: function(r) {
    this.firstVisibleRow = r;
    var ready = now() + (SCEN.loadMs || 0);
    for (var i = r; i < Math.min(r + this.visibleRowCount, this.rowCount); i++) {
      if (this._loaded[i] == null) this._loaded[i] = ready;
    }
    if (SCEN.busyFlag) sess.busyUntil = ready;
  },
  getCellValue: function(r, col) {
    if (r < 0 || r >= this.rowCount) throw new java.lang.RuntimeException("row out of range " + r);
    var c = SCEN.columns.indexOf(String(col));
    if (c < 0) throw new java.lang.RuntimeException("no column " + col);
    if ((SCEN.neverLoad || []).indexOf(r) >= 0) return "";
    var t = this._loaded[r];
    if (t == null || now() < t) return "";       // not yet sent to the front end
    return SCEN.rows[r][c];
  }
};
if (SCEN.initialLoaded) grid.setFirstVisibleRow(0), grid._loaded = (function(){var o={};for(var i=0;i<grid.visibleRowCount;i++)o[i]=0;return o;})();

var sess = {
  busyUntil: 0,
  getBusy: function() { return SCEN.busyFlag ? (now() < this.busyUntil) : null; },
  info: { getSystemName: function() { return "FAK"; }, getClient: function() { return "100"; },
          getUser: function() { return "TEST"; }, getTransaction: function() { return "ZTEST"; } },
  findById: function(id) { return null; }
};

var application = {
  getConnections: function() {
    return { getLength: function() { return 1; }, elementAt: function() {
      return { getSessions: function() { return { getLength: function() { return 1; },
               elementAt: function() { return sess; } }; } }; } };
  },
  getMajorVersion: function() { return 8; },
  getMinorVersion: function() { return 10; },
  findById: function(id) {
    id = String(id);
    if (id === "/app/con[0]/ses[0]") return sess;
    if (id === "/app/con[0]/ses[0]/wnd[0]/usr/grid") return grid;
    return null;
  }
};
