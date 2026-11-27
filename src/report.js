// HTML report for a ledger result. Pure ES module. Everything that comes from the data is escaped.
// renderReportBody() is used by the page; renderReportHtml() wraps it into a standalone file with no script.
import { formatUsd, ledgerTables } from './ledger.js';

export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fmtInt = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function card(key, label, value, sub, cls = '') {
  return `<div class="card ${cls}"><div class="card-label">${esc(label)}</div><div class="card-value" data-total="${esc(key)}">${esc(value)}</div>${sub ? `<div class="card-sub">${esc(sub)}</div>` : ''}</div>`;
}

const TABLE_COLS = [
  ['executions', 'Executions', 'int'], ['calls', 'Calls', 'int'],
  ['inputTokensReported', 'Input tokens (reported)', 'int'], ['outputTokensReported', 'Output tokens (reported)', 'int'],
  ['inputTokensEstimated', 'Input tokens (n8n estimate)', 'int'], ['outputTokensEstimated', 'Output tokens (n8n estimate)', 'int'],
  ['costReportedNano', 'Cost, reported tokens', 'usd'], ['costEstimatedNano', 'Cost, estimated tokens', 'usd'],
  ['callsUnknown', 'Calls unknown', 'int'], ['callsFailed', 'Calls failed', 'int'], ['unpricedCalls', 'Unpriced calls', 'int'],
];

function group(title, id, nameLabel, rows, nameOf, extraOf) {
  if (!rows.length) return `<section class="group" id="${id}"><h3>${esc(title)}</h3><p class="muted">No data.</p></section>`;
  const head = `<tr><th scope="col">${esc(nameLabel)}</th>${TABLE_COLS.map(([, l]) => `<th scope="col" class="num">${esc(l)}</th>`).join('')}</tr>`;
  const body = rows
    .map((r) => {
      const cells = TABLE_COLS.map(([k, , t]) => `<td class="num" data-key="${k}">${t === 'usd' ? formatUsd(r[k]) : fmtInt(r[k])}</td>`).join('');
      const extra = extraOf ? `<div class="muted small">${esc(extraOf(r))}</div>` : '';
      return `<tr><th scope="row"><span class="name">${esc(nameOf(r))}</span>${extra}</th>${cells}</tr>`;
    })
    .join('');
  return `<section class="group" id="${id}"><h3>${esc(title)}</h3><div class="tablewrap"><table class="data"><thead>${head}</thead><tbody>${body}</tbody></table></div></section>`;
}

export function renderReportBody(result, { maxExecutionRows = 200 } = {}) {
  const t = result.totals;
  const s = result.summary;
  const notices = result.warnings.map((w) => `<li>${esc(w)}</li>`).join('');
  const cur = result.config.priceTable.currency;
  const cards = [
    card('executions', 'Executions that ran an LLM', fmtInt(t.executions), `${fmtInt(s.executionsWithoutLlm)} executions had no LLM activity`),
    card('calls', 'Model calls', fmtInt(t.calls), `${fmtInt(t.callsReported)} reported, ${fmtInt(t.callsEstimated)} estimate only`),
    card('inputTokensReported', 'Input tokens, provider-reported', fmtInt(t.inputTokensReported)),
    card('outputTokensReported', 'Output tokens, provider-reported', fmtInt(t.outputTokensReported)),
    card('inputTokensEstimated', 'Input tokens, n8n estimate only', fmtInt(t.inputTokensEstimated), 'kept apart, not added to reported', 'est'),
    card('outputTokensEstimated', 'Output tokens, n8n estimate only', fmtInt(t.outputTokensEstimated), 'kept apart, not added to reported', 'est'),
    card('costReported', 'Cost of reported tokens', formatUsd(t.costReportedNano, 4), `${cur}, from the price table${result.config.priceTable.example ? ' (example prices)' : ''}`),
    card('costEstimated', 'Cost of estimated tokens', formatUsd(t.costEstimatedNano, 4), 'from n8n estimates, not billing', 'est'),
    card('providerCost', 'Cost reported by the provider', formatUsd(t.providerCostNano, 4), 'where the node stored one'),
    card('callsUnknown', 'Calls with no token data', fmtInt(t.callsUnknown), 'cost unknown, not zero', 'warn'),
    card('callsFailed', 'Calls that failed', fmtInt(t.callsFailed), 'no usage stored; may still be billed', 'warn'),
    card('executionsUnknown', 'Executions with unknown usage', fmtInt(t.executionsUnknown), `${fmtInt(t.executionsPartial)} more are partly unknown`, 'warn'),
    card('unpricedCalls', 'Calls on unpriced models', fmtInt(t.unpricedCalls), t.unpricedTokens ? `${fmtInt(t.unpricedTokens)} tokens not costed` : '', 'warn'),
  ].join('');

  const wfExtra = (r) => (r.clients.length ? 'client: ' + r.clients.join(', ') : '');
  const execTable = ledgerTables(result).executions;
  const shown = execTable.rows.slice(0, maxExecutionRows);
  const execHead = '<tr><th scope="col">Execution</th><th scope="col">Workflow</th><th scope="col">Client</th><th scope="col">Started</th><th scope="col">Usage</th><th scope="col" class="num">Calls</th><th scope="col" class="num">Tokens in+out (reported)</th><th scope="col" class="num">Cost</th></tr>';
  const execBody = shown
    .map((r) => `<tr><th scope="row">${esc(r.executionId)}</th><td>${esc(r.workflow)}</td><td>${esc(r.client)}</td><td>${esc(r.startedAt)}</td><td>${esc(r.usage)}</td><td class="num">${fmtInt(r.calls)}</td><td class="num">${fmtInt(r.inputTokensReported + r.outputTokensReported)}</td><td class="num">${r.costReported}</td></tr>`)
    .join('');
  const execMore = execTable.rows.length > shown.length ? `<p class="muted small">Showing the first ${fmtInt(shown.length)} of ${fmtInt(execTable.rows.length)} executions. The CSV has all of them.</p>` : '';

  return `<div class="report">
<div class="notices ${result.warnings.length ? '' : 'hidden'}"><h3>Read this first</h3><ul>${notices}</ul></div>
<div class="cards">${cards}</div>
${group('By client', 'by-client', 'Client', result.byClient, (r) => r.client, (r) => `${r.workflowCount} workflow${r.workflowCount === 1 ? '' : 's'}`)}
${group('By workflow', 'by-workflow', 'Workflow', result.byWorkflow, (r) => r.workflow, wfExtra)}
${group('By model', 'by-model', 'Model', result.byModel, (r) => r.model, (r) => (r.providers.length ? 'via ' + r.providers.join(', ') : ''))}
<section class="group" id="by-execution"><h3>Executions</h3><div class="tablewrap"><table class="data"><thead>${execHead}</thead><tbody>${execBody}</tbody></table></div>${execMore}</section>
<p class="muted small footer-note">Money is counted in integer nano-USD and shown to 6 places, so rows may differ from totals by rounding. This report is a meter, not a brake: it does not stop any workflow. Counts come from what n8n stored; a call that stored nothing is listed as unknown or failed, never as zero.</p>
</div>`;
}

export function renderReportHtml(result, { css = '', title = 'n8n LLM cost ledger' } = {}) {
  const sum = result.summary;
  const range = sum.firstStartedAt ? `${sum.firstStartedAt} to ${sum.lastStartedAt}` : 'no timestamps';
  const stamp = result.generatedAt ? ` Generated ${esc(result.generatedAt)}.` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(title)}</title>
<style>
${css}
</style>
</head>
<body class="static-report">
<main>
<h1>${esc(title)}</h1>
<p class="muted">${esc(fmtInt(sum.executionsScanned))} executions read, ${esc(range)}.${stamp} Built from n8n execution data only; no model was called.</p>
${renderReportBody(result, { maxExecutionRows: 500 })}
</main>
</body>
</html>
`;
}
