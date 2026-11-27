# Case study: what did each client cost in LLM tokens? A ledger built from n8n's own execution data

*Draft written 2026-11-27. Status: built and tested on synthetic data only; never run against a real n8n instance; published 2026-11-27 at https://github.com/Barry-Amirahmadi/n8n-llm-cost-ledger; not yet delivered to anyone.*

## Problem

People who build AI agents in n8n for clients, or for several teams, cannot see what each workflow or each client costs in LLM tokens. n8n shows executions, durations and failures. It shows no tokens and no cost. The provider dashboard splits spend by API key, not by workflow or client. Without a per-client number they cannot quote a retainer, spot a runaway workflow or rebill the cost.

This is a recurring problem, not one person's post. On the n8n community forum I read six threads from the last 22 months:

- a feature request for token usage from the AI Agent node, open since January 2025 with 51 posts, whose answers are workarounds;
- a November 2026 thread titled "how do you split and rebill the AI costs" when building for several clients;
- a freelancer who quotes running costs to clients and measured n8n's estimate against the provider's bill;
- a builder of a WhatsApp agent who wants a monthly cap per clinic;
- two shorter threads about shared budgets and about reading usage from the execution data.

## Discovery

I treated "is it already solved?" as a gate and checked before building.

- **n8n itself.** The Insights feature reports total, failed, failure rate, time saved and run time: no tokens, no cost. The changelog from 2.23.0 to 2.50.0 (May to November 2026) adds token recording to more chat-model nodes, and budget settings for agents built in the new Agent Builder, which I read about but did not test. Two GitHub issues asking for token usage from the Agent node were closed as not planned in March 2026, with the answer that feature requests belong on the forum.
- **Existing tools.** A free Postgres template that wraps one OpenAI call; templates that add a Get Execution step to each workflow; a project that reads n8n's Postgres database and ships traces to Langfuse (it needs a Postgres login and a running Langfuse, and I found no client grouping in its README); community nodes that trace calls; a paid proxy that each credential must be pointed at. All need something extra. None reads existing executions and groups them by client.
- **What the data holds.** I read n8n's source at a pinned commit to find where usage is stored: per model call, either provider-reported counts or an n8n estimate (never both), in the chat-model sub-node's run data; vendor nodes keep input and output counts in run metadata; a failed call stores no usage at all; sub-workflows are separate executions linked to their parent in both directions.
- **Risks I noted.** The person who opened the "rebill" thread says he is exploring a small read-only tool, and another developer says he is researching the same gap. A paid proxy product exists.

Conclusion: the gate was not triggered. The need is real, still open, and the closest options each ask the user to change something. A report that needs no change in any workflow was worth building, with the honest framing that it is a meter, not a brake.

## Solution

One small pure module, three ways to use it.

- **The ledger** reads executions (the API reply, a saved array, or n8n items) and workflows, a price table and a client rule, and returns one row per execution that ran an LLM, plus totals per workflow, client and model.
- **A static page** takes the JSON files, shows the report, has an editable price table, and exports CSV, JSON and a static HTML copy. It has no server, and a strict Content-Security-Policy stops it from calling out.
- **A command line** (Node 22 or later, no dependencies) does the same from files, or pages through an n8n instance with GET requests only, the key from an environment variable only, no redirects followed, and a refusal of plain http to other hosts.

The rules that decide whether the numbers can be trusted came from the discovery:

- reported and estimated tokens are never added together, because one forum user measured n8n's estimate about 46% below the billed input tokens and about 84% below the billed output tokens (self-reported, one agent);
- a call with no usage, a failed call, and an execution whose data was too large or redacted are shown as **unknown or failed, never as zero**, because the forum asked for exactly this;
- a model with no price keeps its tokens and loses its cost, and is flagged;
- money is integer nano-USD, so sums are exact and independent of input order;
- the client is a workflow tag (`client:<name>`) or a mapping file, and a shared sub-workflow takes the client of the run that called it, because a reply in the forum thread says the tag does not carry into sub-workflows.

**Verification, on synthetic data.** A seeded generator makes 2,000 executions over 30 days: 8 workflows, 3 clients, 5 models, 2,864 model calls. It writes the true answer while it writes the data, and does not read the data back. The cases are the awkward ones: estimate-only calls, zero or missing usage, failed calls, a vendor node, model names recorded three different ways, a model with no price, a shared sub-workflow called by two clients, a sub-workflow whose parent was pruned, too-large and redacted runs.

- The ledger matches the truth exactly: all 17 count and money fields in the totals, the 4 client rows and the 7 workflow rows, plus the client and usage status of all 1,900 LLM executions. Of 2,864 calls, 2,565 were provider-reported, 248 estimate only, 38 unknown and 13 failed; 52 calls were on a model with no price.
- 45 command-line and ledger tests and 13 headless-browser tests pass. The browser tests read the DOM, not screenshots. They check the page against the truth, price edits to the unit, hostile names, no outside requests (a fetch, an image and a script aimed at another site were all refused), and layout at phone width, where the first version had a real overflow that the numbers caught.
- Three deliberately injected bugs were each caught by the tests.
- 10,000 executions (20.6 MiB) total in about a quarter of a second in Node and 382 ms from file pick to report in the browser, and match their truth exactly.

## Deployment

Not deployed. The page is a static folder (`index.html`, `src/`, `samples/`, `prices.example.json`) that any static host can serve; no hosted copy exists yet. The repository has not been created and nothing has been posted. The prices shipped are examples and are labelled as such everywhere they appear.

## Outcome

**Not delivered, and not tested on a real instance.** No one has used it, so there is no result about usefulness. What is measured is that the code does what it claims on data whose answer is known. What is not known: whether the data shape I read from n8n's source matches what real instances of different versions store, how often real providers omit usage, and whether a report after the fact is what people need, or whether the actual need is a hard cap.

## Next

- Share it where the need is stated, with a plain disclosure that it is a free project of mine and has only been tried on synthetic data (draft in `OUTREACH.md`), and ask someone with a real instance to run it on a handful of executions and report what shows as unknown.
- If the person exploring the same tool replies, compare notes rather than duplicate the work.
- Fix the parser for whatever real data shows. The first things to check are the usage fields of each provider, retried calls, and executions that were pruned.
- Only then consider the harder question: a cap or an alert, which needs to act before the money is spent, not after.
