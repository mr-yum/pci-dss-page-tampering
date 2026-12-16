import type { Browser, CDPSession, ElementHandle, Frame, HTTPRequest, HTTPResponse, Page, Protocol } from 'puppeteer'
import { TimeoutError } from 'puppeteer'

import { headerResponseHandler } from '../handlers/header.js'
import { PendingScriptReads, recordUnreadScript, requestFrameUrl, scriptResponseHandler, type SettleReasons } from '../handlers/script.js'
import type { IDetectionService } from '../interfaces/detection.js'
import type { DetectionSummary } from '../types/detection.js'
import type { DocumentId } from '../types/document.js'
import type { DetectedResponse, HeaderDetectionSummary, HeaderName, HeaderUrl } from '../types/header.js'
import type { InventoryHeaderInfo } from '../types/inventory/model.js'
import type { PuppeteerClickAction, PuppeteerClickPopupAction, PuppeteerInputAction, PuppeteerLocatorAction, PuppeteerNavigateAction, PuppeteerTotpAction } from '../types/puppeteer.js'
import { type ScriptInfo, unansweredRequestTiming, type UnreadScriptResponse } from '../types/script.js'
import type { Target } from '../types/target.js'
import { resolveDateTemplates } from '../utils/date-template.js'
import { type PageScripts, readPageScripts } from '../utils/page.js'
import { attributionShimSource, newAttributionShimSourceUrl } from '../utils/page-attribution.js'
import { generateTotp, millisecondsRemainingInTotpWindow } from '../utils/totp.js'
import { redactUrl } from '../utils/url.js'
import { deriveUserAgentMetadata, normaliseHeadlessUserAgent } from '../utils/user-agent.js'
import { getPuppeteerWorkflowFromTarget, stepsToPuppeteerLocatorAction } from '../utils/workflow.js'
import { DocumentTracker, frameIdOf } from './document-ledger.js'
import { type AttributedInsertion, resolveInitiatorChains } from './initiator-chain.js'
import { outsidePaymentDocuments } from './payment-scope.js'

// If fewer than this many milliseconds remain in the current TOTP window,
// wait for the next window before generating the code, so it cannot expire
// between being typed and being verified server-side.
const TOTP_WINDOW_SAFETY_MARGIN_MS = 5000

// Per-keystroke delay when typing the TOTP code. The segmented OTP field
// (input-otp) re-renders per digit; typing with no delay drops or mangles
// digits on heavier pages (observed ~2/3 of the time on Tables production,
// yielding a wrong code that fails verification), so pace the keystrokes so
// the component registers each one.
const TOTP_TYPING_DELAY_MS = 100

// After typing a TOTP code, how long the code field is given to go away (the
// page moving on is the only signal an accepted code gives), and how many
// codes are tried in all. A rejected code is retried with the NEXT window's
// code: the usual cause is the window's code having been used already — two
// monitor runs signing in as one principal within the same 30 s window, which
// the server's replay protection refuses — and a dropped digit heals the same
// way. Retrying replays nothing: it is the same step, typing a new code.
const TOTP_ACCEPT_WAIT_MS = 10000
const TOTP_MAX_ATTEMPTS = 3

// Hosted payment fields format and validate after each key event. A small
// delay prevents their iframe handlers from dropping digits under concurrent
// target load while retaining the pinned, origin-validated ElementHandle.
const FRAMED_INPUT_TYPING_DELAY_MS = 25

// How often a framed step's search looks for matching frames it is not yet
// waiting in: frames that attach, or navigate onto the pattern, mid-wait.
const FRAME_RESCAN_INTERVAL_MS = 100

// Bound on each per-frame probe that describes a framed step's timeout. A
// frame that cannot answer within it is reported as such, not waited for.
const FRAME_DIAGNOSIS_TIMEOUT_MS = 2000

// Bound the combined initial navigation, selector waits, and reload retries.
// Without one shared deadline, their nested per-attempt timeouts can compound
// into a multi-minute delay for every later variation in the same inventory.
const INITIAL_WORKFLOW_TIMEOUT_MS = 300000
const NAVIGATION_ATTEMPT_TIMEOUT_MS = 120000

// How long a finished workflow waits for script requests still unanswered and
// bodies still being read before it closes the browser context. A body still
// being read then is recorded as unread rather than lost; a request still
// unanswered is recorded as evidence (see UnansweredScriptRequest).
const SCRIPT_READ_SETTLE_TIMEOUT_MS = 15000

// Within that deadline, how long nothing may have started or finished before
// the wait ends. Returning the moment nothing is outstanding lands in the gap
// of a chained load (a module loader running one module, then requesting the
// next): the context closed under the next links and their bodies went unread.
const SCRIPT_READ_QUIET_MS = 1000

// Response bodies Chrome keeps outside the renderer, so they survive the page
// navigating away (see retainResponseBodies). Caps, not allocations: a body
// evicted past them is recorded as unread, never silently lost.
const RETAINED_RESPONSE_BODIES_TOTAL_BYTES = 256 * 1024 * 1024
const RETAINED_RESPONSE_BODY_MAX_BYTES = 32 * 1024 * 1024

// How long a closed context is given for the reads it cut off to reject, so
// their records land before the summary is built.
const SCRIPT_READ_CLOSE_GRACE_MS = 2000

// What the two settles call what is still outstanding. The close-grace
// settle sees only what started after the seal (the deadline settle already
// moved everything older on), and a read cut off by the close that never
// settles at all — Puppeteer does not reject a body read when its session
// disconnects — is recorded there rather than lost.
const atDeadline = (deadlineMs: number): SettleReasons => ({
  reading: `the response body was still being read ${deadlineMs / 1000}s after the workflow finished`,
  unanswered: `no response had arrived ${deadlineMs / 1000}s after the workflow finished`,
})
const AT_CLOSE: SettleReasons = {
  reading: 'the response body was still being read when the browser context closed',
  unanswered: 'issued after the workflow finished, and no response had arrived when the browser context closed',
}

type ActionTarget = {
  context: Page | Frame
  element?: ElementHandle<Element>
  // For a step with alternative selector chains: the chain that matched, which
  // the payment-page read and the action then use.
  querySelector?: string
}

/** A step's selector chains: its own, then its alternatives. */
function selectorsOf(step: PuppeteerLocatorAction): string[] {
  return [step.querySelector, ...(step.alternativeQuerySelectors ?? [])]
}

/** The step as it is acted on: through the chain that matched, if it had a choice. */
function stepAsMatched(step: PuppeteerLocatorAction, actionTarget: ActionTarget): PuppeteerLocatorAction {
  return actionTarget.querySelector === undefined ? step : { ...step, querySelector: actionTarget.querySelector, alternativeQuerySelectors: undefined }
}

class WorkflowAttemptError extends Error {
  constructor(
    readonly originalError: unknown,
    readonly retryBoundaryCrossed: boolean,
  ) {
    super(originalError instanceof Error ? originalError.message : String(originalError), { cause: originalError })
    this.name = 'WorkflowAttemptError'
  }
}

export class DetectionService implements IDetectionService {
  private readonly totpSeeds: ReadonlyMap<string, string>

  private readonly scriptSettle: { deadlineMs: number; closeGraceMs: number; quietMs?: number }
  private readonly frameDiagnosisMs: number

  /**
   * @param options.scriptSettle How long a finished workflow waits for script
   *   requests and reads, the quiet window it waits out within that (none when
   *   omitted), and how long a closed context is given. Overridable for tests
   *   only; production uses the defaults.
   * @param options.frameDiagnosisMs Bound on each probe that describes a framed
   *   step's timeout. Overridable for tests only.
   */
  constructor(options: { totpSeeds?: ReadonlyMap<string, string>; scriptSettle?: { deadlineMs: number; closeGraceMs: number; quietMs?: number }; frameDiagnosisMs?: number } = {}) {
    this.totpSeeds = options.totpSeeds ?? new Map()
    this.scriptSettle = options.scriptSettle ?? { deadlineMs: SCRIPT_READ_SETTLE_TIMEOUT_MS, closeGraceMs: SCRIPT_READ_CLOSE_GRACE_MS, quietMs: SCRIPT_READ_QUIET_MS }
    this.frameDiagnosisMs = options.frameDiagnosisMs ?? FRAME_DIAGNOSIS_TIMEOUT_MS
  }
  async detect(browser: Browser, target: Target, inventoryHeaders: readonly InventoryHeaderInfo[] = []): Promise<DetectionSummary> {
    const retry = getPuppeteerWorkflowFromTarget(target).retry

    for (let attempt = 1; ; attempt++) {
      try {
        const summary = await this.detectAttempt(browser, target, inventoryHeaders)
        if (attempt > 1) {
          target.logger.log(`Workflow recovered successfully on attempt ${attempt}/${retry.maxAttempts}.`)
        }
        return summary
      } catch (error) {
        const attemptError = error instanceof WorkflowAttemptError ? error : new WorkflowAttemptError(error, false)
        const isFinalAttempt = attempt >= retry.maxAttempts
        if (attemptError.retryBoundaryCrossed || isFinalAttempt || !this.isRetryableWorkflowError(attemptError.originalError)) {
          throw attemptError.originalError
        }

        target.logger.log(`Transient workflow failure before retry boundary; starting a fresh browser context (${attempt + 1}/${retry.maxAttempts}).`)
        await this.sleep(retry.backoffMs * attempt)
      }
    }
  }

  private async detectAttempt(browser: Browser, target: Target, inventoryHeaders: readonly InventoryHeaderInfo[] = []): Promise<DetectionSummary> {
    const externalScripts: ScriptInfo[] = []
    const internalScripts: ScriptInfo[] = []
    // Script elements the attribution shim saw inserted with a src, from every
    // scan (deduplicated by the shim's per-element token). Consulted only to
    // name the inline script behind an anonymous network initiator.
    const insertions = new Map<string, AttributedInsertion>()
    // Script responses whose body could not be read: recorded, never dropped.
    const unreadScripts: UnreadScriptResponse[] = []
    // Named per attempt so its own frame can be taken off every request's
    // initiator stack (see topCallFrameUrl in ../handlers/script.ts).
    const shimSourceUrl = newAttributionShimSourceUrl()
    const pendingScriptReads = new PendingScriptReads({ shimSourceUrl })
    // Set once the run has waited for its reads and is being accounted for:
    // from then on a late read is recorded as unread, never compared.
    let scriptsSealed = false
    // Workflow step running now (0 = initial navigation), read by the response
    // handler when each response arrives.
    let currentStep = 0
    const headers = new Map<HeaderName, Map<string, Set<HeaderUrl>>>()
    const responses: DetectedResponse[] = []
    const headerDocuments: NonNullable<HeaderDetectionSummary['documents']> = new Map()
    // Documents in which a paymentPage step's target was found. If any marked
    // step's document cannot be read, scoping is abandoned for the run rather
    // than applied to the documents that did resolve: an unresolved payment
    // page would otherwise have its scripts moved out of scope.
    const paymentDocuments = new Set<DocumentId>()
    // Documents the monitor's own reload recovery replaced, on any step. Each
    // takes the scope of the document that replaced it, whatever its path
    // (see PaymentScope.recoveryReplaced).
    const recoveryReplaced = new Set<DocumentId>()
    let paymentDocumentUnresolved = false
    let tracker: DocumentTracker | undefined

    // Isolated context per run: cookies and storage must not leak between
    // the inventory and detection phases (a session persisted from the
    // inventory run skips the sign-in flow and strands the detection
    // workflow) or between targets running in parallel.
    const context = await browser.createBrowserContext()
    let page: Page
    try {
      page = await context.newPage()
      // Fetch script bodies in each document instead of cache revalidation.
      // Puppeteer applies this to iframe sessions too.
      await page.setCacheEnabled(false)
    } catch (error) {
      // The finally below only runs once the workflow try is entered; close
      // the context here so failed page creation or cache setup cannot leak it. Never let
      // a cleanup failure mask the original error.
      await context.close().catch(() => undefined)
      throw error
    }
    let puppeteerWorkflow: any
    let retryBoundaryCrossed = false
    // Resolved from the target's template URL before navigation; hoisted so
    // every error path can log the URL that was actually navigated.
    let navigationUrl: string | undefined

    try {
      // Set timeouts to 120 seconds
      page.setDefaultTimeout(120000) // 120 seconds for all operations
      page.setDefaultNavigationTimeout(120000) // 120 seconds for navigation

      // Present the regular Chrome user agent instead of HeadlessChrome (see
      // applyRealisticUserAgent). Popups opened by clickPopup steps get the
      // same treatment in their handler.
      await this.applyRealisticUserAgent(page, browser)

      // Keep response bodies readable after the page navigates away. Without
      // this, Chrome discards a document's response bodies as soon as a
      // navigation away from it is under way, so a script that finishes
      // loading during a "Pay" click that leaves for 3-D Secure cannot be read
      // at all — exactly the moment a skimmer would load.
      // Both sessions also report Chrome's own Network.loadingFinished to
      // PendingScriptReads: a script whose body finished but whose response
      // never surfaced through Puppeteer is then unread, not unanswered.
      const bodyFinished = (requestId: string): void => pendingScriptReads.bodyFinished(requestId)
      await this.retainResponseBodies(page, target, bodyFinished)
      // The same for every cross-site iframe, whose bodies the page-level
      // setting does not reach: a card provider's frame that navigates itself
      // on to its 3-D Secure challenge loses them the same way.
      const retainFrameBodies = this.frameBodyRetention(page, target, bodyFinished)
      for (const frame of safeFrames(page)) retainFrameBodies(frame)
      page.on('frameattached', retainFrameBodies).on('framenavigated', retainFrameBodies)

      // Install the inline-script attribution shim before any page script
      // runs so we can tag each inserted <script> element with the URL of
      // the script that initiated the insertion (see src/utils/page-attribution.ts).
      await page.evaluateOnNewDocument(attributionShimSource(shimSourceUrl))

      // Attribute every observation to the top-level document it belongs to,
      // so the run can be scoped to the payment page's SPA context (see
      // partitionByPaymentScope). Best effort: without it every observation is
      // unattributed, which keeps the whole run in scope as before.
      tracker = await DocumentTracker.attach(page).catch((error: unknown) => {
        target.logger.error(`Document attribution unavailable (${error}); the whole run stays in payment scope.`)
        return undefined
      })
      if (tracker !== undefined && !tracker.attributionAvailable()) {
        target.logger.error('Puppeteer no longer exposes frame ids; document attribution is degraded and unattributed observations stay in payment scope.')
      }
      const documentOf = (response: HTTPResponse): DocumentId | undefined => tracker?.documentOf(response.request())

      // Called by every reload recovery, on every step, just before it
      // navigates: records the document about to be replaced. If that cannot
      // be read, scoping is abandoned for the run rather than risk scoping out
      // a failed render of the payment page. Unused without a marker.
      const declaresPaymentPage = getPuppeteerWorkflowFromTarget(target).locatorActions.some((step) => step.paymentPage === true)
      const recordRecovery = declaresPaymentPage
        ? async (): Promise<void> => {
            const replaced = await tracker?.currentDocument()
            if (replaced === undefined) paymentDocumentUnresolved = true
            else recoveryReplaced.add(replaced)
          }
        : undefined

      const issuedFrameUrls = new WeakMap<HTTPRequest, string>()
      // Bootstrap page. The document is read synchronously when the response
      // arrives, before any await, so it names the document that issued it.
      page
        .on('request', (request) => {
          // A request can be the first sign of a frame's new session.
          retainFrameBodies(request.frame())
          // The frame's URL as the request leaves, for binding document hops
          // (see scriptResponseHandler): it must still agree at the response.
          const issuedIn = requestFrameUrl(request)
          if (issuedIn !== undefined) issuedFrameUrls.set(request, issuedIn)
          pendingScriptReads.trackRequest(request, currentStep, (issued) => tracker?.documentOf(issued))
        })
        // A torn-down frame's requests may never be reported finished or
        // failed; stop waiting for them (those with neither are listed as
        // unanswered, with the step the frame went away in).
        .on('framedetached', (frame) => pendingScriptReads.frameDetached(frame, currentStep))
        .on('requestfailed', (request) => pendingScriptReads.requestSettled(request))
        // Finished without a response surfaced: the body was delivered and the
        // script may have run, but nothing read it — unread, at any time.
        .on('requestfinished', (request) => {
          const unread = pendingScriptReads.requestFinished(request, currentStep, (finished) => tracker?.documentOf(finished))
          if (unread === undefined) return
          target.logger.error(`Script ${redactUrl(unread.url)} (step ${unread.step}) finished loading but no response was surfaced for it; it was not compared and is recorded as unread.`)
          recordUnreadScript(unreadScripts, unread)
        })
        .on('response', (response) => {
          const document = documentOf(response)
          pendingScriptReads.track(
            scriptResponseHandler(response, externalScripts, document, { unread: unreadScripts, step: currentStep, sealed: () => scriptsSealed }, shimSourceUrl, (issued) => issuedFrameUrls.get(issued)),
            response,
            document,
            currentStep,
          )
        })
        .on('response', (response) =>
          headerResponseHandler(response, headers, responses, target.url, inventoryHeaders, target.workflowId ?? 'default', target.type, tracker === undefined ? undefined : { document: documentOf(response), documents: headerDocuments }),
        )

      // Surface blocked requests with their Cloudflare ray ID. Bot mitigation
      // (managed challenge, Turnstile, rate limit) usually manifests downstream
      // as an opaque step timeout; logging the 403/429 and its `cf-ray` here
      // gives an operator the exact identifier to hand the platform team so a
      // zone-side block can be looked up in Cloudflare's Security Events.
      page.on('response', (response) => this.logIfBlocked(response, target))

      // Get Puppeteer workflow
      puppeteerWorkflow = getPuppeteerWorkflowFromTarget(target)

      // Navigate to workflow starting url, resolving any {{date+Nd}}
      // placeholders at run time so booking-style targets always request a
      // date with availability.
      navigationUrl = resolveDateTemplates(puppeteerWorkflow.target.url)
      const initialWorkflowDeadline = Date.now() + INITIAL_WORKFLOW_TIMEOUT_MS
      try {
        await this.navigateToTarget(page, navigationUrl, target, initialWorkflowDeadline, recordRecovery)
      } catch (navError) {
        if (navError instanceof Error && navError.name === 'TimeoutError') {
          target.logger.error(`NAVIGATION TIMEOUT ERROR`)
          target.logger.error(`Target URL: ${navigationUrl}`)
          target.logger.error(`Error message: ${navError.message}`)
          target.logger.error(`Stack trace:`, navError.stack)
        } else {
          target.logger.error(`NAVIGATION ERROR`)
          target.logger.error(`Target URL: ${navigationUrl}`)
          target.logger.error(`Error: ${navError}`)
          if (navError instanceof Error) {
            target.logger.error(`Stack trace:`, navError.stack)
          }
        }
        throw navError
      }

      // Execute workflow steps
      for (const [index, step] of puppeteerWorkflow.locatorActions.entries()) {
        const totalStepCount = puppeteerWorkflow.locatorActions.length
        const currentStepIndex = index + 1

        target.logger.log(`(${currentStepIndex}/${totalStepCount}) ${step.description} for target '${puppeteerWorkflow.target.url}'.`)
        tracker?.ledger.setStep(currentStepIndex)
        currentStep = currentStepIndex

        try {
          await this.waitForStepDelay(step.delay, index, initialWorkflowDeadline)
          const actionTarget =
            index === 0 && navigationUrl !== undefined
              ? await this.waitForInitialActionTarget(page, step, navigationUrl, target, initialWorkflowDeadline, recordRecovery)
              : await this.waitForRecoverableActionTarget(page, step, target, recordRecovery)

          // The payment page is the document in which a marked step's target
          // was found. Read it now, before the action runs: a "Pay" click that
          // navigates away must not move the marker onto the next page.
          const matchedStep = stepAsMatched(step, actionTarget)
          if (step.paymentPage === true) {
            const paymentDocument = await this.resolvePaymentDocument(page, matchedStep, actionTarget, tracker)
            if (paymentDocument === undefined) {
              paymentDocumentUnresolved = true
              target.logger.error(`Could not identify the payment page document at step ${currentStepIndex}; the whole run stays in payment scope.`)
            } else {
              paymentDocuments.add(paymentDocument)
            }
          }

          // Execute action
          await this.executeAction(page, actionTarget, matchedStep, target, browser, () => {
            retryBoundaryCrossed = true
          })

          // Detect and add new inline scripts on each workflow action
          const newInlineScripts = await this.detectNewInlineScripts(page, internalScripts, tracker, insertions)
          newInlineScripts.forEach((script) => internalScripts.push(script))
        } catch (stepError) {
          // Enhanced error logging for workflow steps
          if (stepError instanceof Error && stepError.name === 'TimeoutError') {
            target.logger.error(`TIMEOUT ERROR in step ${currentStepIndex}/${totalStepCount}`)
            target.logger.error(`Step description: ${step.description}`)
            target.logger.error(`Target URL: ${navigationUrl ?? puppeteerWorkflow.target.url}`)
            target.logger.error(`Element selector: ${selectorsOf(step).join(' | ')}`)
            if (step.frameUrl) target.logger.error(`Frame URL matcher: ${step.frameUrl}`)
            target.logger.error(`Action type: ${step.action.type}`)
            target.logger.error(`Current page URL: ${page.url()}`)
            target.logger.error(`Error message: ${stepError.message}`)
            target.logger.error(`Stack trace:`, stepError.stack)
          } else {
            target.logger.error(`ERROR in step ${currentStepIndex}/${totalStepCount}`)
            target.logger.error(`Step description: ${step.description}`)
            target.logger.error(`Target URL: ${navigationUrl ?? puppeteerWorkflow.target.url}`)
            target.logger.error(`Element selector: ${selectorsOf(step).join(' | ')}`)
            if (step.frameUrl) target.logger.error(`Frame URL matcher: ${step.frameUrl}`)
            target.logger.error(`Action type: ${step.action.type}`)
            target.logger.error(`Current page URL: ${page.url()}`)
            target.logger.error(`Error: ${stepError}`)
            if (stepError instanceof Error) {
              target.logger.error(`Stack trace:`, stepError.stack)
            }
          }
          throw stepError // Re-throw to maintain existing error handling
        }
      }

      // Let in-flight script requests and body reads finish while the DevTools
      // session they need is still open, then account for any that did not.
      // A body still being read, or one known to have finished with no
      // response surfaced, is a script that arrived and went unexamined:
      // unread, which fails the run. A request with no response and no sign
      // its body finished never ran on the page, so PendingScriptReads keeps
      // it as evidence only.
      // Only returns once nothing has started or finished for the quiet
      // window, so a chain of loads still going as the workflow ends is
      // waited out rather than cut off between two of its links.
      this.recordUnsettled(
        await pendingScriptReads.settle(this.scriptSettle.deadlineMs, atDeadline(this.scriptSettle.deadlineMs), this.scriptSettle.quietMs === undefined ? {} : { quietMs: this.scriptSettle.quietMs }),
        unreadScripts,
        target,
      )
      // The run is accounted for from here: a read that lands late is recorded
      // as unread rather than compared (UnreadScriptAccounting.sealed) — and a
      // response that finally answers a request reported unanswered takes it
      // off that list, so it is counted once, as unread. A read that fails a
      // second time as the context closes is the same gap, deduplicated by
      // recordUnreadScript. The arrays stay live rather than being copied, so
      // a record made while the context closes is not lost. Sealed before any
      // further await, so a read the deadline already recorded as unread
      // cannot also be compared if it completes during the scan below.
      scriptsSealed = true
      // Code the drain let run (a module that arrived in it) can insert inline
      // scripts after the last step's scan: scan once more. Inline scripts are
      // read from the DOM, not from a response body, so the seal does not
      // apply to them.
      const drainedInlineScripts = await this.detectNewInlineScripts(page, internalScripts, tracker, insertions)
      drainedInlineScripts.forEach((script) => internalScripts.push(script))
    } catch (e) {
      // Enhanced error logging for the main catch block
      if (e instanceof Error && e.name === 'TimeoutError') {
        target.logger.error(`TIMEOUT ERROR during page processing`)
        target.logger.error(`Target URL: ${navigationUrl ?? target.url}`)
        target.logger.error(`Current page URL: ${page.url()}`)
        target.logger.error(`Error message: ${e.message}`)
        target.logger.error(`Stack trace:`, e.stack)
      } else {
        target.logger.error(`ERROR during page processing`)
        target.logger.error(`Target URL: ${navigationUrl ?? target.url}`)
        target.logger.error(`Current page URL: ${page.url()}`)
        target.logger.error(`Error: ${e}`)
        if (e instanceof Error) {
          target.logger.error(`Stack trace:`, e.stack)
        }
      }
      throw new WorkflowAttemptError(e, retryBoundaryCrossed)
    } finally {
      // Closes the page and discards cookies/storage. Log-and-continue on
      // failure so cleanup can never mask a workflow error.
      const closed = await context.close().then(
        () => true,
        (closeError) => {
          target.logger.error(`Failed to close browser context: ${closeError}`)
          return false
        },
      )
      // A read the close cut off rejects a moment later; give it that moment
      // so its record lands before the summary is built from these arrays.
      // One that still has not settled — Puppeteer leaves a body read pending
      // forever when its session disconnects — is recorded as unread here.
      // A request still outstanding was cut off with its frame by the close:
      // it records the step the context closed in, like any detached frame's
      // — but only when the close was seen to succeed, so a failed close never
      // reads as a detach nobody observed.
      this.recordUnsettled(await pendingScriptReads.settle(this.scriptSettle.closeGraceMs, AT_CLOSE, closed ? { closedAtStep: currentStep } : {}), unreadScripts, target)
    }

    const declared = puppeteerWorkflow.locatorActions.some((step: PuppeteerLocatorAction) => step.paymentPage === true)
    const documents = tracker?.ledger.documents() ?? []
    const paymentScope = { declared, paymentDocuments: paymentDocumentUnresolved ? [] : [...paymentDocuments], documents, recoveryReplaced: [...recoveryReplaced] }
    const outside = outsidePaymentDocuments(paymentScope)
    if (outside !== null) {
      const outsidePages = documents.filter((document) => outside.has(document.id)).map((document) => redactUrl(document.url))
      target.logger.log(
        `Payment page scope: ${outsidePages.length} page(s) loaded before the payment page (${outsidePages.join(', ') || 'none'}) are recorded as outside the payment page and not alerted on; the payment page and every page after it are in scope.`,
      )
    }

    if (unreadScripts.length > 0) {
      target.logger.error(`${unreadScripts.length} script response(s) could not be read and were not compared: ${unreadScripts.map((unread) => redactUrl(unread.url)).join(', ')}`)
    }
    // Read only now, after the close grace: a response that landed during it
    // has already taken its request off the list.
    const unansweredRequests = pendingScriptReads.unansweredRequests()

    // Who loaded what, out to the page: resolved now, from everything the run
    // observed, so every observation's chain can pass through scripts seen
    // later than it (see resolveInitiatorChains).
    resolveInitiatorChains({
      externalScripts,
      inlineScripts: internalScripts,
      insertions: [...insertions.values()],
      documentUrls: [
        ...(navigationUrl !== undefined ? [navigationUrl] : []),
        ...documents.flatMap((document) => [document.url, ...document.routes]),
        ...responses.filter((response) => response.resourceType === 'document').map((response) => response.url),
      ],
      unansweredRequests,
    })
    if (unansweredRequests.length > 0) {
      target.logger.log(
        `${unansweredRequests.length} script request(s) never received a response, so the script never ran on the page; recorded as evidence, not as unread: ${unansweredRequests.map((request) => `${redactUrl(request.url)} (${unansweredRequestTiming(request, redactUrl)})`).join(', ')}`,
      )
    }

    return {
      target: target,
      scriptSummary: {
        externalScripts: externalScripts,
        inlineScripts: internalScripts,
        unreadScripts: unreadScripts,
        unansweredRequests,
      },
      headerSummary: {
        headers: headers,
        responses,
        ...(tracker === undefined ? {} : { documents: headerDocuments }),
      },
      paymentScope,
    }
  }

  /** Record what a `PendingScriptReads.settle` returned as unread: never dropped. */
  private recordUnsettled(unsettled: readonly UnreadScriptResponse[], unreadScripts: UnreadScriptResponse[], target: Target): void {
    for (const unread of unsettled) {
      target.logger.error(`Script ${redactUrl(unread.url)} (step ${unread.step}) was not read: ${unread.reason}; recorded as unread.`)
      recordUnreadScript(unreadScripts, unread)
    }
  }

  /**
   * Present the regular Chrome user agent instead of HeadlessChrome so the
   * monitor observes what real users are served: bot mitigation blocks on the
   * headless token, and a cloaking attacker could key on it to hide tampering
   * from the monitor. Overrides both the UA string and the Client Hint
   * metadata (Sec-CH-UA), since either surface can leak the headless brand,
   * using the browser's real build version so the high-entropy hints match a
   * real Chrome. Applied to every page — the main page and any popup.
   */
  private async applyRealisticUserAgent(page: Page, browser: Browser): Promise<void> {
    const normalisedUserAgent = normaliseHeadlessUserAgent(await browser.userAgent())
    await page.setUserAgent(normalisedUserAgent, deriveUserAgentMetadata(normalisedUserAgent, await browser.version()))
  }

  /**
   * Ask Chrome to keep response bodies outside the renderer
   * (`Network.configureDurableMessages`), so a body can still be read after
   * its document has gone.
   *
   * Without it Chrome keeps a document's response bodies in the renderer and
   * discards them once a navigation away from that document is under way:
   * `Network.getResponseBody` then fails with "No resource with given
   * identifier found" (Puppeteer rewrites it to "Could not load response body
   * for this request. This might happen if the request is a preflight
   * request."). Every script that finishes loading between a click and the
   * navigation it triggers is lost that way — on a payment page, the scripts
   * a "Pay" click pulls in on its way to 3-D Secure.
   *
   * The setting belongs to the page's DevTools target, not to the session that
   * sends it, so a dedicated session is enough for Puppeteer's own body reads
   * to benefit. An out-of-process iframe is a target of its own, which this
   * does not reach: see `frameBodyRetention`. Best effort: on a Chrome without
   * the command the run continues, and any body that cannot be read is
   * recorded as unread rather than lost.
   */
  private async retainResponseBodies(page: Page, target: Target, onBodyFinished: (requestId: string) => void): Promise<void> {
    try {
      const session = await page.createCDPSession()
      session.on('Network.loadingFinished', (event: Protocol.Network.LoadingFinishedEvent) => onBodyFinished(event.requestId))
      await session.send('Network.enable')
      await session.send('Network.configureDurableMessages', { maxTotalBufferSize: RETAINED_RESPONSE_BODIES_TOTAL_BYTES, maxResourceBufferSize: RETAINED_RESPONSE_BODY_MAX_BYTES })
    } catch (error) {
      target.logger.error(`Could not ask Chrome to retain response bodies across navigation (${error}); scripts that finish loading as the page navigates away may be recorded as unread.`)
    }
  }

  /**
   * Retain response bodies in every out-of-process iframe too.
   *
   * A cross-site iframe — a card provider's hosted fields, its 3-D Secure
   * challenge — runs in its own renderer behind its own DevTools session, so
   * the page-level setting (`retainResponseBodies`) does not reach it: a
   * script that finishes loading as the iframe navigates itself on (a "Pay"
   * click inside the provider's frame) has its body discarded exactly as on
   * the page, and the read fails with "Could not load response body for this
   * request". So the same command is sent on each frame's own session, the
   * one Puppeteer reads that frame's bodies through. Network is already
   * enabled there — Puppeteer enables it to report the frame's requests at
   * all.
   *
   * Returns a listener for every event that can reveal a new session: a frame
   * attaching, a frame navigating (in case a navigation gives the frame a new
   * session; a probe found Puppeteer keeps the session across a cross-site
   * navigation of an out-of-process frame), and a request from a frame. Each session is configured
   * once. A frame on the page's own session needs nothing. Best effort like
   * the page-level setting: a body that still cannot be read — a frame torn
   * down before the read, a Puppeteer build that no longer exposes the frame's
   * session — is recorded as unread, never lost.
   */
  private frameBodyRetention(page: Page, target: Target, onBodyFinished: (requestId: string) => void): (frame: Frame | null) => void {
    const configured = new WeakSet<CDPSession>()
    const mainFrame = safeMainFrame(page)
    const pageSession = mainFrame === undefined ? undefined : frameSessionOf(mainFrame)
    if (pageSession !== undefined) configured.add(pageSession)
    let unavailableReported = false
    return (frame) => {
      if (frame === null) return
      const session = frameSessionOf(frame)
      if (session === undefined) {
        if (!unavailableReported) {
          unavailableReported = true
          target.logger.error('Puppeteer no longer exposes a frame’s DevTools session; response bodies in cross-site iframes are not retained, and scripts that finish loading as such a frame navigates away may be recorded as unread.')
        }
        return
      }
      if (configured.has(session)) return
      configured.add(session)
      // Puppeteer's own session for the frame, with Network already enabled:
      // an extra listener here sees Chrome's events independent of how
      // Puppeteer queues them.
      session.on('Network.loadingFinished', (event: Protocol.Network.LoadingFinishedEvent) => onBodyFinished(event.requestId))
      session
        .send('Network.configureDurableMessages', { maxTotalBufferSize: RETAINED_RESPONSE_BODIES_TOTAL_BYTES, maxResourceBufferSize: RETAINED_RESPONSE_BODY_MAX_BYTES })
        .catch((error: unknown) => target.logger.error(`Could not ask Chrome to retain response bodies in frame ${redactUrl(safeFrameUrl(frame))} (${error}); scripts that finish loading as it navigates away may be recorded as unread.`))
    }
  }

  /**
   * Log HTTP 403/429 responses — the statuses bot mitigation and rate limiting
   * use — with their Cloudflare `cf-ray` and `cf-mitigated` headers when
   * present. A blocked request typically surfaces later as a step timeout with
   * no obvious cause; recording the ray ID at the point of the block gives an
   * operator the exact identifier to look the block up in Cloudflare's Security
   * Events (or hand to the platform team) rather than reverse-engineering it.
   */
  private logIfBlocked(response: HTTPResponse, target: Target): void {
    const status = response.status()
    if (status !== 403 && status !== 429) {
      return
    }
    const headers = response.headers()
    // Log only origin + path, never the query string: on auth endpoints it can
    // carry tokens, signed URLs, or PII, and the ray ID (below) is the actual
    // identifier for diagnosis.
    const details = [`REQUEST BLOCKED: ${status} ${response.request().method()} ${redactUrl(response.url())}`]
    if (headers['cf-ray']) {
      details.push(`cf-ray=${headers['cf-ray']}`)
    }
    if (headers['cf-mitigated']) {
      details.push(`cf-mitigated=${headers['cf-mitigated']}`)
    }
    target.logger.error(details.join(' '))
  }

  private async executeAction(page: Page, actionTarget: ActionTarget, step: PuppeteerLocatorAction, target: Target, browser: Browser, markRetryBoundary: () => void = () => undefined): Promise<void> {
    try {
      // The target has already been resolved at this point, so mark the
      // boundary immediately before dispatching the potentially side-effecting
      // action. A timeout while locating the action remains safe to retry.
      if (step.retryBoundary === true || (step.action.type === 'click' && step.action.waitForResponse !== undefined)) {
        markRetryBoundary()
      }

      // Execute action
      switch (step.action.type) {
        case 'click': {
          const action: PuppeteerClickAction = step.action
          const completionSignals: Promise<unknown>[] = []
          if (action.waitForNavigation) completionSignals.push(this.waitForActionNavigation(page, actionTarget.context))
          if (action.waitForResponse !== undefined) {
            const responsePattern = new RegExp(action.waitForResponse)
            const responseBodyPattern = action.waitForResponseBody === undefined ? undefined : new RegExp(action.waitForResponseBody)
            completionSignals.push(
              page.waitForResponse(
                async (response) => {
                  // Ignore CORS preflight: it uses the same URL but is not the
                  // application response that proves the operation occurred.
                  const method = response.request().method()
                  if (method === 'OPTIONS' || !responsePattern.test(response.url())) return false
                  if (action.waitForResponseMethod !== undefined && method !== action.waitForResponseMethod) return false
                  if (action.waitForResponseStatuses !== undefined && !action.waitForResponseStatuses.includes(response.status())) return false
                  // Keep the body read inside Puppeteer's response predicate so
                  // the configured timeout bounds the whole completion signal
                  // and bodyless matchers still wait for the response to finish.
                  try {
                    const body = await response.content()
                    return responseBodyPattern === undefined || responseBodyPattern.test(new TextDecoder().decode(body))
                  } catch {
                    // Chrome can discard bodies during navigation or redirects.
                    // URL/method/status-only waits do not depend on the bytes;
                    // body-constrained waits must keep looking for proof.
                    return responseBodyPattern === undefined
                  }
                },
                action.waitForResponseTimeout === undefined ? undefined : { timeout: action.waitForResponseTimeout },
              ),
            )
          }
          completionSignals.push(this.evalClick(actionTarget, step))
          await Promise.all(completionSignals)
          break
        }

        case 'input': {
          const action: PuppeteerInputAction = step.action
          if (actionTarget.element) {
            await this.typeIntoFramedInput(actionTarget, step, action.value)
          } else {
            // Resolve a fresh element for the DOM click, then let Locator
            // re-resolve again if the framework replaces it before filling.
            // Input modals can animate continuously under load, so fill does
            // not require an identical bounding box across consecutive frames;
            // Locator still checks visibility and enabled state.
            await this.evalClick(actionTarget, step)
            await actionTarget.context.locator(step.querySelector).setWaitForStableBoundingBox(false).fill(action.value)
          }
          break
        }

        case 'totp': {
          const action: PuppeteerTotpAction = step.action
          const seed = this.totpSeeds.get(action.seedRef)
          if (seed === undefined) {
            const availableSeeds = this.totpSeeds.size > 0 ? [...this.totpSeeds.keys()].join(', ') : '(none)'
            throw new Error(`TOTP seed '${action.seedRef}' was not provided. Pass it via --totp-seed ${action.seedRef}=<base32-seed>. Available seeds: ${availableSeeds}`)
          }

          const remainingMs = millisecondsRemainingInTotpWindow(Date.now())
          if (remainingMs < TOTP_WINDOW_SAFETY_MARGIN_MS) {
            await actionTarget.element?.dispose().catch(() => undefined)
            await this.sleep(remainingMs + 50)
            actionTarget = await this.waitForActionTarget(page, step)
          }

          // Focus the final validated element, then generate the code as late
          // as possible. A navigation detaches the handle and fails secure.
          await this.evalClick(actionTarget, step)
          const code = generateTotp(seed, Date.now())
          if (actionTarget.element) await actionTarget.element.type(code, { delay: TOTP_TYPING_DELAY_MS })
          else await actionTarget.context.type(step.querySelector, code, { delay: TOTP_TYPING_DELAY_MS })
          // Only a page that submits the code by itself says anything about it
          // here; a later Verify click submits the others.
          if (action.autoSubmits !== true) break
          for (let attempt = 1; ; attempt++) {
            if (await this.totpAccepted(actionTarget, step)) break
            if (attempt >= TOTP_MAX_ATTEMPTS) {
              target.logger.log(`One-time code still not accepted after ${TOTP_MAX_ATTEMPTS} codes; carrying on, so the next step reports what the page shows.`)
              break
            }
            const untilNextWindow = millisecondsRemainingInTotpWindow(Date.now()) + 50
            target.logger.log(
              `One-time code not accepted within ${TOTP_ACCEPT_WAIT_MS / 1000} s (the code field is still showing; most likely this window's code was already used). Typing the next window's code in ${Math.ceil(untilNextWindow / 1000)} s (code ${attempt + 1}/${TOTP_MAX_ATTEMPTS}).`,
            )
            await this.sleep(untilNextWindow)
            const field = await this.currentTotpField(actionTarget, step)
            if (field === undefined) {
              target.logger.log('The code field went away during the wait (most likely the earlier code was accepted late), or left its trusted frame; not typing another code.')
              break
            }
            if (!(await this.retypeTotp(field, generateTotp(seed, Date.now())))) {
              target.logger.log('The code field has no input inside it to type into; not typing another code.')
              break
            }
          }
          break
        }

        case 'escape': {
          if (actionTarget.element) {
            await actionTarget.element.focus()
          }
          await page.keyboard.press('Escape')
          break
        }

        case 'navigate': {
          const action: PuppeteerNavigateAction = step.action
          if (action.waitForNavigation) {
            await Promise.all([this.waitForActionNavigation(page, actionTarget.context), this.evalClick(actionTarget, step)])
          } else {
            await this.evalClick(actionTarget, step)
          }
          break
        }

        case 'clickPopup': {
          const action: PuppeteerClickPopupAction = step.action
          const popupAbortController = new AbortController()
          let popupPage: Page
          try {
            const popupPromise = this.waitForPopup(page, popupAbortController.signal)
            const clickPromise = action.waitForNavigation ? Promise.all([this.waitForActionNavigation(page, actionTarget.context), this.evalClick(actionTarget, step)]).then(() => undefined) : this.evalClick(actionTarget, step)
            ;[popupPage] = await Promise.all([popupPromise, clickPromise])
          } finally {
            popupAbortController.abort()
          }

          try {
            // Attach blocked-request diagnostics before any await after the
            // popup is observed. Its initial response may already have landed.
            popupPage.on('response', (response) => this.logIfBlocked(response, target))

            // Popups start with Puppeteer's defaults rather than inheriting
            // the parent page's workflow budget. Keep slow provider popups on
            // the same timeout policy as the page that opened them.
            popupPage.setDefaultTimeout(page.getDefaultTimeout())
            popupPage.setDefaultNavigationTimeout(page.getDefaultNavigationTimeout())

            // The popup inherits the browser's default (headless) UA; give it
            // the same realistic UA for every request after its initial one.
            await this.applyRealisticUserAgent(popupPage, browser)

            const innerSteps = stepsToPuppeteerLocatorAction(action.steps)
            for (const [popupIndex, innerStep] of innerSteps.entries()) {
              const popupStepNumber = popupIndex + 1
              target.logger.log(`Popup step ${popupStepNumber}/${innerSteps.length}: ${innerStep.description}`)

              try {
                if (innerStep.delay > 0) {
                  await this.sleep(innerStep.delay)
                }
                const innerActionTarget = await this.waitForRecoverableActionTarget(popupPage, innerStep, target)
                await this.executeAction(popupPage, innerActionTarget, stepAsMatched(innerStep, innerActionTarget), target, browser, markRetryBoundary)
              } catch (popupStepError) {
                if (popupStepError instanceof Error && popupStepError.name === 'TimeoutError') {
                  target.logger.error(`POPUP TIMEOUT ERROR in step ${popupStepNumber}/${innerSteps.length}`)
                  target.logger.error(`Popup step description: ${innerStep.description}`)
                  target.logger.error(`Popup element selector: ${selectorsOf(innerStep).join(' | ')}`)
                  if (innerStep.frameUrl) target.logger.error(`Popup frame URL matcher: ${innerStep.frameUrl}`)
                  target.logger.error(`Popup action type: ${innerStep.action.type}`)
                  target.logger.error(`Popup page URL: ${this.redactFrameUrl(popupPage.url())}`)
                  target.logger.error(`Error message: ${popupStepError.message}`)
                  target.logger.error(`Stack trace:`, popupStepError.stack)
                } else {
                  target.logger.error(`POPUP ERROR in step ${popupStepNumber}/${innerSteps.length}`)
                  target.logger.error(`Popup step description: ${innerStep.description}`)
                  target.logger.error(`Popup element selector: ${selectorsOf(innerStep).join(' | ')}`)
                  if (innerStep.frameUrl) target.logger.error(`Popup frame URL matcher: ${innerStep.frameUrl}`)
                  target.logger.error(`Popup action type: ${innerStep.action.type}`)
                  target.logger.error(`Popup page URL: ${this.redactFrameUrl(popupPage.url())}`)
                  target.logger.error(`Error: ${popupStepError}`)
                  if (popupStepError instanceof Error) {
                    target.logger.error(`Stack trace:`, popupStepError.stack)
                  }
                }
                throw popupStepError
              }
            }
          } catch (error) {
            target.logger.error(`POPUP HANDLING ERROR`)
            target.logger.error(`Popup page URL: ${this.redactFrameUrl(popupPage.url())}`)
            target.logger.error(`Error: ${error}`)
            if (error instanceof Error) {
              target.logger.error(`Stack trace:`, error.stack)
            }
            throw error
          }

          break
        }
      }
      if (step.postActionDelay !== undefined) {
        await this.sleep(step.postActionDelay)
      }
    } finally {
      await actionTarget.element?.dispose().catch(() => undefined)
    }
  }

  /**
   * Whether the page took the TOTP code just typed: the code field going away
   * (hidden, removed, or the page navigating on) within TOTP_ACCEPT_WAIT_MS.
   * Only asked of an `autoSubmits` step — a field a later Verify click submits
   * stays visible whatever the code. Anything that ends the wait other than
   * the field still showing — a detached frame, a closed context — counts as
   * accepted; the next step judges what is there.
   */
  private async totpAccepted(actionTarget: ActionTarget, step: PuppeteerLocatorAction): Promise<boolean> {
    try {
      await actionTarget.context.waitForSelector(step.querySelector, { hidden: true, timeout: TOTP_ACCEPT_WAIT_MS })
      return true
    } catch (error) {
      return !(error instanceof Error && error.name === 'TimeoutError')
    }
  }

  /**
   * The code field as it is NOW, looked up afresh after the wait for the next
   * window: still in the same context, visible, and — for a framed step — in a
   * frame whose URL still matches the step's trusted pattern. Anything else
   * means the page moved on while the step waited, and the fresh code must not
   * be typed: its keystrokes would go to whatever holds focus. A field the
   * page re-mounted after refusing a code is found here too.
   */
  private async currentTotpField(actionTarget: ActionTarget, step: PuppeteerLocatorAction): Promise<ElementHandle<Element> | undefined> {
    if (step.frameUrl !== undefined) {
      const url = safeFrameUrl(actionTarget.context as Frame)
      if (url === undefined || !new RegExp(step.frameUrl).test(url)) return undefined
    }
    const field = await actionTarget.context.$(step.querySelector).catch(() => null)
    if (field === null) return undefined
    // The URL is read again once the field is held, as the framed search does:
    // a navigation committing during the look-up must not hand over a field
    // from a document outside the trusted pattern.
    const stillTrusted = step.frameUrl === undefined || new RegExp(step.frameUrl).test(safeFrameUrl(actionTarget.context as Frame) ?? '')
    if (stillTrusted && (await field.isVisible().catch(() => false))) return field
    await field.dispose().catch(() => undefined)
    return undefined
  }

  /**
   * Replace the digits in the code field with a fresh code: the field itself
   * when it is an input, else the first input inside it (a step's selector may
   * name a wrapper around the code boxes). Selecting the old digits first lets
   * the new ones replace them. False, typing nothing, when there is no input.
   */
  private async retypeTotp(field: ElementHandle<Element>, code: string): Promise<boolean> {
    try {
      const input = await field.evaluateHandle((candidate) => (candidate instanceof HTMLInputElement || candidate instanceof HTMLTextAreaElement ? candidate : candidate.querySelector('input, textarea')))
      const element = input.asElement() as ElementHandle<HTMLInputElement | HTMLTextAreaElement> | null
      if (element === null) {
        await input.dispose().catch(() => undefined)
        return false
      }
      try {
        await element.evaluate((target) => {
          target.focus()
          target.select()
        })
        await element.type(code, { delay: TOTP_TYPING_DELAY_MS })
        return true
      } finally {
        await element.dispose().catch(() => undefined)
      }
    } finally {
      await field.dispose().catch(() => undefined)
    }
  }

  /**
   * Hosted payment fields can drop key events while formatting under load.
   * Verify the retained value before a later payment click; retrying input is
   * side-effect-free, unlike retrying the click that submits the payment.
   */
  private async typeIntoFramedInput(actionTarget: ActionTarget, step: PuppeteerLocatorAction, expectedValue: string): Promise<void> {
    const element = actionTarget.element
    if (!element) throw new Error('Framed input target did not include an element handle')

    const maxAttempts = 3
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt === 1) {
        await this.evalClick(actionTarget, step)
      } else {
        await element.evaluate((candidate) => {
          const input = candidate as HTMLInputElement
          input.focus()
          input.select()
        })
      }

      await element.type(expectedValue, { delay: FRAMED_INPUT_TYPING_DELAY_MS })
      const actualValue = await element.evaluate((candidate) => (candidate as HTMLInputElement).value)
      const matches = /^\d+$/.test(expectedValue) ? actualValue.replace(/\D/g, '') === expectedValue : actualValue === expectedValue
      if (matches) return
    }

    throw new Error(`Framed input did not retain the expected value after ${maxAttempts} attempts: ${step.querySelector}`)
  }

  /**
   * Dispatch a DOM click without Locator.click()'s stable-bounding-box wait.
   * The Locator retries only side-effect-free preconditions. The final pinned
   * click uses a pinned handle and returns structured pre-dispatch outcomes.
   * Missing, detached, or disabled candidates are safe to re-resolve; any
   * thrown evaluation/navigation failure is ambiguous and never replayed.
   */
  private async evalClick(actionTarget: ActionTarget, step: PuppeteerLocatorAction): Promise<void> {
    if (actionTarget.element) {
      await actionTarget.element.evaluate((element) => (element as HTMLElement).click())
    } else {
      const maxSafeAttempts = 3
      for (let attempt = 1; ; attempt++) {
        await actionTarget.context
          .locator(step.querySelector)
          .setVisibility('visible')
          .map((element) => {
            const clickable = element as HTMLElement
            if (!clickable.isConnected) throw new Error('Element was replaced before it could be clicked')
            if ((clickable as HTMLElement & { disabled?: boolean }).disabled === true) throw new Error('Element is disabled')
            return true
          })
          .wait()

        const element = await actionTarget.context.$(step.querySelector)
        if (element === null) {
          if (attempt >= maxSafeAttempts) throw new Error(`Element disappeared before it could be clicked: ${step.querySelector}`)
          continue
        }

        try {
          const outcome = await element.evaluate((candidate): 'clicked' | 'detached' | 'disabled' => {
            const clickable = candidate as HTMLElement
            if (!clickable.isConnected) return 'detached'
            if ((clickable as HTMLElement & { disabled?: boolean }).disabled === true) return 'disabled'
            clickable.click()
            return 'clicked'
          })
          if (outcome === 'clicked') return
          if (attempt >= maxSafeAttempts) throw new Error(`Element remained ${outcome} before it could be clicked: ${step.querySelector}`)
        } finally {
          await element.dispose().catch(() => undefined)
        }
      }
    }
  }

  private async waitForActionNavigation(page: Page, actionContext: Page | Frame): Promise<HTTPResponse | null> {
    if (actionContext === page) return page.waitForNavigation()

    const abortController = new AbortController()
    try {
      return await Promise.any([page.waitForNavigation({ signal: abortController.signal }), actionContext.waitForNavigation({ signal: abortController.signal })])
    } catch (error) {
      if (error instanceof AggregateError) {
        throw error.errors.find((candidate) => candidate instanceof Error && candidate.name === 'TimeoutError') ?? error.errors[0] ?? error
      }
      throw error
    } finally {
      abortController.abort()
    }
  }

  private async waitForPopup(page: Page, signal: AbortSignal): Promise<Page> {
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timeout)
        page.off('popup', onPopup)
        signal.removeEventListener('abort', onAbort)
      }
      const rejectOnce = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onPopup = (popupPage: Page | null) => {
        if (settled) return
        settled = true
        cleanup()
        if (popupPage) {
          resolve(popupPage)
        } else {
          reject(new Error('Popup event did not provide a page'))
        }
      }
      const onAbort = () => rejectOnce(signal.reason ?? new Error('Popup wait aborted'))
      const timeout = setTimeout(() => rejectOnce(new TimeoutError('Timed out waiting for popup page')), page.getDefaultTimeout())
      page.on('popup', onPopup)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
  }

  private async waitForActionTarget(page: Page, step: PuppeteerLocatorAction, timeout = page.getDefaultTimeout()): Promise<ActionTarget> {
    const selectors = selectorsOf(step)
    if (!step.frameUrl) {
      if (selectors.length === 1) {
        await page.locator(step.querySelector).setTimeout(timeout).wait()
        return { context: page }
      }
      const { matched, lastFailure } = await this.waitForFirstVisible(page, selectors, timeout)
      if (matched !== undefined) return { context: page, querySelector: matched }
      throw new TimeoutError(`Timed out waiting for any of the selectors '${selectors.join("' | '")}'.${lastFailureNote(lastFailure)}`)
    }

    const matcher = new RegExp(step.frameUrl)
    const { found, lastFailure } = await this.waitInMatchingFrames(page, selectors, matcher, timeout)
    if (found) return found

    const matchingFrames = await this.describeMatchingFrames(page, selectors, matcher)
    // The note goes before the per-frame detail, which can run long: run
    // summaries clip a failure reason, and the note is the part worth keeping.
    throw new TimeoutError(`Timed out waiting for selector '${selectors.join("' | '")}' in a frame URL matching /${step.frameUrl}/.${lastFailureNote(lastFailure)} ${matchingFrames} Observed frame URLs: ${this.observedFrameUrls(page)}`)
  }

  /**
   * The first of several selector chains to have a visible match on the page,
   * each waited for on its own and all at once. Not one selector list: a list
   * resolves to its first match in document order and waits for that element
   * alone to become visible, so a hidden match of one chain would block a
   * visible match of another.
   */
  private async waitForFirstVisible(page: Page, selectors: string[], timeout: number): Promise<{ matched?: string; lastFailure?: string }> {
    const controller = new AbortController()
    try {
      const matched = await Promise.any(
        selectors.map(async (selector) => {
          const element = await page.waitForSelector(selector, { visible: true, timeout, signal: controller.signal })
          if (element === null) throw new Error(`No element for ${selector}`)
          await element.dispose().catch(() => undefined)
          return selector
        }),
      )
      return { matched }
    } catch (error) {
      // Every chain failed: still a timeout, so recovery treats it as it
      // always has, but naming the real cause of any chain that failed for
      // another reason (see describeWaitFailure).
      const causes = error instanceof AggregateError ? error.errors : [error]
      const lastFailure = causes
        .map(describeWaitFailure)
        .filter((failure) => failure !== undefined)
        .at(-1)
      return lastFailure === undefined ? {} : { lastFailure }
    } finally {
      controller.abort()
    }
  }

  /**
   * Wait for a visible `selector` in every frame whose URL matches, all at
   * once, each with a single wait that lasts until the deadline; the first to
   * find it wins and the others are aborted.
   *
   * Not a round robin of short waits: that is what this replaced, and it
   * starves. A wait in an out-of-process frame is several DevTools round
   * trips into that frame's renderer, and when the renderer is busy and the
   * runner's CPU contended — a card provider's frames right after a complete
   * card number goes in — every round trip can outlast a short per-frame
   * timeout, so every attempt is cut off and a field that is visible the
   * whole time is never found. Split card fields put each input in its own
   * same-URL frame, so the field is usually not in the first frame tried.
   *
   * A match counts only if the frame's URL still matches once the element is
   * held: a frame that navigated off the pattern is let go, and waited in
   * again if a later rescan finds it back on the pattern.
   */
  private waitInMatchingFrames(page: Page, selectors: string[], matcher: RegExp, timeout: number): Promise<{ found?: ActionTarget; lastFailure?: string }> {
    return new Promise((resolve) => {
      const controller = new AbortController()
      // The chains each frame is being waited in, tracked per chain: a chain
      // whose wait ended without a usable match (the frame was off the pattern
      // when it matched) is waited in again by the next rescan on its own,
      // whatever its sibling chains are still doing.
      const waitingIn = new Map<Frame, Set<string>>()
      const deadline = Date.now() + timeout
      // Every failed wait is waited in again by the next rescan, whatever the
      // reason: Puppeteer wraps lifecycle errors (a frame's session closing as
      // it changes process) and other failures (a protocol error) alike, and
      // telling them apart wrongly would turn a step that heals into one that
      // fails. The last such cause is only reported.
      let lastFailure: string | undefined
      let settled = false

      const finish = (result: ActionTarget | undefined): void => {
        if (settled) return
        settled = true
        clearInterval(rescan)
        clearTimeout(expiry)
        controller.abort()
        resolve({ ...(result === undefined ? {} : { found: result }), ...(lastFailure === undefined ? {} : { lastFailure }) })
      }

      // One wait per selector chain in each frame, so a hidden match of one
      // chain cannot block a visible match of another.
      const waitIn = async (frame: Frame, selector: string): Promise<void> => {
        const chains = waitingIn.get(frame) ?? new Set<string>()
        waitingIn.set(frame, chains.add(selector))
        const element = await frame.waitForSelector(selector, { visible: true, timeout: Math.max(1, deadline - Date.now()), signal: controller.signal }).catch((error: unknown) => {
          if (!settled) lastFailure = describeWaitFailure(error) ?? lastFailure
          return null
        })
        const url = safeFrameUrl(frame)
        if (element !== null && !settled && url !== undefined && matcher.test(url)) return finish({ context: frame, element, ...(selectors.length > 1 ? { querySelector: selector } : {}) })
        await element?.dispose().catch(() => undefined)
        chains.delete(selector)
        if (chains.size === 0) waitingIn.delete(frame)
      }

      // Runs from a timer, so a frame-tree read that throws mid-teardown would
      // escape as an uncaught exception: every read is a safe one. With the
      // main frame unreadable the pass is skipped rather than risk waiting in
      // it, and the next rescan tries again.
      const scan = (): void => {
        if (settled) return
        const mainFrame = safeMainFrame(page)
        if (mainFrame === undefined) return
        for (const frame of safeFrames(page)) {
          const url = safeFrameUrl(frame)
          if (frame === mainFrame || url === undefined || !matcher.test(url)) continue
          for (const selector of selectors) if (!waitingIn.get(frame)?.has(selector)) void waitIn(frame, selector)
        }
      }

      // Declared after the closures that clear them, which run only later.
      const rescan = setInterval(scan, FRAME_RESCAN_INTERVAL_MS)
      const expiry = setTimeout(() => finish(undefined), timeout)
      scan()
    })
  }

  /**
   * What each frame matching a timed-out step's pattern held: the selector
   * absent, present but hidden, or visible; unreachable when the probe itself
   * failed (the frame detached, its session closed); or no answer when the
   * frame did not respond within the bound — followed, for no answer, by what
   * Chrome itself said when asked directly. Split card fields put
   * every input in a frame of the same URL, so naming the URL alone cannot
   * say which frame was missing the field; "visible" in a timeout means the
   * wait itself never got an answer from that frame. States only — never
   * page content.
   */
  private async describeMatchingFrames(page: Page, selectors: string[], matcher: RegExp): Promise<string> {
    const mainFrame = safeMainFrame(page)
    const frames = safeFrames(page).flatMap((frame) => {
      const url = safeFrameUrl(frame)
      return frame !== mainFrame && url !== undefined && matcher.test(url) ? [{ frame, url }] : []
    })
    if (frames.length === 0) return 'Matching frames: none.'
    // One probe per chain, never the chains joined: a joined list reports only
    // its first match in document order, which may be another chain's hidden
    // element. A single chain reads exactly as it always has.
    const states = await Promise.all(
      frames.map(async ({ frame }) => {
        const perChain = await Promise.all(selectors.map((selector) => this.selectorStateIn(frame, selector)))
        return selectors.length === 1 ? perChain[0]! : selectors.map((selector, index) => `[${selector}] ${perChain[index]}`).join(' / ')
      }),
    )
    return `Matching frames: ${frames.length} (${frames.map(({ url }, index) => `#${index + 1} ${this.redactFrameUrl(url)}: ${states[index]}`).join('; ')}).`
  }

  /**
   * Both probes run at once, in the same window, so "Chrome answered while
   * Puppeteer did not" compares like with like; the direct answer is reported
   * only when Puppeteer got nothing.
   */
  private async selectorStateIn(frame: Frame, selector: string): Promise<string> {
    const [state, direct] = await Promise.all([this.puppeteerSelectorStateIn(frame, selector), this.directSelectorStateIn(frame, selector)])
    return state.startsWith('no answer') ? `${state}; asked directly over DevTools: ${direct}` : state
  }

  private async puppeteerSelectorStateIn(frame: Frame, selector: string): Promise<string> {
    const probe = (async (): Promise<string> => {
      const element = await frame.$(selector)
      if (element === null) return 'selector absent'
      try {
        return (await element.isVisible()) ? 'selector visible' : 'selector present but not visible'
      } finally {
        await element.dispose().catch(() => undefined)
      }
    })().catch((error: unknown) => `unreachable (${error instanceof Error ? error.name : 'error'})`)
    let bound: ReturnType<typeof setTimeout> | undefined
    const noAnswer = new Promise<string>((resolve) => {
      bound = setTimeout(() => resolve(`no answer within ${this.frameDiagnosisMs} ms`), this.frameDiagnosisMs)
    })
    try {
      return await Promise.race([probe, noAnswer])
    } finally {
      clearTimeout(bound)
    }
  }

  /**
   * The selector's state in `frame` asked of Chrome itself: a fresh isolated
   * world on the frame's own DevTools session, so nothing goes through
   * Puppeteer's record of the frame's execution contexts. Reported only when
   * Puppeteer got no answer in the same window. An answer here most likely
   * means Puppeteer's handle on the frame is what stopped answering — but this
   * check takes two round trips where Puppeteer's takes several, so a renderer
   * slow enough to fail the longer chain can look the same, and the wording
   * says so. No answer means the frame's renderer is not responding. Returns a
   * fixed vocabulary only, never page content.
   */
  private async directSelectorStateIn(frame: Frame, selector: string): Promise<string> {
    const session = frameSessionOf(frame)
    const frameId = frameIdOf(frame)
    if (session === undefined || frameId === undefined) return 'unavailable (no DevTools session or frame id for this frame)'
    const answered = `Chrome answered within the same ${this.frameDiagnosisMs} ms in which Puppeteer got nothing — most likely Puppeteer’s handle on the frame stopped answering, though a very slow renderer can look the same`
    // Puppeteer-only selector syntax (`::-p-text(…)`) is not CSS, so a parse
    // failure is answered too: an answer of any kind shows the frame is alive.
    const expression = `(() => { let element; try { element = document.querySelector(${JSON.stringify(selector)}) } catch { return 'unsupported' } if (element === null) return 'absent'; const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== 'hidden' ? 'visible' : 'hidden' })()`
    const probe = (async (): Promise<string> => {
      const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId, worldName: '__pci_frame_diagnosis' })
      const { result, exceptionDetails } = await session.send('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true })
      if (exceptionDetails !== undefined) return `the check threw in the frame; ${answered}`
      switch (result.value) {
        case 'absent':
          return `selector absent; ${answered}`
        case 'hidden':
          return `selector present but not visible; ${answered}`
        case 'visible':
          return `selector visible; ${answered}`
        case 'unsupported':
          return `the selector uses Puppeteer-only syntax, so its state was not checked; ${answered}`
        default:
          return `an unexpected answer (not shown); ${answered}`
      }
    })().catch((error: unknown) => `failed (${error instanceof Error ? error.name : 'error'})`)
    let bound: ReturnType<typeof setTimeout> | undefined
    const noAnswer = new Promise<string>((resolve) => {
      bound = setTimeout(() => resolve(`no answer within ${this.frameDiagnosisMs} ms either — the frame’s renderer is not responding`), this.frameDiagnosisMs)
    })
    try {
      return await Promise.race([probe, noAnswer])
    } finally {
      clearTimeout(bound)
    }
  }

  /** Every frame's redacted URL, with repeats counted rather than collapsed. */
  private observedFrameUrls(page: Page): string {
    const counts = new Map<string, number>()
    for (const frame of safeFrames(page)) {
      const url = this.redactFrameUrl(safeFrameUrl(frame) ?? '')
      counts.set(url, (counts.get(url) ?? 0) + 1)
    }
    return [...counts].map(([url, count]) => (count > 1 ? `${url} (×${count})` : url)).join(', ') || '(none)'
  }

  /**
   * The document in which a marked step's target was found, or undefined
   * when that cannot be established. The target was found a moment ago and a
   * top-level navigation could commit in between, so the read is bracketed:
   * read the current document, confirm the target is still there — the found
   * element still attached for a framed step, the selector still matching for
   * a top-level one — and read the document again. Only an unchanged document
   * with the target present is the payment page; anything else is treated as
   * unresolved, which keeps the whole run in scope.
   */
  private async resolvePaymentDocument(page: Page, step: PuppeteerLocatorAction, actionTarget: ActionTarget, tracker: DocumentTracker | undefined): Promise<DocumentId | undefined> {
    if (tracker === undefined) return undefined
    const before = await tracker.currentDocument()
    let present: boolean
    try {
      present = actionTarget.element === undefined ? (await page.$(step.querySelector)) !== null : await actionTarget.element.evaluate((element) => element.isConnected)
    } catch {
      present = false
    }
    const after = await tracker.currentDocument()
    return present && before !== undefined && before === after ? before : undefined
  }

  private async waitForRecoverableActionTarget(page: Page, step: PuppeteerLocatorAction, target: Target, onRecovery?: () => Promise<void>): Promise<ActionTarget> {
    if (!step.reloadOnMissingTarget) return this.waitForActionTarget(page, step)
    if (step.frameUrl === undefined) throw new Error('Missing-target recovery requires a trusted frameUrl')

    try {
      return await this.waitForActionTarget(page, step, Math.min(30000, page.getDefaultTimeout()))
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
      target.logger.log(`Workflow target did not render; reloading the current page once before retrying.`)
      const recoveryUrl = new URL(page.url())
      if (recoveryUrl.protocol !== 'https:') throw new Error('Missing-target recovery requires a current HTTPS page URL', { cause: error })
      // Use an explicit GET navigation. Browser reload can resubmit a POST
      // that produced the current document and replay a prior side effect.
      await onRecovery?.()
      await page.goto(recoveryUrl.href, { waitUntil: 'networkidle2' })
      return this.waitForActionTarget(page, step)
    }
  }

  private async waitForInitialActionTarget(page: Page, step: PuppeteerLocatorAction, navigationUrl: string, target: Target, deadline = Date.now() + INITIAL_WORKFLOW_TIMEOUT_MS, onRecovery?: () => Promise<void>): Promise<ActionTarget> {
    const attemptTimeouts = [30000, 30000, page.getDefaultTimeout()]
    for (const [index, configuredTimeout] of attemptTimeouts.entries()) {
      try {
        const remainingTime = deadline - Date.now()
        if (remainingTime <= 0) throw new TimeoutError('Timed out preparing initial workflow content')
        const timeout = Math.min(configuredTimeout, remainingTime)
        return await this.waitForActionTarget(page, step, timeout)
      } catch (error) {
        const isFinalAttempt = index === attemptTimeouts.length - 1
        if (!(error instanceof Error) || error.name !== 'TimeoutError' || isFinalAttempt || Date.now() >= deadline) throw error

        target.logger.log(`Initial workflow content did not render; reloading (${index + 2}/${attemptTimeouts.length}).`)
        await onRecovery?.()
        await this.navigateToTarget(page, navigationUrl, target, deadline, onRecovery)
      }
    }
    throw new Error('Initial action target retry loop exhausted unexpectedly')
  }

  private async waitForStepDelay(delay: number, stepIndex: number, initialWorkflowDeadline: number): Promise<void> {
    if (delay <= 0) return
    if (stepIndex !== 0) {
      await this.sleep(delay)
      return
    }

    const remainingTime = initialWorkflowDeadline - Date.now()
    if (remainingTime <= 0) throw new TimeoutError('Timed out preparing initial workflow content')
    await this.sleep(Math.min(delay, remainingTime))
    if (delay >= remainingTime || Date.now() >= initialWorkflowDeadline) throw new TimeoutError('Timed out preparing initial workflow content')
  }

  private async navigateToTarget(page: Page, url: string, target: Target, deadline = Date.now() + INITIAL_WORKFLOW_TIMEOUT_MS, onRecovery?: () => Promise<void>): Promise<void> {
    const maxAttempts = 3
    for (let attempt = 1; ; attempt++) {
      try {
        const remainingTime = deadline - Date.now()
        if (remainingTime <= 0) throw new TimeoutError('Timed out preparing initial workflow content')
        await page.goto(url, { waitUntil: 'networkidle2', timeout: Math.min(NAVIGATION_ATTEMPT_TIMEOUT_MS, remainingTime) })
        return
      } catch (error) {
        if (!this.isRetryableNavigationError(error) || attempt >= maxAttempts || Date.now() >= deadline) {
          throw error
        }
        target.logger.log(`Transient initial navigation failure; retrying (${attempt + 1}/${maxAttempts}).`)
        await this.sleep(Math.min(attempt * 1000, Math.max(0, deadline - Date.now())))
        await onRecovery?.()
      }
    }
  }

  private isRetryableNavigationError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    return error.name === 'TimeoutError' || error.message.includes('Navigating frame was detached') || error.message.includes('net::ERR_NETWORK_CHANGED')
  }

  private isRetryableWorkflowError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    if (error.name === 'TimeoutError') return true

    const message = error.message.toLowerCase()
    return [
      'navigating frame was detached',
      'frame was detached',
      'execution context was destroyed',
      'cannot find context with specified id',
      'node is detached',
      'target closed',
      'net::err_network_changed',
      'net::err_connection_reset',
      'net::err_connection_closed',
      'net::err_timed_out',
    ].some((fragment) => message.includes(fragment))
  }

  private redactFrameUrl(url: string): string {
    if (/^https?:\/\//i.test(url)) return redactUrl(url)
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase()
    return scheme ? `${scheme}:<redacted>` : '<unparseable>'
  }

  /**
   * Inline scripts are read from whichever document is current. Attribute
   * them only when the same document was current before and after the scan;
   * a navigation in between leaves them unattributed, which keeps them in
   * payment scope. Dedupe by (hash, document), so the payment page's copy of a
   * script an earlier page also ran is kept rather than lost to scoping.
   */
  private async detectNewInlineScripts(page: Page, existingScripts: ScriptInfo[], tracker?: DocumentTracker, insertions?: Map<string, AttributedInsertion>): Promise<ScriptInfo[]> {
    const before = await tracker?.currentDocument()
    const scanned = await this.getInlineScriptsSettled(page)
    const after = await tracker?.currentDocument()
    const document = before !== undefined && before === after ? before : undefined
    for (const record of scanned.insertions) if (!insertions?.has(record.token)) insertions?.set(record.token, { ...record, ...(document !== undefined ? { document } : {}) })
    const attributed = document === undefined ? scanned.inlineScripts : scanned.inlineScripts.map((script) => ({ ...script, document }))
    // A duplicate's element is not separately judged, so a script it
    // inserted names an inserter no observation stands for: an unknown hop.
    return attributed.filter((detectedScript) => !existingScripts.some((existingScript) => existingScript.hash.value === detectedScript.hash.value && existingScript.document === detectedScript.document))
  }

  /**
   * Scan the page for inline scripts, tolerating step-triggered navigations.
   * When a step's click starts a hard navigation, the evaluate can race the
   * document teardown ("Execution context was destroyed") — and a redirect
   * chain (e.g. checkout → sign-in) can tear down the retry too. Wait for the
   * document to settle and rescan, up to a few attempts. Any other error, or
   * destruction on the final attempt, still fails the run (fail-secure).
   */
  private async getInlineScriptsSettled(page: Page): Promise<PageScripts> {
    const maxAttempts = 3
    for (let attempt = 1; ; attempt++) {
      try {
        return await readPageScripts(page)
      } catch (error) {
        const isContextDestroyed = error instanceof Error && error.message.includes('Execution context was destroyed')
        if (!isContextDestroyed || attempt >= maxAttempts) {
          throw error
        }
        await this.sleep(1500)
      }
    }
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

/**
 * The DevTools session Puppeteer drives a frame through — the frame's own
 * session for an out-of-process iframe, the page's otherwise — or undefined
 * when this Puppeteer build does not expose it.
 *
 * `Frame.client` is not part of Puppeteer's typed public API (it is public on
 * the CDP implementation, `CdpFrame`), so it is read through this guard, like
 * the ledger reads `HTTPRequest.id` and `Frame._id`: an upgrade that removes
 * it degrades to "iframe bodies not retained", reported once, rather than a
 * crash.
 */
export function frameSessionOf(frame: Frame): CDPSession | undefined {
  try {
    const client = (frame as unknown as { client?: unknown }).client
    const looksLikeSession = typeof client === 'object' && client !== null && typeof (client as { send?: unknown }).send === 'function' && typeof (client as { on?: unknown }).on === 'function'
    return looksLikeSession ? (client as CDPSession) : undefined
  } catch {
    return undefined
  }
}

/**
 * The innermost cause of a wait's failure, for a timeout message, or nothing
 * when the wait merely timed out or was aborted because another wait won.
 * Puppeteer rewraps every other failure as "Waiting for selector … failed"
 * (and, beneath it, "Waiting failed"), keeping the real error only in
 * `.cause`, so the chain is followed to its end. Name and message only, the
 * message clipped: protocol and selector errors, never page content.
 */
export function describeWaitFailure(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name === 'TimeoutError' || error.name === 'AbortError') return undefined
  let root: Error = error
  for (let depth = 0; depth < 8 && root.cause instanceof Error; depth++) root = root.cause
  return `${root.name}: ${root.message.slice(0, 200)}`
}

/**
 * The note a timeout carries when a wait in the step failed for a reason
 * other than not finding its element. Worded as what is known — that wait
 * failed and was retried — because the failure may have healed long before
 * the step timed out for an unrelated reason.
 */
function lastFailureNote(lastFailure: string | undefined): string {
  return lastFailure === undefined ? '' : ` A wait in this step also failed with ${lastFailure.replace(/\.+$/u, '')}; it was retried.`
}

function safeFrameUrl(frame: Frame): string | undefined {
  try {
    return frame.url()
  } catch {
    return undefined
  }
}

function safeFrames(page: Page): Frame[] {
  try {
    return page.frames()
  } catch {
    return []
  }
}

function safeMainFrame(page: Page): Frame | undefined {
  try {
    return page.mainFrame()
  } catch {
    return undefined
  }
}
