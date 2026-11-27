// Unit and data tests for the ledger. Run: node --test tests/ledger.test.mjs
// Most tests compare the ledger with tests/../tools/make_executions.mjs ground truth, which the generator computes
// from what it wrote, never by reading the data back with the ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLedger, formatUsd, ledgerTables, lookupPrice, normalizeList, parsePrices, readChatUsage, extractExecution } from '../src/ledger.js';
import { csvCell, toCsv } from '../src/csv.js';
import { fmtInt, renderReportBody, renderReportHtml } from '../src/report.js';
import { generate } from '../tools/make_executions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PRICES_RAW = JSON.parse(readFileSync(path.join(root, 'prices.example.json'), 'utf8'));
const results = path.join(here, 'results');
mkdirSync(results, { recursive: true });

const G = generate({ prices: PRICES_RAW }); // seed 20261127, 2,000 executions, 30 days
const AGG = Object.keys(G.truth.totals);
const BASE = buildLedger({ executions: G.executions, workflows: G.workflows, prices: PRICES_RAW });

// ---------------------------------------------------------------- hand-built executions
const NODE_MINI = { name: 'OpenAI Chat Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: 'gpt-4o-mini' } };
const PR = { models: { 'gpt-4o-mini': { input: 0.15, output: 0.6 }, 'gpt-4o': { input: 2.5, output: 10 } }, aliases: { 'chatgpt-4o-latest': 'gpt-4o' } };
const task = (extra) => ({ startTime: 1, executionTime: 1, executionIndex: 0, source: [], executionStatus: 'success', ...extra });
const chat = (json, extra = {}) => task({ data: { ai_languageModel: [[{ json }]] }, ...extra });
const used = (i, o) => ({ tokenUsage: { promptTokens: i, completionTokens: o, totalTokens: i + o } });
const est = (i, o) => ({ tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, tokenUsageEstimate: { promptTokens: i, completionTokens: o, totalTokens: i + o } });
const ex = (id, wf, runData, o = {}) => ({
  id, workflowId: wf, status: 'success', mode: 'trigger', startedAt: o.startedAt ?? '2026-10-05T10:00:00.000Z',
  data: { resultData: { runData }, ...(o.data ?? {}) },
  workflowData: { id: wf, name: o.name ?? `WF ${wf}`, nodes: o.nodes ?? [NODE_MINI], tags: o.tags ?? [] },
});
const one = (id, wf, json, o) => ex(id, wf, { 'OpenAI Chat Model': [chat(json)] }, o);
const build = (executions, extra = {}) => buildLedger({ executions, prices: PR, ...extra });

// ---------------------------------------------------------------- generator and ground truth
test('generator is reproducible, and the committed samples are exactly its output', () => {
  const again = generate({ prices: PRICES_RAW });
  assert.equal(JSON.stringify(again.executions), JSON.stringify(G.executions));
  assert.equal(JSON.stringify(again.truth), JSON.stringify(G.truth));
  assert.notEqual(JSON.stringify(generate({ prices: PRICES_RAW, seed: 1 }).executions), JSON.stringify(G.executions));
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  assert.equal(sha(readFileSync(path.join(root, 'samples', 'executions.json'), 'utf8')), sha(JSON.stringify(G.executions)));
  assert.equal(sha(readFileSync(path.join(root, 'samples', 'truth.json'), 'utf8')), sha(JSON.stringify(G.truth, null, 1)));
  assert.equal(G.executions.length, 2000);
  assert.equal(G.workflows.length, 8);
  assert.equal(new Set(G.executions.map((e) => e.id)).size, 2000);
});

test('ledger totals equal the ground truth exactly', () => {
  for (const k of AGG) assert.equal(BASE.totals[k], G.truth.totals[k], `totals.${k}`);
  assert.equal(BASE.summary.executionsWithLlm, G.truth.counts.executionsWithLlm);
  assert.equal(BASE.summary.executionsWithoutLlm, G.truth.counts.executionsWithoutLlm);
  assert.deepEqual(BASE.summary.dataStates, G.truth.dataStates);
  assert.deepEqual(BASE.summary.unknownCallsByReason, G.truth.unknownCallsByReason);
  assert.deepEqual(BASE.summary.unpricedModels, G.truth.unpricedModels);
});

test('per client, per workflow and per model equal the ground truth exactly', () => {
  assert.deepEqual(BASE.byClient.map((c) => c.client).sort(), Object.keys(G.truth.byClient).sort());
  for (const c of BASE.byClient) {
    const t = G.truth.byClient[c.client];
    for (const k of AGG) assert.equal(c[k], t[k], `${c.client}.${k}`);
    assert.equal(c.workflowCount, t.workflowCount, `${c.client}.workflowCount`);
  }
  assert.equal(BASE.byWorkflow.length, Object.keys(G.truth.byWorkflow).length);
  for (const w of BASE.byWorkflow) {
    const t = G.truth.byWorkflow[w.workflowId];
    assert.equal(w.workflow, t.name);
    for (const k of AGG) assert.equal(w[k], t[k], `${w.workflow}.${k}`);
  }
  const modelKeys = ['executions', 'calls', 'callsReported', 'callsEstimated', 'callsUnknown', 'callsFailed', 'inputTokensReported', 'outputTokensReported', 'inputTokensEstimated', 'outputTokensEstimated', 'costReportedNano', 'costEstimatedNano', 'unpricedCalls', 'unpricedTokens'];
  assert.deepEqual(BASE.byModel.map((m) => m.model).sort(), Object.keys(G.truth.byModel).sort());
  for (const m of BASE.byModel) for (const k of modelKeys) assert.equal(m[k], G.truth.byModel[m.model][k], `${m.model}.${k}`);
});

test('every execution gets the right client and usage status (1,900 rows)', () => {
  assert.equal(BASE.rows.length, 1900);
  let wrongClient = 0;
  let wrongUsage = 0;
  for (const r of BASE.rows) {
    if (G.truth.executionClient[r.executionId] !== r.client) wrongClient++;
    if (G.truth.executionUsage[r.executionId] !== r.usage) wrongUsage++;
  }
  assert.equal(wrongClient, 0);
  assert.equal(wrongUsage, 0);
  const inherited = BASE.rows.filter((r) => r.clientSource === 'inherited').length;
  assert.equal(inherited, G.truth.counts.inheritedChildren + G.truth.counts.orphanChildren);
});

test('the client rows add up to the totals, and money has no rounding drift', () => {
  for (const k of AGG) {
    if (k === 'executions' || k.startsWith('executions')) continue;
    assert.equal(BASE.byClient.reduce((n, c) => n + c[k], 0), BASE.totals[k], `sum of clients: ${k}`);
    assert.equal(BASE.byWorkflow.reduce((n, c) => n + c[k], 0), BASE.totals[k], `sum of workflows: ${k}`);
    assert.equal(BASE.rows.reduce((n, c) => n + c[k], 0), BASE.totals[k], `sum of rows: ${k}`);
  }
  assert.ok(Number.isSafeInteger(BASE.totals.costReportedNano));
});

// ---------------------------------------------------------------- determinism and input shapes
function shuffled(list, seed) {
  const a = list.slice();
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

test('the result does not depend on input order or on repeated pages', () => {
  const base = JSON.stringify(BASE);
  for (const seed of [1, 2, 3]) {
    const r = buildLedger({ executions: shuffled(G.executions, seed), workflows: shuffled(G.workflows, seed + 9), prices: PRICES_RAW });
    assert.equal(JSON.stringify(r), base, 'shuffled order, seed ' + seed);
  }
  // overlapping pages: every 100th..110th execution appears twice
  const dup = [...G.executions, ...G.executions.slice(100, 210), ...G.executions.slice(0, 40)];
  const r = buildLedger({ executions: shuffled(dup, 5), workflows: G.workflows, prices: PRICES_RAW });
  assert.equal(r.summary.duplicatesDropped, 150);
  const strip = (x) => JSON.stringify({ ...x, summary: { ...x.summary, duplicatesDropped: 0 } });
  assert.equal(strip(r), strip(BASE));
});

test('the input may be an array, an API reply, several replies, or n8n items', () => {
  const items = G.executions.slice(0, 50);
  const a = JSON.stringify(buildLedger({ executions: items, workflows: G.workflows, prices: PRICES_RAW }));
  assert.equal(JSON.stringify(buildLedger({ executions: { data: items, nextCursor: null }, workflows: { data: G.workflows }, prices: PRICES_RAW })), a);
  assert.equal(JSON.stringify(buildLedger({ executions: [{ data: items.slice(0, 20) }, { data: items.slice(20), nextCursor: 'x' }], workflows: G.workflows, prices: PRICES_RAW })), a);
  assert.equal(JSON.stringify(buildLedger({ executions: items.map((json) => ({ json })), workflows: G.workflows, prices: PRICES_RAW })), a);
  assert.deepEqual(normalizeList(null), []);
  assert.deepEqual(normalizeList('text'), []);
});

test('execution data may arrive as a JSON string; bad text is unreadable, not zero', () => {
  const good = one(1, 'W', used(100, 50));
  const asString = { ...good, data: JSON.stringify(good.data) };
  assert.equal(JSON.stringify(build([asString]).totals), JSON.stringify(build([good]).totals));
  const bad = { ...good, id: 2, data: '{not json' };
  const r = build([bad]);
  assert.equal(r.summary.dataStates.unreadable, 1);
  assert.equal(r.totals.executionsUnknown, 1);
  assert.equal(r.totals.inputTokensReported, 0);
  assert.equal(r.rows[0].usage, 'unknown');
});

test('garbage input never throws', () => {
  assert.doesNotThrow(() => buildLedger());
  assert.doesNotThrow(() => buildLedger({ executions: [null, 5, 'x', [], {}, { id: 1 }, { id: 2, data: '{bad' }, { id: 3, data: { resultData: { runData: { A: 'nope', B: [null, 7, { data: 5 }] } } } }], prices: 'nope', workflows: 'nope', clientRule: 5 }));
  const r = buildLedger({ executions: [{ id: 3, data: { resultData: { runData: { A: 'nope', B: [null, 7, { data: 5 }] } } } }], prices: PR });
  assert.equal(r.totals.calls, 0);
  assert.ok(r.warnings.length >= 0);
});

// ---------------------------------------------------------------- reading token counts
test('readChatUsage: reported, estimate only, zero, odd values', () => {
  assert.deepEqual(readChatUsage(used(100, 50)), { kind: 'reported', in: 100, out: 50, cost: null });
  assert.deepEqual(readChatUsage({ tokenUsage: { promptTokens: 7, completionTokens: 3, cost: 0.0004 } }), { kind: 'reported', in: 7, out: 3, cost: 0.0004 });
  assert.deepEqual(readChatUsage(est(200, 80)), { kind: 'estimated', in: 200, out: 80, cost: null });
  assert.deepEqual(readChatUsage({ tokenUsage: { tokenUsage: { promptTokens: 9, completionTokens: 1 } } }), { kind: 'reported', in: 9, out: 1, cost: null });
  const unknown = (j) => readChatUsage(j).kind;
  assert.equal(unknown(undefined), null);
  assert.equal(unknown({}), null);
  assert.equal(unknown({ tokenUsage: { promptTokens: 0, completionTokens: 0 } }), null);
  assert.equal(readChatUsage({ tokenUsage: { promptTokens: 0, completionTokens: 0 } }).reason, 'zero token count');
  assert.equal(readChatUsage({ tokenUsage: { promptTokens: 'a', completionTokens: null } }).reason, 'token data not numeric');
  assert.equal(unknown({ tokenUsage: { promptTokens: -5, completionTokens: 2.5 } }), null);
  assert.equal(unknown({ tokenUsage: { promptTokens: NaN, completionTokens: Infinity } }), null);
  assert.equal(unknown({ tokenUsage: 'lots' }), null);
  assert.equal(unknown({ tokenUsageEstimate: { promptTokens: 0, completionTokens: 0 } }), null);
});

test('reported and estimated tokens are kept apart and never added', () => {
  const r = build([ex(1, 'W', { 'OpenAI Chat Model': [chat(used(100, 50)), chat(est(200, 80))] })]);
  const t = r.totals;
  assert.equal(r.rows[0].usage, 'mixed');
  assert.equal(t.inputTokensReported, 100);
  assert.equal(t.outputTokensReported, 50);
  assert.equal(t.inputTokensEstimated, 200);
  assert.equal(t.outputTokensEstimated, 80);
  assert.equal(t.costReportedNano, 100 * 150 + 50 * 600);
  assert.equal(t.costEstimatedNano, 200 * 150 + 80 * 600);
});

test('a call with no token data is unknown, never zero; a failed call is failed', () => {
  const r = build([
    one(1, 'W', { response: {} }),
    ex(2, 'W', { 'OpenAI Chat Model': [task({ executionStatus: 'error', error: { message: 'boom' }, inputOverride: { ai_languageModel: [[{ json: {} }]] } })] }),
    ex(3, 'W', { 'OpenAI Chat Model': [chat(used(10, 5)), chat({ response: {} })] }),
  ]);
  assert.equal(r.totals.callsUnknown, 2);
  assert.equal(r.totals.callsFailed, 1);
  assert.equal(r.totals.executionsUnknown, 2);
  assert.equal(r.totals.executionsPartial, 1);
  assert.equal(r.summary.unknownCallsByReason['no token data'], 2);
  assert.deepEqual(r.rows.map((x) => x.usage), ['unknown', 'unknown', 'partial']);
  assert.ok(r.warnings.some((w) => /not counted as zero/.test(w)));
});

test('vendor nodes report usage in metadata.tokenUsage', () => {
  const nodes = [{ name: 'Message a model', type: '@n8n/n8n-nodes-langchain.openAi', parameters: { modelId: { __rl: true, value: 'gpt-4o-mini' } } }];
  const withUsage = ex(1, 'W', { 'Message a model': [task({ data: { main: [[{ json: {} }]] }, metadata: { tokenUsage: { inputTokens: 10, outputTokens: 5 } } })] }, { nodes });
  const without = ex(2, 'W', { 'Message a model': [task({ data: { main: [[{ json: {} }]] } })] }, { nodes });
  const r = build([withUsage, without]);
  assert.equal(r.totals.inputTokensReported, 10);
  assert.equal(r.totals.outputTokensReported, 5);
  assert.equal(r.totals.callsUnknown, 1);
  assert.equal(r.byModel[0].model, 'gpt-4o-mini');
});

test('the model name comes from the most specific place available', () => {
  const nodes = [{ name: 'OpenAI Chat Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: { __rl: true, value: 'node-param-model' } } }];
  const run = (id, task_) => build([ex(id, 'W', { 'OpenAI Chat Model': [task_] }, { nodes })]).rows[0].models[0];
  const tr = (resp, req) => ({ metadata: { tracing: { 'gen_ai.response.model': resp, 'gen_ai.request.model': req } } });
  assert.equal(run(1, chat(used(1, 1), tr('gpt-4o-mini-2024-07-18', 'other'))), 'gpt-4o-mini');
  assert.equal(run(2, chat({ ...used(1, 1), response: { generations: [[{ generationInfo: { model_name: 'gpt-4o' } }]] } })), 'gpt-4o');
  assert.equal(run(3, chat(used(1, 1), tr(undefined, 'gpt-4o-mini'))), 'gpt-4o-mini');
  assert.equal(run(4, { ...chat(used(1, 1)), inputOverride: { ai_languageModel: [[{ json: { options: { model: 'gpt-4o' } } }]] } }), 'gpt-4o');
  assert.equal(run(5, chat(used(1, 1))), 'node-param-model');
  const none = build([ex(6, 'W', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { nodes: [{ name: 'OpenAI Chat Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: {} }] })]);
  assert.equal(none.rows[0].models[0], '(model not found)');
  assert.equal(none.totals.unpricedCalls, 1);
});

// ---------------------------------------------------------------- prices and money
test('price lookup: exact, without date suffix, alias; never a prefix', () => {
  const p = parsePrices(PR);
  const key = (m) => lookupPrice(p, m)?.key ?? null;
  assert.equal(key('gpt-4o-mini'), 'gpt-4o-mini');
  assert.equal(key('GPT-4o-Mini'), 'gpt-4o-mini');
  assert.equal(key('gpt-4o-mini-2024-07-18'), 'gpt-4o-mini');
  assert.equal(key('models/gpt-4o-mini'), 'gpt-4o-mini');
  assert.equal(key('gpt-4o-mini:latest'), 'gpt-4o-mini');
  assert.equal(key('gpt-4o-2024-08-06'), 'gpt-4o');
  assert.equal(key('chatgpt-4o-latest'), 'gpt-4o');
  assert.equal(key('gpt-4o-mini-high'), null);
  assert.equal(key('gpt-4'), null);
  assert.equal(key('gpt-4o-minimal'), null);
  assert.equal(key(''), null);
  assert.equal(key(undefined), null);
});

test('a model with no price keeps its tokens and loses its cost, flagged', () => {
  const r = build([one(1, 'W', used(1000, 500), { nodes: [{ ...NODE_MINI, parameters: { model: 'mystery-model' } }] })]);
  assert.equal(r.totals.inputTokensReported, 1000);
  assert.equal(r.totals.costReportedNano, 0);
  assert.equal(r.totals.unpricedCalls, 1);
  assert.equal(r.totals.unpricedTokens, 1500);
  assert.deepEqual(r.summary.unpricedModels, ['mystery-model']);
  assert.ok(r.warnings.some((w) => /mystery-model/.test(w)));
});

test('bad price entries are ignored with a warning, never read as zero', () => {
  const p = parsePrices({ models: { a: { input: 1, output: 2 }, b: { input: -1, output: 2 }, c: { input: 'x', output: 1 }, d: { input: 0.1234, output: 1 } }, aliases: { z: 'missing' } });
  assert.deepEqual(Object.keys(p.models).sort(), ['a', 'd']);
  assert.equal(p.models.d.inNano, 123);
  assert.equal(p.warnings.length, 4);
  assert.equal(parsePrices('nope').warnings.length, 1);
});

test('money is exact integer arithmetic: 1,000 calls match a BigInt sum, in any order', () => {
  const list = [];
  let want = 0n;
  for (let i = 0; i < 1000; i++) {
    const inT = 1 + ((i * 7) % 997);
    const outT = 1 + ((i * 13) % 891);
    want += BigInt(inT) * 150n + BigInt(outT) * 600n;
    list.push(one(i + 1, 'W', used(inT, outT)));
  }
  const a = build(list);
  const b = build(shuffled(list, 7));
  assert.equal(BigInt(a.totals.costReportedNano), want);
  assert.equal(a.totals.costReportedNano, b.totals.costReportedNano);
  // float arithmetic would drift on the same input; the integer sum does not
  let f = 0;
  for (const e of list) { const j = e.data.resultData.runData['OpenAI Chat Model'][0].data.ai_languageModel[0][0].json.tokenUsage; f += (j.promptTokens * 0.15 + j.completionTokens * 0.6) / 1e6; }
  assert.notEqual(f.toString(), (Number(want) / 1e9).toString());
});

test('formatUsd rounds half up using integers', () => {
  assert.equal(formatUsd(0), '0.000000');
  assert.equal(formatUsd(1), '0.000000');
  assert.equal(formatUsd(499), '0.000000');
  assert.equal(formatUsd(500), '0.000001');
  assert.equal(formatUsd(1234567890), '1.234568');
  assert.equal(formatUsd(999999999), '1.000000');
  assert.equal(formatUsd(4665941150, 4), '4.6659');
  assert.equal(formatUsd(-1500), '-0.000002');
});

// ---------------------------------------------------------------- time window
test('window: since is included, until is excluded, a missing time is outside', () => {
  const t = (id, at) => one(id, 'W', used(10, 10), { startedAt: at });
  const list = [t(1, '2026-09-30T23:59:59.999Z'), t(2, '2026-10-01T00:00:00.000Z'), t(3, '2026-10-01T23:59:59.999Z'), t(4, '2026-10-02T00:00:00.000Z'), { ...t(5, null), startedAt: undefined }];
  const r = build(list, { since: '2026-10-01', until: '2026-10-02' });
  assert.deepEqual(r.rows.map((x) => x.executionId), ['2', '3']);
  assert.equal(r.summary.outsideWindow, 3);
  assert.equal(r.summary.executionsScanned, 2);
  assert.equal(build(list).summary.executionsScanned, 5);
});

// ---------------------------------------------------------------- clients
test('client rule: id map, name map, tag map, tag prefix, ambiguous, default', () => {
  const wf = (id, name, tags) => ({ id, name, tags: tags.map((n, i) => ({ id: String(i), name: n })), nodes: [NODE_MINI] });
  const workflows = [wf('A', 'Name A', ['client:Tag']), wf('B', 'Name B', []), wf('C', 'Name C', ['team-x']), wf('D', 'Name D', ['client:Prefix']), wf('E', 'Name E', []), wf('F', 'Name F', ['client:One', 'client:Two']), wf('G', 'Name G', ['CLIENT:Upper'])];
  const list = workflows.map((w, i) => one(i + 1, w.id, used(1, 1), { name: w.name }));
  const r = build(list, { workflows, clientRule: { workflowId: { A: 'MapID' }, workflowName: { 'Name B': 'MapName' }, tag: { 'team-x': 'MapTag' } } });
  const got = Object.fromEntries(r.rows.map((x) => [x.workflowId, [x.client, x.clientSource]]));
  assert.deepEqual(got, { A: ['MapID', 'map'], B: ['MapName', 'map'], C: ['MapTag', 'tag'], D: ['Prefix', 'tag'], E: ['untagged', 'default'], F: ['ambiguous', 'ambiguous'], G: ['Upper', 'tag'] });
  const custom = build([one(1, 'D', used(1, 1))], { workflows, clientRule: { tagPrefix: 'cust-', defaultClient: 'nobody' } });
  assert.equal(custom.rows[0].client, 'nobody');
});

test('a sub-workflow takes the client of the run that called it, through links in either direction', () => {
  const wfs = [{ id: 'P', name: 'Parent', tags: [{ name: 'client:Acme' }], nodes: [NODE_MINI] }, { id: 'C', name: 'Child', tags: [], nodes: [NODE_MINI] }];
  const link = (parentId, parentWf) => ({ parentExecution: { executionId: parentId, workflowId: parentWf } });
  const list = [
    ex(10, 'P', { 'OpenAI Chat Model': [chat(used(1, 1))], Sub: [task({ metadata: { subExecution: { executionId: '11', workflowId: 'C' } } })] }),
    ex(11, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { data: link('10', 'P') }), // linked from both sides
    ex(12, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { data: link('999', 'P') }), // parent run not in the export, workflow known
    ex(13, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { data: link('11', 'C') }), // grandchild through a child
    ex(14, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { data: link('15', 'C') }), // cycle, no client anywhere
    ex(15, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }, { data: link('14', 'C') }),
    ex(16, 'C', { 'OpenAI Chat Model': [chat(used(1, 1))] }), // no link at all
  ];
  const r = build(list, { workflows: wfs });
  const got = Object.fromEntries(r.rows.map((x) => [x.executionId, [x.client, x.clientSource]]));
  assert.deepEqual(got, { 10: ['Acme', 'tag'], 11: ['Acme', 'inherited'], 12: ['Acme', 'inherited'], 13: ['Acme', 'inherited'], 14: ['untagged', 'default'], 15: ['untagged', 'default'], 16: ['untagged', 'default'] });
});

test('a call made through a sub-workflow is counted once, in the run that made it', () => {
  const parent = ex(1, 'P', { 'OpenAI Chat Model': [chat(used(100, 50))], Sub: [task({ metadata: { subExecution: { executionId: '2', workflowId: 'C' } } })] });
  const child = ex(2, 'C', { 'OpenAI Chat Model': [chat(used(300, 20))] }, { data: { parentExecution: { executionId: '1', workflowId: 'P' } } });
  const r = build([parent, child]);
  assert.equal(r.totals.inputTokensReported, 400);
  assert.equal(r.totals.outputTokensReported, 70);
  assert.equal(r.totals.calls, 2);
  assert.equal(r.totals.executions, 2);
});

// ---------------------------------------------------------------- data that is missing
test('too-large and redacted executions are shown as unknown, not dropped and not zero', () => {
  const big = { id: 5, workflowId: 'W', status: 'success', startedAt: '2026-10-05T10:00:00.000Z', dataTooLargeToDisplay: true };
  const wfs = [{ id: 'W', name: 'Big one', tags: [], nodes: [NODE_MINI] }];
  const withList = build([big], { workflows: wfs });
  assert.equal(withList.totals.executionsUnknown, 1);
  assert.equal(withList.summary.dataStates['too-large'], 1);
  assert.equal(withList.rows[0].notes[0], 'execution data too-large');
  assert.ok(withList.warnings.some((w) => /too large/.test(w)));
  assert.equal(build([big]).summary.executionsWithoutLlm, 1, 'without a workflows list the run cannot be recognised as an LLM run');
  const red = ex(6, 'W', {}, { data: { redactionInfo: { isRedacted: true } } });
  const r = build([red]);
  assert.equal(r.summary.dataStates.redacted, 1);
  assert.equal(r.totals.executionsUnknown, 1);
});

// ---------------------------------------------------------------- hostile text
test('hostile names are escaped in the report and neutralised in CSV', () => {
  const evil = [
    one(1, 'W1', used(1, 1), { name: '=HYPERLINK("http://evil.example","x")', tags: [{ name: 'client:@SUM(A1)' }] }),
    one(2, 'W2', used(1, 1), { name: '<script>alert(1)</script>', nodes: [{ ...NODE_MINI, parameters: { model: '<img src=x onerror=alert(1)>' } }] }),
  ];
  const r = build(evil);
  const html = renderReportBody(r);
  assert.ok(!html.includes('<script>alert'), 'script tag escaped');
  assert.ok(!html.includes('<img src=x'), 'img tag escaped');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  const full = renderReportHtml(r, { css: '' });
  assert.ok(/Content-Security-Policy" content="default-src 'none'/.test(full));
  assert.ok(!/<script/i.test(full.replace('&lt;script', '')), 'the static report holds no script element');
  const csv = toCsv(ledgerTables(r).executions.columns, ledgerTables(r).executions.rows);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil.example"",""x"")"`), 'formula neutralised and quoted');
  assert.ok(/(^|,)'@SUM\(A1\)(,|\r)/m.test(csv), 'client cell neutralised');
});

test('CSV cells: quoting, formula guard, numbers untouched', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"');
  for (const bad of ['=1+1', '+1', '-1', '@x', '\tx', '\rx']) assert.ok(csvCell(bad).replace(/^"/, '').startsWith("'"), JSON.stringify(bad));
  assert.equal(csvCell(-5), '-5');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(0), '0');
  assert.equal(toCsv(['a', { key: 'b', label: 'B' }], [{ a: 1, b: 'x' }]), 'a,B\r\n1,x\r\n');
});

// ---------------------------------------------------------------- report and tables
test('the report shows the same numbers as the result', () => {
  const html = renderReportBody(BASE);
  const card = (k) => new RegExp(`data-total="${k}">([^<]*)<`).exec(html)?.[1];
  const t = BASE.totals;
  assert.equal(card('executions'), fmtInt(t.executions));
  assert.equal(card('calls'), fmtInt(t.calls));
  assert.equal(card('inputTokensReported'), fmtInt(t.inputTokensReported));
  assert.equal(card('outputTokensEstimated'), fmtInt(t.outputTokensEstimated));
  assert.equal(card('costReported'), formatUsd(t.costReportedNano, 4));
  assert.equal(card('callsUnknown'), fmtInt(t.callsUnknown));
  assert.equal(card('callsFailed'), fmtInt(t.callsFailed));
  assert.equal(card('unpricedCalls'), fmtInt(t.unpricedCalls));
  assert.equal((html.match(/<tr>/g) ?? []).length > 200, true);
  const tables = ledgerTables(BASE);
  assert.equal(tables.executions.rows.length, 1900);
  assert.equal(toCsv(tables.byClient.columns, tables.byClient.rows).trimEnd().split('\r\n').length, 1 + BASE.byClient.length);
});

test('the result carries no clock value unless one is passed in', () => {
  assert.equal('generatedAt' in BASE, false);
  assert.equal(buildLedger({ executions: [], prices: PR, generatedAt: '2026-11-27T00:00:00Z' }).generatedAt, '2026-11-27T00:00:00Z');
  assert.equal(extractExecution({ id: 1 }).id, '1');
});

// ---------------------------------------------------------------- speed
test('speed: 10,000 executions match the ground truth, and the time is recorded', () => {
  const t0 = performance.now();
  const big = generate({ executions: 10000, prices: PRICES_RAW });
  const tGen = performance.now() - t0;
  const bytes = Buffer.byteLength(JSON.stringify(big.executions));
  const t1 = performance.now();
  const r = buildLedger({ executions: big.executions, workflows: big.workflows, prices: PRICES_RAW });
  const tBuild = performance.now() - t1;
  for (const k of Object.keys(big.truth.totals)) assert.equal(r.totals[k], big.truth.totals[k], `10k totals.${k}`);
  for (const c of r.byClient) for (const k of Object.keys(big.truth.totals)) assert.equal(c[k], big.truth.byClient[c.client][k], `10k ${c.client}.${k}`);
  assert.equal(r.rows.length, big.truth.counts.executionsWithLlm);
  const metrics = { executions: 10000, rawJsonMiB: +(bytes / 1048576).toFixed(2), generateMs: Math.round(tGen), buildLedgerMs: Math.round(tBuild), llmExecutions: r.rows.length, calls: r.totals.calls, node: process.version };
  writeFileSync(path.join(results, 'perf.json'), JSON.stringify(metrics, null, 2) + '\n');
  console.log('# speed', JSON.stringify(metrics));
  assert.ok(tBuild < 20000, `building the ledger for 10,000 executions took ${Math.round(tBuild)} ms`);
});
