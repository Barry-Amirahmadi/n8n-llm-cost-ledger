# n8n LLM cost ledger

Reads the execution data an n8n instance already stores and shows the LLM tokens and cost of each **workflow**, each **client** and each **model**. It needs no change in any workflow, no proxy, no database login and no account. A static page and a command-line tool share one small module.

It started from a problem people post again and again on the n8n community forum: they run AI agents for several clients, n8n shows executions but not tokens, so they cannot say what a client costs. Evidence and sources are in [DISCOVERY.md](DISCOVERY.md).

> **Built and tested on synthetic data only.** Every number below comes from 2,000 (and, for speed, 10,000) invented executions made by a seeded generator, with the true answer written down at generation time. **It has never been run against a real n8n instance.** The shape of n8n's run data is read from n8n's source code at one commit, not observed on a live system. The prices in `prices.example.json` are examples, not real prices.

**It is a meter, not a brake.** It reports what n8n recorded after the fact. It does not stop, throttle or cap any workflow.

## Try it

Hosted copy of the page: https://barry-amirahmadi.github.io/n8n-llm-cost-ledger/ (it runs entirely in your browser; files you choose are not uploaded).

Serve the folder (module scripts do not load from `file://`) and open the page:

```
node tools/serve.mjs          # then open http://127.0.0.1:8080/
```

1. Press **Load the synthetic sample**, or choose your own executions JSON (and optionally a workflows JSON).
2. Check the **price table**. It starts with example prices and a warning; edit it, add models, or load a `prices.json`. Tick "I checked these prices" only when you did.
3. Set the **client rule** (default: a workflow tag `client:<name>`), and a period if you want one.
4. Read the report; download CSV, JSON or a static HTML copy.

Everything stays in the tab. The page has no server, and its Content-Security-Policy (`default-src 'none'`, `connect-src 'self'`) stops it from calling out even if it wanted to.

## Command line

Node 22 or later, no dependencies.

```
# from files you saved
node bin/n8n-llm-ledger.mjs --file executions.json --workflows workflows.json --out ledger-out

# straight from an n8n instance (GET requests only; the key comes from the environment and nowhere else)
N8N_API_KEY=... node bin/n8n-llm-ledger.mjs --base-url https://n8n.example.com --since 2026-10-01 --until 2026-11-01
```

It writes `ledger.json`, `executions.csv`, `by-client.csv`, `by-workflow.csv`, `by-model.csv` and `report.html` (no script in it), then prints a summary. Run with `--help` for every option. Exit codes: 0 done, 1 failed while running, 2 wrong command line.

The key needs only the `execution:list` and `workflow:list` scopes. In `--base-url` mode the tool:

- sends **GET requests only** (the mock records every request in the tests, and none is anything else);
- puts the key in the `X-N8N-API-KEY` header only, never in a URL, never in output, and **refuses** `--api-key`, `--key` and `--token` on the command line without echoing the value;
- does **not follow redirects**, so the key cannot be forwarded to another host;
- refuses plain `http://` to any host except this computer unless you pass `--allow-insecure-http`;
- pages with the API cursor, waits out `429` and `Retry-After`, retries `502/503/504`, and stops if the server repeats a cursor or `--max-pages` is reached (and says so).

`client-map.example.json` shows the optional client rule file.

## How the numbers are built

**Where the tokens are.** Chat-model sub-nodes store, per model call, `tokenUsage` (what the provider reported) or `tokenUsageEstimate` (n8n's own count, written when the provider reported no completion tokens). Vendor nodes such as "Message a model" store `metadata.tokenUsage = {inputTokens, outputTokens}`. The tool reads those and nothing else. Model names come from the first of: the run's tracing metadata, the response's `model_name`, the request options, the node's parameters.

**Rules it keeps.**

- Provider-reported and n8n-estimated tokens are **never added together**. They have separate columns and separate costs. One forum user measured n8n's estimate about 46% below the billed input tokens and 84% below the billed output tokens (self-reported, one agent); the estimate is a hint, not a bill.
- A call with no usable token data is **unknown**, and a call that errored is **failed**. Neither is counted as zero. An execution whose data was too large, redacted or unreadable is shown as unknown too.
- A model with no price is **unpriced**: its tokens are counted, its cost is left out, and it is flagged. A model name matches a price exactly, or after a trailing date is removed (`gpt-4o-mini-2024-07-18` matches `gpt-4o-mini`), or through an alias you define. Never by prefix.
- Money is **integer nano-USD** (price per 1M tokens times 1000, times tokens). Sums are exact and do not depend on the order of the input. Shown to 6 places.
- **Clients.** First match wins: workflow id map, workflow name map, tag map, then a tag starting with the prefix (`client:` by default). Two different client tags on one workflow give "ambiguous", never a guess. A sub-workflow with no rule of its own takes the client of the run that called it, through the links n8n stores in either direction. A call is counted once, in the run that made it.
- The same execution id seen twice (overlapping pages, or two files) is counted once.

## Test results

Run on 2026-11-27, Windows 10, Node 24.20.0, Chromium headless shell build 1243. The data comes from `tools/make_executions.mjs` (seed 20261127). Its `truth.json` is computed from what the generator wrote, not by reading the data back with the ledger.

| What | Command | Passed / total |
|---|---|---|
| Ledger against the ground truth, rules, hostile input, speed | `node --test tests/ledger.test.mjs` | 29 / 29 |
| Command line against files and a mock n8n API | `node --test tests/cli.test.mjs` | 16 / 16 |
| Both of the above | `npm test` | 45 / 45 (9.7 s) |
| Real page in headless Chrome, driven over DevTools, no screenshots | `npm run test:browser` | 13 / 13 (about 8 s) |

What the tests establish:

- On 2,000 synthetic executions over 30 days (8 workflows, 3 clients, 5 models; 1,900 of the executions ran an LLM, with 2,864 model calls) the ledger equals the truth **exactly**: all 17 count and money fields in the totals, in each of the 4 client rows (the 3 clients and "untagged") and 7 workflow rows, 14 of them in each of the 5 model rows, and the client and usage status of all 1,900 execution rows. Reported 2,565 calls, estimate only 248, unknown 38, failed 13; 52 calls on one unpriced model; 33 executions with unknown usage and 27 partly unknown.
- Shuffling the input, repeating pages, wrapping it as an API reply, as several replies or as n8n items, or passing the execution data as a JSON string gives byte-identical results.
- The same data through the mock API (21 requests: one page of workflows and 20 pages of 100 executions, GET only, the key only in the header) gives a `ledger.json` byte-identical to the file run. A redirect, a wrong key, a looping cursor, a persistent `503`, `429` with `Retry-After` and overlapping pages each behave as described above.
- In the browser, the totals, 13 stat cards, per-client cells, price edits and removals, period filter, client mapping and the exports agree with the truth to the unit. Editing one price changes the cost by exactly 150 nano-USD times the model's input tokens. Removing a price raises the unpriced-call count by exactly that model's calls.
- Hostile names (`<img onerror>`, `<script>`, `=HYPERLINK(...)`, `@SUM(A1)`) stay text in the page and are neutralised in CSV. After loading a hostile file the page created no element from it and ran no code.
- Privacy, measured: 21 requests in the whole browser session, every one a GET to this computer with no body, none to another host. A `fetch`, an image and a script aimed at another site were each refused by the Content-Security-Policy.
- On a phone-width screen (375 px) the page itself does not scroll sideways: scroll width 360 against a viewport of 360. The 5 wide tables scroll inside their own boxes. (This check caught a real overflow in the first version, which is fixed.)
- Test power: three deliberately injected bugs (estimates costed as reported, `since` made exclusive, unknown calls counted as reported) were each caught, by 4, 1 and 6 failing tests.

**Speed (measured, one machine).**

| Executions | Raw JSON | Ledger build | Command line, end to end | Browser, pick to report |
|---|---|---|---|---|
| 2,000 | 4.15 MiB | 64 ms | about 0.36 s | not timed |
| 10,000 | 20.6 MiB | 233 to 270 ms | 0.94 s | 382 ms |

The 10,000-execution runs also match their own ground truth exactly, in Node and in the browser.

## Synthetic data

`node tools/make_executions.mjs` writes `samples/executions.json`, `samples/workflows.json` and `samples/truth.json` (add `--executions 10000` for more). The same seed gives the same bytes; a test checks the committed files against the generator. It deliberately includes the awkward cases the ledger must not hide: n8n-estimate-only calls, calls with zero or missing usage, failed calls, a vendor node, three ways a model name is recorded, a model with no price, a shared sub-workflow called by two clients, a sub-workflow whose parent was pruned from the export, runs too large to return, redacted runs, a workflow with no LLM at all. The names (Alder Dental, Birch Logistics, Cedar Realty) are invented.

## Limits

- **No real n8n has been tried.** If your version stores usage somewhere else, the calls will show up as unknown rather than as zero, and the page will say how many. That is by design, and it is the first thing to check on real data.
- The mock API follows n8n's documented routes and fields. A live server may differ in ways the documentation does not show.
- n8n's token estimate can be far from the billed number, retries and failed calls carry no usage in the source read, and Anthropic cache tokens are folded into the input count, so cached tokens cannot be priced at a different rate. Provider dashboards remain the bill.
- The prices are examples. Nothing here knows your contract.
- Execution data must still exist: pruned executions are gone, and "save successful production executions" must have been on. The API is not available on n8n Cloud's free trial.
- A report after the fact, not a hard cap. If the real need is "stop at a limit", this is not that.
- `--since` stops paging once a whole page of results is older than the date, assuming the API lists newest first. The date filters are also sent to the server and applied again here.
- The static HTML report shows the first 500 execution rows; the CSV has all of them. The page refuses more than 400 MB of input; use the command line for that.
- Tested on Windows 10 with Node 24.20.0 only. Node 22 is the stated minimum and was not run, so that minimum is untested.

## Files

```
index.html, src/app.js, style.css, report.css   the page
src/ledger.js, report.js, csv.js                the shared module (pure; no clock, no network)
bin/n8n-llm-ledger.mjs                          the command line
prices.example.json, client-map.example.json    examples to copy
tools/make_executions.mjs, serve.mjs            synthetic data; local server
samples/                                        2,000 synthetic executions, workflows, truth
tests/                                          ledger, CLI, mock n8n API, browser
DISCOVERY.md, CASE-STUDY.md                     evidence and write-up
```
