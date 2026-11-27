// CSV writer with a spreadsheet formula-injection guard. Pure ES module (browser and Node).
// A cell whose text starts with = + - @ tab or CR gets a leading apostrophe so Excel, Sheets
// and LibreOffice show it as text instead of running it as a formula.

export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; // numbers are written as they are
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** columns: array of keys or {key, label}. rows: array of objects. Lines end with CRLF. */
export function toCsv(columns, rows) {
  const cols = columns.map((c) => (typeof c === 'string' ? { key: c, label: c } : c));
  const lines = [cols.map((c) => csvCell(c.label)).join(',')];
  for (const r of rows) lines.push(cols.map((c) => csvCell(r[c.key])).join(','));
  return lines.join('\r\n') + '\r\n';
}
