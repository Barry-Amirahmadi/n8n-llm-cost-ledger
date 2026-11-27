// Tests of the command line tool, run as a real child process, against saved files and against a mock n8n API.
//   node --test tests/cli.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../tools/make_executions.mjs';
import { buildLedger } from '../src/ledger.js';
import { startMock } from './mock_n8n.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const CLI = path.join(root, 'bin', 'n8n-llm-ledger.mjs');
const PRICES_RAW = JSON.parse(readFileSync(path.join(root, 'prices.example.json'), 'utf8'));
const G = generate({ prices: PRICES_RAW });
const KEY = 'synthetic-test-key-not-a-real-key';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ledger-cli-'));
let n = 0;
const outDir = () => path.join(tmp, 'out' + ++n);
const samplesFile = (name) => path.join(root, 'samples', name);
const AGG = Object.keys(G.truth.totals);

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}
const readLedger = (dir) => JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
const mockOpts = () => ({ apiKey: KEY, executions: G.executions, workflows: G.workflows });
const sameTotals = (ledger) => { for (const k of AGG) assert.equal(ledger.totals[k], G.truth.totals[k], 'totals.' + k); };
const FIXED = ['--generated-at', '2026-11-27T00:00:00Z'];

test('file mode: writes six files and the totals equal the ground truth', async () => {
  const out = outDir();
  const r = await run(['--file', samplesFile('executions.json'), '--workflows', samplesFile('workflows.json'), '--out', out, ...FIXED]);
  assert.equal(r.code, 0, r.stderr);
  for (const f of ['ledger.json', 'executions.csv', 'by-client.csv', 'by-workflow.csv', 'by-model.csv', 'report.html']) assert.ok(existsSync(path.join(out, f)), f);
  const ledger = readLedger(out);
  sameTotals(ledger);
  assert.equal(ledger.generatedAt, '2026-11-27T00:00:00.000Z');
  const csv = readFileSync(path.join(out, 'executions.csv'), 'utf8');
  assert.equal(csv.trimEnd().split('\r\n').length, 1 + G.truth.counts.executionsWithLlm);
  const byClient = readFileSync(path.join(out, 'by-client.csv'), 'utf8').trimEnd().split('\r\n');
  assert.equal(byClient.length, 1 + Object.keys(G.truth.byClient).length);
  const html = readFileSync(path.join(out, 'report.html'), 'utf8');
  assert.match(html, /Content-Security-Policy/);
  assert.ok(!/<script/i.test(html), 'static report has no script');
  assert.match(r.stdout, /Read 2000 executions; 1900 ran an LLM/);
  assert.match(r.stdout, /example prices/);
});

test('file mode is deterministic: two runs write identical bytes', async () => {
  const a = outDir();
  const b = outDir();
  const args = ['--file', samplesFile('executions.json'), '--workflows', samplesFile('workflows.json'), ...FIXED];
  assert.equal((await run([...args, '--out', a])).code, 0);
  assert.equal((await run([...args, '--out', b])).code, 0);
  for (const f of ['ledger.json', 'executions.csv', 'by-client.csv', 'by-workflow.csv', 'by-model.csv', 'report.html']) {
    assert.equal(readFileSync(path.join(a, f), 'utf8'), readFileSync(path.join(b, f), 'utf8'), f);
  }
});

test('API mode: pages through the mock, GET only, key only in the header, same numbers as the file', async () => {
  const mock = await startMock(mockOpts());
  try {
    const out = outDir();
    const r = await run(['--base-url', mock.url, '--page-size', '100', '--out', out, ...FIXED], { N8N_API_KEY: KEY });
    assert.equal(r.code, 0, r.stderr);
    sameTotals(readLedger(out));
    assert.equal(mock.log.length, 21, 'one workflows page plus 20 execution pages of 100'); // 2,000 executions
    assert.ok(mock.log.every((x) => x.method === 'GET'), 'only GET');
    assert.ok(mock.log.every((x) => x.keyHeader === KEY), 'key header on every request');
    assert.ok(mock.log.every((x) => !x.hasBody), 'no request body');
    assert.ok(mock.log.every((x) => !JSON.stringify(x.query).includes(KEY)), 'key never in a query string');
    const exReqs = mock.log.filter((x) => x.path === '/api/v1/executions');
    assert.equal(exReqs.length, 20);
    assert.ok(exReqs.every((x) => x.query.includeData === 'true' && x.query.limit === '100'));
    assert.ok(mock.log.some((x) => x.path === '/api/v1/workflows'));
    assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'key not printed');
    const files = ['ledger.json', 'executions.csv', 'report.html'].map((f) => readFileSync(path.join(out, f), 'utf8')).join('');
    assert.ok(!files.includes(KEY), 'key not written to any output file');
    // identical to file mode, byte for byte
    const fileOut = outDir();
    await run(['--file', samplesFile('executions.json'), '--workflows', samplesFile('workflows.json'), '--out', fileOut, ...FIXED]);
    assert.equal(readFileSync(path.join(out, 'ledger.json'), 'utf8'), readFileSync(path.join(fileOut, 'ledger.json'), 'utf8'));
  } finally { await mock.close(); }
});

test('API mode: 429 with Retry-After is waited out and retried', async () => {
  const mock = await startMock({ ...mockOpts(), rateLimitFirst: 3 });
  try {
    const r = await run(['--base-url', mock.url, '--out', outDir(), '--retry-wait-ms', '1', ...FIXED], { N8N_API_KEY: KEY });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(mock.log.filter((x) => x.path === '/api/v1/executions').length, 20 + 3);
  } finally { await mock.close(); }
});

test('API mode: pages that overlap are de-duplicated', async () => {
  const mock = await startMock({ ...mockOpts(), overlap: 7 });
  try {
    const out = outDir();
    const r = await run(['--base-url', mock.url, '--out', out, ...FIXED], { N8N_API_KEY: KEY });
    assert.equal(r.code, 0, r.stderr);
    const ledger = readLedger(out);
    assert.equal(ledger.summary.duplicatesDropped, 19 * 7);
    sameTotals(ledger);
  } finally { await mock.close(); }
});

test('API mode: --since and --until give the same answer whether or not the server honours the date filters', async () => {
  const since = '2026-10-10';
  const until = '2026-10-20';
  const want = buildLedger({ executions: G.executions, workflows: G.workflows, prices: PRICES_RAW, since, until, generatedAt: '2026-11-27T00:00:00.000Z' });
  const rawInWindow = G.executions.filter((e) => Date.parse(e.startedAt) >= Date.parse(since) && Date.parse(e.startedAt) < Date.parse(until)).length;
  assert.equal(want.summary.executionsScanned, rawInWindow);
  for (const honor of [true, false]) {
    const mock = await startMock({ ...mockOpts(), honorDateFilters: honor });
    try {
      const out = outDir();
      const r = await run(['--base-url', mock.url, '--since', since, '--until', until, '--out', out, ...FIXED], { N8N_API_KEY: KEY });
      assert.equal(r.code, 0, r.stderr);
      const got = readLedger(out);
      assert.equal(got.summary.executionsScanned, rawInWindow, 'honor=' + honor);
      for (const k of AGG) assert.equal(got.totals[k], want.totals[k], `honor=${honor} totals.${k}`);
      const sent = mock.log.filter((x) => x.path === '/api/v1/executions');
      assert.ok(sent.every((x) => x.query.startedAfter && x.query.startedBefore), 'filters sent to the server');
    } finally { await mock.close(); }
  }
});

test('API mode: stops paging once a whole page is older than --since', async () => {
  const mock = await startMock({ ...mockOpts(), honorDateFilters: false });
  try {
    const r = await run(['--base-url', mock.url, '--since', '2026-10-25', '--page-size', '50', '--out', outDir(), ...FIXED], { N8N_API_KEY: KEY });
    assert.equal(r.code, 0, r.stderr);
    const pages = mock.log.filter((x) => x.path === '/api/v1/executions').length;
    assert.ok(pages < 40, 'paged only as far as needed: ' + pages + ' of 40');
  } finally { await mock.close(); }
});

test('API mode: a wrong key fails with a clear message and never echoes the key', async () => {
  const mock = await startMock(mockOpts());
  try {
    const r = await run(['--base-url', mock.url, '--out', outDir()], { N8N_API_KEY: 'wrong-key-value-123' });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /HTTP 401/);
    assert.match(r.stderr, /execution:list/);
    assert.ok(!r.stderr.includes('wrong-key-value-123') && !r.stdout.includes('wrong-key-value-123'));
  } finally { await mock.close(); }
});

test('the key is refused on the command line, and the value is not echoed', async () => {
  for (const flag of [['--api-key', 'secret-abc-123'], ['--api-key=secret-abc-123'], ['--token', 'secret-abc-123']]) {
    const r = await run(['--base-url', 'https://n8n.example.com', ...flag]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /N8N_API_KEY/);
    assert.ok(!r.stderr.includes('secret-abc-123') && !r.stdout.includes('secret-abc-123'));
  }
  const none = await run(['--base-url', 'https://n8n.example.com']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /N8N_API_KEY/);
});

test('a redirect is not followed, so the key cannot be forwarded to another host', async () => {
  const other = await startMock({ ...mockOpts() });
  const mock = await startMock({ ...mockOpts(), redirectTo: other.url + '/api/v1/executions' });
  try {
    const r = await run(['--base-url', mock.url, '--out', outDir()], { N8N_API_KEY: KEY });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /redirect/);
    assert.equal(other.log.length, 0, 'the second host received nothing');
    assert.equal(mock.log.length, 1, 'only one request was made');
  } finally { await mock.close(); await other.close(); }
});

test('a server that repeats its cursor does not trap the tool in a loop', async () => {
  const mock = await startMock({ ...mockOpts(), loopCursor: true });
  try {
    const r = await run(['--base-url', mock.url, '--out', outDir()], { N8N_API_KEY: KEY });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /same page cursor/);
  } finally { await mock.close(); }
});

test('--max-pages stops early and says so in the output', async () => {
  const mock = await startMock(mockOpts());
  try {
    const out = outDir();
    const r = await run(['--base-url', mock.url, '--max-pages', '3', '--page-size', '100', '--out', out, ...FIXED], { N8N_API_KEY: KEY });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /stopped after 3 pages/);
    assert.equal(readLedger(out).summary.executionsScanned, 300);
  } finally { await mock.close(); }
});

test('server errors that never recover end with a non-zero exit, not a partial ledger', async () => {
  const mock = await startMock({ ...mockOpts(), alwaysStatus: 503 });
  try {
    const out = outDir();
    const r = await run(['--base-url', mock.url, '--out', out, '--retry-wait-ms', '1'], { N8N_API_KEY: KEY });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /HTTP 503/);
    assert.ok(!existsSync(path.join(out, 'ledger.json')));
  } finally { await mock.close(); }
});

test('plain http to another computer is refused before any connection', async () => {
  const r = await run(['--base-url', 'http://192.0.2.1:5678', '--out', outDir()], { N8N_API_KEY: KEY });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unencrypted/);
  const creds = await run(['--base-url', 'https://user:pw@n8n.example.com'], { N8N_API_KEY: KEY });
  assert.equal(creds.code, 2);
});

test('wrong command lines exit 2 with a message', async () => {
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['--bogus'])).code, 2);
  assert.equal((await run(['--file', samplesFile('executions.json'), '--base-url', 'https://x.example'])).code, 2);
  assert.equal((await run(['--file', path.join(tmp, 'does-not-exist.json')])).code, 2);
  assert.equal((await run(['--file', samplesFile('executions.json'), '--since', 'not-a-date'])).code, 2);
  assert.equal((await run(['--file', samplesFile('executions.json'), '--page-size', '0', '--base-url', 'x'])).code, 2);
  const bad = path.join(tmp, 'bad.json');
  writeFileSync(bad, '{not json');
  const r = await run(['--file', bad]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal((await run(['--help'])).code, 0);
});

test('file mode with a client map and prices file', async () => {
  const map = path.join(tmp, 'map.json');
  writeFileSync(map, JSON.stringify({ workflowName: { 'Shared summariser': 'Shared costs' } }));
  const out = outDir();
  const r = await run(['--file', samplesFile('executions.json'), '--workflows', samplesFile('workflows.json'), '--client-map', map, '--default-client', 'nobody', '--out', out, ...FIXED]);
  assert.equal(r.code, 0, r.stderr);
  const clients = readLedger(out).byClient.map((c) => c.client).sort();
  assert.deepEqual(clients, ['Alder Dental', 'Birch Logistics', 'Cedar Realty', 'Shared costs']);
  const doubled = path.join(tmp, 'prices-doubled.json');
  const p = JSON.parse(JSON.stringify(PRICES_RAW));
  for (const m of Object.values(p.models)) { m.input *= 2; m.output *= 2; }
  p.example = false;
  writeFileSync(doubled, JSON.stringify(p));
  const out2 = outDir();
  await run(['--file', samplesFile('executions.json'), '--workflows', samplesFile('workflows.json'), '--prices', doubled, '--out', out2, ...FIXED]);
  const l2 = readLedger(out2);
  assert.equal(l2.totals.costReportedNano, G.truth.totals.costReportedNano * 2);
  assert.equal(l2.config.priceTable.example, false);
});
