// Page logic. Reads files in the browser, builds the ledger with ledger.js and shows it with report.js.
// Nothing is sent anywhere; the page's Content-Security-Policy only allows loading its own files.
import { buildLedger, extractExecution, indexWorkflows, ledgerTables, normalizeList, normalizeModel } from './ledger.js';
import { toCsv } from './csv.js';
import { fmtInt, renderReportBody, renderReportHtml } from './report.js';

const $ = (id) => document.getElementById(id);
const MAX_BYTES = 400 * 1024 * 1024;

const state = {
  sources: new Map(), // file name -> raw executions
  workflows: null, // raw workflows list
  workflowsName: null,
  records: null, // extracted records, cleared when sources or workflows change
  aliases: {},
  currency: 'USD',
  notice: null,
  result: null,
  busy: 0,
  timer: null,
  css: null,
};

const begin = () => { state.busy++; };
const end = () => { state.busy = Math.max(0, state.busy - 1); };

function setStatus(msg, isError = false) {
  const el = $('load-status');
  el.textContent = msg;
  el.className = isError ? 'error' : 'muted';
}

// ------------------------------------------------------------------ price table
function addPriceRow(name = '', input = '', output = '') {
  const tr = document.createElement('tr');
  const cell = (cls, el) => { const td = document.createElement('td'); if (cls) td.className = cls; td.appendChild(el); return td; };
  const field = (type, cls, value, label) => {
    const i = document.createElement('input');
    i.type = type; i.className = cls; i.value = value; i.setAttribute('aria-label', label);
    if (type === 'number') { i.step = 'any'; i.min = '0'; i.inputMode = 'decimal'; }
    if (type === 'text') i.autocomplete = 'off';
    i.addEventListener('input', schedule);
    return i;
  };
  tr.appendChild(cell('', field('text', 'p-model', name, 'Model name')));
  tr.appendChild(cell('num', field('number', 'p-in', String(input), 'Input price per 1M tokens')));
  tr.appendChild(cell('num', field('number', 'p-out', String(output), 'Output price per 1M tokens')));
  const rm = document.createElement('button');
  rm.type = 'button'; rm.className = 'secondary'; rm.textContent = 'Remove';
  rm.addEventListener('click', () => { tr.remove(); schedule(); });
  tr.appendChild(cell('', rm));
  $('price-rows').appendChild(tr);
  return tr;
}

function setPrices(raw) {
  $('price-rows').textContent = '';
  const models = raw && typeof raw.models === 'object' && raw.models ? raw.models : {};
  for (const [name, p] of Object.entries(models)) addPriceRow(name, p?.input ?? '', p?.output ?? '');
  state.aliases = raw && typeof raw.aliases === 'object' && raw.aliases ? raw.aliases : {};
  state.currency = typeof raw?.currency === 'string' ? raw.currency : 'USD';
  state.notice = typeof raw?.notice === 'string' ? raw.notice : null;
  $('prices-checked').checked = raw?.example === false;
}

function readPrices() {
  const models = {};
  const seen = new Set();
  const dup = [];
  for (const tr of $('price-rows').querySelectorAll('tr')) {
    const name = tr.querySelector('.p-model').value.trim();
    const i = tr.querySelector('.p-in').value.trim();
    const o = tr.querySelector('.p-out').value.trim();
    if (name === '' && i === '' && o === '') continue;
    const key = normalizeModel(name);
    if (seen.has(key)) dup.push(name);
    seen.add(key);
    models[name] = { input: i === '' ? null : Number(i), output: o === '' ? null : Number(o) };
  }
  $('price-status').textContent = dup.length ? `Duplicate model name: ${dup.join(', ')}. The last row wins.` : '';
  return { currency: state.currency, example: !$('prices-checked').checked, notice: state.notice, models, aliases: state.aliases };
}

function updatePriceNotice() {
  const el = $('price-notice');
  const example = !$('prices-checked').checked;
  el.hidden = !example;
  el.textContent = example ? (state.notice || 'These prices are examples. Costs are not real until you replace them with prices you checked.') : '';
}

// ------------------------------------------------------------------ client rule and period
function readClientRule() {
  let rule = {};
  const text = $('client-map').value.trim();
  $('map-status').textContent = '';
  if (text) {
    try {
      const v = JSON.parse(text);
      if (v && typeof v === 'object' && !Array.isArray(v)) rule = { ...v };
      else $('map-status').textContent = 'The mapping must be a JSON object, so it is ignored.';
    } catch (e) {
      $('map-status').textContent = 'The mapping is not valid JSON, so it is ignored: ' + String(e.message).slice(0, 100);
    }
  }
  const prefix = $('tag-prefix').value;
  if (prefix !== '') rule.tagPrefix = prefix;
  const def = $('default-client').value.trim();
  if (def !== '') rule.defaultClient = def;
  return rule;
}
const dateBound = (id) => ($(id).value ? `${$(id).value}T00:00:00Z` : undefined);

// ------------------------------------------------------------------ compute and render
function schedule() {
  if (state.timer !== null) clearTimeout(state.timer);
  else begin();
  state.timer = setTimeout(() => {
    state.timer = null;
    try { compute(); } finally { end(); }
  }, 120);
}

function flush() {
  if (state.timer === null) return;
  clearTimeout(state.timer);
  state.timer = null;
  try { compute(); } finally { end(); }
}

function compute() {
  const prices = readPrices();
  updatePriceNotice();
  const executions = [];
  for (const list of state.sources.values()) for (const x of list) executions.push(x);
  if (executions.length === 0) {
    state.result = null;
    $('results').hidden = true;
    $('report').textContent = '';
    return;
  }
  if (!state.records) {
    const workflowsById = indexWorkflows(state.workflows);
    state.records = executions.map((x) => extractExecution(x, { workflowsById }));
  }
  const result = buildLedger({ records: state.records, workflows: state.workflows, prices, clientRule: readClientRule(), since: dateBound('since'), until: dateBound('until') });
  state.result = result;
  $('report').innerHTML = renderReportBody(result);
  $('result-line').textContent = `${fmtInt(result.summary.executionsScanned)} executions in the period, ${fmtInt(result.summary.executionsWithLlm)} ran an LLM${result.summary.duplicatesDropped ? `, ${fmtInt(result.summary.duplicatesDropped)} repeated ids counted once` : ''}.`;
  $('results').hidden = false;
}

// ------------------------------------------------------------------ files
function refreshFileList() {
  const ul = $('file-list');
  ul.textContent = '';
  for (const [name, list] of state.sources) {
    const li = document.createElement('li');
    li.textContent = `${name}: ${fmtInt(list.length)} executions`;
    ul.appendChild(li);
  }
  if (state.workflows) {
    const li = document.createElement('li');
    li.textContent = `${state.workflowsName}: ${fmtInt(state.workflows.length)} workflows`;
    ul.appendChild(li);
  }
}

async function readJson(file) {
  const text = await file.text();
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

async function loadExecutionFiles(fileList) {
  const files = [...fileList];
  if (files.length === 0) return;
  if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) {
    setStatus('These files add up to more than 400 MB. Use the command line tool for an export this large.', true);
    return;
  }
  begin();
  const problems = [];
  let added = 0;
  try {
    for (const f of files) {
      try {
        const list = normalizeList(await readJson(f));
        if (list.length === 0) problems.push(`${f.name}: no executions found (expected an array or {"data": [...]})`);
        else if (list.every((x) => x && typeof x === 'object' && Array.isArray(x.nodes) && !('workflowId' in x) && !('startedAt' in x))) problems.push(`${f.name}: this looks like a workflows file; use the workflows box`);
        else { state.sources.set(f.name, list); added += list.length; }
      } catch (e) {
        problems.push(`${f.name}: not valid JSON (${String(e.message).slice(0, 80)})`);
      }
    }
  } finally { end(); }
  state.records = null;
  refreshFileList();
  setStatus((added ? `Loaded ${fmtInt(added)} executions. ` : '') + problems.join(' '), problems.length > 0 && added === 0);
  schedule();
}

async function loadWorkflowFile(file) {
  if (!file) return;
  begin();
  try {
    const list = normalizeList(await readJson(file));
    if (list.length === 0) { setStatus(`${file.name}: no workflows found (expected an array or {"data": [...]})`, true); return; }
    state.workflows = list;
    state.workflowsName = file.name;
    state.records = null;
    refreshFileList();
    setStatus(`Loaded ${fmtInt(list.length)} workflows.`);
  } catch (e) {
    setStatus(`${file.name}: not valid JSON (${String(e.message).slice(0, 80)})`, true);
  } finally { end(); }
  schedule();
}

async function loadPricesFile(file) {
  if (!file) return;
  begin();
  try {
    const raw = await readJson(file);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.models !== 'object') throw new Error('expected {"models": {...}}');
    setPrices(raw);
    $('price-status').textContent = `Loaded prices from ${file.name}.`;
  } catch (e) {
    $('price-status').textContent = `${file.name}: ${String(e.message).slice(0, 100)}`;
  } finally { end(); }
  schedule();
}

async function loadSample() {
  begin();
  setStatus('Loading the synthetic sample...');
  try {
    const [ex, wf] = await Promise.all(['samples/executions.json', 'samples/workflows.json'].map(async (u) => {
      const r = await fetch(u);
      if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
      return r.json();
    }));
    state.sources = new Map([['sample executions (synthetic)', normalizeList(ex)]]);
    state.workflows = normalizeList(wf);
    state.workflowsName = 'sample workflows (synthetic)';
    state.records = null;
    refreshFileList();
    setStatus(`Loaded ${fmtInt(state.sources.get('sample executions (synthetic)').length)} synthetic executions.`);
  } catch (e) {
    setStatus('Could not load the sample: ' + String(e.message).slice(0, 100), true);
  } finally { end(); }
  schedule();
}

function clearAll() {
  state.sources = new Map();
  state.workflows = null;
  state.workflowsName = null;
  state.records = null;
  for (const id of ['exec-files', 'wf-file', 'prices-file']) $(id).value = '';
  refreshFileList();
  setStatus('');
  schedule();
}

// ------------------------------------------------------------------ exports
function exportText(kind) {
  const r = state.result;
  if (!r) return null;
  if (kind === 'json') return { name: 'ledger.json', type: 'application/json', text: JSON.stringify(r, null, 1) };
  if (kind === 'html') return { name: 'report.html', type: 'text/html', text: renderReportHtml(r, { css: state.css ?? '' }) };
  const t = ledgerTables(r)[kind];
  const names = { executions: 'executions.csv', byClient: 'by-client.csv', byWorkflow: 'by-workflow.csv', byModel: 'by-model.csv' };
  return { name: names[kind], type: 'text/csv', text: toCsv(t.columns, t.rows) };
}

function download({ name, type, text }) {
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------------ wiring
$('exec-files').addEventListener('change', (e) => loadExecutionFiles(e.target.files));
$('wf-file').addEventListener('change', (e) => loadWorkflowFile(e.target.files[0]));
$('prices-file').addEventListener('change', (e) => loadPricesFile(e.target.files[0]));
$('load-sample').addEventListener('click', loadSample);
$('clear-all').addEventListener('click', clearAll);
$('add-price').addEventListener('click', () => { addPriceRow().querySelector('.p-model').focus(); });
$('reset-prices').addEventListener('click', async () => {
  begin();
  try { await loadDefaultPrices(); $('price-status').textContent = 'Prices reset to the example values.'; } finally { end(); }
  schedule();
});
$('download-prices').addEventListener('click', () => {
  const p = readPrices();
  download({ name: 'prices.json', type: 'application/json', text: JSON.stringify({ ...p, per: '1M tokens' }, null, 2) });
});
$('prices-checked').addEventListener('change', schedule);
for (const id of ['tag-prefix', 'default-client', 'client-map', 'since', 'until']) $(id).addEventListener('input', schedule);
$('export-buttons').addEventListener('click', async (e) => {
  const kind = e.target?.dataset?.export;
  if (!kind) return;
  flush();
  if (kind === 'html' && state.css === null) await ensureCss();
  const out = exportText(kind);
  if (out) download(out);
});

const drop = $('step-load');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragging'); });
drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('dragging');
  loadExecutionFiles(e.dataTransfer.files);
});

async function ensureCss() {
  try {
    const parts = await Promise.all(['src/report.css'].map(async (u) => { const r = await fetch(u); return r.ok ? r.text() : ''; }));
    state.css = parts.join('\n');
  } catch { state.css = ''; }
}

async function loadDefaultPrices() {
  try {
    const r = await fetch('prices.example.json');
    setPrices(r.ok ? await r.json() : {});
  } catch { setPrices({}); }
}

await loadDefaultPrices();
await ensureCss();
updatePriceNotice();

// A small, stable handle for tests and for people who want the numbers from the console.
window.ledgerApp = {
  ready: true,
  isBusy: () => state.busy > 0,
  getReport: () => { flush(); return state.result; },
  getExport: (kind) => { flush(); return exportText(kind)?.text ?? null; },
  getPrices: () => readPrices(),
};
