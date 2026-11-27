// n8n LLM cost ledger: pure ES module, runs in the browser and in Node. No dependencies, no network, no clock.
//
// Input : executions as returned by GET /api/v1/executions?includeData=true (an array, or the
//         {data, nextCursor} envelope), workflows as returned by GET /api/v1/workflows, a price
//         table, and a client rule. Output: one row per execution that ran an LLM, plus totals
//         per workflow, per client and per model.
//
// Where the token counts are (read from n8n source, see DISCOVERY.md):
//   chat-model sub-node runs  data.resultData.runData[node][i].data.ai_languageModel[0][0].json
//                             .tokenUsage          provider-reported   {promptTokens, completionTokens, totalTokens, cost?}
//                             .tokenUsageEstimate  n8n's own estimate  {promptTokens, completionTokens, totalTokens}
//   vendor nodes (Message a model)   runData[node][i].metadata.tokenUsage = {inputTokens, outputTokens}
//
// Rules this module keeps:
//   * provider-reported and estimated counts are never added together;
//   * a call with no usable token data is "unknown" (or "failed" when the run errored), never zero;
//   * a model with no price is "unpriced": its tokens are counted, its cost is left out and flagged, never zero;
//   * all money is integer nano-USD, so sums do not depend on input order and are exact.

export const LEDGER_VERSION = 1;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const tokenInt = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ------------------------------------------------------------------ input helpers

/** Accepts an array, an API envelope {data: [...]}, an array of such envelopes, or n8n items [{json}]. */
export function normalizeList(input) {
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) {
    if (input.length > 0 && input.every((x) => isObj(x) && Array.isArray(x.data) && !('workflowId' in x) && !('nodes' in x))) {
      return input.flatMap((page) => page.data);
    }
    if (input.length > 0 && input.every((x) => isObj(x) && isObj(x.json) && Object.keys(x).length <= 3)) {
      return input.map((x) => x.json);
    }
    return input;
  }
  if (isObj(input) && Array.isArray(input.data)) return input.data;
  return [];
}

function tagNames(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const n = typeof t === 'string' ? t : isObj(t) ? t.name : null;
    if (str(n)) out.push(str(n));
  }
  return out;
}

// ------------------------------------------------------------------ models and prices

export function normalizeModel(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  if (s.startsWith('models/')) s = s.slice(7);
  if (s.endsWith(':latest')) s = s.slice(0, -7);
  return s;
}

/** Drops a trailing snapshot date or "-latest": gpt-4o-mini-2024-07-18 -> gpt-4o-mini. */
export function stripModelDate(name) {
  return name.replace(/(-\d{4}-\d{2}-\d{2}|-\d{8}|@\d{8}|-latest)$/, '');
}

/**
 * Price table: { currency, example, notice, models: { "<model>": { input, output } }, aliases: { "<name>": "<model>" } }
 * input and output are per 1M tokens. Returns integer nano-USD per token (price x 1000).
 */
export function parsePrices(raw) {
  const out = { parsed: true, currency: 'USD', example: false, notice: null, models: {}, aliases: {}, warnings: [] };
  if (!isObj(raw)) {
    out.warnings.push('The price table is not a JSON object; every model will be unpriced.');
    return out;
  }
  if (typeof raw.currency === 'string') out.currency = raw.currency;
  out.example = raw.example === true;
  out.notice = typeof raw.notice === 'string' ? raw.notice : null;
  for (const [name, p] of Object.entries(isObj(raw.models) ? raw.models : {})) {
    const key = normalizeModel(name);
    const inp = finiteNum(isObj(p) ? p.input : null);
    const outp = finiteNum(isObj(p) ? p.output : null);
    if (key === '' || inp === null || outp === null || inp < 0 || outp < 0) {
      out.warnings.push(`Price for "${name}" ignored: input and output must be numbers of at least 0.`);
      continue;
    }
    const inNano = Math.round(inp * 1000);
    const outNano = Math.round(outp * 1000);
    if (Math.abs(inp * 1000 - inNano) > 1e-6 || Math.abs(outp * 1000 - outNano) > 1e-6) {
      out.warnings.push(`Price for "${name}" has more than 3 decimals per 1M tokens and was rounded.`);
    }
    out.models[key] = { input: inp, output: outp, inNano, outNano };
  }
  for (const [alias, target] of Object.entries(isObj(raw.aliases) ? raw.aliases : {})) {
    const a = normalizeModel(alias);
    const t = normalizeModel(target);
    if (out.models[t]) out.aliases[a] = t;
    else out.warnings.push(`Alias "${alias}" points to "${target}", which is not in the price table.`);
  }
  return out;
}

/** Exact name, then the name without a snapshot date, then an alias. Never a prefix match. */
export function lookupPrice(prices, rawModel) {
  if (!rawModel) return null;
  const n = normalizeModel(rawModel);
  const cands = [n, stripModelDate(n)];
  for (const c of cands) if (prices.models[c]) return { key: c, price: prices.models[c] };
  for (const c of cands) {
    const t = prices.aliases[c];
    if (t) return { key: t, price: prices.models[t] };
  }
  return null;
}

// ------------------------------------------------------------------ clients

export function normalizeClientRule(raw) {
  const r = isObj(raw) ? raw : {};
  const map = (v) => (isObj(v) ? v : {});
  return {
    tagPrefix: typeof r.tagPrefix === 'string' && r.tagPrefix !== '' ? r.tagPrefix : 'client:',
    defaultClient: str(r.defaultClient) ?? str(r.default) ?? 'untagged',
    workflowId: map(r.workflowId),
    workflowName: map(r.workflowName),
    tag: map(r.tag),
  };
}

/** First level that gives an answer wins: workflow id map, workflow name map, tag map, tag prefix. */
function clientOfWorkflow(rule, wf) {
  const byId = str(rule.workflowId[wf.id]);
  if (byId) return { client: byId, source: 'map' };
  const byName = wf.name ? str(rule.workflowName[wf.name]) : null;
  if (byName) return { client: byName, source: 'map' };
  const fromMap = new Set();
  const fromPrefix = new Set();
  const prefix = rule.tagPrefix.toLowerCase();
  for (const t of wf.tags) {
    const m = str(rule.tag[t]);
    if (m) fromMap.add(m);
    if (t.toLowerCase().startsWith(prefix)) {
      const v = t.slice(rule.tagPrefix.length).trim();
      if (v) fromPrefix.add(v);
    }
  }
  for (const set of [fromMap, fromPrefix]) {
    if (set.size === 1) return { client: [...set][0], source: 'tag' };
    if (set.size > 1) return { client: 'ambiguous', source: 'ambiguous' };
  }
  return null;
}

/** Map of workflow id -> {id, name, tags, nodes} from GET /api/v1/workflows output (any shape normalizeList accepts). */
export function indexWorkflows(workflows) {
  const map = new Map();
  for (const w of normalizeList(workflows)) {
    if (!isObj(w) || w.id === undefined || w.id === null) continue;
    map.set(String(w.id), { id: String(w.id), name: str(w.name), tags: tagNames(w.tags), nodes: Array.isArray(w.nodes) ? w.nodes : null });
  }
  return map;
}

// ------------------------------------------------------------------ extraction (one execution -> slim record)

const PROVIDER_BY_CHAT_NODE = {
  lmchatalibabacloud: 'alibaba_cloud', lmchatanthropic: 'anthropic', lmchatawsbedrock: 'aws.bedrock',
  lmchatazureopenai: 'azure.ai.openai', lmchatcohere: 'cohere', lmchatdatabricks: 'databricks',
  lmchatdeepseek: 'deepseek', lmchatgooglegemini: 'gcp.gemini', lmchatgooglevertex: 'gcp.vertex_ai',
  lmchatgroq: 'groq', lmchatlemonade: 'lemonade', lmchatminimax: 'minimax', lmchatmistralcloud: 'mistral',
  lmchatmoonshot: 'moonshot_ai', lmchatnvidia: 'nvidia', lmchatollama: 'ollama', lmchatopenai: 'openai',
  lmchatopenrouter: 'openrouter', lmchatvercelaigateway: 'vercel.ai_gateway', lmchatxaigrok: 'x_ai',
};
const LANGCHAIN_PREFIX = '@n8n/n8n-nodes-langchain.';
const VENDOR_LLM_NODES = new Set(['openai', 'anthropic', 'googlegemini', 'ollama', 'alibabacloud', 'minimax', 'moonshot', 'custommodelendpoint']);

function nodeSuffix(type) {
  return typeof type === 'string' && type.startsWith(LANGCHAIN_PREFIX) ? type.slice(LANGCHAIN_PREFIX.length) : null;
}
const isChatModelType = (type) => /^lm[A-Z]/.test(nodeSuffix(type) ?? '');
const isVendorLlmType = (type) => VENDOR_LLM_NODES.has((nodeSuffix(type) ?? '').toLowerCase());

function paramString(v) {
  if (typeof v === 'string') return str(v);
  if (isObj(v)) return str(v.value);
  return null;
}
function nodeModel(node) {
  const p = node && isObj(node.parameters) ? node.parameters : null;
  if (!p) return null;
  return paramString(p.model) ?? paramString(p.modelName) ?? paramString(p.modelId) ?? paramString(isObj(p.options) ? p.options.model : null);
}

/**
 * Usage of one chat-model run from its output json.
 * Returns {kind:'reported'|'estimated', in, out, cost} or {kind:null, reason}.
 */
export function readChatUsage(json) {
  if (!isObj(json)) return { kind: null, reason: 'no token data' };
  let reason = 'no token data';
  let tu = json.tokenUsage;
  if (isObj(tu) && tokenInt(tu.promptTokens) === null && tokenInt(tu.completionTokens) === null && isObj(tu.tokenUsage)) {
    tu = tu.tokenUsage; // nested form reported on the forum (68714); not seen in source
  }
  if (isObj(tu)) {
    const p = tokenInt(tu.promptTokens);
    const c = tokenInt(tu.completionTokens);
    if (p !== null || c !== null) {
      const i = p ?? 0;
      const o = c ?? 0;
      if (i + o > 0) return { kind: 'reported', in: i, out: o, cost: finiteNum(tu.cost) ?? finiteNum(tu.totalCost) };
      reason = 'zero token count';
    } else reason = 'token data not numeric';
  } else if (json.tokenUsage !== undefined && json.tokenUsage !== null) reason = 'token data not numeric';
  const te = json.tokenUsageEstimate;
  if (isObj(te)) {
    const p = tokenInt(te.promptTokens);
    const c = tokenInt(te.completionTokens);
    if (p !== null || c !== null) {
      const i = p ?? 0;
      const o = c ?? 0;
      if (i + o > 0) return { kind: 'estimated', in: i, out: o, cost: null };
      if (reason === 'no token data') reason = 'zero estimate';
    } else if (reason === 'no token data') reason = 'token data not numeric';
  }
  return { kind: null, reason };
}

function chatModelName(task, json, node) {
  const tr = isObj(task.metadata) && isObj(task.metadata.tracing) ? task.metadata.tracing : null;
  const gen = isObj(json) && isObj(json.response) ? json.response.generations?.[0]?.[0] : null;
  const opts = task.inputOverride?.ai_languageModel?.[0]?.[0]?.json?.options;
  return (
    str(tr?.['gen_ai.response.model']) ??
    str(isObj(gen) && isObj(gen.generationInfo) ? gen.generationInfo.model_name : null) ??
    str(tr?.['gen_ai.request.model']) ??
    (isObj(opts) ? str(opts.model) ?? str(opts.modelName) ?? str(opts.model_name) : null) ??
    nodeModel(node) ??
    null
  );
}

/**
 * Reads one execution into a slim record. Never throws on odd input.
 * ctx.workflowsById (optional Map) supplies node lists and tags when the execution carries none.
 */
export function extractExecution(exec, ctx = {}) {
  const e = isObj(exec) ? exec : {};
  const wfd = isObj(e.workflowData) ? e.workflowData : {};
  const workflowId = str(String(e.workflowId ?? wfd.id ?? '')) ?? '';
  const listed = ctx.workflowsById ? ctx.workflowsById.get(workflowId) : null;
  const nodes = Array.isArray(wfd.nodes) ? wfd.nodes : Array.isArray(listed?.nodes) ? listed.nodes : [];
  const nodeByName = new Map();
  for (const n of nodes) if (isObj(n) && typeof n.name === 'string') nodeByName.set(n.name, n);
  const hasLlmNodes = nodes.some((n) => isObj(n) && (isChatModelType(n.type) || isVendorLlmType(n.type)));

  let data = e.data;
  let dataState = 'ok';
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = null; dataState = 'unreadable'; }
  }
  const runData = isObj(data) && isObj(data.resultData) && isObj(data.resultData.runData) ? data.resultData.runData : null;
  if (dataState === 'ok') {
    if (e.dataTooLargeToDisplay === true) dataState = 'too-large';
    else if (!runData) dataState = 'missing';
    else if (isObj(data.redactionInfo) && data.redactionInfo.isRedacted === true) dataState = 'redacted';
  }

  const calls = [];
  const subExecs = [];
  if (runData) {
    for (const nodeName of Object.keys(runData)) {
      const tasks = runData[nodeName];
      if (!Array.isArray(tasks)) continue;
      const node = nodeByName.get(nodeName);
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (!isObj(task)) continue;
        const md = isObj(task.metadata) ? task.metadata : null;
        if (md && isObj(md.subExecution) && str(String(md.subExecution.executionId ?? ''))) {
          subExecs.push({ executionId: String(md.subExecution.executionId), workflowId: str(String(md.subExecution.workflowId ?? '')) });
        }
        const isChat = isObj(task.data) ? 'ai_languageModel' in task.data : false;
        const isChatInput = isObj(task.inputOverride) ? 'ai_languageModel' in task.inputOverride : false;
        const failed = task.executionStatus === 'error' || (task.error !== undefined && task.error !== null);
        if (isChat || isChatInput) {
          const json = task.data?.ai_languageModel?.[0]?.[0]?.json;
          const u = readChatUsage(json);
          const model = chatModelName(task, json, node);
          const tr = md && isObj(md.tracing) ? md.tracing : null;
          const provider = str(tr?.['gen_ai.provider.name']) ?? PROVIDER_BY_CHAT_NODE[(nodeSuffix(node?.type) ?? '').toLowerCase()] ?? null;
          if (u.kind) calls.push({ node: nodeName, kind: u.kind, model, provider, in: u.in, out: u.out, cost: u.cost });
          else if (failed) calls.push({ node: nodeName, kind: 'failed', model, provider, in: 0, out: 0, cost: null, reason: 'run failed' });
          else if (task.executionStatus === 'running') calls.push({ node: nodeName, kind: 'unknown', model, provider, in: 0, out: 0, cost: null, reason: 'run not finished' });
          else calls.push({ node: nodeName, kind: 'unknown', model, provider, in: 0, out: 0, cost: null, reason: u.reason });
          continue;
        }
        const tu = md ? md.tokenUsage : null;
        if (isObj(tu) && (tokenInt(tu.inputTokens) !== null || tokenInt(tu.outputTokens) !== null)) {
          const inTok = tokenInt(tu.inputTokens) ?? 0;
          const outTok = tokenInt(tu.outputTokens) ?? 0;
          const provider = (nodeSuffix(node?.type) ?? '').toLowerCase() || null;
          if (inTok + outTok > 0) calls.push({ node: nodeName, kind: 'reported', model: nodeModel(node), provider, in: inTok, out: outTok, cost: null });
          else calls.push({ node: nodeName, kind: 'unknown', model: nodeModel(node), provider, in: 0, out: 0, cost: null, reason: 'zero token count' });
        } else if (node && isVendorLlmType(node.type)) {
          const provider = (nodeSuffix(node.type) ?? '').toLowerCase() || null;
          if (failed) calls.push({ node: nodeName, kind: 'failed', model: nodeModel(node), provider, in: 0, out: 0, cost: null, reason: 'run failed' });
          else calls.push({ node: nodeName, kind: 'unknown', model: nodeModel(node), provider, in: 0, out: 0, cost: null, reason: 'no token data' });
        }
      }
    }
  }

  const parent = isObj(data) && isObj(data.parentExecution) && str(String(data.parentExecution.executionId ?? ''))
    ? { executionId: String(data.parentExecution.executionId), workflowId: str(String(data.parentExecution.workflowId ?? '')) }
    : null;
  const started = str(e.startedAt) ?? str(e.createdAt);
  const ts = started ? Date.parse(started) : NaN;
  return {
    id: String(e.id ?? ''),
    workflowId,
    workflowName: str(wfd.name),
    tags: tagNames(wfd.tags),
    startedAt: started,
    ts: Number.isFinite(ts) ? ts : null,
    status: str(e.status) ?? (e.finished === true ? 'success' : null),
    mode: str(e.mode),
    dataState,
    hasLlmNodes,
    calls,
    subExecs,
    parent,
  };
}

// ------------------------------------------------------------------ aggregation

function newAgg() {
  return {
    executions: 0, calls: 0, callsReported: 0, callsEstimated: 0, callsUnknown: 0, callsFailed: 0,
    inputTokensReported: 0, outputTokensReported: 0, inputTokensEstimated: 0, outputTokensEstimated: 0,
    costReportedNano: 0, costEstimatedNano: 0, providerCostNano: 0, unpricedCalls: 0, unpricedTokens: 0,
    executionsUnknown: 0, executionsPartial: 0,
  };
}
const AGG_KEYS = Object.keys(newAgg());

function addAgg(t, s) {
  for (const k of AGG_KEYS) t[k] += s[k];
}

function addCall(agg, c, price) {
  agg.calls++;
  if (c.kind === 'unknown') { agg.callsUnknown++; return; }
  if (c.kind === 'failed') { agg.callsFailed++; return; }
  const reported = c.kind === 'reported';
  if (reported) {
    agg.callsReported++;
    agg.inputTokensReported += c.in;
    agg.outputTokensReported += c.out;
    if (c.cost !== null) agg.providerCostNano += Math.round(c.cost * 1e9);
  } else {
    agg.callsEstimated++;
    agg.inputTokensEstimated += c.in;
    agg.outputTokensEstimated += c.out;
  }
  if (price) {
    const nano = c.in * price.inNano + c.out * price.outNano;
    if (reported) agg.costReportedNano += nano;
    else agg.costEstimatedNano += nano;
  } else {
    agg.unpricedCalls++;
    agg.unpricedTokens += c.in + c.out;
  }
}

function usageStatus(a) {
  const withTokens = a.callsReported + a.callsEstimated;
  if (a.calls === 0) return 'unknown'; // data unavailable for a workflow that has LLM nodes
  if (withTokens === 0) return 'unknown';
  if (a.callsUnknown + a.callsFailed > 0) return 'partial';
  if (a.callsReported === 0) return 'estimated';
  if (a.callsEstimated === 0) return 'reported';
  return 'mixed';
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function cmpId(a, b) {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return a.length !== b.length ? a.length - b.length : cmp(a, b);
  return cmp(a, b);
}
function parseBound(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}
const totalCost = (a) => a.costReportedNano + a.costEstimatedNano;
function sortGroups(list, keyOf) {
  return list.sort((x, y) => totalCost(y) - totalCost(x) || cmp(keyOf(x), keyOf(y)));
}

/**
 * Build the ledger. Either pass raw `executions` (they are extracted here) or pre-extracted `records`.
 * Options: since (inclusive), until (exclusive), generatedAt (copied into the output only when given).
 */
export function buildLedger({ executions, records, workflows, prices, clientRule, since, until, generatedAt } = {}) {
  const workflowsById = indexWorkflows(workflows);
  const priceTable = prices && prices.parsed === true ? prices : parsePrices(prices);
  const rule = normalizeClientRule(clientRule);

  let recs = Array.isArray(records) ? records.slice() : normalizeList(executions).map((x) => extractExecution(x, { workflowsById }));

  // Drop repeated execution ids (overlapping pages). Keep the one with the most content, ties by text.
  const summary = {
    executionsScanned: 0, duplicatesDropped: 0, outsideWindow: 0, executionsWithLlm: 0, executionsWithoutLlm: 0,
    executionsUnknown: 0, executionsPartial: 0, dataStates: {}, unknownCallsByReason: {}, unpricedModels: [],
    window: { since: since ?? null, until: until ?? null },
    firstStartedAt: null, lastStartedAt: null,
  };
  const byId = new Map();
  for (const r of recs) {
    const prev = byId.get(r.id);
    if (!prev) { byId.set(r.id, r); continue; }
    summary.duplicatesDropped++;
    const a = JSON.stringify(prev);
    const b = JSON.stringify(r);
    if (b.length > a.length || (b.length === a.length && b > a)) byId.set(r.id, r);
  }
  recs = [...byId.values()];

  const sinceTs = parseBound(since);
  const untilTs = parseBound(until);
  if (sinceTs !== null || untilTs !== null) {
    recs = recs.filter((r) => {
      const ok = r.ts !== null && (sinceTs === null || r.ts >= sinceTs) && (untilTs === null || r.ts < untilTs);
      if (!ok) summary.outsideWindow++;
      return ok;
    });
  }
  summary.executionsScanned = recs.length;

  // Workflow facts: the list wins over what an execution carried, because tags are current tags.
  const wfInfo = (r) => {
    const l = workflowsById.get(r.workflowId);
    return { id: r.workflowId, name: l?.name ?? r.workflowName ?? (r.workflowId ? `workflow ${r.workflowId}` : '(unknown workflow)'), tags: l ? l.tags : r.tags };
  };
  const recById = new Map(recs.map((r) => [r.id, r]));
  // Parent links from both directions: child.data.parentExecution and parent task metadata.subExecution.
  const parentOf = new Map();
  for (const r of recs) if (r.parent) parentOf.set(r.id, r.parent);
  for (const r of recs) {
    for (const s of r.subExecs) if (!parentOf.has(s.executionId)) parentOf.set(s.executionId, { executionId: r.id, workflowId: r.workflowId });
  }
  const memo = new Map();
  const wfClient = (id, name, tags) => clientOfWorkflow(rule, { id, name, tags });
  function clientOf(r, seen = new Set()) {
    if (memo.has(r.id)) return memo.get(r.id);
    const info = wfInfo(r);
    let res = wfClient(info.id, info.name, info.tags);
    if (!res) {
      const p = parentOf.get(r.id);
      if (p && !seen.has(r.id)) {
        seen.add(r.id);
        const pr = recById.get(p.executionId);
        let inherited = null;
        if (pr) inherited = clientOf(pr, seen);
        else if (p.workflowId) {
          const l = workflowsById.get(p.workflowId);
          inherited = l ? wfClient(p.workflowId, l.name, l.tags) : null;
        }
        if (inherited && inherited.source !== 'default') res = { client: inherited.client, source: 'inherited' };
      }
    }
    if (!res) res = { client: rule.defaultClient, source: 'default' };
    memo.set(r.id, res);
    return res;
  }

  const rows = [];
  const total = newAgg();
  const byClient = new Map();
  const byWorkflow = new Map();
  const byModel = new Map();
  const unpriced = new Set();
  const noteReason = (reason) => { summary.unknownCallsByReason[reason] = (summary.unknownCallsByReason[reason] || 0) + 1; };
  const bump = (m, k, v) => { m[k] = (m[k] || 0) + v; };

  for (const r of recs) {
    bump(summary.dataStates, r.dataState, 1);
    if (r.ts !== null) {
      if (summary.firstStartedAt === null || r.startedAt < summary.firstStartedAt) summary.firstStartedAt = r.startedAt;
      if (summary.lastStartedAt === null || r.startedAt > summary.lastStartedAt) summary.lastStartedAt = r.startedAt;
    }
    const dataGone = r.dataState === 'too-large' || r.dataState === 'missing' || r.dataState === 'unreadable' || (r.dataState === 'redacted' && r.calls.length === 0);
    if (r.calls.length === 0 && !(r.hasLlmNodes && dataGone)) { summary.executionsWithoutLlm++; continue; }

    const agg = newAgg();
    const perModel = new Map();
    for (const c of r.calls) {
      const hit = c.model ? lookupPrice(priceTable, c.model) : null;
      const canon = c.model ? (hit ? hit.key : stripModelDate(normalizeModel(c.model))) : '(model not found)';
      addCall(agg, c, hit ? hit.price : null);
      let m = perModel.get(canon);
      if (!m) { m = { agg: newAgg(), providers: new Set() }; perModel.set(canon, m); }
      addCall(m.agg, c, hit ? hit.price : null);
      if (c.provider) m.providers.add(c.provider);
      if (c.kind === 'unknown') noteReason(c.reason);
      if (!hit && (c.kind === 'reported' || c.kind === 'estimated')) unpriced.add(canon);
    }
    const usage = usageStatus(agg);
    agg.executions = 1;
    if (usage === 'unknown') agg.executionsUnknown = 1;
    if (usage === 'partial') agg.executionsPartial = 1;
    summary.executionsWithLlm++;
    summary.executionsUnknown += agg.executionsUnknown;
    summary.executionsPartial += agg.executionsPartial;

    const info = wfInfo(r);
    const cl = clientOf(r);
    const notes = [];
    if (dataGone) notes.push(`execution data ${r.dataState}`);
    else if (r.dataState === 'redacted') notes.push('execution data redacted');
    const parentId = parentOf.get(r.id)?.executionId ?? null;
    rows.push({
      executionId: r.id, workflowId: r.workflowId, workflow: info.name, client: cl.client, clientSource: cl.source,
      startedAt: r.startedAt, status: r.status, mode: r.mode, usage, dataState: r.dataState,
      parentExecutionId: parentId,
      models: [...perModel.keys()].sort(),
      ...agg,
      notes,
    });
    addAgg(total, agg);

    const g = (map, key, init) => { let v = map.get(key); if (!v) { v = { ...init, agg: newAgg() }; map.set(key, v); } return v; };
    const gc = g(byClient, cl.client, { client: cl.client, workflows: new Set() });
    addAgg(gc.agg, agg);
    gc.workflows.add(r.workflowId || info.name);
    const gw = g(byWorkflow, r.workflowId || info.name, { workflowId: r.workflowId, workflow: info.name, clients: new Set() });
    addAgg(gw.agg, agg);
    gw.clients.add(cl.client);
    for (const [canon, m] of perModel) {
      const gm = g(byModel, canon, { model: canon, providers: new Set() });
      const one = { ...m.agg, executions: 1 };
      addAgg(gm.agg, one);
      for (const p of m.providers) gm.providers.add(p);
    }
  }

  rows.sort((a, b) => cmp(a.startedAt ?? '', b.startedAt ?? '') || cmpId(a.executionId, b.executionId));
  summary.unpricedModels = [...unpriced].sort();
  const sortedObj = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  summary.dataStates = sortedObj(summary.dataStates);
  summary.unknownCallsByReason = sortedObj(summary.unknownCallsByReason);

  const clients = sortGroups([...byClient.values()].map((v) => ({ client: v.client, workflowCount: v.workflows.size, ...v.agg })), (x) => x.client);
  const workflowsOut = sortGroups([...byWorkflow.values()].map((v) => ({ workflowId: v.workflowId, workflow: v.workflow, clients: [...v.clients].sort(), ...v.agg })), (x) => x.workflow + '\u0000' + x.workflowId);
  const models = sortGroups([...byModel.values()].map((v) => ({ model: v.model, providers: [...v.providers].sort(), ...v.agg })), (x) => x.model);

  const warnings = [...priceTable.warnings];
  if (priceTable.example) warnings.push('The price table is marked as example values. Costs are not real until you replace the prices with ones you checked.');
  if (total.callsEstimated > 0) warnings.push(`${total.callsEstimated} calls have only n8n's own token estimate. Estimates are reported separately and can differ a lot from what the provider billed.`);
  if (total.callsUnknown + total.callsFailed > 0) warnings.push(`${total.callsUnknown} calls carry no token data and ${total.callsFailed} calls failed; their cost is unknown and is not counted as zero.`);
  if (summary.executionsUnknown > 0) warnings.push(`${summary.executionsUnknown} executions ran or may have run an LLM but have no usable token data.`);
  if (total.unpricedCalls > 0) warnings.push(`${total.unpricedCalls} calls use models with no price (${summary.unpricedModels.join(', ')}); their tokens are counted but their cost is left out.`);
  if (summary.dataStates['too-large']) warnings.push(`${summary.dataStates['too-large']} executions were too large to include; fetch them again with the API option ignoreDataSizeLimit=true (command line: --ignore-data-size-limit).`);

  const out = {
    ledgerVersion: LEDGER_VERSION,
    units: { cost: 'nano-USD (1e-9 of the price table currency)', tokens: 'tokens', pricesPer: '1M tokens' },
    config: { clientRule: rule, priceTable: { currency: priceTable.currency, example: priceTable.example, models: Object.keys(priceTable.models).sort() }, since: since ?? null, until: until ?? null },
    summary,
    totals: total,
    byClient: clients,
    byWorkflow: workflowsOut,
    byModel: models,
    rows,
    warnings,
  };
  if (generatedAt) out.generatedAt = generatedAt;
  return out;
}

// ------------------------------------------------------------------ tables for CSV and the report

/** Format integer nano-USD as a decimal string with 6 places, rounded half up, using integers only. */
export function formatUsd(nano, places = 6) {
  const neg = nano < 0;
  const n = Math.abs(nano);
  const unit = 10 ** (9 - places);
  const scaled = Math.floor((n + unit / 2) / unit);
  const base = 10 ** places;
  const whole = Math.floor(scaled / base);
  const frac = String(scaled % base).padStart(places, '0');
  return (neg ? '-' : '') + whole + (places > 0 ? '.' + frac : '');
}

const COST_COLS = [
  { key: 'inputTokensReported', label: 'input_tokens_reported' },
  { key: 'outputTokensReported', label: 'output_tokens_reported' },
  { key: 'inputTokensEstimated', label: 'input_tokens_estimated' },
  { key: 'outputTokensEstimated', label: 'output_tokens_estimated' },
  { key: 'costReported', label: 'cost_reported_tokens' },
  { key: 'costEstimated', label: 'cost_estimated_tokens' },
  { key: 'providerCost', label: 'provider_reported_cost' },
  { key: 'unpricedCalls', label: 'unpriced_calls' },
];
const CALL_COLS = [
  { key: 'calls', label: 'llm_calls' },
  { key: 'callsReported', label: 'calls_reported' },
  { key: 'callsEstimated', label: 'calls_estimated' },
  { key: 'callsUnknown', label: 'calls_unknown' },
  { key: 'callsFailed', label: 'calls_failed' },
];
const decorate = (r) => ({ ...r, costReported: formatUsd(r.costReportedNano), costEstimated: formatUsd(r.costEstimatedNano), providerCost: formatUsd(r.providerCostNano) });

export function ledgerTables(result) {
  return {
    executions: {
      columns: [
        { key: 'executionId', label: 'execution_id' }, { key: 'workflowId', label: 'workflow_id' }, { key: 'workflow', label: 'workflow' },
        { key: 'client', label: 'client' }, { key: 'clientSource', label: 'client_source' }, { key: 'startedAt', label: 'started_at' },
        { key: 'status', label: 'status' }, { key: 'mode', label: 'mode' }, { key: 'usage', label: 'usage' },
        ...CALL_COLS, ...COST_COLS, { key: 'modelsText', label: 'models' }, { key: 'parentExecutionId', label: 'parent_execution_id' }, { key: 'notesText', label: 'notes' },
      ],
      rows: result.rows.map((r) => ({ ...decorate(r), modelsText: r.models.join('; '), notesText: r.notes.join('; ') })),
    },
    byClient: {
      columns: [{ key: 'client', label: 'client' }, { key: 'workflowCount', label: 'workflows' }, { key: 'executions', label: 'executions_with_llm' }, { key: 'executionsUnknown', label: 'executions_unknown' }, { key: 'executionsPartial', label: 'executions_partial' }, ...CALL_COLS, ...COST_COLS],
      rows: result.byClient.map(decorate),
    },
    byWorkflow: {
      columns: [{ key: 'workflowId', label: 'workflow_id' }, { key: 'workflow', label: 'workflow' }, { key: 'clientsText', label: 'clients' }, { key: 'executions', label: 'executions_with_llm' }, { key: 'executionsUnknown', label: 'executions_unknown' }, { key: 'executionsPartial', label: 'executions_partial' }, ...CALL_COLS, ...COST_COLS],
      rows: result.byWorkflow.map((r) => ({ ...decorate(r), clientsText: r.clients.join('; ') })),
    },
    byModel: {
      columns: [{ key: 'model', label: 'model' }, { key: 'providersText', label: 'providers' }, { key: 'executions', label: 'executions' }, ...CALL_COLS, ...COST_COLS],
      rows: result.byModel.map((r) => ({ ...decorate(r), providersText: r.providers.join('; ') })),
    },
  };
}
