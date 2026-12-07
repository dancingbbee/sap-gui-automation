"""Runs the real sap-daemon.js in Nashorn (jjs, Java 8) against fake SAP
objects (tests/fixtures/fake_sap.js) and drives it through sapctl.

Skipped when no Java 8 jjs is found. Set JJS=/path/to/jjs to choose one.
"""
from pathlib import Path
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import zipfile

ROOT = Path(__file__).parents[1]
RUNTIME = ROOT / "runtime"
FIXTURE = Path(__file__).parent / "fixtures" / "fake_sap.js"
GRID = "wnd[0]/usr/grid"
COLS = ["VBELN", "MATNR", "MAKTX", "KWMENG"]


def _find_jjs():
    if os.environ.get("JJS"):
        return os.environ["JJS"]
    try:
        home = subprocess.run(["/usr/libexec/java_home", "-v", "1.8"], capture_output=True,
                              text=True, timeout=10).stdout.strip()
        if home and os.path.exists(os.path.join(home, "bin", "jjs")):
            return os.path.join(home, "bin", "jjs")
    except Exception:
        pass
    return None


JJS = _find_jjs()


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _rows(n, blank_qty=()):
    rows = []
    for i in range(n):
        rows.append(["%010d" % (100 + i // 3), "%018d" % (5000 + i), "제품 %d" % i,
                     "" if i in blank_qty else "%d.000" % (i + 1)])
    return rows


@unittest.skipUnless(JJS, "Java 8 jjs (Nashorn) not found")
class DaemonGridTests(unittest.TestCase):
    def start(self, scenario):
        self.home = tempfile.mkdtemp(prefix="sapd-home-")
        os.makedirs(os.path.join(self.home, ".sap-daemon"))
        with open(os.path.join(self.home, ".sap-daemon", "token"), "w") as f:
            f.write("test-token")
        self.port = _free_port()
        runner = os.path.join(self.home, "run.js")
        with open(runner, "w") as f:
            f.write("load(%s); load(%s);\n" % (json.dumps(str(FIXTURE)),
                                             json.dumps(str(RUNTIME / "sap-daemon.js"))))
        self.proc = subprocess.Popen(
            [JJS, "-J-Duser.home=" + self.home, "-J-Dsapdaemon.port=%d" % self.port,
             "-J-Dsapdaemon.noDismiss=1", "-J-Dfake.scenario=" + json.dumps(scenario), runner],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop)
        for _ in range(100):
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/health" % self.port, timeout=1).read()
                return
            except Exception:
                time.sleep(0.1)
        self.fail("daemon did not start: %s" % self.proc.stdout.read(2000))

    def stop(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.home, ignore_errors=True)

    def sapctl(self, *args, timeout=60):
        env = dict(os.environ, HOME=self.home, SAP_DAEMON_PORT=str(self.port))
        r = subprocess.run([sys.executable, str(RUNTIME / "sapctl"), "--timeout", "30"] + list(args),
                           capture_output=True, text=True, env=env, timeout=timeout)
        return r.returncode, json.loads(r.stdout)

    # ---- grid reading -------------------------------------------------
    def test_lazy_rows_are_waited_for_with_busy_flag(self):
        rows = _rows(113)
        self.start({"columns": COLS, "rows": rows, "visible": 20, "loadMs": 120, "busyFlag": True})
        code, out = self.sapctl("read-grid", "--id", GRID)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["complete"])
        self.assertEqual(out["readRows"], 113)
        self.assertEqual(out["rows"], rows)            # last 4 rows included, no blanks
        self.assertTrue(out["stats"]["sessionBusyFlag"])

    def test_without_busy_flag_blank_cells_force_a_wait(self):
        rows = _rows(60)
        self.start({"columns": COLS, "rows": rows, "visible": 15, "loadMs": 400})
        code, out = self.sapctl("read-grid", "--id", GRID)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["complete"])
        self.assertEqual(out["rows"], rows)
        self.assertFalse(out["stats"]["sessionBusyFlag"])

    def test_fixture_reproduces_the_reported_gap(self):
        # The old way (scroll, then read at once) gets blanks: this is the SR's bug.
        self.start({"columns": COLS, "rows": _rows(113), "visible": 20, "loadMs": 300})
        code, out = self.sapctl("exec", "var g=application.findById(T+'/wnd[0]/usr/grid');"
                                "g.setFirstVisibleRow(100); '['+g.getCellValue(110,'MATNR')+']'")
        self.assertEqual(out["value"], "[]")

    def test_rows_blank_in_every_column_are_never_complete(self):
        # R1-1: even when every column may be blank, a fully blank row is
        # treated as not loaded, so stable blank reads cannot pass.
        self.start({"columns": COLS, "rows": _rows(3), "visible": 10, "neverLoad": [0, 1, 2]})
        code, out = self.sapctl("read-grid", "--id", GRID, "--allow-blank", ",".join(COLS))
        self.assertNotEqual(code, 0)
        self.assertFalse(out["complete"])
        self.assertIn({"row": 0, "reason": "empty row"}, out["unresolved"])

    def test_blank_in_a_column_not_allowed_blank_is_not_complete(self):
        rows = _rows(8, blank_qty={4})
        self.start({"columns": COLS, "rows": rows, "visible": 10})
        code, out = self.sapctl("read-grid", "--id", GRID)
        self.assertNotEqual(code, 0)
        self.assertIn({"row": 4, "column": "KWMENG"}, out["unresolved"])

    def test_read_that_ends_after_the_time_limit_does_not_count(self):
        # R1-3
        self.start({"columns": COLS, "rows": _rows(3), "visible": 10})
        code, body = self._post("/transact", {"steps": [{"readGrid": GRID, "timeoutMs": 250,
                                                         "settleMs": 150, "verify": False}]})
        res = body["results"][0]
        self.assertTrue(res["timedOut"])
        self.assertFalse(res["complete"])

    def test_legitimate_blank_cells_are_kept_blank(self):
        rows = _rows(40, blank_qty={5, 33})
        self.start({"columns": COLS, "rows": rows, "visible": 10, "loadMs": 80, "busyFlag": True})
        code, out = self.sapctl("read-grid", "--id", GRID, "--allow-blank", "KWMENG")
        self.assertEqual(code, 0, out)
        self.assertTrue(out["complete"])
        self.assertEqual(out["blankCounts"]["KWMENG"], 2)
        self.assertEqual(out["rows"][5][3], "")
        self.assertEqual(out["rows"][33][3], "")

    def test_rows_that_never_load_are_reported_not_filled(self):
        rows = _rows(30)
        self.start({"columns": COLS, "rows": rows, "visible": 10, "loadMs": 0, "neverLoad": [27]})
        code, out = self.sapctl("read-grid", "--id", GRID,
                                "-o", os.path.join(self.home, "out.xlsx"))
        self.assertNotEqual(code, 0)
        self.assertFalse(out["complete"])
        self.assertIn({"row": 27, "column": "MATNR"}, out["unresolved"])
        self.assertIsNone(out["saved"])                 # incomplete read is not saved
        self.assertFalse(os.path.exists(os.path.join(self.home, "out.xlsx")))

    def test_total_row_and_duplicate_keys(self):
        rows = [["%010d" % i, "M%d" % (i % 4), "x", "1,000.5"] for i in range(9)]
        rows[8] = ["%010d" % 3, "M3", "x", "1,000.5"]            # duplicate key (VBELN,MATNR)
        total = ["", "", "합계", "9,004.50"]
        self.start({"columns": COLS, "rows": rows + [total], "visible": 4, "loadMs": 30, "busyFlag": True})
        code, out = self.sapctl("read-grid", "--id", GRID, "--keys", "VBELN,MATNR",
                                "--total-row", "last", "--sum", "KWMENG")
        self.assertTrue(out["totals"]["columns"]["KWMENG"]["match"], out["totals"])
        self.assertEqual(out["duplicateKeys"], [{"key": ["0000000003", "M3"], "rows": [3, 8]}])
        # a wrong total makes the read incomplete
        self.stop_and_restart_with_total(rows, ["", "", "합계", "9,999.00"])

    def test_total_compare_is_exact_and_keys_are_plain_strings(self):
        # R1-6: a 0.5 gap on a large total must not pass; R1-5: a key named
        # like an object property is not a duplicate.
        rows = [["toString", "M1", "x", "999,999,999.5"]]
        self.start({"columns": COLS, "rows": rows + [["", "", "합계", "1,000,000,000.0"]], "visible": 5})
        code, out = self.sapctl("read-grid", "--id", GRID, "--keys", "VBELN",
                                "--total-row", "last", "--sum", "KWMENG")
        self.assertFalse(out["totals"]["columns"]["KWMENG"]["match"])
        self.assertFalse(out["complete"])
        self.assertEqual(out["duplicateKeys"], [])

    def test_blank_total_row_is_not_complete(self):
        # R2-1: the total row skips key-column checks but must not be blank everywhere.
        self.start({"columns": COLS, "rows": _rows(1) + [["", "", "", ""]], "visible": 5,
                    "neverLoad": [1]})
        code, out = self.sapctl("read-grid", "--id", GRID, "--total-row", "last")
        self.assertNotEqual(code, 0)
        self.assertIn({"row": 1, "reason": "empty row"}, out["unresolved"])

    def test_large_totals_are_compared_exactly(self):
        # R2-2: 1000 x 999,999,999.99 must equal 999,999,999,990.00 exactly,
        # and a total off by 1 at 2^53 must not match.
        rows = [["%010d" % i, "M", "x", "999,999,999.99"] for i in range(1000)]
        self.start({"columns": COLS, "rows": rows + [["", "", "합계", "999,999,999,990.00"]],
                    "visible": 200})
        code, out = self.sapctl("read-grid", "--id", GRID, "--total-row", "last", "--sum", "KWMENG",
                                "--no-verify", timeout=120)
        self.assertTrue(out["totals"]["columns"]["KWMENG"]["match"], out["totals"])
        self.stop()
        rows = [["A", "M", "x", "9007199254740992"]]
        self.start({"columns": COLS, "rows": rows + [["", "", "합계", "9007199254740993"]], "visible": 5})
        code, out = self.sapctl("read-grid", "--id", GRID, "--total-row", "last", "--sum", "KWMENG")
        self.assertFalse(out["totals"]["columns"]["KWMENG"]["match"])

    def stop_and_restart_with_total(self, rows, total):
        self.stop()
        self.start({"columns": COLS, "rows": rows + [total], "visible": 4, "loadMs": 0})
        code, out = self.sapctl("read-grid", "--id", GRID, "--total-row", "last", "--sum", "KWMENG")
        self.assertNotEqual(code, 0)
        self.assertFalse(out["complete"])
        self.assertFalse(out["totals"]["columns"]["KWMENG"]["match"])

    def test_save_xlsx_keeps_leading_zeros_and_refuses_overwrite(self):
        rows = _rows(12)
        self.start({"columns": COLS, "rows": rows, "visible": 5, "loadMs": 20, "busyFlag": True})
        target = os.path.join(self.home, "export", "po.xlsx")
        code, out = self.sapctl("read-grid", "--id", GRID, "-o", target)
        self.assertEqual(code, 0, out)
        with zipfile.ZipFile(target) as z:
            sheet = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
        self.assertIn("0000000100", sheet)
        self.assertIn("제품 11", sheet)
        code, out = self.sapctl("read-grid", "--id", GRID, "-o", target)
        self.assertNotEqual(code, 0)
        self.assertIn("file exists", out["error"])
        code, out = self.sapctl("read-grid", "--id", GRID, "-o", target, "--overwrite")
        self.assertEqual(code, 0, out)

    def test_row_limit(self):
        self.start({"columns": COLS, "rows": _rows(50), "visible": 10})
        code, out = self.sapctl("read-grid", "--id", GRID, "--max-rows", "20")
        self.assertNotEqual(code, 0)
        self.assertIn("maxRows", json.dumps(out))

    # ---- one request at a time ---------------------------------------
    def _post(self, path, body, timeout=30):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path),
                                     data=json.dumps(body).encode(), method="POST")
        req.add_header("X-Token", "test-token")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_second_request_waits_or_gets_busy(self):
        self.start({"columns": COLS, "rows": _rows(5)})
        first = {}
        t = threading.Thread(target=lambda: first.update(
            r=self._post("/transact", {"steps": [{"sleep": 1500}]})))
        t.start()
        time.sleep(0.3)
        code, body = self._post("/transact", {"steps": [{"sleep": 1}], "lockWaitMs": 200})
        self.assertEqual(code, 409)
        self.assertEqual(body["error"], "busy")
        self.assertEqual(body["busy"]["route"], "/transact")
        health = json.loads(urllib.request.urlopen("http://127.0.0.1:%d/health" % self.port).read())
        self.assertIsNotNone(health["busy"])
        code, body = self._post("/transact", {"steps": [{"sleep": 1}], "lockWaitMs": 5000})
        self.assertEqual(code, 200)                    # waited for the first, then ran
        t.join()
        self.assertEqual(first["r"][0], 200)

    def test_expired_deadline_is_not_started(self):
        self.start({"columns": COLS, "rows": _rows(5)})
        code, body = self._post("/transact", {"steps": [{"sleep": 1}],
                                              "deadline": int(time.time() * 1000) - 1000})
        self.assertEqual(code, 408)

    def test_batch_stops_when_client_gave_up(self):
        self.start({"columns": COLS, "rows": _rows(5)})
        dl = int(time.time() * 1000) + 300
        code, body = self._post("/transact", {"steps": [{"sleep": 600}, {"sleep": 1}], "deadline": dl})
        self.assertFalse(body["ok"])
        self.assertIn("client deadline", body["error"])
        self.assertEqual(len(body["results"]), 2)
        self.assertIn("stopped", body["results"][1]["error"])



class GridExportTests(unittest.TestCase):
    def test_no_overwrite_even_if_file_appears_during_write(self):
        # R1-4: another writer creates the file after our existence check.
        sys.path.insert(0, str(RUNTIME))
        import grid_export
        from unittest import mock
        d = tempfile.mkdtemp(prefix="grid-export-")
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        target = os.path.join(d, "out.csv")
        real = grid_export._write_csv

        def racing(path, columns, rows):
            real(path, columns, rows)
            with open(target, "w") as f:
                f.write("other")

        with mock.patch.object(grid_export, "_write_csv", racing):
            with self.assertRaises(FileExistsError):
                grid_export.write_table(target, ["A"], [["1"]])
        with open(target) as f:
            self.assertEqual(f.read(), "other")
        self.assertEqual([n for n in os.listdir(d) if n.startswith(".grid-")], [])

    def test_failed_publish_leaves_no_placeholder(self):
        # R2-3
        sys.path.insert(0, str(RUNTIME))
        import grid_export
        from unittest import mock
        d = tempfile.mkdtemp(prefix="grid-export-")
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        target = os.path.join(d, "out.csv")
        with mock.patch.object(grid_export.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                grid_export.write_table(target, ["A"], [["1"]])
        self.assertEqual(os.listdir(d), [])
        grid_export.write_table(target, ["A"], [["1"]])   # retry works
        self.assertTrue(os.path.exists(target))

    def test_csv_has_bom_and_korean(self):
        sys.path.insert(0, str(RUNTIME))
        import grid_export
        d = tempfile.mkdtemp(prefix="grid-export-")
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        p = grid_export.write_table(os.path.join(d, "a.csv"), ["코드", "이름"], [["007", "제품, 가"]])
        with open(p, "rb") as f:
            raw = f.read()
        self.assertTrue(raw.startswith(b"\xef\xbb\xbf"))
        self.assertIn('007,"제품, 가"', raw.decode("utf-8-sig"))


if __name__ == "__main__":
    unittest.main()
