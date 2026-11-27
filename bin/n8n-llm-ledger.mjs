#!/usr/bin/env node
// n8n LLM cost ledger, command line. Node 22 or later, no dependencies, no LLM calls.
// Reads execution data from a saved JSON file, or from an n8n instance with GET requests only,
// and writes a ledger as JSON, CSV and one static HTML file.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLedger, extractExecution, formatUsd, indexWorkflows, ledgerTables, normalizeList, parsePrices } from '../src/ledger.js';
import { toCsv } from '../src/csv.js';
import { renderReportHtml } from '../src/report.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const USAGE = `n8n-llm-ledger: LLM token cost per workflow and per client, from n8n execution data

Usage
  node bin/n8n-llm-ledger.mjs --file executions.json [options]
  N8N_API_KEY=<key> node bin/n8n-llm-ledger.mjs --base-url https://n8n.example.com [options]

Source (one of)
  --file <path>              executions saved from GET /api/v1/executions?includeData=true (repeatable)
  --base-url <url>           read from an n8n instance. GET requests only. The key comes from the
                             N8N_API_KEY environment variable and from nowhere else.
Options
  --workflows <path>         workflows JSON (file mode; with --base-url they are fetched)
  --prices <path>            price table (default: prices.example.json, which holds example values)
  --client-map <path>        client rule JSON (tagPrefix, defaultClient, workflowId, workflowName, tag)
  --tag-prefix <text>        workflow tag prefix that names the client (default "client:")
  --default-client <text>    client for workflows with no rule (default "untagged")
  --since <ISO date>         only executions started at or after this time
  --until <ISO date>         only executions started before this time
  --out <dir>                where to write the files (default ./n8n-ledger-out)
  --ignore-data-size-limit   ask n8n to return very large executions in full
  --page-size <n>            executions per request, 1 to 250 (default 100)
  --max-pages <n>            stop after this many pages (default 1000)
  --timeout-s <n>            per-request timeout in seconds (default 60)
  --retry-wait-ms <n>        wait before a retry when n8n sends no Retry-After (default 1000)
  --allow-insecure-http      allow http:// to a host that is not this computer
  --generated-at <ISO date>  stamp for the output (default: now)
  --help
Exit codes: 0 done, 1 failed while running, 2 wrong command line.
`;

const FLAGS = {
  file: 'list', 'base-url': 'str', workflows: 'str', prices: 'str', 'client-map': 'str', 'tag-prefix': 'str', 'default-client': 'str',
  since: 'str', until: 'str', out: 'str', 'ignore-data-size-limit': 'bool', 'page-size': 'int', 'max-pages': 'int', 'timeout-s': 'int',
  'retry-wait-ms': 'int', 'allow-insecure-http': 'bool', 'generated-at': 'str', help: 'bool',
};

export function parseArgs(argv) {
  const o = { file: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api-key' || a.startsWith('--api-key=') || a === '--key' || a.startsWith('--key=') || a === '--token' || a.startsWith('--token=')) {
      throw new CliError('The API key is never taken from the command line, because command lines are saved in shell history and process lists. Set the N8N_API_KEY environment variable instead.', 2);
    }
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m || !(m[1] in FLAGS)) throw new CliError(`Unknown argument: ${a.slice(0, 60)}\n\n${USAGE}`, 2);
    const kind = FLAGS[m[1]];
    if (kind === 'bool') {
      o[m[1]] = true;
      continue;
    }
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (v === undefined || (m[2] === undefined && /^--/.test(v))) throw new CliError(`--${m[1]} needs a value`, 2);
    if (kind === 'int') {
      if (!/^\d+$/.test(v)) throw new CliError(`--${m[1]} needs a whole number, got "${v.slice(0, 20)}"`, 2);
      o[m[1]] = Number(v);
    } else if (kind === 'list') o[m[1]].push(v);
    else o[m[1]] = v;
  }
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJsonFile(path, what) {
  let text;
  try {
    text = readFileSync(resolve(path), 'utf8');
  } catch (e) {
    throw new CliError(`Cannot read ${what} "${path}": ${e.code || e.message}`, 2);
  }
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw new CliError(`${what} "${path}" is not valid JSON: ${e.message}`, 2);
  }
}

function checkWindow(label, v) {
  if (v === undefined) return null;
  if (!Number.isFinite(Date.parse(v))) throw new CliError(`${label} "${v}" is not a date. Use a form like 2026-10-01 or 2026-10-01T00:00:00Z.`, 2);
  return new Date(v).toISOString();
}

// ------------------------------------------------------------------ n8n API, GET only
function apiBase(baseUrl, allowInsecure) {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new CliError('--base-url is not a URL. Use a form like https://n8n.example.com', 2);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new CliError('--base-url must start with https:// or http://', 2);
  if (u.username || u.password) throw new CliError('--base-url must not contain a user name or password', 2);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local && !allowInsecure) {
    throw new CliError('--base-url uses http:// to a host that is not this computer, so the API key would cross the network unencrypted. Use https://, or pass --allow-insecure-http if you accept that.', 2);
  }
  const path = u.pathname.replace(/\/+$/, '').replace(/\/api\/v\d+$/, '');
  return `${u.origin}${path}/`;
}

async function getJson(url, key, o) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { 'X-N8N-API-KEY': key, Accept: 'application/json' },
        redirect: 'manual', // a redirect could carry the key to another host
        signal: AbortSignal.timeout(o.timeoutS * 1000),
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(o.retryWaitMs * 2 ** attempt);
        continue;
      }
      throw new CliError(`Could not reach ${url.origin}: ${e.cause?.code || e.name || 'network error'}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new CliError(`n8n answered with a redirect (HTTP ${res.status}). The request was not repeated, so the API key was not sent anywhere else. Check that --base-url is the final address.`);
    }
    if ([429, 502, 503, 504].includes(res.status)) {
      if (attempt >= 4) throw new CliError(`n8n kept answering HTTP ${res.status} after ${attempt + 1} tries; stopping.`);
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra >= 0 ? Math.min(ra * 1000, 60000) : Math.min(o.retryWaitMs * 2 ** attempt, 60000));
      continue;
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = typeof body?.message === 'string' ? body.message.slice(0, 200) : '';
      const hint = res.status === 401 || res.status === 403 ? ' (the API key was rejected or lacks the execution:list and workflow:list scopes)' : res.status === 404 ? ' (is --base-url the root of the n8n instance, and is the public API enabled?)' : '';
      throw new CliError(`n8n answered HTTP ${res.status}${hint}${msg ? ': ' + msg : ''}`);
    }
    if (body === null) throw new CliError('n8n sent a reply that is not JSON. Is --base-url the root of the n8n instance?');
    return body;
  }
}

async function eachPage(base, apiPath, params, key, o, onPage) {
  let cursor = null;
  const seen = new Set();
  let pages = 0;
  let truncated = false;
  for (;;) {
    const u = new URL(apiPath, base);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
    if (cursor) u.searchParams.set('cursor', cursor);
    const body = await getJson(u, key, o);
    pages++;
    const stop = onPage(normalizeList(body), body);
    const next = typeof body?.nextCursor === 'string' && body.nextCursor !== '' ? body.nextCursor : null;
    if (!next || stop) break;
    if (seen.has(next)) throw new CliError('n8n sent the same page cursor twice; stopping to avoid an endless loop.');
    seen.add(next);
    if (pages >= o.maxPages) {
      truncated = true;
      break;
    }
    cursor = next;
  }
  return { pages, truncated };
}

// ------------------------------------------------------------------ run
export async function run(argv, env = process.env, out = { log: console.log, err: console.error }) {
  const a = parseArgs(argv);
  if (a.help) {
    out.log(USAGE);
    return 0;
  }
  if (a.file.length === 0 && !a['base-url']) throw new CliError(`Give --file or --base-url.\n\n${USAGE}`, 2);
  if (a.file.length > 0 && a['base-url']) throw new CliError('Give --file or --base-url, not both.', 2);
  const since = checkWindow('--since', a.since);
  const until = checkWindow('--until', a.until);
  const generatedAt = checkWindow('--generated-at', a['generated-at']) ?? new Date().toISOString();
  const pageSize = a['page-size'] ?? 100;
  if (pageSize < 1 || pageSize > 250) throw new CliError('--page-size must be between 1 and 250', 2);
  const o = { timeoutS: a['timeout-s'] ?? 60, retryWaitMs: a['retry-wait-ms'] ?? 1000, maxPages: a['max-pages'] ?? 1000 };

  const pricesPath = a.prices ?? resolve(root, 'prices.example.json');
  const prices = parsePrices(readJsonFile(pricesPath, 'price table'));
  const clientRule = a['client-map'] ? readJsonFile(a['client-map'], 'client map') : {};
  if (a['tag-prefix'] !== undefined) clientRule.tagPrefix = a['tag-prefix'];
  if (a['default-client'] !== undefined) clientRule.defaultClient = a['default-client'];

  let result;
  const notes = [];
  if (a.file.length > 0) {
    const executions = a.file.flatMap((f) => normalizeList(readJsonFile(f, 'executions file')));
    const workflows = a.workflows ? readJsonFile(a.workflows, 'workflows file') : null;
    if (executions.length === 0) throw new CliError('The executions file holds no executions. Expected an array, or {"data": [...]}.', 2);
    result = buildLedger({ executions, workflows, prices, clientRule, since, until, generatedAt });
    if (!a.workflows) notes.push('No workflows file: tags come from each execution, and a too-large execution cannot be recognised as an LLM run.');
  } else {
    const key = env.N8N_API_KEY;
    if (!key) throw new CliError('Set the N8N_API_KEY environment variable to an n8n API key with the execution:list and workflow:list scopes.', 2);
    const base = apiBase(a['base-url'], a['allow-insecure-http']);
    const wfList = [];
    const wfRes = await eachPage(base, 'api/v1/workflows', { limit: 250 }, key, o, (items) => { wfList.push(...items); });
    if (wfRes.truncated) notes.push(`Workflow list stopped after ${wfRes.pages} pages (--max-pages).`);
    const workflowsById = indexWorkflows(wfList);
    const records = [];
    const sinceTs = since ? Date.parse(since) : null;
    const exRes = await eachPage(
      base, 'api/v1/executions',
      { includeData: 'true', limit: pageSize, startedAfter: since ?? undefined, startedBefore: until ?? undefined, ignoreDataSizeLimit: a['ignore-data-size-limit'] ? 'true' : undefined },
      key, o,
      (items) => {
        for (const x of items) records.push(extractExecution(x, { workflowsById }));
        // The API lists newest first. When a whole page started before --since, older pages cannot add anything.
        return sinceTs !== null && items.length > 0 && items.every((x) => Date.parse(x?.startedAt ?? '') < sinceTs);
      },
    );
    if (exRes.truncated) notes.push(`Executions stopped after ${exRes.pages} pages (--max-pages); the ledger covers only the newest ones.`);
    result = buildLedger({ records, workflows: wfList, prices, clientRule, since, until, generatedAt });
    notes.push(`Read ${exRes.pages} execution pages and ${wfRes.pages} workflow pages from ${new URL(base).origin} with GET requests only.`);
  }

  const dir = resolve(a.out ?? 'n8n-ledger-out');
  mkdirSync(dir, { recursive: true });
  const tables = ledgerTables(result);
  const files = [
    ['ledger.json', JSON.stringify(result, null, 1)],
    ['executions.csv', toCsv(tables.executions.columns, tables.executions.rows)],
    ['by-client.csv', toCsv(tables.byClient.columns, tables.byClient.rows)],
    ['by-workflow.csv', toCsv(tables.byWorkflow.columns, tables.byWorkflow.rows)],
    ['by-model.csv', toCsv(tables.byModel.columns, tables.byModel.rows)],
    ['report.html', renderReportHtml(result, { css: readFileSync(resolve(root, 'src/report.css'), 'utf8') })],
  ];
  for (const [name, text] of files) writeFileSync(resolve(dir, name), text);

  const t = result.totals;
  const s = result.summary;
  out.log(`Read ${s.executionsScanned} executions; ${s.executionsWithLlm} ran an LLM.`);
  out.log(`Calls ${t.calls}: ${t.callsReported} reported, ${t.callsEstimated} estimate only, ${t.callsUnknown} unknown, ${t.callsFailed} failed.`);
  out.log(`Cost of reported tokens ${formatUsd(t.costReportedNano, 4)} ${prices.currency}${prices.example ? ' (example prices)' : ''}; estimated ${formatUsd(t.costEstimatedNano, 4)}.`);
  for (const c of result.byClient.slice(0, 8)) out.log(`  ${c.client}: ${formatUsd(c.costReportedNano + c.costEstimatedNano, 4)} over ${c.executions} executions`);
  for (const w of [...notes, ...result.warnings]) out.log(`Note: ${w}`);
  out.log(`Wrote ${files.length} files to ${dir}`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      const isCli = e instanceof CliError;
      console.error(isCli ? e.message : `Unexpected failure: ${e.message}`);
      process.exitCode = isCli ? e.code : 1;
    },
  );
}
