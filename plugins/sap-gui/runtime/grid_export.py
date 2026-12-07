"""Write a grid read (columns + rows of strings) to .xlsx or .csv.

No third-party package: the .xlsx is a minimal Office Open XML file whose
cells are all text, so SAP keys keep their leading zeros ("0000123").
CSV is UTF-8 with BOM so Korean text opens correctly in Excel.
The target file is written to a temp file and renamed into place. Without
overwrite the name is first claimed with an exclusive create, which fails if
the file exists (even if another process created it a moment earlier).
"""
import csv
import os
import tempfile
import zipfile
from xml.sax.saxutils import escape


def _col_name(i):
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _clean(v):
    # XML 1.0 forbids most control characters; SAP text rarely has them.
    return "".join(ch for ch in str(v) if ch in "\t\n\r" or ord(ch) >= 32)


def _sheet_xml(columns, rows):
    widths = [len(str(c)) for c in columns]
    for r in rows:
        for j, v in enumerate(r[:len(widths)]):
            widths[j] = max(widths[j], len(str(v)))
    cols = "".join(
        '<col min="%d" max="%d" width="%d" customWidth="1"/>' % (j + 1, j + 1, min(max(w, 6) + 2, 60))
        for j, w in enumerate(widths))
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
           "<cols>%s</cols><sheetData>" % cols if cols else "<sheetData>"]
    for i, r in enumerate([columns] + list(rows)):
        cells = "".join(
            '<c r="%s%d" t="inlineStr" s="1"><is><t xml:space="preserve">%s</t></is></c>'
            % (_col_name(j), i + 1, escape(_clean(v))) for j, v in enumerate(r))
        out.append('<row r="%d">%s</row>' % (i + 1, cells))
    out.append("</sheetData></worksheet>")
    return "".join(out)


_STATIC = {
    "[Content_Types].xml":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        '</Types>',
    "_rels/.rels":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        '</Relationships>',
    "xl/workbook.xml":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="grid" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        '</Relationships>',
    # style 1 = number format 49 ("@", text) so Excel keeps cells as text on edit
    "xl/styles.xml":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
        '</styleSheet>',
}


def _write_xlsx(fh, columns, rows):
    with zipfile.ZipFile(fh, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in _STATIC.items():
            z.writestr(name, data)
        z.writestr("xl/worksheets/sheet1.xml", _sheet_xml(columns, rows))


def _write_csv(path, columns, rows):
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(columns)
        w.writerows(rows)


def write_table(path, columns, rows, overwrite=False):
    """Write columns+rows to path (.xlsx or .csv). Returns the absolute path."""
    path = os.path.abspath(path)
    ext = os.path.splitext(path)[1].lower()
    if ext not in (".xlsx", ".csv"):
        raise ValueError("output must end with .xlsx or .csv: %s" % path)
    if os.path.exists(path) and not overwrite:
        raise FileExistsError("file exists (use --overwrite): %s" % path)
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".grid-", suffix=ext, dir=d)
    os.close(fd)
    claimed = False
    try:
        if ext == ".xlsx":
            with open(tmp, "wb") as fh:
                _write_xlsx(fh, columns, rows)
        else:
            _write_csv(tmp, columns, rows)
        if not overwrite:
            # Claim the name atomically; fails if it appeared meanwhile, so a
            # file made by someone else is never replaced.
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            claimed = True
        os.replace(tmp, path)
    except BaseException:
        if claimed:   # remove our own empty placeholder so a retry can succeed
            try:
                os.unlink(path)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path
