#!/usr/bin/env node
// Seeded generator of SYNTHETIC n8n execution data, in the shape GET /api/v1/executions?includeData=true returns
// (field names read from n8n source, see DISCOVERY.md). Nothing here comes from a real n8n instance.
//
//   node tools/make_executions.mjs                      writes samples/executions.json, workflows.json, truth.json
//   node tools/make_executions.mjs --executions 10000   same shape, more rows (used for the speed test)
//
// The truth file is computed here, from what the generator decided to write, never by reading the data back
// with the ledger. Tests compare the ledger to it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

// ------------------------------------------------------------------ seeded random numbers
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    },
  };
}

// ------------------------------------------------------------------ the fictional setup
const CLIENTS = { alder: 'Alder Dental', birch: 'Birch Logistics', cedar: 'Cedar Realty' };
const LC = '@n8n/n8n-nodes-langchain.';

const CHAT = {
  mini: { type: 'lmChatOpenAi', name: 'OpenAI Chat Model', canon: 'gpt-4o-mini', recorded: 'gpt-4o-mini-2024-07-18', provider: 'openai', style: 'tracing', params: { model: { __rl: true, value: 'gpt-4o-mini', mode: 'list' } } },
  full: { type: 'lmChatOpenAi', name: 'OpenAI Chat Model', canon: 'gpt-4o', recorded: 'gpt-4o-2024-08-06', provider: 'openai', style: 'tracing', params: { model: { __rl: true, value: 'gpt-4o', mode: 'list' } } },
  claude: { type: 'lmChatAnthropic', name: 'Anthropic Chat Model', canon: 'claude-3-5-haiku', recorded: 'claude-3-5-haiku-20241022', provider: 'anthropic', style: 'generationInfo', params: { model: { __rl: true, value: 'claude-3-5-haiku-20241022', mode: 'list' } } },
  gemini: { type: 'lmChatGoogleGemini', name: 'Google Gemini Chat Model', canon: 'gemini-2.0-flash', recorded: 'models/gemini-2.0-flash', provider: 'gcp.gemini', style: 'param', params: { modelName: 'models/gemini-2.0-flash' } },
  groq: { type: 'lmChatGroq', name: 'Groq Chat Model', canon: 'llama-3.1-8b-instant', recorded: 'llama-3.1-8b-instant', provider: 'groq', style: 'tracing', params: { model: 'llama-3.1-8b-instant' } },
};
const VENDOR = { type: 'openAi', name: 'Message a model', canon: 'gpt-4o-mini', provider: 'openai', params: { resource: 'text', operation: 'response', modelId: { __rl: true, value: 'gpt-4o-mini', mode: 'list' } } };

const WF = (key, name, client, extra) => ({ key, name, client, tags: client ? [`client:${client}`] : [], ...extra });
const DEFS = {
  lead: WF('lead', 'Lead qualifier', CLIENTS.alder, { mode: 'webhook', trigger: 'Webhook', chat: CHAT.mini, calls: [1, 3], tin: [500, 2200], tout: [40, 350], f: {}, subCall: true }),
  triage: WF('triage', 'Support triage', CLIENTS.alder, { mode: 'webhook', trigger: 'Webhook', chat: CHAT.claude, calls: [1, 2], tin: [300, 1500], tout: [80, 600], f: { failedExec: 0.03, missing: 0.03 }, extraTags: ['team:support'] }),
  invoice: WF('invoice', 'Invoice summariser', CLIENTS.birch, { mode: 'trigger', trigger: 'Schedule Trigger', vendor: VENDOR, calls: [1, 1], tin: [800, 4000], tout: [100, 500], f: { missing: 0.04, redacted: 0.02 } }),
  email: WF('email', 'Email drafter', CLIENTS.birch, { mode: 'trigger', trigger: 'Schedule Trigger', chat: CHAT.full, fallback: CHAT.groq, calls: [1, 2], tin: [600, 3000], tout: [150, 900], f: { zero: 0.05, fallback: 0.15 } }),
  listing: WF('listing', 'Listing writer', CLIENTS.cedar, { mode: 'webhook', trigger: 'Webhook', chat: CHAT.gemini, calls: [1, 2], tin: [400, 2500], tout: [200, 1200], f: { estimated: 0.7 } }),
  report: WF('report', 'Report builder', CLIENTS.cedar, { mode: 'trigger', trigger: 'Schedule Trigger', chat: CHAT.mini, calls: [1, 2], tin: [1000, 4000], tout: [200, 800], f: { tooLarge: 0.02 }, subCall: true }),
  shared: WF('shared', 'Shared summariser', null, { mode: 'integrated', trigger: 'Execute Workflow Trigger', chat: CHAT.mini, calls: [1, 1], tin: [300, 1500], tout: [50, 250], f: {} }),
  sync: WF('sync', 'Nightly sync', null, { mode: 'trigger', trigger: 'Schedule Trigger', chat: null, calls: [0, 0], tin: [0, 0], tout: [0, 0], f: {}, extraTags: ['ops'] }),
};

const node = (name, type, parameters = {}) => ({ id: 'node-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, type, typeVersion: 1, position: [0, 0], parameters });
function nodesOf(def) {
  const n = [node(def.trigger, def.trigger === 'Webhook' ? 'n8n-nodes-base.webhook' : def.trigger === 'Execute Workflow Trigger' ? 'n8n-nodes-base.executeWorkflowTrigger' : 'n8n-nodes-base.scheduleTrigger')];
  if (def.key === 'sync') {
    n.push(node('HTTP Request', 'n8n-nodes-base.httpRequest', { method: 'GET' }), node('Code', 'n8n-nodes-base.code'));
    return n;
  }
  if (def.vendor) n.push(node(def.vendor.name, LC + def.vendor.type, def.vendor.params));
  else {
    n.push(node('AI Agent', LC + 'agent'));
    n.push(node(def.chat.name, LC + def.chat.type, def.chat.params));
    if (def.fallback) n.push(node(def.fallback.name, LC + def.fallback.type, def.fallback.params));
  }
  if (def.subCall) n.push(node('Call shared summariser', 'n8n-nodes-base.executeWorkflow'));
  return n;
}

// ------------------------------------------------------------------ truth bookkeeping
const AGG_KEYS = ['executions', 'calls', 'callsReported', 'callsEstimated', 'callsUnknown', 'callsFailed', 'inputTokensReported', 'outputTokensReported', 'inputTokensEstimated', 'outputTokensEstimated', 'costReportedNano', 'costEstimatedNano', 'providerCostNano', 'unpricedCalls', 'unpricedTokens', 'executionsUnknown', 'executionsPartial'];
const newAgg = () => Object.fromEntries(AGG_KEYS.map((k) => [k, 0]));
const addInto = (t, s) => { for (const k of AGG_KEYS) t[k] += s[k]; };

function usageOf(calls) {
  const withTokens = calls.filter((c) => c.kind === 'reported' || c.kind === 'estimated');
  if (calls.length === 0 || withTokens.length === 0) return 'unknown';
  if (calls.some((c) => c.kind === 'unknown' || c.kind === 'failed')) return 'partial';
  const rep = withTokens.filter((c) => c.kind === 'reported').length;
  if (rep === 0) return 'estimated';
  if (rep === withTokens.length) return 'reported';
  return 'mixed';
}

// ------------------------------------------------------------------ generator
export function generate(opts = {}) {
  const seed = opts.seed ?? 20261127;
  const N = opts.executions ?? 2000;
  const days = opts.days ?? 30;
  const startIso = opts.start ?? '2026-10-01T00:00:00.000Z';
  const t0 = Date.parse(startIso);
  const priceModels = opts.prices?.models ?? {};
  const R = rng(seed);
  const iso = (ms) => new Date(ms).toISOString();

  const rid = () => {
    const a = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let s = '';
    for (let i = 0; i < 16; i++) s += a[R.int(0, a.length - 1)];
    return s;
  };
  const tagId = new Map();
  const tagObj = (name) => {
    if (!tagId.has(name)) tagId.set(name, rid());
    return { id: tagId.get(name), name };
  };
  for (const d of Object.values(DEFS)) {
    d.id = rid();
    d.nodes = nodesOf(d);
    d.allTags = [...d.tags, ...(d.extraTags ?? [])];
  }

  // plan: how many executions of each kind. Children are extra executions of the shared sub-workflow.
  const k = N / 2000;
  const sc = (n) => Math.round(n * k);
  const n = { triage: sc(300), invoice: sc(250), email: sc(250), listing: sc(240), report: sc(150), sync: sc(100), direct: sc(10), orphan: sc(10), leadChild: sc(80) };
  n.lead = N - (n.triage + n.invoice + n.email + n.listing + n.report * 2 + n.sync + n.direct + n.orphan + n.leadChild);
  if (n.lead < n.leadChild) throw new Error('executions too small for this setup');

  const tops = [];
  const add = (def, count, extra = {}) => { for (let i = 0; i < count; i++) tops.push({ def, ...extra }); };
  add(DEFS.lead, n.lead); add(DEFS.triage, n.triage); add(DEFS.invoice, n.invoice); add(DEFS.email, n.email);
  add(DEFS.listing, n.listing); add(DEFS.report, n.report); add(DEFS.sync, n.sync);
  add(DEFS.shared, n.direct, { direct: true }); add(DEFS.shared, n.orphan, { orphan: true });
  R.shuffle(tops);
  const leadWithChild = new Set();
  {
    const leadIdx = tops.map((t, i) => (t.def.key === 'lead' ? i : -1)).filter((i) => i >= 0);
    R.shuffle(leadIdx);
    for (const i of leadIdx.slice(0, n.leadChild)) leadWithChild.add(i);
  }

  const shells = []; // {startMs, seq, ex, truth}
  let seq = 0;
  const span = days * 86400 - 7200;

  function buildExecution(def, startMs, o = {}) {
    const f = def.f;
    const runData = {};
    let idx = 0;
    const push = (name, t) => { (runData[name] ??= []).push(t); };
    const base = (extra) => ({ startTime: startMs + idx * 450, executionTime: 120 + ((idx * 37) % 300), executionIndex: idx++, source: [], executionStatus: 'success', ...extra });
    push(def.trigger, base({ data: { main: [[{ json: { synthetic: true } }]] } }));

    const truthCalls = [];
    let status = 'success';
    let tooLarge = false;
    let redacted = false;
    const isLlm = def.key !== 'sync';
    let subTask = null;

    if (def.key === 'sync') {
      push('HTTP Request', base({ data: { main: [[{ json: { ok: true } }]] } }));
      push('Code', base({ data: { main: [[{ json: { rows: R.int(1, 400) } }]] } }));
      if (R.chance(0.05)) status = 'error';
    } else if (f.tooLarge && R.chance(f.tooLarge)) {
      tooLarge = true; // no data comes back; the call count is unknown
    } else if (f.redacted && R.chance(f.redacted)) {
      redacted = true;
    } else {
      const useFallback = def.fallback && R.chance(f.fallback ?? 0);
      const chat = def.chat ? (useFallback ? def.fallback : def.chat) : null;
      const nCalls = R.int(def.calls[0], def.calls[1]);
      if (chat) push('AI Agent', base({ data: { main: [[{ json: { output: '[synthetic output omitted]' } }]] } }));
      const failedExec = f.failedExec && R.chance(f.failedExec);
      for (let c = 0; c < nCalls; c++) {
        const inTok = R.int(def.tin[0], def.tin[1]);
        const outTok = R.int(def.tout[0], def.tout[1]);
        let kind = 'reported';
        if (failedExec && c === nCalls - 1) kind = 'failed';
        else if (f.estimated && R.chance(f.estimated)) kind = 'estimated';
        else if (f.zero && R.chance(f.zero)) kind = 'unknown-zero';
        else if (f.missing && R.chance(f.missing)) kind = 'unknown-missing';
        const canon = chat ? chat.canon : def.vendor.canon;
        if (kind === 'failed') status = 'error';

        if (def.vendor) {
          const t = base({ data: { main: [[{ json: { output: [{ content: '[synthetic output omitted]' }] } }]] } });
          if (kind === 'reported') t.metadata = { tokenUsage: { inputTokens: inTok, outputTokens: outTok } };
          else if (kind === 'unknown-zero') t.metadata = { tokenUsage: { inputTokens: 0, outputTokens: 0 } };
          if (kind === 'failed') { delete t.data; t.error = { message: '429 Rate limit exceeded', name: 'NodeApiError' }; t.executionStatus = 'error'; }
          push(def.vendor.name, t);
        } else {
          const t = base({ inputOverride: { ai_languageModel: [[{ json: { messages: ['[synthetic prompt omitted]'], options: {} } }]] } });
          if (kind === 'failed') {
            t.error = { message: '429 Rate limit exceeded', name: 'NodeApiError' };
            t.executionStatus = 'error';
          } else {
            const json = { response: { generations: [[{ text: '[synthetic output omitted]', generationInfo: chat.style === 'generationInfo' ? { model_name: chat.recorded } : {} }]] } };
            if (kind === 'reported') json.tokenUsage = { completionTokens: outTok, promptTokens: inTok, totalTokens: inTok + outTok };
            else if (kind === 'estimated') {
              json.tokenUsage = { completionTokens: 0, promptTokens: 0, totalTokens: 0 };
              json.tokenUsageEstimate = { completionTokens: outTok, promptTokens: inTok, totalTokens: inTok + outTok };
            } else if (kind === 'unknown-zero') json.tokenUsage = { completionTokens: 0, promptTokens: 0, totalTokens: 0 };
            // 'unknown-missing': the provider sent no usage block at all
            t.data = { ai_languageModel: [[{ json }]] };
          }
          if (chat.style === 'tracing') {
            t.metadata = { tracing: { 'gen_ai.provider.name': chat.provider, 'gen_ai.request.model': chat.canon, 'gen_ai.response.model': chat.recorded } };
          }
          push(chat.name, t);
        }
        truthCalls.push({
          kind: kind.startsWith('unknown') ? 'unknown' : kind,
          reason: kind === 'unknown-zero' ? 'zero token count' : kind === 'unknown-missing' ? 'no token data' : null,
          canon, in: kind === 'failed' || kind.startsWith('unknown') ? 0 : inTok, out: kind === 'failed' || kind.startsWith('unknown') ? 0 : outTok,
        });
      }
      if (o.child) {
        subTask = base({ data: { main: [[{ json: { done: true } }]] }, metadata: { subExecution: { workflowId: DEFS.shared.id, executionId: '__child__' } } });
        push('Call shared summariser', subTask);
      }
    }

    const durMs = 800 + idx * 450;
    const ex = {
      id: null,
      finished: status === 'success',
      mode: o.mode ?? def.mode,
      retryOf: null,
      retrySuccessId: null,
      startedAt: iso(startMs),
      stoppedAt: iso(startMs + durMs),
      workflowId: def.id,
      waitTill: null,
      status,
    };
    if (tooLarge) {
      ex.dataTooLargeToDisplay = true; // the API drops both data and workflowData here
    } else {
      const data = { version: 1, startData: {}, resultData: { runData, lastNodeExecuted: def.trigger } };
      if (redacted) { data.resultData.runData = {}; data.redactionInfo = { isRedacted: true }; }
      if (o.parent) data.parentExecution = { executionId: '__parent__', workflowId: o.parent.def.id };
      ex.data = data;
      ex.workflowData = { id: def.id, name: def.name, active: true, nodes: def.nodes, connections: {}, tags: def.allTags.map(tagObj), settings: {} };
    }
    return { ex, subTask, truth: { def, calls: truthCalls, llm: isLlm, dataState: tooLarge ? 'too-large' : redacted ? 'redacted' : 'ok' } };
  }

  tops.forEach((top, i) => {
    const day = R.int(0, days - 1);
    const sec = Math.min(day * 86400 + R.int(7 * 3600, 21 * 3600), span);
    const startMs = t0 + sec * 1000 + R.int(0, 999);
    if (top.orphan) {
      // a child whose parent run was pruned from the export: only the parent's workflow id is known
      const s = buildExecution(DEFS.shared, startMs, { mode: 'integrated', parent: { def: DEFS.report } });
      s.ex.data.parentExecution.executionId = String(900000 + shells.length);
      s.truth.client = CLIENTS.cedar; s.truth.via = 'orphan';
      shells.push({ startMs, seq: seq++, ...s });
      return;
    }
    if (top.direct) {
      const s = buildExecution(DEFS.shared, startMs, { mode: 'manual' });
      s.truth.client = 'untagged'; s.truth.via = 'default';
      shells.push({ startMs, seq: seq++, ...s });
      return;
    }
    const withChild = top.def.key === 'report' || leadWithChild.has(i);
    const p = buildExecution(top.def, startMs, { child: withChild });
    p.truth.client = top.def.client ?? 'untagged'; p.truth.via = top.def.client ? 'tag' : 'default';
    shells.push({ startMs, seq: seq++, ...p });
    if (withChild) {
      // the child exists even when the parent's data is unavailable (too large), as it does in a real instance
      const cStart = startMs + R.int(1500, 4000);
      const c = buildExecution(DEFS.shared, cStart, { mode: 'integrated', parent: { def: top.def } });
      c.truth.client = p.truth.client; c.truth.via = 'inherited';
      shells.push({ startMs: cStart, seq: seq++, ...c, parentShell: p });
    }
  });

  // ids in start order; then patch the parent/child links
  shells.sort((a, b) => a.startMs - b.startMs || a.seq - b.seq);
  shells.forEach((s, i) => { s.ex.id = 1001 + i; });
  for (const s of shells) {
    if (!s.parentShell) continue;
    s.ex.data.parentExecution.executionId = String(s.parentShell.ex.id);
    if (s.parentShell.subTask) s.parentShell.subTask.metadata.subExecution.executionId = String(s.ex.id);
  }
  if (shells.length !== N) throw new Error(`generator produced ${shells.length} executions, wanted ${N}`);

  if (JSON.stringify(shells.map((x) => x.ex)).match(/__child__|__parent__/)) throw new Error('unpatched execution link');

  // truth
  const priceOf = (canon) => {
    const p = priceModels[canon];
    return p ? { i: Math.round(p.input * 1000), o: Math.round(p.output * 1000) } : null;
  };
  const addCall = (agg, c) => {
    agg.calls++;
    if (c.kind === 'unknown') { agg.callsUnknown++; return; }
    if (c.kind === 'failed') { agg.callsFailed++; return; }
    const rep = c.kind === 'reported';
    if (rep) { agg.callsReported++; agg.inputTokensReported += c.in; agg.outputTokensReported += c.out; }
    else { agg.callsEstimated++; agg.inputTokensEstimated += c.in; agg.outputTokensEstimated += c.out; }
    const p = priceOf(c.canon);
    if (p) { const nano = c.in * p.i + c.out * p.o; if (rep) agg.costReportedNano += nano; else agg.costEstimatedNano += nano; }
    else { agg.unpricedCalls++; agg.unpricedTokens += c.in + c.out; }
  };

  const totals = newAgg();
  const byClient = {}; const byWorkflow = {}; const byModel = {};
  const dataStates = {}; const unknownCallsByReason = {}; const unpricedModels = new Set();
  const executionClient = {}; const executionUsage = {};
  let withLlm = 0; let withoutLlm = 0; let orphans = 0; let inherited = 0;
  for (const s of shells) {
    const t = s.truth;
    dataStates[t.dataState] = (dataStates[t.dataState] || 0) + 1;
    if (!t.llm) { withoutLlm++; continue; }
    withLlm++;
    const a = newAgg();
    a.executions = 1;
    const per = new Map();
    for (const c of t.calls) {
      addCall(a, c);
      if (!per.has(c.canon)) per.set(c.canon, newAgg());
      addCall(per.get(c.canon), c);
      if (c.kind === 'unknown') unknownCallsByReason[c.reason] = (unknownCallsByReason[c.reason] || 0) + 1;
      if ((c.kind === 'reported' || c.kind === 'estimated') && !priceOf(c.canon)) unpricedModels.add(c.canon);
    }
    const usage = usageOf(t.calls);
    if (usage === 'unknown') a.executionsUnknown = 1;
    if (usage === 'partial') a.executionsPartial = 1;
    addInto(totals, a);
    const cl = (byClient[t.client] ??= newAgg()); addInto(cl, a);
    const wf = (byWorkflow[t.def.id] ??= { name: t.def.name, ...newAgg() }); addInto(wf, a);
    for (const [canon, m] of per) { m.executions = 1; addInto((byModel[canon] ??= newAgg()), m); }
    executionClient[s.ex.id] = t.client;
    executionUsage[s.ex.id] = usage;
    if (t.via === 'orphan') orphans++;
    if (t.via === 'inherited') inherited++;
  }
  const clientWorkflows = {};
  for (const s of shells) if (s.truth.llm) (clientWorkflows[s.truth.client] ??= new Set()).add(s.truth.def.id);
  for (const [name, set] of Object.entries(clientWorkflows)) byClient[name].workflowCount = set.size;

  const sortObj = (o) => Object.fromEntries(Object.keys(o).sort().map((x) => [x, o[x]]));
  const truth = {
    truthVersion: 1,
    note: 'SYNTHETIC. Computed by tools/make_executions.mjs from what it wrote, not by reading the data back.',
    seed, executions: N, days, start: startIso,
    priceTable: 'prices.example.json (example values, not real prices)',
    counts: { executionsTotal: N, executionsWithLlm: withLlm, executionsWithoutLlm: withoutLlm, childExecutions: shells.filter((s) => s.truth.via === 'inherited' || s.truth.via === 'orphan').length, orphanChildren: orphans, inheritedChildren: inherited },
    dataStates: sortObj(dataStates),
    unknownCallsByReason: sortObj(unknownCallsByReason),
    unpricedModels: [...unpricedModels].sort(),
    totals,
    byClient: sortObj(byClient),
    byWorkflow: sortObj(Object.fromEntries(Object.entries(byWorkflow).map(([id, v]) => [id, v]))),
    byModel: sortObj(byModel),
    executionClient, executionUsage,
  };

  const executions = shells.map((s) => s.ex).sort((a, b) => b.id - a.id); // the API returns newest first
  const workflows = Object.values(DEFS).map((d) => ({
    id: d.id, name: d.name, active: true, createdAt: iso(t0 - 86400000 * 20), updatedAt: iso(t0 - 86400000 * 2),
    tags: d.allTags.map((t) => ({ ...tagObj(t), createdAt: iso(t0 - 86400000 * 20), updatedAt: iso(t0 - 86400000 * 20) })),
    nodes: d.nodes, connections: {}, settings: {},
  }));
  return { executions, workflows, truth, window: { since: iso(t0), until: iso(t0 + days * 86400000) } };
}

// ------------------------------------------------------------------ command line
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m) throw new Error(`unknown argument: ${a}`);
    o[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
  }
  return o;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const a = parseArgs(process.argv.slice(2));
    const pricesPath = resolve(root, a.prices ?? 'prices.example.json');
    const prices = JSON.parse(readFileSync(pricesPath, 'utf8'));
    const out = resolve(root, a.out ?? 'samples');
    const g = generate({ seed: a.seed ? Number(a.seed) : undefined, executions: a.executions ? Number(a.executions) : undefined, days: a.days ? Number(a.days) : undefined, start: a.start, prices });
    mkdirSync(out, { recursive: true });
    const compact = (v) => JSON.stringify(v);
    writeFileSync(resolve(out, 'executions.json'), compact(g.executions));
    writeFileSync(resolve(out, 'workflows.json'), JSON.stringify({ data: g.workflows }, null, 1));
    writeFileSync(resolve(out, 'truth.json'), JSON.stringify(g.truth, null, 1));
    const bytes = Buffer.byteLength(compact(g.executions));
    console.log(`wrote ${g.executions.length} synthetic executions (${(bytes / 1048576).toFixed(2)} MiB) and ${g.workflows.length} workflows to ${out}`);
    console.log(`with LLM: ${g.truth.counts.executionsWithLlm}, without: ${g.truth.counts.executionsWithoutLlm}, calls: ${g.truth.totals.calls}`);
  } catch (e) {
    console.error('make_executions: ' + e.message);
    process.exit(2);
  }
}
