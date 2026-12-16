# PCI DSS Page Tampering

A PCI DSS compliance system implementing requirements 6.4.3 (Script Management) and 11.6.1 (Detection and Alerting) to prevent page tampering and e-skimming attacks on payment pages.

Note: This repository is largely agent developed.

## Quick Start

### Basic Usage

Run with minimal required parameters:

```bash
npm start -- --repo https://github.com/org/inventory --git-token <YOUR_TOKEN>
```

This runs both inventory and detection workflows against all configured targets using default branches.

### Common Usage Examples

**Run all workflows with Slack alerts:**

```bash
npm start -- \
  --repo https://github.com/org/inventory \
  --git-token <YOUR_TOKEN> \
  --slack-token <YOUR_SLACK_TOKEN>
```

If you have your tokens in .env.secrets (see below for setup):

```bash
source .env.secrets
npm start -- \
  --repo $INVENTORY_REPO_URL \
  --git-token $INVENTORY_REPO_PAT \
  --slack-token $SLACK_OAUTH_TOKEN \
  --git-user-name $GIT_USER_NAME \
  --git-user-email $GIT_USER_EMAIL
```

**Run inventory only for a specific target:**

```bash
npm start -- \
  --mode inventory \
  --target 1.0 \
  --repo https://github.com/org/inventory \
  --git-token <YOUR_TOKEN>
```

**Run detection only against production:**

```bash
npm start -- \
  --mode detection \
  --repo https://github.com/org/inventory \
  --git-token <YOUR_TOKEN> \
  --slack-token <YOUR_SLACK_TOKEN>
```

**Compare queued real-user observations against the inventory:**

```bash
npm start -- \
  --mode rum-compare \
  --repo https://github.com/org/inventory \
  --git-token <YOUR_TOKEN> \
  --rum-queue-url https://sqs.ap-southeast-2.amazonaws.com/123456789012/rum-novel-observations \
  --slack-token <YOUR_SLACK_TOKEN>
```

**Use custom branches for inventory and detection:**

```bash
npm start -- \
  --repo https://github.com/org/inventory \
  --git-token <YOUR_TOKEN> \
  --inventory-branch inventory-updates \
  --detection-branch main
```

**Local testing with file:// protocol:**

```bash
npm start -- \
  --repo file:///path/to/local/inventory \
  --git-token dummy
```

## Workflows

The system runs one of five modes via `--mode`:

- **`inventory`** — visits staging/inventory URLs, discovers scripts and headers, pushes updates to the `inventory-updates` branch of the inventory repo, and opens a PR for review. Alerts on resources that need manual authorization.
- **`detection`** — visits production/detection URLs, compares what's loaded against the approved inventory on `main`, and alerts on anything unauthorized. Read-only against the inventory repo.
- **`all`** (default) — runs `inventory`, then `detection`.
- **`validate`** — runs as a CI check inside the inventory repo. Fully deserializes every `targets/*.json` (Zod schema, `createMatcher()`, workflow resolution) so malformed inventory cannot merge. No browser, no alerts, no push.
- **`rum-compare`** — drains first-sighting observations reported from real user sessions and evaluates them against the inventory with the same matcher pipeline: detection-pass observations raise `rum_*` alerts; inventory-pass observations feed the candidate PR flow. Read-only except for candidate PRs; hourly scheduling lives in the inventory repository. Requires `--rum-queue-url`. Browser-native CSP reports are **opt-in**: `rum_csp_violation_reported` fires only when the target's inventory configures `alerts.rum.cspViolationReported`; unset, CSP reports are recorded (archived and keyed for novelty) but raise no alert, because real-user CSP reports carry heavy browser-extension noise and there is no fallback destination for the category. Unlike every other mode, it reads ambient AWS credentials/region from the environment (e.g. an OIDC-assumed role in CI) — a deliberate carve-out from the CLI-parameters-only rule, since credentials do not belong on command lines. Deploying the browser agent and the collector that fill that queue is covered in [docs/rum/IMPLEMENTATION.md](docs/rum/IMPLEMENTATION.md); the scheduled canary that proves the pipeline is still alive is in [docs/rum/canary-workflow.md](docs/rum/canary-workflow.md).

The intended day-to-day cycle:

1. Inventory mode (against staging) discovers new scripts/headers, pushes them to `inventory-updates`, and opens a PR.
2. A human reviews the PR, adds authorization metadata for legitimate resources, and merges to `main`.
3. Detection mode (against production) reads from `main` and alerts on anything unauthorized.

### Multiple checkout workflows

One inventory file can run several checkout variations while keeping a single
authorised `scripts` and `headers` list. Configure each variation as a named
staging/production pair under `target.workflows`. The following snippet is the
value of `target`, not a complete inventory file:

```json
{
  "workflows": [
    {
      "id": "workflow-a",
      "inventory": { "type": "inventory", "url": "https://staging.example.com/workflow-a", "workflow": "workflow-a-staging.json" },
      "detection": { "type": "detection", "url": "https://www.example.com/workflow-a", "workflow": "workflow-a-production.json" }
    },
    {
      "id": "workflow-b",
      "inventory": { "type": "inventory", "url": "https://staging.example.com/workflow-b", "workflow": "workflow-b-staging.json" },
      "detection": { "type": "detection", "url": "https://www.example.com/workflow-b", "workflow": "workflow-b-production.json" }
    }
  ]
}
```

Inventory mode runs every `inventory` member and combines all observations
before calculating one update. Detection mode runs every matching `detection`
member against that same reviewed inventory. Variations in one inventory execute
serially so they do not contend for the same application or payment-provider
resources. Inventory files also run serially because their hosted payment
frames share one browser process. The legacy `target.inventory` /
`target.detection` form remains valid and is treated as workflow `default`.

Use `workflowMatcher` anywhere another matcher can be used. It matches the
stable workflow `id`, so entries can be shared or scoped as narrowly as needed:

```json
{
  "identifyWith": {
    "andMatcher": [{ "workflowMatcher": "^workflow-b$" }, { "hostMatcher": "^payments\\.example\\.com$" }]
  },
  "authoriseWith": {
    "contentMatcher": "^approved content$",
    "authorisationInfo": {
      "description": "Workflow B resource",
      "authorised": true,
      "date": "2026-07-28T00:00:00.000Z"
    }
  }
}
```

Omit `workflowMatcher` when an entry should apply to every variation. Newly
discovered resources are generated with an exact workflow matcher so approving
one variation cannot silently approve another.

### Scoping an entry to one pass

A workflow id names a checkout _variation_, and a variation owns both an
inventory target and a detection target — so `workflowMatcher` is live during
both passes. It cannot, on its own, authorise something for staging without
also trusting it in production.

`targetTypeMatcher` matches the pass that observed the resource, `inventory` or
`detection`. Combine the two when an origin belongs to one environment only:

```json
{
  "identifyWith": {
    "andMatcher": [{ "targetTypeMatcher": "^inventory$" }, { "nameMatcher": "^https://sandbox\\.provider\\.example/.+$" }]
  },
  "authoriseWith": {
    "urlMatcher": "^https://sandbox\\.provider\\.example/",
    "authorisationInfo": {
      "description": "Provider sandbox SDK, loaded by the staging checkout only",
      "authorised": true,
      "date": "2026-08-18T00:00:00.000Z"
    }
  }
}
```

The `identifyWith` decides _when the entry applies_; the `authoriseWith` is what
grants trust. Scoped this way, the entry matches the provider's sandbox origin
only while the inventory pass runs against staging. On the detection pass the
same origin matches nothing, so it comes back as an unknown script and alerts —
which is the point: a staging-only origin never earns trust on the production
payment page. `targetTypeMatcher` fails secure when the target type is
missing.

See [Branch Usage](#branch-usage) for the branch model and [CI Validation for the Inventory Repo](#ci-validation-for-the-inventory-repo) for the CI wiring.

## CLI Parameters

### Required Parameters

| Parameter             | Description                                                                                              | Example                            |
| --------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `--repo <url>`        | Inventory repository URL (HTTPS or file://)                                                              | `https://github.com/org/inventory` |
| `--git-token <token>` | Git authentication token (required for HTTPS; optional only for `--mode validate` with a `file://` repo) | `${{ secrets.GITHUB_TOKEN }}`      |

### Optional Parameters

| Parameter                   | Description                                                                                                      | Default                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `--mode <mode>`             | Execution mode: `inventory`, `detection`, `all`, `validate`, or `rum-compare`                                    | `all`                        |
| `--target <name>`           | Process specific target (e.g., "1.0")                                                                            | all targets                  |
| `--slack-token <token>`     | Slack token for alerts (logs to console if omitted)                                                              | -                            |
| `--inventory-branch <name>` | Branch for inventory operations                                                                                  | `inventory-updates`          |
| `--detection-branch <name>` | Branch for detection operations                                                                                  | `main`                       |
| `--git-user-name <name>`    | Git committer name for inventory updates                                                                         | `PCI DSS Page Tampering Bot` |
| `--git-user-email <email>`  | Git committer email for inventory updates                                                                        | `noreply@example.com`        |
| `--totp-seed <name>=<seed>` | Named base32 TOTP seed for `totp` workflow steps (repeatable)                                                    | -                            |
| `--rum-queue-url <url>`     | SQS queue URL (or `file://` dir for local testing) of novel RUM observations; required with `--mode rum-compare` | -                            |
| `--report-dir <path>`       | Directory for [auditor report](#auditor-report) artefacts                                                        | - (no report written)        |
| `--help`                    | Display help message and exit                                                                                    | -                            |

### TOTP Verification in Workflows

Workflows that must pass a one-time-password challenge (e.g. logging in to a payment flow behind MFA) can use a step action of type `totp`. It behaves like an `input` action, except the value is an RFC 6238 TOTP code (6 digits, 30-second window, HMAC-SHA1 — Google Authenticator-compatible) generated at the moment the step executes:

```json
{
  "description": "Enter one-time code",
  "waitFor": [{ "type": "input", "identifier": "otp" }],
  "action": { "type": "totp", "seedRef": "checkout-user" }
}
```

The workflow file carries only `seedRef` — a name. The seed itself is a durable credential and must **never** be committed to the inventory repository; supply it at runtime from a secret store:

```bash
npm start -- \
  --repo https://github.com/org/inventory \
  --git-token $TOKEN \
  --totp-seed checkout-user=$CHECKOUT_TOTP_SEED
```

`--totp-seed` is repeatable for multiple seeds. Seed values are validated as base32 at startup and never logged (startup logging prints seed names only). If a workflow references a seed name that wasn't provided, the target fails before any page navigation with an error naming the missing seed(s).

In the bundled GitHub Actions workflow, seeds are discovered by naming convention rather than hardcoded: every `<NAME>_TOTP_SEED` repository secret is passed as `--totp-seed <name>=<value>`, with the name derived from the prefix (`MY_TARGET_TOTP_SEED` → `my-target`). Adding a TOTP-protected target requires only a new secret — no workflow changes. When a step fires with less than 5 seconds left in the current TOTP window, the run waits for the next window so the code cannot expire mid-submission.

A code the page does not take can be retried, for a code field the page submits by itself once its digits are in (no separate Verify click). Mark the action `"autoSubmits": true`:

```json
{
  "description": "Enter one-time code (submits itself when complete)",
  "waitFor": [{ "type": "testid", "identifier": "otp-input" }],
  "action": { "type": "totp", "seedRef": "checkout-user", "autoSubmits": true }
}
```

After typing, such a step gives the code field 10 seconds to go away — the page moving on is the only sign of an accepted code — and if it is still showing, waits for the next 30-second window, looks the field up again, and types that window's code over the old digits — into the field itself, or the first input inside it when the step names a wrapper — up to three codes in all. The usual reason a valid code is refused is that it was already used: sign-in servers reject a code they have accepted once in the same window, so two runs signing in as the same account within one window (pushes to two repositories seconds apart, both starting a full run) would otherwise lose one sign-in. Give each monitoring account to one monitor; the retry covers an overlap, not a second consumer of the same account. A field that goes away for any other reason counts as accepted; a field that is gone, hidden, or (for a `frameUrl` step) in a frame no longer matching the pattern by the time the next window comes gets no further code; and if all three codes are refused the step carries on and the next step reports what the page shows. Without `autoSubmits` the step types one code and moves on, as before — a field that a later Verify click submits stays visible whatever the code, so it says nothing about whether the code was taken.

> **Note**: Automating TOTP means the second factor lives alongside the first in the same secrets store, which weakens what MFA provides for that account. Use a dedicated, least-privileged synthetic-monitoring account.

### A Step That Accepts More Than One Selector

An application can serve the same step in more than one shape — a route behind
a feature flag or experiment, say, where one session's link is
`/shop/catalogue` and another's `/shop/v2/catalogue`. A workflow written for one
shape times out on the other. Add `waitForAlternatives` to the step: a list of
further selector chains, each written exactly like `waitFor`, any one of which
also satisfies the step.

```json
{
  "description": "Open the catalogue",
  "waitFor": [{ "type": "href", "identifier": "/shop/catalogue" }],
  "waitForAlternatives": [[{ "type": "href", "identifier": "/shop/v2/catalogue" }]],
  "action": { "type": "navigate", "waitForNavigation": true }
}
```

Each chain is waited for on its own, all at once, and the first to have a
**visible** match wins; the step then acts through that chain (so a step with
alternatives always needs a visible target, where a step without them only
needs one present for an `escape` action). A hidden match of
one chain — a collapsed menu holding the other shape's link — never blocks a
visible match of another. `waitFor` stays required; the alternatives add to it
(at most four, none empty). They work wherever `waitFor` does, `frameUrl` steps
and text selectors such as `button` included. Prefer one selector when the page
has one shape: an alternative also widens what the step accepts, so add one only
for a shape you have seen the application serve. On a `paymentPage` step,
**every** chain must exist only on the card-entry page, exactly as `waitFor`
must, because the payment page is the document in which whichever chain matched
was found.

### Initial Workflow Timeout

Initial navigation, the first step's delay and selector wait, and any automatic
initial-page reloads share one five-minute deadline. Each navigation attempt is
limited to two minutes and receives no more than the time remaining in that
shared budget. If the first actionable element cannot be prepared in time, the
target fails with `Timed out preparing initial workflow content`; later steps
use their normal workflow or explicitly configured response timeout.

### Recovering a Transient Workflow Attempt

Workflows opt in to whole-workflow recovery by setting `retry.maxAttempts`
above one. Legacy workflows and definitions that omit the retry policy run
once, so missing boundary metadata can never enable unsafe replay. A retry
creates a new browser context and discards every script, header, cookie, and
storage value captured by the failed attempt. Only transient browser failures
such as timeouts, detached frames/contexts, and selected network resets are
retried. Configuration and trust failures still fail immediately.

Retries are allowed only before the workflow crosses a side-effect boundary.
A `click` with `waitForResponse` is a boundary automatically, because a failure
after dispatch cannot prove whether the remote operation occurred. Mark any
other potentially irreversible action explicitly on the step:

```json
{
  "description": "Confirm the external operation",
  "retryBoundary": true,
  "waitFor": [{ "type": "button", "identifier": "Confirm" }],
  "action": { "type": "click" }
}
```

The boundary is crossed immediately before action dispatch; a timeout while
waiting for its selector remains retryable. Nested popup steps use the same
rule. The workflow-level policy is optional:

```json
{
  "retry": { "maxAttempts": 3, "backoffMs": 2000 },
  "steps": []
}
```

`maxAttempts` includes the first attempt and is bounded to 1–3. `backoffMs` is
bounded to 0–30000 ms and receives a linear multiplier before later attempts.
Before opting in, audit every externally visible action and mark its boundary.

### Scoping a Run to the Payment Page

A workflow usually passes through pages that are not the payment page — a
product page, an upsell, a sign-in — and those pages can legitimately run
scripts that must never reach the card-entry page, a tag manager for instance.
Without help the monitor cannot tell them apart: it would alert on, and ask
for inventory entries for, every script the whole workflow touched. Mark the
step that runs on the payment page:

```json
{
  "description": "Card entry ready",
  "paymentPage": true,
  "waitFor": [{ "type": "span", "identifier": "Pay now" }],
  "action": { "type": "escape", "delay": 2500 }
}
```

The run is then scoped to the payment page's **SPA context**: the top-level
browser document in which this step's target was found, plus every script and
header observed in that same document — including anything an earlier route
loaded before a client-side (`pushState`) navigation brought the user there.
Pages loaded by a full navigation _before_ it are separate documents: they
are still compared and listed in the auditor report, labelled
`outside_payment`, but they are never alerted on and never produce inventory
pull-request entries. An earlier document leaves scope only when it is
genuinely a different page the payment page replaced — that is, when it
**never rendered a payment page path** (counting every route it reached by
client-side navigation, not only the URL it was loaded at) **and was never
current at or after the payment page**. So everything from the payment page
onwards stays in scope — a reload of the card form, a 3-D Secure redirect, a
confirmation page, an earlier page the browser restores from its
back/forward cache — and so does a failed render of the payment page that
reload recovery replaced, whether it was loaded at the payment path, routed
there, or replaced by the monitor's own recovery onto a different path.
Choose a step whose `waitFor` — and every one of its `waitForAlternatives` —
only exists on the card-entry page: scoping relies on whichever chain matched
to recognise the payment page, so a selector that also matches an earlier page
would let that page be taken for it.

Mark the **first** step that runs on the payment page, never a later one.
The rule is asymmetric: a marker placed too early is safe — the real payment
page then comes after it and stays in scope, so at worst less is scoped out —
but a marker placed too late can fail open, because the real payment page
would come before it and could leave scope. Where the card form sits in a
provider iframe, mark the step that types into the card-number field: framed
steps also get an exact check that the element found is still attached.

The boundary is the browser's own: Chrome's document identity (`loaderId`),
not step numbers. So if an application stops doing a full page load
before its payment page, the earlier pages' scripts land in the payment
document and are alerted on — a removed control shows up as findings, not as
silence. Anything the monitor cannot attribute to a document stays in scope,
and if the marked step's document cannot be read the whole run stays in
scope, exactly as without a marker; the auditor report then records the
payment page as `resolved: false`, so a marker that has stopped resolving is
visible. Once a workflow is scoped, `requiredOn` presence checks are judged
against what stays in scope: a required script or header found only on an
earlier page that left scope no longer satisfies them.

The marker is supported on top-level steps only — popup pages are not
observed — and several steps may be marked when a flow has more than one
payment document. Workflows without a marker behave exactly as before.

### When One Target Fails

A single target's workflow failing does not stop the run. The other variations in the pass still execute, the inventory diff and push still run for the observations that were made, and under `--mode all` the detection pass still follows an inventory pass that had failures. The failed target is:

- recorded in the auditor report (`run.status: "partial"`, with the error on that target's section),
- named in the end-of-run Slack summary under **Targets Failed**, with its pass and the error message, while the headline switches from :white_check_mark: to :warning: (some targets failed) or :red_circle: (every target failed),
- and reflected in the exit code: the process exits `2` after the summary has been sent, so a scheduled run with an unmonitored payment page still shows red.

The same rule applies to alerts the run produced but could not deliver. Slack rejects an oversize or malformed payload with HTTP 200 and `ok: false`; the tool records each such rejection, lists them in the summary under **Alerts Not Delivered** (alert kind, target, reason), and exits `2` for them too, because a finding nobody was told about is indistinguishable from a quiet run. This applies to the synthetic inventory and detection passes; `--mode rum-compare` reports delivery failures in its own summary and, by design, does not change its exit code for them. Table-based alerts are fitted to Slack's 10,000-character table budget before sending, with a note saying how many rows were cut and pointing at the auditor report for the full list.

The same rule applies to a script whose content the run could not read: the script arrived, but its body was gone before the monitor could hash it, or was still being read when the run's wait for it ran out, so it was neither compared nor alerted on. Every such script is listed in the auditor report under its target's `unreadScripts` and named in the summary under **Scripts Not Read** — URL, target, pass, workflow step and the page it was loaded on. A script on the payment page (or anywhere in an unscoped run) makes the run `partial`, switches the headline to :warning: and exits `2`, exactly like a failed target. A script on an earlier page the payment page replaced is listed under **Scripts Not Read Outside The Payment Page** for evidence and does not change the exit code. Chrome normally discards a page's response bodies as soon as the page starts navigating away; the monitor asks it to keep them — on the page and in every cross-site iframe, such as a card provider's hosted fields moving on to its 3-D Secure challenge — so scripts that finish loading as a "Pay" click leaves the payment page are read like any other. When the workflow ends, the monitor keeps the page open until no script has started or finished loading for a second, up to 15 seconds. A provider frame still loading its modules one after another is then waited out, rather than cut off between two of them.

The monitored page disables the HTTP cache before navigating, including cross-site iframe sessions. Each document fetches a fresh script body for comparison instead of revalidating a cached copy with HTTP 304. This adds network traffic and can lengthen workflows. An unexpected script 304 is recorded as unread in the document that revalidated it, even if an earlier document supplied a 200 body for that URL. In payment scope the run is partial and exits `2`; outside payment scope the record remains evidence only. Successful 200 responses served from cache are still compared normally. Earlier reports cannot recover a skipped 304 body; rerun affected targets to obtain evidence. Disabling cache also adds `Cache-Control: no-cache` and `Pragma: no-cache` to document and script requests, making the monitor distinguishable from an ordinary visit; a fresh fetch may differ from a returning user's cached version. Removing the cache-setting call restores caching while keeping the script-only 304 guard, so a payment script that revalidates with 304 will then make the run partial and exit `2`. Removing that call also loses header monitoring, including Content Security Policy (CSP), on documents revalidated with 304; the guard does not cover document responses. An empty successful script body is recorded as unread when the response has a positive content-length or came from cache; otherwise the empty script is logged without failing the run.

A script **request** that never got a response is different, and does not turn the run red. Chrome has been observed to report a script's response only once its body is complete, and a script cannot run before then, so a request still unanswered when the workflow ends — a URL the page built wrongly, a host that never answers, a frame torn down mid-request — never executed on the page and left nothing unexamined. Two backstops keep that inference safe: a script whose body is seen to finish loading although no response surfaced is recorded under **Scripts Not Read**, not here. Each one is still listed, as evidence: in the auditor report under its target's `unansweredRequests` (counted in `summary.requestsUnanswered`) and in the summary under **Script Requests Unanswered**, with the URL (origin and path, so a malformed URL shows in the shape the page requested it), target, pass, step and page. When the request's frame went away with the request outstanding — removed or navigated away by the page, or closed with the browser context — the entry also names the step running at that moment and the frame (origin and path), e.g. `issued at step 9, frame detached at step 9 (https://challenge.example/widget)`: a detach in the same step as one of the workflow's own clicks is worth a look, while a vendor frame replacing itself (a captcha widget re-creating its iframe) usually happens on its own schedule. The headline and exit code are unchanged. If a response does land after all, as the browser closes, the script arrived and was never compared: it moves to **Scripts Not Read** and the run exits `2`. The **Scripts Not Read**, **Scripts Not Read Outside The Payment Page** and **Script Requests Unanswered** lists in the run summary each show at most 20 rows — one per affected target first — and still name every further affected target on an "Also affected" line, so no target with an unread script goes unnamed, then point at the auditor report for the rest, which keeps the Slack message within its block limit; the report and the run log name every one. **Targets Failed** and **Alerts Not Delivered** are never truncated.

Only run-level failures abort the whole run: the inventory pull, the push or pull-request step, and the browser launch.

### Interacting with Embedded Payment Frames

Payment providers commonly isolate card fields in cross-origin iframes. Add a
`frameUrl` regular expression to a workflow step to run its `waitFor` selector
and action inside the matching frame that holds it. Providers with split card
fields put the number, expiry and CVC each in a frame of its own at the same
URL; the monitor waits in every matching frame at once and acts in the one
where the selector becomes visible. Without `frameUrl`, the step runs against
the top-level page as usual:

```json
{
  "description": "Enter the test card number",
  "frameUrl": "^https://payments\\.example\\.com/card-frame",
  "waitFor": [{ "type": "input", "identifier": "cardnumber" }],
  "action": { "type": "input", "value": "<provider test card>" }
}
```

Not every hosted card form gives its inputs a `name`. Where the provider
identifies fields by `id` instead, use the `id` selector type:

```json
{
  "description": "Enter the test card number",
  "frameUrl": "^https://payments\\.example\\.com/assets/checkout\\.",
  "waitFor": [{ "type": "id", "identifier": "credit_card_number" }],
  "action": { "type": "input", "value": "<provider test card>" }
}
```

Anchor frame matchers to a trusted HTTPS origin and the narrowest stable path.
The frame is resolved when the step executes, so dynamically mounted payment
frames are supported. The same mechanism works in nested `clickPopup` steps.
When a framed step times out, the error lists every matching frame and what it
held — `selector absent`, `selector present but not visible`, `selector
visible`, `unreachable (<error>)` when the probe itself failed (the frame
detached or its session closed), or `no answer` when the frame did not respond
in time — and counts repeated frame URLs rather than listing them once. For a
frame that gave no answer, it adds what Chrome said when asked directly over
that frame's own DevTools session in the same window: an answer suggests the
automation's handle on the frame stopped answering (a very slow renderer can
look the same), and no answer means the frame's renderer is not responding.

For a later step whose pre-action target occasionally fails to mount, set
`"reloadOnMissingTarget": true` on its action. This option requires an anchored
trusted `frameUrl`, preventing a redirected top-level page from receiving the
configured input. The monitor waits 30 seconds, navigates once to the current
HTTPS URL using GET, then resolves the trusted frame target again using the
normal workflow timeout. This recovery neither resubmits a POST that produced
the page nor replays the step's action; use it only when a GET of the current
route safely reconstructs the required state.

### Waiting for a Click Response

When a click starts asynchronous validation without a stable completion screen,
set `waitForResponse` to the expected response URL. The response listener is
registered before the click, uses the page's normal workflow timeout, and waits
for the matching response body to complete. The option is click-only and can be
combined with `waitForNavigation` when both signals are required:

```json
{
  "description": "Submit payment details",
  "waitFor": [{ "type": "button", "identifier": "Submit" }],
  "action": {
    "type": "click",
    "waitForResponse": "^https://api\\.payments\\.example/v1/validate(?:\\?.*)?$",
    "waitForResponseTimeout": 240000,
    "waitForResponseMethod": "POST",
    "waitForResponseStatuses": [200, 402],
    "waitForResponseBody": "\"code\"\\s*:\\s*\"card_declined\"",
    "postActionDelay": 2500
  }
}
```

The matcher must start with an anchored, exact HTTPS origin; keep its path as
narrow and as late in the operation as the integration permits. A preliminary
tokenization response is usually too early when the workflow needs to observe
subsequent authentication or validation resources. Optional
`waitForResponseTimeout` sets a bounded 1–300000 ms override for unusually slow
provider validation; otherwise the page's normal workflow timeout applies.
`waitForResponseMethod`, `waitForResponseStatuses`, and
`waitForResponseBody` optionally constrain the completion signal so blocked,
failed, or semantically different responses cannot satisfy a successful
workflow accidentally. The body option is a regular expression tested against
the completed response bytes decoded as UTF-8. `postActionDelay` adds a bounded
1–300000 ms settling window after all action completion signals, before the
monitor performs its next script scan.

### Date Placeholders in Target URLs

Booking-style targets often need a future date in the URL — a hardcoded date goes stale, and "today" runs out of availability late in the day. Target URLs may embed `{{date}}` or `{{date+Nd}}` placeholders, resolved to a UTC `YYYY-MM-DD` at navigation time:

```json
{
  "url": "https://staging.guest.example.com/venue?view=times&partySize=2&date={{date+2d}}"
}
```

## Branch Usage

The system uses different branches for different purposes:

### Inventory Branch (`--inventory-branch`)

- **Purpose**: Updates baseline inventory with newly discovered scripts/headers
- **Default**: `inventory-updates`
- **Behavior**: Reads from and pushes changes to this branch
- **Use case**: Staging/development environment monitoring to update approved resource list

### Detection Branch (`--detection-branch`)

- **Purpose**: Read-only comparison against stable inventory
- **Default**: `main`
- **Behavior**: Reads from this branch, never pushes changes
- **Use case**: Production monitoring against approved baselines

### Recommended Branch Strategy

1. **Inventory workflow** → `inventory-updates` branch
   - Runs against staging/inventory URLs
   - Adds new scripts/headers as they're discovered
   - Creates alerts for resources needing manual authorization
   - Reuses the update branch only while its pull request remains open; a
     branch with no open pull request is restarted from the current detection
     branch (`main` by default), and a replacement push is protected by
     `--force-with-lease`

2. **Detection workflow** → `main` branch
   - Runs against production/detection URLs
   - Compares against stable, reviewed inventory
   - Alerts on any unauthorized changes

3. **Review process**:
   - Review changes in `inventory-updates` branch
   - Add authorization metadata for legitimate resources
   - Merge to `main` after approval
   - Detection workflow now recognises these resources as authorized

### Example: Separate Review Workflow

```bash
# Step 1: Run inventory to discover new resources
npm start -- \
  --mode inventory \
  --inventory-branch inventory-updates \
  --repo https://github.com/org/inventory \
  --git-token <TOKEN>

# Step 2: Review and approve changes in inventory-updates branch
# (Manual review via pull request or direct commits)

# Step 3: Run detection against approved baseline
npm start -- \
  --mode detection \
  --detection-branch main \
  --repo https://github.com/org/inventory \
  --git-token <TOKEN> \
  --slack-token <SLACK_TOKEN>
```

## Auditor Report

Alerts describe exceptions. The auditor report describes **everything**: a full census of every script and header observed during a run, each mapped to the inventory matcher that authorised it — down to the file, JSON pointer and line number — together with the justification recorded against it.

Pass `--report-dir <path>` to produce one. Without the flag, no report is written and the run behaves exactly as before.

```bash
npm start -- \
  --mode detection \
  --repo https://github.com/org/inventory \
  --git-token <TOKEN> \
  --report-dir ./reports
```

### What an assessor gets

| Requirement                       | The question they ask                                    | Where the report answers it                                                                                                                                               |
| --------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **6.4.3** inventory of scripts    | "Is every script on the payment page in your inventory?" | The full census — every row, including `status: "unknown"`                                                                                                                |
| **6.4.3** written justification   | "Why is this script here?"                               | `authorisation.effective.description` and the full `authorisation.metadataPath` chain                                                                                     |
| **6.4.3** authorisation           | "Who approved it, and when?"                             | `authorisation.effective.authorised` / `.date`, plus `inventoryEntry.raw` (the entry as committed, with any `matcherRef` shown expanded to the definition it resolved to) |
| **6.4.3** integrity assurance     | "How do you know it has not changed?"                    | `observed.hash` and the authorising matcher (hash, anchored content, or provenance)                                                                                       |
| **11.6.1** detection and alerting | "Show me the mechanism ran, and what it found."          | `run` (mode, inventory commit, time window, status) and every non-`authorised` row                                                                                        |
| Both                              | "Where is this written down?"                            | `inventoryEntry.provenance` — `targets/2.0.json:184` plus the exact JSON pointer                                                                                          |

The provenance is specific, not approximate: for an entry authorised by one of several hashes it points at `/scripts/7/authoriseWith/hashes/2`, the hash that actually matched — not the entry as a whole.

### Output layout

```text
<report-dir>/index.html                            links both passes
<report-dir>/inventory/report.{json,html}
<report-dir>/inventory/inventory/targets/*.json    the inventory that pass read
<report-dir>/detection/report.{json,html}
<report-dir>/detection/inventory/targets/*.json
```

The HTML page is self-contained — no network access, no fonts, no images — so it opens from a downloaded CI artefact on a machine with no connectivity. It supports filtering by type and status, free-text search and a "findings only" view, and remains complete with JavaScript disabled (so print-to-PDF captures everything). The JSON is the canonical machine-readable form.

When a target's workflow marks its payment page (see [Scoping a Run to the Payment Page](#scoping-a-run-to-the-payment-page)), the target gains `paymentScope`: the redacted chain of pages the run loaded, each with its scope and the payment page marked, and the counts for the rows the run alerts on. When the payment page was identified, each row also carries `scope` — `payment` or `outside_payment`. When it was not, `paymentScope.resolved` is `false`, rows carry no `scope`, everything was alerted on, and the HTML report says so. `counts` remains the full census. Rows outside the payment page are shown with an **Outside payment page** badge, are left out of the "findings only" view and the job-summary findings, and were never alerted on.

One status filter starts **off**: **Not observed** — inventory entries that nothing on the page matched, either stale inventory or a resource that stopped loading. They are 6.4.3 hygiene signal rather than part of the census, so they are hidden until asked for. They are always present in the markup (and so in a JS-disabled read and in `unmatchedInventoryEntries` in the JSON); the filter only hides them. Being inventory entries rather than observations, they are exempt from the **Type** filter — an entry for a script may match an external or an inline one, so it belongs to neither bucket.

### The inventory travels with the report

Each pass ships a verbatim copy of the inventory files it read, under `<pass>/inventory/`. These are the exact bytes the provenance line numbers were computed against, so a reference like `targets/2.0.json:184` still resolves months later, when the branch has long since moved on — the artefact is self-contained evidence rather than a pointer at a moving target.

`run.inventorySources` lists each copy with its `sha256` and byte count, so an auditor can verify the copy was not altered after the fact, and can compare it against the commit named in `run.inventoryRef`:

```bash
jq -r '.run.inventorySources[] | "\(.sha256)  \(.copiedTo)"' detection/report.json | (cd detection && shasum -a 256 -c)
```

A target that used [shared matchers](#shared-matchers-sharedmatchersjson-matcherref) brings `shared/matchers.json` with it — provenance cites lines there too.

Each pass carries its own copy on purpose: under `--mode all` the two passes read different branches, so one shared copy would misrepresent at least one of them.

The tool always writes these copies when `--report-dir` is set. A publishing step may still strip them — this repository's own workflow does, see [In CI](#in-ci) — so "self-contained" describes what the tool emits, not necessarily what a given artefact carries.

> **Where you host the run matters.** These copies are the inventory repository's own bytes. If the workflow runs in a repository more widely readable than the inventory it monitors — a public repository monitoring a private inventory, say — the artefact publishes that inventory to everyone who can read the run. Host the run in the inventory repository itself, or exclude `**/inventory/**` from the upload as this repository's own workflow does.

<!-- markdownlint MD028: this comment keeps the two blockquotes distinct. -->

> **The copy is verbatim, and so is exempt from the redaction described below.** That is not an oversight — redacting it would change the byte count, break the `sha256` check against the committed file, and shift every line number the report cites, which is the whole point of shipping it. The redaction policy applies to what was _observed on the page_; the inventory is your own committed configuration, and the artefact reproduces it exactly as written. If a target URL in your inventory embeds a query token, expect to find it here. Treat the artefact as having the same sensitivity as the inventory repository itself, and scope who can download CI artefacts accordingly.

`--mode all` writes **two** reports, one per pass. The passes hit different URLs against different branches and evidence different requirements, and the inventory pass mutates the baseline mid-run — merged, a row's meaning would depend on which pass produced it. Both documents of a single invocation share a `run.correlationId`.

### What the report deliberately does not contain

- **Full script bodies.** `observed.hash` is the integrity anchor; `observed.contentExcerpt` is a 512-character excerpt for human recognition only. `contentLength` and `contentTruncated` are always present, so the truncation is itself auditable.
- **Query strings, fragments or credentials in URLs.** Removed before writing — from the script name, the `origin.url`, the content excerpt, and any URL embedded in a header value (a CSP `report-uri` commonly carries a per-request token). A signed URL or API key observed on the page cannot reach a CI artefact. The redacted form keeps a `[query-redacted]` marker, so an auditor can still see that a query was present.
- **Inventory files the run did not read.** The copy under `<pass>/inventory/` covers the targets that pass actually processed. Under `--target`, that is one file, not the whole repository — consistent with the partial-census labelling.
- **Raw control or bidirectional characters.** Replaced with a visible `⟨U+XXXX⟩` token, so a malicious excerpt cannot _render_ as something benign.

A run filtered with `--target` is labelled a **partial census** in both the document and the page banner; a run in which any target failed, or in which a script on the payment page could not be read (each listed under its target's `unreadScripts`, counted in `summary.scriptsUnread`), is marked `run.status: "partial"` with the gaps named. A short census is never presented as a clean one.

### Diffing between runs

Report generation introduces no volatility of its own: rows are given a total order, and everything inherently run-specific is confined to the `run` and `generator` blocks. Two runs over identical observations produce byte-identical documents once those blocks are removed:

```bash
diff <(jq 'del(.run, .generator)' a/report.json) <(jq 'del(.run, .generator)' b/report.json)
```

Real payment pages do still change between runs, and the report reflects that faithfully rather than hiding it. Expect legitimate differences from per-response CSP nonces, third-party scripts whose bytes change between deploys, `blob:` URLs (the browser mints a fresh identifier each load), and signed or session-scoped URLs in header values. A difference in this diff means the page changed — which is exactly what the report exists to show.

### Compatibility

`schemaVersion` is semver. Additive optional fields bump the minor; removing a field, changing its type, or changing what a value means bumps the major. Consumers should gate on the major version and tolerate unknown fields.

Row ids (`rowId`) are stable across runs for a given tool version, not forever: they hash the row's redacted URL among other fields, so 1.6.1 — which corrected the rendering of `blob:` URLs — changed the ids of every row whose URL is a `blob:` URL — blob-loaded scripts, and any header row recorded from a `blob:` response — and of nothing else. A derivation correction like that is a patch bump and a CHANGELOG entry.

One deliberate widening shipped as a minor: since 1.5.0, `run.status` is `"partial"` not only when a target failed but also when a script on the payment page could not be read — in which case `run.failures` can be empty and the gap is listed under `targets[].unreadScripts` (counted in `summary.scriptsUnread`). `partial` has always meant "this census is short, do not read it as clean", and this is a short census; a consumer that takes `partial` to imply a non-empty `failures` should check both lists.

1.6.0 adds `targets[].unansweredRequests` and `summary.requestsUnanswered`, and with them splits what 1.5.0 listed under `unreadScripts` with `status: 0` (every script request still without a response at the deadline) by the evidence available:

- **`unansweredRequests`** — no response and no sign the body ever finished loading. The script never ran, so these never make the run `partial`. A late non-script answer (a 404, a 502) leaves an entry here, with that status in its reason.
- **`unreadScripts` with `status: 0`** — the body is known to have finished loading (the browser reported the request finished, or Chrome reported its body loaded) although no response was surfaced, so the script may have run and was never compared. In payment scope these still make the run `partial`.

A 1.5.0 consumer that treated every `status: 0` entry as a gap stays correct for `unreadScripts`, and should read `unansweredRequests` as evidence.

1.7.0 adds initiator chains — `observed.initiatorChain` (and `alternateInitiatorChains` where the walk forked) on script rows, `initiatorChain` on `unansweredRequests` — and inherited authorisation: an `authorised` script row may carry `authorisation.inherited` (the granting script and the chain to it), in which case `identification` and `authorisation.matcher` are null and `inventoryEntry` is the **granting** entry, with `inventoryEntry.provenance.grantedBy` pointing at its `authorisesLoads`. `authorised` still means the inventory authorises the script; read `inherited` to learn how.

1.8.0 adds `detachedAtStep` and `detachedFrameUrl` to `unansweredRequests` entries: when the request's frame was detached with the request still outstanding — removed or navigated away by the page, or closed with the browser context (then the last step) — the workflow step running then and the frame's URL (origin and path). Both are optional and absent when no detach was seen; `step` still names the step that issued the request, and the entry and its `reason` mean what they meant.

1.9.0 adds shared matcher references: a provenance node (`authorisedBy` and its `children`) for a matcher the target wrote as `{ "matcherRef": name }` points into `shared/matchers.json` and carries `ref: { name, site }`, where `site` is the ref's location in the target file; `run.inventorySources` then lists `shared/matchers.json` too. Additive and optional.

1.10.0 adds `observed.frame` to external script rows from the synthetic passes. It says which frame the browser issued the script's request from: `issuedIn` is read when the request was sent, `respondedIn` when the response arrived, and `bound` is the frame a `document` hop binds to (an `initiatorHostMatcher` with `kinds`). An http(s) URL is reduced to origin and path; `about:blank` is shown as itself; any other URL, `blob:` included, is shown by its scheme alone. When `bound` is null, `unbound` says why: `no_frame` (a worker, or no frame with an http origin), `request_frame_unknown` (the frame had no origin, or none was recorded, when the request left), `response_frame_unknown`, `readings_disagree` (the frame changed origin in between), or `copies_disagree` (copies of the script with the same URL and hash came from frames on different origins, or one came from no frame). The kept copy's own reading comes first. A copy that lost its frame to its own request-time race is reported as `request_frame_unknown` even when a correctly bound copy followed it, so `copies_disagree` appears only when the kept copy's own readings bound a frame or found none. The HTML page shows the reason under the row, except for `no_frame`. The field is diagnostic only and changes no verdict. Use it when a vendor-frame entry identifies a script on one run and misses it on the next with the same URL, hash and chain: the row shows which reading lost the binding.

### In CI

The bundled `inventory-and-detection.yml` workflow passes `--report-dir reports` and uploads the directory as an `auditor-report-<run-id>-<attempt>` artefact with `if: always()`, so the evidence survives a failed detection run — the run an assessor is most likely to ask about.

It deliberately excludes `**/inventory/**` from the upload, because this repository is public and the inventory it monitors is not. **That artefact is therefore not self-contained**: its `file:line` citations and the "Inventory as scanned" links have nothing to resolve against, and the `sha256` values in `run.inventorySources` can only be checked by someone who fetches the matching files from the inventory repository at the commit named in `run.inventoryRef`. A workflow hosted in the inventory repository uploads `reports/` whole and does not have this gap — which is why the scheduled run lives there. A digest of the findings is also appended to the GitHub Actions job summary.

The end-of-run Slack summary carries a **View run & download** button linking the workflow run page. That is deliberately the run page rather than the artifact itself: the artifact is uploaded by a workflow step that runs _after_ the tool exits, so it has no URL at the moment the notification is sent. The run page is the better destination regardless — the artefact is one click away, and the job-summary digest of findings renders on that same page. Outside CI the notification lists the written file paths instead.

> **Retention:** the workflow configures `retention-days: 90`. That is the ceiling for a public repository; private and internal repositories allow up to 400 days, and an organisation or enterprise policy may cap it lower still. Either way, PCI evidence retention is typically twelve months, so treat the artefact as a convenience copy, **not** the system of record. Archive it elsewhere if you need to satisfy a retention requirement.

## GitHub Actions Setup

For GitHub Actions, pass secrets via CLI parameters:

```yaml
- name: Run PCI DSS monitoring
  run: |
    npm start -- \
      --repo https://github.com/${{ github.repository }}-inventory \
      --git-token ${{ secrets.INVENTORY_REPO_PAT }} \
      --slack-token ${{ secrets.SLACK_TOKEN }} \
      --inventory-branch inventory-updates \
      --detection-branch main \
      --git-user-name 'PCI DSS Bot' \
      --git-user-email 'pci-bot@example.com'
```

### Bundled Workflows

These GitHub Actions workflows ship with this repo under [.github/workflows/](.github/workflows/):

#### [ci.yml](.github/workflows/ci.yml) — Continuous Integration

Runs on every push to `main`, every pull request, and on manual dispatch. Installs dependencies, audits them at `--audit-level=high`, then runs linting, type checking, unit tests, and integration tests on Node 24. Its `continuous-integration (24.x)` job is a required status check on `main`, pinned to GitHub Actions so a commit status of the same name from anywhere else cannot satisfy it. The check is named after the job and its Node matrix value: renaming the job or changing the matrix blocks every pull request until branch protection is updated to match.

#### [inventory-and-detection.yml](.github/workflows/inventory-and-detection.yml) — On-demand and post-merge monitoring

Triggers:

- **`workflow_dispatch`**: manual run with optional `mode` (`all` / `inventory` / `detection`) and `target` inputs — useful for ad-hoc inventory sweeps or re-running detection after a fix.
- **Push to `main`**: runs after merges so newly-approved inventory takes effect immediately.

There is **no schedule here.** The daily run moved to the inventory repository, because the auditor report's artefact carries that repository's files verbatim and this repository is public — see [In CI](#in-ci).

Both remaining triggers are still **full production runs** against the real inventory: `--mode all` writes to the inventory repository, opens a pull request there, and sends Slack alerts. They are not dry runs.

Requires repo secrets `INVENTORY_REPO_PAT` and `SLACK_OAUTH_TOKEN`, and repo variables `INVENTORY_REPO_URL`, `GIT_USER_NAME`, `GIT_USER_EMAIL`. Runs inside the `ghcr.io/puppeteer/puppeteer` image whose tag is read from the `puppeteer` version in `package-lock.json` at run time, so the bundled Chrome always matches the build the app launches and there is no image tag to bump.

#### [infra.yml](.github/workflows/infra.yml) — Terraform module checks

Runs on manual dispatch and on pushes to `main` and pull requests that touch `infra/**` or `.tflint.hcl` — a paths filter, because every step downloads provider schemas from the registry and the Terraform sources change far less often than `src/`. Checks formatting (`terraform fmt -check -recursive`), lints with TFLint, then runs the mocked-provider `terraform test` suites for the modules and both example stacks, and finally the source-level no-VPC guard (`infra/tests/no-vpc-check.sh`). No cloud credentials are involved — nothing is planned against a real account.

#### Dependency updates — no workflow

Renovate merges its own minor and patch updates of stable (≥ 1.0) packages once every check on the branch is green ([renovate.json](renovate.json)). Majors, any update to a 0.x package, package replacements and updates Renovate raises from vulnerability alerts wait for a human. Renovate proposes an npm version only once it is three days old, and regenerates the lockfile with the same cutoff (`npm install --before`), so transitive versions it re-resolves are held too — unless a version already locked is newer than the cutoff, in which case it retries without one. A merge Renovate makes does not start a production run of `inventory-and-detection.yml`.

No workflow approves or merges anything. An earlier `workflow_run` workflow did: it approved each Renovate PR with `GITHUB_TOKEN` to satisfy the review requirement, and chose which PR to merge by a commit lookup it never checked against the PR's author or head.

#### [release.yml](.github/workflows/release.yml) — Versioned release artefacts

Runs when a semver tag (`vX.Y.Z`) is pushed. Rebuilds the browser RUM agent with the tag version injected (so beacons report the real `agentVersion`), then creates a GitHub release carrying the agent bundle with its SHA-256 and SRI string, the collector package with its SHA-256, and a ready-to-paste inventory entry snippet (hash-pinned, `requiredOn` both passes, shipped `authorised: false` so the adopter reviews before enabling). The Terraform modules under `infra/` are consumed from this repository at the same tag. Every user-facing change should land with a [CHANGELOG.md](CHANGELOG.md) entry so the tag's changelog is complete — see [CONTRIBUTING.md](CONTRIBUTING.md).

For wiring `--mode validate` into the **inventory repo's** CI (a separate repo), see [CI Validation for the Inventory Repo](#ci-validation-for-the-inventory-repo) below.

## CI Validation for the Inventory Repo

The `validate` mode is designed to run as a pre-merge CI check in the script-inventory repository. It exercises the same code paths the runtime tool uses to load inventory files, so anything that passes CI will also load in production.

### What validate mode does

1. Clones the inventory repo (supports `file://` for the CI's local checkout) and switches to the requested branch.
2. Reads `shared/matchers.json` when present, and every `targets/*.json` file, expanding each `{ "matcherRef" }` from the shared file (an unknown name, or a definition carrying `authorisationInfo`, fails here).
3. Parses each file with `RawInventorySchema` (catches bad regex patterns, missing fields, malformed hashes, unsupported matcher shapes).
4. Runs `createMatcher()` on every `identifyWith` and `authoriseWith` tree (catches any matcher construction failures that slip past schema).
5. Resolves every `workflow` reference via `WorkflowDefinitionSchema` (catches dangling workflow files and malformed workflow definitions).
6. Exits 0 on success, or non-zero with a contextual error message on failure.

It does **not** launch Puppeteer, hit the monitored URLs, send alerts, or push any changes.

### Local invocation

Against a local checkout of the inventory repo:

```bash
npm start -- --mode validate --repo file://$PWD
```

`--git-token` is not required when `--repo` is a `file://` URL in validate mode.

### Exit codes

| Code | Meaning                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | All inventory files fully deserialize                                                                                                      |
| 1    | CLI argument validation error (malformed `--repo`, missing `--git-token` for HTTPS, etc.)                                                  |
| 2    | Inventory or execution error (schema failure in an inventory file, invalid regex, malformed matcher, missing workflow file, clone failure) |

For inventory-file validation failures, exit-2 messages name the offending file — e.g. `Validation failed for inventory file '1.0.json': Invalid regex in nameMatcher at "scripts.0.identifyWith.nameMatcher"`. Pre-read failures (clone failures, branch checkout errors) surface the underlying git error without a file qualifier.

### GitHub Actions wiring (for the script-inventory repo)

Check out this tool alongside the inventory repo and run validate mode against the inventory's working tree. Pass `GITHUB_HEAD_REF` as `--inventory-branch` so the validation runs against the PR branch rather than the default branch.

```yaml
jobs:
  validate-inventory:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout inventory repo
        uses: actions/checkout@v4
        with:
          path: inventory
          fetch-depth: 0

      - name: Checkout validation tool
        uses: actions/checkout@v4
        with:
          repository: mr-yum/pci-dss-page-tampering
          path: tool

      - name: Install tool dependencies
        working-directory: ./tool
        run: npm ci

      - name: Validate inventory
        working-directory: ./tool
        env:
          INVENTORY_BRANCH: ${{ github.head_ref || github.ref_name }}
        run: |
          npm start -- \
            --mode validate \
            --repo file://$GITHUB_WORKSPACE/inventory \
            --inventory-branch "$INVENTORY_BRANCH"
```

Notes:

- `fetch-depth: 0` on the inventory checkout ensures all branches are available so simple-git can clone from `file://` and switch to the PR branch.
- `github.head_ref` is only set on `pull_request` events; `github.ref_name` covers direct pushes. The example falls back between the two.
- If the inventory repo's CI needs to validate `main` rather than the PR branch, omit `--inventory-branch` (defaults to `inventory-updates`) or pass `main` explicitly.

## Local Testing with GitHub Actions

Requires `.env.secrets` file:

```
# .env.secrets
INVENTORY_REPO_PAT=<PAT secret>
```

Run locally:

```bash
act push --container-architecture linux/amd64 --secret-file .env.secrets
```

## Inventory Schema

Each inventory file (`targets/<name>.json`) lists the scripts and headers approved for a target. Each entry uses two matchers:

- `identifyWith` — picks out the script or header (e.g. by URL or header name)
- `authoriseWith` — describes what content/hash is acceptable, with `authorisationInfo` metadata

Hash matchers are valid in either block, but the usual inventory convention is
to identify a script by a stable name, content signature, or provenance and use
its hash for authorization. That way changed bytes remain associated with the
known script and produce a content-mismatch result. Use a hash in
`identifyWith` only when the exact byte-for-byte version is intentionally the
resource identity; a changed version will then be reported as unknown.

### Tracked response headers

The detector captures these headers:

| Header                      | Production capture scope                              | Canonicalisation                                                                        |
| --------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `Content-Security-Policy`   | All OK (2xx) responses, any host or resource type     | One observation per non-empty directive                                                 |
| `X-Frame-Options`           | Target-host document responses                        | Upper-case canonical token                                                              |
| `Strict-Transport-Security` | Target-host document responses, including redirects   | Case/order-normalised directives and numeric `max-age`                                  |
| `X-XSS-Protection`          | Target-host document responses                        | Normalised legacy policy; report URL credentials, query and fragment components removed |
| `X-Content-Type-Options`    | Target-host document, script and stylesheet responses | Lower-case canonical token                                                              |
| `Set-Cookie`                | All target-host responses, including redirects        | One redacted observation per cookie                                                     |

The same resource-type rules apply to a third-party response when an existing
inventory entry explicitly identifies that header and origin. Uninventoried
third-party security headers are excluded to avoid turning vendor response
churn into false-positive inventory growth.

`Set-Cookie` values and exact expiry timestamps are discarded before an
observation enters comparison, inventory, console output, Slack, or an AI
prompt. Inventory contains only the cookie name and security-relevant
attributes such as `Domain`, `Path`, `Secure`, `HttpOnly`, `SameSite`,
`Partitioned`, `Max-Age`, whether `Expires` is future/expired/invalid, and
whether the value was empty. Distinct
`Set-Cookie` fields are split on Puppeteer's preserved newline separator,
never commas (`Expires` dates contain commas).

`X-XSS-Protection` is retained for change monitoring of legacy policy. New
inventories should normally authorise only `0`; CSP is the active XSS control.

### Required headers

An approved header entry can declare the response resource types on which it
must be present. This detects removal in addition to changed values:

```json
{
  "identifyWith": {
    "andMatcher": [{ "headerNameMatcher": "^strict-transport-security$" }, { "hostMatcher": "^pay\\.example\\.com$" }]
  },
  "authoriseWith": {
    "contentMatcher": "^max-age=31536000; includesubdomains$",
    "authorisationInfo": {
      "description": "One-year HSTS policy",
      "authorised": true,
      "date": "2026-07-28T00:00:00.000Z"
    }
  },
  "requiredOn": ["document"]
}
```

Required entries must contain one exact anchored `headerNameMatcher`. Their
identifiers may otherwise contain only `hostMatcher`, `urlMatcher`,
`workflowMatcher`, and `targetTypeMatcher` children
under `andMatcher`, because content-dependent matchers cannot be evaluated when
the header is absent. `requiredOn` values are validated against Puppeteer's
response resource types (for example `document`, `script`, and `stylesheet`),
so misspellings fail inventory validation instead of silently disabling the
check. `Set-Cookie` should not be blanket-required because many legitimate
responses do not issue a cookie.

A required `content-security-policy` is only checked on OK (2xx) responses,
the same responses its values are captured from: a canonicalising redirect
(trailing slash, `http` → `https`) is never rendered, so its policy would have
no effect and requiring one would raise a false alarm. Other required headers
are still checked on redirects, because some — HSTS in particular — take
effect on an HTTPS redirect.

### Required scripts

A script entry can likewise declare the passes (`inventory` / `detection`) on
which some detected script must be identified by its `identifyWith` matcher.
When nothing on the page matches during a pass named in `requiredOn`, the run
emits a `missing_required_script` finding and alerts. On the **detection** pass
it routes to `missingScriptDetected`, falling back to `scriptMismatchDetected`
— an absent pinned control reads as tampering, not as a discovery. On the
**inventory** pass it routes to `newScriptIdentified` instead:

```json
{
  "identifyWith": { "nameMatcher": "^https://static\\.checkout\\.example/monitoring/rum-agent\\.v1\\.js$" },
  "authoriseWith": {
    "hashes": [{ "timestamp": "2026-08-20T00:00:00.000Z", "hash": { "value": "4f9c2b1a…" } }],
    "authorisationInfo": {
      "description": "Real-user monitoring agent, hash-pinned; absence must alert",
      "authorised": true,
      "date": "2026-08-20T00:00:00.000Z"
    }
  },
  "requiredOn": ["detection"]
}
```

`requiredOn` only arms for **authorised** entries
(`authorisationInfo.authorised === true`). A pending or unauthorised entry's
`requiredOn` is inert: a candidate entry is flipped to `authorised: true` only
after human review, and until then its absence is not treated as a control
removal (otherwise every freshly proposed candidate would immediately alert as
missing).

Presence and integrity are separate checks on the same entry: `requiredOn`
alerts when the script is gone; ordinary hash authorisation alerts when it is
present but its bytes changed. The motivating use case is pinning the
real-user monitoring agent so removing it from a payment page raises an alarm
(PCI DSS 11.6.1 self-defeat interlock), but any script whose disappearance
should alert can be pinned this way. Unlike required headers, `identifyWith`
is unrestricted — presence is tested against fully observed scripts, so every
matcher type keeps its normal semantics. Presence is judged against the entry
itself, not first-match-wins attribution: an earlier entry identifying the
same script does not make the required one look absent.

Matcher fields always operate on what their name says: `nameMatcher` on the script URL / inline id (`headerNameMatcher` on the header name), `contentMatcher` on the actual content (external script response body, inline script source, or header value — never the URL), `hashes` on the SHA-256 of that content, `hostMatcher`/`urlMatcher` on the resource's provenance URL, and `workflowMatcher` on the configured workflow id. To authorize a script by where it comes from, use `urlMatcher` or `hostMatcher`, not a URL-shaped `contentMatcher`.

### Inline Script Names

External scripts are named by their URL; inline scripts have no URL, so the system assigns them an `inline_script/...` name:

- **`inline_script/<element-id>`** — used when the `<script>` element carries a DOM `id` attribute (e.g. a script tag your application renders as `<script id="facebookPixel">` is named `inline_script/facebookPixel`), so an inventory entry can match it with `nameMatcher`. The id is whatever the page, or code injected into it, chose, so the name finds the entry but proves nothing about the script: an approved entry that identifies inline scripts by name must also check their content or hash, in `identifyWith` or in every approved `authoriseWith` alternative. A `urlMatcher` or `hostMatcher` is not a substitute, because an inline script's `url` is the page or script that inserted it — `^inline_script/example\.com/.*$` authorised by a `urlMatcher` on the site's own origin would authorise any script that sets `id="example.com/x"`. The inventory schema refuses such an entry, so it fails `--mode validate` and **every run that loads it** (the whole inventory pull fails, as for any schema error): fix the inventory before upgrading. Pending and declined alternatives are exempt, since they authorise nothing, except beneath an `orMatcher` that keeps its own approval once loaded (an array-syntax alternative, or a node nested inside another matcher): such an OR authorises whatever any of its children identifies, so a declined child there exempts nothing. A whole `authoriseWith` written as one `{ "orMatcher": [...], "authorisationInfo": … }` is not such a node, since that approval belongs to the entry. A `nameMatcher` counts as able to match an inline name unless it provably cannot: it must be anchored with `^` to literal text that differs from `inline_script/`, such as `^https:\/\/…`, `^blob:https:…` or a group of literal schemes like `^(?:https|blob:https):`, and it must not contain `inline_script` anywhere, in any casing (so `^https:\/\/example\.com\/inline_script\/…` counts too). Anything else counts, because a page chooses everything after `inline_script/`: an unanchored pattern such as `example\.com\/`, a `.*` or a character class before the scheme, a top-level `|`, or an optional scheme group. So anchor patterns for external scripts to their scheme.
- **`inline_script/id_not_found`** — every other inline script. Because many distinct scripts can carry this name at once, it can never identify a script; when the inventory workflow discovers one, it generates a content-based entry instead: an anchored snippet of the script body (`contentMatcher` on its first 64 characters after any leading whitespace, both ends anchored when the whole body fits the window), combined under an `andMatcher` with the initiator host (`hostMatcher`) whenever the initiator URL is available and parseable. The entry is ready for a human to review and authorise. Check its host scope before approving: the host is the one observed on the pass that proposed it, usually the inventory (staging) target, so if the detection target serves the script from a different host, widen the `hostMatcher` to the hosts that should be trusted (or move it into a shared matcher scoped to them) — approved as proposed, the entry matches staging and the production copy stays unknown. One is never proposed for a script whose body is empty or whitespace: nothing but its shared name could identify it, and comparison reports a blank script as unknown whatever the inventory says, so it stays an alert on every run instead.

Snippets that a framework or an edge vendor generates on every site built on it — a bot-detection bootstrap, streaming-render data, a framework runtime — are identified by **content**, in the inventory: an anchored `contentMatcher` on the snippet's stable opening, usually defined once as a [shared matcher](#shared-matchers-sharedmatchersjson-matcherref) and used by every target that serves it. Keep identification loose enough to recognise the snippet when the vendor changes it (it then reads as known-but-changed, with a reason) and authorise as tightly as the snippet allows.

Until 2026-11 the system also named four such snippets itself — `inline_script/cloudflare-bot-fight`, `inline_script/nextjs-ssr`, `inline_script/react-server-component` and `inline_script/react-hydration-timing` — from patterns built into the tool. Those patterns could only change with a tool release, so a vendor's change to its snippet left every inventory unable to follow until one shipped. The names are no longer assigned, but an inline script can still be given one as its element id (`id="nextjs-ssr"`), so an inventory entry whose `nameMatcher` targets one of them now matches only a page that chose that id. Content-checked entries of that kind are merely dead; one authorised without content or hash is refused by the schema and fails every run (see above). Replace such an entry with a content identifier before upgrading.

### Simple Matcher

```json
{
  "identifyWith": { "nameMatcher": "^https://cdn\\.example\\.com/analytics\\.js$" },
  "authoriseWith": {
    "hashes": [{ "timestamp": "2025-10-21T12:00:00.000Z", "hash": { "value": "abc..." } }],
    "authorisationInfo": {
      "description": "Analytics script for conversion tracking",
      "authorised": true,
      "date": "2025-10-21T12:00:00.000Z"
    }
  }
}
```

### Composite Matchers

For complex authorization policies, `authoriseWith` supports composite matchers:

- **AND Matcher**: authorize only if ALL children succeed (e.g. CSP with multiple required directives)
- **OR Matcher**: authorize if ANY child succeeds (e.g. accept production OR staging policy)
- **Array syntax**: syntactic sugar for OR matcher (multiple acceptable versions)

**AND Matcher** (CSP with multiple required directives):

```json
{
  "identifyWith": { "headerNameMatcher": "^content-security-policy$" },
  "authoriseWith": {
    "andMatcher": [{ "contentMatcher": "default-src\\s+https:" }, { "contentMatcher": "script-src\\s+https:" }, { "contentMatcher": "object-src\\s+'none'" }],
    "authorisationInfo": {
      "description": "CSP requiring all three critical directives",
      "authorised": true,
      "date": "2025-10-24T12:00:00.000Z"
    }
  }
}
```

**OR Matcher** (accept multiple acceptable policies):

```json
{
  "orMatcher": [{ "contentMatcher": "default-src\\s+https:.*script-src\\s+https:" }, { "contentMatcher": "default-src\\s+'self'.*script-src\\s+'self'" }, { "contentMatcher": "default-src\\s+'none'" }],
  "authorisationInfo": {
    "description": "Accept production, staging, or maintenance policies",
    "authorised": true,
    "date": "2025-10-24T12:00:00.000Z"
  }
}
```

**Array syntax** (multiple script versions):

```json
{
  "identifyWith": { "nameMatcher": "^https://cdn\\.example\\.com/analytics\\.js$" },
  "authoriseWith": [
    {
      "hashes": [{ "timestamp": "2025-10-01T00:00:00.000Z", "hash": { "value": "abc..." } }],
      "authorisationInfo": { "description": "Version 1.0.0", "authorised": true, "date": "2025-10-01T00:00:00.000Z" }
    },
    {
      "hashes": [{ "timestamp": "2025-10-15T00:00:00.000Z", "hash": { "value": "def..." } }],
      "authorisationInfo": { "description": "Version 1.1.0", "authorised": true, "date": "2025-10-15T00:00:00.000Z" }
    }
  ]
}
```

Each alternative's own `authorisationInfo` counts: an alternative with
`"authorised": false` — one the inventory pass appended for review, or one a
reviewer declined — authorises nothing, whatever its matcher type, even while
the entry's first alternative is approved. Approve an alternative by setting
its own flag to `true`.

Such an alternative also holds its hash or value: the inventory pass never
appends the same hash or header value again while an alternative covers it,
whatever that alternative's approval. So to refuse a change, leave its
alternative in place with `"authorised": false` and say why in its
description. Deleting it frees the hash, and the next inventory pass appends it
again, this time approved.

### Shared matchers (`shared/matchers.json`, `matcherRef`)

A matcher several targets need — a framework's or an edge vendor's generated snippet, say — can be defined once in `shared/matchers.json` at the root of the inventory repository (not under `targets/`, whose every file is read as an inventory) and referenced from any target entry with `{ "matcherRef": "<name>" }`, anywhere a matcher config is accepted: `identifyWith`, `authoriseWith` or one of its array alternatives, a child of `andMatcher`/`orMatcher`, or `loadsMatching`.

```json
{
  "matchers": {
    "edge-bootstrap-shape": {
      "description": "Edge vendor's challenge bootstrap, loosely — so a changed snippet reads as known-but-changed, not unknown",
      "matcher": { "contentMatcher": "^\\(function\\(\\)\\{function c\\(\\)\\{" }
    },
    "edge-bootstrap": {
      "description": "Edge vendor's challenge bootstrap, exactly; only the per-request ids may vary",
      "matcher": { "contentMatcher": "^\\(function\\(\\)\\{function c\\(\\)\\{…r:'[0-9a-f]{16}'…\\}\\)\\(\\);$" }
    }
  }
}
```

```json
{
  "identifyWith": { "matcherRef": "edge-bootstrap-shape" },
  "authoriseWith": {
    "matcherRef": "edge-bootstrap",
    "authorisationInfo": { "description": "Edge challenge bootstrap", "authorised": true, "date": "2026-11-06T00:00:00.000Z" }
  }
}
```

Each target keeps its own entry, so it keeps its own position in first-match-wins order, its own approval, and its own scope — wrap a ref to narrow it, e.g. `"identifyWith": { "andMatcher": [{ "hostMatcher": "^shop\\.example\\.com$" }, { "matcherRef": "edge-bootstrap-shape" }] }`.

- **A definition is matching logic only.** `authorisationInfo` and `matcherRef` are rejected anywhere inside one; approval is written at the ref site, as above, and lands on the root of the expansion. Names are lowercase (`a-z`, `0-9`, `.`, `_`, `-`). The file is optional; a ref with no file, or to an unknown name, fails the load naming the target, the JSON pointer and the names that are defined.
- **Refs are expanded when the inventory loads**, before validation, so every rule an inline matcher is held to applies to the expansion too — a `loadsMatching` guard reached through a ref is judged exactly as if it were written out. Comparison, alerts, the RUM lane and `--mode validate` see ordinary matchers. A validation error inside an expansion says which ref it is in. `--mode validate` (and every run) warns about definitions no target references, without failing.
- **The inventory pass writes refs back as refs.** When it updates a target file, each entry that used a ref keeps it, and a new alternative it appends (a hash, a CSP value) lands beside the ref. If the update changed the referenced matcher itself — a hash pushed into a shared `hashes` list — that one use is written out inline instead, with a warning in the run log, so the change shows up in the inventory pull request and automation never edits a shared definition.
- **The report cites both places.** An authorising matcher reached through a ref is located in `shared/matchers.json` (file, pointer, line), with `ref: { name, site }` naming where the target used it, and the shared file is copied and digested with the report alongside the target files.

### CspDirectiveMatcher (Content-Security-Policy)

CSP header values are split per directive before matching, so each directive is authorised on its own. Authorising one with an anchored `contentMatcher` is brittle: the sources in a directive are an unordered set, so merely reordering them produces a semantically identical policy that nonetheless fails to match — and every reorder mints another authorised alternative, until real entries carry a dozen or more near-duplicates. (Dropping a source is a different matter: as the table below shows, a removal can genuinely widen a policy, which is why it is flagged rather than tolerated.)

`cspDirectiveMatcher` compares sets instead:

```json
{
  "identifyWith": {
    "andMatcher": [{ "headerNameMatcher": "^content-security-policy$" }, { "hostMatcher": "^checkout\\.example\\.com$" }]
  },
  "authoriseWith": [
    {
      "cspDirectiveMatcher": {
        "directive": "frame-src",
        "allow": ["'self'", "https://js.stripe.com", "https://hooks.stripe.com", "https://m.stripe.network"]
      },
      "authorisationInfo": {
        "description": "Payment provider frames on the checkout page",
        "authorised": true,
        "date": "2026-08-06T00:00:00.000Z"
      }
    },
    {
      "cspDirectiveMatcher": {
        "directive": "script-src",
        "allow": ["'self'", "'nonce-*'", "https://js.stripe.com"]
      },
      "authorisationInfo": {
        "description": "Nonce-gated scripts plus the Stripe SDK",
        "authorised": true,
        "date": "2026-08-06T00:00:00.000Z"
      }
    }
  ]
}
```

Note the **array**. `identifyWith` claims the whole header for that host, and identification is first-match-wins, so the entry needs one alternative per directive the page serves — a single-directive `authoriseWith` on a whole-header `identifyWith` would flag every other directive as unauthorised.

| Change to the observed policy | Result      | Why                                               |
| ----------------------------- | ----------- | ------------------------------------------------- |
| Sources reordered             | authorised  | A permutation is the same policy                  |
| A source added                | **flagged** | The reason names exactly which sources were added |
| A source removed              | **flagged** | Removals can _widen_ a policy — see below         |
| A different nonce value       | authorised  | `'nonce-*'` stands for one per-response nonce     |
| A second nonce added          | **flagged** | The placeholder is one-for-one, not a quantifier  |
| A different directive         | **flagged** | Wrong assertion entirely                          |

**Why removals are flagged.** "Fewer sources must be safer" is false for CSP, because some sources only suppress others while present:

| Approved                                       | Observed after a removal            | Effect                                                     |
| ---------------------------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `script-src 'self' 'unsafe-inline' 'nonce-*'`  | `script-src 'self' 'unsafe-inline'` | `'unsafe-inline'` stops being ignored and becomes **live** |
| `script-src 'strict-dynamic' 'nonce-*' https:` | `script-src https:`                 | `https:` starts matching **every** HTTPS origin            |
| `require-trusted-types-for 'script'`           | `require-trusted-types-for`         | Trusted Types enforcement **off**                          |

Membership therefore has to match exactly, and every CSP change gets a human look. Ordering is the only thing safely tolerated.

**What a finding says.** An alternative identifies a value only when it would also authorise it, so a changed directive matches none of the array's alternatives. The denial then names the **nearest approved alternative**, the one with the fewest moved sources, and what moved:

```text
No child matcher identified the resource; nearest approved alternative (2 of 6): img-src differs from the approved policy: 1 approved source no longer present: https://storage.example.org
```

The position is 1-based within the `authoriseWith` array. Only approved alternatives for the same directive are compared. An alternative scoped with an `andMatcher` is compared only where its other conjuncts authorise the response, so a route tier is never compared on another route. A bare `cspDirectiveMatcher` alternative carries no scope and is compared on every response. To keep the default tier out of the comparison on checkout responses, scope it away from checkout as well, as the route-scoped tiers do. A value no alternative applies to keeps the bare reason. This only changes the reason text: the verdict is the same.

Notes:

- `'nonce-*'` is the **only** wildcard. It stands for exactly one per-response nonce — a nonce is regenerated on every response, so pinning a value would fail on the next request. Two observed nonces against one `'nonce-*'` is a difference and is reported.
- Host wildcards are **not** expanded. `https://*.js.stripe.com` and `https://a.js.stripe.com` are different assertions, and a change between them is reported. The subject is the policy text, not the set of origins it resolves to.
- Directive names are matched case-insensitively, as CSP defines them; source expressions are case-sensitive.
- The inventory workflow emits this form automatically when it discovers a new `content-security-policy` value, collapsing the observed nonce to `'nonce-*'`. Other headers keep the exact-value `contentMatcher`, because for those the whole value is the assertion.

### HostMatcher / UrlMatcher (provenance)

Every detected resource carries a single `url` field that captures where it
came from — for response headers it's the URL of the response that emitted
the header, for external scripts it's the script's own URL, and for inline
scripts it's the URL of the script that initiated the insertion (captured
at insertion time via a `MutationObserver`-style shim, falling back to the
page's own URL for parser-inserted inline scripts).

`hostMatcher` derives the host portion of that URL and matches a regex
against it — use when the inventory only cares about origin. `urlMatcher`
matches the full URL — use when path precision matters.

**HostMatcher under AndMatcher** — restrict a CSP entry to a single origin:

```json
{
  "identifyWith": {
    "andMatcher": [{ "headerNameMatcher": "^content-security-policy$" }, { "hostMatcher": "^([^.]+\\.)*checkout\\.example$" }]
  },
  "authoriseWith": [
    {
      "contentMatcher": "^default-src 'self'$",
      "authorisationInfo": { "description": "First-party CSP baseline", "authorised": true, "date": "2026-05-19T00:00:00.000Z" }
    }
  ]
}
```

This entry matches a `content-security-policy` header **only** when its
response came from a `*.checkout.example` host. The same `default-src 'self'`
emitted by a third-party domain (e.g. Stripe) will not match this entry —
operators can decide whether to add a separate entry for it or treat it
as a violation.

> **Keep the host matcher in `identifyWith`.** Repeating it as the
> authorisation — `"authoriseWith": { "hostMatcher": "^vendor\\.example$" }` —
> authorises whatever that host sends, so the entry can never produce a
> finding: it equally authorises
> `connect-src 'self' https://exfil.evil.test`. The header ends up
> inventoried but not monitored, and nothing reports it as a gap, because
> every row comes back `authorised` exactly as a working entry would. It is
> a reasonable deliberate choice for a third party's policy on a page that
> is out of scope; on a payment page, authorise the directives instead
> (`cspDirectiveMatcher` per directive), and only against values you have
> actually observed. The tell that an entry is host-trusted is an
> asymmetry: a vendor's policy change alerts on the target that pins the
> source set and stays silent on the target that trusts the host.

**UrlMatcher** — restrict an external (or inline-via-initiator) script to
a specific URL pattern:

```json
{
  "identifyWith": { "urlMatcher": "^https://m\\.stripe\\.network/out-[0-9.]+\\.js$" },
  "authoriseWith": {
    "hashes": [{ "timestamp": "2026-05-19T00:00:00.000Z", "hash": { "value": "abc..." } }],
    "authorisationInfo": { "description": "Stripe outer-window utility", "authorised": true, "date": "2026-05-19T00:00:00.000Z" }
  }
}
```

Because inline scripts are also tagged with their initiator's URL, the
same `hostMatcher` / `urlMatcher` semantics apply to inline entries —
useful when a third-party loader injects inline `<script>` elements and
you want the inventory to refuse anything that's _not_ initiated by an
approved origin.

### Trust inherited through loaders

A vendor's SDK rarely arrives alone: it loads helpers, frames and fraud
tooling of its own, which change on the vendor's schedule, not yours. Pinning
each of them by hash means an alert every time the vendor ships. Two inventory
shapes let you trust what an authorised script loads instead — "we validate
our own scripts, and we trust the payment provider for what its SDK pulls in".

Both rest on the **initiator chain** the monitor records for every script:
who inserted it, who inserted that, and so on out to the page (at most 8
hops). The auditor report shows it on every script row
(`observed.initiatorChain`), and the script alerts that name individual
scripts — new and uninventoried scripts (`new_inventory_script_identified`,
`uninventoried_script_detected`) and scripts whose content failed
authorisation (`mismatched_script_detected`) — carry it as a _Loaded By_
column in Slack (a `Loaded by:` line in console output). Header,
missing-required-script and run-summary alerts do not. Hops are `script` (a script observed in the same run — an inline
script appears by its inline identity, `inline_script/<name>#<instance>`),
`document` (the page or a frame), or `unknown` (named, but not something the
run observed — nothing beyond it is assumed).

**`authorisesLoads` — an authorised script vouches for what it loads.**

```json
{
  "identifyWith": { "nameMatcher": "^https://js\\.stripe\\.com/v3/?$" },
  "authoriseWith": {
    "urlMatcher": "^https://js\\.stripe\\.com/v3/?$",
    "authorisationInfo": { "description": "Stripe.js; Stripe attests its own PCI DSS compliance", "authorised": true, "date": "2026-10-01T00:00:00.000Z" }
  },
  "authorisesLoads": "transitive",
  "maxDepth": 4,
  "loadsMatching": { "nameMatcher": "^https://([a-z0-9-]+\\.)*(stripe\\.com|stripe\\.network)/" }
}
```

`loadsMatching` is required. Chain evidence is gathered from inside the page,
so code already running there could influence it; the loaded script's own URL
it cannot. Name hosts that serve only the vendor's own code — a guard over a
public CDN anyone can publish to vouches for anyone's script. The guard must
judge the load on its own evidence: every alternative needs a `nameMatcher`,
`urlMatcher`, `hostMatcher`, `contentMatcher` or hash list (an `andMatcher`
needs at least one such conjunct), so `workflowMatcher` / `targetTypeMatcher`
can narrow a guard but never be one, and `initiatorHostMatcher` — the very
claim being vouched for — is not shown to it.

**Inline scripts never inherit.** Everything a grant could judge an inline
load on is under the page's control — its name is its element id (or the
shared `inline_script/id_not_found` fallback), and who inserted it is what the
attribution shim recorded, which page code can forge. So an inline script a
vendor's SDK inserts is authorised by an entry of its own, on its content or
hash, or not at all, and `--mode validate` refuses a `loadsMatching` whose
`nameMatcher` could match an `inline_script/` name — any pattern not anchored
with `^` to a scheme such as `^https:\/\/`, or that contains `inline_script` (see
_Inline Script Names_). Once
authorised that way,
an inline script still carries the chain: what it inserts can inherit from a
grant further out.

A script that **no entry identifies** is authorised by inheritance when a
script up its chain was **authorised in the same run** by an entry carrying
`authorisesLoads`: `"direct"` covers what that script inserted itself;
`"transitive"` covers anything beneath it, up to `maxDepth` hops (1–8,
default 8). `loadsMatching` (required) says which loads may inherit. The
report marks such a row `authorised` with `authorisation.inherited` (the
granting script and the chain) and cites the granting entry's
`authorisesLoads` line. The rules are all fail-secure:

- **An explicit verdict wins.** A load an entry identifies and denies stays
  denied; only scripts nothing identified can inherit. That includes an entry
  still pending review or declined (`authorised: false`): it identifies the
  script, so the script keeps alerting as unknown until a reviewer approves
  or removes that entry, and the inventory pass treats it as already
  proposed.
- **A mismatched root poisons its subtree.** The granting script must be
  _authorised_ in this run, not merely identified — if its bytes no longer
  match, nothing below it inherits. The same holds for every script between
  the load and the grant: each must itself be authorised (explicitly or by
  inheritance), so an unvouched-for loader cuts its loads off.
- **A broken chain stops inheritance.** The walk ends at any `document` hop
  (the page or a frame), at an `unknown` hop, or at a script the run did not
  observe; a script with no chain at all inherits nothing.
- **Only an authorised entry can grant**, and never an inline script.
  `--mode validate` refuses `authorisesLoads` on an entry whose
  `authorisationInfo.authorised` is `false`, without `loadsMatching`, or with
  a `loadsMatching` that does not judge the load itself or would admit an
  inline name. An inline script's text at scan time need not be the code that
  ran, so an inline script never grants, whatever its entry says.

Inheritance changes what you vouch for, not what is monitored: every
inherited script is still in the census, with its hash and chain. Decide
deliberately how the granting script itself is authorised — by hash if you
want any change to it to cut its loads off, by URL (as above) if you trust the
vendor's own release process.

**`initiatorHostMatcher` with `transitive: true` — identify by any host up the chain.**

```json
{
  "identifyWith": {
    "andMatcher": [{ "nameMatcher": "^https://assets\\.vendor\\.example/" }, { "initiatorHostMatcher": { "host": "^js\\.vendor\\.example$", "transitive": true, "maxDepth": 3 } }]
  },
  "authoriseWith": { "nameMatcher": "^https://assets\\.vendor\\.example/", "authorisationInfo": { "description": "Vendor assets, only when the vendor's SDK loaded them", "authorised": true, "date": "2026-10-01T00:00:00.000Z" } }
}
```

The string form (`"initiatorHostMatcher": "^pay\\.example\\.com$"`) is
unchanged and matches the immediate inserter only. The object form matches
when the host of **any** hop within `maxDepth` matches; a chain ending in an
`unknown` hop is judged on the hops before it, and a script with no chain is
never matched. On the synthetic passes, page and frame documents are hops too,
so a pattern matching your own page's host identifies every script on the
page — aim it at vendor hosts, and authorise on content as well.

**Trust through a vendor's frames — `kinds: ["document"]`.** A payment
provider's nested frames (a card form, a wallet payframe, a captcha frame) load
scripts of their own, and those scripts are loaded by the _frame document_, not
by a script the provider's SDK entry could vouch for — so a load grant, whose
walk ends at a document hop, never reaches them. `kinds` limits which hops the
transitive form considers: `["document"]`, `["script"]`, or both. An entry
that identifies and authorises whatever the vendor's frames load:

```json
{
  "identifyWith": {
    "andMatcher": [
      { "initiatorHostMatcher": { "host": "^([a-z0-9-]+\\.)*vendor\\.example$", "transitive": true, "kinds": ["document"] } },
      { "nameMatcher": "^(https|blob:https):\\/\\/([a-z0-9-]+\\.)*(vendor\\.example|captcha\\.example)\\/" }
    ]
  },
  "authoriseWith": {
    "andMatcher": [
      { "initiatorHostMatcher": { "host": "^([a-z0-9-]+\\.)*vendor\\.example$", "transitive": true, "kinds": ["document"] } },
      { "nameMatcher": "^(https|blob:https):\\/\\/([a-z0-9-]+\\.)*(vendor\\.example|captcha\\.example)\\/" }
    ],
    "authorisationInfo": { "description": "Scripts the vendor's own frames load, from the vendor's and its captcha provider's hosts", "authorised": true, "date": "2026-10-06T00:00:00.000Z" }
  }
}
```

What makes this safe is the rule behind `"document"`: a document hop counts
**only when it is the frame the browser loaded the script into** (same
origin), as Chrome's frame tree reports it for the script's own request. The
chain alone would not do — it is built from evidence page code can forge, and
a real-Chrome test shows two one-line forgeries reaching a vendor frame's
document from the payment page: an `eval` whose `//# sourceURL` names a
script the frame loaded (the walk then continues to the frame's document), and
one naming the frame document's URL itself. What page code cannot do is make
a request issue from inside a cross-origin frame, so a script that _was_
loaded into the vendor's frame was loaded by the vendor's document, whatever
its chain claims. `"script"` hops stay as forgeable as ever, and a `"script"`
hop never satisfies `"document"` (nor the reverse). Without `kinds` the
object form is exactly as before: every script and document hop counts, and
document hops are not bound to anything.

Keep the `nameMatcher` conjunct even though the document hop is
browser-attested. It is the script's own evidence, so it holds if the binding
ever has a gap the tests did not find (defence in depth), and it keeps out
what a vendor frame has no business running — a `data:` URL, an unexpected
scheme, a host outside the vendor's estate. Two more limits:

- **Name only hosts whose documents the vendor alone authors.** The page can
  point an iframe at any URL on a host the pattern admits, so a subdomain
  serving user content or a sandbox the public can publish to would let page
  code choose what runs "inside the vendor's frame".
- **Never aim `kinds: ["document"]` at your own page's host.** Every script on
  the payment page — a skimmer included — is loaded into that document, so
  the entry would vouch for all of them.
- **A script loaded into two frames on different origins has no single
  frame**, so it never satisfies `"document"`: the vendor's script also loaded
  by the page itself is judged by its own entry.

`--mode validate` rejects an empty `kinds` list or any value other than
`"script"` and `"document"`; duplicates are tolerated.

**On real-user observations** (`--mode rum-compare`) both shapes apply, with
the browser agent's chain (beacon v2) as the evidence and stricter rules,
because a browser observer never sees a script's body and the ancestors are
not in the same batch (a known loader is not re-reported):

- **`kinds: ["document"]` is a synthetic-lane control.** The agent never
  reports a `document` hop, and no beacon can say which frame the browser
  loaded a script into, so a document-only matcher never matches a real-user
  observation — not even one whose beacon claims a document hop. In
  `identifyWith` it simply does not identify; in `authoriseWith` it makes the
  authoriser unevaluable, so the observation is recorded identification-only
  rather than raised as a false mismatch. The agent runs in your page, not in
  the vendor's frames, so it never sees the scripts this pattern is for.
- **The page is never a known hop.** The agent ends every chain at the page as
  an `unknown` hop — it cannot tell a script parsed from the markup from one
  inserted by an async callback — so the transitive form never matches the
  page's host through the page itself, only through a script hop served from
  it (a first-party bundle that inserted the script). The string form still
  sees the page URL as `initiator` whenever no script was running.
- **An ancestor vouches only on URL evidence.** Each hop is judged from the
  hop alone: it must be identified **and authorised on URL evidence alone** —
  its `authoriseWith` uses only `nameMatcher` / `urlMatcher` / `hostMatcher` /
  `initiatorHostMatcher` / `targetTypeMatcher`. The `authorisesLoads` example
  above, authorised by `urlMatcher`, qualifies; an SDK authorised by hash
  vouches on the synthetic lane only. An `initiatorHostMatcher` authoriser
  counts only when the hop it reads is a real one, not the page's `unknown`
  hop.
- **Intermediates are authorised on URL evidence, never by inheritance.** A
  script between the load and the grant must itself be identified and
  authorised on URL evidence; one that would only inherit ends the walk.
- **An inline hop ends the walk**, and an inline observation never inherits —
  the same rule as the synthetic lane, and stricter in one respect: the agent
  names an inline hop by a session counter, so it carries no evidence an
  entry could authorise.
- The rest is as above: an entry that identifies the observation — pending or
  declined included — is never overridden, and the grant's `loadsMatching`
  must accept the observation's own URL.

### Validating Inventory

To validate every inventory file in a local checkout of the inventory repo, use `--mode validate`:

```bash
npm start -- --mode validate --repo file://$PWD
```

Validate mode runs the full deserialization pipeline used at runtime — Zod schema parsing, `createMatcher()` construction for every `identifyWith`/`authoriseWith` tree, and workflow file resolution — so anything that parses here will also load at production execution time. See [CI Validation for the Inventory Repo](#ci-validation-for-the-inventory-repo) above for the GitHub Actions wiring.

### Common Validation Errors

| Error                  | Solution                                    |
| ---------------------- | ------------------------------------------- |
| Invalid regex pattern  | Test regex: `new RegExp("your-pattern")`    |
| Missing required field | Add both `identifyWith` and `authoriseWith` |
| Invalid SHA256 hash    | Ensure 64 lowercase hex characters          |
