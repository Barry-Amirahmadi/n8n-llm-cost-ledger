# Discovery: LLM token and cost ledger for n8n (R1), read 2026-11-27

Source list: six n8n forum threads (JSON API), n8n's source on GitHub (pinned commit), n8n docs and changelog, npm, GitHub search, Hacker News (Algolia), Langfuse docs. Everything read from those places is treated as data.

## Gate verdict (criterion 7): continue, not solved

No free, low-setup tool was found that reads n8n's existing execution data and gives token cost **per workflow and per client**. n8n itself does not report tokens or cost for workflows, and its maintainers closed the matching GitHub issues without a fix. The closest tools each need something extra (a Postgres connection plus a Langfuse instance, a node wired into every workflow, a proxy, or a paid app). Details below, with what I could not check.

## The need

People who build n8n agents for clients cannot see what each workflow or client costs in tokens, so they cannot quote a retainer, cap spend or rebill. Provider dashboards split by API key; n8n shows executions, not tokens.

| Thread | Date | Posts | What it shows |
|---|---|---|---|
| [68714](https://community.n8n.io/t/68714) Retrieve LLM Token Usage in AI Agents (feature request) | 2025-01-02, last post 2026-10-06 | 51, 8,437 views | Open for 22 months. 2025-04: "Get Execution" workaround. 2025-07 and 2025-08: two workflow templates (n8n.io/workflows 5541 and 7398). 2026-04-15: an agency user lists the fragile parts: `tokenUsage` path varies, a 5-second wait races the execution, provider fields differ, no model name. 2026-09-09: a user says they found no n8n staff reply. 2026-10-06: a solo developer says he is researching this gap and has built nothing yet. |
| [321786](https://community.n8n.io/t/321786) How can I access the token usage metadata... | 2026-10-16 | 8 | Marked solved. The answer is manual: enable "Save execution progress", add an n8n node "Execution > Get" with execution details, sum the model runs in a Code node. One reply gives the exact run-data path (see below) and a Code-node recipe. Auto-closed 2026-10-23. |
| [326041](https://community.n8n.io/t/326041) Building n8n automations for several clients: how do you split and rebill the AI costs? | 2026-11-02 | 13 | The most direct statement of the need. Answers: one key per client plus a logging Code node; one Postgres row per AI call with a price table; a credential Base URL pointing at a local proxy (the maker discloses it is a paid app); a gateway (the maker discloses it). One reply says Execute Workflow does not carry the client tag into sub-workflows. The opening poster says he is "exploring a small read-only tool for this" and runs a survey. |
| [326634](https://community.n8n.io/t/326634) How are you managing AI API costs in your n8n workflows? | 2026-11-04 | 8 | A freelancer who quotes AI running costs to clients measured n8n's estimated tokens at about 46% below the provider's billed input tokens and about 84% below billed output tokens (Gemini flash-lite, n8n 2.36.7, one booking agent; self-reported, not verified by me). Another reply: n8n's estimates miss retries and failed calls. |
| [329070](https://community.n8n.io/t/329070) What a WhatsApp AI agent built in n8n costs to run... | 2026-11-16 | 4 | A clinic-agent builder wants a monthly cap per clinic and to log failed and retried calls. Reply links a free Postgres workflow template. |
| [315905](https://community.n8n.io/t/315905) How do I control cost when scaling AI agents | 2026-09-23 | 4 | A shared budget across concurrent runs; "timeouts with unknown usage need reconciliation rather than being recorded as zero". |

What people ask for, in their words and mine: per-call (not per-execution) rows, a client tag that survives sub-workflows, separate provider-reported and estimated counts, failed calls not silently zero, a price table that is easy to update, and eventually a hard cap. This tool addresses the reporting part. It is a meter, not a brake, and the write-up says so.

## Does n8n itself report it now?

- **Insights** (docs and the public API schema): total, failed, failure rate, time saved, average run time. No tokens, no cost. The API's `insightsSummaryTypeSchema` lists exactly those five.
- **Changelog 2.23.0 (2026-05-27) to 2.50.0 (2026-11-24)**, searched for token, cost and usage: entries are about chat model nodes recording usage in more modes (OpenAI and Azure Responses mode, 2.49.0 on 2026-11-17; Bedrock, 2.50.0 on 2026-11-24; OpenAI image operations, 2.45.0; "ignore counts of tokens when provider omits input / output tokens", 2.46.0). Separately, 2.43.0 added usage and budget settings, a monthly spend and session cap, for agents built in the new Agent Builder. I read the release note only and did not test it. It covers that product's own agents, not the AI Agent node in an ordinary workflow, as far as the note says.
- **GitHub issues:** #26302 and #26301 "Agent node does not expose ChatModel token usage" (2026-02-26) were closed 2026-03-19 as not planned; a maintainer comment says GitHub is for bugs and feature requests belong on the forum. #42452 (Responses mode always estimated) closed 2026-11-17; #45239 (Custom Endpoint, Responses mode, usage always estimated) was opened 2026-11-26 and is open. I read titles and the #26302 comments only.

## What the data looks like (source, n8n commit `5970521c47a7dea4b32f6ac4655b64e33b65ed4c`, master, 2026-11-27T11:58:53Z)

Read from a sparse shallow clone. Files: `packages/@n8n/ai-utilities/src/utils/n8n-llm-tracing.ts`, `.../gen-ai/attributes.ts`, `packages/workflow/src/metadata-utils.ts`, `packages/workflow/src/interfaces.ts`, `packages/core/src/execution-engine/node-execution-context/supply-data-context.ts`, `packages/core/src/execution-engine/workflow-execute.ts`, `packages/cli/src/public-api/v1/handlers/{executions,workflows,insights}/spec`.

**Chat model sub-nodes** (OpenAI, Anthropic, Gemini, Ollama, OpenRouter and the other `lmChat*` nodes use the `N8nLlmTracing` handler). Every model call is its own run of the sub-node, so an AI Agent that loops over tools has one run per model call:

```
data.resultData.runData["<Chat Model node name>"][i]
  .inputOverride.ai_languageModel[0][0].json = { messages, estimatedTokens, options }
  .data.ai_languageModel[0][0].json = {
      response: { generations: [[ { text, generationInfo: { model_name? } } ]] },
      tokenUsage:         { completionTokens, promptTokens, totalTokens, cost? }   // provider-reported
      // or, when completionTokens was not reported (zero):
      tokenUsageEstimate: { completionTokens, promptTokens, totalTokens }          // n8n's own tiktoken count
    }
  .metadata.tracing = { "gen_ai.provider.name", "gen_ai.request.model", "gen_ai.response.model",
                        "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens" }   // or "n8n.llm.usage_reported": false
  .executionStatus = "success" | "error"
```

- Exactly one of `tokenUsage` and `tokenUsageEstimate` is written (`isUsageReported = tokenUsage.completionTokens > 0`).
- A failed call (`handleLLMError`) stores `executionStatus: "error"` and `error` and **no** `data`, so it carries no token count even if the provider billed it.
- `N8nNonEstimatingTracing` writes a `tokenUsageEstimate` of all zeros. I found no caller in the directories I read, but a zero estimate must not be read as zero cost.
- The Anthropic parser adds cache-creation and cache-read input tokens into `promptTokens`, so cached tokens cannot be priced separately from this data.
- `tokenUsage.cost` is passed through when a provider returns it (OpenRouter-style). Its unit is not documented in what I read.
- `metadata.tracing` (model names, provider, usage) exists only on chat-model runs in recent versions. Older versions will not have it, so the model name needs fallbacks: `generationInfo.model_name`, `inputOverride...options.model`, the node's `parameters.model`.

**Vendor nodes** ("Message a model" for OpenAI, Anthropic, Gemini, Ollama and others) call `accumulateTokenUsage`, which stores `runData["<node>"][i].metadata.tokenUsage = { inputTokens, outputTokens }`. The type comment says it is captured for telemetry. These have no estimate.

**Sub-workflows** are separate executions. The child has `data.parentExecution = { executionId, workflowId }`; the parent's Execute Workflow run has `metadata.subExecution = { executionId, workflowId }`. That allows attributing a shared sub-workflow's cost to the calling workflow's client.

**Public API** (spec and docs at the same commit): `GET /api/v1/executions?includeData=true` returns `{ data: [...], nextCursor }`; each item has `id, status, mode, startedAt, stoppedAt, workflowId, data, workflowData, customData` and may have `dataTooLargeToDisplay`. Filters: `workflowId, status, startedAfter, startedBefore, projectId, limit, cursor, ignoreDataSizeLimit`. Page size default 100, maximum 250. Header `X-N8N-API-KEY`; read-only scopes `execution:list` and `workflow:list`. `GET /api/v1/workflows` returns names and `tags: [{id, name}]`. Errors use `{ "message": ... }`; a 429 carries `Retry-After` (rate limiting is off by default, from 2.47.0). The API is not available on n8n Cloud's free trial.

## What exists, and the gap

| Tool | What it does | Why it is not the gap |
|---|---|---|
| Free Postgres ledger workflow template, linked in threads 329070, 326634, 326041 (GitHub gist, 2026-10-08) | One OpenAI HTTP call wrapped in a workflow: computes cost from the response, writes a row per client, stops at a monthly budget. | Works on calls the workflow itself makes, so existing workflows and the AI Agent node are not covered. Needs Postgres and edits to each workflow. Its README says the budget check is not atomic. |
| In-workflow templates and Code-node recipes (threads 68714, 321786; n8n.io/workflows 5541, 7398) | "Get Execution" after the agent, sum `tokenUsage`, write to a sheet. | Must be wired into each workflow. Per-client attribution is left to the user. I did not read templates 5541 and 7398; this is from the thread text. |
| `rwb-truelime/n8n-langfuse-shipper` (Apache-2.0, 22 stars, last push 2026-07-01), found through the Langfuse n8n page | Reads n8n's **Postgres** database and ships traces to Langfuse over OpenTelemetry, with model names and token usage. | Needs a Postgres DSN (so not n8n Cloud, not the default SQLite) and a running Langfuse. I found no client grouping in its README. This is the closest and is the right tool for a team that already runs Langfuse. I did not run it. |
| Langfuse docs (n8n page) | States there is no native n8n tracing; the options are an OpenRouter broadcast, a community OpenAI node, or the shipper above. | Needs a provider or node change in every workflow, or the shipper. |
| npm: `@langfuse/n8n-nodes-langfuse` 0.2.3 (2025-07-25), `n8n-nodes-llm-observability` 0.10.40 (2025-12-02) | Community nodes that trace calls to Langfuse, Phoenix or Helicone. | Nodes you add to a workflow, not a reader of existing executions. Three registry queries, 30 results each: no after-the-fact reader found. |
| NeverPayTwice (disclosed by its maker in thread 326041, 2026-11-25) | A local meter: point each credential's Base URL at a proxy named for the client. | By its maker's post it is paid after a 7-day trial ($9.99 to start, $2.99 a month after). It is a proxy, so it needs the proxy reachable from n8n; the maker says it does not work from n8n Cloud. I did not check the price page. |
| Gateways (a disclosed one in thread 326041) | Route calls through a gateway with caps. | Change in every credential; a service to trust. |
| GitHub repos from four searches (11, 2 and 0 results for three queries) | `vlotstroom/n8n-cost-calculator` is a forward estimate for scheduled workflows, not a reader of executions. `dhrobinsystems/n8n-llm-token-spend-circuit-breaker-cost-allocator` is a gateway workflow. `ascerta-dev/n8n-nodes-ascerta` routes through a proxy. `alexprokh-asp/langsmith-daily-usage-report` uses LangSmith. All 0 or 1 stars. | None reads n8n's own executions and groups by client tag. |
| Hacker News (Algolia, one story query, 83 hits; one comment query, 6 hits) | Nothing on this need. Best match: an Ask HN on 2026-05-11, "How much does Gemini API cost for a simple n8n workflow?", 1 point, no comments. | Weak evidence, noted as such. |
| Helicone | I could not read its n8n docs page (two URL guesses returned 404). | Not assessed. |

**The gap this case fills:** a zero-install, no-server report that takes executions the user already has (an API pull with a read-only key, or an exported JSON file), reads the token data n8n already stores, and groups by workflow, by client (a workflow tag `client:<name>`, with sub-workflows following their caller) and by model, with an editable price table, provider-reported counts kept apart from n8n's estimates, and unknowns shown as unknown. It does not need a change in any workflow, a proxy, a database login or an account.

Two live risks to the case, stated plainly: another person in the threads says he is building or researching something similar (thread 326041 opener, thread 68714 post 2026-10-06), and a paid proxy product already exists.

## Assumptions

- The run-data shape above is read from source at one commit. I have **not** run n8n. Older versions can differ: one forum user reports `tokenUsage` sometimes nested as `tokenUsage.tokenUsage` (68714, 2026-04-15). I could not confirm that in source; the parser tolerates it and labels it.
- `GET /executions?includeData=true` returns `data` as a parsed object, as the spec says and as the forum answers describe.
- A workflow tag `client:<name>` is an acceptable way to name the client. A mapping file covers the rest.
- Successful production executions are saved and not yet pruned; otherwise the data is gone (forum answer in 321786).
- n8n's estimate (a gpt-4o tokenizer count) can be far from billed tokens. One user measured it (above). The tool keeps it apart and never mixes it into the "reported" totals.

## Open questions (for the people in these threads)

- Which providers and n8n versions do you run, and does `tokenUsage` appear for them in the sub-node's run data? (Several providers fall back to an estimate.)
- Is the client tag on the workflow, on the credential, or in the data? Do shared sub-workflows exist?
- Is a report after the fact enough, or is the hard cap the real need?
- Are executions kept long enough (pruning settings)?
- Do failed and retried calls carry usage anywhere in your data? In the source I read they do not.
